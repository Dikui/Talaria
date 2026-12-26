import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertDecimalStr, NOOP_HEALTH_REPORTER, type BarRecord, type MarketTickEvent, type Timeframe } from "@talaria/types";
import {
  BinanceCombinedStreamMux,
  CcxtBinanceUsdmFeed,
  FixtureMarketFeed,
  MultiVenueMarketFeed,
  TalariaDataFoundation,
  type WebSocketLike,
} from "../src/index.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-mux-test-"));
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

class FakeMuxSocket implements WebSocketLike {
  readonly url: string;
  readonly sent: Array<{ readonly ts: number; readonly payload: { method: string; params: string[]; id: number } }> = [];
  readyState = 0;
  closed = false;
  private readonly autoAck: boolean;
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(url: string, options?: { readonly autoAck?: boolean }) {
    this.url = url;
    this.autoAck = options?.autoAck ?? true;
  }

  addEventListener(type: "open" | "message" | "error" | "close", listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: "open" | "message" | "error" | "close", listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string): void {
    const payload = JSON.parse(data) as { method: string; params: string[]; id: number };
    this.sent.push({
      ts: Date.now(),
      payload,
    });
    if (this.autoAck) {
      const id = payload.id;
      queueMicrotask(() => {
        if (!this.closed && this.readyState === 1) {
          this.ack(id);
        }
      });
    }
  }

  ack(id: number): void {
    this.emit("message", { data: JSON.stringify({ result: null, id }) });
  }

  open(): void {
    this.readyState = 1;
    this.emit("open", {});
  }

  emit(type: "open" | "message" | "error" | "close", event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit("close", { code: 1000 });
  }
}

const btc = {
  instrumentId: "BINANCE:BTC-USDT-PERP", venue: "binance", symbol: "BTC/USDT:USDT",
  baseAsset: "BTC", quoteAsset: "USDT", contractType: "perpetual" as const,
  priceTick: assertDecimalStr("0.1"), qtyStep: assertDecimalStr("0.001"),
  priceScale: 1, qtyScale: 3, active: true,
};

function emitBar(socket: FakeMuxSocket, tf: string, t: number, closed = false, close = "95005"): void {
  socket.emit("message", { data: {
    stream: `btcusdt@kline_${tf}`,
    data: { k: { t, s: "BTCUSDT", i: tf, o: "95000", h: "95010", l: "94990", c: close, v: "10", x: closed } },
  } });
}

