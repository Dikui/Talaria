import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord } from "@talaria/types";
import {
  BinanceCombinedStreamMux,
  CcxtBinanceUsdmFeed,
  FixtureMarketFeed,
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
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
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
    this.sent.push({
      ts: Date.now(),
      payload: JSON.parse(data) as { method: string; params: string[]; id: number },
    });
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

describe("BinanceCombinedStreamMux", () => {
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
    // Open replacement socket -> old socket closes AFTER replacement resubscribes
    sockets[1]!.open();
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
});
