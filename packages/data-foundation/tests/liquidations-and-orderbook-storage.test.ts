/**
 * Spec tests for Liquidation & OrderBookSummary bitemporal hot/cold storage,
 * DuckDB PIT queries, streaming throttle, coverage notice, and EvidenceSnapshot round-trip.
 * Provenance: liquidations-and-orderbook-summary Ticket 01, ADR-0003.
 * Scale: medium | Kind: spec
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type Instrument,
  type LiquidationRecord,
  type OrderBookSummaryRecord,
} from "@talaria/types";
import { SnapshotStore, TalariaDataFoundation } from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDataDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-df-micro-"));
  tempDirs.push(dir);
  return dir;
}

const OKX_BTC_PERP: Instrument = {
  instrumentId: "OKX:BTC-USDT-PERP",
  venue: "okx",
  symbol: "BTC/USDT:USDT",
  baseAsset: "BTC",
  quoteAsset: "USDT",
  contractType: "perpetual",
  priceTick: assertDecimalStr("0.1"),
  qtyStep: assertDecimalStr("0.01"),
  priceScale: 1,
  qtyScale: 2,
  contractSize: assertDecimalStr("0.01"),
  active: true,
};

const BINANCE_BTC_PERP: Instrument = {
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
};

function makeBar(
  instrumentId: string,
  tsEvent: number,
  tsAvailable: number,
  close = "50000.5",
): BarRecord {
  return {
    instrumentId,
    timeframe: "15m",
    tsEvent,
    tsAvailable,
    open: assertDecimalStr("50000"),
    high: assertDecimalStr("50100"),
    low: assertDecimalStr("49900"),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("100"),
    isClosed: true,
  };
}

function makeLiq(
  overrides: Omit<Partial<LiquidationRecord>, "price" | "qty" | "notional"> & {
    tsEvent: number;
    tsAvailable: number;
    price?: string;
    qty?: string;
    notional?: string;
  },
): LiquidationRecord {
  return {
    instrumentId: OKX_BTC_PERP.instrumentId,
    side: "long",
    source: "ws",
    ...overrides,
    price: assertDecimalStr(overrides.price ?? "50000.1"),
    qty: assertDecimalStr(overrides.qty ?? "1.50"),
    notional: assertDecimalStr(overrides.notional ?? "75000.15"),
  };
}

function makeOb(
  overrides: Partial<OrderBookSummaryRecord> & {
    tsEvent: number;
    tsAvailable: number;
  },
): OrderBookSummaryRecord {
  return {
    instrumentId: OKX_BTC_PERP.instrumentId,
    bestBid: assertDecimalStr("50000.0"),
    bestAsk: assertDecimalStr("50000.5"),
    spreadBps: assertDecimalStr("0.1"),
    bidDepth05Pct: assertDecimalStr("1500000.25"),
    askDepth05Pct: assertDecimalStr("1400000.50"),
    obi05Pct: assertDecimalStr("0.03448276"),
    bidDepth20Pct: assertDecimalStr("8500000.75"),
    askDepth20Pct: assertDecimalStr("7900000.10"),
    obi20Pct: assertDecimalStr("0.03658537"),
    wallBandPct: assertDecimalStr("0.05"),
    bidWallPrice: assertDecimalStr("49800.0"),
    bidWallNotional: assertDecimalStr("3200000.00"),
    askWallPrice: assertDecimalStr("50250.0"),
    askWallNotional: assertDecimalStr("2900000.00"),
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Liquidations & OrderBookSummary bitemporal storage (Ticket 01)", () => {
  it("persists large-notional liquidations and orderbook summaries into venue-isolated monthly DECIMAL(28/38, s) Parquet partitions", async () => {
    const dataDir = makeTempDataDir();
    // 2023-11-14T22:13:20Z -> 2023-11
    const t0 = 1_700_000_000_000;
    const foundation = new TalariaDataFoundation({
      dataDir,
      flushThreshold: 100,
      now: () => t0 + 10_000,
      initialInstruments: [OKX_BTC_PERP, BINANCE_BTC_PERP],
    });

    // Large $250M+ liquidation that would overflow DECIMAL(18, 8) if notional wasn't DECIMAL(38, 8)
    await foundation.ingestLiquidation(
      makeLiq({
        tsEvent: t0,
        tsAvailable: t0 + 100,
        price: "50000.5",
        qty: "5000.00",
        notional: "250002500.12345678",
        eventId: "whale-liq-1",
      }),
    );
    await foundation.ingestLiquidation(
      makeLiq({
        instrumentId: BINANCE_BTC_PERP.instrumentId,
        tsEvent: t0 + 5_000,
        tsAvailable: t0 + 5_100,
        side: "short",
        price: "50100.0",
        qty: "10.000",
        notional: "501000.00",
      }),
    );
    await foundation.ingestOrderBookSummary(
      makeOb({
        tsEvent: t0,
        tsAvailable: t0 + 50,
        bidDepth20Pct: assertDecimalStr("250000000.5"),
      }),
    );

    const flush = await foundation.flushColdStore();
    expect(flush.flushedLiquidations).toBe(2);
    expect(flush.flushedOrderBookSummaries).toBe(1);
    expect(flush.partitions).toHaveLength(3);
    expect(foundation.getHotStats().totalHotCount).toBe(0);

    const okxLiqPart = flush.partitions.find(
      (p) => p.dataKind === "liquidations" && p.instrumentId === OKX_BTC_PERP.instrumentId,
    )!;
    const binanceLiqPart = flush.partitions.find(
      (p) => p.dataKind === "liquidations" && p.instrumentId === BINANCE_BTC_PERP.instrumentId,
    )!;
    const obPart = flush.partitions.find((p) => p.dataKind === "orderbook_summary")!;

    expect(okxLiqPart.subKey).toBe("raw");
    expect(okxLiqPart.filePath).toMatch(
      /^cold\/okx\/BTC-USDT-PERP\/liquidations\/2023-11\/part-.*\.parquet$/,
    );
    expect(binanceLiqPart.filePath).toMatch(
      /^cold\/binance\/BTC-USDT-PERP\/liquidations\/2023-11\/part-.*\.parquet$/,
    );
    expect(obPart.subKey).toBe("1m");
    expect(obPart.filePath).toMatch(
      /^cold\/okx\/BTC-USDT-PERP\/orderbook_summary\/2023-11\/part-.*\.parquet$/,
    );

    expect(existsSync(path.join(dataDir, okxLiqPart.filePath))).toBe(true);
    expect(existsSync(path.join(dataDir, obPart.filePath))).toBe(true);

    const ddb = await DuckDBInstance.create(":memory:");
    const conn = await ddb.connect();
    const liqCols = await (
      await conn.run(`DESCRIBE SELECT * FROM read_parquet('${path.join(dataDir, okxLiqPart.filePath)}')`)
    ).getRowObjectsJS();
    const obCols = await (
      await conn.run(`DESCRIBE SELECT * FROM read_parquet('${path.join(dataDir, obPart.filePath)}')`)
    ).getRowObjectsJS();
    conn.closeSync();
    ddb.closeSync();

    const liqTypes = Object.fromEntries(liqCols.map((c) => [c.column_name, c.column_type]));
    expect(liqTypes.price).toBe("DECIMAL(28,1)");
    expect(liqTypes.qty).toBe("DECIMAL(28,2)");
    expect(liqTypes.notional).toBe("DECIMAL(38,8)");

    const obTypes = Object.fromEntries(obCols.map((c) => [c.column_name, c.column_type]));
    expect(obTypes.best_bid).toBe("DECIMAL(28,1)");
    expect(obTypes.spread_bps).toBe("DECIMAL(38,8)");
    expect(obTypes.bid_depth_20_pct).toBe("DECIMAL(38,8)");

    await foundation.close();
  });

  it("throttles streaming orderbook summaries to 1 per UTC minute while broadcasting every tick and caching latest", async () => {
    const dataDir = makeTempDataDir();
    // Minute bucket aligned: 1_700_000_040_000 = 2023-11-14T22:14:00Z
    const min0 = 1_700_000_040_000;
    const min1 = min0 + 60_000;

    const foundation = new TalariaDataFoundation({
      dataDir,
      flushThreshold: 100,
      now: () => min1 + 5_000,
      initialInstruments: [OKX_BTC_PERP],
    });

    const receivedOb: OrderBookSummaryRecord[] = [];
    const receivedLiq: LiquidationRecord[] = [];
    const unsubOb = foundation.onOrderBookSummaryTick((rec) => receivedOb.push(rec));
    const unsubLiq = foundation.onLiquidationTick((rec) => receivedLiq.push(rec));

    // Three updates inside minute 0 -> all 3 broadcast, only 1 persisted to hot store
    await foundation.ingestOrderBookSummary(
      makeOb({ tsEvent: min0 + 1_000, tsAvailable: min0 + 1_050, spreadBps: assertDecimalStr("0.1") }),
      { throttleStream: true },
    );
    await foundation.ingestOrderBookSummary(
      makeOb({ tsEvent: min0 + 25_000, tsAvailable: min0 + 25_050, spreadBps: assertDecimalStr("0.2") }),
      { throttleStream: true },
    );
    await foundation.ingestOrderBookSummary(
      makeOb({ tsEvent: min0 + 59_000, tsAvailable: min0 + 59_050, spreadBps: assertDecimalStr("0.3") }),
      { throttleStream: true },
    );
    // Next minute bucket -> persisted
    await foundation.ingestOrderBookSummary(
      makeOb({ tsEvent: min1 + 2_000, tsAvailable: min1 + 2_050, spreadBps: assertDecimalStr("0.4") }),
      { throttleStream: true },
    );

    expect(receivedOb).toHaveLength(4);
    expect(foundation.getLatestOrderBookSummary(OKX_BTC_PERP.instrumentId)?.spreadBps).toBe("0.4");
    expect(foundation.getHotStats().hotOrderBookSummaryCount).toBe(2);

    await foundation.ingestLiquidation(
      makeLiq({ tsEvent: min0 + 5_000, tsAvailable: min0 + 5_100, eventId: "l-1", revision: 1 }),
    );
    await foundation.ingestLiquidation(
      makeLiq({
        tsEvent: min0 + 5_000,
        tsAvailable: min0 + 5_500,
        eventId: "l-1",
        source: "rest",
        revision: 2,
      }),
    );
    await foundation.ingestLiquidation(
      makeLiq({ tsEvent: min0 + 15_000, tsAvailable: min0 + 15_100, eventId: "l-2" }),
    );
    expect(receivedLiq).toHaveLength(3);
    expect(foundation.getRecentLiquidations(OKX_BTC_PERP.instrumentId, 1)).toHaveLength(1);
    expect(foundation.getRecentLiquidations(OKX_BTC_PERP.instrumentId, 1)[0]?.eventId).toBe("l-2");

    unsubOb();
    unsubLiq();
    await foundation.close();

    // Reopen from disk and verify hot-store fallback deduplicates eventId revisions
    const reopened = new TalariaDataFoundation({
      dataDir,
      flushThreshold: 100,
      now: () => min1 + 6_000,
      initialInstruments: [OKX_BTC_PERP],
    });
    const recentAfterRestart = reopened.getRecentLiquidations(OKX_BTC_PERP.instrumentId, 10);
    expect(recentAfterRestart.map((r) => [r.eventId, r.source, r.revision])).toEqual([
      ["l-1", "rest", 2],
      ["l-2", "ws", 1],
    ]);
    await reopened.close();
  });

  it("enforces PIT cutoff, dedup, ASOF JOIN for orderbook summaries, and zero ASOF carry-forward for liquidations identically across hot and cold", async () => {
    const dataDir = makeTempDataDir();
    const t0 = 1_700_000_000_000;
    const t1 = t0 + 900_000;
    const t2 = t1 + 900_000;
    const cutoff = t2 + 900_000;

    const foundation = new TalariaDataFoundation({
      dataDir,
      flushThreshold: 100,
      now: () => cutoff + 10_000,
      initialInstruments: [OKX_BTC_PERP],
    });

    // Bars: t0, t1, t2; query limitBars = 2 -> window starts at t1
    await foundation.ingestBar(makeBar(OKX_BTC_PERP.instrumentId, t0, t0 + 900_000));
    await foundation.ingestBar(makeBar(OKX_BTC_PERP.instrumentId, t1, t1 + 900_000));
    await foundation.ingestBar(makeBar(OKX_BTC_PERP.instrumentId, t2, cutoff));

    // Pre-window liquidation before t1 -> MUST NOT be carried forward by ASOF JOIN!
    await foundation.ingestLiquidation(
      makeLiq({
        tsEvent: t0 + 100_000,
        tsAvailable: t0 + 100_100,
        notional: "50000",
        eventId: "pre-window-liq",
      }),
    );
    // In-window liquidation inside t1 with revision in hot store
    await foundation.ingestLiquidation(
      makeLiq({
        tsEvent: t1 + 60_000,
        tsAvailable: t1 + 60_100,
        notional: "75000",
        eventId: "in-window-liq",
        revision: 1,
      }),
    );
    // Pre-window orderbook summary before t1 -> MUST carry in via ASOF JOIN for bar t1!
    await foundation.ingestOrderBookSummary(
      makeOb({
        tsEvent: t0 + 600_000,
        tsAvailable: t0 + 600_050,
        spreadBps: assertDecimalStr("0.5"),
      }),
    );
    // Flush cold half
    await foundation.flushColdStore();

    // Hot revision for in-window-liq before cutoff
    await foundation.ingestLiquidation(
      makeLiq({
        tsEvent: t1 + 60_000,
        tsAvailable: t1 + 65_000,
        notional: "80000",
        source: "rest",
        eventId: "in-window-liq",
        revision: 2,
      }),
    );
    // Hot orderbook summary inside t2
    await foundation.ingestOrderBookSummary(
      makeOb({
        tsEvent: t2 + 120_000,
        tsAvailable: t2 + 120_050,
        spreadBps: assertDecimalStr("1.25"),
      }),
    );

    const baseline = await foundation.queryPit({
      instrumentId: OKX_BTC_PERP.instrumentId,
      timeframe: "15m",
      cutoffTs: cutoff,
      limitBars: 2,
      includeDerivatives: false,
      includeLiquidations: true,
      includeOrderBookSummaries: true,
    });

    expect(baseline.liquidations?.map((l) => [l.eventId, l.notional, l.source])).toEqual([
      ["in-window-liq", "80000", "rest"],
    ]);
    expect(baseline.orderBookSummaries?.map((o) => [o.tsEvent, o.spreadBps])).toEqual([
      [t0 + 600_000, "0.5"],
      [t2 + 120_000, "1.25"],
    ]);

    // Append future look-ahead traps (tsAvailable > cutoffTs)
    await foundation.ingestLiquidation(
      makeLiq({
        tsEvent: t2 + 300_000,
        tsAvailable: cutoff + 1,
        notional: "9999999",
        eventId: "future-liq",
      }),
    );
    await foundation.ingestOrderBookSummary(
      makeOb({
        tsEvent: t2 + 120_000,
        tsAvailable: cutoff + 1,
        spreadBps: assertDecimalStr("9.99"),
        revision: 2,
      }),
    );

    const afterFutureHot = await foundation.queryPit({
      instrumentId: OKX_BTC_PERP.instrumentId,
      timeframe: "15m",
      cutoffTs: cutoff,
      limitBars: 2,
      includeDerivatives: false,
      includeLiquidations: true,
      includeOrderBookSummaries: true,
    });
    expect(JSON.stringify(afterFutureHot)).toBe(JSON.stringify(baseline));

    await foundation.flushColdStore();
    const afterFlush = await foundation.queryPit({
      instrumentId: OKX_BTC_PERP.instrumentId,
      timeframe: "15m",
      cutoffTs: cutoff,
      limitBars: 2,
      includeDerivatives: false,
      includeLiquidations: true,
      includeOrderBookSummaries: true,
    });
    expect(JSON.stringify(afterFlush)).toBe(JSON.stringify(baseline));

    const coverage = foundation.getMicrostructureCoverage(OKX_BTC_PERP.instrumentId);
    expect(coverage.venue).toBe("okx");
    expect(coverage.earliestLiquidationTs).toBe(t0 + 100_000);
    expect(coverage.latestLiquidationTs).toBe(t2 + 300_000);
    expect(coverage.earliestOrderBookTs).toBe(t0 + 600_000);
    expect(coverage.latestOrderBookTs).toBe(t2 + 120_000);

    await foundation.close();
  });

  it("preserves legacy EvidenceSnapshot SHA-256 when liquidations & orderbook summaries are empty, and round-trips non-empty ones", async () => {
    const dataDir = makeTempDataDir();
    const t0 = 1_700_000_000_000;
    const cutoff = t0 + 900_000;

    const foundation = new TalariaDataFoundation({
      dataDir,
      now: () => cutoff + 500,
      initialInstruments: [OKX_BTC_PERP],
    });

    await foundation.ingestBar(makeBar(OKX_BTC_PERP.instrumentId, t0, cutoff));

    // Legacy view (without liquidations / orderBookSummaries properties) vs view with empty arrays must hash identically
    const snapStore = new SnapshotStore(dataDir);
    const legacySnap = await snapStore.freeze(
      {
        instrument: OKX_BTC_PERP,
        timeframe: "15m",
        cutoffTs: cutoff,
        bars: [makeBar(OKX_BTC_PERP.instrumentId, t0, cutoff)],
        derivatives: [],
      },
      "MANUAL_VIEW",
      cutoff + 500,
    );
    const emptyMicroSnap = await foundation.freezeEvidenceSnapshot(
      {
        instrumentId: OKX_BTC_PERP.instrumentId,
        timeframe: "15m",
        cutoffTs: cutoff,
        limitBars: 10,
        includeDerivatives: true,
      },
      "MANUAL_VIEW",
    );
    expect(emptyMicroSnap.sha256).toBe(legacySnap.sha256);
    expect(emptyMicroSnap.liquidationCount).toBe(0);
    expect(emptyMicroSnap.orderBookSummaryCount).toBe(0);
    snapStore.close();

    // Now ingest liquidations & orderbook summary and verify round-trip
    await foundation.ingestLiquidation(
      makeLiq({
        tsEvent: t0 + 10_000,
        tsAvailable: t0 + 10_100,
        notional: "250000000.5",
        eventId: "snap-liq-1",
      }),
    );
    await foundation.ingestOrderBookSummary(
      makeOb({
        tsEvent: t0 + 60_000,
        tsAvailable: t0 + 60_050,
        spreadBps: assertDecimalStr("0.42"),
      }),
    );

    const queryOpts = {
      instrumentId: OKX_BTC_PERP.instrumentId,
      timeframe: "15m" as const,
      cutoffTs: cutoff,
      limitBars: 10,
      includeDerivatives: true,
    };
    const expectedView = await foundation.queryPit(queryOpts);
    const frozen = await foundation.freezeEvidenceSnapshot(queryOpts, "RESEARCH_AUDIT");

    expect(frozen.liquidationCount).toBe(1);
    expect(frozen.orderBookSummaryCount).toBe(1);
    expect(frozen.view).toEqual(expectedView);

    const loaded = await foundation.getEvidenceSnapshot(frozen.snapshotId);
    expect(loaded).not.toBeNull();
    expect(loaded?.sha256).toBe(frozen.sha256);
    expect(loaded?.liquidationCount).toBe(1);
    expect(loaded?.orderBookSummaryCount).toBe(1);
    expect(loaded?.view).toEqual(expectedView);

    await foundation.close();
  });
});
