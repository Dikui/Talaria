/**
 * Spec tests for CcxtBinanceUsdmFeed, FixtureMarketFeed, and in-memory vs hot-store separation.
 * Provenance: Ticket 02, GLOSSARY.md, docs/architecture.md §4.1, ADR-0003.
 * Scale: medium | Kind: spec
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertDecimalStr, type MarketTickEvent } from "@talaria/types";
import {
  CcxtBinanceUsdmFeed,
  FileInstrumentCatalog,
  FixtureMarketFeed,
  TalariaDataFoundation,
  type CcxtRestLike,
  type CcxtWsLike,
} from "../src/index.js";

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
  it("normalizes ccxt historical OHLCV and derivative payloads to DecimalStr without network access", async () => {
    const dataDir = makeTempDataDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const btc = catalog.get("BTC-USDT-PERP")!;
    const fixedNow = 1_700_002_000_000;

    const mockRest: CcxtRestLike = {
      async fetchOHLCV() {
        return [
          [1_700_000_000_000, 50000.14, 50100.16, 49950.04, 50050.09, 1e-3],
          // Unclosed bar whose close time (1_700_002_700_000) is after fixedNow
          [1_700_001_800_000, 50050.1, 50080.2, 50020.0, 50060.0, 2.5],
        ];
      },
      async fetchFundingRateHistory() {
        return [
          {
            symbol: "BTC/USDT:USDT",
            fundingRate: 1e-4,
            timestamp: 1_700_000_000_000,
          },
        ];
      },
      async fetchFundingRate() {
        return {
          symbol: "BTC/USDT:USDT",
          markPrice: 50051.25,
          indexPrice: 50050.75,
          fundingRate: 0.000125,
          nextFundingTimestamp: 1_700_028_800_000,
          timestamp: 1_700_001_000_000,
        };
      },
      async fetchOpenInterest() {
        return {
          symbol: "BTC/USDT:USDT",
          openInterestAmount: 84210.1259,
          timestamp: 1_700_001_000_000,
        };
      },
    };

    const feed = new CcxtBinanceUsdmFeed({
      restClient: mockRest,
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
      ["index_price", "50050.75"],
      ["mark_price", "50051.25"],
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
    let watchStep = 0;
    const mockWs: CcxtWsLike = {
      async watchOHLCV() {
        watchStep += 1;
        if (watchStep === 1) {
          return [[1_700_000_000_000, 50000.0, 50020.0, 49990.0, 50010.0, 1.5]];
        }
        if (watchStep === 2) {
          // New bar timestamp arrived -> previous bar 1_700_000_000_000 closed
          return [
            [1_700_000_000_000, 50000.0, 50050.0, 49980.0, 50040.0, 4.2],
            [1_700_000_900_000, 50040.0, 50045.0, 50030.0, 50042.0, 0.4],
          ];
        }
        return [];
      },
    };
    const mockRest: CcxtRestLike = {
      async fetchOHLCV() {
        return [];
      },
      async fetchFundingRateHistory() {
        return [];
      },
      async fetchFundingRate() {
        return {
          symbol: "BTC/USDT:USDT",
          markPrice: 50041.5,
          fundingRate: 0.0001,
          timestamp: 1_700_000_900_000,
        };
      },
      async fetchOpenInterest() {
        return {
          symbol: "BTC/USDT:USDT",
          openInterestAmount: 1000.5,
          timestamp: 1_700_000_900_000,
        };
      },
    };

    let tickClock = 1_700_000_100_000;
    const feed = new CcxtBinanceUsdmFeed({
      restClient: mockRest,
      wsClient: mockWs,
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

  it("streams and persists real-time derivative updates via ccxt watchMarkPrice", async () => {
    const dataDir = makeTempDataDir();
    let calls = 0;
    const mockWs: CcxtWsLike = {
      async watchOHLCV() {
        return [];
      },
      async watchMarkPrice() {
        calls += 1;
        return {
          symbol: "BTC/USDT:USDT",
          markPrice: 50055.25,
          fundingRate: 0.00015,
          timestamp: 1_700_000_000_000,
          nextFundingTimestamp: 1_700_028_800_000,
        };
      },
    };
    const feed = new CcxtBinanceUsdmFeed({
      wsClient: mockWs,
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
    expect(foundation.getHotStats().hotDerivativeCount).toBe(0);
    expect(foundation.getViewingCacheStats().derivativeCount).toBe(2);

    await foundation.close();
  });

  it("emits all intermediate closed bars when watchOHLCV returns a multi-bar batch", async () => {
    const dataDir = makeTempDataDir();
    const t0 = 1_700_000_000_000;
    const t1 = 1_700_000_900_000;
    const t2 = 1_700_001_800_000;
    let step = 0;

    const mockWs: CcxtWsLike = {
      async watchOHLCV() {
        step += 1;
        if (step === 1) {
          return [[t0, 50000, 50010, 49990, 50005, 1]];
        }
        if (step === 2) {
          return [
            [t0, 50000, 50020, 49990, 50015, 2],
            [t1, 50015, 50030, 50010, 50025, 3],
            [t2, 50025, 50040, 50020, 50035, 1],
          ];
        }
        return [];
      },
    };

    const feed = new CcxtBinanceUsdmFeed({
      wsClient: mockWs,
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

    const mockRest: CcxtRestLike = {
      async fetchOHLCV() {
        return [
          [decOpen, 40000, 44000, 39000, 42000, 100],
          [janOpen, 42000, 45000, 41000, 43000, 50],
        ];
      },
    };

    const feed = new CcxtBinanceUsdmFeed({
      restClient: mockRest,
      now: () => jan31Fetch,
    });

    const bars = await feed.fetchHistoricalBars(btc, "1M");
    expect(bars.map((b) => b.tsEvent)).toEqual([decOpen]);
  });
});
