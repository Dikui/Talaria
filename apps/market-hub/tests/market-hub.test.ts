import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import {
  CcxtOkxFeed,
  DEFAULT_INSTRUMENTS,
  ExchangeAccessBlockedError,
  formatBarChannel,
  formatDerivativeChannel,
  formatTickersChannel,
  type BarStreamCallbacks,
  type HistoricalBarsFetchResult,
  type HistoricalQueryOptions,
  type HubBarsResponse,
  type HubDerivativesResponse,
  type HubHealthResponse,
  type HubInstrumentsResponse,
  type HubServerFrame,
  type HubTickersResponse,
  type MarketFeed,
} from "@talaria/data-foundation/feeds";
import {
  assertDecimalStr,
  type BarRecord,
  type DerivativeKind,
  type DerivativeRecord,
  type Instrument,
  type MarketTickEvent,
  type MarketTickerSnapshot,
  type Timeframe,
} from "@talaria/types";
import { SystemHealthMonitor } from "@talaria/health";
import { MarketHubServer, startMarketHubServer, type StartedMarketHubServer } from "../src/index.js";

const TOKEN = "test-hub-bearer-token-9f8e7d";

const BINANCE_ID = "BINANCE:BTC-USDT-PERP";
const OKX_ID = "OKX:BTC-USDT-PERP";
const BYBIT_ID = "BYBIT:BTC-USDT-PERP";

const BINANCE_BTC: Instrument = DEFAULT_INSTRUMENTS.find(
  (inst) => inst.instrumentId === BINANCE_ID,
)!;
const OKX_BTC: Instrument = DEFAULT_INSTRUMENTS.find(
  (inst) => inst.instrumentId === OKX_ID,
)!;
const BYBIT_BTC: Instrument = {
  ...BINANCE_BTC,
  instrumentId: BYBIT_ID,
  venue: "bybit",
  symbol: "BTC/USDT:USDT",
};

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-market-hub-test-"));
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
  private failure: Error | null = null;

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

  fail(err: Error): void {
    this.failure = err;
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
      while (!signal?.aborted) {
        if (this.items.length > 0) {
          yield this.items.shift()!;
          continue;
        }
        if (this.ended) {
          if (this.failure) {
            throw this.failure;
          }
          return;
        }
        const next = await new Promise<IteratorResult<T>>((resolve) => {
          this.waiters.push(resolve);
        });
        if (signal?.aborted || next.done) {
          if (this.failure && !signal?.aborted) {
            throw this.failure;
          }
          return;
        }
        yield next.value;
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }
}

class FakeVenueFeed implements MarketFeed {
  readonly barQueues = new Map<string, PushQueue<MarketTickEvent>>();
  readonly derivQueues = new Map<string, PushQueue<DerivativeRecord>>();
  readonly tickerQueue = new PushQueue<readonly MarketTickerSnapshot[]>();
  readonly barFetchCalls: string[] = [];
  readonly derivFetchCalls: string[] = [];
  readonly tickerFetchCalls: string[] = [];

  historicalBarsHandler: (
    instrument: Instrument,
    timeframe: Timeframe,
    options?: HistoricalQueryOptions,
  ) => Promise<HistoricalBarsFetchResult> = async (instrument, timeframe) => ({
    bars: [makeBar(instrument.instrumentId, timeframe, 1_700_000_000_000, "95123.45678901", true)],
  });

  historicalDerivsHandler: (
    instrument: Instrument,
    kinds: readonly DerivativeKind[],
    options?: HistoricalQueryOptions,
  ) => Promise<readonly DerivativeRecord[]> = async (instrument, kinds) =>
    kinds.map((kind) => makeDerivative(instrument.instrumentId, kind, 1_700_000_000_000, "0.00012345"));

  tickerSnapshotsHandler: (venue: string) => Promise<readonly MarketTickerSnapshot[]> = async (
    venue,
  ) => [makeTicker(venue, venue === "binance" ? BINANCE_ID : OKX_ID, "95000.1234", 1_700_000_000_000)];

  constructor(private readonly venue: string, private readonly instruments: readonly Instrument[]) {}

  getBarQueue(instrumentId: string, timeframe: Timeframe): PushQueue<MarketTickEvent> {
    const key = `${instrumentId}:${timeframe}`;
    let q = this.barQueues.get(key);
    if (!q) {
      q = new PushQueue();
      this.barQueues.set(key, q);
    }
    return q;
  }

  getDerivQueue(instrumentId: string, kind: DerivativeKind): PushQueue<DerivativeRecord> {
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
    const res = await this.fetchHistoricalBarsWithMeta(instrument, timeframe, options);
    return res.bars;
  }

  async fetchHistoricalBarsWithMeta(
    instrument: Instrument,
    timeframe: Timeframe,
    options?: HistoricalQueryOptions,
  ): Promise<HistoricalBarsFetchResult> {
    this.barFetchCalls.push(`${instrument.instrumentId}:${timeframe}`);
    return await this.historicalBarsHandler(instrument, timeframe, options);
  }

  async fetchHistoricalDerivatives(
    instrument: Instrument,
    kinds: readonly DerivativeKind[],
    options?: HistoricalQueryOptions,
  ): Promise<readonly DerivativeRecord[]> {
    this.derivFetchCalls.push(`${instrument.instrumentId}:${kinds.join(",")}`);
    return await this.historicalDerivsHandler(instrument, kinds, options);
  }

  streamBars(
    instrument: Instrument,
    timeframe: Timeframe,
    signal?: AbortSignal,
    _callbacks?: BarStreamCallbacks,
  ): AsyncIterable<MarketTickEvent> {
    return this.getBarQueue(instrument.instrumentId, timeframe).iterate(signal);
  }

  streamDerivatives(
    instrument: Instrument,
    kinds: readonly DerivativeKind[],
    signal?: AbortSignal,
  ): AsyncIterable<DerivativeRecord> {
    return this.getDerivQueue(instrument.instrumentId, kinds[0]!).iterate(signal);
  }

  async fetchMarketTickerSnapshots(venue: string): Promise<readonly MarketTickerSnapshot[]> {
    this.tickerFetchCalls.push(venue);
    return await this.tickerSnapshotsHandler(venue);
  }

  streamMarketTickers(
    _venue: string,
    signal?: AbortSignal,
  ): AsyncIterable<readonly MarketTickerSnapshot[]> {
    return this.tickerQueue.iterate(signal);
  }

  discoverInstrumentsHandler: (venue: string) => Promise<readonly Instrument[]> = async () =>
    this.instruments;
  closeCalls = 0;

  async discoverInstruments(venue: string): Promise<readonly Instrument[]> {
    return await this.discoverInstrumentsHandler(venue);
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
    for (const q of this.barQueues.values()) q.close();
    for (const q of this.derivQueues.values()) q.close();
    this.tickerQueue.close();
  }
}

function makeBar(
  instrumentId: string,
  timeframe: Timeframe,
  tsEvent: number,
  close: string,
  isClosed: boolean,
  tsAvailable = tsEvent + 1_000,
): BarRecord {
  return {
    instrumentId,
    timeframe,
    tsEvent,
    tsAvailable,
    open: assertDecimalStr(close),
    high: assertDecimalStr(close),
    low: assertDecimalStr(close),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("123.456789"),
    quoteVolume: assertDecimalStr("11743567.890123"),
    isClosed,
  };
}

function makeTick(
  instrumentId: string,
  timeframe: Timeframe,
  tsEvent: number,
  close: string,
  isClosed: boolean,
  tsAvailable = tsEvent + 1_000,
): MarketTickEvent {
  return {
    instrumentId,
    timeframe,
    tsEvent,
    tsAvailable,
    bar: makeBar(instrumentId, timeframe, tsEvent, close, isClosed, tsAvailable),
    isBarClosed: isClosed,
  };
}

function makeDerivative(
  instrumentId: string,
  kind: DerivativeKind,
  tsEvent: number,
  value: string,
  tsAvailable = tsEvent + 500,
): DerivativeRecord {
  return {
    instrumentId,
    kind,
    tsEvent,
    tsAvailable,
    value: assertDecimalStr(value),
  };
}

function makeTicker(
  venue: string,
  instrumentId: string,
  lastPrice: string,
  tsEvent: number,
  tsAvailable = tsEvent + 500,
): MarketTickerSnapshot {
  const symbol = instrumentId.slice(instrumentId.indexOf(":") + 1);
  return {
    instrumentId,
    venue,
    symbol,
    contractType: "perpetual",
    lastPrice: assertDecimalStr(lastPrice),
    priceChangePct24h: assertDecimalStr("2.345"),
    quoteVolume24h: assertDecimalStr("987654321.12345"),
    tsEvent,
    tsAvailable,
  };
}

