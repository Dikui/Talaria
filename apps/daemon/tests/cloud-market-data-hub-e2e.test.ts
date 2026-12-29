/**
 * End-to-end resilience & accuracy verification connecting a real in-process
 * `MarketHubServer` (loaded from `apps/market-hub/dist/index.js`) to local
 * `TalariaDataFoundation` + `DeterministicCore` + `SystemHealthMonitor` via
 * `RemoteHubMarketFeed`.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertDecimalStr,
  isInstrumentAlertsPaused,
  type BarRecord,
  type DerivativeKind,
  type Instrument,
  type MarketTickEvent,
  type Timeframe,
} from "@talaria/types";
import {
  DEFAULT_INSTRUMENTS,
  RemoteHubMarketFeed,
  TalariaDataFoundation,
  addExchangeDecimal,
  barCloseTs,
  formatBarChannel,
  formatDerivativeChannel,
  type HistoricalBarsFetchResult,
  type HistoricalQueryOptions,
  type MarketFeed,
  type RemoteHubResumeResetEvent,
  type WebSocketLike,
} from "@talaria/data-foundation";
import { ExchangeAccessBlockedError } from "@talaria/data-foundation/feeds";
import { DeterministicCore, PluginRegistry } from "@talaria/core";
import { SystemHealthMonitor } from "@talaria/health";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = path.resolve(__dirname, "../../..");
const WORKSPACE_PLUGINS_DIR = path.join(WORKSPACE_ROOT, "plugins");

const TOKEN = "e2e-cloud-hub-secret-2026";
const BINANCE_ID = "BINANCE:BTC-USDT-PERP";
const OKX_ID = "OKX:BTC-USDT-PERP";
const BINANCE_BTC: Instrument = DEFAULT_INSTRUMENTS.find((i) => i.instrumentId === BINANCE_ID)!;
const OKX_BTC: Instrument = DEFAULT_INSTRUMENTS.find((i) => i.instrumentId === OKX_ID)!;

// Aligned 15-minute UTC boundary (2023-11-14T22:15:00.000Z)
const BASE_15M_TS = 1_700_000_100_000;
const ONE_MIN_MS = 60_000;

interface TestWsLike extends WebSocketLike {
  terminate(): void;
  once(event: "unexpected-response", listener: (req: unknown, res: { readonly statusCode?: number }) => void): void;
  once(event: "open" | "error", listener: (arg?: unknown) => void): void;
}

type TestWsCtor = new (
  url: string,
  opts?: { readonly headers?: Readonly<Record<string, string>> },
) => TestWsLike;

interface StartedHubLike {
  readonly baseUrl: string;
  readonly wsUrl: string;
  readonly hubBootId: string;
  readonly store: {
    readonly headSeq: number;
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
    readonly now?: () => number;
    readonly venueFeeds: Readonly<Record<string, MarketFeed>>;
  }): Promise<StartedHubLike>;
}

async function loadHubModule(): Promise<HubModuleLike> {
  const url = pathToFileURL(path.join(WORKSPACE_ROOT, "apps/market-hub/dist/index.js")).href;
  return (await import(url)) as HubModuleLike;
}

function loadWsCtor(): TestWsCtor {
  const hubPkgPath = path.join(WORKSPACE_ROOT, "apps/market-hub/package.json");
  const hubReq = createRequire(hubPkgPath);
  const wsMod = hubReq("ws") as { readonly WebSocket: TestWsCtor };
  return wsMod.WebSocket;
}

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-hub-e2e-"));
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

class MockUpstreamFeed implements MarketFeed {
  readonly barQueues = new Map<string, PushQueue<MarketTickEvent>>();
  readonly barStreamSubscriptions: string[] = [];
  readonly barFetchCalls: string[] = [];
  historicalBars: BarRecord[] = [];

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

  async fetchHistoricalBars(
    instrument: Instrument,
    timeframe: Timeframe,
    options?: HistoricalQueryOptions,
  ): Promise<readonly BarRecord[]> {
    return (await this.fetchHistoricalBarsWithMeta(instrument, timeframe, options)).bars;
  }

  historicalBarsError: Error | null = null;
  historicalBarsDelayMs = 0;

  async fetchHistoricalBarsWithMeta(
    instrument: Instrument,
    timeframe: Timeframe,
    options?: HistoricalQueryOptions,
  ): Promise<HistoricalBarsFetchResult> {
    this.barFetchCalls.push(`${instrument.instrumentId}:${timeframe}`);
    if (this.historicalBarsDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.historicalBarsDelayMs));
    }
    if (this.historicalBarsError) {
      throw this.historicalBarsError;
    }
    const sinceTs = options?.sinceTs ?? 0;
    const untilTs = options?.untilTs ?? Number.MAX_SAFE_INTEGER;
    return {
      bars: this.historicalBars.filter(
        (b) =>
          b.instrumentId === instrument.instrumentId &&
          b.timeframe === timeframe &&
          b.tsEvent >= sinceTs &&
          b.tsEvent <= untilTs,
      ),
    };
  }

  async fetchHistoricalDerivatives(_inst: Instrument, _kinds: readonly DerivativeKind[]) {
    return [];
  }

  streamBars(instrument: Instrument, timeframe: Timeframe, signal?: AbortSignal) {
    this.barStreamSubscriptions.push(`${instrument.instrumentId}:${timeframe}`);
    return this.barQueue(instrument.instrumentId, timeframe).iterate(signal);
  }

  async discoverInstruments(): Promise<readonly Instrument[]> {
    return this.instruments;
  }

  async close(): Promise<void> {
    for (const q of this.barQueues.values()) q.close();
  }
}

function make1mBar(params: {
  readonly instrumentId?: string;
  readonly tsEvent: number;
  readonly tsAvailable?: number;
  readonly open: string;
  readonly high: string;
  readonly low: string;
  readonly close: string;
  readonly volume?: string;
  readonly quoteVolume?: string;
  readonly takerBuyVolume?: string;
  readonly isClosed?: boolean;
}): BarRecord {
  const tsAvailable = params.tsAvailable ?? params.tsEvent + ONE_MIN_MS;
  return {
    instrumentId: params.instrumentId ?? BINANCE_ID,
    timeframe: "1m",
    tsEvent: params.tsEvent,
    tsAvailable,
    open: assertDecimalStr(params.open),
    high: assertDecimalStr(params.high),
    low: assertDecimalStr(params.low),
    close: assertDecimalStr(params.close),
    volume: assertDecimalStr(params.volume ?? "1.25"),
    quoteVolume: assertDecimalStr(params.quoteVolume ?? "120000.5"),
    takerBuyVolume: assertDecimalStr(params.takerBuyVolume ?? "0.75"),
    isClosed: params.isClosed ?? true,
  };
}

function makeTick(bar: BarRecord): MarketTickEvent {
  return {
    instrumentId: bar.instrumentId,
    timeframe: bar.timeframe,
    tsEvent: bar.tsEvent,
    tsAvailable: bar.tsAvailable,
    bar,
    isBarClosed: bar.isClosed,
  };
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

async function createLocalStack(options: {
  readonly hubUrl: string;
  readonly authToken: string;
  readonly now: () => number;
  readonly wsFactory?: (url: string, headers: Readonly<Record<string, string>>) => WebSocketLike;
  readonly onResumeReset?: (event: RemoteHubResumeResetEvent) => void;
}) {
  const dataDir = makeTempDir();
  const healthMonitor = new SystemHealthMonitor({ dbPath: ":memory:", now: options.now });
  const feed = new RemoteHubMarketFeed({
    hubUrl: options.hubUrl,
    authToken: options.authToken,
    health: healthMonitor,
    now: options.now,
    reconnectBaseMs: 30,
    reconnectMaxMs: 60,
    ...(options.wsFactory ? { wsFactory: options.wsFactory } : {}),
    ...(options.onResumeReset ? { onResumeReset: options.onResumeReset } : {}),
  });
  const dataFoundation = new TalariaDataFoundation({
    dataDir,
    feed,
    health: healthMonitor,
    autoBackfillOnEmpty: false,
    now: options.now,
  });
  const registry = new PluginRegistry({
    pluginsDir: WORKSPACE_PLUGINS_DIR,
    userPluginsDir: path.join(dataDir, "user-plugins"),
  });
  const core = new DeterministicCore({
    dataFoundation,
    registry,
    dbPath: path.join(dataDir, "core_state.sqlite"),
    healthReporter: healthMonitor,
    healthReader: healthMonitor,
    enableMarketScanner: false,
    now: options.now,
  });
  await core.initialize();
  cleanups.push(async () => {
    core.close();
    await dataFoundation.close();
    await healthMonitor.close();
  });
  return { dataDir, healthMonitor, feed, dataFoundation, core };
}

function queryPitBars(
  df: TalariaDataFoundation,
  instrumentId: string,
  timeframe: Timeframe,
  cutoffTs: number,
) {
  return df.queryPit({
    instrumentId,
    timeframe,
    cutoffTs,
    limitBars: 200,
    includeDerivatives: false,
  });
}

class LocalHubSocket extends EventTarget {
  readonly sent: string[] = [];
  send(data: string) { this.sent.push(data); }
  ping() {}
  close() { this.dispatchEvent(new Event("close")); }
  receive(frame: object) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
  }
  welcome() {
    this.dispatchEvent(new Event("open"));
    this.receive({ type: "welcome", hubBootId: "same-hub", headSeq: 0 });
  }
}

describe("Cloud Market Data Hub E2E resilience and consolidation", () => {
  it("attributes a shared outage to the Hub once, retaining all streams and pausing alerts through replay", async () => {
    // Simulate a tunnel reset lasting longer than both 30s stream watchdogs.
    vi.useFakeTimers({ now: BASE_15M_TS });
    cleanups.push(() => { vi.useRealTimers(); });
    const sockets: LocalHubSocket[] = [];
    const health = new SystemHealthMonitor();
    cleanups.push(() => health.close());
    const fetch = vi.fn(async () => { throw new Error("Unexpected HTTP backfill"); });
    const feed = new RemoteHubMarketFeed({
      hubUrl: "https://hub.invalid",
      authToken: TOKEN,
      health,
      fetch,
      reconnectBaseMs: 44_900,
      wsFactory: () => {
        const socket = new LocalHubSocket();
        sockets.push(socket);
        return socket;
      },
    });
    const df = new TalariaDataFoundation({ dataDir: makeTempDir(), feed, health });
    cleanups.push(() => df.close());
    const ac = new AbortController();
    const bars = df.subscribeRealtime(BINANCE_ID, "1m", {
      signal: ac.signal, healPreSubscriptionGap: false,
    })[Symbol.asyncIterator]();
    const marks = df.subscribeDerivatives(BINANCE_ID, ["mark_price"], ac.signal)[Symbol.asyncIterator]();
    const nextBar = bars.next();
    const nextMark = marks.next();
    cleanups.push(() => ac.abort());
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]!.welcome();
    sockets[0]!.close();
    await vi.advanceTimersByTimeAsync(44_000);
    const active = health.listAnomalies({ status: "active" });
    expect(active.map((a) => a.code)).toEqual(["HUB_CONNECTION_LOST"]);
    expect(active[0]?.severity).toBe("error");
    expect(health.getInstrumentHealth(BINANCE_ID).pauseAlerts).toBe(true);
    expect(isInstrumentAlertsPaused(OKX_ID, active)).toBe(true);
    expect(df.getFeedStatuses().map((s) => s.mode)).toEqual(["RECONNECTING", "RECONNECTING"]);

    await vi.advanceTimersByTimeAsync(900);
    const resumed = sockets[1]!;
    resumed.welcome();
    const barChannel = formatBarChannel(BINANCE_ID, "1m");
    const markChannel = formatDerivativeChannel(BINANCE_ID, "mark_price");
    expect(JSON.parse(resumed.sent[0]!)).toMatchObject({
      type: "resume", lastSeq: 0, channels: expect.arrayContaining([barChannel, markChannel]),
    });
    expect(health.getInstrumentHealth(BINANCE_ID).pauseAlerts).toBe(true);
    resumed.receive({ type: "replay_start", hubBootId: "same-hub", fromSeq: 1, toSeq: 0 });
    expect(health.getInstrumentHealth(BINANCE_ID).pauseAlerts).toBe(true);
    resumed.receive({ type: "replay_complete", hubBootId: "same-hub", headSeq: 0 });
    // A watchdog tick can fall between replay_complete and the first live frame.
    await vi.advanceTimersByTimeAsync(150);
    expect(resumed.sent.map((msg) => JSON.parse(msg).type)).toEqual(["resume"]);
    resumed.receive({
      type: "event", seq: 1, channel: markChannel, tsAvailable: Date.now(),
      payload: { instrumentId: BINANCE_ID, kind: "mark_price", tsEvent: Date.now(),
        tsAvailable: Date.now(), value: "95000.0" },
    });
    resumed.receive({
      type: "event", seq: 0, replayable: false, channel: barChannel, tsAvailable: Date.now(),
      payload: makeTick(make1mBar({ tsEvent: BASE_15M_TS, tsAvailable: Date.now(), isClosed: false,
        open: "95000.0", high: "95000.0", low: "95000.0", close: "95000.0" })),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect((await nextBar).done).toBe(false);
    expect((await nextMark).done).toBe(false);
    expect(df.getFeedStatuses().map((s) => s.mode)).toEqual(["LIVE", "LIVE"]);
    expect(fetch).not.toHaveBeenCalled();
    expect(health.getSummary().status).toBe("healthy");
    expect(health.listAnomalies().map((a) => a.code)).toEqual(["HUB_CONNECTION_LOST"]);
  });

  it("uses one gap queue for incomplete replay, HTTP failure and later live bars", async () => {
    const start = BASE_15M_TS;
    vi.useFakeTimers({ now: start + 3 * ONE_MIN_MS });
    cleanups.push(() => { vi.useRealTimers(); });
    const sockets: LocalHubSocket[] = [];
    const bar = (offset: number) => make1mBar({
      tsEvent: start + offset * ONE_MIN_MS, open: "91000", high: "91001", low: "91000", close: "91001",
    });
    const fetch = vi.fn(async (url: string) => {
      if (!url.includes("/bars?")) throw new Error(`Unexpected request: ${url}`);
      if (fetch.mock.calls.length === 1) throw new Error("history unavailable");
      return { ok: true, status: 200, json: async () => ({ bars: [bar(0), bar(1)], degraded: false }) };
    });
    const feed = new RemoteHubMarketFeed({
      hubUrl: "https://hub.invalid", authToken: TOKEN, fetch, reconnectBaseMs: 25,
      wsFactory: () => {
        const socket = new LocalHubSocket();
        sockets.push(socket);
        return socket;
      },
    });
    const df = new TalariaDataFoundation({
      dataDir: makeTempDir(), feed, gapRetryBaseMs: 100, gapRetryMaxMs: 100,
    });
    cleanups.push(() => df.close());
    const ac = new AbortController();
    const channel = formatBarChannel(BINANCE_ID, "1m");
    const reader = df.subscribeRealtime(BINANCE_ID, "1m", {
      signal: ac.signal, healPreSubscriptionGap: false,
    })[Symbol.asyncIterator]();
    cleanups.push(() => ac.abort());
    const first = reader.next();
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]!.welcome();
    sockets[0]!.receive({ type: "event", seq: 1, channel, payload: makeTick(bar(0)), tsAvailable: bar(0).tsAvailable });
    await vi.advanceTimersByTimeAsync(0);
    expect((await first).value.tsEvent).toBe(start);
    sockets[0]!.close();
    await vi.advanceTimersByTimeAsync(25);
    const resumed = sockets[1]!;
    resumed.welcome();
    resumed.receive({
      type: "replay_start", hubBootId: "same-hub", fromSeq: 2, toSeq: 1, backfillChannels: [channel],
    });
    resumed.receive({ type: "replay_complete", hubBootId: "same-hub", headSeq: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(df.getFeedStatuses()[0]?.mode).toBe("STALE");
    expect(feed.isSharedLinkUnavailable()).toBe(false);
    const next = reader.next();
    resumed.receive({ type: "event", seq: 2, channel, payload: makeTick(bar(2)), tsAvailable: bar(2).tsAvailable });
    await vi.advanceTimersByTimeAsync(20);
    expect((await next).value.tsEvent).toBe(bar(2).tsEvent);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(fetch).toHaveBeenCalledTimes(2);
    const query = new URL(fetch.mock.calls[1]![0]).searchParams;
    expect(query.get("sinceTs")).toBe(String(start));
    expect(query.get("strictSince")).toBe("true");
    expect(df.getFeedStatuses()[0]?.mode).toBe("LIVE");
    expect((await queryPitBars(df, BINANCE_ID, "1m", Date.now())).bars.map((b) => b.tsEvent))
      .toEqual([bar(0).tsEvent, bar(1).tsEvent, bar(2).tsEvent]);
  });

  it("recovers from forced WSS disconnect and simulated 10-minute laptop sleep via seq replay with zero duplicates, gaps, or HTTP bar fetches", async () => {
    const hubMod = await loadHubModule();
    const WsCtor = loadWsCtor();
    const binance = new MockUpstreamFeed([BINANCE_BTC]);
    const okx = new MockUpstreamFeed([OKX_BTC]);
    const nowTs = BASE_15M_TS + 20 * ONE_MIN_MS;

    const hub = await hubMod.startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: makeTempDir(),
      maxReplayChunkSize: 2,
      venueFeeds: { binance, okx },
      now: () => nowTs,
    });
    cleanups.push(() => hub.close());

    let online = true;
    const sockets: TestWsLike[] = [];
    const stack = await createLocalStack({
      hubUrl: hub.baseUrl,
      authToken: TOKEN,
      now: () => nowTs,
      wsFactory: (url, headers) => {
        if (!online) throw new Error("laptop offline");
        const ws = new WsCtor(url, { headers });
        sockets.push(ws);
        return ws;
      },
    });

    await stack.dataFoundation.promoteToArchivedDataset(BINANCE_ID, "pinned_collector");
    await stack.core.setFocusedStreams([{ instrumentId: BINANCE_ID, timeframe: "1m" }]);
    await waitForCondition(() => stack.feed.isConnected && sockets.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 40));

    // Seed initial closed bar 0 live (canonical BINANCE:BTC-USDT-PERP priceScale = 1, tick = 0.1).
    const bar0 = make1mBar({
      tsEvent: BASE_15M_TS,
      open: "95000.0",
      high: "95010.0",
      low: "94990.0",
      close: "95005.2",
    });
    binance.barQueue(BINANCE_ID, "1m").push(makeTick(bar0));
    await waitForCondition(async () => {
      const snap = await queryPitBars(stack.dataFoundation, BINANCE_ID, "1m", nowTs);
      return snap.bars.length === 1 && stack.feed.lastSeq === 1;
    });

    // (a) Forced WSS disconnect -> 2 missed closed bars replayed cleanly with 0 HTTP fetches.
    online = false;
    sockets[0]!.terminate();
    await waitForCondition(() => !stack.feed.isConnected);
    for (let i = 1; i <= 2; i += 1) {
      const b = make1mBar({
        tsEvent: BASE_15M_TS + i * ONE_MIN_MS,
        open: "95005.2",
        high: `9501${i}.5`,
        low: "94995.0",
        close: `9501${i}.1`,
      });
      binance.barQueue(BINANCE_ID, "1m").push(makeTick(b));
    }
    await waitForCondition(() => hub.store.headSeq === 3, 1_000);
    expect(stack.feed.isConnected).toBe(false);
    online = true;
    await waitForCondition(async () => {
      const snap = await queryPitBars(stack.dataFoundation, BINANCE_ID, "1m", nowTs);
      return snap.bars.length === 3 && stack.feed.lastSeq === 3;
    });

    // (b) Simulated 10-minute laptop sleep/wake -> 10 closed 1m bars buffered & caught up <2s.
    const socketBeforeSleep = sockets[sockets.length - 1]!;
    online = false;
    socketBeforeSleep.terminate();
    await waitForCondition(() => !stack.feed.isConnected);
    const wakeStart = Date.now();
    for (let i = 3; i < 13; i += 1) {
      const b = make1mBar({
        tsEvent: BASE_15M_TS + i * ONE_MIN_MS,
        open: "95010.0",
        high: `${95020 + i}.0`,
        low: "95000.0",
        close: `${95015 + i}.4`,
      });
      binance.barQueue(BINANCE_ID, "1m").push(makeTick(b));
    }
    await waitForCondition(() => hub.store.headSeq === 13, 1_000);
    expect(stack.feed.isConnected).toBe(false);
    online = true;

    await waitForCondition(async () => {
      const snap = await queryPitBars(stack.dataFoundation, BINANCE_ID, "1m", nowTs);
      return snap.bars.length === 13 && stack.feed.lastSeq === 13;
    });
    const catchupMs = Date.now() - wakeStart;
    expect(catchupMs).toBeLessThan(2_000);

    const finalSnap = await queryPitBars(stack.dataFoundation, BINANCE_ID, "1m", nowTs);
    expect(finalSnap.bars.map((b) => b.tsEvent)).toEqual(
      Array.from({ length: 13 }, (_, idx) => BASE_15M_TS + idx * ONE_MIN_MS),
    );
    expect(finalSnap.bars[12]!.close).toBe("95027.4");
    expect(binance.barFetchCalls).toHaveLength(0);
    expect(
      stack.healthMonitor
        .listAnomalies({ status: "active" })
        .some((a) => a.code === "HUB_CONNECTION_LOST"),
    ).toBe(false);
  });

  it("recovers from Hub DB wipe (hubBootId rotation) via resume_reset + HTTP backfill while preserving exact DecimalStr and append-only bitemporal revisions", async () => {
    const hubMod = await loadHubModule();
    const binance = new MockUpstreamFeed([BINANCE_BTC]);
    const okx = new MockUpstreamFeed([OKX_BTC]);
    const bar0Ts = BASE_15M_TS;
    const bar1Ts = BASE_15M_TS + ONE_MIN_MS;
    const bar1InitialAvail = bar1Ts + ONE_MIN_MS;
    const bar1RevisionAvail = bar1Ts + 3 * ONE_MIN_MS;
    const clockTs = BASE_15M_TS + 10 * ONE_MIN_MS;
    let localNowTs = bar1InitialAvail;

    const hub1 = await hubMod.startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: makeTempDir(),
      barsCacheTtlMs: 0,
      venueFeeds: { binance, okx },
      now: () => clockTs,
    });
    const hubPort = Number.parseInt(new URL(hub1.baseUrl).port, 10);

    const resets: RemoteHubResumeResetEvent[] = [];
    const stack = await createLocalStack({
      hubUrl: hub1.baseUrl,
      authToken: TOKEN,
      now: () => localNowTs,
      onResumeReset: (ev) => resets.push(ev),
    });

    await stack.dataFoundation.promoteToArchivedDataset(BINANCE_ID, "pinned_collector");
    await stack.core.setFocusedStreams([{ instrumentId: BINANCE_ID, timeframe: "1m" }]);
    await waitForCondition(() => stack.feed.isConnected);
    await new Promise((resolve) => setTimeout(resolve, 40));

    const bar0 = make1mBar({
      tsEvent: bar0Ts,
      tsAvailable: bar0Ts + ONE_MIN_MS,
      open: "97000.0",
      high: "97010.0",
      low: "96990.0",
      close: "97001.1",
    });
    const bar1Initial = make1mBar({
      tsEvent: bar1Ts,
      tsAvailable: bar1InitialAvail,
      open: "97001.1",
      high: "97020.0",
      low: "96995.0",
      close: "97010.2",
    });
    binance.barQueue(BINANCE_ID, "1m").push(makeTick(bar0));
    binance.barQueue(BINANCE_ID, "1m").push(makeTick(bar1Initial));

    await waitForCondition(async () => {
      const snap = await queryPitBars(stack.dataFoundation, BINANCE_ID, "1m", bar1InitialAvail);
      return snap.bars.length === 2;
    });

    // Wipe Hub DB by closing hub1 and starting hub2 with a fresh empty dataDir on the same port.
    localNowTs = clockTs;
    const oldBootId = hub1.hubBootId;
    await hub1.close();

    const bar1Revision = make1mBar({
      tsEvent: bar1Ts,
      tsAvailable: bar1RevisionAvail,
      open: "97001.1",
      high: "97130.0",
      low: "96995.0",
      close: "97123.5",
    });
    const bar2 = make1mBar({
      tsEvent: BASE_15M_TS + 2 * ONE_MIN_MS,
      tsAvailable: BASE_15M_TS + 3 * ONE_MIN_MS + 10_000,
      open: "97123.5",
      high: "97200.0",
      low: "97100.0",
      close: "97150.9",
    });
    binance.historicalBars = [bar0, bar1Revision, bar2];

    const hub2 = await hubMod.startMarketHubServer({
      port: hubPort,
      authToken: TOKEN,
      dataDir: makeTempDir(),
      barsCacheTtlMs: 0,
      venueFeeds: { binance, okx },
      now: () => clockTs,
    });
    cleanups.push(() => hub2.close());
    expect(hub2.hubBootId).not.toBe(oldBootId);

    await waitForCondition(async () => {
      if (!resets.some((r) => r.reason === "boot_mismatch")) return false;
      const snap = await queryPitBars(stack.dataFoundation, BINANCE_ID, "1m", clockTs);
      return snap.bars.length === 3 && snap.bars[1]?.close === "97123.5";
    });

    expect(stack.feed.hubBootId).toBe(hub2.hubBootId);
    expect(binance.barFetchCalls).toHaveLength(1);

    // Earlier Point-in-Time Snapshot MUST still return the original revision of bar1!
    const earlierPit = await queryPitBars(stack.dataFoundation, BINANCE_ID, "1m", bar1InitialAvail);
    expect(earlierPit.bars).toHaveLength(2);
    expect(earlierPit.bars[1]!.close).toBe("97010.2");

    const latestPit = await queryPitBars(stack.dataFoundation, BINANCE_ID, "1m", clockTs);
    expect(latestPit.bars).toHaveLength(3);
    expect(latestPit.bars[1]!.close).toBe("97123.5");
    expect(latestPit.bars[2]!.close).toBe("97150.9");
  });

  it("isolates single-venue upstream stalls in SystemHealthMonitor and rejects invalid Bearer tokens with 401", async () => {
    const hubMod = await loadHubModule();
    const binance = new MockUpstreamFeed([BINANCE_BTC]);
    const okx = new MockUpstreamFeed([OKX_BTC]);
    const nowTs = BASE_15M_TS + 5 * ONE_MIN_MS;

    const hub = await hubMod.startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: makeTempDir(),
      venueFeeds: { binance, okx },
      now: () => nowTs,
    });
    cleanups.push(() => hub.close());

    // (e) Invalid Bearer token rejected with 401 on HTTP and WSS upgrade.
    const badHttp = await fetch(`${hub.baseUrl}/api/v1/health`, {
      headers: { Authorization: "Bearer invalid-token" },
    });
    expect(badHttp.status).toBe(401);

    const WsCtor = loadWsCtor();
    const badWsStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WsCtor(hub.wsUrl, {
        headers: { Authorization: "Bearer invalid-token" },
      });
      ws.once("unexpected-response", (_req, res) => {
        resolve(res.statusCode ?? 0);
        ws.terminate();
      });
      ws.once("open", () => reject(new Error("Should reject invalid token")));
      ws.once("error", () => {});
    });
    expect(badWsStatus).toBe(401);

    const badStack = await createLocalStack({
      hubUrl: hub.baseUrl,
      authToken: "invalid-token",
      now: () => nowTs,
    });
    await expect(badStack.feed.fetchHubHealth()).rejects.toThrow(/401/);
    expect(
      badStack.healthMonitor
        .listAnomalies({ status: "active" })
        .some((a) => a.code === "HUB_AUTH_FAILED" && a.severity === "critical"),
    ).toBe(true);

    // (d) Single-venue OKX 451 stall leaves Hub link and Binance stream healthy.
    const okStack = await createLocalStack({
      hubUrl: hub.baseUrl,
      authToken: TOKEN,
      now: () => nowTs,
    });
    await okStack.dataFoundation.promoteToArchivedDataset(BINANCE_ID, "pinned_collector");
    await okStack.core.setFocusedStreams([{ instrumentId: BINANCE_ID, timeframe: "1m" }]);
    await waitForCondition(() => okStack.feed.isConnected);
    await new Promise((resolve) => setTimeout(resolve, 40));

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

    await waitForCondition(() =>
      okStack.healthMonitor
        .listAnomalies({ status: "active" })
        .some((a) => a.code === "HUB_VENUE_DEGRADED" && a.venue === "okx"),
    );

    const active = okStack.healthMonitor.listAnomalies({ status: "active" });
    expect(active.some((a) => a.code === "HUB_CONNECTION_LOST")).toBe(false);
    expect(isInstrumentAlertsPaused(OKX_ID, active)).toBe(true);
    expect(isInstrumentAlertsPaused(BINANCE_ID, active)).toBe(false);

    // Binance keeps streaming live closed bars unaffected by OKX outage.
    const b = make1mBar({
      tsEvent: BASE_15M_TS,
      open: "95100.0",
      high: "95120.0",
      low: "95090.0",
      close: "95111.5",
    });
    binance.barQueue(BINANCE_ID, "1m").push(makeTick(b));
    await waitForCondition(async () => {
      const snap = await queryPitBars(okStack.dataFoundation, BINANCE_ID, "1m", nowTs);
      return snap.bars.length === 1 && snap.bars[0]!.close === "95111.5";
    });
  });

  it("subscribes focused intraday 5m and 15m streams directly to native channels over RemoteHubMarketFeed and satisfies Point-in-Time invariants", async () => {
    const hubMod = await loadHubModule();
    const binance = new MockUpstreamFeed([BINANCE_BTC]);
    const okx = new MockUpstreamFeed([OKX_BTC]);
    const nowTs = BASE_15M_TS + 20 * ONE_MIN_MS;
    const first5mCutoff = barCloseTs(BASE_15M_TS, "5m");
    let localNowTs = first5mCutoff;

    const hub = await hubMod.startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: makeTempDir(),
      venueFeeds: { binance, okx },
      now: () => nowTs,
    });
    cleanups.push(() => hub.close());

    const stack = await createLocalStack({
      hubUrl: hub.baseUrl,
      authToken: TOKEN,
      now: () => localNowTs,
    });
    await stack.dataFoundation.promoteToArchivedDataset(BINANCE_ID, "pinned_collector");
    await stack.core.setFocusedStreams([
      { instrumentId: BINANCE_ID, timeframe: "5m" },
      { instrumentId: BINANCE_ID, timeframe: "15m" },
    ]);
    await waitForCondition(() => stack.feed.isConnected);
    await new Promise((resolve) => setTimeout(resolve, 40));

    // Native 5m and 15m streams are subscribed directly upstream — no 1m synthesis stream.
    expect([...binance.barStreamSubscriptions].sort()).toEqual([
      `${BINANCE_ID}:15m`,
      `${BINANCE_ID}:5m`,
    ]);

    const bar5m0: BarRecord = {
      instrumentId: BINANCE_ID,
      timeframe: "5m",
      tsEvent: BASE_15M_TS,
      tsAvailable: barCloseTs(BASE_15M_TS, "5m"),
      open: assertDecimalStr("95000"),
      high: assertDecimalStr("95060.5"),
      low: assertDecimalStr("94990.2"),
      close: assertDecimalStr("95048.7"),
      volume: assertDecimalStr("10"),
      quoteVolume: assertDecimalStr("950001.25"),
      takerBuyVolume: assertDecimalStr("6.25"),
      isClosed: true,
    };
    const bar15m0: BarRecord = {
      instrumentId: BINANCE_ID,
      timeframe: "15m",
      tsEvent: BASE_15M_TS,
      tsAvailable: barCloseTs(BASE_15M_TS, "15m"),
      open: assertDecimalStr("95000"),
      high: assertDecimalStr("95160.5"),
      low: assertDecimalStr("94990.2"),
      close: assertDecimalStr("95148.7"),
      volume: assertDecimalStr("30"),
      quoteVolume: assertDecimalStr("2850003.75"),
      takerBuyVolume: assertDecimalStr("18.75"),
      isClosed: true,
    };
    binance.barQueue(BINANCE_ID, "5m").push(makeTick(bar5m0));
    await waitForCondition(async () => {
      const snap5m = await queryPitBars(stack.dataFoundation, BINANCE_ID, "5m", first5mCutoff);
      return snap5m.bars.length === 1;
    });

    localNowTs = barCloseTs(BASE_15M_TS, "15m");
    binance.barQueue(BINANCE_ID, "15m").push(makeTick(bar15m0));

    await waitForCondition(async () => {
      const snap5m = await queryPitBars(stack.dataFoundation, BINANCE_ID, "5m", nowTs);
      const snap15m = await queryPitBars(stack.dataFoundation, BINANCE_ID, "15m", nowTs);
      return snap5m.bars.length === 1 && snap15m.bars.length === 1;
    });

    const full5m = await queryPitBars(stack.dataFoundation, BINANCE_ID, "5m", nowTs);
    const full15m = await queryPitBars(stack.dataFoundation, BINANCE_ID, "15m", nowTs);
    expect(full5m.bars[0]).toMatchObject({
      tsEvent: BASE_15M_TS,
      open: "95000",
      high: "95060.5",
      low: "94990.2",
      close: "95048.7",
      volume: "10",
      isClosed: true,
    });
    expect(full15m.bars[0]).toMatchObject({
      tsEvent: BASE_15M_TS,
      open: "95000",
      high: "95160.5",
      low: "94990.2",
      close: "95148.7",
      volume: "30",
      isClosed: true,
    });

    // Point-in-Time Snapshot invariance: cutoff right after first 5m bar excludes later 15m close.
    const pit5m = await queryPitBars(stack.dataFoundation, BINANCE_ID, "5m", first5mCutoff);
    const pit15m = await queryPitBars(stack.dataFoundation, BINANCE_ID, "15m", first5mCutoff);
    expect(pit5m.bars).toHaveLength(1);
    expect(pit5m.bars[0]!.close).toBe("95048.7");
    expect(pit15m.bars).toHaveLength(0);
  });

  it("handles real-Hub WSS 401 probe, 502 UPSTREAM_ERROR isolation, initial health push, and resume_reset live buffering", async () => {
    const hubMod = await loadHubModule();
    const binance = new MockUpstreamFeed([BINANCE_BTC]);
    const okx = new MockUpstreamFeed([OKX_BTC]);
    let clockTs = BASE_15M_TS;

    const hub = await hubMod.startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: makeTempDir(),
      retentionMs: 48 * 60 * 60 * 1_000,
      maxReplayChunkSize: 1,
      barsCacheTtlMs: 0,
      venueFeeds: { binance, okx },
      now: () => clockTs,
    });
    cleanups.push(() => hub.close());

    // 1) Real RemoteHubMarketFeed default undici WSS 401 probe reports HUB_AUTH_FAILED and stops retrying.
    const authHealth = new SystemHealthMonitor({ dbPath: ":memory:", now: () => clockTs });
    cleanups.push(() => authHealth.close());
    const badFeed = new RemoteHubMarketFeed({
      hubUrl: hub.baseUrl,
      authToken: "bad-e2e-token",
      health: authHealth,
      reconnectBaseMs: 30,
      reconnectMaxMs: 60,
    });
    cleanups.push(() => badFeed.close());
    const badAc = new AbortController();
    cleanups.push(() => badAc.abort());
    const badLoop = (async () => {
      for await (const _ of badFeed.streamBars(BINANCE_BTC, "1m", badAc.signal)) {
        // noop
      }
    })();
    await waitForCondition(() =>
      authHealth.listAnomalies({ status: "active" }).some((a) => a.code === "HUB_AUTH_FAILED"),
    );
    expect(
      authHealth.listAnomalies({ status: "active" }).some((a) => a.code === "HUB_CONNECTION_LOST"),
    ).toBe(false);
    badAc.abort();
    await Promise.allSettled([badLoop]);

    // 2) Upstream 502 UPSTREAM_ERROR isolates to venue health without triggering HUB_CONNECTION_LOST.
    const okHealth = new SystemHealthMonitor({ dbPath: ":memory:", now: () => clockTs });
    cleanups.push(() => okHealth.close());
    const okFeed = new RemoteHubMarketFeed({
      hubUrl: hub.baseUrl,
      authToken: TOKEN,
      health: okHealth,
      reconnectBaseMs: 30,
      reconnectMaxMs: 60,
    });
    cleanups.push(() => okFeed.close());
    okx.historicalBarsError = new Error("OKX REST socket hang up");
    await expect(okFeed.fetchHistoricalBars(OKX_BTC, "1m")).rejects.toThrow(/Hub HTTP 502/);
    await waitForCondition(() =>
      okHealth
        .listAnomalies({ status: "active" })
        .some((a) => a.code === "HUB_VENUE_DEGRADED" && a.venue === "okx"),
    );
    expect(
      okHealth.listAnomalies({ status: "active" }).some((a) => a.code === "HUB_CONNECTION_LOST"),
    ).toBe(false);
    okx.historicalBarsError = null;

    // 3) Client connecting AFTER OKX degraded receives initial health frame immediately after welcome.
    const resets: RemoteHubResumeResetEvent[] = [];
    const WsCtor = loadWsCtor();
    const clientSockets: TestWsLike[] = [];
    const streamFeed = new RemoteHubMarketFeed({
      hubUrl: hub.baseUrl,
      authToken: TOKEN,
      health: okHealth,
      reconnectBaseMs: 30,
      reconnectMaxMs: 60,
      onResumeReset: (ev) => resets.push(ev),
      wsFactory: (url, headers) => {
        const ws = new WsCtor(url, { headers });
        clientSockets.push(ws);
        return ws;
      },
    });
    cleanups.push(() => streamFeed.close());
    const streamAc = new AbortController();
    cleanups.push(() => streamAc.abort());
    const received: MarketTickEvent[] = [];
    const streamLoop = (async () => {
      for await (const tick of streamFeed.streamBars(BINANCE_BTC, "1m", streamAc.signal)) {
        received.push(tick);
      }
    })();

    await waitForCondition(() => streamFeed.isConnected && clientSockets.length === 1);
    await waitForCondition(() => streamFeed.getVenueHealthSnapshot().okx?.status === "degraded");

    // 4) Seed T=0, then simulate >48h eviction + slow HTTP backfill returning T+1..T+3 while live T+4 arrives.
    const ch = formatBarChannel(BINANCE_ID, "1m");
    const t0 = make1mBar({ tsEvent: BASE_15M_TS, open: "95000", high: "95000", low: "95000", close: "95000" });
    binance.barQueue(BINANCE_ID, "1m").push(makeTick(t0));
    await waitForCondition(() => received.length === 1);

    const oldSocket = clientSockets[0]!;
    clockTs += 48 * 60 * 60 * 1_000 + 10 * ONE_MIN_MS;
    const t1 = make1mBar({ tsEvent: BASE_15M_TS + ONE_MIN_MS, open: "95001", high: "95001", low: "95001", close: "95001" });
    const t2 = make1mBar({ tsEvent: BASE_15M_TS + 2 * ONE_MIN_MS, open: "95002", high: "95002", low: "95002", close: "95002" });
    const t3 = make1mBar({ tsEvent: BASE_15M_TS + 3 * ONE_MIN_MS, open: "95003", high: "95003", low: "95003", close: "95003" });
    const t4 = make1mBar({ tsEvent: BASE_15M_TS + 4 * ONE_MIN_MS, open: "95004", high: "95004", low: "95004", close: "95004" });
    binance.historicalBars = [t0, t1, t2, t3];
    binance.historicalBarsDelayMs = 150;
    hub.store.append({
      channel: ch,
      venue: "binance",
      kind: "bar",
      tsEvent: t1.tsEvent,
      tsAvailable: t1.tsAvailable,
      payload: makeTick(t1),
    });
    hub.store.append({
      channel: ch,
      venue: "binance",
      kind: "bar",
      tsEvent: clockTs,
      tsAvailable: clockTs,
      payload: makeTick(t3),
    });
    expect(hub.store.prune(clockTs)).toBe(2);

    oldSocket.terminate();
    await waitForCondition(() => resets.some((r) => r.reason === "seq_evicted"));
    // Push live T+4 while delayed HTTP backfill (T+1..T+3) is still running.
    await new Promise((resolve) => setTimeout(resolve, 25));
    binance.barQueue(BINANCE_ID, "1m").push(makeTick(t4));

    await waitForCondition(() => received.length === 5);
    expect(received.map((r) => r.bar.close)).toEqual(["95000", "95001", "95002", "95003", "95004"]);

    streamAc.abort();
    await Promise.allSettled([streamLoop]);
  });
});
