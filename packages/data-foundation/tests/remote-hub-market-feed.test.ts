import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  isInstrumentAlertsPaused,
  type BarRecord,
  type DerivativeKind,
  type DerivativeRecord,
  type Instrument,
  type MarketTickEvent,
  type MarketTickerSnapshot,
  type SystemAnomalyRecord,
  type Timeframe,
} from "@talaria/types";
import {
  DEFAULT_INSTRUMENTS,
  ExchangeAccessBlockedError,
  RemoteHubMarketFeed,
  formatBarChannel,
  normalizeHubEndpoints,
  type HistoricalBarsFetchResult,
  type HistoricalQueryOptions,
  type MarketFeed,
  type RemoteHubResumeResetEvent,
  type WebSocketLike,
} from "../src/feeds-entry.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = path.resolve(__dirname, "../../..");

const TOKEN = "remote-hub-test-token-4242";
const BINANCE_ID = "BINANCE:BTC-USDT-PERP";
const OKX_ID = "OKX:BTC-USDT-PERP";
const BINANCE_BTC: Instrument = DEFAULT_INSTRUMENTS.find((i) => i.instrumentId === BINANCE_ID)!;
const OKX_BTC: Instrument = DEFAULT_INSTRUMENTS.find((i) => i.instrumentId === OKX_ID)!;

interface TestWsLike extends WebSocketLike {
  terminate(): void;
}

type TestWsCtor = new (
  url: string,
  opts?: { readonly headers?: Readonly<Record<string, string>> },
) => TestWsLike;

function loadWsCtor(): TestWsCtor {
  const hubPkgPath = path.join(WORKSPACE_ROOT, "apps/market-hub/package.json");
  const hubReq = createRequire(hubPkgPath);
  const wsMod = hubReq("ws") as { readonly WebSocket: TestWsCtor };
  return wsMod.WebSocket;
}

interface StartedHubLike {
  readonly baseUrl: string;
  readonly wsUrl: string;
  readonly hubBootId: string;
  readonly store: {
    append(event: {
      readonly channel: string;
      readonly venue: string;
      readonly kind: "bar" | "derivative" | "ticker";
      readonly tsEvent: number;
      readonly tsAvailable: number;
      readonly payload: unknown;
    }): { readonly seq: number };
    prune(nowTs: number): number;
  };
  readonly collector: {
    recordUpstreamHttpFailure(venue: string, scope: string, err: unknown): void;
  };
  close(): Promise<void>;
}

interface HubModuleLike {
  startMarketHubServer(options: {
    readonly port: number;
    readonly authToken: string;
    readonly dataDir: string;
    readonly retentionMs?: number;
    readonly maxReplayChunkSize?: number;
    readonly barsCacheTtlMs?: number;
    readonly derivativesCacheTtlMs?: number;
    readonly tickersCacheTtlMs?: number;
    readonly instrumentsCacheTtlMs?: number;
    readonly now?: () => number;
    readonly venueFeeds: Readonly<Record<string, MarketFeed>>;
  }): Promise<StartedHubLike>;
}

async function loadHubModule(): Promise<HubModuleLike> {
  const url = pathToFileURL(path.join(WORKSPACE_ROOT, "apps/market-hub/dist/index.js")).href;
  return (await import(url)) as HubModuleLike;
}

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-remote-hub-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createRecordingHealthReporter() {
  const active = new Map<string, SystemAnomalyRecord>();
  const history: Array<{ action: "report" | "resolve"; code: string; venue?: string; streamKey?: string }> = [];
  let seq = 0;

  return {
    active,
    history,
    listActive: () => [...active.values()],
    reporter: {
      reportAnomaly(input: Parameters<import("@talaria/types").HealthReporter["reportAnomaly"]>[0]) {
        const key = `${input.code}|${input.venue ?? ""}|${input.streamKey ?? ""}`;
        seq += 1;
        const record: SystemAnomalyRecord = {
          anomalyId: `a-${seq}`,
          fingerprint: key,
          code: input.code,
          category: input.category,
          severity: input.severity,
          status: "active",
          sourceLayer: input.sourceLayer,
          message: input.message,
          ...(input.venue ? { venue: input.venue } : {}),
          ...(input.instrumentId ? { instrumentId: input.instrumentId } : {}),
          ...(input.streamKey ? { streamKey: input.streamKey } : {}),
          occurrenceCount: 1,
          firstSeenTs: input.ts ?? 0,
          lastSeenTs: input.ts ?? 0,
        };
        active.set(key, record);
        history.push({ action: "report", code: input.code, venue: input.venue, streamKey: input.streamKey });
        return record;
      },
      resolveAnomaly(input: Parameters<import("@talaria/types").HealthReporter["resolveAnomaly"]>[0]) {
        for (const [key, rec] of [...active.entries()]) {
          if (
            (!input.code || rec.code === input.code) &&
            (!input.venue || rec.venue === input.venue) &&
            (!input.streamKey || rec.streamKey === input.streamKey)
          ) {
            active.delete(key);
            history.push({ action: "resolve", code: rec.code, venue: rec.venue, streamKey: rec.streamKey });
          }
        }
      },
      recordComponentCheck() {},
    },
  };
}