interface TestWsClient {
  readonly ws: WebSocket;
  readonly frames: HubServerFrame[];
  send(frame: unknown): void;
  waitFor(predicate: (frame: HubServerFrame) => boolean, timeoutMs?: number): Promise<HubServerFrame>;
  waitForCount(count: number, timeoutMs?: number): Promise<HubServerFrame[]>;
  close(): Promise<void>;
}

async function connectWs(
  url: string,
  options?: {
    readonly token?: string;
    readonly autoPong?: boolean;
    readonly perMessageDeflate?: boolean;
    readonly captureSocket?: (socket: Socket) => void;
  },
): Promise<TestWsClient> {
  const headers: Record<string, string> = {};
  if (options?.token !== undefined) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  const ws = new WebSocket(url, {
    headers,
    autoPong: options?.autoPong ?? true,
    perMessageDeflate: options?.perMessageDeflate ?? true,
  });
  const frames: HubServerFrame[] = [];
  if (options?.captureSocket) ws.once("upgrade", (response) => options.captureSocket!(response.socket));
  const listeners = new Set<() => void>();

  ws.on("message", (data) => {
    const parsed = JSON.parse(data.toString()) as HubServerFrame;
    frames.push(parsed);
    for (const listener of [...listeners]) {
      listener();
    }
  });

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", (err) => reject(err));
  });

  const client: TestWsClient = {
    ws,
    frames,
    send(frame: unknown) {
      ws.send(JSON.stringify(frame));
    },
    async waitFor(predicate, timeoutMs = 5_000) {
      const existing = frames.find(predicate);
      if (existing) return existing;
      return await new Promise<HubServerFrame>((resolve, reject) => {
        const timer = setTimeout(() => {
          listeners.delete(check);
          reject(new Error(`Timed out waiting for WS frame. Seen: ${JSON.stringify(frames)}`));
        }, timeoutMs);
        const check = (): void => {
          const hit = frames.find(predicate);
          if (hit) {
            clearTimeout(timer);
            listeners.delete(check);
            resolve(hit);
          }
        };
        listeners.add(check);
      });
    },
    async waitForCount(count, timeoutMs = 5_000) {
      if (frames.length >= count) return frames;
      return await new Promise<HubServerFrame[]>((resolve, reject) => {
        const timer = setTimeout(() => {
          listeners.delete(check);
          reject(
            new Error(`Timed out waiting for ${count} WS frames (got ${frames.length}).`),
          );
        }, timeoutMs);
        const check = (): void => {
          if (frames.length >= count) {
            clearTimeout(timer);
            listeners.delete(check);
            resolve(frames);
          }
        };
        listeners.add(check);
      });
    },
    async close() {
      if (ws.readyState === WebSocket.CLOSED) return;
      await new Promise<void>((resolve) => {
        ws.once("close", () => resolve());
        ws.close();
      });
    },
  };
  cleanups.push(() => client.close());
  return client;
}

