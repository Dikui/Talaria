/**
 * Spec tests for CcxtBinanceUsdmFeed, FixtureMarketFeed, and in-memory vs hot-store separation.
 * Provenance: Ticket 02, GLOSSARY.md, docs/architecture.md §4.1, ADR-0003.
 * Scale: medium | Kind: spec
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  isFundingSettlementRecord,
  type DerivativeRecord,
  type MarketTickEvent,
} from "@talaria/types";
import {
  CcxtBinanceUsdmFeed,
  FileInstrumentCatalog,
  FixtureMarketFeed,
  TalariaDataFoundation,
  timeframeToMs,
  type BinanceFetchLike,
  type WebSocketLike,
} from "../src/index.js";

function createMockNativeSocket(): {
  readonly socket: WebSocketLike;
  emit(type: "open" | "message" | "error" | "close", event: unknown): void;
} {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const socket: WebSocketLike = {
    addEventListener(type, listener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    close() {},
  };
  return {
    socket,
    emit(type, event) {
      for (const listener of listeners.get(type) ?? []) {
        listener(event);
      }
    },
  };
}

const tempDirs: string[] = [];

function makeTempDataDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-df-feed-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("MarketFeed & realtime vs hot-store separation (Seam 2)", () => {
  it("normalizes Binance historical OHLCV and derivative payloads to DecimalStr without network access", async () => {
    const dataDir = makeTempDataDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const btc = catalog.get("BTC-USDT-PERP")!;
    const fixedNow = 1_700_002_000_000;

    const mockFetch: BinanceFetchLike = async (url) => {
      if (url.includes("/fapi/v1/klines")) {
        return {
          ok: true,
          status: 200,
          async json() {
            return [
              [
                1_700_000_000_000,
                "50000.14",
                "50100.16",
                "49950.04",
                "50050.09",
                "0.001",
                1_700_000_899_999,
              ],
              // Unclosed bar whose close time (1_700_002_700_000) is after fixedNow
              [1_700_001_800_000, "50050.1", "50080.2", "50020.0", "50060.0", "2.5", 1_700_002_699_999],
            ];
          },
          async arrayBuffer() {
            return new ArrayBuffer(0);
          },
        };
      }
      if (url.includes("/fapi/v1/fundingRate")) {
        return {
          ok: true,
          status: 200,
          async json() {
            return [{ fundingTime: 1_700_000_000_000, fundingRate: "0.0001" }];
          },
          async arrayBuffer() {
            return new ArrayBuffer(0);
          },
        };
      }
      if (url.includes("/fapi/v1/markPriceKlines")) {
        return {
          ok: true,
          status: 200,
          async json() {
            return [[1_700_001_000_000, "50050", "50060", "50040", "50051.25", "0"]];
          },
          async arrayBuffer() {
            return new ArrayBuffer(0);
          },
        };
      }
      if (url.includes("/fapi/v1/indexPriceKlines")) {
        return {
          ok: true,
          status: 200,
          async json() {
            return [[1_700_001_000_000, "50050", "50060", "50040", "50050.75", "0"]];
          },
          async arrayBuffer() {
            return new ArrayBuffer(0);
          },
        };
      }
      if (url.includes("/futures/data/openInterestHist")) {
        return {
          ok: true,
          status: 200,
          async json() {
            return [{ timestamp: 1_700_001_000_000, sumOpenInterest: "84210.1259" }];
          },
          async arrayBuffer() {
            return new ArrayBuffer(0);
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return {};
        },
        async arrayBuffer() {
          return new ArrayBuffer(0);
        },
      };
    };

    const feed = new CcxtBinanceUsdmFeed({
      fetchFn: mockFetch,
      now: () => fixedNow,
    });

    const bars = await feed.fetchHistoricalBars(btc, "15m");
    expect(bars).toHaveLength(1);
    expect(bars[0]).toEqual({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      tsEvent: 1_700_000_000_000,
      tsAvailable: fixedNow,
      open: "50000.1",
      high: "50100.2",
      low: "49950",
      close: "50050.1",
      volume: "0.001",
      isClosed: true,
    });

    const derivatives = await feed.fetchHistoricalDerivatives(btc, [
      "funding_rate",
      "mark_price",
      "index_price",
      "open_interest",
    ]);
    expect(derivatives.map((d) => [d.kind, d.value])).toEqual([
      ["funding_rate", "0.0001"],
      ["index_price", "50050.8"],
      ["mark_price", "50051.3"],
      ["open_interest", "84210.1259"],
    ]);
  });

  it("loads deterministic FixtureMarketFeed from JSON file for offline and demo mode", async () => {
    const dataDir = makeTempDataDir();
    const fixtureFile = path.join(dataDir, "fixture.json");
    writeFileSync(
      fixtureFile,
      JSON.stringify({
        bars: [
          {
            instrumentId: "BTC-USDT-PERP",
            timeframe: "15m",
            tsEvent: 1_700_000_000_000,
            tsAvailable: 1_700_000_900_000,
            open: "50000",
            high: "50100.5",
            low: "49950.2",
            close: "50080.1",
            volume: "12.345",
            isClosed: true,
          },
        ],
        derivatives: [
          {
            instrumentId: "BTC-USDT-PERP",
            kind: "funding_rate",
            tsEvent: 1_700_000_000_000,
            tsAvailable: 1_700_000_005_000,
            value: "0.0001",
          },
        ],
      }),
      "utf8",
    );

    const feed = FixtureMarketFeed.fromFile(fixtureFile);
    const catalog = new FileInstrumentCatalog(dataDir);
    const btc = catalog.get("BTC-USDT-PERP")!;

    const bars = await feed.fetchHistoricalBars(btc, "15m");
    const derivs = await feed.fetchHistoricalDerivatives(btc, ["funding_rate"]);
    expect(bars).toHaveLength(1);
    expect(bars[0]?.close).toBe("50080.1");
    expect(derivs).toHaveLength(1);
    expect(derivs[0]?.value).toBe("0.0001");
  });

  it("streams unclosed intra-bar ticks strictly in memory while persisting only closed bars and derivatives", async () => {
    const dataDir = makeTempDataDir();
    let tickClock = 1_700_000_100_000;
    const feed = new CcxtBinanceUsdmFeed({
      fetchFn: async () => ({
        ok: true,
        status: 200,
        async json() {
          return [];
        },
        async arrayBuffer() {
          return new ArrayBuffer(0);
        },
      }),
      klineWsFactory: () => {
        const mock = createMockNativeSocket();
        setTimeout(() => {
          mock.emit("message", {
            data: JSON.stringify({
              e: "kline",
              k: {
                t: 1_700_000_000_000,
                T: 1_700_000_899_999,
                s: "BTCUSDT",
                i: "15m",
                o: "50000.0",
                h: "50020.0",
                l: "49990.0",
                c: "50010.0",
                v: "1.5",
                x: false,
              },
            }),
          });
        }, 5);
        setTimeout(() => {
          mock.emit("message", {
            data: JSON.stringify({
              e: "kline",
              k: {
                t: 1_700_000_000_000,
                T: 1_700_000_899_999,
                s: "BTCUSDT",
                i: "15m",
                o: "50000.0",
                h: "50050.0",
                l: "49980.0",
                c: "50040.0",
                v: "4.2",
                x: true,
              },
            }),
          });
          mock.emit("message", {
            data: JSON.stringify({
              e: "kline",
              k: {
                t: 1_700_000_900_000,
                T: 1_700_001_799_999,
                s: "BTCUSDT",
                i: "15m",
                o: "50040.0",
                h: "50045.0",
                l: "50030.0",
                c: "50042.0",
                v: "0.4",
                x: false,
              },
            }),
          });
        }, 15);
        return mock.socket;
      },
      now: () => {
        tickClock += 1000;
        return tickClock;
      },
    });

    const foundation = new TalariaDataFoundation({ dataDir, feed });
    const received: MarketTickEvent[] = [];

    const stream = foundation.subscribeRealtime("BTC-USDT-PERP", "15m");
    for await (const evt of stream) {
      received.push(evt);
      if (received.length >= 3) {
        break;
      }
    }

    // First tick (unclosed), closed previous bar, new open tick
    expect(received.map((e) => [e.tsEvent, e.isBarClosed])).toEqual([
      [1_700_000_000_000, false],
      [1_700_000_000_000, true],
      [1_700_000_900_000, false],
    ]);

    // Also ingest derivatives
    await foundation.ingestDerivative({
      instrumentId: "BTC-USDT-PERP",
      kind: "mark_price",
      tsEvent: 1_700_000_000_000,
      tsAvailable: 1_700_000_001_000,
      value: assertDecimalStr("50041.5"),
    });

    const stats = foundation.getHotStats();
    expect(stats.hotBarCount).toBe(1);
    expect(stats.hotDerivativeCount).toBe(1);

    const pit = await foundation.queryPit({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      cutoffTs: 1_700_001_000_000,
      limitBars: 10,
      includeDerivatives: true,
    });
    expect(pit.bars).toHaveLength(1);
    expect(pit.bars[0]?.tsEvent).toBe(1_700_000_000_000);
    expect(pit.bars[0]?.close).toBe("50040");
    expect(pit.derivatives).toHaveLength(1);

    await foundation.close();
  });

  it("streams and persists real-time derivative updates via native @markPrice@1s WS", async () => {
    const dataDir = makeTempDataDir();
    let calls = 0;
    const feed = new CcxtBinanceUsdmFeed({
      fetchFn: async () => ({
        ok: true,
        status: 200,
        async json() {
          return [];
        },
        async arrayBuffer() {
          return new ArrayBuffer(0);
        },
      }),
      markPriceWsFactory: () => {
        const mock = createMockNativeSocket();
        setTimeout(() => {
          calls += 1;
          mock.emit("message", {
            data: JSON.stringify({
              e: "markPriceUpdate",
              E: 1_700_000_000_000,
              s: "BTCUSDT",
              p: "50055.25",
              r: "0.00015",
              T: 1_700_028_800_000,
            }),
          });
        }, 5);
        return mock.socket;
      },
      now: () => 1_700_000_002_000,
    });
    const foundation = new TalariaDataFoundation({ dataDir, feed });
    const ac = new AbortController();
    const collected = [];
    for await (const rec of foundation.subscribeDerivatives(
      "BTC-USDT-PERP",
      ["mark_price", "funding_rate"],
      ac.signal,
    )) {
      collected.push(rec);
      if (collected.length >= 2) {
        ac.abort();
      }
    }

    expect(calls).toBe(1);
    expect(collected.map((r) => [r.kind, r.value])).toEqual([
      ["mark_price", "50055.25"],
      ["funding_rate", "0.00015"],
    ]);
    const liveFunding = collected.find((r) => r.kind === "funding_rate")!;
    expect(liveFunding.granularity).toBe("predicted");
    expect(isFundingSettlementRecord(liveFunding)).toBe(false);
    expect(foundation.getHotStats().hotDerivativeCount).toBe(0);
    expect(foundation.getViewingCacheStats().derivativeCount).toBe(2);

    await foundation.close();
  });

  it("polls settled funding_rate after nextFundingTs rollover without dropping it in 1-minute throttle", async () => {
    const dataDir = makeTempDataDir();
    const t0 = 1_700_000_000_000;
    const nextFunding1 = t0 + 1_000;
    const nextFunding2 = nextFunding1 + 28_800_000;
    let fundingRateRestCalls = 0;

    const feed = new CcxtBinanceUsdmFeed({
      fundingSettlementDelayMs: 5,
      fetchFn: async (url) => {
        if (url.includes("/fapi/v1/premiumIndex")) {
          return {
            ok: true,
            status: 200,
            async json() {
              return { nextFundingTime: nextFunding2 };
            },
            async arrayBuffer() {
              return new ArrayBuffer(0);
            },
          };
        }
        if (url.includes("/fapi/v1/fundingRate")) {
          fundingRateRestCalls += 1;
          return {
            ok: true,
            status: 200,
            async json() {
              return [{ fundingTime: nextFunding1, fundingRate: "0.00025" }];
            },
            async arrayBuffer() {
              return new ArrayBuffer(0);
            },
          };
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return [];
          },
          async arrayBuffer() {
            return new ArrayBuffer(0);
          },
        };
      },
      markPriceWsFactory: () => {
        const mock = createMockNativeSocket();
        setTimeout(() => {
          mock.emit("message", {
            data: JSON.stringify({
              e: "markPriceUpdate",
              E: t0,
              s: "BTCUSDT",
              p: "50000",
              r: "0.00015",
              T: nextFunding1,
            }),
          });
          setTimeout(() => {
            mock.emit("message", {
              data: JSON.stringify({
                e: "markPriceUpdate",
                E: t0 + 2_000,
                s: "BTCUSDT",
                p: "50010",
                r: "0.00015",
                T: nextFunding2,
              }),
            });
          }, 10);
        }, 5);
        return mock.socket;
      },
      now: () => t0 + 5_000,
    });

    const foundation = new TalariaDataFoundation({ dataDir, feed });
    await foundation.ingestBar({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: t0,
      tsAvailable: t0 + 60_000,
      open: assertDecimalStr("50000"),
      high: assertDecimalStr("50050"),
      low: assertDecimalStr("49950"),
      close: assertDecimalStr("50010"),
      volume: assertDecimalStr("10"),
      isClosed: true,
    });
    const ac = new AbortController();
    const collected = [];
    for await (const rec of foundation.subscribeDerivatives(
      "BTC-USDT-PERP",
      ["funding_rate"],
      ac.signal,
    )) {
      collected.push(rec);
      if (rec.granularity === "settlement") {
        ac.abort();
      }
    }

    expect(fundingRateRestCalls).toBe(1);
    const settled = collected.find((r) => r.kind === "funding_rate" && r.granularity === "settlement");
    expect(settled).toBeDefined();
    expect(settled!.value).toBe("0.00025");
    expect(isFundingSettlementRecord(settled!)).toBe(true);
    // Both predicted and settlement records must be persisted (settlement bypasses 1m live throttle)
    const pit = await foundation.queryPit({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      cutoffTs: t0 + 60_000,
      limitBars: 10,
      includeDerivatives: true,
    });
    expect(
      pit.derivatives.some((d) => d.kind === "funding_rate" && d.granularity === "settlement" && d.value === "0.00025"),
    ).toBe(true);
    expect(
      pit.derivatives.some((d) => d.kind === "funding_rate" && d.granularity === "predicted" && d.value === "0.00015"),
    ).toBe(true);

    await foundation.close();
  });

  it("emits all intermediate closed bars when native kline WS delivers sequential updates", async () => {
    const dataDir = makeTempDataDir();
    const t0 = 1_700_000_000_000;
    const t1 = 1_700_000_900_000;
    const t2 = 1_700_001_800_000;

    const feed = new CcxtBinanceUsdmFeed({
      fetchFn: async () => ({
        ok: true,
        status: 200,
        async json() {
          return [];
        },
        async arrayBuffer() {
          return new ArrayBuffer(0);
        },
      }),
      klineWsFactory: () => {
        const mock = createMockNativeSocket();
        const emitBar = (t: number, o: string, h: string, l: string, c: string, v: string, x: boolean) => {
          mock.emit("message", {
            data: JSON.stringify({
              e: "kline",
              k: { t, T: t + 899_999, s: "BTCUSDT", i: "15m", o, h, l, c, v, x },
            }),
          });
        };
        setTimeout(() => {
          emitBar(t0, "50000", "50010", "49990", "50005", "1", false);
          emitBar(t0, "50000", "50020", "49990", "50015", "2", true);
          emitBar(t1, "50015", "50030", "50010", "50025", "3", true);
          emitBar(t2, "50025", "50040", "50020", "50035", "1", false);
        }, 5);
        return mock.socket;
      },
      now: () => 1_700_001_900_000,
    });
    const foundation = new TalariaDataFoundation({ dataDir, feed });
    const received: MarketTickEvent[] = [];

    for await (const evt of foundation.subscribeRealtime("BTC-USDT-PERP", "15m")) {
      received.push(evt);
      if (received.length >= 4) {
        break;
      }
    }

    expect(received.map((e) => [e.tsEvent, e.isBarClosed, e.bar.close])).toEqual([
      [t0, false, "50005"],
      [t0, true, "50015"],
      [t1, true, "50025"],
      [t2, false, "50035"],
    ]);
    expect(foundation.getHotStats().hotBarCount).toBe(0);
    expect(foundation.getViewingCacheStats().barCount).toBe(2);

    await foundation.close();
  });

  it("does not mark a 31-day January 1M candle as closed before February 1 UTC", async () => {
    const dataDir = makeTempDataDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const btc = catalog.get("BTC-USDT-PERP")!;
    const decOpen = Date.UTC(2023, 11, 1); // 2023-12-01
    const janOpen = Date.UTC(2024, 0, 1); // 2024-01-01 (31 days)
    const jan31Fetch = Date.UTC(2024, 0, 31, 12, 0, 0);

    const feed = new CcxtBinanceUsdmFeed({
      fetchFn: async () => ({
        ok: true,
        status: 200,
        async json() {
          return [
            [decOpen, "40000", "44000", "39000", "42000", "100", janOpen - 1],
            [janOpen, "42000", "45000", "41000", "43000", "50", Date.UTC(2024, 1, 1) - 1],
          ];
        },
        async arrayBuffer() {
          return new ArrayBuffer(0);
        },
      }),
      now: () => jan31Fetch,
    });

    const bars = await feed.fetchHistoricalBars(btc, "1M");
    expect(bars.map((b) => b.tsEvent)).toEqual([decOpen]);
  });

  it("returns the latest closed bars up to untilTs instead of oldest bars from startTime on Binance REST", async () => {
    const dataDir = makeTempDataDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const btc = catalog.get("BINANCE:BTC-USDT-PERP")!;

    const makeBinanceMockFetch = (tfMs: number, totalClosedBars: number, nowTs: number): {
      fetchFn: BinanceFetchLike;
      calls: URL[];
      closedOpenTimes: number[];
    } => {
      const latestClosedOpenTs = Math.floor((nowTs - tfMs) / tfMs) * tfMs;
      const firstOpenTs = latestClosedOpenTs - (totalClosedBars - 1) * tfMs;
      // Include 1 currently-forming unclosed bar after latestClosedOpenTs
      const allRows = Array.from({ length: totalClosedBars + 1 }, (_, i) => {
        const tsOpen = firstOpenTs + i * tfMs;
        const price = (90_000 + i).toFixed(1);
        return [
          tsOpen,
          price,
          (90_010 + i).toFixed(1),
          (89_990 + i).toFixed(1),
          price,
          "10.000",
          tsOpen + tfMs - 1,
          "900000.0",
          50,
          "5.000",
          "450000.0",
          "0",
        ];
      });
      const calls: URL[] = [];
      const fetchFn: BinanceFetchLike = async (url) => {
        const parsed = new URL(url);
        calls.push(parsed);
        const startParam = parsed.searchParams.get("startTime");
        const endParam = parsed.searchParams.get("endTime");
        const limitParam = parsed.searchParams.get("limit");
        const startTime = startParam !== null ? Number(startParam) : undefined;
        const endTime = endParam !== null ? Number(endParam) : undefined;
        const limit = limitParam !== null ? Number(limitParam) : 500;

        let filtered = allRows.filter((row) => {
          const ts = row[0] as number;
          if (startTime !== undefined && ts < startTime) return false;
          if (endTime !== undefined && ts > endTime) return false;
          return true;
        });
        // Real Binance klines behavior:
        // - With startTime: returns oldest `limit` bars ascending from startTime
        // - Without startTime (endTime only): returns latest `limit` bars ascending <= endTime
        filtered = startTime !== undefined ? filtered.slice(0, limit) : filtered.slice(-limit);

        return {
          ok: true,
          status: 200,
          async json() {
            return filtered;
          },
          async arrayBuffer() {
            return new ArrayBuffer(0);
          },
        };
      };
      return {
        fetchFn,
        calls,
        closedOpenTimes: allRows.slice(0, totalClosedBars).map((r) => r[0] as number),
      };
    };

    // Case 1: 2h timeframe, sinceTs = now - 204 * 2h, limit = 200 -> 1 HTTP call, latest 200 closed bars
    const h2Ms = timeframeToMs("2h");
    const now2h = Math.floor(1_796_496_180_000 / h2Ms) * h2Ms + 20 * 60_000;
    const mock2h = makeBinanceMockFetch(h2Ms, 260, now2h);
    const feed2h = new CcxtBinanceUsdmFeed({ fetchFn: mock2h.fetchFn, now: () => now2h });
    const bars2h = await feed2h.fetchHistoricalBars(btc, "2h", {
      sinceTs: now2h - 204 * h2Ms,
      untilTs: now2h,
      limit: 200,
    });
    expect(mock2h.calls).toHaveLength(1);
    expect(bars2h.map((b) => b.tsEvent)).toEqual(mock2h.closedOpenTimes.slice(-200));

    // Case 2: Large span (>900 bars) with limit = 200 -> backward endTime tail returns latest 200 closed bars
    const m1Ms = timeframeToMs("1m");
    const now1m = Math.floor(1_796_496_180_000 / m1Ms) * m1Ms + 20_000;
    const mock1mSmall = makeBinanceMockFetch(m1Ms, 2_500, now1m);
    const feed1mSmall = new CcxtBinanceUsdmFeed({ fetchFn: mock1mSmall.fetchFn, now: () => now1m });
    const bars1m200 = await feed1mSmall.fetchHistoricalBars(btc, "1m", {
      sinceTs: now1m - 2_500 * m1Ms,
      untilTs: now1m,
      limit: 200,
    });
    expect(mock1mSmall.calls).toHaveLength(1);
    expect(mock1mSmall.calls[0]!.searchParams.has("startTime")).toBe(false);
    expect(bars1m200.map((b) => b.tsEvent)).toEqual(mock1mSmall.closedOpenTimes.slice(-200));

    // Case 3: Multi-page backward tail (limit = 1200) -> returns latest 1200 closed bars
    const mock1mMulti = makeBinanceMockFetch(m1Ms, 2_500, now1m);
    const feed1mMulti = new CcxtBinanceUsdmFeed({ fetchFn: mock1mMulti.fetchFn, now: () => now1m });
    const bars1m1200 = await feed1mMulti.fetchHistoricalBars(btc, "1m", {
      sinceTs: now1m - 2_500 * m1Ms,
      untilTs: now1m,
      limit: 1_200,
    });
    expect(mock1mMulti.calls.length).toBeGreaterThanOrEqual(2);
    expect(bars1m1200.map((b) => b.tsEvent)).toEqual(mock1mMulti.closedOpenTimes.slice(-1_200));
  });

  // Scale: medium | Kind: regression | Provenance: P1-7-binance-stream-derivatives-error-and-listener-cleanup
  it("propagates Binance streamDerivatives WS errors immediately without polling hang and leaks zero abort listeners", async () => {
    const dataDir = makeTempDataDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const btc = catalog.get("BINANCE:BTC-USDT-PERP")!;
    const nowTs = 1_760_000_000_000;

    // Case A: WS error aborts internal controller immediately even when derivPollIntervalMs is 60s
    const errFeed = new CcxtBinanceUsdmFeed({
      markPriceWsFactory: () => {
        const mock = createMockNativeSocket();
        setTimeout(() => {
          mock.emit("error", { message: "binance ws disconnected" });
        }, 15);
        return mock.socket;
      },
      derivPollIntervalMs: 60_000,
      now: () => nowTs,
      fetchFn: async (url) => ({
        ok: true,
        status: 200,
        async json() {
          if (url.includes("/fapi/v1/openInterest")) {
            return { openInterest: "50000", time: nowTs - 1_000 };
          }
          return [];
        },
        async arrayBuffer() {
          return new ArrayBuffer(0);
        },
      }),
    });

    const startedAt = Date.now();
    await expect(async () => {
      for await (const _rec of errFeed.streamDerivatives(btc, ["mark_price", "open_interest"])) {
        // consume
      }
    }).rejects.toThrow("binance ws disconnected");
    expect(Date.now() - startedAt).toBeLessThan(1_000);

    // Case B: Multiple normal poll cycles do not leak abort listeners on outer signal
    let oiPolls = 0;
    const pollFeed = new CcxtBinanceUsdmFeed({
      derivPollIntervalMs: 5,
      now: () => nowTs,
      fetchFn: async (url) => ({
        ok: true,
        status: 200,
        async json() {
          if (url.includes("/fapi/v1/openInterest")) {
            oiPolls += 1;
            return { openInterest: String(50000 + oiPolls), time: nowTs - 1_000 };
          }
          return [];
        },
        async arrayBuffer() {
          return new ArrayBuffer(0);
        },
      }),
    });

    const ac = new AbortController();
    const trackedListeners = new Set<unknown>();
    const origAdd = ac.signal.addEventListener.bind(ac.signal);
    const origRemove = ac.signal.removeEventListener.bind(ac.signal);
    ac.signal.addEventListener = ((
      type: string,
      listener: Parameters<AbortSignal["addEventListener"]>[1],
      opts?: Parameters<AbortSignal["addEventListener"]>[2],
    ) => {
      if (type === "abort") trackedListeners.add(listener);
      return origAdd(type, listener, opts);
    }) as typeof ac.signal.addEventListener;
    ac.signal.removeEventListener = ((
      type: string,
      listener: Parameters<AbortSignal["removeEventListener"]>[1],
      opts?: Parameters<AbortSignal["removeEventListener"]>[2],
    ) => {
      if (type === "abort") trackedListeners.delete(listener);
      return origRemove(type, listener, opts);
    }) as typeof ac.signal.removeEventListener;

    const received: DerivativeRecord[] = [];
    for await (const rec of pollFeed.streamDerivatives(btc, ["open_interest"], ac.signal)) {
      received.push(rec);
      if (oiPolls >= 5) {
        expect(trackedListeners.size).toBe(1);
        ac.abort();
        break;
      }
    }
    expect(received.length).toBeGreaterThanOrEqual(5);
    expect(trackedListeners.size).toBe(0);
  });

  // Scale: small | Kind: regression | Provenance: P0-1-binance-fetchTs-after-await
  it("records tsAvailable from this.now() after awaiting HTTP responses on Binance historical fetches", async () => {
    const dataDir = makeTempDataDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const btc = catalog.get("BINANCE:BTC-USDT-PERP")!;
    const barOpen = 1_700_000_000_000;

    // Raw HTTP fetchFn path
    let httpClock = 1_700_003_000_000;
    const httpFeed = new CcxtBinanceUsdmFeed({
      now: () => httpClock,
      fetchFn: async (url) => {
        httpClock += 300;
        if (url.includes("/fapi/v1/klines")) {
          return {
            ok: true,
            status: 200,
            async json() {
              return [[barOpen, "50000", "50100", "49900", "50050", "2", barOpen + 899_999, "100100", 10, "1", "50050", "0"]];
            },
            async arrayBuffer() {
              return new ArrayBuffer(0);
            },
          };
        }
        if (url.includes("/fapi/v1/fundingRate")) {
          return {
            ok: true,
            status: 200,
            async json() {
              return [{ fundingTime: barOpen, fundingRate: "0.0001" }];
            },
            async arrayBuffer() {
              return new ArrayBuffer(0);
            },
          };
        }
        if (url.includes("/futures/data/openInterestHist")) {
          return {
            ok: true,
            status: 200,
            async json() {
              return [{ timestamp: barOpen, sumOpenInterest: "1000" }];
            },
            async arrayBuffer() {
              return new ArrayBuffer(0);
            },
          };
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return {};
          },
          async arrayBuffer() {
            return new ArrayBuffer(0);
          },
        };
      },
    });

    const httpBars = await httpFeed.fetchHistoricalBars(btc, "15m", { limit: 1 });
    expect(httpBars).toHaveLength(1);
    expect(httpBars[0]?.tsAvailable).toBe(1_700_003_000_300);

    const httpDerivs = await httpFeed.fetchHistoricalDerivatives(btc, [
      "funding_rate",
      "open_interest",
    ]);
    expect(httpDerivs.find((d) => d.kind === "funding_rate")?.tsAvailable).toBeGreaterThanOrEqual(
      1_700_003_000_900,
    );
    expect(httpDerivs.find((d) => d.kind === "open_interest")?.tsAvailable).toBeGreaterThanOrEqual(
      1_700_003_001_200,
    );
  });

  it("enforces explicit restTimeoutMs on Binance JSON and Vision archive requests", async () => {
    const dataDir = makeTempDataDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const btc = catalog.get("BTC-USDT-PERP")!;
    const nowTs = Date.UTC(2025, 4, 15, 12, 0, 0);

    let capturedSignal: AbortSignal | undefined;
    const hangingFeed = new CcxtBinanceUsdmFeed({
      restTimeoutMs: 40,
      now: () => nowTs,
      fetchFn: (_url, init) => {
        capturedSignal = init?.signal;
        return new Promise(() => {});
      },
    });

    const start = Date.now();
    await expect(
      hangingFeed.fetchHistoricalBars(btc, "1h", {
        sinceTs: nowTs - 2 * 3_600_000,
        untilTs: nowTs,
      }),
    ).rejects.toThrow(/timed out/i);
    expect(Date.now() - start).toBeLessThan(1_500);
    expect(capturedSignal?.aborted).toBe(true);

    // Vision ZIP path (older completed month) degrades gracefully on visionTimeoutMs without hanging
    const zipTimeoutFeed = new CcxtBinanceUsdmFeed({
      restTimeoutMs: 40,
      visionTimeoutMs: 40,
      now: () => nowTs,
      fetchFn: (url) => {
        if (url.includes("data.binance.vision")) {
          return new Promise(() => {});
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          async json() {
            return [];
          },
          async arrayBuffer() {
            return new ArrayBuffer(0);
          },
        });
      },
    });
    const zipStart = Date.now();
    const res = await zipTimeoutFeed.fetchHistoricalBarsWithMeta(btc, "1m", {
      sinceTs: Date.UTC(2025, 3, 1, 0, 0, 0),
      untilTs: Date.UTC(2025, 3, 1, 1, 0, 0),
    });
    expect(Date.now() - zipStart).toBeLessThan(1_500);
    expect(res.degraded).toBe(true);
    expect(res.bars).toEqual([]);

    // Vision ZIP timeout is decoupled from short JSON restTimeoutMs
    const slowVisionFeed = new CcxtBinanceUsdmFeed({
      restTimeoutMs: 25,
      visionTimeoutMs: 250,
      now: () => nowTs,
      fetchFn: async (url, init) => {
        if (url.includes("data.binance.vision")) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, 60);
            init?.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                reject(init.signal?.reason ?? new Error("aborted"));
              },
              { once: true },
            );
          });
          return {
            ok: false,
            status: 404,
            async json() {
              return {};
            },
            async arrayBuffer() {
              return new ArrayBuffer(0);
            },
          };
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return [];
          },
          async arrayBuffer() {
            return new ArrayBuffer(0);
          },
        };
      },
    });
    const slowZipRes = await slowVisionFeed.fetchHistoricalBarsWithMeta(btc, "1m", {
      sinceTs: Date.UTC(2025, 3, 1, 0, 0, 0),
      untilTs: Date.UTC(2025, 3, 1, 1, 0, 0),
    });
    expect(slowZipRes.degraded).toBe(false);
    expect(slowZipRes.bars).toEqual([]);
  });

  it("keeps historical REST off the WebSocket proxy", async () => {
    const btc = new FileInstrumentCatalog(makeTempDataDir()).get("BTC-USDT-PERP")!;
    const targets: string[][] = [[], []];
    const servers = targets.map((seen) => {
      const server = http.createServer();
      server.on("connect", (req, socket) => {
        seen.push(req.url ?? "");
        socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      });
      return server;
    });
    await Promise.all(servers.map((server) =>
      new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)),
    ));
    const [proxyUrl, wsProxyUrl] = servers.map(
      (server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    );
    const feed = new CcxtBinanceUsdmFeed({
      proxyUrl, wsProxyUrl, useCombinedStreams: false, restTimeoutMs: 500,
    });
    try {
      await expect(feed.fetchHistoricalBars(btc, "1h", { limit: 1 })).rejects.toThrow();
      await expect(feed.streamBars(btc, "1m")[Symbol.asyncIterator]().next()).rejects.toThrow();
      expect(targets.map((seen) => [...new Set(seen)])).toEqual([
        ["fapi.binance.com:443", "data.binance.vision:443"],
        ["fstream.binance.com:443"],
      ]);
    } finally {
      await feed.close();
      for (const server of servers) server.close();
    }
  });

  it("routes default Binance REST fetch and native WebSocket through configured proxyUrl", async () => {
    const dataDir = makeTempDataDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const btc = catalog.get("BTC-USDT-PERP")!;
    const connectTargets: string[] = [];

    const proxyServer = http.createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    let onFstreamConnect: (() => void) | null = null;
    proxyServer.on("connect", (req, socket) => {
      const target = req.url ?? "";
      connectTargets.push(target);
      if (target === "fstream.binance.com:443" && onFstreamConnect) {
        const notify = onFstreamConnect;
        onFstreamConnect = null;
        notify();
      }
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", () => resolve()));

    try {
      const port = (proxyServer.address() as AddressInfo).port;
      const proxyUrl = `http://127.0.0.1:${port}`;
      const feed = new CcxtBinanceUsdmFeed({
        proxyUrl,
        restTimeoutMs: 1_500,
      });

      await expect(feed.fetchHistoricalBars(btc, "1h", { limit: 1 })).rejects.toThrow();
      expect(connectTargets).toContain("fapi.binance.com:443");

      // Default combined mux routes through proxyUrl and keeps reconnecting on opaque undici 1006 close
      const muxConnectP = new Promise<void>((resolve) => {
        onFstreamConnect = resolve;
      });
      const muxAc = new AbortController();
      const muxIter = feed.streamBars(btc, "1m", muxAc.signal)[Symbol.asyncIterator]();
      const muxNextP = muxIter.next();
      await muxConnectP;
      muxAc.abort();
      await muxNextP;
      await feed.close();
      expect(connectTargets).toContain("fstream.binance.com:443");

      // Native WS fails immediately when proxy rejects CONNECT
      connectTargets.length = 0;
      const nativeFeed = new CcxtBinanceUsdmFeed({
        proxyUrl,
        restTimeoutMs: 1_500,
        useCombinedStreams: false,
      });
      const iter = nativeFeed.streamBars(btc, "1m")[Symbol.asyncIterator]();
      await expect(iter.next()).rejects.toThrow();
      await nativeFeed.close();
      expect(connectTargets).toContain("fstream.binance.com:443");
    } finally {
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    }
  });

  it("aligns Binance 5m periodic derivative polling to bucket close and deduplicates already-emitted buckets", async () => {
    const dataDir = makeTempDataDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const btc = catalog.get("BINANCE:BTC-USDT-PERP")!;

    const bucketMs = 80;
    const settleDelayMs = 10;
    const baseBucket = 1_760_000_000_000; // divisible by 80
    let clock = baseBucket + 25;
    let ratioPolls = 0;

    const feed = new CcxtBinanceUsdmFeed({
      derivPollIntervalMs: 5,
      periodicDerivBucketMs: bucketMs,
      periodicDerivSettleDelayMs: settleDelayMs,
      now: () => clock,
      fetchFn: async (url) => ({
        ok: true,
        status: 200,
        async json() {
          if (url.includes("/futures/data/topLongShortPositionRatio")) {
            ratioPolls += 1;
            const rows = [
              { symbol: "BTCUSDT", longShortRatio: "1.20", longAccount: "0.55", shortAccount: "0.45", timestamp: baseBucket },
            ];
            if (clock >= baseBucket + bucketMs + settleDelayMs) {
              rows.push({
                symbol: "BTCUSDT",
                longShortRatio: "1.30",
                longAccount: "0.57",
                shortAccount: "0.43",
                timestamp: baseBucket + bucketMs,
              });
            }
            return rows;
          }
          if (url.includes("/futures/data/openInterestHist")) {
            const rows = [
              { symbol: "BTCUSDT", sumOpenInterest: "50000", sumOpenInterestValue: "4500000000", timestamp: baseBucket },
            ];
            if (clock >= baseBucket + bucketMs + settleDelayMs) {
              rows.push({
                symbol: "BTCUSDT",
                sumOpenInterest: "51000",
                sumOpenInterestValue: "4600000000",
                timestamp: baseBucket + bucketMs,
              });
            }
            return rows;
          }
          return [];
        },
        async arrayBuffer() {
          return new ArrayBuffer(0);
        },
      }),
    });

    const ac = new AbortController();
    const received: DerivativeRecord[] = [];
    const iterPromise = (async () => {
      for await (const rec of feed.streamDerivatives(
        btc,
        ["open_interest_value", "top_long_short_position_ratio"],
        ac.signal,
      )) {
        received.push(rec);
        if (received.length >= 4) {
          ac.abort();
          break;
        }
      }
    })();

    // Wait 30ms before the next bucket boundary: periodic poller runs once on start and does NOT re-poll every 5ms
    await new Promise((r) => setTimeout(r, 30));
    expect(ratioPolls).toBe(1);
    expect(received.map((r) => `${r.kind}:${r.tsEvent}`)).toEqual([
      `open_interest_value:${baseBucket}`,
      `top_long_short_position_ratio:${baseBucket}`,
    ]);

    // Advance clock to next bucket settle window and wait for aligned poll
    clock = baseBucket + bucketMs + settleDelayMs + 5;
    await iterPromise;

    expect(ratioPolls).toBe(2);
    expect(received.map((r) => `${r.kind}:${r.tsEvent}`)).toEqual([
      `open_interest_value:${baseBucket}`,
      `top_long_short_position_ratio:${baseBucket}`,
      `open_interest_value:${baseBucket + bucketMs}`,
      `top_long_short_position_ratio:${baseBucket + bucketMs}`,
    ]);
  });

  it("distinguishes predicted vs settlement funding_rate records via isFundingSettlementRecord", async () => {
    // 1) Direct predicate coverage including Binance historical settlement with nextFundingTs > tsEvent
    expect(
      isFundingSettlementRecord({
        kind: "mark_price",
        granularity: "settlement",
        tsEvent: 1_700_000_000_000,
        nextFundingTs: undefined,
      }),
    ).toBe(false);
    expect(
      isFundingSettlementRecord({
        kind: "funding_rate",
        granularity: "predicted",
        tsEvent: 1_700_000_000_000,
        nextFundingTs: 1_700_000_000_000,
      }),
    ).toBe(false);
    expect(
      isFundingSettlementRecord({
        kind: "funding_rate",
        granularity: "live",
        tsEvent: 1_700_000_000_000,
        nextFundingTs: undefined,
      }),
    ).toBe(false);
    expect(
      isFundingSettlementRecord({
        kind: "funding_rate",
        granularity: "settlement",
        tsEvent: 1_700_000_000_000,
        nextFundingTs: 1_700_028_800_000,
      }),
    ).toBe(true);
    expect(
      isFundingSettlementRecord({
        kind: "funding_rate",
        granularity: "8h",
        tsEvent: 1_700_000_000_000,
        nextFundingTs: 1_700_028_800_000,
      }),
    ).toBe(false);
    expect(
      isFundingSettlementRecord({
        kind: "funding_rate",
        granularity: "8h",
        tsEvent: 1_700_000_000_000,
        nextFundingTs: undefined,
      }),
    ).toBe(true);
    expect(
      isFundingSettlementRecord({
        kind: "funding_rate",
        granularity: undefined,
        tsEvent: 1_700_000_000_000,
        nextFundingTs: 1_700_000_000_000,
      }),
    ).toBe(true);

    // 2) Historical Binance /fapi/v1/fundingRate attaches latestNextFundingTs > tsEvent but granularity = "settlement"
    const dataDir = makeTempDataDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const btc = catalog.get("BINANCE:BTC-USDT-PERP")!;
    const settledTs = 1_700_000_000_000;
    const latestNextTs = 1_700_057_600_000;

    const httpFeed = new CcxtBinanceUsdmFeed({
      now: () => 1_700_028_900_000,
      fetchFn: async (url) => ({
        ok: true,
        status: 200,
        async json() {
          if (url.includes("/fapi/v1/premiumIndex")) {
            return { nextFundingTime: latestNextTs };
          }
          if (url.includes("/fapi/v1/fundingRate")) {
            return [{ fundingTime: settledTs, fundingRate: "0.00025" }];
          }
          return [];
        },
        async arrayBuffer() {
          return new ArrayBuffer(0);
        },
      }),
    });

    const histDerivs = await httpFeed.fetchHistoricalDerivatives(btc, ["funding_rate"], {
      sinceTs: settledTs - 1_000,
      untilTs: settledTs + 1_000,
    });
    expect(histDerivs).toHaveLength(1);
    expect(histDerivs[0]?.granularity).toBe("settlement");
    expect(histDerivs[0]?.nextFundingTs).toBe(latestNextTs);
    expect(isFundingSettlementRecord(histDerivs[0]!)).toBe(true);
    await httpFeed.close();
  });

  it("uses adaptive Binance kline limits, retries one transient batch timeout, never retries 418/429, and runs funding_rate concurrently", async () => {
    const dataDir = makeTempDataDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const btc = catalog.get("BINANCE:BTC-USDT-PERP")!;
    const m5Ms = timeframeToMs("5m");
    const t0 = Date.UTC(2026, 11, 18, 0, 0, 0);
    const nowTs = t0 + 600 * m5Ms;

    // 1) Adaptive limit: <=99 -> 99, <=499 -> 499, >499 -> 1000
    const seenLimits: string[] = [];
    const limitFeed = new CcxtBinanceUsdmFeed({
      now: () => nowTs,
      fetchFn: async (url) => {
        const u = new URL(url);
        seenLimits.push(u.searchParams.get("limit") ?? "");
        return {
          ok: true,
          status: 200,
          async json() {
            return [];
          },
          async arrayBuffer() {
            return new ArrayBuffer(0);
          },
        };
      },
    });
    await limitFeed.fetchHistoricalBars(btc, "5m", { sinceTs: t0, untilTs: t0 + 50 * m5Ms });
    await limitFeed.fetchHistoricalBars(btc, "5m", { sinceTs: t0, untilTs: t0 + 250 * m5Ms });
    await limitFeed.fetchHistoricalBars(btc, "5m", { sinceTs: t0, untilTs: t0 + 550 * m5Ms });
    expect(seenLimits).toEqual(["99", "499", "1000"]);
    await limitFeed.close();

    // 2) Single transient timeout retry on batch REST succeeds without failing
    let timeoutAttempts = 0;
    const retryFeed = new CcxtBinanceUsdmFeed({
      now: () => nowTs,
      batchRestTimeoutMs: 1_500,
      sleepFn: async () => {},
      fetchFn: async () => {
        timeoutAttempts += 1;
        if (timeoutAttempts === 1) {
          throw new DOMException("Upstream request timed out after 1500ms", "TimeoutError");
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return [[t0, "90000", "90100", "89900", "90050", "10", t0 + m5Ms - 1, "900000", 10, "5", "450000", "0"]];
          },
          async arrayBuffer() {
            return new ArrayBuffer(0);
          },
        };
      },
    });
    const retried = await retryFeed.fetchHistoricalBars(btc, "5m", {
      sinceTs: t0,
      untilTs: t0 + 10 * m5Ms,
    });
    expect(timeoutAttempts).toBe(2);
    expect(retried).toHaveLength(1);
    await retryFeed.close();

    // 3) Never retries HTTP 418 or HTTP 429 on FAPI
    let rateLimitCalls = 0;
    const noRetryFeed = new CcxtBinanceUsdmFeed({
      now: () => nowTs,
      batchRestTimeoutMs: 1_500,
      sleepFn: async () => {},
      fetchFn: async (url) => {
        if (url.startsWith("https://fapi.binance.com")) {
          rateLimitCalls += 1;
        }
        return {
          ok: false,
          status: 429,
          headers: { get: () => "60" },
          async json() {
            return { msg: "Too many requests" };
          },
          async text() {
            return "Too many requests";
          },
          async arrayBuffer() {
            return new ArrayBuffer(0);
          },
        };
      },
    });
    await expect(
      noRetryFeed.fetchHistoricalBars(btc, "5m", { sinceTs: t0, untilTs: t0 + 10 * m5Ms }),
    ).rejects.toThrow(/429/);
    expect(rateLimitCalls).toBe(1);
    await noRetryFeed.close();

    // 4) funding_rate runs concurrently with mark_price and still attaches nextFundingTs
    let inFlight = 0;
    let maxInFlight = 0;
    const concFeed = new CcxtBinanceUsdmFeed({
      now: () => nowTs,
      fetchFn: async (url) => {
        inFlight += 1;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
        const payload = url.includes("/fapi/v1/premiumIndex")
          ? { nextFundingTime: t0 + 28_800_000 }
          : url.includes("/fapi/v1/fundingRate")
            ? [{ fundingTime: t0, fundingRate: "0.0001" }]
            : url.includes("/fapi/v1/markPriceKlines")
              ? [[t0, "90000", "90100", "89900", "90050"]]
              : [];
        return {
          ok: true,
          status: 200,
          async json() {
            return payload;
          },
          async arrayBuffer() {
            return new ArrayBuffer(0);
          },
        };
      },
    });
    const derivs = await concFeed.fetchHistoricalDerivatives(btc, ["funding_rate", "mark_price"], {
      sinceTs: t0,
      untilTs: t0 + m5Ms,
      granularity: "5m",
    });
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    expect(derivs.find((d) => d.kind === "funding_rate")?.nextFundingTs).toBe(t0 + 28_800_000);
    await concFeed.close();
  });
});