class PushQueue<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private ended = false;

  push(item: T): void {
    if (this.ended) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
      return;
    }
    this.items.push(item);
  }

  close(): void {
    this.ended = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()!({ value: undefined as unknown as T, done: true });
    }
  }

  async *iterate(signal?: AbortSignal): AsyncGenerator<T> {
    const onAbort = (): void => {
      while (this.waiters.length > 0) {
        this.waiters.shift()!({ value: undefined as unknown as T, done: true });
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      while (!signal?.aborted && !this.ended) {
        if (this.items.length > 0) {
          yield this.items.shift()!;
          continue;
        }
        const next = await new Promise<IteratorResult<T>>((resolve) => {
          this.waiters.push(resolve);
        });
        if (next.done || signal?.aborted) {
          return;
        }
        yield next.value;
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }
}

class FakeUpstreamFeed implements MarketFeed {
  readonly barQueues = new Map<string, PushQueue<MarketTickEvent>>();
  readonly derivQueues = new Map<string, PushQueue<DerivativeRecord>>();
  readonly tickerQueue = new PushQueue<readonly MarketTickerSnapshot[]>();
  readonly barFetchCalls: string[] = [];
  readonly derivFetchCalls: string[] = [];
  historicalBars: BarRecord[] = [];
  historicalDerivatives: DerivativeRecord[] = [];
  historicalBarsError: Error | null = null;

  constructor(private readonly instruments: readonly Instrument[]) {}

  barQueue(instrumentId: string, timeframe: Timeframe): PushQueue<MarketTickEvent> {
    const key = `${instrumentId}:${timeframe}`;
    let q = this.barQueues.get(key);
    if (!q) {
      q = new PushQueue();
      this.barQueues.set(key, q);
    }
    return q;
  }

  derivQueue(instrumentId: string, kind: DerivativeKind): PushQueue<DerivativeRecord> {
    const key = `${instrumentId}:${kind}`;
    let q = this.derivQueues.get(key);
    if (!q) {
      q = new PushQueue();
      this.derivQueues.set(key, q);
    }
    return q;
  }

  async fetchHistoricalBars(
    instrument: Instrument,
    timeframe: Timeframe,
    options?: HistoricalQueryOptions,
  ): Promise<readonly BarRecord[]> {
    return (await this.fetchHistoricalBarsWithMeta(instrument, timeframe, options)).bars;
  }

  async fetchHistoricalBarsWithMeta(
    instrument: Instrument,
    timeframe: Timeframe,
    options?: HistoricalQueryOptions,
  ): Promise<HistoricalBarsFetchResult> {
    this.barFetchCalls.push(`${instrument.instrumentId}:${timeframe}`);
    if (this.historicalBarsError) {
      throw this.historicalBarsError;
    }
    const sinceTs = options?.sinceTs ?? 0;
    return {
      bars: this.historicalBars.filter(
        (b) => b.instrumentId === instrument.instrumentId && b.timeframe === timeframe && b.tsEvent >= sinceTs,
      ),
    };
  }

  async fetchHistoricalDerivatives(
    instrument: Instrument,
    kinds: readonly DerivativeKind[],
    options?: HistoricalQueryOptions,
  ): Promise<readonly DerivativeRecord[]> {
    this.derivFetchCalls.push(`${instrument.instrumentId}:${kinds.join(",")}`);
    const sinceTs = options?.sinceTs ?? 0;
    return this.historicalDerivatives.filter(
      (d) =>
        d.instrumentId === instrument.instrumentId &&
        kinds.includes(d.kind) &&
        d.tsEvent >= sinceTs,
    );
  }

  streamBars(instrument: Instrument, timeframe: Timeframe, signal?: AbortSignal) {
    return this.barQueue(instrument.instrumentId, timeframe).iterate(signal);
  }

  streamDerivatives(instrument: Instrument, kinds: readonly DerivativeKind[], signal?: AbortSignal) {
    return this.derivQueue(instrument.instrumentId, kinds[0]!).iterate(signal);
  }

  streamMarketTickers(_venue: string, signal?: AbortSignal) {
    return this.tickerQueue.iterate(signal);
  }

  async fetchMarketTickerSnapshots(venue: string): Promise<readonly MarketTickerSnapshot[]> {
    return [
      {
        instrumentId: venue === "binance" ? BINANCE_ID : OKX_ID,
        venue,
        symbol: venue === "binance" ? "BTC/USDT:USDT" : "BTC-USDT-SWAP",
        contractType: "perpetual",
        lastPrice: assertDecimalStr("95500.12345"),
        priceChangePct24h: assertDecimalStr("1.5"),
        quoteVolume24h: assertDecimalStr("123456789.01"),
        tsEvent: 1_700_000_000_000,
        tsAvailable: 1_700_000_000_500,
      },
    ];
  }

  async discoverInstruments(): Promise<readonly Instrument[]> {
    return this.instruments;
  }

  async close(): Promise<void> {
    for (const q of this.barQueues.values()) q.close();
    for (const q of this.derivQueues.values()) q.close();
    this.tickerQueue.close();
  }
}

function makeBar(
  instrumentId: string,
  tsEvent: number,
  close: string,
  isClosed = true,
  tsAvailable = tsEvent + 500,
): BarRecord {
  return {
    instrumentId,
    timeframe: "1m",
    tsEvent,
    tsAvailable,
    open: assertDecimalStr(close),
    high: assertDecimalStr(close),
    low: assertDecimalStr(close),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("42.5"),
    quoteVolume: assertDecimalStr("4037500.12"),
    isClosed,
  };
}

function makeTick(
  instrumentId: string,
  tsEvent: number,
  close: string,
  isClosed = true,
  tsAvailable = tsEvent + 500,
): MarketTickEvent {
  return {
    instrumentId,
    timeframe: "1m",
    tsEvent,
    tsAvailable,
    bar: makeBar(instrumentId, tsEvent, close, isClosed, tsAvailable),
    isBarClosed: isClosed,
  };
}

async function waitForCondition(predicate: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

class ControlledSocket implements WebSocketLike {
  readyState = 0;
  pings = 0;
  terminated = false;
  closed = false;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  addEventListener(type: "open" | "message" | "error" | "close" | "pong", listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: "open" | "message" | "error" | "close" | "pong", listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  ping(): void {
    this.pings += 1;
  }

  terminate(): void {
    if (this.terminated) return;
    this.terminated = true;
    this.readyState = 3;
    this.emit("close", { code: 1006, reason: "terminated" });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit("close", { code: 1000 });
  }

  open(): void {
    this.readyState = 1;
    this.emit("open", {});
  }

  emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

describe("RemoteHubMarketFeed", () => {
  it("normalizes Hub URLs and rejects invalid protocols or embedded credentials", () => {
    expect(normalizeHubEndpoints("https://hub.example.com")).toEqual({
      httpBaseUrl: "https://hub.example.com",
      wsUrl: "wss://hub.example.com/ws/stream",
    });
    expect(normalizeHubEndpoints("wss://hub.example.com:8787/ws/stream")).toEqual({
      httpBaseUrl: "https://hub.example.com:8787",
      wsUrl: "wss://hub.example.com:8787/ws/stream",
    });
    expect(normalizeHubEndpoints("http://127.0.0.1:9000/")).toEqual({
      httpBaseUrl: "http://127.0.0.1:9000",
      wsUrl: "ws://127.0.0.1:9000/ws/stream",
    });
    expect(() => normalizeHubEndpoints("ftp://hub.example.com")).toThrow(/protocol/i);
    expect(() => normalizeHubEndpoints("https://user:pass@hub.example.com")).toThrow(/credentials/i);
  });

  it("multiplexes concurrent subscriptions over one authenticated WSS connection and preserves DecimalStr across HTTP & live", async () => {
    const hubMod = await loadHubModule();
    const binance = new FakeUpstreamFeed([BINANCE_BTC]);
    const okx = new FakeUpstreamFeed([OKX_BTC]);
    const baseTs = 1_700_000_000_000;
    binance.historicalBars = [makeBar(BINANCE_ID, baseTs, "95123.45678901", true, baseTs + 1_000)];
    binance.historicalDerivatives = [
      {
        instrumentId: BINANCE_ID,
        kind: "funding_rate",
        tsEvent: baseTs,
        tsAvailable: baseTs + 1_000,
        value: assertDecimalStr("0.00012345"),
      },
    ];

    const hub = await hubMod.startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: makeTempDir(),
      venueFeeds: { binance, okx },
    });
    cleanups.push(() => hub.close());

    const health = createRecordingHealthReporter();
    const feed = new RemoteHubMarketFeed({
      hubUrl: hub.baseUrl,
      authToken: TOKEN,
      health: health.reporter,
    });
    cleanups.push(() => feed.close());

    // HTTP discovery, bars, derivatives, and tickers preserve exact DecimalStr.
    const discovered = await feed.discoverInstruments("binance");
    expect(discovered.some((i) => i.instrumentId === BINANCE_ID)).toBe(true);

    const barsMeta = await feed.fetchHistoricalBarsWithMeta(BINANCE_BTC, "1m");
    expect(barsMeta.bars[0]?.close).toBe("95123.45678901");

    const derivs = await feed.fetchHistoricalDerivatives(BINANCE_BTC, ["funding_rate"]);
    expect(derivs[0]?.value).toBe("0.00012345");

    const tickers = await feed.fetchMarketTickerSnapshots("binance");
    expect(tickers[0]?.lastPrice).toBe("95500.12345");

    // Three concurrent subscriptions share ONE multiplexed WSS connection.
    const ac = new AbortController();
    cleanups.push(() => ac.abort());
    const gotBars: MarketTickEvent[] = [];
    const gotDerivs: DerivativeRecord[] = [];
    const gotTickers: MarketTickerSnapshot[] = [];

    const barLoop = (async () => {
      for await (const tick of feed.streamBars(BINANCE_BTC, "1m", ac.signal)) {
        gotBars.push(tick);
      }
    })();
    const derivLoop = (async () => {
      for await (const rec of feed.streamDerivatives(OKX_BTC, ["funding_rate"], ac.signal)) {
        gotDerivs.push(rec);
      }
    })();
    const tickerLoop = (async () => {
      for await (const batch of feed.streamMarketTickers("binance", ac.signal)) {
        gotTickers.push(...batch);
      }
    })();

    await waitForCondition(() => feed.isConnected);
    const hubHealth = await feed.fetchHubHealth();
    expect(hubHealth.wsClients).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 40));
    binance.barQueue(BINANCE_ID, "1m").push(makeTick(BINANCE_ID, baseTs + 60_000, "95200.0001", true));
    okx.derivQueue(OKX_ID, "funding_rate").push({
      instrumentId: OKX_ID,
      kind: "funding_rate",
      tsEvent: baseTs + 60_000,
      tsAvailable: baseTs + 60_200,
      value: assertDecimalStr("-0.00025"),
    });
    binance.tickerQueue.push([
      {
        instrumentId: BINANCE_ID,
        venue: "binance",
        symbol: "BTC/USDT:USDT",
        contractType: "perpetual",
        lastPrice: assertDecimalStr("95201.5"),
        priceChangePct24h: assertDecimalStr("2.1"),
        quoteVolume24h: assertDecimalStr("999999.99"),
        tsEvent: baseTs + 60_000,
        tsAvailable: baseTs + 60_300,
      },
    ]);

    await waitForCondition(
      () => gotBars.length === 1 && gotDerivs.length === 1 && gotTickers.length === 1,
    );
    expect(gotBars[0]!.bar.close).toBe("95200.0001");
    expect(gotDerivs[0]!.value).toBe("-0.00025");
    expect(gotTickers[0]!.lastPrice).toBe("95201.5");
    expect(feed.lastSeq).toBe(3);

    ac.abort();
    await Promise.allSettled([barLoop, derivLoop, tickerLoop]);
  });

  it("resumes (hubBootId, lastSeq) after disconnect with zero duplicates/gaps and zero redundant HTTP bar fetches", async () => {
    const hubMod = await loadHubModule();
    const binance = new FakeUpstreamFeed([BINANCE_BTC]);
    const okx = new FakeUpstreamFeed([OKX_BTC]);
    const nowTs = Date.now();
    const hub = await hubMod.startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: makeTempDir(),
      maxReplayChunkSize: 1,
      venueFeeds: { binance, okx },
      now: () => nowTs,
    });
    cleanups.push(() => hub.close());

    const WsCtor = loadWsCtor();
    const realWsSockets: TestWsLike[] = [];
    const health = createRecordingHealthReporter();

    // Proxy through real Hub WS connections while keeping a handle to force-drop the 1st connection.
    const feed = new RemoteHubMarketFeed({
      hubUrl: hub.baseUrl,
      authToken: TOKEN,
      health: health.reporter,
      reconnectBaseMs: 30,
      reconnectMaxMs: 60,
      wsFactory: (url, headers) => {
        const inner = new WsCtor(url, { headers });
        realWsSockets.push(inner);
        return inner;
      },
    });
    cleanups.push(() => feed.close());

    const ac = new AbortController();
    cleanups.push(() => ac.abort());
    const received: MarketTickEvent[] = [];
    let onReconnectedCalls = 0;
    const loop = (async () => {
      for await (const tick of feed.streamBars(BINANCE_BTC, "1m", ac.signal, {
        onReconnected: () => {
          onReconnectedCalls += 1;
        },
      })) {
        received.push(tick);
      }
    })();

    await waitForCondition(() => feed.isConnected && realWsSockets.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 35));
    binance.barQueue(BINANCE_ID, "1m").push(makeTick(BINANCE_ID, nowTs, "95001.1", true, nowTs + 100));
    await waitForCondition(() => received.length === 1 && feed.lastSeq === 1);

    // Force-drop the socket (simulating Wi-Fi drop / laptop sleep).
    realWsSockets[0]!.terminate();
    await waitForCondition(() => !feed.isConnected);

    // While client is offline, Hub buffers seq 2, 3, 4.
    const ch = formatBarChannel(BINANCE_ID, "1m");
    for (const seqOffset of [2, 3, 4]) {
      const ts = nowTs + seqOffset * 60_000;
      hub.store.append({
        channel: ch,
        venue: "binance",
        kind: "bar",
        tsEvent: ts,
        tsAvailable: ts + 100,
        payload: makeTick(BINANCE_ID, ts, `9500${seqOffset}.2`, true, ts + 100),
      });
    }

    // Client auto-reconnects, sends resume(hubBootId, 1, [ch]), replays 2,3,4 with ZERO HTTP calls.
    await waitForCondition(() => received.length === 4 && feed.lastSeq === 4);
    expect(received.map((r) => r.bar.close)).toEqual([
      "95001.1",
      "95002.2",
      "95003.2",
      "95004.2",
    ]);
    expect(binance.barFetchCalls).toHaveLength(0);
    expect(onReconnectedCalls).toBe(0);
    expect(health.listActive().some((a) => a.code === "HUB_CONNECTION_LOST")).toBe(false);

    ac.abort();
    await Promise.allSettled([loop]);
  });

  it("handles resume_reset (boot_mismatch and seq_evicted) via HTTP backfill while preserving exact DecimalStr and append-only timestamps", async () => {
    const hubMod = await loadHubModule();
    let clockTs = 1_700_000_000_000;
    const binance = new FakeUpstreamFeed([BINANCE_BTC]);
    const okx = new FakeUpstreamFeed([OKX_BTC]);
    const hub = await hubMod.startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: makeTempDir(),
      retentionMs: 48 * 60 * 60 * 1_000,
      barsCacheTtlMs: 0,
      venueFeeds: { binance, okx },
      now: () => clockTs,
    });
    cleanups.push(() => hub.close());

    const WsCtor = loadWsCtor();
    const sockets: TestWsLike[] = [];
    const resets: RemoteHubResumeResetEvent[] = [];
    const feed = new RemoteHubMarketFeed({
      hubUrl: hub.baseUrl,
      authToken: TOKEN,
      reconnectBaseMs: 30,
      reconnectMaxMs: 60,
      now: () => clockTs,
      onResumeReset: (ev) => resets.push(ev),
      wsFactory: (url, headers) => {
        const ws = new WsCtor(url, { headers });
        sockets.push(ws);
        return ws;
      },
    });
    cleanups.push(() => feed.close());

    const ac = new AbortController();
    cleanups.push(() => ac.abort());
    const received: MarketTickEvent[] = [];
    const loop = (async () => {
      for await (const tick of feed.streamBars(BINANCE_BTC, "1m", ac.signal)) {
        received.push(tick);
      }
    })();

    await waitForCondition(() => feed.isConnected && sockets.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 35));
    const ch = formatBarChannel(BINANCE_ID, "1m");
    binance
      .barQueue(BINANCE_ID, "1m")
      .push(makeTick(BINANCE_ID, clockTs, "95010.0001", true, clockTs + 500));
    await waitForCondition(() => received.length === 1 && feed.lastSeq === 1);

    // Disconnect, append seq 2 & 3, advance past 48h and prune so client's lastSeq=1 is evicted.
    const oldWs = sockets[0]!;
    clockTs += 48 * 60 * 60 * 1_000 + 120_000;
    const evictedBarTs = 1_700_000_000_000 + 60_000;
    const newerBarTs = clockTs;
    binance.historicalBars = [
      makeBar(BINANCE_ID, 1_700_000_000_000, "95010.0001", true, 1_700_000_000_500),
      makeBar(BINANCE_ID, evictedBarTs, "95011.0002", true, evictedBarTs + 500),
      makeBar(BINANCE_ID, newerBarTs, "95012.00034567", true, newerBarTs + 700),
    ];
    // Append seq 2 (old, will be pruned) and seq 3 (new, retained).
    hub.store.append({
      channel: ch,
      venue: "binance",
      kind: "bar",
      tsEvent: evictedBarTs,
      tsAvailable: evictedBarTs + 500,
      payload: makeTick(BINANCE_ID, evictedBarTs, "95011.0002", true, evictedBarTs + 500),
    });
    hub.store.append({
      channel: ch,
      venue: "binance",
      kind: "bar",
      tsEvent: newerBarTs,
      tsAvailable: newerBarTs + 700,
      payload: makeTick(BINANCE_ID, newerBarTs, "95012.00034567", true, newerBarTs + 700),
    });
    expect(hub.store.prune(clockTs)).toBe(2);

    oldWs.terminate();

    await waitForCondition(
      () => resets.some((r) => r.reason === "seq_evicted") && received.length >= 3,
    );
    expect(resets[0]!.reason).toBe("seq_evicted");
    expect(binance.barFetchCalls.length).toBeGreaterThanOrEqual(1);
    const backfilledBar = received.find((t) => t.tsEvent === newerBarTs);
    expect(backfilledBar?.bar.close).toBe("95012.00034567");
    expect(backfilledBar?.tsAvailable).toBe(newerBarTs + 700);
    expect(feed.lastSeq).toBe(3);

    // Also verify boot_mismatch when reconnecting to a fresh Hub instance with rotated hubBootId.
    await hub.close();
    const freshBarTs = newerBarTs + 60_000;
    binance.historicalBars = [
      ...binance.historicalBars,
      makeBar(BINANCE_ID, freshBarTs, "95099.99991234", true, freshBarTs + 800),
    ];
    const hub2 = await hubMod.startMarketHubServer({
      port: Number.parseInt(new URL(hub.baseUrl).port, 10),
      authToken: TOKEN,
      dataDir: makeTempDir(),
      barsCacheTtlMs: 0,
      venueFeeds: { binance, okx },
      now: () => freshBarTs + 1_000,
    });
    cleanups.push(() => hub2.close());

    await waitForCondition(
      () =>
        resets.some((r) => r.reason === "boot_mismatch") &&
        received.some((t) => t.tsEvent === freshBarTs),
    );
    expect(feed.hubBootId).toBe(hub2.hubBootId);
    expect(received.find((t) => t.tsEvent === freshBarTs)?.bar.close).toBe("95099.99991234");

    ac.abort();
    await Promise.allSettled([loop]);
  });

  it("distinguishes Hub link outages from upstream venue anomalies and detects silent half-open sockets via Ping/Pong", async () => {
    const hubMod = await loadHubModule();
    const binance = new FakeUpstreamFeed([BINANCE_BTC]);
    const okx = new FakeUpstreamFeed([OKX_BTC]);
    const hub = await hubMod.startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: makeTempDir(),
      venueFeeds: { binance, okx },
    });
    cleanups.push(() => hub.close());

    const health = createRecordingHealthReporter();
    const feed = new RemoteHubMarketFeed({
      hubUrl: hub.baseUrl,
      authToken: TOKEN,
      health: health.reporter,
    });
    cleanups.push(() => feed.close());

    // Simulate upstream OKX HTTP 451 while Hub connection remains healthy.
    hub.collector.recordUpstreamHttpFailure(
      "okx",
      "http:bars:OKX:BTC-USDT-PERP",
      new ExchangeAccessBlockedError({
        venue: "okx",
        scope: "rest:bars",
        status: 451,
        code: "EXCHANGE_GEO_BLOCKED",
        message: "HTTP 451 restricted location",
      }),
    );

    await feed.fetchHubHealth();
    const activeAfter451 = health.listActive();
    expect(activeAfter451.some((a) => a.code === "HUB_CONNECTION_LOST")).toBe(false);
    expect(activeAfter451.some((a) => a.code === "HUB_VENUE_DEGRADED" && a.venue === "okx")).toBe(
      true,
    );
    expect(isInstrumentAlertsPaused(OKX_ID, activeAfter451)).toBe(true);
    expect(isInstrumentAlertsPaused(BINANCE_ID, activeAfter451)).toBe(false);

    // Invalid token triggers HUB_AUTH_FAILED (critical).
    const badHealth = createRecordingHealthReporter();
    const badFeed = new RemoteHubMarketFeed({
      hubUrl: hub.baseUrl,
      authToken: "wrong-token",
      health: badHealth.reporter,
    });
    cleanups.push(() => badFeed.close());
    await expect(badFeed.fetchHubHealth()).rejects.toThrow(/401/);
    expect(badHealth.listActive().some((a) => a.code === "HUB_AUTH_FAILED")).toBe(true);

    // Silent half-open socket without pong terminates and reconnects via Ping/Pong keepalive.
    const controlledSockets: ControlledSocket[] = [];
    const kaHealth = createRecordingHealthReporter();
    const kaFeed = new RemoteHubMarketFeed({
      hubUrl: hub.baseUrl,
      authToken: TOKEN,
      health: kaHealth.reporter,
      pingIntervalMs: 40,
      pongTimeoutMs: 60,
      reconnectBaseMs: 30,
      reconnectMaxMs: 60,
      wsFactory: () => {
        const s = new ControlledSocket();
        controlledSockets.push(s);
        queueMicrotask(() => {
          s.open();
          s.emit("message", {
            data: JSON.stringify({ type: "welcome", hubBootId: "b1", headSeq: 0 }),
          });
        });
        return s;
      },
    });
    cleanups.push(() => kaFeed.close());

    const ac = new AbortController();
    cleanups.push(() => ac.abort());
    const loop = (async () => {
      for await (const _ of kaFeed.streamBars(BINANCE_BTC, "1m", ac.signal)) {
        // noop
      }
    })();

    await waitForCondition(() => controlledSockets.length >= 2 && controlledSockets[0]!.terminated);
    expect(controlledSockets[0]!.pings).toBeGreaterThanOrEqual(1);
    expect(
      kaHealth.history.some((h) => h.action === "report" && h.code === "HUB_CONNECTION_LOST" && !h.venue),
    ).toBe(true);

    ac.abort();
    await Promise.allSettled([loop]);
  });
});
