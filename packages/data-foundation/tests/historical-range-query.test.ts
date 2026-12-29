import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord } from "@talaria/types";
import { ColdStore, HotStore, TalariaDataFoundation } from "../src/index.js";

const tempDirs: string[] = [];
const foundations: TalariaDataFoundation[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-df-range-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (foundations.length > 0) {
    await foundations.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("TalariaDataFoundation.queryHistoricalRange", () => {
  it("returns primary bars, 1m execution bars, funding_rate, and mark_price respecting cutoffTs", async () => {
    const dataDir = makeTempDir();
    const df = new TalariaDataFoundation({ dataDir });
    foundations.push(df);

    const instrumentId = "BINANCE:BTC-USDT-PERP";
    await df.promoteToArchivedDataset(instrumentId, "download_job");

    const baseTs = 1_700_000_400_000;
    // Two 15m bars + 15 1m bars inside first 15m bar + future bar after cutoffTs
    await df.ingestBar({
      instrumentId,
      timeframe: "15m",
      tsEvent: baseTs,
      tsAvailable: baseTs + 900_000,
      open: assertDecimalStr("50000.0"),
      high: assertDecimalStr("50200.0"),
      low: assertDecimalStr("49900.0"),
      close: assertDecimalStr("50100.0"),
      volume: assertDecimalStr("120.500"),
      isClosed: true,
    });
    await df.ingestBar({
      instrumentId,
      timeframe: "15m",
      tsEvent: baseTs + 900_000,
      tsAvailable: baseTs + 1_800_000,
      open: assertDecimalStr("50100.0"),
      high: assertDecimalStr("50300.0"),
      low: assertDecimalStr("50000.0"),
      close: assertDecimalStr("50250.0"),
      volume: assertDecimalStr("80.000"),
      isClosed: true,
    });
    await df.ingestBar({
      instrumentId,
      timeframe: "15m",
      tsEvent: baseTs + 1_800_000,
      tsAvailable: baseTs + 3_000_000, // beyond cutoffTs
      open: assertDecimalStr("50250.0"),
      high: assertDecimalStr("51000.0"),
      low: assertDecimalStr("50200.0"),
      close: assertDecimalStr("50900.0"),
      volume: assertDecimalStr("99.000"),
      isClosed: true,
    });

    for (let i = 0; i < 4; i += 1) {
      const ts = baseTs + i * 60_000;
      await df.ingestBar({
        instrumentId,
        timeframe: "1m",
        tsEvent: ts,
        tsAvailable: ts + 60_000,
        open: assertDecimalStr("50000.0"),
        high: assertDecimalStr("50150.0"),
        low: assertDecimalStr("49950.0"),
        close: assertDecimalStr(String(50020 + i * 10) + ".0"),
        volume: assertDecimalStr("10.000"),
        isClosed: true,
      });
    }

    await df.ingestDerivative({
      instrumentId,
      kind: "funding_rate",
      granularity: "8h",
      tsEvent: baseTs + 300_000,
      tsAvailable: baseTs + 300_000,
      value: assertDecimalStr("0.00010000"),
      fundingIntervalHours: 8,
    });
    await df.ingestDerivative({
      instrumentId,
      kind: "mark_price",
      granularity: "1m",
      tsEvent: baseTs + 60_000,
      tsAvailable: baseTs + 60_000,
      value: assertDecimalStr("50015.0"),
    });
    await df.ingestDerivative({
      instrumentId,
      kind: "mark_price",
      granularity: "1m",
      tsEvent: baseTs + 180_000,
      tsAvailable: baseTs + 180_000,
      value: assertDecimalStr("50045.0"),
    });

    await df.flushColdStore();

    const range = await df.queryHistoricalRange({
      instrumentId,
      timeframe: "15m",
      startTs: baseTs,
      endTs: baseTs + 2_000_000,
      cutoffTs: baseTs + 1_800_000,
      includeExecutionBars1m: true,
      includeDerivatives: true,
    });

    expect(range.bars).toHaveLength(2);
    expect(range.executionBars1m).toHaveLength(4);
    expect(range.fundingRates).toHaveLength(1);
    expect(range.fundingRates[0]?.value).toBe("0.0001");
    expect(range.markPrices).toHaveLength(2);
    expect(range.barRevisions).toBeUndefined();
  });

  it("exposes all bitemporal bar revisions ordered by tsAvailable ASC when includeAllBarRevisions is true", async () => {
    const dataDir = makeTempDir();
    const df = new TalariaDataFoundation({ dataDir });
    foundations.push(df);

    const instrumentId = "BINANCE:BTC-USDT-PERP";
    await df.promoteToArchivedDataset(instrumentId, "download_job");

    const t0 = 1_700_000_400_000;
    const t1 = t0 + 300_000;
    const t2 = t0 + 900_000;
    const t3 = t0 + 1_200_000;

    // Bar at t0 has rev 1 (tsAvailable = t1, close = 50000) and rev 2 (tsAvailable = t2, close = 50555)
    await df.ingestBar({
      instrumentId,
      timeframe: "15m",
      tsEvent: t0,
      tsAvailable: t1,
      open: assertDecimalStr("50000.0"),
      high: assertDecimalStr("50200.0"),
      low: assertDecimalStr("49900.0"),
      close: assertDecimalStr("50000.0"),
      volume: assertDecimalStr("100.000"),
      isClosed: true,
      revision: 1,
    });
    // Flush rev 1 to cold Parquet, keep rev 2 in hot SQLite to verify cold+hot union
    await df.flushColdStore();

    await df.ingestBar({
      instrumentId,
      timeframe: "15m",
      tsEvent: t0,
      tsAvailable: t2,
      open: assertDecimalStr("50000.0"),
      high: assertDecimalStr("50600.0"),
      low: assertDecimalStr("49900.0"),
      close: assertDecimalStr("50555.0"),
      volume: assertDecimalStr("120.000"),
      isClosed: true,
      revision: 2,
    });
    // Future revision beyond T2 (must not leak at cutoffTs = T2)
    await df.ingestBar({
      instrumentId,
      timeframe: "15m",
      tsEvent: t0,
      tsAvailable: t3,
      open: assertDecimalStr("50000.0"),
      high: assertDecimalStr("51000.0"),
      low: assertDecimalStr("49900.0"),
      close: assertDecimalStr("50999.0"),
      volume: assertDecimalStr("150.000"),
      isClosed: true,
      revision: 3,
    });
    // Out-of-range bar before startTs (must be excluded)
    await df.ingestBar({
      instrumentId,
      timeframe: "15m",
      tsEvent: t0 - 900_000,
      tsAvailable: t1,
      open: assertDecimalStr("49000.0"),
      high: assertDecimalStr("49100.0"),
      low: assertDecimalStr("48900.0"),
      close: assertDecimalStr("49050.0"),
      volume: assertDecimalStr("50.000"),
      isClosed: true,
      revision: 1,
    });

    // At cutoffTs = t1, only rev 1 is visible
    const atT1 = await df.queryHistoricalRange({
      instrumentId,
      timeframe: "15m",
      startTs: t0,
      endTs: t2,
      cutoffTs: t1,
      includeAllBarRevisions: true,
    });
    expect(atT1.bars).toHaveLength(1);
    expect(atT1.bars[0]?.close).toBe("50000");
    expect(atT1.barRevisions?.map((b) => [b.tsEvent, b.tsAvailable, b.revision, b.close])).toEqual([
      [t0, t1, 1, "50000"],
    ]);

    // At cutoffTs = t2, both rev 1 (50000) and rev 2 (50555) are returned ordered by tsAvailable ASC,
    // while bars contains only the latest revision (50555)
    const atT2 = await df.queryHistoricalRange({
      instrumentId,
      timeframe: "15m",
      startTs: t0,
      endTs: t2,
      cutoffTs: t2,
      includeAllBarRevisions: true,
    });
    expect(atT2.bars).toHaveLength(1);
    expect(atT2.bars[0]?.close).toBe("50555");
    expect(atT2.bars[0]?.revision).toBe(2);
    expect(atT2.barRevisions?.map((b) => [b.tsEvent, b.tsAvailable, b.revision, b.close])).toEqual([
      [t0, t1, 1, "50000"],
      [t0, t2, 2, "50555"],
    ]);

    // Flushing rev 2 to cold Parquet keeps identical results
    await df.flushColdStore();
    const afterFlush = await df.queryHistoricalRange({
      instrumentId,
      timeframe: "15m",
      startTs: t0,
      endTs: t2,
      cutoffTs: t2,
      includeAllBarRevisions: true,
    });
    expect(afterFlush.bars.map((b) => [b.tsEvent, b.close])).toEqual([[t0, "50555"]]);
    expect(afterFlush.barRevisions?.map((b) => [b.tsEvent, b.tsAvailable, b.revision, b.close])).toEqual([
      [t0, t1, 1, "50000"],
      [t0, t2, 2, "50555"],
    ]);

    // Empty window with includeAllBarRevisions: true returns []
    const emptyRange = await df.queryHistoricalRange({
      instrumentId,
      timeframe: "15m",
      startTs: t3 + 900_000,
      endTs: t3 + 1_800_000,
      cutoffTs: t3 + 1_800_000,
      includeAllBarRevisions: true,
    });
    expect(emptyRange.bars).toEqual([]);
    expect(emptyRange.barRevisions).toEqual([]);
  });

  it("supports includeAllBarRevisions on non-archived viewingCache path and deduplicates identical cold+hot revisions preferring hot", async () => {
    // 1) Non-archived viewingCache path
    const viewDir = makeTempDir();
    const dfView = new TalariaDataFoundation({ dataDir: viewDir });
    foundations.push(dfView);
    const instrumentId = "BINANCE:BTC-USDT-PERP";
    const instrument = dfView.instruments.get(instrumentId)!;
    const t0 = 1_700_000_400_000;
    const t1 = t0 + 300_000;
    const t2 = t0 + 900_000;

    const viewingCache = (
      dfView as unknown as {
        viewingCache: { appendBar: (bar: BarRecord) => number };
      }
    ).viewingCache;

    viewingCache.appendBar({
      instrumentId,
      timeframe: "15m",
      tsEvent: t0,
      tsAvailable: t1,
      open: assertDecimalStr("50000"),
      high: assertDecimalStr("50200"),
      low: assertDecimalStr("49900"),
      close: assertDecimalStr("50000"),
      volume: assertDecimalStr("10"),
      isClosed: true,
      revision: 1,
    });
    viewingCache.appendBar({
      instrumentId,
      timeframe: "15m",
      tsEvent: t0,
      tsAvailable: t2,
      open: assertDecimalStr("50000"),
      high: assertDecimalStr("50600"),
      low: assertDecimalStr("49900"),
      close: assertDecimalStr("50555"),
      volume: assertDecimalStr("12"),
      isClosed: true,
      revision: 2,
    });

    const viewRange = await dfView.queryHistoricalRange({
      instrumentId,
      timeframe: "15m",
      startTs: t0,
      endTs: t2,
      cutoffTs: t2,
      includeAllBarRevisions: true,
    });
    expect(viewRange.bars).toHaveLength(1);
    expect(viewRange.bars[0]?.close).toBe("50555");
    expect(viewRange.barRevisions?.map((b) => [b.tsAvailable, b.revision, b.close])).toEqual([
      [t1, 1, "50000"],
      [t2, 2, "50555"],
    ]);

    // 2) ColdStore.queryRange deduplicates identical (tsEvent, tsAvailable, revision) preferring hot over cold
    const storeDir = makeTempDir();
    const hotStore = new HotStore(storeDir);
    const coldStore = new ColdStore(storeDir);
    try {
      const coldBar: BarRecord = {
        instrumentId,
        timeframe: "15m",
        tsEvent: t0,
        tsAvailable: t1,
        open: assertDecimalStr("50000"),
        high: assertDecimalStr("50100"),
        low: assertDecimalStr("49900"),
        close: assertDecimalStr("50000"),
        volume: assertDecimalStr("10"),
        isClosed: true,
        revision: 1,
      };
      hotStore.appendBar(coldBar);
      const coldPart = await coldStore.exportBarsPartition(
        instrument,
        "15m",
        "2023-11",
        hotStore.readAllBarsForFlush(),
        t1,
      );
      const hotOverride = {
        rowId: 0,
        revision: 1,
        bar: {
          ...coldBar,
          close: assertDecimalStr("50123"),
        },
      };
      const hotRev2 = {
        rowId: 1,
        revision: 2,
        bar: {
          ...coldBar,
          tsAvailable: t2,
          close: assertDecimalStr("50555"),
          revision: 2,
        },
      };
      const res = await coldStore.queryRange(
        {
          instrumentId,
          timeframe: "15m",
          startTs: t0,
          endTs: t2,
          cutoffTs: t2,
          includeExecutionBars1m: false,
          includeDerivatives: false,
          includeAllBarRevisions: true,
        },
        instrument,
        {
          primaryBarPartitions: [coldPart],
          execution1mPartitions: [],
          derivPartitions: [],
          hotPrimaryBars: [hotOverride, hotRev2],
          hot1mBars: [],
          hotDerivatives: [],
        },
      );
      expect(res.bars.map((b) => b.close)).toEqual(["50555"]);
      expect(res.barRevisions?.map((b) => [b.tsAvailable, b.revision, b.close])).toEqual([
        [t1, 1, "50123"],
        [t2, 2, "50555"],
      ]);
    } finally {
      coldStore.close();
      hotStore.close();
    }
  });

  it("supports useSourceTsAvailable and returns executionBarRevisions1m for H01 and H03", async () => {
    const dataDir = makeTempDir();
    const df = new TalariaDataFoundation({ dataDir });
    foundations.push(df);

    const instrumentId = "BINANCE:BTC-USDT-PERP";
    await df.promoteToArchivedDataset(instrumentId, "download_job");

    const t0 = 1_700_000_400_000;
    const minMs = 60_000;

    // 15m bar received locally after cutoff (tsAvailable = t0 + 900_600) with sourceTsAvailable = t0 + 900_100
    await df.ingestBar({
      instrumentId,
      timeframe: "15m",
      tsEvent: t0,
      tsAvailable: t0 + 900_600,
      sourceTsAvailable: t0 + 900_100,
      open: assertDecimalStr("50000"),
      high: assertDecimalStr("50100"),
      low: assertDecimalStr("49900"),
      close: assertDecimalStr("50050"),
      volume: assertDecimalStr("10"),
      isClosed: true,
      revision: 1,
    });
    // 1m bar with v1 arriving on time (sourceTsAvailable = t0 + 60_100, tsAvailable = t0 + 60_600)
    // and late v2 revision arriving later (sourceTsAvailable = t0 + 120_100, tsAvailable = t0 + 120_600)
    await df.ingestBar({
      instrumentId,
      timeframe: "1m",
      tsEvent: t0,
      tsAvailable: t0 + minMs + 600,
      sourceTsAvailable: t0 + minMs + 100,
      open: assertDecimalStr("50000"),
      high: assertDecimalStr("50020"),
      low: assertDecimalStr("49990"),
      close: assertDecimalStr("50010"),
      volume: assertDecimalStr("2"),
      isClosed: true,
      revision: 1,
    });
    await df.flushColdStore();

    await df.ingestBar({
      instrumentId,
      timeframe: "1m",
      tsEvent: t0,
      tsAvailable: t0 + 2 * minMs + 600,
      sourceTsAvailable: t0 + 2 * minMs + 100,
      open: assertDecimalStr("50000"),
      high: assertDecimalStr("50090"),
      low: assertDecimalStr("49990"),
      close: assertDecimalStr("50077"),
      volume: assertDecimalStr("3"),
      isClosed: true,
      revision: 2,
    });
    await df.ingestDerivative({
      instrumentId,
      kind: "mark_price",
      granularity: "1m",
      tsEvent: t0,
      tsAvailable: t0 + minMs + 600,
      sourceTsAvailable: t0 + minMs + 100,
      value: assertDecimalStr("50011"),
    });

    // Default local tsAvailable cutoff excludes Hub-received 1m v1 + mark price at t0 + 60_100
    const localAt1m = await df.queryHistoricalRange({
      instrumentId,
      timeframe: "15m",
      startTs: t0,
      endTs: t0 + 900_000,
      cutoffTs: t0 + minMs + 100,
      includeExecutionBars1m: true,
      includeAllBarRevisions: true,
      includeDerivatives: true,
    });
    expect(localAt1m.bars).toEqual([]);
    expect(localAt1m.executionBars1m).toEqual([]);
    expect(localAt1m.executionBarRevisions1m).toEqual([]);
    expect(localAt1m.markPrices).toEqual([]);

    // useSourceTsAvailable: true sees Hub-received 1m v1 + mark price at t0 + 60_100
    const sourceAt1m = await df.queryHistoricalRange({
      instrumentId,
      timeframe: "15m",
      startTs: t0,
      endTs: t0 + 900_000,
      cutoffTs: t0 + minMs + 100,
      includeExecutionBars1m: true,
      includeAllBarRevisions: true,
      includeDerivatives: true,
      useSourceTsAvailable: true,
    });
    expect(sourceAt1m.bars).toEqual([]);
    expect(sourceAt1m.executionBars1m.map((b) => b.close)).toEqual(["50010"]);
    expect(sourceAt1m.executionBarRevisions1m?.map((b) => b.close)).toEqual(["50010"]);
    expect(sourceAt1m.markPrices).toHaveLength(1);
    expect(sourceAt1m.markPrices[0]?.sourceTsAvailable).toBe(t0 + minMs + 100);
    expect(sourceAt1m.markPrices[0]?.tsAvailable).toBe(t0 + minMs + 600);

    // Default local tsAvailable cutoff at t0 + 900_100 still excludes the 15m bar (local tsAvailable = t0 + 900_600)
    const localOnly = await df.queryHistoricalRange({
      instrumentId,
      timeframe: "15m",
      startTs: t0,
      endTs: t0 + 900_000,
      cutoffTs: t0 + 900_100,
      includeExecutionBars1m: true,
      includeAllBarRevisions: true,
      includeDerivatives: true,
    });
    expect(localOnly.bars).toEqual([]);
    expect(localOnly.executionBars1m.map((b) => b.close)).toEqual(["50077"]);

    // useSourceTsAvailable: true includes Hub-received 15m bar, preserves both timestamps, and exposes all 1m revisions
    const sourceAware = await df.queryHistoricalRange({
      instrumentId,
      timeframe: "15m",
      startTs: t0,
      endTs: t0 + 900_000,
      cutoffTs: t0 + 900_100,
      includeExecutionBars1m: true,
      includeAllBarRevisions: true,
      includeDerivatives: true,
      useSourceTsAvailable: true,
    });
    expect(sourceAware.bars).toHaveLength(1);
    expect(sourceAware.bars[0]?.sourceTsAvailable).toBe(t0 + 900_100);
    expect(sourceAware.bars[0]?.tsAvailable).toBe(t0 + 900_600);
    expect(sourceAware.executionBars1m).toHaveLength(1);
    expect(sourceAware.executionBars1m[0]?.close).toBe("50077");
    expect(
      sourceAware.executionBarRevisions1m?.map((b) => [
        b.sourceTsAvailable,
        b.tsAvailable,
        b.revision,
        b.close,
      ]),
    ).toEqual([
      [t0 + minMs + 100, t0 + minMs + 600, 1, "50010"],
      [t0 + 2 * minMs + 100, t0 + 2 * minMs + 600, 2, "50077"],
    ]);
    expect(sourceAware.markPrices).toHaveLength(1);
    expect(sourceAware.markPrices[0]?.sourceTsAvailable).toBe(t0 + minMs + 100);
    expect(sourceAware.markPrices[0]?.tsAvailable).toBe(t0 + minMs + 600);

    // Primary timeframe === "1m" reuses barRevisions as executionBarRevisions1m
    const primary1m = await df.queryHistoricalRange({
      instrumentId,
      timeframe: "1m",
      startTs: t0,
      endTs: t0 + minMs,
      cutoffTs: t0 + 2 * minMs + 100,
      includeExecutionBars1m: true,
      includeAllBarRevisions: true,
      useSourceTsAvailable: true,
    });
    expect(primary1m.executionBarRevisions1m).toEqual(primary1m.barRevisions);
    expect(primary1m.executionBarRevisions1m).toHaveLength(2);
  });
});
