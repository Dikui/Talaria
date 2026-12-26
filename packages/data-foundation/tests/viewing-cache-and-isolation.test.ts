/**
 * Spec tests for ADR-0006 Viewing Cache vs Archived Dataset physical isolation,
 * rolling eviction (7d & 1,000 bars), self-contained Evidence Snapshots,
 * atomic promotion, legacy migration recognition, and dataset deletion.
 * Provenance: Ticket 02, ADR-0006, GLOSSARY.md.
 * Scale: medium | Kind: spec
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type DerivativeRecord,
  type MarketTickEvent,
  type Timeframe,
} from "@talaria/types";
import {
  BINANCE_EXCHANGE_MARKETS,
  TalariaDataFoundation,
  ViewingCacheStore,
  timeframeToMs,
  type MarketFeed,
} from "../src/index.js";

const SOL_PERP = BINANCE_EXCHANGE_MARKETS.find(
  (m) => m.instrumentId === "BINANCE:SOL-USDT-PERP",
)!;

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-df-vc-"));
  tempDirs.push(dir);
  return dir;
}

function makeClosedBar(
  instrumentId: string,
  timeframe: Timeframe,
  tsEvent: number,
  tsAvailable: number,
  closeVal = "90000",
): BarRecord {
  return {
    instrumentId,
    timeframe,
    tsEvent,
    tsAvailable,
    open: assertDecimalStr(closeVal),
    high: assertDecimalStr(closeVal),
    low: assertDecimalStr(closeVal),
    close: assertDecimalStr(closeVal),
    volume: assertDecimalStr("2.5"),
    isClosed: true,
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

describe("ViewingCacheStore rolling eviction", () => {
  it("evicts bars older than 7 days and bounds per-instrument bar count to 1,000", () => {
    const dataDir = makeTempDir();
    const store = new ViewingCacheStore(dataDir);
    const tfMs = timeframeToMs("1m");
    const dayMs = 86_400_000;
    const t0 = 1_760_000_040_000;

    // 1. Insert bars spanning 10 days (day 0, day 2, day 9, day 10)
    const instrumentA = "BINANCE:SOL-USDT-PERP";
    store.appendBar(makeClosedBar(instrumentA, "15m", t0, t0 + 1_000, "100"));
    store.appendBar(makeClosedBar(instrumentA, "15m", t0 + 2 * dayMs, t0 + 2 * dayMs + 1_000, "102"));
    store.appendBar(makeClosedBar(instrumentA, "15m", t0 + 9 * dayMs, t0 + 9 * dayMs + 1_000, "109"));
    store.appendBar(makeClosedBar(instrumentA, "15m", t0 + 10 * dayMs, t0 + 10 * dayMs + 1_000, "110"));

    const retainedA = store.readBarsForQuery(instrumentA, "15m", t0 + 11 * dayMs);
    expect(retainedA.map((r) => r.bar.close)).toEqual(["109", "110"]);

    // 2. Insert 1,200 bars within 7 days for instrumentB -> capped at 1,000 newest bars
    const instrumentB = "OKX:ETH-USDT-PERP";
    for (let i = 0; i < 1_200; i += 1) {
      const ts = t0 + i * tfMs;
      store.appendBar(makeClosedBar(instrumentB, "1m", ts, ts + tfMs, String(3_000 + i)));
    }
    const retainedB = store.readBarsForQuery(instrumentB, "1m", t0 + 2_000 * tfMs);
    expect(retainedB).toHaveLength(1_000);
    expect(retainedB[0]!.bar.tsEvent).toBe(t0 + 200 * tfMs);
    expect(retainedB[999]!.bar.tsEvent).toBe(t0 + 1_199 * tfMs);

    const stats = store.getStats();
    expect(stats.instrumentIds).toEqual([instrumentA, instrumentB]);
    expect(stats.barCount).toBe(1_002);
    expect(stats.maxRetentionDays).toBe(7);
    expect(stats.maxBarsPerInstrument).toBe(1_000);

    store.close();
  });

  it("isolates rolling retention and bar caps per timeframe so 1m bars never evict 4h/1d/1w/1M bars", () => {
    const dataDir = makeTempDir();
    const store = new ViewingCacheStore(dataDir);
    const instrumentId = "BINANCE:BTC-USDT-PERP";
    const dayMs = 86_400_000;
    const tNow = Date.UTC(2026, 11, 5, 16, 0, 0);

    const bars1m = Array.from({ length: 1_000 }, (_, i) => {
      const ts = tNow - (1_000 - i) * 60_000;
      return makeClosedBar(instrumentId, "1m", ts, ts + 60_000, "95000");
    });
    expect(store.appendBars(bars1m)).toBe(1_000);

    const bars4h = Array.from({ length: 200 }, (_, i) => {
      const ts = tNow - dayMs - (200 - i) * 14_400_000;
      return makeClosedBar(instrumentId, "4h", ts, ts + 14_400_000, "94000");
    });
    const bars1d = Array.from({ length: 200 }, (_, i) => {
      const ts = tNow - (200 - i) * dayMs;
      return makeClosedBar(instrumentId, "1d", ts, ts + dayMs, "93000");
    });
    const bars1w = Array.from({ length: 52 }, (_, i) => {
      const ts = tNow - (52 - i) * 7 * dayMs;
      return makeClosedBar(instrumentId, "1w", ts, ts + 7 * dayMs, "92000");
    });
    const bars1M = Array.from({ length: 12 }, (_, i) => {
      const ts = tNow - (12 - i) * 31 * dayMs;
      return makeClosedBar(instrumentId, "1M", ts, ts + 31 * dayMs, "91000");
    });

    expect(store.appendBars(bars4h)).toBe(200);
    expect(store.appendBars(bars1d)).toBe(200);
    expect(store.appendBars(bars1w)).toBe(52);
    expect(store.appendBars(bars1M)).toBe(12);

    expect(store.readBarsForQuery(instrumentId, "1m", tNow)).toHaveLength(1_000);
    expect(store.readBarsForQuery(instrumentId, "4h", tNow)).toHaveLength(200);
    expect(store.readBarsForQuery(instrumentId, "1d", tNow)).toHaveLength(200);
    expect(store.readBarsForQuery(instrumentId, "1w", tNow)).toHaveLength(52);
    expect(store.readBarsForQuery(instrumentId, "1M", tNow)).toHaveLength(12);

    store.close();
  });
});

describe("Viewing Cache vs Archived Dataset physical isolation (ADR-0006)", () => {
  it("keeps casual viewing isolated in viewing_cache.sqlite, skips listLocalDatasets/syncLocalDatasets, and avoids multi-day gap-bridge jobs on reopen", async () => {
    const dataDir = makeTempDir();
    const m1Ms = timeframeToMs("1m");
    const dayMs = 86_400_000;
    const t0 = 1_760_000_040_000;
    let clockTs = t0 + 10 * m1Ms;
    const fetchCalls: Array<{ sinceTs?: number; untilTs?: number; limit?: number }> = [];

    const streamEvents: MarketTickEvent[] = [
      {
        instrumentId: "BINANCE:SOL-USDT-PERP",
        timeframe: "1m",
        tsEvent: t0 + 10 * m1Ms,
        tsAvailable: t0 + 11 * m1Ms,
        bar: makeClosedBar("BINANCE:SOL-USDT-PERP", "1m", t0 + 10 * m1Ms, t0 + 11 * m1Ms, "180"),
        isBarClosed: true,
      },
      {
        instrumentId: "BINANCE:SOL-USDT-PERP",
        timeframe: "1m",
        tsEvent: t0 + 40 * m1Ms,
        tsAvailable: t0 + 41 * m1Ms,
        bar: makeClosedBar("BINANCE:SOL-USDT-PERP", "1m", t0 + 40 * m1Ms, t0 + 41 * m1Ms, "185"),
        isBarClosed: true,
      },
    ];

    const feed: MarketFeed = {
      async fetchHistoricalBars(inst, tf, opts) {
        fetchCalls.push({ sinceTs: opts?.sinceTs, untilTs: opts?.untilTs, limit: opts?.limit });
        const end = opts?.untilTs ?? clockTs;
        const limit = Math.min(opts?.limit ?? 10, 10);
        const start = opts?.sinceTs ?? end - (limit - 1) * m1Ms;
        const out: BarRecord[] = [];
        for (let ts = start; ts <= end; ts += m1Ms) {
          out.push(makeClosedBar(inst.instrumentId, tf, ts, end, "181"));
          if (out.length >= limit) break;
        }
        return out;
      },
      async fetchHistoricalDerivatives(inst, _kinds, opts) {
        return [
          {
            instrumentId: inst.instrumentId,
            kind: "funding_rate",
            tsEvent: opts?.untilTs ?? clockTs,
            tsAvailable: clockTs,
            value: assertDecimalStr("0.0001"),
          },
        ];
      },
      async *streamBars() {
        for (const ev of streamEvents) {
          yield ev;
        }
      },
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      maxGapBars: 10,
      initialInstruments: [SOL_PERP],
      now: () => clockTs,
    });

    const targetId = "BINANCE:SOL-USDT-PERP";
    expect(foundation.isArchivedInstrument(targetId)).toBe(false);

    await foundation.ensureRecentHistory(targetId, "1m", 5);
    const received: MarketTickEvent[] = [];
    for await (const tick of foundation.subscribeRealtime(targetId, "1m")) {
      received.push(tick);
      if (received.length >= 2) break;
    }

    // Must be isolated in viewing_cache.sqlite; HotStore, ColdStore, DownloadJobs, listLocalDatasets remain empty
    expect(existsSync(path.join(dataDir, "viewing_cache.sqlite"))).toBe(true);
    expect(foundation.getHotStats().totalHotCount).toBe(0);
    expect(foundation.getManifestPartitions()).toHaveLength(0);
    expect(foundation.listDownloadJobs()).toHaveLength(0);
    expect(await foundation.listLocalDatasets()).toEqual([]);

    const syncRes = await foundation.syncLocalDatasets();
    expect(syncRes).toEqual({ enqueuedJobs: [], skippedUpToDate: [] });

    const vcStats = foundation.getViewingCacheStats();
    expect(vcStats.instrumentIds).toEqual([targetId]);
    expect(vcStats.barCount).toBeGreaterThan(0);

    // Reopen 12 days later: refreshes ONLY recent window, evicts old bars, enqueues 0 DownloadJobs
    clockTs = t0 + 12 * dayMs;
    fetchCalls.length = 0;
    await foundation.ensureRecentHistory(targetId, "1m", 5);
    expect(foundation.listDownloadJobs()).toHaveLength(0);
    expect(foundation.getHotStats().totalHotCount).toBe(0);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.sinceTs).toBeGreaterThan(t0 + 11 * dayMs);

    const viewAfterReopen = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1m",
      cutoffTs: clockTs + m1Ms,
      limitBars: 100,
      includeDerivatives: true,
    });
    expect(viewAfterReopen.bars.length).toBeGreaterThan(0);
    expect(viewAfterReopen.bars.every((b) => b.tsEvent >= t0 + 5 * dayMs)).toBe(true);

    await foundation.close();
  });

  it("freezes self-contained EvidenceSnapshots from Viewing Cache that remain SHA-256 verifiable after clearViewingCache", async () => {
    const dataDir = makeTempDir();
    const m1Ms = timeframeToMs("1m");
    const t0 = 1_760_000_040_000;
    const nowTs = t0 + 10 * m1Ms;

    const feed: MarketFeed = {
      async fetchHistoricalBars(inst, tf) {
        return [
          makeClosedBar(inst.instrumentId, tf, t0, t0 + m1Ms, "220.5"),
          makeClosedBar(inst.instrumentId, tf, t0 + m1Ms, t0 + 2 * m1Ms, "221.0"),
        ];
      },
      async fetchHistoricalDerivatives(inst) {
        return [
          {
            instrumentId: inst.instrumentId,
            kind: "funding_rate",
            tsEvent: t0,
            tsAvailable: t0 + m1Ms,
            value: assertDecimalStr("0.00012"),
          },
        ];
      },
      async *streamBars() {},
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      initialInstruments: [SOL_PERP],
      now: () => nowTs,
    });

    const targetId = "BINANCE:SOL-USDT-PERP";
    await foundation.ensureRecentHistory(targetId, "1m", 10);
    expect(foundation.isArchivedInstrument(targetId)).toBe(false);
    expect(foundation.getViewingCacheStats().barCount).toBe(2);

    const frozen = await foundation.freezeEvidenceSnapshot(
      {
        instrumentId: targetId,
        timeframe: "1m",
        cutoffTs: nowTs,
        limitBars: 10,
        includeDerivatives: true,
      },
      "MANUAL_VIEW",
    );
    expect(frozen.barCount).toBe(2);
    expect(frozen.derivativeCount).toBe(1);
    expect(foundation.isArchivedInstrument(targetId)).toBe(false);

    // Clear Viewing Cache completely
    const cleared = await foundation.clearViewingCache();
    expect(cleared.clearedInstrumentIds).toEqual([targetId]);
    expect(cleared.remainingStats.totalRowCount).toBe(0);

    // EvidenceSnapshot remains 100% intact & SHA-256 verified
    const loaded = await foundation.getEvidenceSnapshot(frozen.snapshotId);
    expect(loaded).not.toBeNull();
    expect(loaded?.sha256).toBe(frozen.sha256);
    expect(loaded?.view?.bars).toHaveLength(2);
    expect(loaded?.view?.derivatives).toHaveLength(1);

    await foundation.close();
  });

  it("atomically promotes Viewing Cache rows on enqueueDownloadJob, recognizes legacy pre-ADR-0006 data, and supports deleteArchivedDataset", async () => {
    const dataDir = makeTempDir();
    const m1Ms = timeframeToMs("1m");
    const t0 = 1_760_000_040_000;
    const nowTs = t0 + 10 * m1Ms;

    // 1. Seed a legacy hot row directly in data_hot.sqlite (without archived_instruments entry)
    {
      const bootstrap = new TalariaDataFoundation({ dataDir, now: () => nowTs });
      await bootstrap.close();
      const hotDb = new DatabaseSync(path.join(dataDir, "data_hot.sqlite"));
      hotDb
        .prepare(
          `
          INSERT INTO hot_bars (
            instrument_id, timeframe, ts_event, ts_available,
            open, high, low, close, volume, is_closed, revision
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1)
        `,
        )
        .run("OKX:BTC-USDT-PERP", "1m", t0, t0 + m1Ms, "80000", "80100", "79900", "80050", "1.5");
      hotDb.close();
      const manifestDb = new DatabaseSync(path.join(dataDir, "data_manifest.sqlite"));
      manifestDb.prepare("DELETE FROM archived_instruments").run();
      manifestDb.close();
    }

    const feed: MarketFeed = {
      async fetchHistoricalBars(inst, tf, opts) {
        const ts = opts?.sinceTs ?? t0;
        return [makeClosedBar(inst.instrumentId, tf, ts, nowTs, "180.25")];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      initialInstruments: [SOL_PERP],
      now: () => nowTs,
    });

    // Legacy instrument smoothly recognized as archived
    expect(foundation.isArchivedInstrument("OKX:BTC-USDT-PERP")).toBe(true);
    const initialDatasets = await foundation.listLocalDatasets();
    expect(initialDatasets.map((d) => d.instrumentId)).toEqual(["OKX:BTC-USDT-PERP"]);

    // Casual view BINANCE:SOL-USDT-PERP into Viewing Cache
    const solId = "BINANCE:SOL-USDT-PERP";
    await foundation.ensureRecentHistory(solId, "1m", 10);
    expect(foundation.isArchivedInstrument(solId)).toBe(false);
    expect(foundation.getViewingCacheStats().barCount).toBe(1);

    // Enqueue DownloadJob -> promotes BINANCE:SOL-USDT-PERP atomically and migrates Viewing Cache rows
    const job = await foundation.enqueueDownloadJob({
      instrumentId: solId,
      timeframes: ["1m"],
      rangePreset: "7d",
      includeDerivatives: false,
    });
    expect(job.instrumentId).toBe(solId);
    expect(foundation.isArchivedInstrument(solId)).toBe(true);
    expect(foundation.getViewingCacheStats().barCount).toBe(0);

    await foundation.waitForDownloadsIdle();
    const afterPromotion = await foundation.listLocalDatasets();
    expect(afterPromotion.map((d) => d.instrumentId)).toEqual([solId, "OKX:BTC-USDT-PERP"]);

    // Flush OKX:BTC-USDT-PERP to cold Parquet, then deleteArchivedDataset -> removes Parquet & manifest & hot rows
    await foundation.flushColdStore();
    const partitionsBefore = foundation.getManifestPartitions().filter(
      (p) => p.instrumentId === "OKX:BTC-USDT-PERP",
    );
    expect(partitionsBefore.length).toBeGreaterThan(0);

    const delResult = await foundation.deleteArchivedDataset("OKX:BTC-USDT-PERP");
    expect(delResult.removed).toBe(true);
    expect(delResult.deletedColdPartitions).toBe(partitionsBefore.length);
    expect(delResult.deletedColdFiles).toBe(partitionsBefore.length);
    expect(delResult.freedBytesOnDisk).toBeGreaterThan(0);
    expect(foundation.isArchivedInstrument("OKX:BTC-USDT-PERP")).toBe(false);

    for (const part of partitionsBefore) {
      expect(existsSync(path.join(dataDir, part.filePath))).toBe(false);
    }

    const afterDelete = await foundation.listLocalDatasets();
    expect(afterDelete.map((d) => d.instrumentId)).toEqual([solId]);

    await foundation.close();
  });

  it("preserves true received tsAvailable and uses effective live cutoffTs so first-load live views are never blank", async () => {
    const dataDir = makeTempDir();
    const h4Ms = timeframeToMs("4h");
    const t0 = 1_760_003_200_000;
    const cutoffTs = t0 + 3 * h4Ms + 100;
    let clockTs = cutoffTs;
    let fetchCount = 0;

    const feed: MarketFeed = {
      async fetchHistoricalBars(inst, tf) {
        fetchCount += 1;
        // Simulate +25ms wall-clock skew elapsing before feed stamps fetchTs
        clockTs = cutoffTs + 25;
        return [
          makeClosedBar(inst.instrumentId, tf, t0, clockTs, "90100"),
          makeClosedBar(inst.instrumentId, tf, t0 + h4Ms, clockTs, "90200"),
          // Bar closing after cutoffTs must NOT be leaked before its close time
          makeClosedBar(inst.instrumentId, tf, t0 + 3 * h4Ms, clockTs, "99999"),
        ];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      autoBackfillOnEmpty: true,
      initialInstruments: [SOL_PERP],
      now: () => clockTs,
    });

    // Non-live historical query must NOT auto-backfill even when autoBackfillOnEmpty is true
    const historicalView = await foundation.queryPit({
      instrumentId: "BINANCE:SOL-USDT-PERP",
      timeframe: "4h",
      cutoffTs: t0 - 10 * h4Ms,
      limitBars: 200,
      includeDerivatives: false,
    });
    expect(historicalView.bars).toEqual([]);
    expect(fetchCount).toBe(0);

    const firstView = await foundation.queryPit({
      instrumentId: "BINANCE:SOL-USDT-PERP",
      timeframe: "4h",
      cutoffTs,
      limitBars: 200,
      includeDerivatives: false,
    });

    expect(firstView.cutoffTs).toBe(cutoffTs + 25);
    expect(firstView.bars.map((b) => [b.tsEvent, b.tsAvailable, b.close])).toEqual([
      [t0, cutoffTs + 25, "90100"],
      [t0 + h4Ms, cutoffTs + 25, "90200"],
    ]);

    await foundation.close();
  });

  it("keeps fixed historical queryPit and freezeEvidenceSnapshot byte-identical across late revisions and autoBackfillOnEmpty", async () => {
    const dataDir = makeTempDir();
    const m1Ms = timeframeToMs("1m");
    const t0 = 1_760_000_040_000;
    const historicalCutoff = t0 + 2 * m1Ms;
    const nowTs = t0 + 20 * m1Ms;
    let fetchCount = 0;

    const feed: MarketFeed = {
      async fetchHistoricalBars() {
        fetchCount += 1;
        return [makeClosedBar("BINANCE:SOL-USDT-PERP", "1m", t0 + 10 * m1Ms, nowTs, "999")];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      autoBackfillOnEmpty: true,
      initialInstruments: [SOL_PERP],
      now: () => nowTs,
    });

    await foundation.ingestBar(makeClosedBar("BINANCE:SOL-USDT-PERP", "1m", t0, t0 + m1Ms, "180.5"));
    const baseline = await foundation.queryPit({
      instrumentId: "BINANCE:SOL-USDT-PERP",
      timeframe: "1m",
      cutoffTs: historicalCutoff,
      limitBars: 100,
      includeDerivatives: false,
    });
    const baselineJson = JSON.stringify(baseline);
    expect(baseline.bars).toHaveLength(1);

    // Append a late revision with tsAvailable > historicalCutoff
    await foundation.ingestBar({
      ...makeClosedBar("BINANCE:SOL-USDT-PERP", "1m", t0, historicalCutoff + 5_000, "189.9"),
      revision: 2,
    });

    const afterLateRevision = await foundation.queryPit({
      instrumentId: "BINANCE:SOL-USDT-PERP",
      timeframe: "1m",
      cutoffTs: historicalCutoff,
      limitBars: 100,
      includeDerivatives: false,
    });
    expect(JSON.stringify(afterLateRevision)).toBe(baselineJson);
    expect(fetchCount).toBe(0);

    const frozen = await foundation.freezeEvidenceSnapshot(
      {
        instrumentId: "BINANCE:SOL-USDT-PERP",
        timeframe: "1m",
        cutoffTs: historicalCutoff,
        limitBars: 100,
        includeDerivatives: false,
      },
      "RESEARCH_AUDIT",
    );
    expect(JSON.stringify(frozen.view)).toBe(baselineJson);

    await foundation.close();
  });

  it("paginates historical bars on-demand via queryPit(beforeTs) without polluting archived datasets", async () => {
    const dataDir = makeTempDir();
    const m1Ms = timeframeToMs("1m");
    const t0 = 1_760_000_040_000;
    const allBars = Array.from({ length: 40 }, (_, i) => {
      const ts = t0 + i * m1Ms;
      return makeClosedBar("BINANCE:SOL-USDT-PERP", "1m", ts, ts + m1Ms, String(180 + i));
    });
    const nowTs = t0 + 40 * m1Ms + 1_000;
    let fetchCount = 0;

    const feed: MarketFeed = {
      async fetchHistoricalBars(_inst, _tf, opts) {
        fetchCount += 1;
        const until = opts?.untilTs ?? nowTs;
        const since = opts?.sinceTs ?? 0;
        const filtered = allBars.filter((b) => b.tsEvent >= since && b.tsEvent <= until);
        if (opts?.limit !== undefined && filtered.length > opts.limit) {
          return filtered.slice(filtered.length - opts.limit);
        }
        return filtered;
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      autoBackfillOnEmpty: true,
      initialInstruments: [SOL_PERP],
      now: () => nowTs,
    });

    const targetId = "BINANCE:SOL-USDT-PERP";
    const page1 = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1m",
      cutoffTs: nowTs,
      limitBars: 10,
      includeDerivatives: false,
    });
    expect(page1.bars).toHaveLength(10);
    expect(page1.bars[0]!.tsEvent).toBe(allBars[30]!.tsEvent);
    expect(page1.bars[9]!.tsEvent).toBe(allBars[39]!.tsEvent);

    const page2 = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1m",
      cutoffTs: nowTs,
      limitBars: 10,
      beforeTs: page1.bars[0]!.tsEvent,
      includeDerivatives: false,
    });
    expect(page2.bars).toHaveLength(10);
    expect(page2.bars[0]!.tsEvent).toBe(allBars[20]!.tsEvent);
    expect(page2.bars[9]!.tsEvent).toBe(allBars[29]!.tsEvent);

    const page3 = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1m",
      cutoffTs: nowTs,
      limitBars: 25,
      beforeTs: page2.bars[0]!.tsEvent,
      includeDerivatives: false,
    });
    expect(page3.bars).toHaveLength(20);
    expect(page3.bars[0]!.tsEvent).toBe(allBars[0]!.tsEvent);
    expect(page3.bars[19]!.tsEvent).toBe(allBars[19]!.tsEvent);

    // At genesis: first call returns empty and records genesis; second skips exchange fetch
    const fetchesBeforeGenesis = fetchCount;
    const page4 = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1m",
      cutoffTs: nowTs,
      limitBars: 10,
      beforeTs: page3.bars[0]!.tsEvent,
      includeDerivatives: false,
    });
    expect(page4.bars).toHaveLength(0);
    expect(fetchCount).toBe(fetchesBeforeGenesis + 1);

    const page5 = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1m",
      cutoffTs: nowTs,
      limitBars: 10,
      beforeTs: page3.bars[0]!.tsEvent,
      includeDerivatives: false,
    });
    expect(page5.bars).toHaveLength(0);
    expect(fetchCount).toBe(fetchesBeforeGenesis + 1);

    expect(foundation.isArchivedInstrument(targetId)).toBe(false);
    expect(foundation.getHotStats().totalHotCount).toBe(0);
    expect(foundation.getManifestPartitions()).toHaveLength(0);
    expect(await foundation.listLocalDatasets()).toEqual([]);

    await foundation.close();
  });

  it("serves archived history locally before falling back to exchange when beforeTs scrolls past local coverage", async () => {
    const dataDir = makeTempDir();
    const m1Ms = timeframeToMs("1m");
    const t0 = 1_760_000_040_000;
    const allBars = Array.from({ length: 20 }, (_, i) => {
      const ts = t0 + i * m1Ms;
      return makeClosedBar("BINANCE:SOL-USDT-PERP", "1m", ts, ts + m1Ms, String(180 + i));
    });
    const nowTs = t0 + 20 * m1Ms + 1_000;
    let exchangeHits = 0;

    const feed: MarketFeed = {
      async fetchHistoricalBars(_inst, _tf, opts) {
        exchangeHits += 1;
        const until = opts?.untilTs ?? nowTs;
        const since = opts?.sinceTs ?? 0;
        const filtered = allBars.filter((b) => b.tsEvent >= since && b.tsEvent <= until);
        return opts?.limit !== undefined ? filtered.slice(-opts.limit) : filtered;
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      autoBackfillOnEmpty: true,
      initialInstruments: [SOL_PERP],
      now: () => nowTs,
    });

    const targetId = "BINANCE:SOL-USDT-PERP";
    await foundation.promoteToArchivedDataset(targetId, "manual_ingest");
    for (const bar of allBars.slice(10)) {
      await foundation.ingestBar(bar);
    }

    // Fully covered by local HotStore -> 0 exchange fetches
    const localPage = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1m",
      cutoffTs: nowTs,
      limitBars: 5,
      beforeTs: allBars[15]!.tsEvent,
      includeDerivatives: false,
    });
    expect(localPage.bars.map((b) => b.tsEvent)).toEqual(
      allBars.slice(10, 15).map((b) => b.tsEvent),
    );
    expect(exchangeHits).toBe(0);

    // Scroll older than local earliest bar -> falls back to exchange into session cache
    const olderPage = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1m",
      cutoffTs: nowTs,
      limitBars: 5,
      beforeTs: allBars[10]!.tsEvent,
      includeDerivatives: false,
    });
    expect(olderPage.bars.map((b) => b.tsEvent)).toEqual(
      allBars.slice(5, 10).map((b) => b.tsEvent),
    );
    expect(exchangeHits).toBe(1);
    expect(foundation.listDownloadJobs()).toHaveLength(0);

    await foundation.close();
  });

  it("does not block queryPit bar loading on slow fetchHistoricalDerivatives", async () => {
    const dataDir = makeTempDir();
    const h4Ms = timeframeToMs("4h");
    const t0 = 1_760_003_200_000;
    const cutoffTs = t0 + 3 * h4Ms + 100;
    let resolveDerivs!: () => void;
    const derivGate = new Promise<void>((resolve) => {
      resolveDerivs = resolve;
    });

    const feed: MarketFeed = {
      async fetchHistoricalBars(inst, tf) {
        return [
          makeClosedBar(inst.instrumentId, tf, t0, cutoffTs, "90100"),
          makeClosedBar(inst.instrumentId, tf, t0 + h4Ms, cutoffTs, "90200"),
        ];
      },
      async fetchHistoricalDerivatives() {
        await derivGate;
        return [];
      },
      async *streamBars() {},
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      autoBackfillOnEmpty: true,
      initialInstruments: [SOL_PERP],
      now: () => cutoffTs,
    });

    const view = await foundation.queryPit({
      instrumentId: "BINANCE:SOL-USDT-PERP",
      timeframe: "4h",
      cutoffTs,
      limitBars: 50,
      includeDerivatives: true,
    });

    expect(view.bars).toHaveLength(2);
    resolveDerivs();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await foundation.close();
  });

  it("heals right-edge and internal gaps on beforeTs queries without polluting archives or repeating downtime fetches", async () => {
    const dataDir = makeTempDir();
    const m1Ms = timeframeToMs("1m");
    const t0 = 1_760_000_040_000;
    const nowTs = t0 + 20 * m1Ms;
    const targetId = "BINANCE:SOL-USDT-PERP";
    // Indices 4, 5, 10 are recoverable from exchange; indices 13, 14 are genuine downtime (missing on exchange)
    const exchangeMissingIndices = new Set([13, 14]);
    const fetchCalls: Array<{ sinceTs?: number; untilTs?: number; limit?: number }> = [];

    // Seed Viewing Cache directly (non-archived):
    // - [0, 1, 2, 3, 6, 7, 8, 9] (missing 4, 5 internally and 10 at right-edge before 11)
    // - [11, 12, 15, 16, 17, 18] (missing 13, 14 due to genuine exchange downtime)
    const seedStore = new ViewingCacheStore(dataDir);
    seedStore.appendBars(
      [0, 1, 2, 3, 6, 7, 8, 9, 11, 12, 15, 16, 17, 18].map((i) => {
        const ts = t0 + i * m1Ms;
        return makeClosedBar(targetId, "1m", ts, ts + m1Ms, String(200 + i));
      }),
    );
    seedStore.close();

    const feed: MarketFeed = {
      async fetchHistoricalBars(inst, tf, opts) {
        fetchCalls.push({ sinceTs: opts?.sinceTs, untilTs: opts?.untilTs, limit: opts?.limit });
        const start = opts?.sinceTs ?? t0;
        const end = opts?.untilTs ?? nowTs;
        const out: BarRecord[] = [];
        for (let i = 0; i < 20; i += 1) {
          if (exchangeMissingIndices.has(i)) continue;
          const ts = t0 + i * m1Ms;
          if (ts >= start && ts <= end) {
            out.push(makeClosedBar(inst.instrumentId, tf, ts, ts + m1Ms, String(200 + i)));
          }
        }
        return opts?.limit !== undefined ? out.slice(-opts.limit) : out;
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      autoBackfillOnEmpty: true,
      initialInstruments: [SOL_PERP],
      now: () => nowTs,
    });

    const healedPage = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1m",
      cutoffTs: nowTs,
      limitBars: 6,
      beforeTs: t0 + 11 * m1Ms,
      includeDerivatives: false,
    });
    // Expect contiguous [5, 6, 7, 8, 9, 10] after healing right-edge (10) and internal (4, 5) gaps
    expect(healedPage.bars.map((b) => (b.tsEvent - t0) / m1Ms)).toEqual([5, 6, 7, 8, 9, 10]);
    expect(fetchCalls).toHaveLength(2);
    // Preserves ADR-0006 isolation: session history only, never promotes or writes to HotStore/ColdStore
    expect(foundation.isArchivedInstrument(targetId)).toBe(false);
    expect(foundation.getHotStats().totalHotCount).toBe(0);
    expect(foundation.getManifestPartitions()).toHaveLength(0);
    expect(await foundation.listLocalDatasets()).toEqual([]);

    // Query window containing genuine exchange downtime [13, 14]
    fetchCalls.length = 0;
    const downtimePage1 = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1m",
      cutoffTs: nowTs,
      limitBars: 6,
      beforeTs: t0 + 19 * m1Ms,
      includeDerivatives: false,
    });
    expect(downtimePage1.bars.map((b) => (b.tsEvent - t0) / m1Ms)).toEqual([11, 12, 15, 16, 17, 18]);
    expect(fetchCalls).toHaveLength(1);

    // Repeating the same query must NOT refetch the attempted downtime gap
    const downtimePage2 = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1m",
      cutoffTs: nowTs,
      limitBars: 6,
      beforeTs: t0 + 19 * m1Ms,
      includeDerivatives: false,
    });
    expect(downtimePage2.bars.map((b) => (b.tsEvent - t0) / m1Ms)).toEqual([11, 12, 15, 16, 17, 18]);
    expect(fetchCalls).toHaveLength(1);

    await foundation.close();
  });

  it("emits onBarsBackfilled on gap heal and replays latestTick to a second subscribeRealtime subscriber", async () => {
    const dataDir = makeTempDir();
    const m1Ms = timeframeToMs("1m");
    const t0 = 1_760_000_040_000;
    const nowTs = t0 + 20 * m1Ms;
    const targetId = "BINANCE:SOL-USDT-PERP";

    let pushLiveTick!: (tick: MarketTickEvent) => void;
    let closeLiveStream!: () => void;
    const pendingTicks: MarketTickEvent[] = [];
    let liveClosed = false;

    const feed: MarketFeed = {
      async fetchHistoricalBars(inst, tf, opts) {
        const start = opts?.sinceTs ?? t0;
        const end = opts?.untilTs ?? nowTs;
        const out: BarRecord[] = [];
        for (let ts = start; ts <= end; ts += m1Ms) {
          out.push(makeClosedBar(inst.instrumentId, tf, ts, ts + m1Ms, "190"));
        }
        return out;
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars(_inst, _tf, signal) {
        while (!liveClosed && !signal?.aborted) {
          if (pendingTicks.length > 0) {
            yield pendingTicks.shift()!;
            continue;
          }
          await new Promise<void>((resolve) => {
            pushLiveTick = (tick) => {
              pendingTicks.push(tick);
              resolve();
            };
            closeLiveStream = () => {
              liveClosed = true;
              resolve();
            };
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        }
      },
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      maxGapBars: 20,
      initialInstruments: [SOL_PERP],
      now: () => nowTs,
    });

    const backfilledEvents: Array<{
      instrumentId: string;
      timeframe: Timeframe;
      bars: readonly BarRecord[];
      reason: "gap_heal" | "catchup" | "warmup";
    }> = [];
    let resolveBackfilled!: () => void;
    const backfilledDone = new Promise<void>((resolve) => {
      resolveBackfilled = resolve;
    });
    const unsubscribe = foundation.onBarsBackfilled((ev) => {
      backfilledEvents.push(ev);
      resolveBackfilled();
    });

    const iter1 = foundation.subscribeRealtime(targetId, "1m")[Symbol.asyncIterator]();
    const firstNext = iter1.next();

    // Yield closed bar at idx 10, then forming tick at idx 11
    const tick10: MarketTickEvent = {
      instrumentId: targetId,
      timeframe: "1m",
      tsEvent: t0 + 10 * m1Ms,
      tsAvailable: t0 + 11 * m1Ms,
      bar: makeClosedBar(targetId, "1m", t0 + 10 * m1Ms, t0 + 11 * m1Ms, "180"),
      isBarClosed: true,
    };
    pushLiveTick(tick10);
    expect((await firstNext).value).toEqual(tick10);

    const forming11: MarketTickEvent = {
      instrumentId: targetId,
      timeframe: "1m",
      tsEvent: t0 + 11 * m1Ms,
      tsAvailable: t0 + 11 * m1Ms + 10_000,
      bar: {
        ...makeClosedBar(targetId, "1m", t0 + 11 * m1Ms, t0 + 11 * m1Ms + 10_000, "181"),
        isClosed: false,
      },
      isBarClosed: false,
    };
    const secondNext1 = iter1.next();
    pushLiveTick(forming11);
    expect((await secondNext1).value).toEqual(forming11);

    // Join second subscriber while pump is active -> immediately receives cached forming11
    const iter2 = foundation.subscribeRealtime(targetId, "1m")[Symbol.asyncIterator]();
    const replayed = await iter2.next();
    expect(replayed.done).toBe(false);
    expect(replayed.value).toEqual(forming11);

    // Emit closed bar at idx 13 (gap at idx 11 & 12) -> triggers gap_heal & onBarsBackfilled
    const tick13: MarketTickEvent = {
      instrumentId: targetId,
      timeframe: "1m",
      tsEvent: t0 + 13 * m1Ms,
      tsAvailable: t0 + 14 * m1Ms,
      bar: makeClosedBar(targetId, "1m", t0 + 13 * m1Ms, t0 + 14 * m1Ms, "185"),
      isBarClosed: true,
    };
    const next1FromSub1 = iter1.next();
    const next1FromSub2 = iter2.next();
    pushLiveTick(tick13);
    expect((await next1FromSub1).value).toEqual(tick13);
    expect((await next1FromSub2).value).toEqual(tick13);

    await backfilledDone;
    expect(backfilledEvents).toHaveLength(1);
    expect(backfilledEvents[0]!.instrumentId).toBe(targetId);
    expect(backfilledEvents[0]!.timeframe).toBe("1m");
    expect(backfilledEvents[0]!.reason).toBe("gap_heal");
    expect(backfilledEvents[0]!.bars.map((b) => (b.tsEvent - t0) / m1Ms)).toEqual([11, 12]);

    unsubscribe();
    closeLiveStream();
    const barStatus = () => foundation.getFeedStatuses().find((s) => s.streamKey === targetId + ":1m");
    for (let i = 0; i < 20 && barStatus()?.mode === "BACKFILLING"; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    await iter1.return?.();
    expect(barStatus()?.mode).toBe("LIVE");
    await iter2.return?.();
    expect(barStatus()).toBeUndefined();
    await foundation.close();
  });

  it("preserves true tsAvailable on single-flight backfill and returns non-blank live view when ensureRecentHistory leads", async () => {
    const h2Ms = timeframeToMs("2h");
    const t0 = 1_760_000_000_000 - (1_760_000_000_000 % h2Ms);
    const cutoffTs = t0 + 10 * h2Ms + 5_000;
    const closedBars = Array.from({ length: 10 }, (_, i) => {
      const ts = t0 + i * h2Ms;
      return makeClosedBar("BINANCE:SOL-USDT-PERP", "2h", ts, cutoffTs + 50, String(180 + i));
    });
    // A bar that closes after cutoffTs must still not leak
    const futureClosedBar = makeClosedBar(
      "BINANCE:SOL-USDT-PERP",
      "2h",
      t0 + 10 * h2Ms,
      cutoffTs + 50,
      "999",
    );

    // Sub-case A: queryPit coalesces onto ensureRecentHistory while fetchHistoricalBars is pending
    {
      const dataDir = makeTempDir();
      let resolveBarsFetch!: () => void;
      const barsGate = new Promise<void>((resolve) => {
        resolveBarsFetch = resolve;
      });
      const feed: MarketFeed = {
        async fetchHistoricalBars() {
          await barsGate;
          return [...closedBars, futureClosedBar];
        },
        async fetchHistoricalDerivatives() {
          return [];
        },
        async *streamBars() {},
      };
      const foundation = new TalariaDataFoundation({
        dataDir,
        feed,
        autoBackfillOnEmpty: true,
        initialInstruments: [SOL_PERP],
        now: () => cutoffTs + 5,
      });

      const ensurePromise = foundation.ensureRecentHistory("BINANCE:SOL-USDT-PERP", "2h", 200);
      await Promise.resolve();
      const queryPromise = foundation.queryPit({
        instrumentId: "BINANCE:SOL-USDT-PERP",
        timeframe: "2h",
        cutoffTs,
        limitBars: 200,
        includeDerivatives: false,
      });
      await Promise.resolve();
      resolveBarsFetch();

      const [, view] = await Promise.all([ensurePromise, queryPromise]);
      expect(view.bars).toHaveLength(10);
      expect(view.cutoffTs).toBe(cutoffTs + 50);
      expect(view.bars.every((b) => b.tsAvailable === cutoffTs + 50)).toBe(true);
      expect(view.bars.some((b) => b.tsEvent === futureClosedBar.tsEvent)).toBe(false);

      await foundation.close();
    }

    // Sub-case B: queryPit joins after ensureRecentHistory already persisted bars at cutoffTs + 50 while awaiting derivatives
    {
      const dataDir = makeTempDir();
      let resolveDerivFetch!: () => void;
      const derivGate = new Promise<void>((resolve) => {
        resolveDerivFetch = resolve;
      });
      let barsFetchCalls = 0;
      const feed: MarketFeed = {
        async fetchHistoricalBars() {
          barsFetchCalls += 1;
          return [...closedBars, futureClosedBar];
        },
        async fetchHistoricalDerivatives() {
          await derivGate;
          return [];
        },
        async *streamBars() {},
      };
      const foundation = new TalariaDataFoundation({
        dataDir,
        feed,
        autoBackfillOnEmpty: true,
        initialInstruments: [SOL_PERP],
        now: () => cutoffTs + 5,
      });

      const ensurePromise = foundation.ensureRecentHistory("BINANCE:SOL-USDT-PERP", "2h", 200);
      // Wait until fetchHistoricalBars has finished and fetchHistoricalDerivatives is suspended
      for (let i = 0; i < 10 && barsFetchCalls === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      const queryPromise = foundation.queryPit({
        instrumentId: "BINANCE:SOL-USDT-PERP",
        timeframe: "2h",
        cutoffTs,
        limitBars: 200,
        includeDerivatives: false,
      });
      resolveDerivFetch();

      const [, view] = await Promise.all([ensurePromise, queryPromise]);
      expect(view.bars).toHaveLength(10);
      expect(view.cutoffTs).toBe(cutoffTs + 50);
      expect(view.bars.every((b) => b.tsAvailable === cutoffTs + 50)).toBe(true);
      expect(view.bars.some((b) => b.tsEvent === futureClosedBar.tsEvent)).toBe(false);

      await foundation.close();
    }
  });

  it("heals degraded Vision fallback + live WS seam gaps on standard queryPit once REST recovers", async () => {
    const dataDir = makeTempDir();
    const m1Ms = timeframeToMs("1m");
    const day0End = Date.UTC(2026, 11, 4, 23, 59, 0);
    const visionStart = Date.UTC(2026, 11, 4, 22, 14, 0);
    const wsStart = Date.UTC(2026, 11, 5, 16, 29, 0);
    const nowTs = Date.UTC(2026, 11, 5, 19, 3, 0);
    const targetId = "BINANCE:BTC-USDT-PERP";
    const btcPerp = BINANCE_EXCHANGE_MARKETS.find((m) => m.instrumentId === targetId)!;

    let restHealthy = false;
    const fetchCalls: Array<{ sinceTs?: number; untilTs?: number; limit?: number }> = [];

    const makeRangeBars = (start: number, end: number, avail: number, basePrice = 44_000): BarRecord[] => {
      const out: BarRecord[] = [];
      for (let ts = start; ts <= end; ts += m1Ms) {
        out.push(makeClosedBar(targetId, "1m", ts, avail, String(basePrice)));
      }
      return out;
    };

    const feed: MarketFeed = {
      async fetchHistoricalBars(inst, tf, opts) {
        const res = await this.fetchHistoricalBarsWithMeta!(inst, tf, opts);
        return res.bars;
      },
      async fetchHistoricalBarsWithMeta(_inst, _tf, opts) {
        fetchCalls.push({ sinceTs: opts?.sinceTs, untilTs: opts?.untilTs, limit: opts?.limit });
        if (!restHealthy) {
          // Simulate Binance Vision fallback: only yesterday's bars up to 23:59Z
          const bars = makeRangeBars(visionStart, day0End, nowTs - 1_000, 45_400);
          return {
            bars,
            coveredRanges: [{ startTs: visionStart, endTs: day0End + m1Ms }],
            degraded: true,
          };
        }
        const since = opts?.sinceTs ?? visionStart;
        const until = opts?.untilTs ?? nowTs - m1Ms;
        const bars = makeRangeBars(
          Math.max(visionStart, Math.ceil(since / m1Ms) * m1Ms),
          Math.min(nowTs - m1Ms, Math.floor(until / m1Ms) * m1Ms),
          nowTs,
          43_000,
        );
        const limited = opts?.limit !== undefined && bars.length > opts.limit ? bars.slice(-opts.limit) : bars;
        return {
          bars: limited,
          coveredRanges:
            limited.length > 0
              ? [{ startTs: Math.max(since, limited[0]!.tsEvent), endTs: Math.min(until + 1, nowTs) }]
              : [{ startTs: since, endTs: until + 1 }],
          degraded: false,
        };
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      autoBackfillOnEmpty: true,
      degradedFetchCooldownMs: 0,
      initialInstruments: [btcPerp],
      now: () => nowTs,
    });

    // 1. Seed live WS closed bars starting at 16:29Z & repeated degraded fallback queries
    const seedStore = new ViewingCacheStore(dataDir);
    seedStore.appendBars(makeRangeBars(wsStart, wsStart + m1Ms, wsStart + 2 * m1Ms, 42_400));
    seedStore.close();

    // Force a degraded fetch that only returns yesterday's Vision bars repeatedly (background SWR catchup)
    const callsBeforeDegraded = fetchCalls.length;
    const degradedView1 = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1m",
      cutoffTs: nowTs,
      limitBars: 200,
      includeDerivatives: false,
    });
    for (let i = 0; i < 40 && fetchCalls.length === callsBeforeDegraded; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const callsBeforeSecondDegraded = fetchCalls.length;
    const degradedView2 = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1m",
      cutoffTs: nowTs,
      limitBars: 200,
      includeDerivatives: false,
    });
    for (let i = 0; i < 40 && fetchCalls.length === callsBeforeSecondDegraded; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(degradedView1.bars.length).toBeLessThan(200);
    expect(degradedView2.bars.length).toBeLessThan(200);
    // Deduplicated writes: repeated Vision fallback must NOT bloat viewing_bars with 2x identical rows
    const statsWhileDegraded = foundation.getViewingCacheStats();
    expect(statsWhileDegraded.barCount).toBeLessThanOrEqual(108);

    // 2. REST recovers: standard queryPit (beforeTs === undefined) returns local SWR immediately and heals internal + tail gaps in background
    restHealthy = true;
    const healedPromise = new Promise<void>((resolve) => {
      const unsub = foundation.onBarsBackfilled((ev) => {
        if (ev.bars.some((b) => b.tsEvent === nowTs - m1Ms)) {
          unsub();
          resolve();
        }
      });
    });
    const swrView = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1m",
      cutoffTs: nowTs,
      limitBars: 200,
      includeDerivatives: false,
    });
    expect(swrView.bars.length).toBeLessThan(200);
    await healedPromise;
    await new Promise((r) => setTimeout(r, 20));

    const healedLatest = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1m",
      cutoffTs: nowTs,
      limitBars: 200,
      includeDerivatives: false,
    });
    expect(healedLatest.bars).toHaveLength(200);
    for (let i = 1; i < healedLatest.bars.length; i += 1) {
      expect(healedLatest.bars[i]!.tsEvent - healedLatest.bars[i - 1]!.tsEvent).toBe(m1Ms);
    }
    expect(healedLatest.bars[healedLatest.bars.length - 1]!.tsEvent).toBe(nowTs - m1Ms);

    // 3. Scrolling left across the former 00:00Z..16:28Z seam heals seamlessly with zero gaps
    let cursorTs = healedLatest.bars[0]!.tsEvent;
    const allCollected: BarRecord[] = [...healedLatest.bars];
    for (let page = 0; page < 4; page += 1) {
      const older = await foundation.queryPit({
        instrumentId: targetId,
        timeframe: "1m",
        cutoffTs: nowTs,
        limitBars: 300,
        beforeTs: cursorTs,
        includeDerivatives: false,
      });
      if (older.bars.length === 0) break;
      allCollected.unshift(...older.bars);
      cursorTs = older.bars[0]!.tsEvent;
    }
    const sortedUnique = Array.from(new Map(allCollected.map((b) => [b.tsEvent, b])).values()).sort(
      (a, b) => a.tsEvent - b.tsEvent,
    );
    expect(sortedUnique[0]!.tsEvent).toBe(visionStart);
    expect(sortedUnique[sortedUnique.length - 1]!.tsEvent).toBe(nowTs - m1Ms);
    for (let i = 1; i < sortedUnique.length; i += 1) {
      expect(sortedUnique[i]!.tsEvent - sortedUnique[i - 1]!.tsEvent).toBe(m1Ms);
    }

    await foundation.close();
  });

  it("migrates legacy duplicate rows, seeds coverage without bridging gaps, and heals on first queryPit", async () => {
    const dataDir = makeTempDir();
    const m1Ms = timeframeToMs("1m");
    const t0 = Date.UTC(2026, 11, 5, 10, 0, 0);
    const nowTs = t0 + 20 * m1Ms;
    const targetId = "BINANCE:SOL-USDT-PERP";

    // Simulate a legacy DB with 8x duplicate rows on [0..4], a gap [5..14], and [15..19] with no coverage table
    const seedStore = new ViewingCacheStore(dataDir);
    seedStore.close();

    const rawDb = new DatabaseSync(path.join(dataDir, "viewing_cache.sqlite"));
    rawDb.exec("DROP TABLE IF EXISTS viewing_bar_coverage;");
    const insertStmt = rawDb.prepare(`
      INSERT INTO viewing_bars (
        instrument_id, timeframe, ts_event, ts_available,
        open, high, low, close, volume, quote_volume,
        taker_buy_volume, taker_buy_quote_volume, is_closed, revision
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1)
    `);
    for (let dup = 0; dup < 8; dup += 1) {
      for (let i = 0; i < 5; i += 1) {
        const ts = t0 + i * m1Ms;
        insertStmt.run(targetId, "1m", ts, nowTs + dup, "180", "180", "180", "180", "2.5", null, null, null);
      }
    }
    for (let i = 15; i < 20; i += 1) {
      const ts = t0 + i * m1Ms;
      insertStmt.run(targetId, "1m", ts, nowTs, "185", "185", "185", "185", "2.5", null, null, null);
    }
    rawDb.close();

    // Reopening ViewingCacheStore triggers migration: 8x duplicates -> 10 distinct bars, 2 disjoint coverage ranges
    const migratedStore = new ViewingCacheStore(dataDir);
    expect(migratedStore.getStats().barCount).toBe(10);
    expect(migratedStore.getBarCoverage(targetId, "1m")).toEqual([
      { startTs: t0, endTs: t0 + 5 * m1Ms },
      { startTs: t0 + 15 * m1Ms, endTs: t0 + 20 * m1Ms },
    ]);
    migratedStore.close();

    const feed: MarketFeed = {
      async fetchHistoricalBars(inst, tf, opts) {
        const start = opts?.sinceTs ?? t0;
        const end = opts?.untilTs ?? nowTs;
        const out: BarRecord[] = [];
        for (let ts = start; ts <= end; ts += m1Ms) {
          out.push(makeClosedBar(inst.instrumentId, tf, ts, nowTs, "182"));
        }
        return out;
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      autoBackfillOnEmpty: true,
      initialInstruments: [SOL_PERP],
      now: () => nowTs,
    });

    const healedPromise = new Promise<void>((resolve) => {
      const unsub = foundation.onBarsBackfilled((ev) => {
        if (ev.bars.some((b) => b.tsEvent === t0 + 5 * m1Ms)) {
          unsub();
          resolve();
        }
      });
    });

    const swrView = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1m",
      cutoffTs: nowTs,
      limitBars: 20,
      includeDerivatives: false,
    });
    expect(swrView.bars).toHaveLength(10);

    await healedPromise;

    const view = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1m",
      cutoffTs: nowTs,
      limitBars: 20,
      includeDerivatives: false,
    });
    expect(view.bars).toHaveLength(20);
    expect(view.bars.map((b) => (b.tsEvent - t0) / m1Ms)).toEqual(
      Array.from({ length: 20 }, (_, i) => i),
    );
    await foundation.close();
  });

  it("persists genuine exchange downtime coverage across restarts with zero duplicate fetches", async () => {
    const dataDir = makeTempDir();
    const m1Ms = timeframeToMs("1m");
    const t0 = Date.UTC(2026, 11, 5, 10, 0, 0);
    const nowTs = t0 + 10 * m1Ms;
    const targetId = "BINANCE:SOL-USDT-PERP";
    const downtimeSet = new Set([4, 5, 6]);
    let fetchCount = 0;

    const makeFeed = (): MarketFeed => ({
      async fetchHistoricalBars(inst, tf, opts) {
        fetchCount += 1;
        const start = opts?.sinceTs ?? t0;
        const end = opts?.untilTs ?? nowTs - m1Ms;
        const out: BarRecord[] = [];
        for (let i = 0; i < 10; i += 1) {
          if (downtimeSet.has(i)) continue;
          const ts = t0 + i * m1Ms;
          if (ts >= start && ts <= end) {
            out.push(makeClosedBar(inst.instrumentId, tf, ts, nowTs, String(200 + i)));
          }
        }
        return out;
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
    });

    const foundation1 = new TalariaDataFoundation({
      dataDir,
      feed: makeFeed(),
      autoBackfillOnEmpty: true,
      initialInstruments: [SOL_PERP],
      now: () => nowTs,
    });
    const view1 = await foundation1.queryPit({
      instrumentId: targetId,
      timeframe: "1m",
      cutoffTs: nowTs,
      limitBars: 10,
      includeDerivatives: false,
    });
    expect(view1.bars.map((b) => (b.tsEvent - t0) / m1Ms)).toEqual([0, 1, 2, 3, 7, 8, 9]);
    expect(fetchCount).toBe(1);
    await foundation1.close();

    // Reopen a brand new DataFoundation instance against the same disk store -> 0 fetches for [4, 5, 6]
    fetchCount = 0;
    const foundation2 = new TalariaDataFoundation({
      dataDir,
      feed: makeFeed(),
      autoBackfillOnEmpty: true,
      initialInstruments: [SOL_PERP],
      now: () => nowTs,
    });
    const view2 = await foundation2.queryPit({
      instrumentId: targetId,
      timeframe: "1m",
      cutoffTs: nowTs,
      limitBars: 10,
      includeDerivatives: false,
    });
    expect(view2.bars.map((b) => (b.tsEvent - t0) / m1Ms)).toEqual([0, 1, 2, 3, 7, 8, 9]);
    expect(fetchCount).toBe(0);
    await foundation2.close();
  });

  it("clips coverage intervals upon bar eviction and preserves bitemporal revisions while deduping repeats", () => {
    const dataDir = makeTempDir();
    const store = new ViewingCacheStore(dataDir, { maxBarsPerInstrument: 5 });
    const m1Ms = timeframeToMs("1m");
    const t0 = Date.UTC(2026, 11, 5, 10, 0, 0);
    const id = "BINANCE:SOL-USDT-PERP";

    const bar0 = makeClosedBar(id, "1m", t0, t0 + 100_000, "100");
    store.appendBar(bar0);
    // Identical payload with earlier tsAvailable updates ts_available in place without adding a row
    store.appendBar({ ...bar0, tsAvailable: t0 + 60_000 });
    expect(store.getStats().barCount).toBe(1);
    expect(store.readBarsForQuery(id, "1m", t0 + 70_000)).toHaveLength(1);

    // Different OHLCV payload creates a genuine bitemporal Revision row
    store.appendBar({ ...bar0, tsAvailable: t0 + 120_000, close: assertDecimalStr("101"), revision: 2 });
    expect(store.getStats().barCount).toBe(2);

    // Append 5 newer bars -> maxBarsPerInstrument=5 distinct timestamps evicts t0, clipping coverage to >= t0 + m1Ms
    for (let i = 1; i <= 5; i += 1) {
      const ts = t0 + i * m1Ms;
      store.appendBar(makeClosedBar(id, "1m", ts, ts + m1Ms, String(100 + i)));
    }
    expect(store.getBarCoverage(id, "1m")).toEqual([
      { startTs: t0 + m1Ms, endTs: t0 + 6 * m1Ms },
    ]);
    expect(store.readBarsForQuery(id, "1m", t0 + 10 * m1Ms).map((r) => r.bar.tsEvent)).toEqual([
      t0 + m1Ms,
      t0 + 2 * m1Ms,
      t0 + 3 * m1Ms,
      t0 + 4 * m1Ms,
      t0 + 5 * m1Ms,
    ]);
    store.close();
  });

  it("emits onBarsBackfilled with reason catchup when ensureRecentHistory fills Viewing Cache", async () => {
    const dataDir = makeTempDir();
    const h1Ms = timeframeToMs("1h");
    const t0 = Date.UTC(2026, 11, 6, 11, 0, 0);
    const t1 = t0 + h1Ms;
    const t2 = t0 + 2 * h1Ms;
    const nowTs = t0 + 3 * h1Ms + 10_000;
    const targetId = "BINANCE:SOL-USDT-PERP";
    const fetchedBars = [
      makeClosedBar(targetId, "1h", t0, nowTs, "100"),
      makeClosedBar(targetId, "1h", t1, nowTs, "101"),
      makeClosedBar(targetId, "1h", t2, nowTs, "102"),
    ];

    const feed: MarketFeed = {
      async fetchHistoricalBars() {
        return fetchedBars;
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      autoBackfillOnEmpty: true,
      initialInstruments: [SOL_PERP],
      now: () => nowTs,
    });

    const backfilledEvents: Array<{
      readonly instrumentId: string;
      readonly timeframe: string;
      readonly reason: string;
      readonly tsList: number[];
    }> = [];
    const unsub = foundation.onBarsBackfilled((ev) => {
      backfilledEvents.push({
        instrumentId: ev.instrumentId,
        timeframe: ev.timeframe,
        reason: ev.reason,
        tsList: ev.bars.map((b) => b.tsEvent),
      });
    });

    await foundation.ensureRecentHistory(targetId, "1h", 10);
    unsub();

    expect(backfilledEvents).toEqual([
      {
        instrumentId: targetId,
        timeframe: "1h",
        reason: "catchup",
        tsList: [t0, t1, t2],
      },
    ]);

    await foundation.close();
  });

  it("triggers derivative warmup even when Viewing Cache has a live tick, keeps >7d in session history, maps 1m/1w granularity, and warms beforeTs history", async () => {
    const dataDir = makeTempDir();
    const h4Ms = timeframeToMs("4h");
    const dayMs = 86_400_000;
    const nowTs = Date.UTC(2026, 11, 7, 12, 5, 0);
    const targetId = "BINANCE:SOL-USDT-PERP";
    const latestBarTs = Date.UTC(2026, 11, 7, 8, 0, 0);

    // 220 bars of 4h (~36.7 days) so the oldest bars fall beyond the initial 29-day warmup window
    const all4hBars: BarRecord[] = [];
    for (let i = 220; i >= 1; i -= 1) {
      const ts = latestBarTs - i * h4Ms;
      all4hBars.push(makeClosedBar(targetId, "4h", ts, ts + h4Ms, String(100 + (220 - i))));
    }
    all4hBars.push(makeClosedBar(targetId, "4h", latestBarTs, latestBarTs + h4Ms, "320"));

    const m1Ms = timeframeToMs("1m");
    const m1Bars: BarRecord[] = [
      makeClosedBar(targetId, "1m", nowTs - 10 * m1Ms, nowTs - 9 * m1Ms, "220"),
    ];
    const w1Ms = timeframeToMs("1w");
    const w1Bars: BarRecord[] = [
      makeClosedBar(targetId, "1w", Date.UTC(2026, 10, 30, 0, 0, 0), Date.UTC(2026, 11, 7, 0, 0, 0), "220"),
    ];

    const derivCalls: Array<{
      readonly sinceTs?: number;
      readonly untilTs?: number;
      readonly granularity?: string;
    }> = [];

    const makeDerivPair = (ts: number, gran: string, oiVal: string): DerivativeRecord[] => [
      {
        instrumentId: targetId,
        kind: "open_interest_value",
        granularity: gran,
        tsEvent: ts,
        tsAvailable: nowTs,
        value: assertDecimalStr(oiVal),
      },
      {
        instrumentId: targetId,
        kind: "mark_price",
        granularity: gran,
        tsEvent: ts,
        tsAvailable: nowTs,
        value: assertDecimalStr("220"),
      },
    ];

    const feed: MarketFeed = {
      async fetchHistoricalBars(_inst, tf, opts) {
        if (tf === "1m") return m1Bars;
        if (tf === "1w") return w1Bars;
        return all4hBars.filter(
          (b) =>
            (opts?.sinceTs === undefined || b.tsEvent >= opts.sinceTs) &&
            (opts?.untilTs === undefined || b.tsEvent <= opts.untilTs),
        );
      },
      async fetchHistoricalDerivatives(_inst, _kinds, opts) {
        derivCalls.push({
          sinceTs: opts?.sinceTs,
          untilTs: opts?.untilTs,
          granularity: opts?.granularity,
        });
        const gran = opts?.granularity ?? "4h";
        const since = opts?.sinceTs ?? nowTs - dayMs;
        const until = opts?.untilTs ?? nowTs;
        return [
          ...makeDerivPair(since, gran, "500000000"),
          ...makeDerivPair(Math.min(until, since + h4Ms), gran, "510000000"),
        ];
      },
      async *streamDerivatives() {
        yield {
          instrumentId: targetId,
          kind: "open_interest_value",
          tsEvent: nowTs - 60_000,
          tsAvailable: nowTs - 59_000,
          value: assertDecimalStr("520000000"),
        };
      },
      async *streamBars() {},
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      autoBackfillOnEmpty: true,
      initialInstruments: [SOL_PERP],
      now: () => nowTs,
    });

    // Seed 1 live derivative tick via subscribeDerivatives into Viewing Cache (simulating live stream writing 1 point before history warmup)
    const liveAc = new AbortController();
    for await (const _tick of foundation.subscribeDerivatives(
      targetId,
      ["open_interest_value"],
      liveAc.signal,
    )) {
      liveAc.abort();
      break;
    }

    const backfilled: Array<{
      readonly reason: string;
      readonly count: number;
      readonly minTs: number;
    }> = [];
    const unsub = foundation.onDerivativesBackfilled((ev) => {
      backfilled.push({
        reason: ev.reason,
        count: ev.derivatives.length,
        minTs: Math.min(...ev.derivatives.map((d) => d.tsEvent)),
      });
    });

    // 1. Initial 4h query must still schedule warmup despite the 1 live tick, and keep >7d in session history
    await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "4h",
      cutoffTs: nowTs,
      limitBars: 90,
      includeDerivatives: true,
    });

    await new Promise((r) => setTimeout(r, 40));

    expect(derivCalls.some((c) => c.granularity === "4h")).toBe(true);
    expect(backfilled.some((b) => b.reason === "warmup" && b.count >= 2)).toBe(true);

    // Re-querying 4h should return the warmed >7d historical derivatives from sessionHistoryDerivatives
    const viewAfterWarmup = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "4h",
      cutoffTs: nowTs,
      limitBars: 90,
      includeDerivatives: true,
    });
    const oiRecords = viewAfterWarmup.derivatives.filter(
      (d) => d.kind === "open_interest_value",
    );
    expect(oiRecords.some((d) => d.tsEvent < nowTs - 7 * dayMs)).toBe(true);
    // Viewing Cache must NOT promote the unarchived instrument
    expect(foundation.isArchivedInstrument(targetId)).toBe(false);

    // 2. Unsupported stats timeframes (1m -> 5m, 1w -> 1d) map warmup granularity properly
    await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1m",
      cutoffTs: nowTs,
      limitBars: 10,
      includeDerivatives: true,
    });
    await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1w",
      cutoffTs: nowTs,
      limitBars: 10,
      includeDerivatives: true,
    });
    await new Promise((r) => setTimeout(r, 40));

    expect(derivCalls.some((c) => c.granularity === "5m")).toBe(true);
    expect(derivCalls.some((c) => c.granularity === "1d")).toBe(true);

    // 3. beforeTs pagination past the initial 29d warmup warms older range derivatives into session history & emits reason="history"
    const beforeCursorTs = latestBarTs - 29 * dayMs;
    await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "4h",
      cutoffTs: nowTs,
      limitBars: 40,
      beforeTs: beforeCursorTs,
      includeDerivatives: true,
    });
    await new Promise((r) => setTimeout(r, 40));

    expect(backfilled.some((b) => b.reason === "history")).toBe(true);
    const olderPage = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "4h",
      cutoffTs: nowTs,
      limitBars: 40,
      beforeTs: beforeCursorTs,
      includeDerivatives: true,
    });
    expect(olderPage.derivatives.some((d) => d.tsEvent < beforeCursorTs)).toBe(true);

    unsub();
    await foundation.close();
  });

  it("backfills deep range presets (>1,000 bars and >7d/220-bar retention) via sessionHistoryBars while keeping viewing_cache.sqlite bounded", async () => {
    const dataDir = makeTempDir();
    const m1Ms = timeframeToMs("1m");
    const h1Ms = timeframeToMs("1h");
    const d1Ms = timeframeToMs("1d");
    const w1Ms = timeframeToMs("1w");
    const tNow = Date.UTC(2026, 11, 5, 0, 0, 0);
    const targetId = "BINANCE:SOL-USDT-PERP";

    const makeSeries = (tf: Timeframe, stepMs: number, count: number): BarRecord[] =>
      Array.from({ length: count }, (_, i) => {
        const ts = tNow - (count - i) * stepMs;
        return makeClosedBar(targetId, tf, ts, ts + stepMs, String(100 + (i % 50)));
      });

    const barsByTf = new Map<Timeframe, readonly BarRecord[]>([
      ["1m", makeSeries("1m", m1Ms, 1_600)],
      ["1h", makeSeries("1h", h1Ms, 2_300)],
      ["1d", makeSeries("1d", d1Ms, 420)],
      ["1w", makeSeries("1w", w1Ms, 320)],
    ]);

    const feed: MarketFeed = {
      async fetchHistoricalBars(inst, tf, opts) {
        const source = (barsByTf.get(tf) ?? []).filter(
          (b) =>
            b.instrumentId === inst.instrumentId &&
            (opts?.sinceTs === undefined || b.tsEvent >= opts.sinceTs) &&
            (opts?.untilTs === undefined || b.tsEvent <= opts.untilTs),
        );
        return opts?.limit !== undefined && source.length > opts.limit
          ? source.slice(source.length - opts.limit)
          : source;
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      autoBackfillOnEmpty: true,
      initialInstruments: [SOL_PERP],
      now: () => tNow + 1_000,
    });

    const view1d = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1m",
      cutoffTs: tNow + 1_000,
      limitBars: 1_500,
      includeDerivatives: false,
    });
    expect(view1d.bars).toHaveLength(1_500);

    const view3m = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1h",
      cutoffTs: tNow + 1_000,
      limitBars: 2_200,
      includeDerivatives: false,
    });
    expect(view3m.bars).toHaveLength(2_200);

    const view1y = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1d",
      cutoffTs: tNow + 1_000,
      limitBars: 400,
      includeDerivatives: false,
    });
    expect(view1y.bars).toHaveLength(400);

    const view5y = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1w",
      cutoffTs: tNow + 1_000,
      limitBars: 300,
      includeDerivatives: false,
    });
    expect(view5y.bars).toHaveLength(300);

    // Disk ViewingCache remains strictly bounded per ADR-0006
    expect(foundation.isArchivedInstrument(targetId)).toBe(false);
    expect(foundation.getHotStats().totalHotCount).toBe(0);
    const vcDb = new DatabaseSync(path.join(dataDir, "viewing_cache.sqlite"));
    const count1m = vcDb
      .prepare("SELECT COUNT(*) AS cnt FROM viewing_bars WHERE instrument_id = ? AND timeframe = '1m'")
      .get(targetId) as { cnt: number };
    const count1h = vcDb
      .prepare("SELECT COUNT(*) AS cnt FROM viewing_bars WHERE instrument_id = ? AND timeframe = '1h'")
      .get(targetId) as { cnt: number };
    const count1d = vcDb
      .prepare("SELECT COUNT(*) AS cnt FROM viewing_bars WHERE instrument_id = ? AND timeframe = '1d'")
      .get(targetId) as { cnt: number };
    const count1w = vcDb
      .prepare("SELECT COUNT(*) AS cnt FROM viewing_bars WHERE instrument_id = ? AND timeframe = '1w'")
      .get(targetId) as { cnt: number };
    vcDb.close();
    expect(count1m.cnt).toBeLessThanOrEqual(1_000);
    expect(count1h.cnt).toBeLessThanOrEqual(315);
    expect(count1d.cnt).toBeLessThanOrEqual(315);
    expect(count1w.cnt).toBeLessThanOrEqual(315);

    await foundation.close();
  });

  it("walks >1,000 bars backward on deep beforeTs queries and stops cleanly at genesis", async () => {
    const dataDir = makeTempDir();
    const w1Ms = timeframeToMs("1w");
    const tNow = Date.UTC(2026, 11, 5, 0, 0, 0);
    const targetId = "BINANCE:SOL-USDT-PERP";
    const totalBars = 1_450;
    const allBars = Array.from({ length: totalBars }, (_, i) => {
      const ts = tNow - (totalBars - i) * w1Ms;
      return makeClosedBar(targetId, "1w", ts, ts + w1Ms, String(200 + i));
    });

    const feed: MarketFeed = {
      async fetchHistoricalBars(inst, tf, opts) {
        const filtered = allBars.filter(
          (b) =>
            b.instrumentId === inst.instrumentId &&
            b.timeframe === tf &&
            (opts?.sinceTs === undefined || b.tsEvent >= opts.sinceTs) &&
            (opts?.untilTs === undefined || b.tsEvent <= opts.untilTs),
        );
        return opts?.limit !== undefined && filtered.length > opts.limit
          ? filtered.slice(filtered.length - opts.limit)
          : filtered;
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      autoBackfillOnEmpty: true,
      initialInstruments: [SOL_PERP],
      now: () => tNow + 1_000,
    });

    // Seed initial 5Y window (300 bars)
    const initial = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1w",
      cutoffTs: tNow + 1_000,
      limitBars: 300,
      includeDerivatives: false,
    });
    expect(initial.bars).toHaveLength(300);

    // Fetch ALL remaining history older than initial[0] with limitBars=2500
    const older = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1w",
      cutoffTs: tNow + 1_000,
      limitBars: 2_500,
      beforeTs: initial.bars[0]!.tsEvent,
      includeDerivatives: false,
    });
    expect(older.bars).toHaveLength(1_150);
    expect(older.bars[0]!.tsEvent).toBe(allBars[0]!.tsEvent);

    await foundation.close();
  });

  // Provenance: Ticket 01 (Viewing Cache SWR + Tail Cooldown) | Scale: medium | Kind: spec
  it("returns Viewing Cache bars immediately via SWR, pushes tail catchup via onBarsBackfilled, and applies tail cooldown across bar rollovers", async () => {
    const dataDir = makeTempDir();
    const m1Ms = timeframeToMs("1m");
    const t0 = Date.UTC(2026, 11, 8, 10, 0, 0);
    let clockTs = t0 + 3 * m1Ms + 50_000;
    const targetId = "BINANCE:SOL-USDT-PERP";

    const seedStore = new ViewingCacheStore(dataDir);
    seedStore.appendBars([
      makeClosedBar(targetId, "1m", t0, t0 + m1Ms, "180"),
      makeClosedBar(targetId, "1m", t0 + m1Ms, t0 + 2 * m1Ms, "181"),
    ]);
    seedStore.close();

    let releaseBlockedFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseBlockedFetch = resolve;
    });
    let fetchCalls = 0;
    let shouldFail = false;

    const feed: MarketFeed = {
      async fetchHistoricalBars(inst, tf, opts) {
        fetchCalls += 1;
        if (fetchCalls === 1) {
          await gate;
        }
        if (shouldFail) {
          throw new Error("Simulated REST failure");
        }
        const since = opts?.sinceTs ?? t0;
        const until = opts?.untilTs ?? clockTs;
        const out: BarRecord[] = [];
        for (let ts = Math.ceil(since / m1Ms) * m1Ms; ts <= until; ts += m1Ms) {
          out.push(makeClosedBar(inst.instrumentId, tf, ts, clockTs, "182"));
        }
        return out;
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      autoBackfillOnEmpty: true,
      degradedFetchCooldownMs: 30_000,
      initialInstruments: [SOL_PERP],
      now: () => clockTs,
    });

    const backfilled: Array<{ reason: string; tsList: number[] }> = [];
    const unsub = foundation.onBarsBackfilled((ev) => {
      backfilled.push({ reason: ev.reason, tsList: ev.bars.map((b) => b.tsEvent) });
    });

    // 1. Immediate SWR return with 2 cached bars while upstream REST blocks
    const tStart = Date.now();
    const swrView = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1m",
      cutoffTs: clockTs,
      limitBars: 100,
      includeDerivatives: false,
    });
    expect(Date.now() - tStart).toBeLessThan(500);
    expect(swrView.bars.map((b) => b.tsEvent)).toEqual([t0, t0 + m1Ms]);

    // Unblock background catchup -> fills t0 + 2m and emits catchup event
    releaseBlockedFetch();
    for (
      let i = 0;
      i < 40 && !backfilled.some((ev) => ev.reason === "catchup" && ev.tsList.includes(t0 + 2 * m1Ms));
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(
      backfilled.some((ev) => ev.reason === "catchup" && ev.tsList.includes(t0 + 2 * m1Ms)),
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 20));

    // 2. Advance 2 minutes while upstream fails -> marks tail cooldown even if 1m boundary rolls over
    shouldFail = true;
    clockTs += 2 * m1Ms;
    const callsBeforeFail = fetchCalls;
    const staleWhileError = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1m",
      cutoffTs: clockTs,
      limitBars: 100,
      includeDerivatives: false,
    });
    expect(staleWhileError.bars).toHaveLength(100);
    for (let i = 0; i < 40 && fetchCalls === callsBeforeFail; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(fetchCalls).toBe(callsBeforeFail + 1);

    // Advance 20s across next minute rollover within 30s cooldown -> must NOT re-fetch
    clockTs += 20_000;
    const staleDuringCooldown = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1m",
      cutoffTs: clockTs,
      limitBars: 100,
      includeDerivatives: false,
    });
    expect(staleDuringCooldown.bars).toHaveLength(100);
    await new Promise((r) => setTimeout(r, 25));
    expect(fetchCalls).toBe(callsBeforeFail + 1);
    expect(foundation.isArchivedInstrument(targetId)).toBe(false);

    unsub();
    await foundation.close();
  });

  it("does not trigger phantom exchange fetches on inclusive beforeTs = bar.tsEvent + 1 when archived history satisfies limitBars, and fetches only missing right-edge bar", async () => {
    const dataDir = makeTempDir();
    const h1Ms = timeframeToMs("1h");
    const t0 = Math.floor(1_760_000_000_000 / h1Ms) * h1Ms;
    const allBars = Array.from({ length: 30 }, (_, i) => {
      const ts = t0 + i * h1Ms;
      return makeClosedBar("BINANCE:SOL-USDT-PERP", "1h", ts, ts + h1Ms, String(180 + i));
    });
    const nowTs = t0 + 30 * h1Ms + 1_000;
    const fetchCalls: Array<{ sinceTs?: number; untilTs?: number; limit?: number }> = [];

    const feed: MarketFeed = {
      async fetchHistoricalBars(_inst, _tf, opts) {
        fetchCalls.push({ sinceTs: opts?.sinceTs, untilTs: opts?.untilTs, limit: opts?.limit });
        const since = opts?.sinceTs ?? 0;
        const until = opts?.untilTs ?? nowTs;
        const filtered = allBars.filter((b) => b.tsEvent >= since && b.tsEvent <= until);
        return opts?.limit !== undefined ? filtered.slice(-opts.limit) : filtered;
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      autoBackfillOnEmpty: true,
      initialInstruments: [SOL_PERP],
      now: () => nowTs,
    });

    const targetId = "BINANCE:SOL-USDT-PERP";
    await foundation.promoteToArchivedDataset(targetId, "manual_ingest");
    for (const bar of allBars.slice(0, 28)) {
      await foundation.ingestBar(bar);
    }

    // 1. Fully covered inclusive beforeTs = bar[25].tsEvent + 1 -> 0 exchange calls
    const coveredPage = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1h",
      cutoffTs: nowTs,
      limitBars: 10,
      beforeTs: allBars[25]!.tsEvent + 1,
      includeDerivatives: false,
    });
    expect(coveredPage.bars.map((b) => b.tsEvent)).toEqual(
      allBars.slice(16, 26).map((b) => b.tsEvent),
    );
    expect(fetchCalls).toHaveLength(0);

    // 2. Missing only right-edge bar[28] when querying beforeTs = bar[28].tsEvent + 1
    // Must fetch only [bar[28].tsEvent, bar[29].tsEvent), with no phantom left-edge bar fetch
    const missingEdgePage = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1h",
      cutoffTs: nowTs,
      limitBars: 10,
      beforeTs: allBars[28]!.tsEvent + 1,
      includeDerivatives: false,
    });
    expect(missingEdgePage.bars.map((b) => b.tsEvent)).toEqual(
      allBars.slice(19, 29).map((b) => b.tsEvent),
    );
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.sinceTs).toBe(allBars[28]!.tsEvent);
    expect(fetchCalls[0]!.untilTs).toBe(allBars[29]!.tsEvent - 1);

    await foundation.close();
  });

  it("uses manifestStore bar coverage to avoid repeating verified exchange downtime fetches on archived queryPit(beforeTs)", async () => {
    const dataDir = makeTempDir();
    const h1Ms = timeframeToMs("1h");
    const t0 = Math.floor(1_760_000_000_000 / h1Ms) * h1Ms;
    const downtimeIndices = new Set([12, 13]);
    const allBars: BarRecord[] = [];
    for (let i = 0; i < 20; i += 1) {
      if (downtimeIndices.has(i)) continue;
      const ts = t0 + i * h1Ms;
      allBars.push(makeClosedBar("BINANCE:SOL-USDT-PERP", "1h", ts, ts + h1Ms, String(180 + i)));
    }
    const nowTs = t0 + 20 * h1Ms + 1_000;
    const fetchCalls: Array<{ sinceTs?: number; untilTs?: number }> = [];

    const feed: MarketFeed = {
      async fetchHistoricalBars(_inst, _tf, opts) {
        fetchCalls.push({ sinceTs: opts?.sinceTs, untilTs: opts?.untilTs });
        const since = opts?.sinceTs ?? 0;
        const until = opts?.untilTs ?? nowTs;
        return allBars.filter((b) => b.tsEvent >= since && b.tsEvent <= until);
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      autoBackfillOnEmpty: true,
      initialInstruments: [SOL_PERP],
      now: () => nowTs,
    });

    const targetId = "BINANCE:SOL-USDT-PERP";
    await foundation.promoteToArchivedDataset(targetId, "manual_ingest");
    await foundation.backfill({
      instrumentId: targetId,
      timeframe: "1h",
      sinceTs: t0,
      untilTs: t0 + 20 * h1Ms - 1,
    });
    expect(fetchCalls).toHaveLength(1);
    fetchCalls.length = 0;

    // Query 8 bars across the verified downtime window [12, 13] -> 0 redundant exchange calls
    const page = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1h",
      cutoffTs: nowTs,
      limitBars: 8,
      beforeTs: t0 + 18 * h1Ms + 1,
      includeDerivatives: false,
    });
    expect(page.bars.map((b) => (b.tsEvent - t0) / h1Ms)).toEqual([
      9, 10, 11, 14, 15, 16, 17, 18,
    ]);
    expect(fetchCalls).toHaveLength(0);

    await foundation.close();
  });

  it("serves in-memory synthesized forming ticks on queryPit({ includeLiveFormingBar: true }) without persisting unclosed bars", async () => {
    const m15Ms = timeframeToMs("15m");
    const t0 = 1_760_000_400_000 - (1_760_000_400_000 % m15Ms);
    const t1 = t0 + m15Ms;
    const nowTs = t1 + 5_000;
    const targetId = "BINANCE:BTC-USDT-PERP";
    const df = new TalariaDataFoundation({
      dataDir: makeTempDir(),
      feed: {
        async fetchHistoricalBars() { return []; },
        async fetchHistoricalDerivatives() { return []; },
        async *streamBars() {},
      },
      autoBackfillOnEmpty: false,
      now: () => nowTs,
    });
    df.ingestSynthesizedClosedBar(makeClosedBar(targetId, "15m", t0, t0 + m15Ms, "95000"));
    df.recordSynthesizedFormingTick({
      instrumentId: targetId,
      timeframe: "15m",
      tsEvent: t1,
      tsAvailable: nowTs,
      bar: { ...makeClosedBar(targetId, "15m", t1, nowTs, "95125.5"), isClosed: false },
      isBarClosed: false,
    });

    const strictView = await df.queryPit({
      instrumentId: targetId,
      timeframe: "15m",
      cutoffTs: nowTs,
      limitBars: 10,
      strictCutoff: true,
      includeLiveFormingBar: true,
      includeDerivatives: false,
    });
    expect(strictView.bars).toHaveLength(1);
    expect(strictView.bars[0]?.tsEvent).toBe(t0);

    const liveView = await df.queryPit({
      instrumentId: targetId,
      timeframe: "15m",
      cutoffTs: nowTs,
      limitBars: 10,
      includeLiveFormingBar: true,
      includeDerivatives: false,
    });
    expect(liveView.bars.map((b) => [b.tsEvent, b.close, b.isClosed])).toEqual([
      [t0, "95000", true],
      [t1, "95125.5", false],
    ]);

    expect(df.getViewingCacheStats().barCount).toBe(1);
    expect(df.getHotStats().hotBarCount).toBe(0);

    // Authoritative synthesized closed bar replaces the forming preview
    df.ingestSynthesizedClosedBar(makeClosedBar(targetId, "15m", t1, t1 + m15Ms, "95200"));
    const settledView = await df.queryPit({
      instrumentId: targetId,
      timeframe: "15m",
      cutoffTs: t1 + m15Ms,
      limitBars: 10,
      includeLiveFormingBar: true,
      includeDerivatives: false,
    });
    expect(settledView.bars.map((b) => [b.tsEvent, b.close, b.isClosed])).toEqual([
      [t0, "95000", true],
      [t1, "95200", true],
    ]);

    await df.close();
  });
});