describe("MarketHubServer", () => {
  it("reports the entire retained sequence range without querying hub_events on health checks", async () => {
    const hub = await startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: makeTempDir(),
      venueFeeds: { binance: new FakeVenueFeed("binance", [BINANCE_BTC]) },
      maxMemoryEvents: 100,
      retentionMs: 1_000,
      now: () => 1_000,
    });
    cleanups.push(() => hub.close());
    const append = (ts: number) => hub.store.append({
      channel: formatBarChannel(BINANCE_ID, "1m"),
      venue: "binance",
      kind: "bar",
      tsEvent: ts,
      tsAvailable: ts,
      payload: makeTick(BINANCE_ID, "1m", ts, "95000", true, ts),
    });
    const check = async (minSeq: number, headSeq: number, bufferedEvents: number) => {
      // The health endpoint previously scanned the full 48-hour SQLite index per request.
      const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
      try {
        const response = await fetch(`${hub.baseUrl}/api/v1/health`, {
          headers: { Authorization: `Bearer ${TOKEN}` },
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ minSeq, headSeq, bufferedEvents });
        expect(prepare.mock.calls.filter(([sql]) => /\bhub_events\b/i.test(sql))).toEqual([]);
      } finally {
        prepare.mockRestore();
      }
    };

    await check(0, 0, 0);
    for (let ts = 1; ts <= 103; ts++) append(ts);
    await check(1, 103, 103);
    hub.store.prune(1_003);
    await check(3, 103, 101);
    hub.store.prune(1_104);
    await check(103, 103, 0);
    append(1_105);
    await check(104, 104, 1);
  });

  it("rejects missing or invalid Bearer tokens with 401 on HTTP endpoints and WSS upgrade", async () => {
    const dir = makeTempDir();
    const binanceFeed = new FakeVenueFeed("binance", [BINANCE_BTC]);
    const okxFeed = new FakeVenueFeed("okx", [OKX_BTC]);
    const hub = await startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: dir,
      venueFeeds: { binance: binanceFeed, okx: okxFeed },
    });
    cleanups.push(() => hub.close());

    const paths = [
      "/api/v1/health",
      "/api/v1/instruments",
      `/api/v1/bars?instrumentId=${BINANCE_ID}&timeframe=1m`,
      `/api/v1/derivatives?instrumentId=${BINANCE_ID}`,
      "/api/v1/tickers?venue=binance",
    ];
    for (const p of paths) {
      const missing = await fetch(`${hub.baseUrl}${p}`);
      expect(missing.status, `missing auth for ${p}`).toBe(401);

      const wrong = await fetch(`${hub.baseUrl}${p}`, {
        headers: { Authorization: "Bearer wrong-token" },
      });
      expect(wrong.status, `wrong auth for ${p}`).toBe(401);

      const queryBypass = await fetch(`${hub.baseUrl}${p}${p.includes("?") ? "&" : "?"}token=${TOKEN}`);
      expect(queryBypass.status, `query token must not bypass auth for ${p}`).toBe(401);
    }

    const wsStatusNoAuth = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(hub.wsUrl);
      ws.once("unexpected-response", (_req, res) => {
        resolve(res.statusCode ?? 0);
        ws.terminate();
      });
      ws.once("open", () => reject(new Error("Should not open without auth")));
      ws.once("error", () => {});
    });
    expect(wsStatusNoAuth).toBe(401);

    const wsStatusBadAuth = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`${hub.wsUrl}?token=${TOKEN}`, {
        headers: { Authorization: "Bearer bad" },
      });
      ws.once("unexpected-response", (_req, res) => {
        resolve(res.statusCode ?? 0);
        ws.terminate();
      });
      ws.once("open", () => reject(new Error("Should not open with bad auth")));
      ws.once("error", () => {});
    });
    expect(wsStatusBadAuth).toBe(401);
  });

  it("multiplexes Binance, OKX, and Bybit slots with strict venue isolation and skips persisting unclosed bars", async () => {
    const dir = makeTempDir();
    const binanceFeed = new FakeVenueFeed("binance", [BINANCE_BTC]);
    const okxFeed = new FakeVenueFeed("okx", [OKX_BTC]);
    const bybitFeed = new FakeVenueFeed("bybit", [BYBIT_BTC]);
    const hub = await startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: dir,
      venueFeeds: { binance: binanceFeed, okx: okxFeed, bybit: bybitFeed },
      instruments: [BYBIT_BTC],
    });
    cleanups.push(() => hub.close());

    const client = await connectWs(hub.wsUrl, { token: TOKEN });
    const welcome = await client.waitFor((f) => f.type === "welcome");
    expect(welcome).toEqual({
      type: "welcome",
      hubBootId: hub.hubBootId,
      headSeq: 0,
    });

    const binanceBarCh = formatBarChannel(BINANCE_ID, "1m");
    const okxDerivCh = formatDerivativeChannel(OKX_ID, "funding_rate");
    const bybitTickerCh = formatTickersChannel("bybit");

    client.send({
      type: "subscribe",
      channels: [binanceBarCh, okxDerivCh, bybitTickerCh],
    });

    await new Promise((resolve) => setTimeout(resolve, 40));

    // Unclosed forming bar arrives live as non-replayable seq:0 and must NOT enter SQLite buffer.
    binanceFeed.getBarQueue(BINANCE_ID, "1m").push(
      makeTick(BINANCE_ID, "1m", 1_700_000_000_000, "95001.25", false),
    );
    // Cross-venue spoofed tick injected on Binance stream must be dropped.
    binanceFeed.getBarQueue(BINANCE_ID, "1m").push(
      makeTick(OKX_ID, "1m", 1_700_000_000_000, "99999.99", true),
    );
    // Real closed Binance bar gets seq 1.
    binanceFeed.getBarQueue(BINANCE_ID, "1m").push(
      makeTick(BINANCE_ID, "1m", 1_700_000_000_000, "95002.50000001", true),
    );
    // OKX derivative gets seq 2.
    okxFeed.getDerivQueue(OKX_ID, "funding_rate").push(
      makeDerivative(OKX_ID, "funding_rate", 1_700_000_001_000, "0.000125"),
    );
    // Bybit ticker batch (with spoofed binance item stripped out) streams ephemerally (seq:0, replayable:false)
    // and updates hub_latest_tickers without bloating hub_events.
    const tickerNowTs = Date.now();
    bybitFeed.tickerQueue.push([
      makeTicker("binance", BINANCE_ID, "111.11", tickerNowTs),
      makeTicker("bybit", BYBIT_ID, "95003.75", tickerNowTs),
    ]);

    await client.waitFor(
      () =>
        client.frames.some((f) => f.type === "event" && f.seq === 2) &&
        client.frames.some(
          (f) =>
            f.type === "event" &&
            f.channel === bybitTickerCh &&
            f.replayable === false &&
            f.seq === 0,
        ),
    );

    const events = client.frames.filter(
      (f): f is Extract<HubServerFrame, { type: "event" }> => f.type === "event",
    );
    expect(events).toHaveLength(4);
    const ephemeralEvents = events.filter((e) => e.replayable === false);
    expect(ephemeralEvents).toHaveLength(2);
    expect(ephemeralEvents.map((e) => e.channel)).toEqual([binanceBarCh, bybitTickerCh]);
    expect(ephemeralEvents.every((e) => e.seq === 0)).toBe(true);

    const persistedEvents = events.filter((e) => e.replayable !== false);
    expect(persistedEvents.map((e) => e.seq)).toEqual([1, 2]);
    expect(new Set(persistedEvents.map((e) => e.channel))).toEqual(
      new Set([binanceBarCh, okxDerivCh]),
    );
    const bybitEvent = ephemeralEvents.find((e) => e.channel === bybitTickerCh)!;
    expect(bybitEvent.payload as MarketTickerSnapshot[]).toHaveLength(1);
    expect((bybitEvent.payload as MarketTickerSnapshot[])[0]!.venue).toBe("bybit");

    // Verify SQLite buffer persisted only the 2 replayable events (zero unclosed bars or ticker batches).
    const stats = hub.store.getStats();
    expect(stats.bufferedEvents).toBe(2);
    expect(stats.headSeq).toBe(2);

    const bybitTickerRes = await fetch(`${hub.baseUrl}/api/v1/tickers?venue=bybit`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(bybitTickerRes.status).toBe(200);
    const bybitTickerBody = (await bybitTickerRes.json()) as HubTickersResponse;
    expect(bybitTickerBody.tickers).toHaveLength(1);
    expect(bybitTickerBody.tickers[0]!.lastPrice).toBe("95003.75");

    // Unsubscribe stops further updates for that channel.
    client.send({ type: "unsubscribe", channels: [binanceBarCh] });
    await new Promise((resolve) => setTimeout(resolve, 25));
    binanceFeed.getBarQueue(BINANCE_ID, "1m").push(
      makeTick(BINANCE_ID, "1m", 1_700_000_060_000, "95100", true),
    );
    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(
      client.frames.filter((f) => f.type === "event" && f.channel === binanceBarCh && f.seq > 2),
    ).toHaveLength(0);
  });

  it("replays missed events in strict order with zero duplicates or gaps across concurrent live arrivals", async () => {
    const dir = makeTempDir();
    const nowTs = Date.now();
    const binanceFeed = new FakeVenueFeed("binance", [BINANCE_BTC]);
    const okxFeed = new FakeVenueFeed("okx", [OKX_BTC]);
    const hub = await startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: dir,
      maxReplayChunkSize: 1,
      venueFeeds: { binance: binanceFeed, okx: okxFeed },
      now: () => nowTs,
    });
    cleanups.push(() => hub.close());

    const ch = formatBarChannel(BINANCE_ID, "1m");
    for (let i = 1; i <= 5; i += 1) {
      hub.store.append({
        channel: ch,
        venue: "binance",
        kind: "bar",
        tsEvent: nowTs - (10 - i) * 60_000,
        tsAvailable: nowTs - (10 - i) * 60_000 + 1_000,
        payload: makeTick(BINANCE_ID, "1m", nowTs - (10 - i) * 60_000, `9500${i}.1234`, true),
      });
    }

    const client = await connectWs(hub.wsUrl, { token: TOKEN });
    await client.waitFor((f) => f.type === "welcome");

    // Trigger replay from lastSeq=1 (should replay seq 2,3,4,5) and inject live seq 6,7 mid-replay.
    let liveInjected = false;
    client.ws.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as HubServerFrame;
      if (!liveInjected && frame.type === "replay_start") {
        liveInjected = true;
        for (const liveSeq of [6, 7]) {
          const ts = nowTs + liveSeq * 1_000;
          binanceFeed
            .getBarQueue(BINANCE_ID, "1m")
            .push(makeTick(BINANCE_ID, "1m", ts, `9500${liveSeq}.5678`, true, ts + 100));
        }
      }
    });

    client.send({
      type: "resume",
      hubBootId: hub.hubBootId,
      lastSeq: 1,
      channels: [ch],
    });

    await client.waitFor((f) => f.type === "replay_complete");
    await client.waitFor((f) => f.type === "event" && f.seq >= 7);

    // Wait briefly to confirm no duplicate frames follow.
    await new Promise((resolve) => setTimeout(resolve, 40));

    const replayStartIdx = client.frames.findIndex((f) => f.type === "replay_start");
    const replayCompleteIdx = client.frames.findIndex((f) => f.type === "replay_complete");
    expect(replayStartIdx).toBeGreaterThan(-1);
    expect(replayCompleteIdx).toBeGreaterThan(replayStartIdx);

    const replayedSeqs = client.frames
      .slice(replayStartIdx + 1, replayCompleteIdx)
      .filter((f): f is Extract<HubServerFrame, { type: "event" }> => f.type === "event")
      .map((f) => f.seq);
    expect(replayedSeqs).toEqual([2, 3, 4, 5]);

    const allSeqs = client.frames
      .filter((f): f is Extract<HubServerFrame, { type: "event" }> => f.type === "event")
      .map((f) => f.seq);
    expect(allSeqs).toEqual([2, 3, 4, 5, 6, 7]);
  });

  it("preserves hubBootId and monotonic seq across clean restarts, rotates on wiped DB, and emits resume_reset on mismatch or >48h eviction", async () => {
    const dir = makeTempDir();
    let clockTs = 1_700_000_000_000;
    const binanceFeed = new FakeVenueFeed("binance", [BINANCE_BTC]);
    const okxFeed = new FakeVenueFeed("okx", [OKX_BTC]);
    const ch = formatBarChannel(BINANCE_ID, "1m");

    const hub1 = await startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: dir,
      venueFeeds: { binance: binanceFeed, okx: okxFeed },
      now: () => clockTs,
    });
    const initialBootId = hub1.hubBootId;
    hub1.store.append({
      channel: ch,
      venue: "binance",
      kind: "bar",
      tsEvent: clockTs,
      tsAvailable: clockTs,
      payload: makeTick(BINANCE_ID, "1m", clockTs, "95010.0001", true, clockTs),
    });
    hub1.store.append({
      channel: ch,
      venue: "binance",
      kind: "bar",
      tsEvent: clockTs + 60_000,
      tsAvailable: clockTs + 60_000,
      payload: makeTick(BINANCE_ID, "1m", clockTs + 60_000, "95011.0002", true, clockTs + 60_000),
    });
    await hub1.close();

    // Clean restart preserves hubBootId and continues seq monotonically at 3.
    const hub2 = await startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: dir,
      venueFeeds: { binance: binanceFeed, okx: okxFeed },
      now: () => clockTs + 120_000,
    });
    cleanups.push(() => hub2.close());
    expect(hub2.hubBootId).toBe(initialBootId);
    expect(hub2.store.getStats()).toMatchObject({ minSeq: 1, headSeq: 2, bufferedEvents: 2 });
    const seq3 = hub2.store.append({
      channel: ch,
      venue: "binance",
      kind: "bar",
      tsEvent: clockTs + 120_000,
      tsAvailable: clockTs + 120_000,
      payload: makeTick(BINANCE_ID, "1m", clockTs + 120_000, "95012.0003", true, clockTs + 120_000),
    });
    expect(seq3.seq).toBe(3);

    // Advance past 48h window so seq 1 and 2 expire, while seq 3 (at +49h) remains retained.
    const retentionMs = 48 * 60 * 60 * 1_000;
    clockTs += retentionMs + 90_000;
    const seq4 = hub2.store.append({
      channel: ch,
      venue: "binance",
      kind: "bar",
      tsEvent: clockTs,
      tsAvailable: clockTs,
      payload: makeTick(BINANCE_ID, "1m", clockTs, "95013.0004", true, clockTs),
    });
    expect(seq4.seq).toBe(4);
    const pruned = hub2.store.prune(clockTs);
    expect(pruned).toBe(2);

    const client = await connectWs(hub2.wsUrl, { token: TOKEN });
    await client.waitFor((f) => f.type === "welcome");

    // Stale bootId -> boot_mismatch.
    client.send({
      type: "resume",
      hubBootId: "wrong-boot-id",
      lastSeq: 3,
      channels: [ch],
    });
    const bootReset = await client.waitFor(
      (f) => f.type === "resume_reset" && f.reason === "boot_mismatch",
    );
    expect(bootReset).toEqual({
      type: "resume_reset",
      reason: "boot_mismatch",
      hubBootId: initialBootId,
      headSeq: 4,
    });

    // Evicted lastSeq (1 < evictedThroughSeq 2) -> seq_evicted.
    client.send({
      type: "resume",
      hubBootId: initialBootId,
      lastSeq: 1,
      channels: [ch],
    });
    const evictedReset = await client.waitFor(
      (f) => f.type === "resume_reset" && f.reason === "seq_evicted",
    );
    expect(evictedReset).toEqual({
      type: "resume_reset",
      reason: "seq_evicted",
      hubBootId: initialBootId,
      headSeq: 4,
    });

    // Exact boundary lastSeq === evictedThroughSeq (2) succeeds and replays seq 3, 4.
    client.send({
      type: "resume",
      hubBootId: initialBootId,
      lastSeq: 2,
      channels: [ch],
    });
    await client.waitFor((f) => f.type === "replay_complete");
    const replayed = client.frames
      .filter((f): f is Extract<HubServerFrame, { type: "event" }> => f.type === "event")
      .map((f) => f.seq);
    expect(replayed).toEqual([3, 4]);

    // Fresh/wiped DB rotates hubBootId and resets seq to 0.
    const freshDir = makeTempDir();
    const hubFresh = await startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: freshDir,
      venueFeeds: { binance: binanceFeed, okx: okxFeed },
    });
    cleanups.push(() => hubFresh.close());
    expect(hubFresh.hubBootId).not.toBe(initialBootId);
    expect(hubFresh.store.headSeq).toBe(0);
  });

  it("serves cached exact DecimalStr HTTP endpoints with single-flight coalescing, venue health isolation, and buffered fallback", async () => {
    const dir = makeTempDir();
    const nowTs = 1_700_000_000_000;
    const binanceFeed = new FakeVenueFeed("binance", [BINANCE_BTC]);
    const okxFeed = new FakeVenueFeed("okx", [OKX_BTC]);
    let resolveBars!: (res: HistoricalBarsFetchResult) => void;
    let markBarsStarted!: () => void;
    const barsStarted = new Promise<void>((resolve) => {
      markBarsStarted = resolve;
    });
    binanceFeed.historicalBarsHandler = async () => {
      markBarsStarted();
      return await new Promise<HistoricalBarsFetchResult>((resolve) => {
        resolveBars = resolve;
      });
    };
    okxFeed.historicalBarsHandler = async () => {
      throw new ExchangeAccessBlockedError({
        venue: "okx",
        scope: "rest:bars",
        status: 451,
        code: "EXCHANGE_GEO_BLOCKED",
        message: "HTTP 451 restricted location",
      });
    };

    const hub = await startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: dir,
      barsCacheTtlMs: 5_000,
      derivativesCacheTtlMs: 5_000,
      tickersCacheTtlMs: 5_000,
      instrumentsCacheTtlMs: 5_000,
      venueFeeds: { binance: binanceFeed, okx: okxFeed },
      now: () => nowTs,
    });
    cleanups.push(() => hub.close());

    const headers = { Authorization: `Bearer ${TOKEN}` };

    // Seed buffered closed bar for OKX so upstream 451 falls back to buffered bar marked degraded.
    hub.store.append({
      channel: formatBarChannel(OKX_ID, "1m"),
      venue: "okx",
      kind: "bar",
      tsEvent: nowTs - 60_000,
      tsAvailable: nowTs - 59_000,
      payload: makeTick(OKX_ID, "1m", nowTs - 60_000, "94111.00001000", true, nowTs - 59_000),
    });

    // Two concurrent requests coalesce into a single upstream call and hit TTL cache afterwards.
    const barsUrl = `${hub.baseUrl}/api/v1/bars?instrumentId=${BINANCE_ID}&timeframe=1m`;
    const p1 = fetch(barsUrl, { headers });
    const p2 = fetch(barsUrl, { headers });
    await barsStarted;
    resolveBars({
      bars: [makeBar(BINANCE_ID, "1m", nowTs - 60_000, "95123.45678901", true, nowTs)],
    });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const body1 = (await r1.json()) as HubBarsResponse;
    expect(body1.bars[0]!.close).toBe("95123.45678901");
    expect(body1.degraded).toBe(false);
    expect(body1.coveredRanges).toEqual([{ startTs: nowTs - 60_000, endTs: nowTs }]);

    const r3 = await fetch(barsUrl, { headers });
    expect(r3.status).toBe(200);
    expect(binanceFeed.barFetchCalls).toHaveLength(1);

    // Instruments endpoint isolates by venue.
    const instRes = await fetch(`${hub.baseUrl}/api/v1/instruments?venue=okx`, { headers });
    expect(instRes.status).toBe(200);
    const instBody = (await instRes.json()) as HubInstrumentsResponse;
    expect(instBody.venue).toBe("okx");
    expect(instBody.instruments.every((i) => i.venue === "okx")).toBe(true);

    // Derivatives endpoint preserves exact DecimalStr.
    const derivRes = await fetch(
      `${hub.baseUrl}/api/v1/derivatives?instrumentId=${BINANCE_ID}&kinds=funding_rate,mark_price`,
      { headers },
    );
    expect(derivRes.status).toBe(200);
    const derivBody = (await derivRes.json()) as HubDerivativesResponse;
    expect(derivBody.derivatives[0]!.value).toBe("0.00012345");

    // Tickers endpoint preserves exact DecimalStr and venue isolation.
    const tickerRes = await fetch(`${hub.baseUrl}/api/v1/tickers?venue=binance`, { headers });
    expect(tickerRes.status).toBe(200);
    const tickerBody = (await tickerRes.json()) as HubTickersResponse;
    expect(tickerBody.venue).toBe("binance");
    expect(tickerBody.tickers[0]!.lastPrice).toBe("95000.1234");

    // OKX 451 falls back to buffered closed bar with degraded:true and marks only OKX unhealthy.
    const okxRes = await fetch(
      `${hub.baseUrl}/api/v1/bars?instrumentId=${OKX_ID}&timeframe=1m`,
      { headers },
    );
    expect(okxRes.status).toBe(200);
    const okxBody = (await okxRes.json()) as HubBarsResponse;
    expect(okxBody.degraded).toBe(true);
    expect(okxBody.bars[0]!.close).toBe("94111.00001000");

    const healthRes = await fetch(`${hub.baseUrl}/api/v1/health`, { headers });
    expect(healthRes.status).toBe(200);
    const healthBody = (await healthRes.json()) as HubHealthResponse;
    expect(healthBody.status).toBe("degraded");
    expect(healthBody.venues.binance?.status).toBe("healthy");
    expect(healthBody.venues.okx?.status).toBe("unhealthy");
    expect(healthBody.hubBootId).toBe(hub.hubBootId);
    expect(healthBody.headSeq).toBe(1);
  });

  it("terminates silent half-open WebSocket clients via active Ping/Pong while keeping responsive clients open", async () => {
    const dir = makeTempDir();
    const hub = await startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: dir,
      pingIntervalMs: 60,
      pongTimeoutMs: 160,
      venueFeeds: {
        binance: new FakeVenueFeed("binance", [BINANCE_BTC]),
        okx: new FakeVenueFeed("okx", [OKX_BTC]),
      },
    });
    cleanups.push(() => hub.close());

    const alive = await connectWs(hub.wsUrl, { token: TOKEN, autoPong: true });
    const silent = await connectWs(hub.wsUrl, { token: TOKEN, autoPong: false });

    const silentClosed = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 1_000);
      silent.ws.once("close", () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    expect(silentClosed).toBe(true);
    expect(alive.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("escalates retry backoff without premature recovery on failing streams and preserves externally injected venueFeeds/healthMonitor on close", async () => {
    const dir = makeTempDir();
    const externalHealth = new SystemHealthMonitor({ dbPath: ":memory:" });
    let healthCloseCalls = 0;
    const origHealthClose = externalHealth.close.bind(externalHealth);
    externalHealth.close = async () => {
      healthCloseCalls += 1;
      await origHealthClose();
    };

    const binanceFeed = new FakeVenueFeed("binance", [BINANCE_BTC]);
    const okxFeed = new FakeVenueFeed("okx", [OKX_BTC]);
    let streamAttempts = 0;
    const attemptTimestamps: number[] = [];
    binanceFeed.streamBars = async function* () {
      streamAttempts += 1;
      attemptTimestamps.push(Date.now());
      throw new Error(`boom attempt ${streamAttempts}`);
    };

    const hub = await startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: dir,
      healthMonitor: externalHealth,
      reconnectBaseMs: 40,
      reconnectMaxMs: 200,
      venueFeeds: { binance: binanceFeed, okx: okxFeed },
      collectorConfig: {
        bars: [{ instrumentId: BINANCE_ID, timeframes: ["1m"] }],
        derivatives: [],
        tickerVenues: [],
      },
    });

    const deadline = Date.now() + 2_000;
    while (streamAttempts < 3 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    expect(streamAttempts).toBeGreaterThanOrEqual(3);
    // Exponential backoff: 2nd gap >= 1st gap (40ms -> 80ms).
    expect(attemptTimestamps[2]! - attemptTimestamps[1]!).toBeGreaterThanOrEqual(55);

    const active = externalHealth.listAnomalies({ status: "active" });
    const binanceAnomaly = active.find(
      (a) => a.venue === "binance" && a.code === "NET_WS_RECONNECT",
    );
    expect(binanceAnomaly).toBeDefined();
    expect(binanceAnomaly!.severity).toBe("error");
    expect(binanceAnomaly!.status).toBe("active");
    expect(binanceAnomaly!.occurrenceCount).toBeGreaterThanOrEqual(3);

    const healthMap = hub.collector.getVenueHealthMap();
    expect(healthMap.binance?.status).toBe("unhealthy");
    expect(healthMap.binance?.connected).toBe(false);
    expect(healthMap.okx?.status).toBe("healthy");

    await hub.close();
    expect(binanceFeed.closeCalls).toBe(0);
    expect(okxFeed.closeCalls).toBe(0);
    expect(healthCloseCalls).toBe(0);
    await origHealthClose();
  });

  it("cleans up httpServer/wss on failed start() and maps uncached instrument discovery HTTP 451 instead of 500", async () => {
    const dir = makeTempDir();
    const binanceFeed = new FakeVenueFeed("binance", [BINANCE_BTC]);
    const okxFeed = new FakeVenueFeed("okx", [OKX_BTC]);
    const discoverCalls: string[] = [];
    okxFeed.discoverInstrumentsHandler = async (venue) => {
      discoverCalls.push(venue);
      await new Promise((resolve) => setTimeout(resolve, 25));
      throw new ExchangeAccessBlockedError({
        venue: "okx",
        scope: "rest:instruments",
        status: 451,
        code: "EXCHANGE_GEO_BLOCKED",
        message: "HTTP 451 restricted location",
      });
    };

    const hub = await startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: dir,
      barsCacheTtlMs: 5_000,
      instrumentsCacheTtlMs: 5_000,
      venueFeeds: { binance: binanceFeed, okx: okxFeed },
    });
    cleanups.push(() => hub.close());

    // Second server attempting to bind the same port must fail cleanly without leaving stuck state.
    const occupiedPort = hub.port;
    const conflicting = new MarketHubServer({
      port: occupiedPort,
      authToken: TOKEN,
      dataDir: makeTempDir(),
      venueFeeds: {
        binance: new FakeVenueFeed("binance", [BINANCE_BTC]),
        okx: new FakeVenueFeed("okx", [OKX_BTC]),
      },
    });
    await expect(conflicting.start()).rejects.toThrow();
    // After failed start, internal httpServer/wss are reset so a retry/close does not throw "already started".
    await expect(conflicting.close()).resolves.toBeUndefined();

    // Concurrent requests for an uncached OKX instrument coalesce discovery and return HTTP 451.
    const headers = { Authorization: `Bearer ${TOKEN}` };
    const url = `${hub.baseUrl}/api/v1/bars?instrumentId=OKX:UNKNOWN-USDT-PERP&timeframe=1m`;
    const [r1, r2] = await Promise.all([fetch(url, { headers }), fetch(url, { headers })]);
    expect(r1.status).toBe(451);
    expect(r2.status).toBe(451);
    const body = (await r1.json()) as { error: { code: string } };
    expect(body.error.code).toBe("EXCHANGE_GEO_BLOCKED");
    expect(discoverCalls).toHaveLength(1);
    expect(hub.collector.getVenueHealthMap().okx?.status).toBe("unhealthy");
  });

  it("pushes delayed venue degradation and escalation before a new tick arrives", async () => {
    const healthMonitor = new SystemHealthMonitor({ jitterSuppressionMs: 40, broadcastThrottleMs: 0 });
    cleanups.push(() => healthMonitor.close());
    const hub = await startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: makeTempDir(),
      healthMonitor,
      venueFeeds: { okx: new FakeVenueFeed("okx", [OKX_BTC]) },
    });
    cleanups.push(() => hub.close());
    const client = await connectWs(hub.wsUrl, { token: TOKEN });
    const status = (frame: HubServerFrame) =>
      frame.type === "health" && (frame.venues.okx as { status: string }).status;
    await client.waitFor((f) => status(f) === "healthy");
    const fault = {
      code: "NET_WS_RECONNECT",
      category: "network",
      sourceLayer: "data-foundation",
      venue: "okx",
      streamKey: formatDerivativeChannel(OKX_ID, "index_price"),
      message: "silent index channel",
    } as const;
    healthMonitor.reportAnomaly({ ...fault, severity: "warn", transient: true, ts: Date.now() });
    await client.waitFor((f) => status(f) === "degraded", 1_000);
    healthMonitor.reportAnomaly({ ...fault, severity: "warn", transient: true, ts: Date.now() });
    const pong = once(client.ws, "pong");
    client.ws.ping();
    await pong;
    healthMonitor.reportAnomaly({ ...fault, severity: "error", transient: false, ts: Date.now() });
    await client.waitFor((f) => status(f) === "unhealthy", 1_000);
    expect(client.frames.map(status).filter(Boolean)).toEqual(["healthy", "degraded", "unhealthy"]);
  });

  it("collects shared Binance mark fields once, routes subscribed kinds and releases the last reference", async () => {
    const binance = new FakeVenueFeed("binance", [BINANCE_BTC]);
    const streams = vi.spyOn(binance, "streamDerivatives");
    const hub = await startMarketHubServer({
      port: 0, authToken: TOKEN, dataDir: makeTempDir(), venueFeeds: { binance },
    });
    cleanups.push(() => hub.close());
    const first = await connectWs(hub.wsUrl, { token: TOKEN });
    const second = await connectWs(hub.wsUrl, { token: TOKEN });
    const mark = formatDerivativeChannel(BINANCE_ID, "mark_price");
    const index = formatDerivativeChannel(BINANCE_ID, "index_price");
    const request = async (client: TestWsClient, type: string, channels: string[]) => {
      client.send({ type, channels });
      const pong = once(client.ws, "pong");
      client.ws.ping();
      await pong;
    };
    await request(first, "subscribe", [mark, index]);
    await request(second, "subscribe", [mark]);
    expect(streams).toHaveBeenCalledTimes(1);
    expect(streams.mock.calls[0]![1]).toEqual(["mark_price", "index_price"]);
    const queue = binance.getDerivQueue(BINANCE_ID, "mark_price");
    for (const kind of ["mark_price", "index_price", "premium_index"] as const) {
      queue.push(makeDerivative(BINANCE_ID, kind, Date.now(), "1.25"));
    }
    await first.waitFor((f) => f.type === "event" && f.channel === index);
    await second.waitFor((f) => f.type === "event" && f.channel === mark);
    await request(first, "unsubscribe", [mark, index]);
    queue.push(makeDerivative(BINANCE_ID, "index_price", Date.now(), "1.26"));
    queue.push(makeDerivative(BINANCE_ID, "mark_price", Date.now(), "1.27"));
    await second.waitFor((f) => f.type === "event" && f.seq === 3);
    expect(hub.store.headSeq).toBe(3);
    expect(second.frames.filter((f) => f.type === "event").map((f) => f.channel)).toEqual([mark, mark]);
    await request(second, "unsubscribe", [mark]);
    expect(streams.mock.calls.every((call) => call[2]?.aborted)).toBe(true);
    expect(hub.collector.getVenueHealthMap().binance?.activeStreams).toBe(0);
  });

  it("only requests HTTP repair for channels which stopped collecting before resume", async () => {
    const binance = new FakeVenueFeed("binance", [BINANCE_BTC]);
    const hub = await startMarketHubServer({
      port: 0, authToken: TOKEN, dataDir: makeTempDir(), venueFeeds: { binance },
      disconnectGraceMs: 40,
      collectorConfig: { bars: [{ instrumentId: BINANCE_ID, timeframes: ["1m"] }], derivatives: [], tickerVenues: [] },
    });
    cleanups.push(() => hub.close());
    const pinned = formatBarChannel(BINANCE_ID, "1m");
    const dynamic = formatBarChannel(BINANCE_ID, "5m");
    const channels = [pinned, dynamic, formatTickersChannel("binance")];
    const client = await connectWs(hub.wsUrl, { token: TOKEN });
    client.send({ type: "subscribe", channels });
    const pong = once(client.ws, "pong");
    client.ws.ping();
    await pong;
    binance.getBarQueue(BINANCE_ID, "5m").push(makeTick(BINANCE_ID, "5m", Date.now(), "1.2", true));
    await client.waitFor((f) => f.type === "event" && f.seq === 1);
    client.ws.terminate();
    await vi.waitFor(() => expect(hub.collector.getVenueHealthMap().binance?.activeStreams).toBe(1));
    const resumed = await connectWs(hub.wsUrl, { token: TOKEN });
    resumed.send({ type: "resume", hubBootId: hub.hubBootId, lastSeq: 1, channels });
    expect(await resumed.waitFor((f) => f.type === "replay_start")).toMatchObject({
      backfillChannels: [dynamic],
    });
    await resumed.waitFor((f) => f.type === "replay_complete");
  });

  it("retains independent rate limits until the corresponding scope recovers or expires", async () => {
    let now = 1_700_000_000_000;
    const healthMonitor = new SystemHealthMonitor({ now: () => now, autoResolveMs: 0 });
    cleanups.push(() => healthMonitor.close());
    const hub = await startMarketHubServer({
      port: 0, authToken: TOKEN, dataDir: makeTempDir(), healthMonitor, now: () => now,
    });
    cleanups.push(() => hub.close());
    const collector = hub.collector;
    collector.recordUpstreamHttpFailure("binance", "http:bars", new Error("HTTP 429"));
    const until = collector.getVenueHealthMap().binance?.rateLimitRetryUntilTs;
    expect(until).toBeGreaterThan(now);
    collector.recordUpstreamHttpSuccess("binance", "http:tickers");
    expect(collector.getVenueHealthMap().binance?.rateLimitRetryUntilTs).toBe(until);
    collector.recordUpstreamHttpSuccess("binance", "http:bars");
    expect(collector.getVenueHealthMap().binance?.rateLimitRetryUntilTs).toBeUndefined();
    collector.recordUpstreamHttpFailure("binance", "http:bars", new Error("HTTP 429"));
    now = until!;
    expect(collector.getVenueHealthMap().binance?.rateLimitRetryUntilTs).toBeUndefined();
  });

  it("retires a channel's reconnect fault only when its last subscriber leaves", async () => {
    const okx = new FakeVenueFeed("okx", [OKX_BTC]);
    const hub = await startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: makeTempDir(),
      venueFeeds: { okx },
      reconnectBaseMs: 25,
      reconnectMaxMs: 25,
    });
    cleanups.push(() => hub.close());
    const clients = await Promise.all([connectWs(hub.wsUrl, { token: TOKEN }), connectWs(hub.wsUrl, { token: TOKEN })]);
    const channel = formatDerivativeChannel(OKX_ID, "index_price");
    const request = async (client: TestWsClient, type: "subscribe" | "unsubscribe") => {
      client.send({ type, channels: [channel] });
      const pong = once(client.ws, "pong");
      client.ws.ping();
      await pong;
    };
    for (const client of clients) await request(client, "subscribe");
    okx.getDerivQueue(OKX_ID, "index_price").fail(new Error("index stream offline"));
    await clients[0]!.waitFor((f) => f.type === "health" &&
      (f.venues.okx as { status: string }).status === "unhealthy", 1_000);
    await request(clients[0]!, "unsubscribe");
    expect(hub.collector.getVenueHealthMap().okx?.activeAnomalyCount).toBe(1);
    await request(clients[1]!, "unsubscribe");
    expect(hub.collector.getVenueHealthMap().okx).toMatchObject({
      activeStreams: 0, activeAnomalyCount: 0, status: "healthy",
    });
  });

  it("isolates an unsupported OKX index without retrying or degrading other channels", async () => {
    const upstream = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(upstream, "listening");
    cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("Missing test port");
    const subscriptions: string[] = [];
    upstream.on("connection", (ws) => ws.on("message", (raw) => {
      if (raw.toString() === "ping") return ws.send("pong");
      const { id, op, args: [arg] } = JSON.parse(raw.toString());
      if (op !== "subscribe") return;
      subscriptions.push(arg.instId);
      if (arg.instId === "ONLY-USDT") {
        ws.send(JSON.stringify({ id, event: "error", code: "60018", msg: "Index does not exist" }));
      } else {
        ws.send(JSON.stringify({ arg, data: [{ instId: arg.instId, idxPx: "91234.5", ts: String(Date.now()) }] }));
      }
    }));
    const okx = new CcxtOkxFeed({
      indexWsFactory: () => new WebSocket(`ws://127.0.0.1:${address.port}`),
    });
    cleanups.push(() => okx.close());
    const unsupported = { ...OKX_BTC, instrumentId: "OKX:ONLY-USDT-PERP", baseAsset: "ONLY", symbol: "ONLY/USDT:USDT" };
    const hub = await startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: makeTempDir(),
      instruments: [unsupported],
      venueFeeds: { okx },
      reconnectBaseMs: 25,
      reconnectMaxMs: 25,
    });
    cleanups.push(() => hub.close());
    const client = await connectWs(hub.wsUrl, { token: TOKEN });
    const valid = formatDerivativeChannel(OKX_ID, "index_price");
    const rejected = formatDerivativeChannel(unsupported.instrumentId, "index_price");
    client.send({ type: "subscribe", channels: [valid, rejected] });
    await client.waitFor((f) => f.type === "event" && f.channel === valid, 1_000);
    await client.waitFor((f) => f.type === "health" &&
      (f.venues.okx as { unsupportedChannels?: string[] }).unsupportedChannels?.includes(rejected) === true, 1_000);
    expect(hub.collector.getVenueHealthMap().okx).toMatchObject({
      activeStreams: 1, status: "healthy", activeAnomalyCount: 0, unsupportedChannels: [rejected],
    });
    client.send({ type: "unsubscribe", channels: [rejected] });
    const pong = once(client.ws, "pong");
    client.ws.ping();
    await pong;
    expect(hub.collector.getVenueHealthMap().okx?.unsupportedChannels).toBeUndefined();
    expect(subscriptions.sort()).toEqual(["BTC-USDT", "ONLY-USDT"]);
  });

  // ADR-0017: a connected client must see recovery after the health monitor's stable window.
  it("pushes OKX index recovery after the first genuine index tick without a client reconnect", async () => {
    const healthMonitor = new SystemHealthMonitor({ autoResolveMs: 40, jitterSuppressionMs: 0 });
    cleanups.push(() => healthMonitor.close());
    const okx = new FakeVenueFeed("okx", [OKX_BTC]);
    healthMonitor.reportAnomaly({
      code: "NET_WS_RECONNECT",
      category: "network",
      severity: "error",
      sourceLayer: "data-foundation",
      venue: "okx",
      streamKey: formatDerivativeChannel(OKX_ID, "index_price"),
      message: "index stream disconnected",
      ts: Date.now(),
    });
    const hub = await startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: makeTempDir(),
      healthMonitor,
      venueFeeds: { binance: new FakeVenueFeed("binance", [BINANCE_BTC]), okx },
      collectorConfig: {
        bars: [],
        derivatives: [{ instrumentId: OKX_ID, kinds: ["index_price"] }],
        tickerVenues: [],
      },
    });
    cleanups.push(() => hub.close());
    const client = await connectWs(hub.wsUrl, { token: TOKEN });
    const okxStatus = (frame: HubServerFrame) =>
      frame.type === "health" && (frame.venues.okx as { status: string }).status;
    await client.waitFor((frame) => okxStatus(frame) === "unhealthy", 1_000);
    const queue = okx.getDerivQueue(OKX_ID, "index_price");
    queue.push(makeDerivative(OKX_ID, "mark_price", Date.now() - 510, "91235.1"));
    queue.push(makeDerivative(OKX_ID, "index_price", Date.now() - 500, "91234.5678"));
    await client.waitFor((frame) => okxStatus(frame) === "healthy", 1_000);
    expect(healthMonitor.listAnomalies({ status: "active" })).toEqual([]);
    expect(hub.store.headSeq).toBe(1);
    expect(hub.store.queryRange(1, 1, new Set([formatDerivativeChannel(OKX_ID, "index_price")]))[0]?.payload)
      .toMatchObject({ kind: "index_price", value: "91234.5678" });
  });

  it("pushes initial health frame immediately after welcome on connect and reconnect", async () => {
    const dir = makeTempDir();
    const binanceFeed = new FakeVenueFeed("binance", [BINANCE_BTC]);
    const okxFeed = new FakeVenueFeed("okx", [OKX_BTC]);
    const hub = await startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: dir,
      venueFeeds: { binance: binanceFeed, okx: okxFeed },
      reconnectBaseMs: 30,
      reconnectMaxMs: 60,
      collectorConfig: {
        bars: [{ instrumentId: OKX_ID, timeframes: ["1m"] }],
        derivatives: [],
        tickerVenues: [],
      },
    });
    cleanups.push(() => hub.close());

    // Push an initial valid OKX tick so the pinned stream is established before degrading.
    okxFeed.getBarQueue(OKX_ID, "1m").push(makeTick(OKX_ID, "1m", 1_700_000_000_000, "94000.0", true));
    const readyDeadline = Date.now() + 2_000;
    while (!hub.collector.getVenueHealthMap().okx?.connected && Date.now() < readyDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(hub.collector.getVenueHealthMap().okx?.connected).toBe(true);

    // Degrade OKX BEFORE the client connects.
    hub.collector.recordUpstreamHttpFailure(
      "okx",
      "http:bars:OKX:BTC-USDT-PERP",
      new ExchangeAccessBlockedError({
        venue: "okx",
        scope: "rest:bars",
        status: 451,
        code: "EXCHANGE_GEO_BLOCKED",
        message: "HTTP 451 restricted",
      }),
    );

    const client1 = await connectWs(hub.wsUrl, { token: TOKEN });
    await client1.waitForCount(2);
    expect(client1.frames[0]?.type).toBe("welcome");
    expect(client1.frames[1]?.type).toBe("health");
    const firstHealth = client1.frames[1] as Extract<HubServerFrame, { type: "health" }>;
    expect((firstHealth.venues.okx as { status: string }).status).toBe("unhealthy");
    expect((firstHealth.venues.binance as { status: string }).status).toBe("healthy");
    await client1.close();

    // A working WS stream does not recover a blocked REST scope. Once the
    // monitor resolves the block, a second WS restart must not be required.
    okxFeed.getBarQueue(OKX_ID, "1m").push(makeTick(OKX_ID, "1m", 1_700_000_060_000, "94010.0", true));
    await vi.waitFor(() => expect(hub.store.headSeq).toBe(2));
    expect(hub.collector.getVenueHealthMap().okx?.status).toBe("unhealthy");
    hub.healthMonitor.resolveAnomaly({
      code: "EXCHANGE_GEO_BLOCKED",
      venue: "okx",
      streamKey: "http:bars:OKX:BTC-USDT-PERP",
      immediate: true,
      reason: "recovered",
    });
    expect(hub.collector.getVenueHealthMap().okx?.status).toBe("healthy");

    const client2 = await connectWs(hub.wsUrl, { token: TOKEN });
    await client2.waitForCount(2);
    expect(client2.frames[0]?.type).toBe("welcome");
    expect(client2.frames[1]?.type).toBe("health");
    const secondHealth = client2.frames[1] as Extract<HubServerFrame, { type: "health" }>;
    expect((secondHealth.venues.okx as { status: string }).status).toBe("healthy");
  });

  it("aborts chunked replay with resume_reset when prune() evicts cursor mid-replay and binds parameterized LIMIT ?", async () => {
    const dir = makeTempDir();
    let clockTs = 1_700_000_000_000;
    const binanceFeed = new FakeVenueFeed("binance", [BINANCE_BTC]);
    const okxFeed = new FakeVenueFeed("okx", [OKX_BTC]);
    const hub = await startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: dir,
      retentionMs: 48 * 60 * 60 * 1_000,
      maxReplayChunkSize: 1,
      venueFeeds: { binance: binanceFeed, okx: okxFeed },
      now: () => clockTs,
    });
    cleanups.push(() => hub.close());

    const ch = formatBarChannel(BINANCE_ID, "1m");
    for (let i = 1; i <= 5; i += 1) {
      hub.store.append({
        channel: ch,
        venue: "binance",
        kind: "bar",
        tsEvent: clockTs + i * 60_000,
        tsAvailable: clockTs + i * 60_000,
        payload: makeTick(BINANCE_ID, "1m", clockTs + i * 60_000, `9500${i}.0`, true),
      });
    }

    // Parameterized LIMIT ? validation and SQLite query path.
    const limited = hub.store.queryRange(1, 5, new Set([ch]), 2);
    expect(limited.map((e) => e.seq)).toEqual([1, 2]);
    const clamped = hub.store.queryRange(1, 5, new Set([ch]), 0);
    expect(clamped.map((e) => e.seq)).toEqual([1]);
    expect(() => hub.store.queryRange(1, 5, new Set([ch]), Number.NaN)).toThrow(RangeError);
    expect(() => hub.store.queryRange(1, 5, new Set([ch]), Number.POSITIVE_INFINITY)).toThrow(
      RangeError,
    );

    const client = await connectWs(hub.wsUrl, { token: TOKEN });
    await client.waitFor((f) => f.type === "welcome");

    // Trigger prune() right after replay_start so remaining cursor seqs get evicted mid-replay.
    let prunedMidReplay = false;
    client.ws.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as HubServerFrame;
      if (!prunedMidReplay && frame.type === "replay_start") {
        prunedMidReplay = true;
        clockTs += 48 * 60 * 60 * 1_000 + 10 * 60_000;
        hub.store.prune(clockTs);
      }
    });

    client.send({
      type: "resume",
      hubBootId: hub.hubBootId,
      lastSeq: 0,
      channels: [ch],
    });

    const reset = await client.waitFor((f) => f.type === "resume_reset");
    expect(reset).toMatchObject({
      type: "resume_reset",
      reason: "seq_evicted",
      hubBootId: hub.hubBootId,
    });
    expect(client.frames.some((f) => f.type === "replay_complete")).toBe(false);
  });

  it("compresses only large ticker messages on the wire, even with large bars, marks and health updates", async () => {
    const feed = new FakeVenueFeed("binance", [BINANCE_BTC]);
    const hub = await startMarketHubServer({
      port: 0, authToken: TOKEN, dataDir: makeTempDir(), venueFeeds: { binance: feed },
    });
    cleanups.push(() => hub.close());
    let socket!: Socket;
    const client = await connectWs(hub.wsUrl, { token: TOKEN, captureSocket: (s) => { socket = s; } });
    const tickers = formatTickersChannel("binance");
    const bars = formatBarChannel(BINANCE_ID, "1m");
    const marks = formatDerivativeChannel(BINANCE_ID, "mark_price");
    client.send({ type: "subscribe", channels: [tickers, bars, marks] });

    // A pong fences earlier frames. Inspect RSV1 in the next text frame before
    // the WebSocket client inflates it, regardless of TCP segmentation.
    const compressed = async (send: () => void, matches: (f: HubServerFrame) => boolean) => {
      const pong = once(client.ws, "pong");
      client.ws.ping();
      await pong;
      const wire = once(socket, "data");
      send();
      const [[bytes], frame] = await Promise.all([wire, client.waitFor(matches, 1_000)]);
      expect(bytes[0] & 0x0f).toBe(1);
      expect(Buffer.byteLength(JSON.stringify(frame))).toBeGreaterThan(1_024);
      return (bytes[0] & 0x40) !== 0;
    };
    const event = (channel: string) => (f: HubServerFrame) => f.type === "event" && f.channel === channel;
    const ts = Date.now() - 2_000;
    const price = "91." + "1234".repeat(300);
    expect(await compressed(() => feed.tickerQueue.push(
      Array.from({ length: 32 }, (_, i) => makeTicker("binance", `BINANCE:TEST${i}-USDT-PERP`, "12.3", ts)),
    ), event(tickers))).toBe(true);
    expect(await compressed(() => feed.getBarQueue(BINANCE_ID, "1m").push(
      makeTick(BINANCE_ID, "1m", ts, price, false),
    ), event(bars))).toBe(false);
    expect(await compressed(() => feed.getDerivQueue(BINANCE_ID, "mark_price").push(
      makeDerivative(BINANCE_ID, "mark_price", ts, price),
    ), event(marks))).toBe(false);
    expect(await compressed(() => hub.healthMonitor.reportAnomaly({
      code: "NET_WS_RECONNECT", category: "network", severity: "error", transient: false,
      sourceLayer: "data-foundation", venue: "binance", streamKey: marks,
      message: "test".repeat(300), ts: Date.now(),
    }), (f) => f.type === "health" && (f.venues.binance as { status: string }).status === "unhealthy")).toBe(false);
  });

  it("sends complete ticker rows only when changed and refreshes each new subscription", async () => {
    const feed = new FakeVenueFeed("binance", [BINANCE_BTC]);
    const hub = await startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: makeTempDir(),
      venueFeeds: { binance: feed },
    });
    cleanups.push(() => hub.close());
    const channel = formatTickersChannel("binance");
    const subscribe = async (client: TestWsClient) => {
      client.send({ type: "subscribe", channels: [channel] });
      const pong = once(client.ws, "pong");
      client.ws.ping();
      await pong;
    };
    const events = (client: TestWsClient) => client.frames.filter(
      (f): f is Extract<HubServerFrame, { type: "event" }> =>
        f.type === "event" && f.channel === channel,
    );
    const client = await connectWs(hub.wsUrl, { token: TOKEN });
    await subscribe(client);
    const ts = 1_700_000_000_000;
    const initial = Array.from({ length: 64 }, (_, i) =>
      makeTicker("binance", `BINANCE:TEST${i}-USDT-PERP`, "12.345678901", ts),
    );
    feed.tickerQueue.push(initial);
    await client.waitFor(() => events(client).length === 1);
    expect(events(client)[0]).toMatchObject({ seq: 0, replayable: false, payload: initial });

    const plain = await connectWs(hub.wsUrl, { token: TOKEN, perMessageDeflate: false });
    await subscribe(plain);
    feed.tickerQueue.push(initial.map((row) => ({ ...row })));
    await plain.waitFor(() => events(plain).length === 1);
    expect(events(plain)[0]!.payload).toEqual(initial);
    const corrected = { ...initial[0]!, lastPrice: assertDecimalStr("12.345678902") };
    const fresh = { ...initial[1]!, tsEvent: ts + 1, tsAvailable: ts + 501 };
    const updated = [corrected, fresh, ...initial.slice(2)];
    feed.tickerQueue.push(updated);
    for (const c of [client, plain]) {
      await c.waitFor(() => events(c).length >= 2);
      expect(events(c)[1]!.payload).toEqual([corrected, fresh]);
    }
    expect(client.ws.extensions).toContain("permessage-deflate");
    expect(plain.ws.extensions).toBe("");
    client.send({ type: "unsubscribe", channels: [channel] });
    await subscribe(client);
    feed.tickerQueue.push(updated);
    await client.waitFor(() => events(client).length === 3);
    expect(events(client)[2]!.payload).toEqual(updated);

    plain.send({ type: "resume", hubBootId: hub.hubBootId, lastSeq: 0, channels: [channel] });
    await plain.waitFor((f) => f.type === "replay_complete");
    expect(events(plain)).toHaveLength(2);
    feed.tickerQueue.push(updated);
    await plain.waitFor(() => events(plain).length === 3);
    expect(events(plain)[2]!.payload).toEqual(updated);
    const latest = hub.store.getLatestTickers("binance").tickers;
    expect(latest).toHaveLength(initial.length);
    expect(latest).toEqual(expect.arrayContaining([corrected, fresh]));
    expect(hub.store.getStats().headSeq).toBe(0);
  });

  it("streams ticker batches ephemerally without bloating hub_events and flushes latest state on close", async () => {
    const dir = makeTempDir();
    let clockTs = 1_700_000_000_000;
    const binanceFeed = new FakeVenueFeed("binance", [BINANCE_BTC]);
    const okxFeed = new FakeVenueFeed("okx", [OKX_BTC]);
    const hub1 = await startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: dir,
      venueFeeds: { binance: binanceFeed, okx: okxFeed },
      now: () => clockTs,
    });

    const tickerCh = formatTickersChannel("binance");
    const client = await connectWs(hub1.wsUrl, { token: TOKEN });
    await client.waitFor((f) => f.type === "welcome");
    client.send({ type: "subscribe", channels: [tickerCh] });
    await new Promise((resolve) => setTimeout(resolve, 30));

    for (let i = 1; i <= 10; i += 1) {
      clockTs += 100;
      binanceFeed.tickerQueue.push([makeTicker("binance", BINANCE_ID, `9500${i}.25`, clockTs)]);
    }

    await client.waitFor(
      () => client.frames.filter((f) => f.type === "event" && f.channel === tickerCh).length === 10,
    );
    const liveTickers = client.frames.filter(
      (f): f is Extract<HubServerFrame, { type: "event" }> =>
        f.type === "event" && f.channel === tickerCh,
    );
    expect(liveTickers).toHaveLength(10);
    expect(liveTickers.every((e) => e.replayable === false && e.seq === 0)).toBe(true);
    expect(hub1.store.getStats().bufferedEvents).toBe(0);
    expect(hub1.store.getStats().headSeq).toBe(0);

    await client.close();
    await hub1.close();

    // Restart over the same dataDir: latest ticker snapshot flushed during close() is restored.
    const hub2 = await startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: dir,
      tickersCacheTtlMs: 60_000,
      venueFeeds: { binance: new FakeVenueFeed("binance", [BINANCE_BTC]), okx: new FakeVenueFeed("okx", [OKX_BTC]) },
      now: () => clockTs,
    });
    cleanups.push(() => hub2.close());

    const res = await fetch(`${hub2.baseUrl}/api/v1/tickers?venue=binance`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as HubTickersResponse;
    expect(body.tickers).toHaveLength(1);
    expect(body.tickers[0]!.lastPrice).toBe("950010.25");
    expect(hub2.store.getStats().bufferedEvents).toBe(0);
  });

  it("downgrades single-venue 451/403 anomalies to severity 'error' so one geo-blocked venue leaves overall Hub status degraded", async () => {
    const dir = makeTempDir();
    const externalHealth = new SystemHealthMonitor({ dbPath: ":memory:", now: () => 1_700_000_000_000 });
    const okxFeed = new FakeVenueFeed("okx", [OKX_BTC]);
    okxFeed.historicalBarsHandler = async () => {
      throw new ExchangeAccessBlockedError({
        venue: "okx",
        scope: "rest:bars",
        status: 451,
        code: "EXCHANGE_GEO_BLOCKED",
        message: "HTTP 451 restricted location",
      });
    };
    const hub = await startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: dir,
      healthMonitor: externalHealth,
      venueFeeds: {
        binance: new FakeVenueFeed("binance", [BINANCE_BTC]),
        okx: okxFeed,
      },
      now: () => 1_700_000_000_000,
    });
    cleanups.push(() => hub.close());
    cleanups.push(() => externalHealth.close());

    const res = await fetch(`${hub.baseUrl}/api/v1/bars?instrumentId=${OKX_ID}&timeframe=1m`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(res.status).toBe(451);

    const active = externalHealth.listAnomalies({ status: "active" });
    const geoAnomaly = active.find((a) => a.venue === "okx" && a.code === "EXCHANGE_GEO_BLOCKED");
    expect(geoAnomaly).toBeDefined();
    expect(geoAnomaly?.severity).toBe("error");

    const healthRes = await fetch(`${hub.baseUrl}/api/v1/health`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    const healthBody = (await healthRes.json()) as HubHealthResponse;
    expect(healthBody.status).toBe("degraded");
    expect(healthBody.venues.binance?.status).toBe("healthy");
    expect(healthBody.venues.okx?.status).toBe("unhealthy");
  });
});