describe("BinanceCombinedStreamMux", () => {
  it("does not interpret a local ACK timeout on request 451 as exchange access denial", async () => {
    vi.useFakeTimers();
    cleanups.push(() => { vi.useRealTimers(); });
    const socket = new FakeMuxSocket("wss://test.invalid/stream", { autoAck: false });
    const feed = new CcxtBinanceUsdmFeed({ combinedStreamWsFactory: () => socket });
    const ac = new AbortController();
    const iter = feed.streamBars(btc, "1m", ac.signal)[Symbol.asyncIterator]();
    const tick = iter.next().catch((error: unknown) => error);
    cleanups.push(async () => {
      ac.abort();
      await iter.return?.();
      await feed.close();
    });
    await vi.advanceTimersByTimeAsync(1);
    socket.open();
    await vi.advanceTimersByTimeAsync(1);
    // Use the exchange's explicit control rejection path to advance request IDs.
    for (let id = 1; id < 451; id++) {
      socket.emit("message", { data: { id, code: 2, msg: "retry" } });
      await vi.advanceTimersByTimeAsync(250);
    }
    expect(socket.sent.at(-1)?.payload.id).toBe(451);
    await vi.advanceTimersByTimeAsync(5_100);
    emitBar(socket, "1m", Date.UTC(2026, 11, 21));
    await expect(tick).resolves.toMatchObject({ done: false, value: { timeframe: "1m" } });
  });

  it("bounds a stalled handshake and ignores a late open after replacement", async () => {
    vi.useFakeTimers();
    cleanups.push(() => { vi.useRealTimers(); });
    const sockets: FakeMuxSocket[] = [];
    const mux = new BinanceCombinedStreamMux({
      url: "wss://test.invalid/stream",
      wsFactory: (url) => {
        const socket = new FakeMuxSocket(url);
        sockets.push(socket);
        return socket;
      },
    });
    cleanups.push(() => mux.close());
    mux.subscribe("a", () => {});
    mux.subscribe("b", () => {});
    await vi.advanceTimersByTimeAsync(21_000);
    expect(sockets[0]?.closed).toBe(true);
    expect(sockets).toHaveLength(2);
    sockets[0]!.open();
    sockets[1]!.open();
    await vi.advanceTimersByTimeAsync(21_000);
    expect(sockets[0]!.sent).toHaveLength(0);
    expect(sockets[1]!.sent[0]?.payload.params).toEqual(["a", "b"]);
    mux.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["ack", "data"])("clears a timeout on valid %s without recycling a responsive socket", async (proof) => {
    vi.useFakeTimers();
    cleanups.push(() => { vi.useRealTimers(); });
    const socket = new FakeMuxSocket("wss://test.invalid/stream", { autoAck: false });
    const checks: string[] = [];
    const feed = new CcxtBinanceUsdmFeed({
      combinedStreamWsFactory: () => socket,
      health: { ...NOOP_HEALTH_REPORTER, recordComponentCheck: c => checks.push(c.status) },
    });
    const ac = new AbortController();
    const jobs = (["1m", "1h"] as const).map(async (tf) => {
      for await (const _tick of feed.streamBars(btc, tf, ac.signal)) { /* consume until abort */ }
    });
    cleanups.push(async () => {
      ac.abort();
      await Promise.all(jobs);
      await feed.close();
    });
    await vi.advanceTimersByTimeAsync(1);
    socket.open();
    await vi.advanceTimersByTimeAsync(5_100);
    expect(checks.at(-1)).toBe("warn");
    socket.ack(999);
    socket.emit("message", { data: { stream: "btcusdt@kline_1m", data: {} } });
    expect(checks.at(-1)).toBe("warn");
    if (proof === "ack") socket.ack(socket.sent.at(-1)!.payload.id);
    else emitBar(socket, "1h", Date.UTC(2026, 11, 21));
    expect(checks.at(-1)).toBe("pass");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(socket.closed).toBe(false);
  });

  it.each(["replacement", "in-place"])("restores five streams with real gap backfill after %s recovery", async (recovery) => {
    vi.useFakeTimers();
    cleanups.push(() => { vi.useRealTimers(); });
    const t0 = Date.UTC(2026, 11, 21);
    vi.setSystemTime(t0);
    const sockets: FakeMuxSocket[] = [];
    const feed = new MultiVenueMarketFeed({ binanceOptions: {
      combinedStreamWsFactory: (url) => {
        const socket = new FakeMuxSocket(url, { autoAck: false });
        sockets.push(socket);
        return socket;
      },
      fetchFn: async () => Response.json([
        [t0, "95000", "95010", "94990", "95008", "12", t0 + 59_999],
      ]),
    } });
    const df = new TalariaDataFoundation({
      dataDir: makeTempDir(),
      feed,
      feedMode: "LIVE",
      barStreamMaxSilenceMs: 180_000,
    });
    const ac = new AbortController();
    df.registerInstrument(btc);
    const frames = ["1m", "15m", "1h", "4h", "1d"] as const;
    const received: string[] = [];
    const backfilled: BarRecord[] = [];
    df.onBarsBackfilled(event => backfilled.push(...event.bars));
    const jobs = frames.map(async (tf) => {
      for await (const tick of df.subscribeRealtime(btc.instrumentId, tf, {
        signal: ac.signal, persistTarget: "viewing", healPreSubscriptionGap: false, healDerivatives: false,
      })) received.push(tick.timeframe);
    });
    cleanups.push(async () => {
      ac.abort();
      await Promise.all(jobs);
      await df.close();
    });
    await vi.advanceTimersByTimeAsync(1);
    const first = sockets[0]!;
    first.open();
    await vi.advanceTimersByTimeAsync(10);
    first.ack(first.sent[0]!.payload.id);
    for (const tf of frames) emitBar(first, tf, t0);
    const replace = recovery === "replacement";
    await vi.advanceTimersByTimeAsync(replace ? 81_000 : 76_000);
    expect(first.sent.map(f => f.payload.method)).toEqual(["SUBSCRIBE", "SUBSCRIBE", "SUBSCRIBE"]);
    expect(first.closed).toBe(replace);
    expect(sockets).toHaveLength(replace ? 2 : 1);
    const next = sockets.at(-1)!;
    if (replace) {
      next.open();
      await vi.advanceTimersByTimeAsync(300);
      expect(next.sent[0]?.payload.params).toEqual([
        "btcusdt@kline_1m",
        "btcusdt@aggTrade",
        "btcusdt@kline_15m",
        "btcusdt@kline_1h",
        "btcusdt@kline_4h",
        "btcusdt@kline_1d",
      ]);
    }
    received.length = 0;
    next.ack(next.sent.at(-1)!.payload.id);
    for (const tf of frames) emitBar(next, tf, tf === "1m" ? t0 + 60_000 : t0, false, "95006");
    await vi.advanceTimersByTimeAsync(100);
    expect(received.sort()).toEqual([...frames].sort());
    expect(backfilled).toMatchObject([{ timeframe: "1m", tsEvent: t0, close: "95008" }]);
  });

  // ADR-0016: a proxy can leave the socket OPEN after all traffic has stopped.
  it("replaces a silent socket once after two unanswered rounds and restores only current streams", async () => {
    vi.useFakeTimers();
    cleanups.push(() => { vi.useRealTimers(); });
    const sockets: FakeMuxSocket[] = [];
    const mux = new BinanceCombinedStreamMux({
      url: "wss://test.invalid/stream",
      maxStreamsPerControlFrame: 1,
      wsFactory: (url) => {
        const socket = new FakeMuxSocket(url, { autoAck: false });
        sockets.push(socket);
        return socket;
      },
    });
    cleanups.push(() => mux.close());
    const ticks: unknown[] = [];
    mux.subscribe("btc@kline_1m", (tick) => ticks.push(tick));
    const remove = mux.subscribe("btc@kline_1h", () => {});
    const first = sockets[0]!;
    first.open();
    await vi.advanceTimersByTimeAsync(5_500);
    expect(first.closed).toBe(false); // two concurrent controls are one silent round
    remove();
    mux.subscribe("btc@kline_4h", () => {});
    await vi.advanceTimersByTimeAsync(5_500);
    expect(first.closed).toBe(true);
    expect(sockets).toHaveLength(2);
    const next = sockets[1]!;
    next.open();
    await vi.advanceTimersByTimeAsync(600);
    expect(next.sent.map(({ payload }) => payload.params)).toEqual([
      ["btc@kline_1m"], ["btc@kline_4h"],
    ]);
    for (const f of next.sent) next.ack(f.payload.id);
    for (const socket of [first, next]) {
      socket.emit("message", { data: { stream: "btc@kline_1m", data: { price: 1 } } });
    }
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ticks).toEqual([{ price: 1 }]);
    expect(sockets).toHaveLength(2);
  });

  it("multiplexes multiple streams onto one socket, shards past maxStreamsPerConnection, and batches control frames", async () => {
    const sockets: FakeMuxSocket[] = [];
    const mux = new BinanceCombinedStreamMux({
      url: "wss://fstream.binance.com/market/stream",
      maxStreamsPerConnection: 2,
      controlPaceMs: 30,
      wsFactory: (url) => {
        const ws = new FakeMuxSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    cleanups.push(() => mux.close());

    const btcData: unknown[] = [];
    const ethData: unknown[] = [];
    const solData: unknown[] = [];

    const unsubBtc = mux.subscribe("btcusdt@kline_1m", (d) => btcData.push(d));
    const unsubEth = mux.subscribe("ethusdt@kline_1m", (d) => ethData.push(d));
    expect(sockets).toHaveLength(1);
    sockets[0]!.open();

    // Third stream must open a second shard
    const unsubSol = mux.subscribe("solusdt@kline_1m", (d) => solData.push(d));
    expect(sockets).toHaveLength(2);
    expect(mux.getConnectionCount()).toBe(2);
    expect(mux.getActiveStreamCount()).toBe(3);
    sockets[1]!.open();

    await new Promise((r) => setTimeout(r, 60));

    // First shard batched both BTC + ETH into a single SUBSCRIBE frame
    expect(sockets[0]!.sent).toHaveLength(1);
    expect(sockets[0]!.sent[0]!.payload.method).toBe("SUBSCRIBE");
    expect(sockets[0]!.sent[0]!.payload.params).toEqual(["btcusdt@kline_1m", "ethusdt@kline_1m"]);

    // Route frames to exact listeners
    sockets[0]!.emit("message", {
      data: JSON.stringify({ stream: "btcusdt@kline_1m", data: { s: "BTCUSDT" } }),
    });
    sockets[0]!.emit("message", {
      data: JSON.stringify({ stream: "ethusdt@kline_1m", data: { s: "ETHUSDT" } }),
    });
    sockets[1]!.emit("message", {
      data: JSON.stringify({ stream: "solusdt@kline_1m", data: { s: "SOLUSDT" } }),
    });

    expect(btcData).toEqual([{ s: "BTCUSDT" }]);
    expect(ethData).toEqual([{ s: "ETHUSDT" }]);
    expect(solData).toEqual([{ s: "SOLUSDT" }]);

    // Unsubscribing one stream sends UNSUBSCRIBE and keeps shard open for the other
    unsubBtc();
    await new Promise((r) => setTimeout(r, 60));
    expect(sockets[0]!.sent[1]!.payload.method).toBe("UNSUBSCRIBE");
    expect(sockets[0]!.sent[1]!.payload.params).toEqual(["btcusdt@kline_1m"]);
    expect(sockets[0]!.closed).toBe(false);

    unsubEth();
    unsubSol();
    expect(mux.getConnectionCount()).toBe(0);
  });

  it("rotates cleanly before maxConnectionLifetimeMs and resubscribes on reconnect", async () => {
    const sockets: FakeMuxSocket[] = [];
    const mux = new BinanceCombinedStreamMux({
      url: "wss://fstream.binance.com/market/stream",
      maxConnectionLifetimeMs: 60,
      controlPaceMs: 10,
      reconnectBaseMs: 25,
      wsFactory: (url) => {
        const ws = new FakeMuxSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    cleanups.push(() => mux.close());

    const got: unknown[] = [];
    mux.subscribe("btcusdt@kline_1m", (d) => got.push(d));
    sockets[0]!.open();
    await new Promise((r) => setTimeout(r, 25));

    // Wait for lifetime rotation to spawn socket[1]
    await new Promise((r) => setTimeout(r, 70));
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    // Open replacement socket -> old socket stays open until replacement SUBSCRIBE ACK arrives
    sockets[1]!.open();
    expect(sockets[0]!.closed).toBe(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(sockets[0]!.closed).toBe(true);
    expect(sockets[1]!.sent[0]!.payload.method).toBe("SUBSCRIBE");
    expect(sockets[1]!.sent[0]!.payload.params).toEqual(["btcusdt@kline_1m"]);

    // Unexpected disconnect triggers reconnect & resubscribe
    sockets[1]!.close();
    await new Promise((r) => setTimeout(r, 60));
    expect(sockets.length).toBeGreaterThanOrEqual(3);
    sockets[2]!.open();
    await new Promise((r) => setTimeout(r, 30));
    expect(sockets[2]!.sent[0]!.payload.method).toBe("SUBSCRIBE");
    sockets[2]!.emit("message", {
      data: JSON.stringify({ stream: "btcusdt@kline_1m", data: { ok: true } }),
    });
    expect(got).toEqual([{ ok: true }]);
  });

  it("paces Binance feed streamBars over shared CombinedStreamMux when combinedStreamWsFactory is provided", async () => {
    const sockets: FakeMuxSocket[] = [];
    const feed = new CcxtBinanceUsdmFeed({
      now: () => 1_700_000_060_000,
      combinedStreamControlPaceMs: 5,
      combinedStreamWsFactory: (url) => {
        const ws = new FakeMuxSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    cleanups.push(() => feed.close());

    const ac = new AbortController();
    const ticks: string[] = [];
    const btc = {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      venue: "binance",
      symbol: "BTC/USDT:USDT",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      contractType: "perpetual" as const,
      priceTick: assertDecimalStr("0.1"),
      qtyStep: assertDecimalStr("0.001"),
      priceScale: 1,
      qtyScale: 3,
      active: true,
    };
    const eth = {
      ...btc,
      instrumentId: "BINANCE:ETH-USDT-PERP",
      symbol: "ETH/USDT:USDT",
      baseAsset: "ETH",
    };

    const p1 = (async () => {
      for await (const tick of feed.streamBars(btc, "1m", ac.signal)) {
        ticks.push(`${tick.instrumentId}:${tick.bar.close}`);
        if (ticks.length >= 2) ac.abort();
      }
    })();
    const p2 = (async () => {
      for await (const tick of feed.streamBars(eth, "1m", ac.signal)) {
        ticks.push(`${tick.instrumentId}:${tick.bar.close}`);
        if (ticks.length >= 2) ac.abort();
      }
    })();

    await Promise.resolve();
    expect(sockets).toHaveLength(1);
    sockets[0]!.open();
    await new Promise((r) => setTimeout(r, 20));
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        stream: "btcusdt@kline_1m",
        data: {
          k: { t: 1_700_000_000_000, s: "BTCUSDT", i: "1m", o: "95000", h: "95010", l: "94990", c: "95005", v: "10", x: true },
        },
      }),
    });
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        stream: "ethusdt@kline_1m",
        data: {
          k: { t: 1_700_000_000_000, s: "ETHUSDT", i: "1m", o: "3300", h: "3310", l: "3290", c: "3305", v: "20", x: true },
        },
      }),
    });
    await Promise.all([p1, p2]);
    expect(ticks.sort()).toEqual(["BINANCE:BTC-USDT-PERP:95005", "BINANCE:ETH-USDT-PERP:3305"]);
  });
});

describe("warmupViewingHistory", () => {
  it("warms bars strictly into Viewing Cache, stays idempotent once covered, and never promotes to Archived Dataset", async () => {
    const dir = makeTempDir();
    const nowTs = Date.UTC(2026, 0, 10, 12, 0, 0);
    const barMs = 15 * 60_000;
    const bars: BarRecord[] = [];
    for (let i = 10; i >= 1; i -= 1) {
      const ts = nowTs - i * barMs;
      bars.push({
        instrumentId: "BINANCE:SOL-USDT-PERP",
        timeframe: "15m",
        tsEvent: ts,
        tsAvailable: ts + barMs,
        open: assertDecimalStr("200"),
        high: assertDecimalStr("202"),
        low: assertDecimalStr("199"),
        close: assertDecimalStr("201"),
        volume: assertDecimalStr("100"),
        isClosed: true,
      });
    }

    const feed = new FixtureMarketFeed({ bars });
    const df = new TalariaDataFoundation({
      dataDir: dir,
      feed,
      warmupConcurrency: 1,
      warmupPaceMs: 10,
      now: () => nowTs,
    });
    cleanups.push(() => df.close());
    df.registerInstrument({
      instrumentId: "BINANCE:SOL-USDT-PERP",
      venue: "binance",
      symbol: "SOL/USDT:USDT",
      baseAsset: "SOL",
      quoteAsset: "USDT",
      contractType: "perpetual",
      priceTick: assertDecimalStr("0.01"),
      qtyStep: assertDecimalStr("0.1"),
      priceScale: 2,
      qtyScale: 1,
      active: true,
    });

    const first = await df.warmupViewingHistory("BINANCE:SOL-USDT-PERP", "15m", 10);
    expect(first).toBe(10);
    expect(df.isArchivedInstrument("BINANCE:SOL-USDT-PERP")).toBe(false);
    expect(df.getViewingCacheStats().barCount).toBe(10);

    // Repeat call when covered must be idempotent (0 newly ingested)
    const second = await df.warmupViewingHistory("BINANCE:SOL-USDT-PERP", "15m", 10);
    expect(second).toBe(0);
    expect(df.isArchivedInstrument("BINANCE:SOL-USDT-PERP")).toBe(false);
  });

  it("paces >50-stream rotation chunks, retries failed rotation, settles close() with queued waiters, and stops L0 supervisor on zero subscribers", async () => {
    // 1. Rotation pacing & retry on failed rotatingSocket
    const sockets: FakeMuxSocket[] = [];
    const mux = new BinanceCombinedStreamMux({
      url: "wss://fstream.binance.com/stream",
      maxStreamsPerConnection: 200,
      maxStreamsPerControlFrame: 50,
      maxConnectionLifetimeMs: 60,
      controlPaceMs: 40,
      reconnectBaseMs: 30,
      wsFactory: (url) => {
        const ws = new FakeMuxSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    cleanups.push(() => mux.close());

    for (let i = 0; i < 65; i += 1) {
      mux.subscribe(`sym${i}usdt@kline_1m`, () => {});
    }
    sockets[0]!.open();
    await new Promise((r) => setTimeout(r, 120));
    expect(sockets.length).toBeGreaterThanOrEqual(2);

    // First rotation socket fails -> must retry rotation while old socket stays alive
    const failedRot = sockets[1]!;
    failedRot.close();
    await new Promise((r) => setTimeout(r, 60));
    expect(sockets.length).toBeGreaterThanOrEqual(3);

    // Second rotation succeeds -> sends ONLY first chunk synchronously (50), paces remainder (15)
    const goodRot = sockets[2]!;
    goodRot.open();
    expect(goodRot.sent).toHaveLength(1);
    expect(goodRot.sent[0]!.payload.params).toHaveLength(50);
    await new Promise((r) => setTimeout(r, 70));
    expect(goodRot.sent).toHaveLength(2);
    expect(goodRot.sent[1]!.payload.params).toHaveLength(15);

    // 2. close() with queued warmupWaiters settles promptly without deadlock
    const dir = makeTempDir();
    let fetchStopped = false;
    const feed = new FixtureMarketFeed({ bars: [] });
    let activeTickerStreams = 0;
    feed.streamMarketTickers = async function* (venue, signal) {
      activeTickerStreams += 1;
      try {
        await new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      } finally {
        fetchStopped = true;
        activeTickerStreams -= 1;
      }
      yield* [];
    };
    const df = new TalariaDataFoundation({
      dataDir: dir,
      feed,
      warmupConcurrency: 1,
      warmupPaceMs: 50,
    });
    const insts = ["A", "B", "C"].map((sym) => ({
      instrumentId: `BINANCE:${sym}-USDT-PERP`,
      venue: "binance",
      symbol: `${sym}/USDT:USDT`,
      baseAsset: sym,
      quoteAsset: "USDT",
      contractType: "perpetual" as const,
      priceTick: assertDecimalStr("0.01"),
      qtyStep: assertDecimalStr("0.1"),
      priceScale: 2,
      qtyScale: 1,
      active: true,
    }));
    for (const inst of insts) df.registerInstrument(inst);

    // Verify L0 supervisor aborts cleanly when subscriber aborts
    const ac = new AbortController();
    const iter = df.subscribeMarketTickers(["binance"], ac.signal)[Symbol.asyncIterator]();
    const nextPromise = iter.next();
    await new Promise((r) => setTimeout(r, 20));
    expect(activeTickerStreams).toBe(1);
    ac.abort();
    await nextPromise;
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchStopped).toBe(true);

    // Queue multiple warmups beyond concurrency=1 and close immediately
    const warmups = insts.map((i) => df.warmupViewingHistory(i.instrumentId, "15m", 10));
    await df.close();
    const results = await Promise.all(warmups);
    expect(results.every((n) => n === 0)).toBe(true);
  });

  it("enforces UNSUBSCRIBE-before-SUBSCRIBE capacity, retries failed unsubs, reports control errors, keeps oldSocket open during multi-chunk rotation, and unwraps ErrorEvent 451", async () => {
    const sockets: FakeMuxSocket[] = [];
    const seenErrors: unknown[] = [];
    let failNextUnsub = true;
    const mux = new BinanceCombinedStreamMux({
      url: "wss://fstream.binance.com/stream",
      maxStreamsPerConnection: 2,
      maxStreamsPerControlFrame: 1,
      controlPaceMs: 15,
      maxConnectionLifetimeMs: 80,
      wsFactory: (url) => {
        const ws = new FakeMuxSocket(url);
        const origSend = ws.send.bind(ws);
        ws.send = (raw: string) => {
          const parsed = JSON.parse(raw) as { method?: string };
          if (parsed.method === "UNSUBSCRIBE" && failNextUnsub) {
            failNextUnsub = false;
            throw new Error("temp unsub send error");
          }
          origSend(raw);
        };
        sockets.push(ws);
        return ws;
      },
      onSocketError: ({ error }) => {
        seenErrors.push(error);
      },
    });
    cleanups.push(() => mux.close());

    const u1 = mux.subscribe("btcusdt@kline_1m", () => {});
    const u2 = mux.subscribe("ethusdt@kline_1m", () => {});
    const s0 = sockets[0]!;
    s0.open();
    await new Promise((r) => setTimeout(r, 45));

    // Unsubscribe 1 and subscribe 1 immediately: pendingUnsub keeps server capacity <= 2 on shard 0
    u1();
    const u3 = mux.subscribe("solusdt@kline_1m", () => {});
    await new Promise((r) => setTimeout(r, 90));
    const methods = s0.sent.map((m: { payload: { method?: string } }) => m.payload.method);
    const unsubIdx = methods.indexOf("UNSUBSCRIBE");
    expect(unsubIdx).toBeGreaterThanOrEqual(0);
    // Shard 1 created while s0 had pendingUnsub so s0 never exceeds cap 2
    expect(sockets.length).toBeGreaterThanOrEqual(2);

    // Control error frame & ErrorEvent unwrap
    s0.emit("message", { data: JSON.stringify({ code: -1003, msg: "Too many requests" }) });
    s0.emit("error", { error: new Error("Unexpected server response: 451") });
    expect(seenErrors.some((e) => String(e).includes("-1003"))).toBe(true);
    expect(seenErrors.some((e) => String(e).includes("451"))).toBe(true);

    // Rotation test with >1 chunk (maxStreamsPerControlFrame=1) keeps old socket open until all chunks sent
    const rotSockets: FakeMuxSocket[] = [];
    const rotMux = new BinanceCombinedStreamMux({
      url: "wss://fstream.binance.com/stream",
      maxStreamsPerConnection: 10,
      maxStreamsPerControlFrame: 1,
      controlPaceMs: 25,
      maxConnectionLifetimeMs: 60,
      wsFactory: (url) => {
        const ws = new FakeMuxSocket(url);
        rotSockets.push(ws);
        return ws;
      },
    });
    cleanups.push(() => rotMux.close());
    rotMux.subscribe("a@kline_1m", () => {});
    rotMux.subscribe("b@kline_1m", () => {});
    const oldSock = rotSockets[0]!;
    oldSock.open();
    await new Promise((r) => setTimeout(r, 90));
    expect(rotSockets.length).toBeGreaterThanOrEqual(2);
    const newSock = rotSockets[1]!;
    newSock.open();
    // After first chunk only, oldSock MUST remain open
    expect(newSock.sent).toHaveLength(1);
    expect(oldSock.closed).toBe(false);
    await new Promise((r) => setTimeout(r, 45));
    expect(newSock.sent).toHaveLength(2);
    expect(oldSock.closed).toBe(true);
    u2();
    u3();
  });

  it("serializes warmup pacing slots, evicts stale L0 tickers on unsubscribe, and closes promptly when feed.close releases in-flight fetch", async () => {
    const dir = makeTempDir();
    const fetchStarts: number[] = [];
    const nowStart = Date.now();
    let releaseFetch!: () => void;
    let feedClosed = false;
    const feed = new FixtureMarketFeed({
      bars: [],
      marketTickers: [
        {
          instrumentId: "BINANCE:BTC-USDT-PERP",
          venue: "binance",
          symbol: "BTC/USDT:USDT",
          contractType: "perpetual",
          lastPrice: assertDecimalStr("95000"),
          priceChangePct24h: assertDecimalStr("2"),
          quoteVolume24h: assertDecimalStr("900000000"),
          tsEvent: nowStart,
          tsAvailable: nowStart,
        },
      ],
    });
    feed.fetchHistoricalBars = async () => {
      fetchStarts.push(Date.now());
      await new Promise<void>((r) => {
        releaseFetch = r;
      });
      return [];
    };
    (feed as unknown as { close?: () => Promise<void> }).close = async () => {
      feedClosed = true;
      releaseFetch?.();
    };
    const df = new TalariaDataFoundation({
      dataDir: dir,
      feed,
      warmupConcurrency: 2,
      warmupPaceMs: 80,
    });
    for (const sym of ["BTC", "ETH"]) {
      df.registerInstrument({
        instrumentId: `BINANCE:${sym}-USDT-PERP`,
        venue: "binance",
        symbol: `${sym}/USDT:USDT`,
        baseAsset: sym,
        quoteAsset: "USDT",
        contractType: "perpetual",
        priceTick: assertDecimalStr("0.01"),
        qtyStep: assertDecimalStr("0.1"),
        priceScale: 2,
        qtyScale: 1,
        active: true,
      });
    }

    // L0 tickers cleared when last subscriber stops
    const ac = new AbortController();
    for await (const _batch of df.subscribeMarketTickers(["binance"], ac.signal)) {
      ac.abort();
      break;
    }
    expect(df.getLatestMarketTickers("binance")).toHaveLength(0);

    // Concurrent warmups reserve serialized >=80ms slots
    const p1 = df.warmupViewingHistory("BINANCE:BTC-USDT-PERP", "1h", 250);
    const p2 = df.warmupViewingHistory("BINANCE:ETH-USDT-PERP", "1h", 250);
    await new Promise((r) => setTimeout(r, 130));
    expect(fetchStarts.length).toBe(2);
    expect(fetchStarts[1]! - fetchStarts[0]!).toBeGreaterThanOrEqual(60);

    // close() calls feed.close() first so blocked in-flight fetch unblocks immediately
    await df.close();
    expect(feedClosed).toBe(true);
    await Promise.all([p1, p2]);
  });

  it("aborts rotation on server error id frame, paces mid-rotation addition before closing oldSocket, drops late L0 warm fetch after unsubscribe, and paces multi-gap warmup", async () => {
    // 1. Rotation rejected by server { id, code: 2, msg } -> aborts rotation & keeps oldSocket open
    const rejSockets: FakeMuxSocket[] = [];
    const rejMux = new BinanceCombinedStreamMux({
      url: "wss://fstream.binance.com/stream",
      maxStreamsPerConnection: 10,
      maxStreamsPerControlFrame: 1,
      controlPaceMs: 25,
      maxConnectionLifetimeMs: 60,
      wsFactory: (url) => {
        const ws = new FakeMuxSocket(url);
        rejSockets.push(ws);
        return ws;
      },
    });
    cleanups.push(() => rejMux.close());
    rejMux.subscribe("a@kline_1m", () => {});
    rejMux.subscribe("b@kline_1m", () => {});
    const oldRej = rejSockets[0]!;
    oldRej.open();
    await new Promise((r) => setTimeout(r, 110));
    const rotRej = rejSockets[1]!;
    rotRej.open();
    const rotMsgId = rotRej.sent[0]!.payload.id;
    rotRej.emit("message", { data: JSON.stringify({ id: rotMsgId, code: 2, msg: "Invalid request" }) });
    expect(rotRej.closed).toBe(true);
    expect(oldRej.closed).toBe(false);

    // 2. Mid-rotation stream C added while B is sending -> C subscribed on newSock paced >=25ms after B before oldSock closes
    const midSockets: FakeMuxSocket[] = [];
    const sendTimes: number[] = [];
    const midMux = new BinanceCombinedStreamMux({
      url: "wss://fstream.binance.com/stream",
      maxStreamsPerConnection: 10,
      maxStreamsPerControlFrame: 1,
      controlPaceMs: 30,
      maxConnectionLifetimeMs: 60,
      wsFactory: (url) => {
        const ws = new FakeMuxSocket(url);
        const origSend = ws.send.bind(ws);
        ws.send = (raw: string) => {
          sendTimes.push(Date.now());
          origSend(raw);
        };
        midSockets.push(ws);
        return ws;
      },
    });
    cleanups.push(() => midMux.close());
    midMux.subscribe("a@kline_1m", () => {});
    midMux.subscribe("b@kline_1m", () => {});
    const oldMid = midSockets[0]!;
    oldMid.open();
    await new Promise((r) => setTimeout(r, 110));
    const newMid = midSockets[1]!;
    sendTimes.length = 0;
    newMid.open();
    midMux.subscribe("c@kline_1m", () => {});
    await new Promise((r) => setTimeout(r, 110));
    expect(newMid.sent.length).toBeGreaterThanOrEqual(3);
    expect(oldMid.closed).toBe(true);
    expect(sendTimes[2]! - sendTimes[1]!).toBeGreaterThanOrEqual(20);

    // 3. Late L0 warm fetch resolving after unsubscribe must NOT refill latestMarketTickersByInstrument
    const dir = makeTempDir();
    let releaseWarm!: () => void;
    const nowStart = Date.now();
    const feed = new FixtureMarketFeed({ bars: [] });
    feed.fetchMarketTickerSnapshots = async () => {
      await new Promise<void>((r) => {
        releaseWarm = r;
      });
      return [
        {
          instrumentId: "BINANCE:BTC-USDT-PERP",
          venue: "binance",
          symbol: "BTC/USDT:USDT",
          contractType: "perpetual",
          lastPrice: assertDecimalStr("95000"),
          priceChangePct24h: assertDecimalStr("1"),
          quoteVolume24h: assertDecimalStr("900000000"),
          tsEvent: nowStart,
          tsAvailable: nowStart,
        },
      ];
    };
    const df = new TalariaDataFoundation({ dataDir: dir, feed });
    cleanups.push(() => df.close());
    const ac = new AbortController();
    const iter = df.subscribeMarketTickers(["binance"], ac.signal)[Symbol.asyncIterator]();
    const nextP = iter.next();
    await new Promise((r) => setTimeout(r, 15));
    ac.abort();
    await nextP;
    releaseWarm?.();
    await new Promise((r) => setTimeout(r, 20));
    expect(df.getLatestMarketTickers("binance")).toHaveLength(0);
  });

  it("gates single- and multi-chunk rotation on server ACK, retries on rejection or ACK timeout, and holds UNSUBSCRIBE capacity until ACK", async () => {
    // 1. Single-chunk rotation stays on old socket until ACK; code=2 aborts & retries
    const singleSockets: FakeMuxSocket[] = [];
    const singleMux = new BinanceCombinedStreamMux({
      url: "wss://fstream.binance.com/stream",
      maxStreamsPerConnection: 10,
      maxStreamsPerControlFrame: 10,
      controlPaceMs: 10,
      maxConnectionLifetimeMs: 50,
      reconnectBaseMs: 25,
      wsFactory: (url) => {
        const ws = new FakeMuxSocket(url, { autoAck: false });
        singleSockets.push(ws);
        return ws;
      },
    });
    cleanups.push(() => singleMux.close());
    singleMux.subscribe("a@kline_1m", () => {});
    const sOld = singleSockets[0]!;
    sOld.open();
    await new Promise((r) => setTimeout(r, 15));
    sOld.ack(sOld.sent[0]!.payload.id);
    await new Promise((r) => setTimeout(r, 80));
    const sRot1 = singleSockets[1]!;
    sRot1.open();
    expect(sRot1.sent).toHaveLength(1);
    expect(sOld.closed).toBe(false);
    sRot1.emit("message", { data: JSON.stringify({ id: sRot1.sent[0]!.payload.id, code: 2, msg: "bad" }) });
    expect(sRot1.closed).toBe(true);
    expect(sOld.closed).toBe(false);
    await new Promise((r) => setTimeout(r, 50));
    const sRot2 = singleSockets[2]!;
    sRot2.open();
    expect(sOld.closed).toBe(false);
    sRot2.ack(sRot2.sent[0]!.payload.id);
    expect(sOld.closed).toBe(true);

    // 2. Two-chunk rotation waits for BOTH ACKs before closing old socket; ACK timeout aborts & keeps old
    const twoSockets: FakeMuxSocket[] = [];
    const twoMux = new BinanceCombinedStreamMux({
      url: "wss://fstream.binance.com/stream",
      maxStreamsPerConnection: 10,
      maxStreamsPerControlFrame: 1,
      controlPaceMs: 10,
      controlAckTimeoutMs: 60,
      maxConnectionLifetimeMs: 50,
      reconnectBaseMs: 25,
      wsFactory: (url) => {
        const ws = new FakeMuxSocket(url, { autoAck: false });
        twoSockets.push(ws);
        return ws;
      },
    });
    cleanups.push(() => twoMux.close());
    twoMux.subscribe("a@kline_1m", () => {});
    twoMux.subscribe("b@kline_1m", () => {});
    const tOld = twoSockets[0]!;
    tOld.open();
    await new Promise((r) => setTimeout(r, 80));
    const tRot = twoSockets[1]!;
    tRot.open();
    await new Promise((r) => setTimeout(r, 25));
    expect(tRot.sent).toHaveLength(2);
    expect(tOld.closed).toBe(false);
    tRot.ack(tRot.sent[0]!.payload.id);
    expect(tOld.closed).toBe(false);
    tRot.ack(tRot.sent[1]!.payload.id);
    expect(tOld.closed).toBe(true);

    // Timeout on next rotation aborts and keeps current socket open
    await new Promise((r) => setTimeout(r, 80));
    const tRotTimeout = twoSockets[2]!;
    tRotTimeout.open();
    expect(tRot.closed).toBe(false);
    await new Promise((r) => setTimeout(r, 90));
    expect(tRotTimeout.closed).toBe(true);
    expect(tRot.closed).toBe(false);

    // 3. UNSUBSCRIBE capacity stays reserved in inFlightUnsub until ACK arrives
    const capSockets: FakeMuxSocket[] = [];
    const capMux = new BinanceCombinedStreamMux({
      url: "wss://fstream.binance.com/stream",
      maxStreamsPerConnection: 2,
      maxStreamsPerControlFrame: 1,
      controlPaceMs: 10,
      controlAckTimeoutMs: 500,
      wsFactory: (url) => {
        const ws = new FakeMuxSocket(url, { autoAck: false });
        capSockets.push(ws);
        return ws;
      },
    });
    cleanups.push(() => capMux.close());
    const unsubA = capMux.subscribe("a@kline_1m", () => {});
    capMux.subscribe("b@kline_1m", () => {});
    const c0 = capSockets[0]!;
    c0.open();
    await new Promise((r) => setTimeout(r, 35));
    c0.sent.forEach((m) => c0.ack(m.payload.id));
    unsubA();
    await new Promise((r) => setTimeout(r, 25));
    const unsubFrame = c0.sent.find((m) => m.payload.method === "UNSUBSCRIBE")!;
    expect(unsubFrame).toBeTruthy();
    // Unacked UNSUBSCRIBE still occupies capacity -> C must open shard 2
    capMux.subscribe("c@kline_1m", () => {});
    expect(capSockets).toHaveLength(2);
    // Once ACKed, capacity returns to shard 1 -> D reuses shard 1 (still 2 sockets)
    c0.ack(unsubFrame.payload.id);
    capMux.subscribe("d@kline_1m", () => {});
    expect(capSockets).toHaveLength(2);
  });

  it("paces real multi-gap warmupViewingHistory, prevents watchdog backfill on pure-price watchlist streams, and avoids backwards 1M gap heal", async () => {
    // 1. Multi-gap warmup pacing (2 distinct gaps separated by a covered middle bar)
    const dirGap = makeTempDir();
    const baseTs = Date.UTC(2026, 2, 10, 12, 0, 0);
    const hMs = 3_600_000;
    const fetchStarts: number[] = [];
    const gapFeed = new FixtureMarketFeed({ bars: [] });
    gapFeed.fetchHistoricalBars = async () => {
      fetchStarts.push(Date.now());
      return [];
    };
    const dfGap = new TalariaDataFoundation({
      dataDir: dirGap,
      feed: gapFeed,
      warmupConcurrency: 2,
      warmupPaceMs: 40,
      now: () => baseTs,
    });
    cleanups.push(() => dfGap.close());
    dfGap.registerInstrument({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      venue: "binance",
      symbol: "BTC/USDT:USDT",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      contractType: "perpetual",
      priceTick: assertDecimalStr("0.1"),
      qtyStep: assertDecimalStr("0.001"),
      priceScale: 1,
      qtyScale: 3,
      active: true,
    });
    // Middle bar splits the 5-bar target window into 2 separate missing intervals
    dfGap.ingestSynthesizedClosedBar({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      tsEvent: baseTs - 3 * hMs,
      tsAvailable: baseTs - 2 * hMs,
      open: assertDecimalStr("100"),
      high: assertDecimalStr("101"),
      low: assertDecimalStr("99"),
      close: assertDecimalStr("100"),
      volume: assertDecimalStr("1"),
      isClosed: true,
    });
    await dfGap.warmupViewingHistory("BINANCE:BTC-USDT-PERP", "1h", 5);
    expect(fetchStarts).toHaveLength(2);
    expect(fetchStarts[1]! - fetchStarts[0]!).toBeGreaterThanOrEqual(30);

    // 2. LIVE Watchdog timeout on archived pure-price watchlist stream reconnects without historical/derivative/hot/job backfill
    const dirWd = makeTempDir();
    const march1Ts = Date.UTC(2026, 2, 1, 0, 0, 0);
    const startRealWd = Date.now();
    const wdBarCalls: Array<{ sinceTs?: number; untilTs?: number; limit?: number }> = [];
    let wdDerivCalls = 0;
    let wdStreamAttempts = 0;
    const wdFeed = new FixtureMarketFeed({ bars: [] });
    wdFeed.fetchHistoricalBars = async (_inst, _tf, opts) => {
      wdBarCalls.push({ sinceTs: opts?.sinceTs, untilTs: opts?.untilTs, limit: opts?.limit });
      return [];
    };
    wdFeed.fetchHistoricalDerivatives = async () => {
      wdDerivCalls += 1;
      return [];
    };
    wdFeed.streamBars = async function* (_inst, _tf, signal) {
      wdStreamAttempts += 1;
      await new Promise<void>((r) => {
        signal?.addEventListener("abort", () => r(), { once: true });
      });
    };
    const dfWd = new TalariaDataFoundation({
      dataDir: dirWd,
      feed: wdFeed,
      feedMode: "LIVE",
      barStreamWatchdogIntervalMs: 15,
      barStreamInitialTickTimeoutMs: 25,
      initialBackoffMs: 10,
      now: () => march1Ts + (Date.now() - startRealWd),
    });
    cleanups.push(() => dfWd.close());
    dfWd.registerInstrument({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      venue: "binance",
      symbol: "BTC/USDT:USDT",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      contractType: "perpetual",
      priceTick: assertDecimalStr("0.1"),
      qtyStep: assertDecimalStr("0.001"),
      priceScale: 1,
      qtyScale: 3,
      active: true,
    });
    await dfWd.promoteToArchivedDataset("BINANCE:BTC-USDT-PERP", "manual_ingest");
    const hotBeforeWd = dfWd.getHotStats().hotBarCount;

    const acWd = new AbortController();
    const iterWd = dfWd.subscribeRealtime("BINANCE:BTC-USDT-PERP", "1m", {
      persistTarget: "viewing",
      healPreSubscriptionGap: false,
      healDerivatives: false,
      signal: acWd.signal,
    })[Symbol.asyncIterator]();
    void iterWd.next();
    await new Promise((r) => setTimeout(r, 150));
    acWd.abort();
    await iterWd.return?.();
    expect(wdStreamAttempts).toBeGreaterThanOrEqual(2);
    expect(wdBarCalls).toEqual([]);
    expect(wdDerivCalls).toBe(0);
    expect(dfWd.getHotStats().hotBarCount).toBe(hotBeforeWd);
    expect(dfWd.listDownloadJobs()).toHaveLength(0);

    // 2b. LIVE Watchdog after 1 closed bar missing exactly 1 bar heals ONLY that 1 session bar into viewing (no derivatives/hot/jobs)
    const dirWdGap = makeTempDir();
    let wdGapClock = march1Ts + 60_000;
    const wdGapBarCalls: Array<{ sinceTs?: number; untilTs?: number; limit?: number }> = [];
    let wdGapDerivCalls = 0;
    let wdGapAttempts = 0;
    const wdGapFeed = new FixtureMarketFeed({ bars: [] });
    wdGapFeed.fetchHistoricalBars = async (_inst, _tf, opts) => {
      wdGapBarCalls.push({ sinceTs: opts?.sinceTs, untilTs: opts?.untilTs, limit: opts?.limit });
      return [];
    };
    wdGapFeed.fetchHistoricalDerivatives = async () => {
      wdGapDerivCalls += 1;
      return [];
    };
    wdGapFeed.streamBars = async function* (inst, tf, signal) {
      wdGapAttempts += 1;
      if (wdGapAttempts === 1) {
        yield {
          instrumentId: inst.instrumentId,
          timeframe: tf,
          tsEvent: march1Ts,
          tsAvailable: march1Ts + 60_000,
          isBarClosed: true,
          bar: {
            instrumentId: inst.instrumentId,
            timeframe: tf,
            tsEvent: march1Ts,
            tsAvailable: march1Ts + 60_000,
            open: assertDecimalStr("100"),
            high: assertDecimalStr("101"),
            low: assertDecimalStr("99"),
            close: assertDecimalStr("100"),
            volume: assertDecimalStr("1"),
            isClosed: true,
          },
        };
      }
      await new Promise<void>((r) => {
        signal?.addEventListener("abort", () => r(), { once: true });
      });
    };
    const dfWdGap = new TalariaDataFoundation({
      dataDir: dirWdGap,
      feed: wdGapFeed,
      feedMode: "LIVE",
      barStreamWatchdogIntervalMs: 15,
      barStreamCloseGraceMs: 10,
      initialBackoffMs: 10,
      now: () => wdGapClock,
    });
    cleanups.push(() => dfWdGap.close());
    dfWdGap.registerInstrument({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      venue: "binance",
      symbol: "BTC/USDT:USDT",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      contractType: "perpetual",
      priceTick: assertDecimalStr("0.1"),
      qtyStep: assertDecimalStr("0.001"),
      priceScale: 1,
      qtyScale: 3,
      active: true,
    });
    await dfWdGap.promoteToArchivedDataset("BINANCE:BTC-USDT-PERP", "manual_ingest");
    const hotBeforeGap = dfWdGap.getHotStats().hotBarCount;
    const acWdGap = new AbortController();
    const iterWdGap = dfWdGap.subscribeRealtime("BINANCE:BTC-USDT-PERP", "1m", {
      persistTarget: "viewing",
      healPreSubscriptionGap: false,
      healDerivatives: false,
      signal: acWdGap.signal,
    })[Symbol.asyncIterator]();
    await iterWdGap.next();
    wdGapClock = march1Ts + 120_020; // misses exactly 1 closed bar (march1Ts + 60_000)
    await new Promise((r) => setTimeout(r, 80));
    acWdGap.abort();
    await iterWdGap.return?.();
    expect(wdGapAttempts).toBeGreaterThanOrEqual(2);
    expect(wdGapBarCalls).toHaveLength(1);
    expect(wdGapBarCalls[0]!.limit).toBe(1);
    expect(wdGapDerivCalls).toBe(0);
    expect(dfWdGap.getHotStats().hotBarCount).toBe(hotBeforeGap);
    expect(dfWdGap.listDownloadJobs()).toHaveLength(0);

    // 3. 1M first live tick on 2026-03-01 must NOT trigger backwards gap heal (02-01..01-30)
    const monthBarCalls: Array<{ sinceTs?: number; untilTs?: number }> = [];
    const monthFeed = new FixtureMarketFeed({ bars: [] });
    monthFeed.fetchHistoricalBars = async (_inst, _tf, opts) => {
      monthBarCalls.push({ sinceTs: opts?.sinceTs, untilTs: opts?.untilTs });
      return [];
    };
    monthFeed.streamBars = async function* (inst, tf, signal) {
      yield {
        instrumentId: inst.instrumentId,
        timeframe: tf,
        tsEvent: march1Ts,
        tsAvailable: march1Ts + 1_000,
        isBarClosed: false,
        bar: {
          instrumentId: inst.instrumentId,
          timeframe: tf,
          tsEvent: march1Ts,
          tsAvailable: march1Ts + 1_000,
          open: assertDecimalStr("100"),
          high: assertDecimalStr("102"),
          low: assertDecimalStr("99"),
          close: assertDecimalStr("101"),
          volume: assertDecimalStr("5"),
          isClosed: false,
        },
      };
      await new Promise<void>((r) => {
        signal?.addEventListener("abort", () => r(), { once: true });
      });
    };
    const dirM = makeTempDir();
    const dfM = new TalariaDataFoundation({ dataDir: dirM, feed: monthFeed, now: () => march1Ts });
    cleanups.push(() => dfM.close());
    dfM.registerInstrument({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      venue: "binance",
      symbol: "BTC/USDT:USDT",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      contractType: "perpetual",
      priceTick: assertDecimalStr("0.1"),
      qtyStep: assertDecimalStr("0.001"),
      priceScale: 1,
      qtyScale: 3,
      active: true,
    });
    const acM = new AbortController();
    const iterM = dfM.subscribeRealtime("BINANCE:BTC-USDT-PERP", "1M", {
      persistTarget: "viewing",
      healPreSubscriptionGap: false,
      healDerivatives: false,
      signal: acM.signal,
    })[Symbol.asyncIterator]();
    await iterM.next();
    await new Promise((r) => setTimeout(r, 20));
    acM.abort();
    await iterM.return?.();
    expect(monthBarCalls).toEqual([]);
  });

  it("counts rotating in-flight/acked streams toward shard capacity even after old-socket UNSUBSCRIBE ACK", async () => {
    const sockets: FakeMuxSocket[] = [];
    const mux = new BinanceCombinedStreamMux({
      url: "wss://fstream.binance.com/stream",
      maxStreamsPerConnection: 2,
      maxStreamsPerControlFrame: 2,
      controlPaceMs: 10,
      maxConnectionLifetimeMs: 50,
      reconnectBaseMs: 50,
      wsFactory: (url) => {
        const ws = new FakeMuxSocket(url, { autoAck: false });
        sockets.push(ws);
        return ws;
      },
    });
    cleanups.push(() => mux.close());

    const unsubA = mux.subscribe("a@kline_1m", () => {});
    mux.subscribe("b@kline_1m", () => {});
    const oldSock = sockets[0]!;
    oldSock.open();
    await new Promise((r) => setTimeout(r, 20));
    oldSock.ack(oldSock.sent[0]!.payload.id);

    // Wait for rotation socket to open and send [a, b]
    await new Promise((r) => setTimeout(r, 60));
    expect(sockets).toHaveLength(2);
    const rotSock = sockets[1]!;
    rotSock.open();
    expect(rotSock.sent[0]!.payload.params).toEqual(["a@kline_1m", "b@kline_1m"]);

    // Unsubscribe A on old socket and ACK it while rotatingSocket still holds [a, b]
    unsubA();
    await new Promise((r) => setTimeout(r, 20));
    const unsubFrame = oldSock.sent.find((m) => m.payload.method === "UNSUBSCRIBE")!;
    oldSock.ack(unsubFrame.payload.id);

    // Subscribing C MUST open a new shard so rotSock never sends a 3rd stream
    mux.subscribe("c@kline_1m", () => {});
    expect(sockets).toHaveLength(3);
    const rotParams = rotSock.sent.flatMap((m) => m.payload.params);
    expect(rotParams).not.toContain("c@kline_1m");
  });

  it("triggers immediate gap catchup via onReconnected after replacement mux reconnect without waiting for a new tick", async () => {
    vi.useFakeTimers();
    cleanups.push(() => { vi.useRealTimers(); });
    const t0 = Date.UTC(2026, 11, 21, 0, 0, 0);
    let clockTs = t0;
    vi.setSystemTime(clockTs);
    const sockets: FakeMuxSocket[] = [];
    const fetchCalls: Array<{ sinceTs?: number; untilTs?: number }> = [];
    const feed = new MultiVenueMarketFeed({
      binanceOptions: {
        combinedStreamWsFactory: (url) => {
          const socket = new FakeMuxSocket(url, { autoAck: false });
          sockets.push(socket);
          return socket;
        },
        fetchFn: async (input) => {
          const url = new URL(String(input));
          fetchCalls.push({
            sinceTs: Number(url.searchParams.get("startTime") ?? 0),
            untilTs: Number(url.searchParams.get("endTime") ?? 0),
          });
          return Response.json([
            [t0, "95000", "95010", "94990", "95005", "10", t0 + 59_999],
            [t0 + 60_000, "95005", "95020", "95000", "95015", "12", t0 + 119_999],
          ]);
        },
      },
    });
    const df = new TalariaDataFoundation({
      dataDir: makeTempDir(),
      feed,
      feedMode: "LIVE",
      now: () => clockTs,
    });
    df.registerInstrument(btc);
    const backfilled: BarRecord[] = [];
    df.onBarsBackfilled((event) => backfilled.push(...event.bars));
    const ac = new AbortController();
    const pump = (async () => {
      for await (const _tick of df.subscribeRealtime(btc.instrumentId, "1m", {
        signal: ac.signal,
        persistTarget: "viewing",
        healPreSubscriptionGap: false,
        healDerivatives: false,
      })) {
        // drain
      }
    })();
    cleanups.push(async () => {
      ac.abort();
      await pump;
      await df.close();
    });

    await vi.advanceTimersByTimeAsync(1);
    const first = sockets[0]!;
    first.open();
    await vi.advanceTimersByTimeAsync(10);
    first.ack(first.sent[0]!.payload.id);
    // Deliver initial forming tick at t0 (no closed bar yet -> baseline set at t0)
    emitBar(first, "1m", t0, false, "95001");
    await vi.advanceTimersByTimeAsync(50);

    // Advance past two 1m closes, force socket drop & replacement reconnect with NO new kline tick emitted
    clockTs = t0 + 130_000;
    vi.setSystemTime(clockTs);
    first.close();
    await vi.advanceTimersByTimeAsync(1_200);
    const replacement = sockets[1]!;
    replacement.open();
    await vi.advanceTimersByTimeAsync(300);
    replacement.ack(replacement.sent[0]!.payload.id);
    await vi.advanceTimersByTimeAsync(100);

    expect(fetchCalls.length).toBeGreaterThanOrEqual(1);
    expect(backfilled.map((b) => b.tsEvent)).toEqual([t0, t0 + 60_000]);
  });

  it("isolates throwing onReconnected listeners and staggers >2 concurrent stream reconnect callbacks", async () => {
    vi.useFakeTimers();
    cleanups.push(() => { vi.useRealTimers(); });
    const sockets: FakeMuxSocket[] = [];
    const feed = new MultiVenueMarketFeed({
      binanceOptions: {
        combinedStreamWsFactory: (url) => {
          const socket = new FakeMuxSocket(url, { autoAck: false });
          sockets.push(socket);
          return socket;
        },
        fetchFn: async () => Response.json([]),
      },
    });
    const events: string[] = [];
    const ac = new AbortController();
    const timeframes: Timeframe[] = ["1m", "3m", "5m", "15m"];
    const pumps = timeframes.map((tf, idx) =>
      (async () => {
        for await (const _tick of feed.streamBars(btc, tf, ac.signal, {
          onReconnected: () => {
            events.push(tf);
            if (idx === 0) {
              throw new Error("boom in listener 0");
            }
          },
        })) {
          // drain
        }
      })(),
    );
    cleanups.push(async () => {
      ac.abort();
      await Promise.allSettled(pumps);
      await feed.close?.();
    });

    await vi.advanceTimersByTimeAsync(1);
    const first = sockets[0]!;
    first.open();
    await vi.advanceTimersByTimeAsync(500);
    for (const s of first.sent) {
      first.ack(s.payload.id);
    }

    // Trigger socket drop + reconnect; unsubscribe 5m during stagger window and confirm it never fires
    first.close();
    await vi.advanceTimersByTimeAsync(1_200);
    const replacement = sockets[1]!;
    replacement.open();
    // Immediately after open: only first 2 fire (and throwing listener 0 does NOT break listener 1)
    expect(events).toEqual(["1m", "3m"]);
    // After stagger delay (75ms): remaining 2 fire
    await vi.advanceTimersByTimeAsync(100);
    expect(events).toEqual(["1m", "3m", "5m", "15m"]);

    // Unsubscribe 5m during stagger window -> ghost callback must NOT fire
    events.length = 0;
    const ac5m = new AbortController();
    const acKeep = [new AbortController(), new AbortController(), new AbortController()];
    const extraPumps = [
      { tf: "30m" as Timeframe, signal: acKeep[0]!.signal },
      { tf: "1h" as Timeframe, signal: acKeep[1]!.signal },
      { tf: "2h" as Timeframe, signal: ac5m.signal },
      { tf: "4h" as Timeframe, signal: acKeep[2]!.signal },
    ].map(({ tf, signal }) =>
      (async () => {
        for await (const _tick of feed.streamBars(btc, tf, signal, {
          onReconnected: () => {
            events.push(`extra:${tf}`);
          },
        })) {
          // drain
        }
      })(),
    );
    await vi.advanceTimersByTimeAsync(500);
    for (const s of replacement.sent) {
      replacement.ack(s.payload.id);
    }
    replacement.close();
    await vi.advanceTimersByTimeAsync(1_200);
    const replacement2 = sockets[2]!;
    replacement2.open();
    ac5m.abort();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(300);
    expect(events).not.toContain("extra:2h");
    expect(events).toContain("extra:4h");
    acKeep.forEach((c) => c.abort());
    await Promise.allSettled(extraPumps);
  });

  it("clears pending stagger timers on feed.close() without firing callbacks", async () => {
    vi.useFakeTimers();
    cleanups.push(() => { vi.useRealTimers(); });
    const sockets: FakeMuxSocket[] = [];
    const feed = new MultiVenueMarketFeed({
      binanceOptions: {
        combinedStreamWsFactory: (url) => {
          const socket = new FakeMuxSocket(url, { autoAck: false });
          sockets.push(socket);
          return socket;
        },
        fetchFn: async () => Response.json([]),
      },
    });
    const events: string[] = [];
    const ac = new AbortController();
    const timeframes: Timeframe[] = ["1m", "3m", "5m", "15m"];
    const pumps = timeframes.map((tf) =>
      (async () => {
        for await (const _tick of feed.streamBars(btc, tf, ac.signal, {
          onReconnected: () => {
            events.push(tf);
          },
        })) {
          // drain
        }
      })(),
    );
    await vi.advanceTimersByTimeAsync(1);
    const first = sockets[0]!;
    first.open();
    await vi.advanceTimersByTimeAsync(500);
    for (const s of first.sent) {
      first.ack(s.payload.id);
    }
    first.close();
    await vi.advanceTimersByTimeAsync(1_200);
    const replacement = sockets[1]!;
    replacement.open();
    expect(events).toEqual(["1m", "3m"]);
    await feed.close?.();
    await vi.advanceTimersByTimeAsync(200);
    expect(events).toEqual(["1m", "3m"]);
    ac.abort();
    await Promise.allSettled(pumps);
  });

  it("sends active RFC 6455 Ping every 10s on mux and tears down silent sockets in under 20s", async () => {
    vi.useFakeTimers();
    cleanups.push(() => { vi.useRealTimers(); });

    interface PingableSocket extends FakeMuxSocket {
      pings: number;
      terminated: boolean;
      pongListeners: Array<(data?: unknown) => void>;
      ping(data?: unknown): void;
      on(event: "pong", listener: (data?: unknown) => void): void;
      off(event: "pong", listener: (data?: unknown) => void): void;
      terminate(): void;
    }
    const sockets: PingableSocket[] = [];
    const makePingable = (url: string): PingableSocket => {
      const base = new FakeMuxSocket(url) as PingableSocket;
      base.pings = 0;
      base.terminated = false;
      base.pongListeners = [];
      base.ping = () => { base.pings += 1; };
      base.on = (_ev, fn) => { base.pongListeners.push(fn); };
      base.off = (_ev, fn) => {
        const idx = base.pongListeners.indexOf(fn);
        if (idx >= 0) base.pongListeners.splice(idx, 1);
      };
      base.terminate = () => {
        base.terminated = true;
        base.close();
      };
      return base;
    };

    const mux = new BinanceCombinedStreamMux({
      url: "wss://fstream.binance.com/stream",
      reconnectBaseMs: 100,
      wsFactory: (url) => {
        const s = makePingable(url);
        sockets.push(s);
        return s;
      },
    });
    cleanups.push(() => mux.close());
    mux.subscribe("btcusdt@kline_1m", () => {});

    const s0 = sockets[0]!;
    s0.open();
    // 10s: first ping sent; reply with pong -> socket stays healthy
    await vi.advanceTimersByTimeAsync(10_000);
    expect(s0.pings).toBe(1);
    s0.pongListeners.forEach((fn) => fn());
    await vi.advanceTimersByTimeAsync(5_000);
    expect(s0.terminated).toBe(false);
    expect(sockets).toHaveLength(1);

    // 20s: second ping sent; no pong -> teardown at 25s (5s after ping, 15s from last pong) and reconnect <20s
    await vi.advanceTimersByTimeAsync(5_000);
    expect(s0.pings).toBe(2);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(s0.terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(s0.terminated).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(sockets).toHaveLength(2);
  });

  it("folds Binance perpetual markPrice@1s into shared CombinedStreamMux and enforces 451 error propagation", async () => {
    vi.useFakeTimers();
    cleanups.push(() => { vi.useRealTimers(); });
    const sockets: FakeMuxSocket[] = [];
    const feed = new CcxtBinanceUsdmFeed({
      now: () => 1_700_000_060_000,
      combinedStreamControlPaceMs: 5,
      combinedStreamWsFactory: (url) => {
        const ws = new FakeMuxSocket(url);
        sockets.push(ws);
        return ws;
      },
      fetchFn: async () => Response.json([]),
    });
    cleanups.push(() => feed.close());

    const eth = {
      ...btc,
      instrumentId: "BINANCE:ETH-USDT-PERP",
      symbol: "ETH/USDT:USDT",
      baseAsset: "ETH",
    };
    const ac = new AbortController();
    const derivs: Array<{ id: string; kind: string; value: string }> = [];
    const klines: string[] = [];

    const p1 = (async () => {
      for await (const tick of feed.streamBars(btc, "1m", ac.signal)) {
        klines.push(`${tick.instrumentId}:${tick.bar.close}`);
      }
    })().catch(() => {});
    const p2 = (async () => {
      for await (const tick of feed.streamBars(eth, "1m", ac.signal)) {
        klines.push(`${tick.instrumentId}:${tick.bar.close}`);
      }
    })().catch(() => {});
    let derivError: unknown = null;
    const p3 = (async () => {
      try {
        for await (const rec of feed.streamDerivatives(
          btc,
          ["mark_price", "index_price", "premium_index", "funding_rate"],
          ac.signal,
        )) {
          derivs.push({ id: rec.instrumentId, kind: rec.kind, value: rec.value });
        }
      } catch (err) {
        derivError = err;
      }
    })();
    const p4 = (async () => {
      for await (const rec of feed.streamDerivatives(eth, ["mark_price"], ac.signal)) {
        derivs.push({ id: rec.instrumentId, kind: rec.kind, value: rec.value });
      }
    })().catch(() => {});

    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(1);
    sockets[0]!.open();
    await vi.advanceTimersByTimeAsync(20);
    const subscribed = sockets[0]!.sent.flatMap((f) => f.payload.params ?? []);
    expect(subscribed.sort()).toEqual([
      "btcusdt@aggTrade",
      "btcusdt@kline_1m",
      "btcusdt@markPrice@1s",
      "ethusdt@aggTrade",
      "ethusdt@kline_1m",
      "ethusdt@markPrice@1s",
    ]);

    sockets[0]!.emit("message", {
      data: JSON.stringify({
        stream: "btcusdt@markPrice@1s",
        data: {
          e: "markPriceUpdate",
          E: 1_700_000_060_000,
          s: "BTCUSDT",
          p: "95100",
          i: "95000",
          r: "0.0001",
          T: 1_700_028_800_000,
        },
      }),
    });
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        stream: "ethusdt@markPrice@1s",
        data: {
          e: "markPriceUpdate",
          E: 1_700_000_060_000,
          s: "ETHUSDT",
          p: "3300.5",
        },
      }),
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(derivs.some((d) => d.id === btc.instrumentId && d.kind === "mark_price" && d.value === "95100")).toBe(true);
    expect(derivs.some((d) => d.id === btc.instrumentId && d.kind === "index_price" && d.value === "95000")).toBe(true);
    expect(derivs.some((d) => d.id === btc.instrumentId && d.kind === "funding_rate" && d.value === "0.0001")).toBe(true);
    expect(derivs.some((d) => d.id === eth.instrumentId && d.kind === "mark_price" && d.value === "3300.5")).toBe(true);

    sockets[0]!.emit("error", { error: new Error("Unexpected server response: 451") });
    await vi.advanceTimersByTimeAsync(10);
    await p3;
    expect(String(derivError)).toMatch(/451/);

    ac.abort();
    await Promise.allSettled([p1, p2, p4]);
    expect(sockets).toHaveLength(1);
  });

  it("applies active 10s Ping/Pong teardown (<20s) to auxiliary native kline and ticker WebSockets", async () => {
    vi.useFakeTimers();
    cleanups.push(() => { vi.useRealTimers(); });

    const makeSilentPingSocket = () => {
      const listeners = new Map<string, Array<(ev: unknown) => void>>();
      const state = { pings: 0, terminated: false, closed: false };
      const socket = {
        readyState: 1,
        addEventListener(type: string, fn: (ev: unknown) => void) {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
        removeEventListener(type: string, fn: (ev: unknown) => void) {
          const list = listeners.get(type) ?? [];
          const idx = list.indexOf(fn);
          if (idx >= 0) list.splice(idx, 1);
        },
        on(_event: "pong", _fn: (data?: unknown) => void) {},
        off(_event: "pong", _fn: (data?: unknown) => void) {},
        ping() { state.pings += 1; },
        terminate() { state.terminated = true; state.closed = true; },
        close() { state.closed = true; },
      };
      return { socket, state };
    };

    const klineSock = makeSilentPingSocket();
    const tickerSock = makeSilentPingSocket();
    const feed = new CcxtBinanceUsdmFeed({
      useCombinedStreams: false,
      klineWsFactory: () => klineSock.socket,
      tickerWsFactory: () => tickerSock.socket,
      fetchFn: async () => Response.json([]),
    });
    cleanups.push(() => feed.close());

    let klineErr: unknown = null;
    let tickerErr: unknown = null;
    const pKline = (async () => {
      try {
        for await (const _t of feed.streamBars(btc, "1m")) {
          // drain
        }
      } catch (err) {
        klineErr = err;
      }
    })();
    const pTicker = (async () => {
      try {
        for await (const _b of feed.streamMarketTickers("binance")) {
          // drain
        }
      } catch (err) {
        tickerErr = err;
      }
    })();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(klineSock.state.pings).toBe(1);
    expect(tickerSock.state.pings).toBe(1);
    expect(klineSock.state.terminated).toBe(false);
    expect(tickerSock.state.terminated).toBe(false);

    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.all([pKline, pTicker]);
    expect(klineSock.state.terminated).toBe(true);
    expect(tickerSock.state.terminated).toBe(true);
    expect(String(klineErr)).toMatch(/pong timeout/i);
    expect(String(tickerErr)).toMatch(/pong timeout/i);
  });

  it("refreshes unclosed forming bars in DecimalStr from @aggTrade and @bookTicker without polluting closed storage", async () => {
    vi.useFakeTimers();
    cleanups.push(() => { vi.useRealTimers(); });
    const t0 = 1_700_000_040_000;
    let nowTs = t0 + 1_000;
    const sockets: FakeMuxSocket[] = [];
    const feed = new CcxtBinanceUsdmFeed({
      now: () => nowTs,
      combinedStreamControlPaceMs: 5,
      tradeFormingThrottleMs: 0,
      combinedStreamWsFactory: (url) => {
        const ws = new FakeMuxSocket(url);
        sockets.push(ws);
        return ws;
      },
      fetchFn: async () => Response.json([]),
    });
    const df = new TalariaDataFoundation({
      dataDir: makeTempDir(),
      feed,
      feedMode: "LIVE",
      autoBackfillOnEmpty: false,
      barStreamWatchdogIntervalMs: 0,
      now: () => nowTs,
    });
    cleanups.push(async () => {
      await df.close();
      await feed.close();
    });

    const received: MarketTickEvent[] = [];
    const ac = new AbortController();
    const pump = (async () => {
      for await (const tick of df.subscribeRealtime(btc.instrumentId, "1m", {
        signal: ac.signal,
        persistTarget: "viewing",
        healPreSubscriptionGap: false,
        healDerivatives: false,
      })) {
        received.push(tick);
      }
    })();

    await vi.advanceTimersByTimeAsync(1);
    sockets[0]!.open();
    await vi.advanceTimersByTimeAsync(20);

    // Native open 1m kline establishes open/vol/quoteVol
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        stream: "btcusdt@kline_1m",
        data: {
          k: {
            t: t0, T: t0 + 59_999, s: "BTCUSDT", i: "1m",
            o: "95000", h: "95010", l: "94990", c: "95005",
            v: "10", q: "950050", V: "4", Q: "380020", x: false,
          },
        },
      }),
    });
    // Real-time @aggTrade frames refresh close/high/low strictly in memory
    nowTs = t0 + 1_100;
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        stream: "btcusdt@aggTrade",
        data: { e: "aggTrade", E: nowTs, T: nowTs, s: "BTCUSDT", p: "95200.5", q: "0.25" },
      }),
    });
    nowTs = t0 + 1_200;
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        stream: "btcusdt@aggTrade",
        data: { e: "aggTrade", E: nowTs, T: nowTs, s: "BTCUSDT", p: "94800.2", q: "0.5" },
      }),
    });
    // Out-of-window trade (>= barCloseTs) must NOT mutate the expired bar
    nowTs = t0 + 60_500;
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        stream: "btcusdt@aggTrade",
        data: { e: "aggTrade", E: nowTs, T: nowTs, s: "BTCUSDT", p: "99999.9", q: "1" },
      }),
    });
    await vi.advanceTimersByTimeAsync(10);

    expect(received).toHaveLength(3);
    expect(received[2]!.isBarClosed).toBe(false);
    expect(received[2]!.bar).toMatchObject({
      open: "95000",
      high: "95200.5",
      low: "94800.2",
      close: "94800.2",
      volume: "10",
      quoteVolume: "950050",
      takerBuyVolume: "4",
      isClosed: false,
    });

    // Unclosed trade preview is NEVER persisted to closed storage (hot, cold, or Viewing Cache)
    expect(df.getHotStats().hotBarCount).toBe(0);
    expect(df.getViewingCacheStats().barCount).toBe(0);
    const strictDuring = await df.queryPit({
      instrumentId: btc.instrumentId,
      timeframe: "1m",
      cutoffTs: t0 + 5_000,
      limitBars: 10,
      strictCutoff: true,
      includeDerivatives: false,
    });
    expect(strictDuring.bars).toEqual([]);

    // Live query with includeLiveFormingBar sees the refreshed preview
    nowTs = t0 + 5_000;
    const liveDuring = await df.queryPit({
      instrumentId: btc.instrumentId,
      timeframe: "1m",
      cutoffTs: nowTs,
      limitBars: 10,
      includeLiveFormingBar: true,
      includeDerivatives: false,
    });
    expect(liveDuring.bars).toHaveLength(1);
    expect(liveDuring.bars[0]).toMatchObject({
      close: "94800.2",
      high: "95200.5",
      low: "94800.2",
      isClosed: false,
    });

    // Authoritative closed kline supersedes preview with exact quoteVolume & takerBuyVolume
    nowTs = t0 + 60_000;
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        stream: "btcusdt@kline_1m",
        data: {
          k: {
            t: t0, T: t0 + 59_999, s: "BTCUSDT", i: "1m",
            o: "95000", h: "95200.5", l: "94800.2", c: "95050",
            v: "25", q: "2376250.75", V: "12.5", Q: "1188125.5", x: true,
          },
        },
      }),
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(df.getViewingCacheStats().barCount).toBe(1);
    const settled = await df.queryPit({
      instrumentId: btc.instrumentId,
      timeframe: "1m",
      cutoffTs: t0 + 65_000,
      limitBars: 10,
      strictCutoff: true,
      includeDerivatives: false,
    });
    expect(settled.bars).toHaveLength(1);
    expect(settled.bars[0]).toMatchObject({
      close: "95050",
      quoteVolume: "2376250.75",
      takerBuyVolume: "12.5",
      isClosed: true,
    });

    ac.abort();
    await pump;

    // Also verify @bookTicker midpoint in exact DecimalStr
    const bookSockets: FakeMuxSocket[] = [];
    let bookNow = t0 + 1_000;
    const bookFeed = new CcxtBinanceUsdmFeed({
      now: () => bookNow,
      combinedStreamControlPaceMs: 5,
      realtimeQuoteStream: "bookTicker",
      tradeFormingThrottleMs: 0,
      combinedStreamWsFactory: (url) => {
        const ws = new FakeMuxSocket(url);
        bookSockets.push(ws);
        return ws;
      },
      fetchFn: async () => Response.json([]),
    });
    cleanups.push(() => bookFeed.close());
    const bookTicks: MarketTickEvent[] = [];
    const acBook = new AbortController();
    const bookPump = (async () => {
      for await (const tick of bookFeed.streamBars(btc, "1m", acBook.signal)) {
        bookTicks.push(tick);
      }
    })();
    await vi.advanceTimersByTimeAsync(1);
    bookSockets[0]!.open();
    await vi.advanceTimersByTimeAsync(20);
    bookSockets[0]!.emit("message", {
      data: JSON.stringify({
        stream: "btcusdt@kline_1m",
        data: {
          k: { t: t0, T: t0 + 59_999, s: "BTCUSDT", i: "1m", o: "95000", h: "95000", l: "95000", c: "95000", v: "1", x: false },
        },
      }),
    });
    bookSockets[0]!.emit("message", {
      data: JSON.stringify({
        stream: "btcusdt@bookTicker",
        data: { s: "BTCUSDT", b: "95000.1", a: "95000.3", T: bookNow },
      }),
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(bookTicks.at(-1)?.bar.close).toBe("95000.2");
    expect(bookTicks.at(-1)?.isBarClosed).toBe(false);
    acBook.abort();
    await bookPump;
  });

  it("never promotes a trade- or quote-mutated forming preview to isClosed=true when the close frame is skipped", async () => {
    vi.useFakeTimers();
    cleanups.push(() => { vi.useRealTimers(); });
    const t0 = Date.UTC(2026, 11, 20, 11, 0, 0);
    let nowTs = t0 + 1_000;
    const sockets: FakeMuxSocket[] = [];

    const feed = new CcxtBinanceUsdmFeed({
      now: () => nowTs,
      combinedStreamControlPaceMs: 5,
      tradeFormingThrottleMs: 0,
      combinedStreamWsFactory: (url) => {
        const ws = new FakeMuxSocket(url);
        sockets.push(ws);
        return ws;
      },
      fetchFn: async () => Response.json([]),
    });
    cleanups.push(() => feed.close());

    const ticks: MarketTickEvent[] = [];
    const ac = new AbortController();
    const pump = (async () => {
      for await (const tick of feed.streamBars(btc, "1m", ac.signal)) {
        ticks.push(tick);
      }
    })();

    await vi.advanceTimersByTimeAsync(1);
    sockets[0]!.open();
    await vi.advanceTimersByTimeAsync(20);

    // Bar t0 opens natively
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        stream: "btcusdt@kline_1m",
        data: {
          k: {
            t: t0, T: t0 + 59_999, s: "BTCUSDT", i: "1m",
            o: "95000", h: "95010", l: "94990", c: "95005",
            v: "10", x: false,
          },
        },
      }),
    });
    // Trade mutates forming preview of t0
    nowTs = t0 + 2_000;
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        stream: "btcusdt@aggTrade",
        data: { e: "aggTrade", E: nowTs, T: nowTs, s: "BTCUSDT", p: "95300.5", q: "1" },
      }),
    });
    // Close frame (k.x=true) for t0 is skipped; contiguous next bar t0+60s arrives
    nowTs = t0 + 60_500;
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        stream: "btcusdt@kline_1m",
        data: {
          k: {
            t: t0 + 60_000, T: t0 + 119_999, s: "BTCUSDT", i: "1m",
            o: "95100", h: "95120", l: "95090", c: "95110",
            v: "3", x: false,
          },
        },
      }),
    });
    await vi.advanceTimersByTimeAsync(10);

    // t0 MUST NOT be fabricated as closed from the trade-mutated preview
    expect(ticks.filter((t) => t.tsEvent === t0 && t.isBarClosed)).toHaveLength(0);
    expect(ticks.some((t) => t.tsEvent === t0 && !t.isBarClosed && t.bar.close === "95300.5")).toBe(true);
    expect(ticks.some((t) => t.tsEvent === t0 + 60_000 && !t.isBarClosed)).toBe(true);

    // Unmodified bar t0+60s (never trade-mutated) keeps existing behavior when t0+120s arrives
    nowTs = t0 + 120_500;
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        stream: "btcusdt@kline_1m",
        data: {
          k: {
            t: t0 + 120_000, T: t0 + 179_999, s: "BTCUSDT", i: "1m",
            o: "95110", h: "95130", l: "95100", c: "95120",
            v: "4", x: false,
          },
        },
      }),
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(ticks.filter((t) => t.tsEvent === t0 + 60_000 && t.isBarClosed)).toHaveLength(1);

    // Authoritative kline frame clears dirtyByTrade so a subsequent unmodified skip closes cleanly
    nowTs = t0 + 121_000;
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        stream: "btcusdt@aggTrade",
        data: { e: "aggTrade", E: nowTs, T: nowTs, s: "BTCUSDT", p: "95500", q: "1" },
      }),
    });
    nowTs = t0 + 122_000;
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        stream: "btcusdt@kline_1m",
        data: {
          k: {
            t: t0 + 120_000, T: t0 + 179_999, s: "BTCUSDT", i: "1m",
            o: "95110", h: "95500", l: "95100", c: "95500",
            v: "6", x: false,
          },
        },
      }),
    });
    nowTs = t0 + 180_500;
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        stream: "btcusdt@kline_1m",
        data: {
          k: {
            t: t0 + 180_000, T: t0 + 239_999, s: "BTCUSDT", i: "1m",
            o: "95500", h: "95510", l: "95490", c: "95505",
            v: "1", x: false,
          },
        },
      }),
    });
    await vi.advanceTimersByTimeAsync(10);
    const closedAfterAuth = ticks.filter((t) => t.tsEvent === t0 + 120_000 && t.isBarClosed);
    expect(closedAfterAuth).toHaveLength(1);
    expect(closedAfterAuth[0]!.bar.volume).toBe("6");

    ac.abort();
    await pump;
  });
});
