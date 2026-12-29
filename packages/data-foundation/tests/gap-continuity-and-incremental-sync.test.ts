/**
 * Tests for gap continuity (queryPit forward catch-up, >maxGapBars auto-bridging),
 * DownloadManager incremental preset & overlap deduplication, listLocalDatasets,
 * and multi-timeframe syncLocalDatasets.
 * Scale: medium | Kind: spec
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type MarketTickEvent,
  type Timeframe,
} from "@talaria/types";
import {
  BINANCE_EXCHANGE_MARKETS,
  CcxtOkxFeed,
  FixtureMarketFeed,
  TalariaDataFoundation,
  timeframeToMs,
  type HistoricalBarsFetchResult,
  type MarketFeed,
  type OkxFetchLike,
} from "../src/index.js";
import { ExchangeAccessBlockedError, RateLimitCooldownError } from "../src/health-probes.js";

function createManualTickStream() {
  let resolveReady!: () => void;
  let streamStarted = false;
  let ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  let pushTick!: (tick: MarketTickEvent) => void;
  let failStream!: (err: Error) => void;
  let attemptCount = 0;

  const streamBars: MarketFeed["streamBars"] = async function* (_inst, _tf, signal) {
    attemptCount += 1;
    const queue: MarketTickEvent[] = [];
    let pendingErr: Error | null = null;
    let wake: (() => void) | null = null;
    pushTick = (tick) => {
      queue.push(tick);
      wake?.();
      wake = null;
    };
    failStream = (err) => {
      pendingErr = err;
      wake?.();
      wake = null;
    };
    const onAbort = () => {
      wake?.();
      wake = null;
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (!streamStarted) {
      streamStarted = true;
      resolveReady();
    } else {
      resolveReady();
    }
    try {
      while (!signal?.aborted) {
        while (queue.length > 0) {
          yield queue.shift()!;
        }
        if (pendingErr) {
          throw pendingErr;
        }
        if (signal?.aborted) break;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  };

  return {
    streamBars,
    get ready() {
      return ready;
    },
    resetReady() {
      ready = new Promise<void>((resolve) => {
        resolveReady = resolve;
      });
    },
    get attemptCount() {
      return attemptCount;
    },
    push(tick: MarketTickEvent) {
      pushTick(tick);
    },
    fail(err: Error) {
      failStream(err);
    },
  };
}

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-df-gap-sync-"));
  tempDirs.push(dir);
  return dir;
}

function makeBar(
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
    volume: assertDecimalStr("1.5"),
    isClosed: true,
  };
}

function makeRangeFeed(
  barsByTf: ReadonlyMap<Timeframe, readonly BarRecord[]>,
  nowRef: () => number,
  options?: {
    readonly streamEvents?: readonly MarketTickEvent[];
  },
): MarketFeed {
  return {
    async fetchHistoricalBars(inst, tf, opts) {
      const source = (barsByTf.get(tf) ?? []).filter(
        (b) =>
          b.instrumentId === inst.instrumentId &&
          b.timeframe === tf &&
          b.isClosed &&
          (opts?.sinceTs === undefined || b.tsEvent >= opts.sinceTs) &&
          (opts?.untilTs === undefined || b.tsEvent <= opts.untilTs),
      );
      const sorted = [...source].sort((a, b) => a.tsEvent - b.tsEvent);
      const mapped = sorted.map((b) => ({ ...b, tsAvailable: nowRef() }));
      if (opts?.limit !== undefined && mapped.length > opts.limit) {
        return mapped.slice(mapped.length - opts.limit);
      }
      return mapped;
    },
    async fetchHistoricalDerivatives(inst, kinds, opts) {
      if (inst.contractType === "spot") {
        return [];
      }
      return kinds.slice(0, 1).map((kind) => ({
        instrumentId: inst.instrumentId,
        kind,
        tsEvent: opts?.untilTs ?? nowRef(),
        tsAvailable: nowRef(),
        value: assertDecimalStr("0.0001"),
      }));
    },
    async *streamBars() {
      for (const ev of options?.streamEvents ?? []) {
        yield ev;
      }
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Gap Continuity & Incremental Dataset Sync", () => {
  it("queryPit catches up >200 bars (600 bars) with limitBars=50 leaving zero sandwich gap", async () => {
    const dataDir = makeTempDir();
    const tfMs = timeframeToMs("1m");
    const t0 = 1_760_000_040_000;
    const instrumentId = "OKX:BTC-USDT-PERP";
    const allBars: BarRecord[] = [];
    for (let i = 0; i <= 600; i += 1) {
      const ts = t0 + i * tfMs;
      allBars.push(makeBar(instrumentId, "1m", ts, ts + tfMs, String(90_000 + i)));
    }
    const cutoffTs = t0 + 601 * tfMs;
    const feed = makeRangeFeed(new Map([["1m", allBars]]), () => cutoffTs);

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      autoBackfillOnEmpty: true,
      maxGapBars: 5_000,
      now: () => cutoffTs,
    });

    await foundation.ingestBar(allBars[0]!);

    const catchupPromise = new Promise<number[]>((resolve) => {
      const unsub = foundation.onBarsBackfilled((ev) => {
        if (ev.reason === "catchup") {
          unsub();
          resolve(ev.bars.map((b) => b.tsEvent));
        }
      });
    });

    const swrView = await foundation.queryPit({
      instrumentId,
      timeframe: "1m",
      cutoffTs,
      limitBars: 50,
      includeDerivatives: false,
    });
    // SWR returns the local 1 bar immediately while catching up 600 bars asynchronously
    expect(swrView.bars).toHaveLength(1);
    expect(swrView.bars[0]!.tsEvent).toBe(t0);

    const caughtUpTs = await catchupPromise;
    expect(caughtUpTs).toHaveLength(600);

    const view = await foundation.queryPit({
      instrumentId,
      timeframe: "1m",
      cutoffTs,
      limitBars: 50,
      includeDerivatives: false,
    });
    expect(view.bars).toHaveLength(50);
    expect(view.bars[0]!.tsEvent).toBe(t0 + 551 * tfMs);
    expect(view.bars[49]!.tsEvent).toBe(t0 + 600 * tfMs);

    // Full range query must have ALL 601 contiguous bars (zero sandwich gap!)
    const fullView = await foundation.queryPit({
      instrumentId,
      timeframe: "1m",
      cutoffTs,
      limitBars: 1_000,
      includeDerivatives: false,
    });
    expect(fullView.bars).toHaveLength(601);
    for (let i = 0; i <= 600; i += 1) {
      expect(fullView.bars[i]!.tsEvent).toBe(t0 + i * tfMs);
    }

    const datasets = await foundation.listLocalDatasets();
    expect(datasets).toHaveLength(1);
    expect(datasets[0]!.hasGaps).toBe(false);
    expect(datasets[0]!.timeframes[0]!.barCount).toBe(601);

    await foundation.close();
  });

  it("ensureRecentHistory bridges >maxGapBars gap via immediate recent fill + background incremental job", async () => {
    const dataDir = makeTempDir();
    const tfMs = timeframeToMs("1m");
    const t0 = 1_760_000_040_000;
    const instrumentId = "OKX:BTC-USDT-PERP";
    const allBars: BarRecord[] = [];
    for (let i = 0; i <= 250; i += 1) {
      const ts = t0 + i * tfMs;
      allBars.push(makeBar(instrumentId, "1m", ts, ts + tfMs, String(80_000 + i)));
    }
    const nowTs = t0 + 250 * tfMs;
    const feed = makeRangeFeed(new Map([["1m", allBars]]), () => nowTs);

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      maxGapBars: 100,
      now: () => nowTs,
    });

    await foundation.ingestBar(allBars[0]!);
    await foundation.ensureRecentHistory(instrumentId, "1m", 50);

    // Immediately after ensureRecentHistory, recent 100 bars + bar 0 are present and an incremental job is queued
    const jobsBeforeIdle = foundation.listDownloadJobs();
    expect(jobsBeforeIdle).toHaveLength(1);
    expect(jobsBeforeIdle[0]!.rangePreset).toBe("incremental");
    expect(jobsBeforeIdle[0]!.timeframes).toEqual(["1m"]);
    expect(jobsBeforeIdle[0]!.includeDerivatives).toBe(true);

    // Calling ensureRecentHistory again before idle should deduplicate rather than duplicate the active job
    await foundation.ensureRecentHistory(instrumentId, "1m", 50);
    expect(foundation.listDownloadJobs()).toHaveLength(1);

    await foundation.waitForDownloadsIdle();

    const completedJob = foundation.listDownloadJobs()[0]!;
    expect(completedJob.state).toBe("COMPLETED");

    const fullView = await foundation.queryPit({
      instrumentId,
      timeframe: "1m",
      cutoffTs: nowTs + tfMs,
      limitBars: 500,
      includeDerivatives: false,
    });
    expect(fullView.bars).toHaveLength(251);
    for (let i = 0; i <= 250; i += 1) {
      expect(fullView.bars[i]!.tsEvent).toBe(t0 + i * tfMs);
    }

    const datasets = await foundation.listLocalDatasets();
    expect(datasets[0]!.hasGaps).toBe(false);
    expect(datasets[0]!.timeframes[0]!.gapWindows).toEqual([]);

    await foundation.close();
  });

  it("subscribeRealtime bridges >maxGapBars gap cleanly via immediate backfill + background incremental job", async () => {
    const dataDir = makeTempDir();
    const tfMs = timeframeToMs("1m");
    const t0 = 1_760_000_040_000;
    const instrumentId = "BINANCE:ETH-USDT-PERP";
    const allBars: BarRecord[] = [];
    for (let i = 0; i <= 30; i += 1) {
      const ts = t0 + i * tfMs;
      allBars.push(makeBar(instrumentId, "1m", ts, ts + tfMs, String(3_000 + i)));
    }
    const streamEvents: MarketTickEvent[] = [
      {
        instrumentId,
        timeframe: "1m",
        tsEvent: t0,
        tsAvailable: t0 + tfMs,
        bar: allBars[0]!,
        isBarClosed: true,
      },
      {
        instrumentId,
        timeframe: "1m",
        tsEvent: t0 + 30 * tfMs,
        tsAvailable: t0 + 31 * tfMs,
        bar: allBars[30]!,
        isBarClosed: true,
      },
    ];
    const nowTs = t0 + 31 * tfMs;
    const feed = makeRangeFeed(new Map([["1m", allBars]]), () => nowTs, { streamEvents });

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      maxGapBars: 10,
      now: () => nowTs,
    });

    await foundation.promoteToArchivedDataset(instrumentId, "pinned_collector");

    const received: MarketTickEvent[] = [];
    for await (const tick of foundation.subscribeRealtime(instrumentId, "1m")) {
      received.push(tick);
      if (received.length >= 2) {
        for (let i = 0; i < 40 && foundation.listDownloadJobs().length === 0; i += 1) {
          await new Promise((r) => setTimeout(r, 10));
        }
        break;
      }
    }

    await foundation.waitForDownloadsIdle();

    const jobs = foundation.listDownloadJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.rangePreset).toBe("incremental");
    expect(jobs[0]!.state).toBe("COMPLETED");

    const fullView = await foundation.queryPit({
      instrumentId,
      timeframe: "1m",
      cutoffTs: nowTs,
      limitBars: 100,
      includeDerivatives: false,
    });
    expect(fullView.bars).toHaveLength(31);
    for (let i = 0; i <= 30; i += 1) {
      expect(fullView.bars[i]!.tsEvent).toBe(t0 + i * tfMs);
    }

    await foundation.close();
  });

  it("listLocalDatasets detects interior bar gaps across cold Parquet and hot SQLite", async () => {
    const dataDir = makeTempDir();
    const tfMs = timeframeToMs("1m");
    const t0 = 1_760_000_040_000;
    const instrumentId = "OKX:BTC-USDT-PERP";
    const feed = makeRangeFeed(new Map(), () => t0 + 50 * tfMs);

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      flushThreshold: 1_000,
      now: () => t0 + 50 * tfMs,
    });

    // Cold bars: 0..9 and 15..19 (interior gap 10..14)
    for (let i = 0; i <= 9; i += 1) {
      await foundation.ingestBar(makeBar(instrumentId, "1m", t0 + i * tfMs, t0 + (i + 1) * tfMs));
    }
    for (let i = 15; i <= 19; i += 1) {
      await foundation.ingestBar(makeBar(instrumentId, "1m", t0 + i * tfMs, t0 + (i + 1) * tfMs));
    }
    await foundation.ingestDerivative({
      instrumentId,
      kind: "funding_rate",
      tsEvent: t0,
      tsAvailable: t0 + tfMs,
      value: assertDecimalStr("0.0001"),
    });
    await foundation.flushColdStore();

    // Hot bars: 23..29 (interior gap 20..22 spanning cold->hot boundary) + duplicate revision of bar 19
    await foundation.ingestBar({
      ...makeBar(instrumentId, "1m", t0 + 19 * tfMs, t0 + 25 * tfMs),
      revision: 2,
    });
    for (let i = 23; i <= 29; i += 1) {
      await foundation.ingestBar(makeBar(instrumentId, "1m", t0 + i * tfMs, t0 + (i + 1) * tfMs));
    }

    const datasets = await foundation.listLocalDatasets();
    expect(datasets).toHaveLength(1);
    const ds = datasets[0]!;
    expect(ds.instrumentId).toBe(instrumentId);
    expect(ds.venue).toBe("okx");
    expect(ds.contractType).toBe("perpetual");
    expect(ds.hasDerivatives).toBe(true);
    expect(ds.earliestDerivativeTs).toBe(t0);
    expect(ds.latestDerivativeTs).toBe(t0);
    expect(ds.bytesOnDisk).toBeGreaterThan(0);
    expect(ds.hasGaps).toBe(true);
    expect(ds.timeframes).toHaveLength(1);

    const tf1m = ds.timeframes[0]!;
    expect(tf1m.timeframe).toBe("1m");
    expect(tf1m.earliestBarTs).toBe(t0);
    expect(tf1m.latestBarTs).toBe(t0 + 29 * tfMs);
    expect(tf1m.barCount).toBe(22);
    expect(tf1m.gapWindows).toEqual([
      { startTs: t0 + 10 * tfMs, endTs: t0 + 14 * tfMs },
      { startTs: t0 + 20 * tfMs, endTs: t0 + 22 * tfMs },
    ]);

    await foundation.close();
  });

  it("syncLocalDatasets syncs all stored timeframes from their respective latestBarTs, fills interior gaps, and skips up-to-date datasets", async () => {
    const dataDir = makeTempDir();
    // Align t0 cleanly to 1h boundary
    const hMs = timeframeToMs("1h");
    const m15Ms = timeframeToMs("15m");
    const m1Ms = timeframeToMs("1m");
    const t0 = Math.floor(1_760_000_000_000 / hMs) * hMs;
    const endTs = t0 + 4 * hMs; // 4 hours after t0

    const perpId = "OKX:BTC-USDT-PERP";
    const spotInst = BINANCE_EXCHANGE_MARKETS.find((m) => m.instrumentId === "BINANCE:BTC-USDT-SPOT")!;
    const spotId = spotInst.instrumentId;

    const perp1m: BarRecord[] = [];
    for (let i = 0; i < 240; i += 1) {
      const ts = t0 + i * m1Ms;
      perp1m.push(makeBar(perpId, "1m", ts, ts + m1Ms, "90000"));
    }
    const perp15m: BarRecord[] = [];
    for (let i = 0; i < 16; i += 1) {
      const ts = t0 + i * m15Ms;
      perp15m.push(makeBar(perpId, "15m", ts, ts + m15Ms, "90000"));
    }
    const perp1h: BarRecord[] = [];
    for (let i = 0; i < 4; i += 1) {
      const ts = t0 + i * hMs;
      perp1h.push(makeBar(perpId, "1h", ts, ts + hMs, "90000"));
    }

    const spot1h: BarRecord[] = [];
    for (let i = 0; i < 4; i += 1) {
      const ts = t0 + i * hMs;
      spot1h.push(makeBar(spotId, "1h", ts, ts + hMs, "90000"));
    }

    const feed = makeRangeFeed(
      new Map<Timeframe, readonly BarRecord[]>([
        ["1m", [...perp1m]],
        ["15m", [...perp15m]],
        ["1h", [...perp1h, ...spot1h]],
      ]),
      () => endTs,
    );

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      initialInstruments: [spotInst],
      now: () => endTs,
    });

    // Seed perpId:
    // - 1m: bars 0..9 and 15..199 (interior gap 10..14 + trailing 200..239)
    for (let i = 0; i <= 9; i += 1) {
      await foundation.ingestBar(perp1m[i]!);
    }
    for (let i = 15; i <= 199; i += 1) {
      await foundation.ingestBar(perp1m[i]!);
    }
    // - 15m: bars 0..11 (trailing 12..15)
    for (let i = 0; i <= 11; i += 1) {
      await foundation.ingestBar(perp15m[i]!);
    }
    // - 1h: bars 0..1 (trailing 2..3)
    for (let i = 0; i <= 1; i += 1) {
      await foundation.ingestBar(perp1h[i]!);
    }

    // Seed spotId completely up to date (1h: bars 0..3)
    for (const bar of spot1h) {
      await foundation.ingestBar(bar);
    }

    // Unknown instrumentId throws clear error
    await expect(
      foundation.syncLocalDatasets({ instrumentId: "UNKNOWN:FOO-USDT" }),
    ).rejects.toThrow("Unknown instrumentId");

    // Sync all datasets
    const firstSync = await foundation.syncLocalDatasets({ endTs });
    expect(firstSync.skippedUpToDate).toEqual([spotId]);
    expect(firstSync.enqueuedJobs.length).toBeGreaterThanOrEqual(5);
    const barSyncJobs = firstSync.enqueuedJobs.filter((j) => !j.includeDerivatives);
    const derivSyncJobs = firstSync.enqueuedJobs.filter((j) => j.includeDerivatives);
    expect(barSyncJobs.length).toBeGreaterThanOrEqual(4);
    expect(derivSyncJobs).toHaveLength(1);
    for (const job of firstSync.enqueuedJobs) {
      expect(job.instrumentId).toBe(perpId);
      expect(job.rangePreset).toBe("incremental");
    }

    // Calling syncLocalDatasets again while jobs are active must deduplicate (no extra jobs in DB)
    const countAfterFirst = foundation.listDownloadJobs().length;
    await foundation.syncLocalDatasets({ instrumentId: perpId, endTs });
    expect(foundation.listDownloadJobs()).toHaveLength(countAfterFirst);

    await foundation.waitForDownloadsIdle();

    // Verify all 3 timeframes of perpId are now 100% contiguous up to lastClosedOpenTs
    const datasetsAfter = await foundation.listLocalDatasets();
    const perpSummary = datasetsAfter.find((d) => d.instrumentId === perpId)!;
    expect(perpSummary.hasGaps).toBe(false);
    expect(perpSummary.timeframes.map((t) => [t.timeframe, t.barCount, t.latestBarTs])).toEqual([
      ["1m", 240, t0 + 239 * m1Ms],
      ["15m", 16, t0 + 15 * m15Ms],
      ["1h", 4, t0 + 3 * hMs],
    ]);

    // Second sync once complete reports both datasets in skippedUpToDate and enqueues 0 jobs
    const secondSync = await foundation.syncLocalDatasets({ endTs });
    expect(secondSync.enqueuedJobs).toEqual([]);
    expect(secondSync.skippedUpToDate).toEqual([spotId, perpId]);

    await foundation.close();
  });

  // Scale: medium | Kind: regression | Provenance: sync-local-datasets-derivatives-gap
  it("syncLocalDatasets enqueues skipBars derivative catch-up when bars are contiguous but derivatives are missing, then skips idempotently", async () => {
    const dataDir = makeTempDir();
    const hMs = timeframeToMs("1h");
    const t0 = Math.floor(1_760_000_000_000 / hMs) * hMs;
    const endTs = t0 + 4 * hMs;
    const perpId = "OKX:BTC-USDT-PERP";

    let barFetchCount = 0;
    let derivFetchCount = 0;
    const feed: MarketFeed = {
      async fetchHistoricalBars() {
        barFetchCount += 1;
        return [];
      },
      async fetchHistoricalDerivatives(inst, _kinds, opts) {
        derivFetchCount += 1;
        return [
          {
            instrumentId: inst.instrumentId,
            kind: "funding_rate",
            tsEvent: opts?.untilTs ?? endTs,
            tsAvailable: endTs,
            value: assertDecimalStr("0.0001"),
          },
        ];
      },
      async *streamBars() {},
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      now: () => endTs,
    });

    // Seed contiguous 1h bars [t0 .. t0 + 3*hMs] with zero derivatives
    for (let i = 0; i < 4; i += 1) {
      const ts = t0 + i * hMs;
      await foundation.ingestBar(makeBar(perpId, "1h", ts, ts + hMs, "90000"));
    }

    const datasetsBefore = await foundation.listLocalDatasets();
    expect(datasetsBefore[0]?.hasGaps).toBe(false);
    expect(datasetsBefore[0]?.hasDerivatives).toBe(false);

    const firstSync = await foundation.syncLocalDatasets({ endTs });
    expect(firstSync.skippedUpToDate).toEqual([]);
    expect(firstSync.enqueuedJobs).toHaveLength(1);
    expect(firstSync.enqueuedJobs[0]?.includeDerivatives).toBe(true);

    await foundation.waitForDownloadsIdle();

    expect(barFetchCount).toBe(0);
    expect(derivFetchCount).toBeGreaterThanOrEqual(1);

    const datasetsAfter = await foundation.listLocalDatasets();
    expect(datasetsAfter[0]?.hasDerivatives).toBe(true);

    const secondSync = await foundation.syncLocalDatasets({ endTs });
    expect(secondSync.enqueuedJobs).toEqual([]);
    expect(secondSync.skippedUpToDate).toEqual([perpId]);

    await foundation.close();
  });

  it("listLocalDatasets computes per-kind DerivativeCoverageSummary across cold Parquet and hot SQLite with deduplicated revisions", async () => {
    const dataDir = makeTempDir();
    const t0 = 1_700_000_000_000;
    const hMs = 3_600_000;
    const foundation = new TalariaDataFoundation({
      dataDir,
      feed: new FixtureMarketFeed(),
      flushThreshold: 100,
    });

    const binancePerp = "BINANCE:BTC-USDT-PERP";
    await foundation.ingestBar(makeBar(binancePerp, "1m", t0, t0 + 60_000, "50000"));
    await foundation.ingestDerivative({
      instrumentId: binancePerp,
      kind: "funding_rate",
      tsEvent: t0,
      tsAvailable: t0 + 1_000,
      value: assertDecimalStr("0.0001"),
    });
    await foundation.ingestDerivative({
      instrumentId: binancePerp,
      kind: "open_interest",
      tsEvent: t0,
      tsAvailable: t0 + 1_000,
      value: assertDecimalStr("1000"),
    });

    // Flush to cold Parquet, then add hot rows + a revision at t0 for funding_rate
    await foundation.flushColdStore();

    await foundation.ingestDerivative({
      instrumentId: binancePerp,
      kind: "funding_rate",
      tsEvent: t0,
      tsAvailable: t0 + 2_000,
      value: assertDecimalStr("0.00015"),
      revision: 2,
    });
    await foundation.ingestDerivative({
      instrumentId: binancePerp,
      kind: "funding_rate",
      tsEvent: t0 + 8 * hMs,
      tsAvailable: t0 + 8 * hMs + 1_000,
      value: assertDecimalStr("0.0002"),
    });

    const datasets = await foundation.listLocalDatasets();
    const binanceDs = datasets.find((d) => d.instrumentId === binancePerp);
    expect(binanceDs).toBeDefined();
    expect(binanceDs?.hasDerivatives).toBe(true);
    expect(binanceDs?.earliestDerivativeTs).toBe(t0);
    expect(binanceDs?.latestDerivativeTs).toBe(t0 + 8 * hMs);

    const fundingCov = binanceDs?.derivativeCoverages?.find((c) => c.kind === "funding_rate");
    expect(fundingCov).toEqual({
      kind: "funding_rate",
      earliestTs: t0,
      latestTs: t0 + 8 * hMs,
      recordCount: 2,
      availability: "AVAILABLE",
      venueTier: "FULL_HISTORY",
      venueEarliestHistoryTs: Date.UTC(2019, 8, 1),
    });

    const oiCov = binanceDs?.derivativeCoverages?.find((c) => c.kind === "open_interest");
    expect(oiCov).toEqual({
      kind: "open_interest",
      earliestTs: t0,
      latestTs: t0,
      recordCount: 1,
      availability: "AVAILABLE",
      venueTier: "FULL_HISTORY",
      venueEarliestHistoryTs: Date.UTC(2020, 8, 1),
    });

    const missingRatioCov = binanceDs?.derivativeCoverages?.find(
      (c) => c.kind === "top_long_short_position_ratio",
    );
    expect(missingRatioCov).toEqual({
      kind: "top_long_short_position_ratio",
      recordCount: 0,
      availability: "MISSING",
      venueTier: "FULL_HISTORY",
      venueEarliestHistoryTs: Date.UTC(2020, 8, 1),
    });

    // Spot instrument yields empty derivativeCoverages
    const okxSpot = "OKX:BTC-USDT-SPOT";
    foundation.instruments.add({
      instrumentId: okxSpot,
      venue: "okx",
      symbol: "BTC/USDT",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      contractType: "spot",
      priceTick: "0.1",
      qtyStep: "0.00001",
      priceScale: 1,
      qtyScale: 5,
      active: true,
    });
    await foundation.ingestBar(makeBar(okxSpot, "1m", t0, t0 + 60_000, "50000"));
    const afterSpot = await foundation.listLocalDatasets();
    const spotDs = afterSpot.find((d) => d.instrumentId === okxSpot);
    expect(spotDs?.hasDerivatives).toBe(false);
    expect(spotDs?.derivativeCoverages).toEqual([]);

    await foundation.close();
  });

  // Scale: medium | Kind: regression | Provenance: capability-constrained-downloads-and-sync
  it("enforces VenueDataCapability in DownloadManager & syncLocalDatasets (clips Binance pre-2020-09 OI/LS and OKX bounded 5m lookback)", async () => {
    const dataDir = makeTempDir();
    const dayMs = 86_400_000;
    const nowTs = Date.UTC(2025, 0, 15, 0, 0, 0);
    const binanceStart = Date.UTC(2020, 7, 1); // 2020-08-01 (multi-chunk before 2020-09-01 OI/LS boundary)
    const binanceEnd = Date.UTC(2020, 8, 10); // 2020-09-10 (straddles 2020-09-01)

    const derivCalls: Array<{
      readonly instrumentId: string;
      readonly kinds: readonly string[];
      readonly granularity: string | undefined;
      readonly sinceTs: number | undefined;
      readonly untilTs: number | undefined;
    }> = [];

    const spyFeed: MarketFeed = {
      async fetchHistoricalBars(inst, tf, opts) {
        if (opts?.sinceTs === undefined) return [];
        return [makeBar(inst.instrumentId, tf, opts.sinceTs, nowTs, "12000")];
      },
      async fetchHistoricalDerivatives(inst, kinds, opts) {
        derivCalls.push({
          instrumentId: inst.instrumentId,
          kinds: [...kinds],
          granularity: opts?.granularity,
          sinceTs: opts?.sinceTs,
          untilTs: opts?.untilTs,
        });
        return [
          {
            instrumentId: inst.instrumentId,
            kind: "funding_rate",
            tsEvent: opts?.sinceTs ?? nowTs,
            tsAvailable: nowTs,
            value: assertDecimalStr("0.0001"),
          },
        ];
      },
      async *streamBars() {},
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed: spyFeed,
      now: () => nowTs,
    });

    // 1) Binance straddling 2020-09-01: pre-Sep chunk omits OI/LS; Sep chunk includes OI/LS
    const binanceJob = await foundation.enqueueDownloadJob({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframes: ["1d"],
      rangePreset: "90d",
      startTs: binanceStart,
      endTs: binanceEnd,
      includeDerivatives: true,
    });
    expect(binanceJob.state).toBe("QUEUED");
    await foundation.waitForDownloadsIdle();

    const binanceCalls = derivCalls.filter(
      (c) => c.instrumentId === "BINANCE:BTC-USDT-PERP",
    );
    expect(
      binanceCalls.some(
        (c) => c.granularity === "settlement" && c.kinds.includes("funding_rate"),
      ),
    ).toBe(true);

    const preSepBinanceCalls = binanceCalls.filter(
      (c) => c.untilTs !== undefined && c.untilTs < Date.UTC(2020, 8, 1),
    );
    expect(preSepBinanceCalls.length).toBeGreaterThanOrEqual(1);
    for (const call of preSepBinanceCalls) {
      expect(call.kinds).not.toContain("open_interest");
      expect(call.kinds).not.toContain("global_long_short_ratio");
      expect(call.kinds).toContain("mark_price");
    }

    const postSepBinanceCalls = derivCalls.filter(
      (c) =>
        c.instrumentId === "BINANCE:BTC-USDT-PERP" &&
        c.untilTs !== undefined &&
        c.untilTs >= Date.UTC(2020, 8, 1),
    );
    expect(postSepBinanceCalls.length).toBeGreaterThanOrEqual(1);
    const postSep5mCalls = postSepBinanceCalls.filter((c) => c.granularity === "5m");
    expect(postSep5mCalls.length).toBeGreaterThanOrEqual(1);
    expect(postSep5mCalls.some((c) => c.kinds.includes("open_interest"))).toBe(true);
    expect(postSep5mCalls.some((c) => c.kinds.includes("global_long_short_ratio"))).toBe(true);

    // 2) OKX [now - 30d, now - 10d]: 1d downloads 1d taker (within 1440d), while explicit 5m omits 5d-bounded taker
    await foundation.enqueueDownloadJob({
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframes: ["1d"],
      rangePreset: "30d",
      startTs: nowTs - 30 * dayMs,
      endTs: nowTs - 10 * dayMs,
      includeDerivatives: true,
    });
    await foundation.waitForDownloadsIdle();

    const okx1dCalls = derivCalls.filter(
      (c) => c.instrumentId === "OKX:BTC-USDT-PERP" && c.granularity === "1d",
    );
    expect(okx1dCalls.length).toBeGreaterThanOrEqual(1);
    expect(okx1dCalls.every((c) => c.kinds.includes("taker_buy_volume"))).toBe(true);
    expect(okx1dCalls.every((c) => c.kinds.includes("open_interest"))).toBe(true);

    const callsBeforeOkx5m = derivCalls.length;
    await foundation.enqueueDownloadJob({
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframes: ["5m"],
      derivativeGranularities: ["5m"],
      rangePreset: "30d",
      startTs: nowTs - 30 * dayMs,
      endTs: nowTs - 10 * dayMs,
      includeDerivatives: true,
    });
    await foundation.waitForDownloadsIdle();

    const okxOld5mCalls = derivCalls
      .slice(callsBeforeOkx5m)
      .filter((c) => c.instrumentId === "OKX:BTC-USDT-PERP");
    expect(okxOld5mCalls.length).toBeGreaterThanOrEqual(1);
    for (const call of okxOld5mCalls) {
      expect(call.kinds).not.toContain("taker_buy_volume");
      expect(call.kinds).not.toContain("taker_sell_volume");
      expect(call.kinds).not.toContain("open_interest");
    }

    // 3) OKX range older than 1460d ([2019-10-01 .. 2019-10-10]) omits OI/LS & taker, keeps funding/mark/index/premium
    const okxVeryOldStart = Date.UTC(2019, 9, 1);
    const okxVeryOldEnd = Date.UTC(2019, 9, 10);
    await foundation.enqueueDownloadJob({
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframes: ["1d"],
      rangePreset: "30d",
      startTs: okxVeryOldStart,
      endTs: okxVeryOldEnd,
      includeDerivatives: true,
    });
    await foundation.waitForDownloadsIdle();

    const okxVeryOldCalls = derivCalls.filter(
      (c) =>
        c.instrumentId === "OKX:BTC-USDT-PERP" &&
        c.untilTs !== undefined &&
        c.untilTs <= okxVeryOldEnd,
    );
    expect(okxVeryOldCalls.length).toBeGreaterThanOrEqual(2);
    const okxVeryOldKinds = new Set<string>();
    for (const call of okxVeryOldCalls) {
      expect(call.kinds).not.toContain("open_interest");
      expect(call.kinds).not.toContain("top_long_short_position_ratio");
      expect(call.kinds).not.toContain("taker_buy_volume");
      for (const k of call.kinds) {
        okxVeryOldKinds.add(k);
      }
    }
    expect(Array.from(okxVeryOldKinds)).toEqual(
      expect.arrayContaining(["funding_rate", "mark_price", "index_price", "premium_index"]),
    );

    // 4) syncLocalDatasets clips derivative backfill start to venue earliestHistoryTs (2019-09-01)
    const preHistoryTs = Date.UTC(2018, 5, 1);
    await foundation.ingestBar(makeBar("OKX:ETH-USDT-PERP", "1d", preHistoryTs, nowTs, "200"));
    const syncRes = await foundation.syncLocalDatasets({
      instrumentId: "OKX:ETH-USDT-PERP",
      endTs: nowTs,
    });
    expect(syncRes.enqueuedJobs.length).toBeGreaterThanOrEqual(1);
    await foundation.waitForDownloadsIdle();

    const ethDerivCalls = derivCalls.filter((c) => c.instrumentId === "OKX:ETH-USDT-PERP");
    expect(ethDerivCalls.length).toBeGreaterThanOrEqual(1);
    for (const call of ethDerivCalls) {
      expect(call.sinceTs).toBeGreaterThanOrEqual(Date.UTC(2019, 8, 1));
    }

    // 6) CcxtOkxFeed skips 5m Rubik OI/LS & taker REST calls when untilTs < fetchTs - 5d
    const okxUrls: string[] = [];
    const okxFeed = new CcxtOkxFeed({
      now: () => nowTs,
      fetchFn: (async (url) => {
        okxUrls.push(url);
        return {
          ok: true,
          status: 200,
          async json() {
            return { code: "0", data: [] };
          },
          async arrayBuffer() {
            return new ArrayBuffer(0);
          },
        };
      }) as OkxFetchLike,
    });
    await okxFeed.fetchHistoricalDerivatives(
      foundation.instruments.get("OKX:BTC-USDT-PERP")!,
      ["open_interest", "taker_buy_volume"],
      { sinceTs: nowTs - 20 * dayMs, untilTs: nowTs - 6 * dayMs },
    );
    expect(okxUrls.some((u) => u.includes("period=5m"))).toBe(false);
    expect(okxUrls.some((u) => u.includes("taker-volume-contract"))).toBe(false);
    expect(okxUrls.some((u) => u.includes("period=1H"))).toBe(true);

    await foundation.close();
  });

  it("persists verified empty exchange outage coverage, clears gapWindows idempotently, and cleans up on deleteArchivedDataset", async () => {
    const dataDir = makeTempDir();
    const spotInst = BINANCE_EXCHANGE_MARKETS.find(
      (m) => m.instrumentId === "BINANCE:BTC-USDT-SPOT",
    )!;
    const spotId = spotInst.instrumentId;
    const m1Ms = timeframeToMs("1m");
    // Mirror Binance 2018-02-08 maintenance outage + unaligned restart bar (09:59:14.789Z)
    const beforeOutageTs = Date.UTC(2018, 1, 8, 0, 28, 0);
    const restartUnalignedTs = Date.UTC(2018, 1, 9, 9, 59, 14) + 789;
    const nextAlignedTs = Date.UTC(2018, 1, 9, 10, 0, 0);
    const endTs = nextAlignedTs + m1Ms;

    const existingBars: BarRecord[] = [
      makeBar(spotId, "1m", beforeOutageTs - m1Ms, endTs),
      makeBar(spotId, "1m", beforeOutageTs, endTs),
      makeBar(spotId, "1m", restartUnalignedTs, endTs),
      makeBar(spotId, "1m", nextAlignedTs, endTs),
    ];

    let fetchCount = 0;
    const feed: MarketFeed = {
      async fetchHistoricalBars() {
        fetchCount += 1;
        return [];
      },
      async fetchHistoricalBarsWithMeta(_inst, tf, opts): Promise<HistoricalBarsFetchResult> {
        fetchCount += 1;
        const start = opts?.sinceTs ?? 0;
        const end = opts?.untilTs !== undefined ? opts.untilTs + timeframeToMs(tf) : start;
        return {
          bars: [],
          coveredRanges: start < end ? [{ startTs: start, endTs: end }] : [],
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
      initialInstruments: [spotInst],
      now: () => endTs,
    });

    for (const bar of existingBars) {
      await foundation.ingestBar(bar);
    }

    const beforeDatasets = await foundation.listLocalDatasets();
    expect(beforeDatasets).toHaveLength(1);
    expect(beforeDatasets[0]!.hasGaps).toBe(true);
    expect(beforeDatasets[0]!.timeframes[0]!.gapWindows).toHaveLength(1);

    const firstSync = await foundation.syncLocalDatasets({ instrumentId: spotId, endTs });
    expect(firstSync.enqueuedJobs).toHaveLength(1);
    await foundation.waitForDownloadsIdle();
    const fetchCountAfterFirst = fetchCount;
    expect(fetchCountAfterFirst).toBeGreaterThanOrEqual(1);

    const afterDatasets = await foundation.listLocalDatasets();
    expect(afterDatasets[0]!.hasGaps).toBe(false);
    expect(afterDatasets[0]!.timeframes[0]!.gapWindows).toEqual([]);

    // Subsequent sync skips idempotently with zero network fetches
    const secondSync = await foundation.syncLocalDatasets({ instrumentId: spotId, endTs });
    expect(secondSync.enqueuedJobs).toEqual([]);
    expect(secondSync.skippedUpToDate).toEqual([spotId]);
    expect(fetchCount).toBe(fetchCountAfterFirst);

    // deleteArchivedDataset removes persisted verified coverage; re-ingesting the same gap detects it again
    await foundation.deleteArchivedDataset(spotId);
    for (const bar of existingBars) {
      await foundation.ingestBar(bar);
    }
    const reseededDatasets = await foundation.listLocalDatasets();
    expect(reseededDatasets[0]!.hasGaps).toBe(true);
    expect(reseededDatasets[0]!.timeframes[0]!.gapWindows).toHaveLength(1);

    await foundation.close();
  });

  it("keeps gapWindows and marks DownloadJob FAILED when fetch fails (e.g. HTTP 418) or returns degraded", async () => {
    const dataDir = makeTempDir();
    const spotInst = BINANCE_EXCHANGE_MARKETS.find(
      (m) => m.instrumentId === "BINANCE:BTC-USDT-SPOT",
    )!;
    const spotId = spotInst.instrumentId;
    const m1Ms = timeframeToMs("1m");
    const t0 = 1_760_000_040_000;
    const endTs = t0 + 6 * m1Ms;

    let failMode: "throw_418" | "degraded" = "throw_418";
    const feed: MarketFeed = {
      async fetchHistoricalBars() {
        throw new Error("Failed to fetch Binance klines for BTCUSDT: Binance HTTP 418");
      },
      async fetchHistoricalBarsWithMeta(): Promise<HistoricalBarsFetchResult> {
        if (failMode === "throw_418") {
          throw new Error("Failed to fetch Binance klines for BTCUSDT: Binance HTTP 418");
        }
        return {
          bars: [],
          coveredRanges: [],
          degraded: true,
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
      initialInstruments: [spotInst],
      now: () => endTs,
    });

    await foundation.ingestBar(makeBar(spotId, "1m", t0, endTs));
    await foundation.ingestBar(makeBar(spotId, "1m", t0 + 5 * m1Ms, endTs));

    const firstSync = await foundation.syncLocalDatasets({ instrumentId: spotId, endTs });
    expect(firstSync.enqueuedJobs).toHaveLength(1);
    await foundation.waitForDownloadsIdle();

    const failedJob = foundation
      .listDownloadJobs()
      .find((j) => j.jobId === firstSync.enqueuedJobs[0]!.jobId)!;
    expect(failedJob.state).toBe("FAILED");
    expect(failedJob.errorMessage).toContain("418");

    let datasets = await foundation.listLocalDatasets();
    expect(datasets[0]!.hasGaps).toBe(true);
    expect(datasets[0]!.timeframes[0]!.gapWindows).toHaveLength(1);

    // Degraded empty response must also NOT verify the gap
    failMode = "degraded";
    const secondSync = await foundation.syncLocalDatasets({ instrumentId: spotId, endTs });
    expect(secondSync.enqueuedJobs).toHaveLength(1);
    await foundation.waitForDownloadsIdle();

    datasets = await foundation.listLocalDatasets();
    expect(datasets[0]!.hasGaps).toBe(true);
    expect(datasets[0]!.timeframes[0]!.gapWindows).toHaveLength(1);

    await foundation.close();
  });

  it("decouples derivatives from bar sync jobs so a 3m interior gap and multi-timeframe catch-up fetch derivatives only once", async () => {
    const dataDir = makeTempDir();
    const perpId = "BINANCE:BTC-USDT-PERP";
    const m1Ms = timeframeToMs("1m");
    const m3Ms = timeframeToMs("3m");
    const m5Ms = timeframeToMs("5m");
    const t0 = Math.floor(1_760_000_000_000 / m15AlignMs()) * m15AlignMs();
    function m15AlignMs(): number {
      return timeframeToMs("15m");
    }
    const latestSeededEnd = t0 + 30 * m1Ms; // 2x 15m bars = 30m
    const endTs = latestSeededEnd + 15 * m1Ms; // +15m trailing

    const derivCalls: Array<{ sinceTs?: number; untilTs?: number; granularity?: string }> = [];
    const feed: MarketFeed = {
      async fetchHistoricalBars(inst, tf, opts) {
        const tfMs = timeframeToMs(tf);
        const out: BarRecord[] = [];
        const start = opts?.sinceTs ?? t0;
        const until = opts?.untilTs ?? endTs;
        for (let ts = start; ts <= until; ts += tfMs) {
          out.push(makeBar(inst.instrumentId, tf, ts, endTs));
        }
        return out;
      },
      async fetchHistoricalDerivatives(inst, kinds, opts) {
        derivCalls.push({
          sinceTs: opts?.sinceTs,
          untilTs: opts?.untilTs,
          granularity: opts?.granularity,
        });
        return kinds.slice(0, 1).map((kind) => ({
          instrumentId: inst.instrumentId,
          kind,
          granularity: opts?.granularity ?? "5m",
          tsEvent: opts?.untilTs ?? endTs,
          tsAvailable: endTs,
          value: assertDecimalStr("0.0001"),
        }));
      },
      async *streamBars() {},
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      now: () => endTs,
    });

    // Seed 1m, 3m (with interior gap at bars 2..4), 5m contiguous up to latestSeededEnd - tfMs
    for (let ts = t0; ts < latestSeededEnd; ts += m1Ms) {
      await foundation.ingestBar(makeBar(perpId, "1m", ts, endTs));
    }
    for (let i = 0; i < 10; i += 1) {
      if (i >= 2 && i <= 4) continue; // interior 3m gap
      const ts = t0 + i * m3Ms;
      await foundation.ingestBar(makeBar(perpId, "3m", ts, endTs));
    }
    for (let ts = t0; ts < latestSeededEnd; ts += m5Ms) {
      await foundation.ingestBar(makeBar(perpId, "5m", ts, endTs));
    }
    // Seed existing derivatives across [t0 .. latestSeededEnd - m5Ms] with granularity "5m"
    await foundation.ingestDerivative({
      instrumentId: perpId,
      kind: "open_interest",
      granularity: "5m",
      tsEvent: t0,
      tsAvailable: endTs,
      value: assertDecimalStr("1000"),
    });
    await foundation.ingestDerivative({
      instrumentId: perpId,
      kind: "open_interest",
      granularity: "5m",
      tsEvent: latestSeededEnd - m5Ms,
      tsAvailable: endTs,
      value: assertDecimalStr("1001"),
    });

    const syncRes = await foundation.syncLocalDatasets({ instrumentId: perpId, endTs });
    await foundation.waitForDownloadsIdle();

    const barJobs = syncRes.enqueuedJobs.filter((j) => !j.includeDerivatives);
    const derivJobs = syncRes.enqueuedJobs.filter((j) => j.includeDerivatives);
    // Interior 3m gap + trailing 1m/3m/5m are bar-only jobs
    expect(barJobs.length).toBeGreaterThanOrEqual(2);
    // Only ONE trailing derivative catch-up job covering (latestSeededEnd - m5Ms + 1 .. endTs), never the interior 3m gap
    expect(derivJobs).toHaveLength(1);
    expect(derivJobs[0]!.startTs).toBe(latestSeededEnd - m5Ms + 1);
    expect(derivCalls.every((c) => (c.sinceTs ?? 0) >= latestSeededEnd - m5Ms + 1)).toBe(true);

    await foundation.close();
  });

  // Scale: medium | Kind: spec | Provenance: dataset-pending-sync-distinction
  it("distinguishes interior gaps from trailing lag (hasPendingSync & missingTailBars) across timeframes and derivatives", async () => {
    const dataDir = makeTempDir();
    const m1Ms = timeframeToMs("1m");
    const hMs = timeframeToMs("1h");
    const endTs = Date.UTC(2025, 4, 15, 6, 30); // 2025-05-15T06:30:00Z
    const spotId = "BINANCE:BTC-USDT-SPOT";
    const perpId = "OKX:BTC-USDT-PERP";

    const feed: MarketFeed = {
      async fetchHistoricalBars(inst, tf, opts) {
        const start = opts?.sinceTs ?? 0;
        const until = opts?.untilTs ?? endTs;
        const out: BarRecord[] = [];
        if (tf === "1M") {
          for (let month = 0; month < 12; month += 1) {
            const ts = Date.UTC(2025, month, 1);
            if (ts >= start && ts <= until) {
              out.push(makeBar(inst.instrumentId, "1M", ts, endTs));
            }
          }
          return out;
        }
        const tfMs = timeframeToMs(tf);
        const alignedStart = Math.ceil(start / tfMs) * tfMs;
        for (let ts = alignedStart; ts <= until; ts += tfMs) {
          out.push(makeBar(inst.instrumentId, tf, ts, endTs));
        }
        return out;
      },
      async fetchHistoricalDerivatives(inst, kinds, opts) {
        return kinds.slice(0, 1).map((kind) => ({
          instrumentId: inst.instrumentId,
          kind,
          tsEvent: opts?.untilTs ?? endTs,
          tsAvailable: endTs,
          value: assertDecimalStr("0.0001"),
        }));
      },
      async *streamBars() {},
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      now: () => endTs,
    });
    const spotInst = BINANCE_EXCHANGE_MARKETS.find((m) => m.instrumentId === spotId)!;
    foundation.registerInstrument(spotInst);

    // 1) Spot dataset with contiguous bars but trailing lag across 1m (4 behind), 1h (2 behind), 1M (2 behind)
    for (let m = 20; m <= 25; m += 1) {
      await foundation.ingestBar(makeBar(spotId, "1m", Date.UTC(2025, 4, 15, 6, m), endTs));
    }
    for (let h = 0; h <= 3; h += 1) {
      await foundation.ingestBar(makeBar(spotId, "1h", Date.UTC(2025, 4, 15, h, 0), endTs));
    }
    for (const month of [0, 1]) {
      await foundation.ingestBar(makeBar(spotId, "1M", Date.UTC(2025, month, 1), endTs));
    }

    // 2) Perpetual dataset with up-to-date contiguous 1h bars (missingTailBars=0) but missing derivatives
    const tPerpStart = Date.UTC(2025, 4, 15, 3, 0);
    for (let i = 0; i < 3; i += 1) {
      await foundation.ingestBar(makeBar(perpId, "1h", tPerpStart + i * hMs, endTs));
    }

    const before = await foundation.listLocalDatasets();
    const spotBefore = before.find((d) => d.instrumentId === spotId)!;
    expect(spotBefore.hasGaps).toBe(false);
    expect(spotBefore.hasPendingSync).toBe(true);
    expect(
      spotBefore.timeframes.map((t) => [t.timeframe, t.missingTailBars]),
    ).toEqual([
      ["1m", 4],
      ["1h", 2],
      ["1M", 2],
    ]);

    const perpBefore = before.find((d) => d.instrumentId === perpId)!;
    expect(perpBefore.hasGaps).toBe(false);
    expect(perpBefore.hasPendingSync).toBe(true);
    expect(perpBefore.timeframes[0]?.missingTailBars).toBe(0);

    // Syncing both datasets catches up trailing bars & missing derivatives
    const syncRes = await foundation.syncLocalDatasets({ endTs });
    expect(syncRes.enqueuedJobs.length).toBeGreaterThanOrEqual(2);
    await foundation.waitForDownloadsIdle();

    const after = await foundation.listLocalDatasets();
    const spotAfter = after.find((d) => d.instrumentId === spotId)!;
    expect(spotAfter.hasGaps).toBe(false);
    expect(spotAfter.hasPendingSync).toBe(false);
    expect(
      spotAfter.timeframes.map((t) => [t.timeframe, t.missingTailBars]),
    ).toEqual([
      ["1m", 0],
      ["1h", 0],
      ["1M", 0],
    ]);

    const perpAfter = after.find((d) => d.instrumentId === perpId)!;
    expect(perpAfter.hasGaps).toBe(false);
    expect(perpAfter.hasPendingSync).toBe(false);
    expect(perpAfter.hasDerivatives).toBe(true);
    expect(perpAfter.timeframes[0]?.missingTailBars).toBe(0);

    // Verify 1m latest bar is 06:29 (only 06:30 open bar remains)
    expect(spotAfter.timeframes.find((t) => t.timeframe === "1m")?.latestBarTs).toBe(
      endTs - m1Ms,
    );

    await foundation.close();
  });

  it("caches cold coverage stats in ManifestStore across reopen and invalidates on hot append or cold flush", async () => {
    const dataDir = makeTempDir();
    const m1Ms = timeframeToMs("1m");
    const hMs = timeframeToMs("1h");
    const t0 = Math.floor(1_760_000_000_000 / hMs) * hMs;
    const instrumentId = "OKX:BTC-USDT-PERP";

    const foundation1 = new TalariaDataFoundation({ dataDir, flushThreshold: 100 });
    for (let i = 0; i < 6; i += 1) {
      if (i === 3) continue; // intentional interior gap at index 3
      await foundation1.ingestBar(makeBar(instrumentId, "1m", t0 + i * m1Ms, t0 + (i + 1) * m1Ms));
    }
    await foundation1.ingestDerivative({
      instrumentId,
      kind: "open_interest",
      granularity: "5m",
      tsEvent: t0,
      tsAvailable: t0 + 300_000,
      value: assertDecimalStr("1234"),
    });
    await foundation1.flushColdStore();

    const first = await foundation1.listLocalDatasets();
    expect(first[0]?.timeframes[0]?.barCount).toBe(5);
    expect(first[0]?.timeframes[0]?.gapWindows).toEqual([
      { startTs: t0 + 3 * m1Ms, endTs: t0 + 3 * m1Ms },
    ]);
    expect(first[0]?.derivativeCoverages?.find((d) => d.kind === "open_interest")?.recordCount).toBe(1);

    // Append a strictly newer hot bar + hot derivative while cold cache is warm
    await foundation1.ingestBar(makeBar(instrumentId, "1m", t0 + 8 * m1Ms, t0 + 9 * m1Ms));
    await foundation1.ingestDerivative({
      instrumentId,
      kind: "open_interest",
      granularity: "5m",
      tsEvent: t0 + 300_000,
      tsAvailable: t0 + 600_000,
      value: assertDecimalStr("1235"),
    });

    const withHot = await foundation1.listLocalDatasets();
    expect(withHot[0]?.timeframes[0]?.barCount).toBe(6);
    expect(withHot[0]?.timeframes[0]?.gapWindows).toEqual([
      { startTs: t0 + 3 * m1Ms, endTs: t0 + 3 * m1Ms },
      { startTs: t0 + 6 * m1Ms, endTs: t0 + 7 * m1Ms },
    ]);
    expect(withHot[0]?.derivativeCoverages?.find((d) => d.kind === "open_interest")?.recordCount).toBe(2);
    await foundation1.close();

    // Reopen fresh instance (new memory cache, persistent SQLite cold_coverage_cache hit)
    const foundation2 = new TalariaDataFoundation({ dataDir, flushThreshold: 100 });
    const reopened = await foundation2.listLocalDatasets();
    expect(reopened[0]?.timeframes[0]?.barCount).toBe(6);
    expect(reopened[0]?.timeframes[0]?.gapWindows).toEqual([
      { startTs: t0 + 3 * m1Ms, endTs: t0 + 3 * m1Ms },
      { startTs: t0 + 6 * m1Ms, endTs: t0 + 7 * m1Ms },
    ]);

    // Flush the hot rows into a new cold partition -> fingerprint changes -> cache invalidates cleanly
    await foundation2.flushColdStore();
    const afterFlush = await foundation2.listLocalDatasets();
    expect(afterFlush[0]?.timeframes[0]?.barCount).toBe(6);
    expect(afterFlush[0]?.derivativeCoverages?.find((d) => d.kind === "open_interest")?.recordCount).toBe(2);
    await foundation2.close();
  });

  it("does not duplicate unchanged persisted bars or widen strictSince on repeated degraded gap retries", async () => {
    const dataDir = makeTempDir();
    const hMs = timeframeToMs("1h");
    const instrumentId = "BINANCE:BTC-USDT-PERP";
    const yesterdayStart = Date.UTC(2026, 11, 8, 0, 0, 0);
    const today00 = Date.UTC(2026, 11, 9, 0, 0, 0);
    const today12 = Date.UTC(2026, 11, 9, 12, 0, 0);
    let clockTs = today12 + hMs + 60_000;

    // Yesterday 00:00..23:00 (24 bars) + today 12:00 (1 bar), leaving 12h internal gap [today 00:00 .. 11:00]
    const yesterdayBars: BarRecord[] = [];
    for (let h = 0; h < 24; h += 1) {
      const ts = yesterdayStart + h * hMs;
      yesterdayBars.push(makeBar(instrumentId, "1h", ts, ts + hMs, String(47_000 + h)));
    }
    const today12Bar = makeBar(instrumentId, "1h", today12, today12 + hMs, "49594.3");

    const observedStrictSince: Array<boolean | undefined> = [];
    const feed: MarketFeed = {
      async fetchHistoricalBars(inst, tf, opts) {
        const res = await this.fetchHistoricalBarsWithMeta!(inst, tf, opts);
        return res.bars;
      },
      async fetchHistoricalBarsWithMeta(_inst, _tf, opts): Promise<HistoricalBarsFetchResult> {
        observedStrictSince.push(opts?.strictSince);
        // Simulate a degraded Vision fallback that would return yesterday's bars unless strictSince prevents it
        if (opts?.strictSince) {
          return { bars: [], coveredRanges: [], degraded: true };
        }
        return {
          bars: yesterdayBars.map((b) => ({ ...b, tsAvailable: clockTs })),
          coveredRanges: [],
          degraded: true,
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
      degradedFetchCooldownMs: 15_000,
      now: () => clockTs,
    });

    await foundation.promoteToArchivedDataset(instrumentId, "manual_ingest");
    for (const bar of yesterdayBars) {
      await foundation.ingestBar(bar);
    }
    await foundation.ingestBar(today12Bar);
    expect(foundation.getHotStats().hotBarCount).toBe(25);

    // Repeat queryPit across multiple cooldown cycles (simulating 15s polling while FAPI is down)
    for (let round = 0; round < 3; round += 1) {
      clockTs += 20_000;
      const beforeCount = observedStrictSince.length;
      const view = await foundation.queryPit({
        instrumentId,
        timeframe: "1h",
        cutoffTs: clockTs,
        limitBars: 200,
        includeDerivatives: false,
      });
      expect(view.bars).toHaveLength(25);
      for (let i = 0; i < 40 && observedStrictSince.length === beforeCount; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      // Allow background catchup + deep session history probe to settle before advancing next round
      await new Promise((r) => setTimeout(r, 20));
      expect(foundation.getHotStats().hotBarCount).toBe(25);
    }

    expect(observedStrictSince.length).toBeGreaterThanOrEqual(3);
    expect(observedStrictSince.every((flag) => flag === true)).toBe(true);

    // Also verify direct backfillIntoTarget / DownloadManager path dedups unchanged hot bars
    const dupRes = await foundation.backfill({
      instrumentId,
      timeframe: "1h",
      sinceTs: yesterdayStart,
      untilTs: today00 - 1,
      includeDerivatives: false,
    });
    expect(dupRes.barsIngested).toBe(0);
    expect(foundation.getHotStats().hotBarCount).toBe(25);

    await foundation.close();
  });

  it("refreshMarketData clears gap cooldowns, heals internal gaps + tail lag, and immediately wakes reconnecting realtime stream", async () => {
    const dataDir = makeTempDir();
    const hMs = timeframeToMs("1h");
    const t0 = Date.UTC(2025, 0, 10, 0, 0, 0);
    const nowTs = t0 + 5 * hMs + 15 * 60_000; // latest closed bar is t0 + 4*hMs
    const instrumentId = "BINANCE:BTC-USDT-PERP";

    let historicalHealthy = false;
    let streamAttempts = 0;
    let deliveredSecondStreamTick = false;

    const feed: MarketFeed = {
      async fetchHistoricalBars(inst, tf, opts) {
        const res = await this.fetchHistoricalBarsWithMeta!(inst, tf, opts);
        return res.bars;
      },
      async fetchHistoricalBarsWithMeta(inst, tf, opts): Promise<HistoricalBarsFetchResult> {
        if (!historicalHealthy) {
          return { bars: [], coveredRanges: [], degraded: true };
        }
        const since = opts?.sinceTs ?? t0;
        const until = opts?.untilTs ?? t0 + 4 * hMs;
        const out: BarRecord[] = [];
        for (let ts = since; ts <= until; ts += hMs) {
          if (ts >= t0 && ts <= t0 + 4 * hMs) {
            out.push(makeBar(inst.instrumentId, tf, ts, ts + hMs));
          }
        }
        return {
          bars: out,
          coveredRanges: since <= until ? [{ startTs: since, endTs: until + hMs }] : [],
          degraded: false,
        };
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars(inst, tf, signal) {
        streamAttempts += 1;
        if (streamAttempts === 1) {
          throw new Error("Simulated stream disconnect");
        }
        deliveredSecondStreamTick = true;
        yield {
          instrumentId: inst.instrumentId,
          timeframe: tf,
          tsEvent: t0 + 5 * hMs,
          tsAvailable: nowTs,
          bar: makeBar(inst.instrumentId, tf, t0 + 5 * hMs, nowTs, "90100"),
          isBarClosed: false,
        };
        await new Promise<void>((resolve) => {
          if (signal?.aborted) {
            resolve();
            return;
          }
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      autoBackfillOnEmpty: true,
      degradedFetchCooldownMs: 60_000,
      initialBackoffMs: 60_000,
      maxBackoffMs: 60_000,
      now: () => nowTs,
    });

    await foundation.promoteToArchivedDataset(instrumentId, "manual_ingest");
    // Seed t0 and t0+2h (1 internal gap at t0+1h, plus tail lag for t0+3h and t0+4h)
    await foundation.ingestBar(makeBar(instrumentId, "1h", t0, t0 + hMs));
    await foundation.ingestBar(makeBar(instrumentId, "1h", t0 + 2 * hMs, t0 + 3 * hMs));

    // Trigger queryPit while unhealthy so background degraded gap cooldown is armed
    await foundation.queryPit({
      instrumentId,
      timeframe: "1h",
      cutoffTs: nowTs,
      limitBars: 200,
      includeDerivatives: false,
    });
    await new Promise((r) => setTimeout(r, 30));

    // Start realtime stream -> fails once and enters 60s RECONNECTING backoff
    const backfilledEvents: number[] = [];
    const unsubBackfill = foundation.onBarsBackfilled((ev) => {
      for (const b of ev.bars) {
        backfilledEvents.push(b.tsEvent);
      }
    });

    const iter = foundation.subscribeRealtime(instrumentId, "1h")[Symbol.asyncIterator]();
    const nextTickPromise = iter.next();

    const deadline = Date.now() + 2_000;
    while (
      Date.now() < deadline &&
      !foundation
        .getFeedStatuses()
        .some((s) => s.streamKey === `${instrumentId}:1h` && s.mode === "RECONNECTING")
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(streamAttempts).toBe(1);

    // Recover exchange and invoke refreshMarketData without waiting out the 60s backoff/cooldown
    historicalHealthy = true;
    const refreshRes = await foundation.refreshMarketData(instrumentId, "1h", 200);
    expect(refreshRes.instrumentId).toBe(instrumentId);
    expect(refreshRes.timeframe).toBe("1h");
    expect(refreshRes.barsIngested).toBe(3); // t0+1h internal gap + t0+3h + t0+4h tail
    expect(refreshRes.gapsHealed).toBe(1);
    expect(refreshRes.remainingGaps).toBe(0);
    expect(refreshRes.reconnectedStream).toBe(true);
    expect(refreshRes.degraded).toBe(false);
    expect(backfilledEvents.sort((a, b) => a - b)).toEqual([
      t0 + hMs,
      t0 + 3 * hMs,
      t0 + 4 * hMs,
    ]);

    const firstLive = await Promise.race([
      nextTickPromise,
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error("Timed out waiting for woken realtime stream")), 3_000),
      ),
    ]);
    expect(firstLive.done).toBe(false);
    expect(deliveredSecondStreamTick).toBe(true);
    expect(streamAttempts).toBe(2);

    unsubBackfill();
    await iter.return?.();
    await foundation.close();
  });

  // Provenance: Ticket 01 (SWR + Stale-If-Error + Cooldown + Single-Flight) | Scale: medium | Kind: spec
  it("returns local bars immediately via SWR while upstream blocks, emits catchup notification, and cools down repeated catchup/empty failures", async () => {
    const dataDir = makeTempDir();
    const h1Ms = timeframeToMs("1h");
    const m1Ms = timeframeToMs("1m");
    const t0 = Date.UTC(2026, 11, 8, 0, 0, 0);
    let clockTs = t0 + 5 * h1Ms + 10_000;

    const archivedId = "BINANCE:BTC-USDT-PERP";
    const unarchivedId = "BINANCE:SOL-USDT-PERP";

    let releaseBlockedFetch!: () => void;
    const blockedGate = new Promise<void>((resolve) => {
      releaseBlockedFetch = resolve;
    });
    let archivedFetchCalls = 0;
    let emptyFetchCalls = 0;
    let upstreamShouldFail = false;

    const feed: MarketFeed = {
      async fetchHistoricalBars(inst, tf, opts) {
        if (inst.instrumentId === archivedId) {
          archivedFetchCalls += 1;
          if (archivedFetchCalls === 1) {
            await blockedGate;
          }
          if (upstreamShouldFail) {
            throw new Error("Simulated upstream timeout");
          }
          const since = opts?.sinceTs ?? t0;
          const until = opts?.untilTs ?? clockTs;
          const out: BarRecord[] = [];
          for (let ts = since; ts <= until; ts += h1Ms) {
            if (ts <= t0 + 4 * h1Ms) {
              out.push(makeBar(inst.instrumentId, tf, ts, clockTs, "92000"));
            }
          }
          return out;
        }
        emptyFetchCalls += 1;
        throw new Error("Simulated empty store upstream timeout");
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
      now: () => clockTs,
    });

    await foundation.promoteToArchivedDataset(archivedId, "manual_ingest");
    await foundation.ingestBar(makeBar(archivedId, "1h", t0, t0 + h1Ms, "91000"));

    const backfilledEvents: Array<{ reason: string; tsList: number[] }> = [];
    const unsub = foundation.onBarsBackfilled((ev) => {
      backfilledEvents.push({
        reason: ev.reason,
        tsList: ev.bars.map((b) => b.tsEvent),
      });
    });

    // 1. Archived dataset has 1 local bar -> queryPit returns immediately even while upstream REST is blocked
    const startMs = Date.now();
    const swrArchived = await foundation.queryPit({
      instrumentId: archivedId,
      timeframe: "1h",
      cutoffTs: clockTs,
      limitBars: 200,
      includeDerivatives: false,
    });
    expect(Date.now() - startMs).toBeLessThan(500);
    expect(swrArchived.bars.map((b) => b.tsEvent)).toEqual([t0]);

    // Unblock upstream catchup -> emits bars_backfilled(catchup) and subsequent queryPit sees all 5 bars
    releaseBlockedFetch();
    for (let i = 0; i < 40 && backfilledEvents.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(backfilledEvents).toEqual([
      {
        reason: "catchup",
        tsList: [t0 + h1Ms, t0 + 2 * h1Ms, t0 + 3 * h1Ms, t0 + 4 * h1Ms],
      },
    ]);

    const afterCatchup = await foundation.queryPit({
      instrumentId: archivedId,
      timeframe: "1h",
      cutoffTs: clockTs,
      limitBars: 200,
      includeDerivatives: false,
    });
    expect(afterCatchup.bars).toHaveLength(5);

    // 2. Archived needsForwardCatchup failure cooldown: advance 4h so catchup is needed again while upstream fails
    upstreamShouldFail = true;
    clockTs += 4 * h1Ms;
    const callsBeforeCooldown = archivedFetchCalls;
    await foundation.queryPit({
      instrumentId: archivedId,
      timeframe: "1h",
      cutoffTs: clockTs,
      limitBars: 200,
      includeDerivatives: false,
    });
    for (let i = 0; i < 40 && archivedFetchCalls === callsBeforeCooldown; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(archivedFetchCalls).toBe(callsBeforeCooldown + 1);

    // Repeated query within 30s cooldown must NOT re-trigger upstream fetch
    clockTs += 10_000;
    await foundation.queryPit({
      instrumentId: archivedId,
      timeframe: "1h",
      cutoffTs: clockTs,
      limitBars: 200,
      includeDerivatives: false,
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(archivedFetchCalls).toBe(callsBeforeCooldown + 1);

    // After 30s cooldown expires and upstream recovers, background catchup runs again
    upstreamShouldFail = false;
    clockTs += 25_000;
    await foundation.queryPit({
      instrumentId: archivedId,
      timeframe: "1h",
      cutoffTs: clockTs,
      limitBars: 200,
      includeDerivatives: false,
    });
    for (let i = 0; i < 40 && archivedFetchCalls === callsBeforeCooldown + 1; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(archivedFetchCalls).toBe(callsBeforeCooldown + 2);

    // 3. Empty store first-screen fill failure cooldown (including across 1m bar rollover)
    clockTs = Math.floor(clockTs / m1Ms) * m1Ms + 50_000;
    const empty1 = await foundation.queryPit({
      instrumentId: unarchivedId,
      timeframe: "1m",
      cutoffTs: clockTs,
      limitBars: 100,
      includeDerivatives: false,
    });
    expect(empty1.bars).toEqual([]);
    expect(emptyFetchCalls).toBe(1);

    // Advance 20s across a 1m bar boundary while still within 30s cooldown -> must stay cooled down
    clockTs += 20_000;
    const empty2 = await foundation.queryPit({
      instrumentId: unarchivedId,
      timeframe: "1m",
      cutoffTs: clockTs,
      limitBars: 100,
      includeDerivatives: false,
    });
    expect(empty2.bars).toEqual([]);
    expect(emptyFetchCalls).toBe(1);
    expect(foundation.isArchivedInstrument(unarchivedId)).toBe(false);

    unsub();
    await foundation.close();
  });

  // Provenance: Ticket 01 (ensureRecentHistory single-flight exception isolation) | Scale: small | Kind: regression
  it("catches upstream errors inside ensureRecentHistory single-flight tasks so concurrent queryPit degrades cleanly without rejecting", async () => {
    const dataDir = makeTempDir();
    const t0 = Date.UTC(2026, 11, 8, 12, 0, 0);
    const targetId = "BINANCE:SOL-USDT-PERP";
    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    let fetchCalls = 0;

    const feed: MarketFeed = {
      async fetchHistoricalBars() {
        fetchCalls += 1;
        await gate;
        throw new Error("Simulated ECONNREFUSED / proxy failure");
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
      now: () => t0,
    });

    const ensurePromise = foundation.ensureRecentHistory(targetId, "15m", 200);
    await Promise.resolve();
    const queryPromise = foundation.queryPit({
      instrumentId: targetId,
      timeframe: "15m",
      cutoffTs: t0,
      limitBars: 200,
      includeDerivatives: false,
    });
    await Promise.resolve();
    releaseFetch();

    // Neither ensureRecentHistory nor the coalesced queryPit may throw/reject
    const [, view] = await Promise.all([ensurePromise, queryPromise]);
    expect(view.bars).toEqual([]);
    expect(fetchCalls).toBe(1);

    // Subsequent queryPit within cooldown stays degraded cleanly without retrying upstream
    const afterView = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "15m",
      cutoffTs: t0 + 5_000,
      limitBars: 200,
      includeDerivatives: false,
    });
    expect(afterView.bars).toEqual([]);
    expect(fetchCalls).toBe(1);

    await foundation.close();
  });

  it("awaitTailCatchup synchronously catches up archived and viewing-cache tail bars, respects timeout fallback, and catches up exact 1h/1M close boundaries", async () => {
    const h1Ms = timeframeToMs("1h");

    // 1. Archived dataset: default SWR returns immediately with stale tail; awaitTailCatchup catches up synchronously
    {
      const dataDir = makeTempDir();
      const t0 = Date.UTC(2026, 11, 10, 0, 0, 0);
      let clockTs = t0 + 2 * h1Ms + 10_000;
      const archivedId = "BINANCE:BTC-USDT-PERP";
      const swrId = "BINANCE:ETH-USDT-PERP";

      const feed: MarketFeed = {
        async fetchHistoricalBars(inst, tf, opts) {
          await new Promise((r) => setTimeout(r, 15));
          const since = opts?.sinceTs ?? t0;
          const until = opts?.untilTs ?? clockTs;
          const out: BarRecord[] = [];
          for (let ts = t0; ts <= t0 + h1Ms; ts += h1Ms) {
            if (ts >= since && ts <= until) {
              out.push(makeBar(inst.instrumentId, tf, ts, clockTs, "93000"));
            }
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
        now: () => clockTs,
      });

      await foundation.promoteToArchivedDataset(archivedId, "manual_ingest");
      await foundation.ingestBar(makeBar(archivedId, "1h", t0, t0 + h1Ms, "91000"));
      await foundation.promoteToArchivedDataset(swrId, "manual_ingest");
      await foundation.ingestBar(makeBar(swrId, "1h", t0, t0 + h1Ms, "3100"));

      // Omitting awaitTailCatchup keeps immediate SWR behavior
      const swrView = await foundation.queryPit({
        instrumentId: swrId,
        timeframe: "1h",
        cutoffTs: clockTs,
        limitBars: 200,
        includeDerivatives: false,
      });
      expect(swrView.bars.map((b) => b.tsEvent)).toEqual([t0]);

      // awaitTailCatchup=true catches up the single newly closed bar (1h + 10s < 2*1h old threshold) synchronously
      const syncView = await foundation.queryPit({
        instrumentId: archivedId,
        timeframe: "1h",
        cutoffTs: clockTs,
        limitBars: 200,
        includeDerivatives: false,
        awaitTailCatchup: true,
      });
      expect(syncView.bars.map((b) => b.tsEvent)).toEqual([t0, t0 + h1Ms]);

      await foundation.close();
    }

    // 2. Non-archived viewing cache dataset: awaitTailCatchup catches up tail bar synchronously
    {
      const dataDir = makeTempDir();
      const t0 = Date.UTC(2026, 11, 10, 4, 0, 0);
      let clockTs = t0 + h1Ms + 10_000;
      const viewingId = "BINANCE:SOL-USDT-PERP";

      const feed: MarketFeed = {
        async fetchHistoricalBars(inst, tf, opts) {
          const since = opts?.sinceTs ?? t0;
          const until = opts?.untilTs ?? clockTs;
          const out: BarRecord[] = [];
          for (let ts = t0; ts <= t0 + h1Ms; ts += h1Ms) {
            if (ts >= since && ts <= until && ts + h1Ms <= clockTs) {
              out.push(makeBar(inst.instrumentId, tf, ts, clockTs, "180"));
            }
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
        now: () => clockTs,
      });

      const initial = await foundation.queryPit({
        instrumentId: viewingId,
        timeframe: "1h",
        cutoffTs: clockTs,
        limitBars: 50,
        includeDerivatives: false,
      });
      expect(initial.bars.map((b) => b.tsEvent)).toEqual([t0]);
      expect(foundation.isArchivedInstrument(viewingId)).toBe(false);

      clockTs = t0 + 2 * h1Ms + 15_000;
      const view = await foundation.queryPit({
        instrumentId: viewingId,
        timeframe: "1h",
        cutoffTs: clockTs,
        limitBars: 50,
        includeDerivatives: false,
        awaitTailCatchup: true,
      });
      expect(view.bars.map((b) => b.tsEvent)).toEqual([t0, t0 + h1Ms]);
      expect(foundation.isArchivedInstrument(viewingId)).toBe(false);

      await foundation.close();
    }

    // 3. Slow upstream degrades gracefully on awaitTailCatchupTimeoutMs without throwing
    {
      const dataDir = makeTempDir();
      const t0 = Date.UTC(2026, 11, 10, 8, 0, 0);
      const clockTs = t0 + 2 * h1Ms + 10_000;
      const slowId = "BINANCE:BTC-USDT-PERP";
      let releaseSlow!: () => void;
      const slowGate = new Promise<void>((resolve) => {
        releaseSlow = resolve;
      });

      const feed: MarketFeed = {
        async fetchHistoricalBars() {
          await slowGate;
          return [];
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
        awaitTailCatchupTimeoutMs: 40,
        now: () => clockTs,
      });

      await foundation.promoteToArchivedDataset(slowId, "manual_ingest");
      await foundation.ingestBar(makeBar(slowId, "1h", t0, t0 + h1Ms, "91000"));

      const timedOutView = await foundation.queryPit({
        instrumentId: slowId,
        timeframe: "1h",
        cutoffTs: clockTs,
        limitBars: 50,
        includeDerivatives: false,
        awaitTailCatchup: true,
      });
      expect(timedOutView.bars.map((b) => b.tsEvent)).toEqual([t0]);

      releaseSlow();
      await foundation.close();
    }

    // 4. Exact 1M close boundary catches up 28-day February bar (where cutoffTs - maxPersisted < 2 * 30d)
    {
      const dataDir = makeTempDir();
      const janTs = Date.UTC(2025, 0, 1);
      const febTs = Date.UTC(2025, 1, 1);
      const marClockTs = Date.UTC(2025, 2, 1, 0, 10, 0);
      const monthlyId = "BINANCE:BTC-USDT-PERP";

      const feed: MarketFeed = {
        async fetchHistoricalBars(inst, tf, opts) {
          if (tf === "1M" && (opts?.sinceTs ?? 0) <= febTs && (opts?.untilTs ?? marClockTs) >= febTs) {
            return [makeBar(inst.instrumentId, "1M", febTs, marClockTs, "84000")];
          }
          return [];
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
        now: () => marClockTs,
      });

      await foundation.promoteToArchivedDataset(monthlyId, "manual_ingest");
      await foundation.ingestBar(makeBar(monthlyId, "1M", janTs, febTs, "95000"));

      const monthlyView = await foundation.queryPit({
        instrumentId: monthlyId,
        timeframe: "1M",
        cutoffTs: marClockTs,
        limitBars: 12,
        includeDerivatives: false,
        awaitTailCatchup: true,
      });
      expect(monthlyView.bars.map((b) => b.tsEvent)).toEqual([janTs, febTs]);

      await foundation.close();
    }
  });

  it("detects stale derivative tails and triggers incremental warmup near the stale tail", async () => {
    const dataDir = makeTempDir();
    const hourMs = timeframeToMs("1h");
    const dayMs = 24 * hourMs;
    const endTs = Date.UTC(2026, 11, 19, 14, 0, 0);
    const startTs = endTs - 10 * dayMs;
    const staleTailTs = endTs - 30 * hourMs;
    const perpId = "BINANCE:BTC-USDT-PERP";
    const derivCalls: Array<{ sinceTs?: number; untilTs?: number; granularity?: string }> = [];

    const feed: MarketFeed = {
      async fetchHistoricalBars(inst, tf, opts) {
        const tfMs = timeframeToMs(tf);
        const out: BarRecord[] = [];
        const s = opts?.sinceTs ?? startTs;
        const u = opts?.untilTs ?? endTs;
        for (let ts = Math.ceil(s / tfMs) * tfMs; ts <= u; ts += tfMs) {
          out.push(makeBar(inst.instrumentId, tf, ts, endTs));
        }
        return out;
      },
      async fetchHistoricalDerivatives(inst, _kinds, opts) {
        derivCalls.push({
          sinceTs: opts?.sinceTs,
          untilTs: opts?.untilTs,
          granularity: opts?.granularity,
        });
        return [
          {
            instrumentId: inst.instrumentId,
            kind: "open_interest",
            granularity: opts?.granularity ?? "1h",
            tsEvent: endTs - hourMs,
            tsAvailable: endTs,
            value: assertDecimalStr("1050"),
          },
          {
            instrumentId: inst.instrumentId,
            kind: "funding_rate",
            granularity: "settlement",
            tsEvent: endTs - 6 * hourMs,
            tsAvailable: endTs,
            value: assertDecimalStr("0.0001"),
          },
        ];
      },
      async *streamBars() {},
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      autoBackfillOnEmpty: true,
      now: () => endTs,
    });
    await foundation.promoteToArchivedDataset(perpId, "manual_ingest");

    // Seed contiguous 1h bars across the 10-day window
    for (let ts = startTs; ts < endTs; ts += hourMs) {
      await foundation.ingestBar(makeBar(perpId, "1h", ts, endTs));
    }
    // Seed head coverage + stale 1h derivative & settled funding tail (30h old), plus fresh live mark_price
    await foundation.ingestDerivative({
      instrumentId: perpId,
      kind: "open_interest",
      granularity: "1h",
      tsEvent: startTs,
      tsAvailable: endTs,
      value: assertDecimalStr("1000"),
    });
    await foundation.ingestDerivative({
      instrumentId: perpId,
      kind: "open_interest",
      granularity: "1h",
      tsEvent: staleTailTs,
      tsAvailable: endTs,
      value: assertDecimalStr("1020"),
    });
    await foundation.ingestDerivative({
      instrumentId: perpId,
      kind: "mark_price",
      granularity: "1h",
      tsEvent: startTs,
      tsAvailable: endTs,
      value: assertDecimalStr("45000"),
    });
    await foundation.ingestDerivative({
      instrumentId: perpId,
      kind: "mark_price",
      granularity: "1h",
      tsEvent: staleTailTs,
      tsAvailable: endTs,
      value: assertDecimalStr("46000"),
    });
    await foundation.ingestDerivative({
      instrumentId: perpId,
      kind: "funding_rate",
      granularity: "settlement",
      tsEvent: staleTailTs,
      tsAvailable: endTs,
      value: assertDecimalStr("0.00012"),
    });
    await foundation.ingestDerivative({
      instrumentId: perpId,
      kind: "mark_price",
      tsEvent: endTs - 60_000,
      tsAvailable: endTs,
      value: assertDecimalStr("47000"),
    });

    await foundation.queryPit({
      instrumentId: perpId,
      timeframe: "1h",
      cutoffTs: endTs,
      limitBars: 240,
      includeDerivatives: true,
    });
    // Wait briefly for background warmup promise
    await new Promise((resolve) => setTimeout(resolve, 30));
    await foundation.close();

    expect(derivCalls.length).toBeGreaterThanOrEqual(1);
    const call = derivCalls[0]!;
    expect(call.granularity).toBe("1h");
    // Must be incremental near staleTailTs (within 2h before staleTailTs), NOT re-fetching all 10 days
    expect(call.sinceTs).toBeGreaterThanOrEqual(staleTailTs - 2 * hourMs);
    expect(call.sinceTs).toBeLessThanOrEqual(staleTailTs);
  });

  it("retries failed pendingGapWindows in subscribeRealtime via backoff timer without waiting for next bar close", async () => {
    const dataDir = makeTempDir();
    const minMs = 60_000;
    const t0 = Date.UTC(2026, 11, 20, 10, 0, 0);
    const btcId = "BINANCE:BTC-USDT-PERP";
    let fetchAttempt = 0;
    let pushTick!: (tick: MarketTickEvent) => void;
    let stopStream!: () => void;
    const feed: MarketFeed = {
      async fetchHistoricalBars(inst, tf, opts) {
        fetchAttempt += 1;
        if (fetchAttempt === 1) {
          throw new Error("transient proxy failure");
        }
        const since = opts?.sinceTs ?? t0;
        const until = opts?.untilTs ?? t0 + 2 * minMs;
        const bars: BarRecord[] = [];
        for (let ts = t0 + minMs; ts <= t0 + 2 * minMs; ts += minMs) {
          if (ts >= since && ts <= until) {
            bars.push(makeBar(inst.instrumentId, tf, ts, ts + minMs, "95100"));
          }
        }
        return bars;
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars(_inst, _tf, signal) {
        const queue: MarketTickEvent[] = [];
        let wake: (() => void) | null = null;
        let ended = false;
        pushTick = (tick) => {
          queue.push(tick);
          wake?.();
          wake = null;
        };
        stopStream = () => {
          ended = true;
          wake?.();
          wake = null;
        };
        signal?.addEventListener("abort", stopStream, { once: true });
        while (!ended && !signal?.aborted) {
          while (queue.length > 0) {
            yield queue.shift()!;
          }
          if (ended || signal?.aborted) break;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      },
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      autoBackfillOnEmpty: false,
      feedMode: "LIVE",
      gapRetryBaseMs: 30,
      gapRetryMaxMs: 60,
      barStreamWatchdogIntervalMs: 0,
      now: () => t0 + 3 * minMs + 5_000,
    });
    await foundation.promoteToArchivedDataset(btcId, "manual_ingest");
    await foundation.ingestBar(makeBar(btcId, "1m", t0, t0 + minMs, "95000"));
    const backfilled: BarRecord[] = [];
    foundation.onBarsBackfilled((event) => backfilled.push(...event.bars));

    const ac = new AbortController();
    const pump = (async () => {
      for await (const _tick of foundation.subscribeRealtime(btcId, "1m", {
        signal: ac.signal,
        persistTarget: "auto",
        healPreSubscriptionGap: true,
        healDerivatives: false,
      })) {
        // drain
      }
    })();

    // First intra-bar tick jumps past t0+1m and t0+2m; initial REST fails and must retry via timer
    await new Promise((r) => setTimeout(r, 20));
    pushTick({
      instrumentId: btcId,
      timeframe: "1m",
      tsEvent: t0 + 3 * minMs,
      tsAvailable: t0 + 3 * minMs + 5_000,
      bar: { ...makeBar(btcId, "1m", t0 + 3 * minMs, t0 + 3 * minMs + 5_000, "95200"), isClosed: false },
      isBarClosed: false,
    });

    await new Promise((r) => setTimeout(r, 150));
    ac.abort();
    await pump;
    await foundation.close();

    expect(fetchAttempt).toBeGreaterThanOrEqual(2);
    expect(backfilled.map((b) => b.tsEvent)).toEqual([t0 + minMs, t0 + 2 * minMs]);
  });

  it("appends contiguous in-memory live forming bar only on eligible live queryPit calls", async () => {
    const dataDir = makeTempDir();
    const hMs = 3_600_000;
    const t0 = Date.UTC(2026, 11, 20, 10, 0, 0);
    const btcId = "BINANCE:BTC-USDT-PERP";
    let pushTick!: (tick: MarketTickEvent) => void;
    const feed: MarketFeed = {
      async fetchHistoricalBars() {
        return [];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars(_inst, _tf, signal) {
        const queue: MarketTickEvent[] = [];
        let wake: (() => void) | null = null;
        pushTick = (tick) => {
          queue.push(tick);
          wake?.();
          wake = null;
        };
        signal?.addEventListener("abort", () => {
          wake?.();
          wake = null;
        }, { once: true });
        while (!signal?.aborted) {
          while (queue.length > 0) yield queue.shift()!;
          if (signal?.aborted) break;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      },
    };
    let clockTs = t0 + hMs + 10_000;
    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      autoBackfillOnEmpty: false,
      feedMode: "LIVE",
      barStreamWatchdogIntervalMs: 0,
      now: () => clockTs,
    });
    await foundation.promoteToArchivedDataset(btcId, "manual_ingest");
    await foundation.ingestBar(makeBar(btcId, "1h", t0, t0 + hMs, "94000"));

    const ac = new AbortController();
    const pump = (async () => {
      for await (const _tick of foundation.subscribeRealtime(btcId, "1h", {
        signal: ac.signal,
        persistTarget: "auto",
        healPreSubscriptionGap: false,
        healDerivatives: false,
      })) {
        // drain
      }
    })();
    await new Promise((r) => setTimeout(r, 20));
    pushTick({
      instrumentId: btcId,
      timeframe: "1h",
      tsEvent: t0 + hMs,
      tsAvailable: clockTs,
      bar: { ...makeBar(btcId, "1h", t0 + hMs, clockTs, "94500"), isClosed: false },
      isBarClosed: false,
    });
    await new Promise((r) => setTimeout(r, 20));

    // Eligible live query appends contiguous forming bar
    const withForming = await foundation.queryPit({
      instrumentId: btcId,
      timeframe: "1h",
      cutoffTs: clockTs,
      limitBars: 10,
      includeDerivatives: false,
      includeLiveFormingBar: true,
    });
    expect(withForming.bars.map((b) => [b.tsEvent, b.isClosed])).toEqual([
      [t0, true],
      [t0 + hMs, false],
    ]);

    // strictCutoff, localOnly, beforeTs, and freezeEvidenceSnapshot must never include unclosed forming bar
    const strict = await foundation.queryPit({
      instrumentId: btcId,
      timeframe: "1h",
      cutoffTs: clockTs,
      limitBars: 10,
      includeDerivatives: false,
      strictCutoff: true,
      includeLiveFormingBar: true,
    });
    expect(strict.bars.map((b) => b.tsEvent)).toEqual([t0]);
    const local = await foundation.queryPit({
      instrumentId: btcId,
      timeframe: "1h",
      cutoffTs: clockTs,
      limitBars: 10,
      includeDerivatives: false,
      localOnly: true,
      includeLiveFormingBar: true,
    });
    expect(local.bars.map((b) => b.tsEvent)).toEqual([t0]);
    const snapshot = await foundation.freezeEvidenceSnapshot(
      {
        instrumentId: btcId,
        timeframe: "1h",
        cutoffTs: clockTs,
        limitBars: 10,
        includeDerivatives: false,
        includeLiveFormingBar: true,
      },
      "MANUAL_VIEW",
    );
    expect(snapshot.barCount).toBe(1);

    // Non-contiguous forming bar (across an unhealed gap) must never be appended
    clockTs = t0 + 3 * hMs + 10_000;
    pushTick({
      instrumentId: btcId,
      timeframe: "1h",
      tsEvent: t0 + 3 * hMs,
      tsAvailable: clockTs,
      bar: { ...makeBar(btcId, "1h", t0 + 3 * hMs, clockTs, "94900"), isClosed: false },
      isBarClosed: false,
    });
    await new Promise((r) => setTimeout(r, 40));
    const acrossGap = await foundation.queryPit({
      instrumentId: btcId,
      timeframe: "1h",
      cutoffTs: clockTs,
      limitBars: 10,
      includeDerivatives: false,
      includeLiveFormingBar: true,
    });
    expect(acrossGap.bars.map((b) => b.tsEvent)).toEqual([t0]);

    ac.abort();
    await pump;
    await foundation.close();
  });

  it("retries degraded background SWR catchup and timed-out awaitTailCatchup after cooldown", async () => {
    const hMs = 3_600_000;
    const t0 = Date.UTC(2026, 11, 20, 8, 0, 0);
    const nowTs = t0 + 2 * hMs + 10_000;
    const btcId = "BINANCE:BTC-USDT-PERP";

    // Instance 1: Degraded immediate error path
    {
      let clockTs = nowTs;
      let calls = 0;
      const foundation = new TalariaDataFoundation({
        dataDir: makeTempDir(),
        feed: {
          async fetchHistoricalBars(inst, tf) {
            calls += 1;
            if (calls === 1) {
              throw new Error("temporary network outage");
            }
            return [makeBar(inst.instrumentId, tf, t0 + hMs, clockTs, "92000")];
          },
          async fetchHistoricalDerivatives() {
            return [];
          },
          async *streamBars() {},
        },
        autoBackfillOnEmpty: true,
        degradedFetchCooldownMs: 20,
        awaitTailCatchupTimeoutMs: 200,
        backgroundCatchupMaxRetries: 3,
        now: () => clockTs,
      });
      await foundation.promoteToArchivedDataset(btcId, "manual_ingest");
      await foundation.ingestBar(makeBar(btcId, "1h", t0, t0 + hMs, "91000"));
      const backfilled: BarRecord[] = [];
      foundation.onBarsBackfilled((event) => backfilled.push(...event.bars));

      const firstView = await foundation.queryPit({
        instrumentId: btcId,
        timeframe: "1h",
        cutoffTs: clockTs,
        limitBars: 20,
        includeDerivatives: false,
        awaitTailCatchup: true,
      });
      expect(firstView.bars.map((b) => b.tsEvent)).toEqual([t0]);
      clockTs += 100;
      await new Promise((r) => setTimeout(r, 450));
      expect(calls).toBeGreaterThanOrEqual(2);
      expect(backfilled.map((b) => b.tsEvent)).toEqual([t0 + hMs]);
      await foundation.close();
    }

    // Instance 2: Independent timed-out awaitTailCatchup path (call 1 hangs past 40ms timeout)
    {
      let clockTs = nowTs;
      let calls = 0;
      const foundation = new TalariaDataFoundation({
        dataDir: makeTempDir(),
        feed: {
          async fetchHistoricalBars(inst, tf) {
            calls += 1;
            if (calls === 1) {
              await new Promise((r) => setTimeout(r, 120));
              throw new Error("slow timeout error");
            }
            return [makeBar(inst.instrumentId, tf, t0 + hMs, clockTs, "92000")];
          },
          async fetchHistoricalDerivatives() {
            return [];
          },
          async *streamBars() {},
        },
        autoBackfillOnEmpty: true,
        degradedFetchCooldownMs: 20,
        awaitTailCatchupTimeoutMs: 40,
        backgroundCatchupMaxRetries: 3,
        now: () => clockTs,
      });
      await foundation.promoteToArchivedDataset(btcId, "manual_ingest");
      await foundation.ingestBar(makeBar(btcId, "1h", t0, t0 + hMs, "91000"));
      const backfilled: BarRecord[] = [];
      foundation.onBarsBackfilled((event) => backfilled.push(...event.bars));

      const timedOutView = await foundation.queryPit({
        instrumentId: btcId,
        timeframe: "1h",
        cutoffTs: clockTs,
        limitBars: 20,
        includeDerivatives: false,
        awaitTailCatchup: true,
      });
      expect(timedOutView.bars.map((b) => b.tsEvent)).toEqual([t0]);
      await new Promise((r) => setTimeout(r, 180));
      clockTs += 100;
      await new Promise((r) => setTimeout(r, 450));
      expect(calls).toBeGreaterThanOrEqual(2);
      expect(backfilled.map((b) => b.tsEvent)).toEqual([t0 + hMs]);
      await foundation.close();
    }
  });

  it("keeps live WS ticks flowing, reports STALE + EXCHANGE_GEO_BLOCKED, stops retries, and skips persisting gapped closed bars on HTTP 451 during gap heal; exits BACKFILLING to STALE on transient errors", async () => {
    const minMs = 60_000;
    const t0 = Date.UTC(2026, 11, 20, 10, 0, 0);
    const btcId = "BINANCE:BTC-USDT-PERP";

    // Case 1 (Decision A1): HTTP 451 access-blocked during gap heal -> keeps live WS alive, STALE + EXCHANGE_GEO_BLOCKED, stops retries, does NOT persist gapped bar
    {
      const dataDir = makeTempDir();
      let fetchCalls = 0;
      const reportedAnomalies: Array<{ readonly code: string; readonly category: string }> = [];
      const healthSpy = {
        reportAnomaly(input: { readonly code: string; readonly category: string }) {
          reportedAnomalies.push({ code: input.code, category: input.category });
        },
        resolveAnomaly() {},
        recordComponentCheck() {},
      };
      const manual = createManualTickStream();
      const feed: MarketFeed = {
        async fetchHistoricalBars() {
          fetchCalls += 1;
          throw new ExchangeAccessBlockedError({
            venue: "binance",
            scope: "fapi",
            status: 451,
            code: "EXCHANGE_GEO_BLOCKED",
            message: "Binance FAPI geo-blocked (HTTP 451)",
          });
        },
        async fetchHistoricalDerivatives() {
          return [];
        },
        streamBars: manual.streamBars,
      };

      const foundation = new TalariaDataFoundation({
        dataDir,
        feed,
        health: healthSpy,
        autoBackfillOnEmpty: false,
        feedMode: "LIVE",
        gapRetryBaseMs: 20,
        gapRetryMaxMs: 40,
        gapRetryMaxAttempts: 3,
        barStreamWatchdogIntervalMs: 0,
        now: () => t0 + 3 * minMs + 5_000,
      });
      await foundation.promoteToArchivedDataset(btcId, "manual_ingest");
      await foundation.ingestBar(makeBar(btcId, "1m", t0, t0 + minMs, "95000"));
      const receivedTicks: MarketTickEvent[] = [];
      const ac = new AbortController();
      const pump = (async () => {
        for await (const tick of foundation.subscribeRealtime(btcId, "1m", {
          signal: ac.signal,
          persistTarget: "auto",
          healPreSubscriptionGap: true,
          healDerivatives: false,
        })) {
          receivedTicks.push(tick);
        }
      })();
      await manual.ready;
      manual.push({
        instrumentId: btcId,
        timeframe: "1m",
        tsEvent: t0 + 3 * minMs,
        tsAvailable: t0 + 3 * minMs + 5_000,
        bar: { ...makeBar(btcId, "1m", t0 + 3 * minMs, t0 + 3 * minMs + 5_000, "95200"), isClosed: false },
        isBarClosed: false,
      });
      await new Promise((r) => setTimeout(r, 80));

      // Subsequent closed bar and live forming tick sent after REST 451:
      // closed bar must NOT be persisted (no sandwich gap), while live forming ticks keep flowing uninterrupted.
      manual.push({
        instrumentId: btcId,
        timeframe: "1m",
        tsEvent: t0 + 3 * minMs,
        tsAvailable: t0 + 4 * minMs,
        bar: makeBar(btcId, "1m", t0 + 3 * minMs, t0 + 4 * minMs, "95300"),
        isBarClosed: true,
      });
      manual.push({
        instrumentId: btcId,
        timeframe: "1m",
        tsEvent: t0 + 4 * minMs,
        tsAvailable: t0 + 4 * minMs + 2_000,
        bar: { ...makeBar(btcId, "1m", t0 + 4 * minMs, t0 + 4 * minMs + 2_000, "95400"), isClosed: false },
        isBarClosed: false,
      });
      await new Promise((r) => setTimeout(r, 120));

      const status = foundation.getFeedStatuses().find((s) => s.streamKey === `${btcId}:1m`);
      expect(status?.mode).toBe("STALE");
      expect(status?.message).toContain("451");
      expect(reportedAnomalies.some((a) => a.code === "EXCHANGE_GEO_BLOCKED")).toBe(true);
      expect(fetchCalls).toBe(1);
      expect(
        receivedTicks.some(
          (t) => t.tsEvent === t0 + 4 * minMs && !t.isBarClosed && t.bar.close === "95400",
        ),
      ).toBe(true);
      const stored = await foundation.queryPit({
        instrumentId: btcId,
        timeframe: "1m",
        cutoffTs: t0 + 5 * minMs,
        limitBars: 10,
        strictCutoff: true,
        includeDerivatives: false,
      });
      expect(stored.bars.map((b) => b.tsEvent)).toEqual([t0]);

      ac.abort();
      await pump;
      await foundation.close();
    }

    // Case 2: Transient error -> exits BACKFILLING into STALE with bounded retries
    {
      const dataDir = makeTempDir();
      let fetchCalls = 0;
      const manual = createManualTickStream();
      const feed: MarketFeed = {
        async fetchHistoricalBars() {
          fetchCalls += 1;
          throw new Error("transient reset");
        },
        async fetchHistoricalDerivatives() {
          return [];
        },
        streamBars: manual.streamBars,
      };

      const foundation = new TalariaDataFoundation({
        dataDir,
        feed,
        autoBackfillOnEmpty: false,
        feedMode: "LIVE",
        gapRetryBaseMs: 20,
        gapRetryMaxMs: 30,
        gapRetryMaxAttempts: 2,
        barStreamWatchdogIntervalMs: 0,
        now: () => t0 + 3 * minMs + 5_000,
      });
      await foundation.promoteToArchivedDataset(btcId, "manual_ingest");
      await foundation.ingestBar(makeBar(btcId, "1m", t0, t0 + minMs, "95000"));
      const ac = new AbortController();
      const pump = (async () => {
        for await (const _tick of foundation.subscribeRealtime(btcId, "1m", {
          signal: ac.signal,
          persistTarget: "auto",
          healPreSubscriptionGap: true,
          healDerivatives: false,
        })) {
          // drain
        }
      })();
      await manual.ready;
      manual.push({
        instrumentId: btcId,
        timeframe: "1m",
        tsEvent: t0 + 3 * minMs,
        tsAvailable: t0 + 3 * minMs + 5_000,
        bar: { ...makeBar(btcId, "1m", t0 + 3 * minMs, t0 + 3 * minMs + 5_000, "95200"), isClosed: false },
        isBarClosed: false,
      });
      await new Promise((r) => setTimeout(r, 220));

      const status = foundation.getFeedStatuses().find((s) => s.streamKey === `${btcId}:1m`);
      expect(status?.mode).toBe("STALE");
      expect(fetchCalls).toBe(3); // initial + 2 bounded retries

      ac.abort();
      await pump;
      await foundation.close();
    }
  });

  it("retains deferred closed bar, reports storage anomaly on transient persist failure, and persists it on retry", async () => {
    const minMs = 60_000;
    const t0 = Date.UTC(2026, 11, 20, 10, 0, 0);
    const btcId = "BINANCE:BTC-USDT-PERP";
    const dataDir = makeTempDir();
    const reportedAnomalies: Array<{ readonly code: string; readonly category: string }> = [];
    const resolvedAnomalies: Array<{ readonly code: string }> = [];
    const healthSpy = {
      reportAnomaly(input: { readonly code: string; readonly category: string }) {
        reportedAnomalies.push({ code: input.code, category: input.category });
      },
      resolveAnomaly(input: { readonly code: string }) {
        resolvedAnomalies.push({ code: input.code });
      },
      recordComponentCheck() {},
    };
    const manual = createManualTickStream();
    const feed: MarketFeed = {
      async fetchHistoricalBars(inst, tf) {
        return [makeBar(inst.instrumentId, tf, t0 + minMs, t0 + 2 * minMs, "95100")];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      streamBars: manual.streamBars,
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      health: healthSpy,
      autoBackfillOnEmpty: false,
      feedMode: "LIVE",
      gapRetryBaseMs: 25,
      gapRetryMaxMs: 50,
      gapRetryMaxAttempts: 3,
      barStreamWatchdogIntervalMs: 0,
      now: () => t0 + 3 * minMs + 1_000,
    });
    await foundation.promoteToArchivedDataset(btcId, "manual_ingest");
    await foundation.ingestBar(makeBar(btcId, "1m", t0, t0 + minMs, "95000"));

    const internal = foundation as unknown as {
      persistClosedBarForTier: (bar: BarRecord, target: "hot" | "viewing") => Promise<void>;
    };
    const originalPersist = internal.persistClosedBarForTier.bind(foundation);
    let deferredPersistAttempts = 0;
    internal.persistClosedBarForTier = async (bar, target) => {
      if (bar.tsEvent === t0 + 2 * minMs) {
        deferredPersistAttempts += 1;
        if (deferredPersistAttempts === 1) {
          throw new Error("transient hot store write failure");
        }
      }
      await originalPersist(bar, target);
    };

    const ac = new AbortController();
    const pump = (async () => {
      for await (const _tick of foundation.subscribeRealtime(btcId, "1m", {
        signal: ac.signal,
        persistTarget: "auto",
        healPreSubscriptionGap: true,
        healDerivatives: false,
      })) {
        // drain
      }
    })();
    await manual.ready;

    // Closed bar t0 + 2m arrives while lastClosedTsEvent is t0 -> gap [t0+1m] backfilled,
    // then t0 + 2m enters drainDeferredClosedBars.
    manual.push({
      instrumentId: btcId,
      timeframe: "1m",
      tsEvent: t0 + 2 * minMs,
      tsAvailable: t0 + 3 * minMs,
      bar: makeBar(btcId, "1m", t0 + 2 * minMs, t0 + 3 * minMs, "95200"),
      isBarClosed: true,
    });

    await new Promise((r) => setTimeout(r, 200));

    expect(deferredPersistAttempts).toBe(2);
    expect(
      reportedAnomalies.some(
        (a) => a.category === "storage" && a.code === "STORAGE_PERSIST_FAILED",
      ),
    ).toBe(true);
    expect(resolvedAnomalies.some((a) => a.code === "STORAGE_PERSIST_FAILED")).toBe(true);

    const stored = await foundation.queryPit({
      instrumentId: btcId,
      timeframe: "1m",
      cutoffTs: t0 + 5 * minMs,
      limitBars: 10,
      strictCutoff: true,
      includeDerivatives: false,
    });
    expect(stored.bars.map((b) => b.tsEvent)).toEqual([t0, t0 + minMs, t0 + 2 * minMs]);

    ac.abort();
    await pump;
    await foundation.close();
  });

  it("does not overwrite RECONNECTING with LIVE when gap retry succeeds during WS backoff, and respects RateLimitCooldownError without burning normal retries", async () => {
    const minMs = 60_000;
    const t0 = Date.UTC(2026, 11, 20, 10, 0, 0);
    const btcId = "BINANCE:BTC-USDT-PERP";
    let clockTs = t0 + 3 * minMs + 5_000;
    const dataDir = makeTempDir();
    const manual = createManualTickStream();
    let fetchCalls = 0;

    const feed: MarketFeed = {
      async fetchHistoricalBars(inst, tf) {
        fetchCalls += 1;
        if (fetchCalls === 1) {
          throw new RateLimitCooldownError({
            venue: "binance",
            scope: "fapi",
            retryUntilTs: clockTs + 80,
            status: 429,
            code: "RATE_LIMIT_EXCEEDED",
            message: "429 rate limited",
          });
        }
        if (fetchCalls === 2) {
          throw new Error("normal transient failure");
        }
        return [
          makeBar(inst.instrumentId, tf, t0 + minMs, clockTs, "95100"),
          makeBar(inst.instrumentId, tf, t0 + 2 * minMs, clockTs, "95200"),
        ];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      streamBars: manual.streamBars,
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      autoBackfillOnEmpty: false,
      feedMode: "LIVE",
      initialBackoffMs: 2_000,
      maxBackoffMs: 2_000,
      gapRetryBaseMs: 15,
      gapRetryMaxMs: 30,
      gapRetryMaxAttempts: 1,
      barStreamWatchdogIntervalMs: 0,
      now: () => clockTs,
    });
    await foundation.promoteToArchivedDataset(btcId, "manual_ingest");
    await foundation.ingestBar(makeBar(btcId, "1m", t0, t0 + minMs, "95000"));
    const ac = new AbortController();
    const pump = (async () => {
      for await (const _tick of foundation.subscribeRealtime(btcId, "1m", {
        signal: ac.signal,
        persistTarget: "auto",
        healPreSubscriptionGap: true,
        healDerivatives: false,
      })) {
        // drain
      }
    })();
    await manual.ready;
    manual.push({
      instrumentId: btcId,
      timeframe: "1m",
      tsEvent: t0 + 3 * minMs,
      tsAvailable: clockTs,
      bar: { ...makeBar(btcId, "1m", t0 + 3 * minMs, clockTs, "95300"), isClosed: false },
      isBarClosed: false,
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(fetchCalls).toBe(1);
    // Drop WS into RECONNECTING backoff while the rate-limit retry timer is still pending
    manual.fail(new Error("ws dropped"));
    await new Promise((r) => setTimeout(r, 40));
    expect(foundation.getFeedStatuses().find((s) => s.streamKey === `${btcId}:1m`)?.mode).toBe("RECONNECTING");

    // Advance past rate-limit retryUntilTs + 250ms slack and the follow-up normal retry:
    // call 1 = 429, call 2 = normal transient error, call 3 = succeeds; stream stays RECONNECTING
    clockTs += 400;
    await new Promise((r) => setTimeout(r, 450));
    expect(fetchCalls).toBe(3);
    expect(foundation.getFeedStatuses().find((s) => s.streamKey === `${btcId}:1m`)?.mode).toBe("RECONNECTING");

    ac.abort();
    await pump;
    await foundation.close();
  });

  it("enforces limitBars: 1 and 10s stale-preview guard in appendLiveFormingBarIfEligible", async () => {
    const minMs = 60_000;
    const t0 = Date.UTC(2026, 11, 20, 10, 0, 0);
    let clockTs = t0 + minMs + 2_000;
    const btcId = "BINANCE:BTC-USDT-PERP";
    const manual = createManualTickStream();
    const foundation = new TalariaDataFoundation({
      dataDir: makeTempDir(),
      feed: {
        async fetchHistoricalBars() {
          return [];
        },
        async fetchHistoricalDerivatives() {
          return [];
        },
        streamBars: manual.streamBars,
      },
      autoBackfillOnEmpty: false,
      feedMode: "LIVE",
      barStreamWatchdogIntervalMs: 0,
      now: () => clockTs,
    });
    await foundation.promoteToArchivedDataset(btcId, "manual_ingest");
    await foundation.ingestBar(makeBar(btcId, "1m", t0, t0 + minMs, "95000"));
    const ac = new AbortController();
    const pump = (async () => {
      for await (const _tick of foundation.subscribeRealtime(btcId, "1m", {
        signal: ac.signal,
        persistTarget: "auto",
        healPreSubscriptionGap: false,
        healDerivatives: false,
      })) {
        // drain
      }
    })();
    await manual.ready;
    manual.push({
      instrumentId: btcId,
      timeframe: "1m",
      tsEvent: t0 + minMs,
      tsAvailable: clockTs,
      bar: { ...makeBar(btcId, "1m", t0 + minMs, clockTs, "95100"), isClosed: false },
      isBarClosed: false,
    });
    await new Promise((r) => setTimeout(r, 30));

    // limitBars: 1 must return ONLY 1 bar (not [closed, forming])
    const single = await foundation.queryPit({
      instrumentId: btcId,
      timeframe: "1m",
      cutoffTs: clockTs,
      limitBars: 1,
      includeDerivatives: false,
      includeLiveFormingBar: true,
    });
    expect(single.bars).toHaveLength(1);
    expect(single.bars[0]!.tsEvent).toBe(t0 + minMs);

    // Advance past close of forming bar by 15s (> 10s guard): stale preview must NOT be appended
    clockTs = t0 + 2 * minMs + 15_000;
    const stale = await foundation.queryPit({
      instrumentId: btcId,
      timeframe: "1m",
      cutoffTs: clockTs,
      limitBars: 5,
      includeDerivatives: false,
      includeLiveFormingBar: true,
    });
    expect(stale.bars.map((b) => b.tsEvent)).toEqual([t0]);

    ac.abort();
    await pump;
    await foundation.close();
  });

  it("keeps retrying viewing tail gap even when an older gap succeeds, and unlocks exhausted SWR retries after cooldown", async () => {
    const hMs = 3_600_000;
    const t0 = Date.UTC(2026, 11, 20, 0, 0, 0);
    let clockTs = t0 + 6 * hMs + 5_000;
    const ethId = "BINANCE:ETH-USDT-PERP";
    let failTail = true;
    let tailCalls = 0;
    let olderCalls = 0;

    const foundation = new TalariaDataFoundation({
      dataDir: makeTempDir(),
      feed: {
        async fetchHistoricalBars(inst, tf, opts) {
          const since = opts?.sinceTs ?? 0;
          const until = opts?.untilTs ?? 0;
          // Tail gap covers t0+5h
          if (until >= t0 + 5 * hMs) {
            tailCalls += 1;
            if (failTail) {
              throw new Error("tail degraded");
            }
            return [makeBar(inst.instrumentId, tf, t0 + 5 * hMs, clockTs, "3200")];
          }
          // Older gap succeeds immediately
          olderCalls += 1;
          const out: BarRecord[] = [];
          for (let ts = since; ts <= until; ts += hMs) {
            out.push(makeBar(inst.instrumentId, tf, ts, clockTs, "3100"));
          }
          return out;
        },
        async fetchHistoricalDerivatives() {
          return [];
        },
        async *streamBars() {},
      },
      autoBackfillOnEmpty: true,
      degradedFetchCooldownMs: 20,
      awaitTailCatchupTimeoutMs: 500,
      backgroundCatchupMaxRetries: 2,
      now: () => clockTs,
    });

    // Seed viewing cache with an isolated middle bar so both older and tail gaps exist
    const internalCache = (foundation as unknown as {
      viewingCache: {
        appendBars(bars: readonly BarRecord[]): void;
        recordBarCoverage(id: string, tf: Timeframe, ranges: ReadonlyArray<{ startTs: number; endTs: number }>): void;
      };
    }).viewingCache;
    internalCache.appendBars([makeBar(ethId, "1h", t0 + 3 * hMs, clockTs, "3050")]);
    internalCache.recordBarCoverage(ethId, "1h", [{ startTs: t0 + 3 * hMs, endTs: t0 + 4 * hMs }]);

    await foundation.queryPit({
      instrumentId: ethId,
      timeframe: "1h",
      cutoffTs: clockTs,
      limitBars: 6,
      includeDerivatives: false,
      awaitTailCatchup: true,
    });
    expect(tailCalls).toBe(1);
    clockTs += 50;
    await new Promise((r) => setTimeout(r, 450));
    expect(olderCalls).toBeGreaterThanOrEqual(1);
    // Tail gap must STILL have been retried despite older gap succeeding
    expect(tailCalls).toBeGreaterThanOrEqual(2);

    // Exhaust retries (baseDelay=250ms, 500ms -> >750ms)
    clockTs += 1_000;
    await new Promise((r) => setTimeout(r, 600));
    const callsAfterExhaust = tailCalls;
    // Advance past degradedFetchCooldownMs (20ms) while still inside 60s exhaustedUntil window
    clockTs += 50;
    // Pure SWR query during 60s exhaustion window must NOT trigger a background retry
    await foundation.queryPit({
      instrumentId: ethId,
      timeframe: "1h",
      cutoffTs: clockTs,
      limitBars: 6,
      includeDerivatives: false,
    });
    await new Promise((r) => setTimeout(r, 80));
    expect(tailCalls).toBe(callsAfterExhaust);

    // Advance past exhausted cooldown (60s): pure SWR query unlocks background retry again
    failTail = false;
    clockTs += 65_000;
    await foundation.queryPit({
      instrumentId: ethId,
      timeframe: "1h",
      cutoffTs: clockTs,
      limitBars: 6,
      includeDerivatives: false,
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(tailCalls).toBeGreaterThan(callsAfterExhaust);
    await foundation.close();
  });

  it("handles concurrent gap merge, internal gap pruning, background queue handoff, non-retryable cooldowns, OFFLINE health resolve, and post-outage reconnect recovery", async () => {
    const minMs = 60_000;
    const hMs = 3_600_000;
    const t0 = Date.UTC(2026, 11, 21, 10, 0, 0);
    const btcId = "BINANCE:BTC-USDT-PERP";
    const ethId = "BINANCE:ETH-USDT-PERP";

    // H1: concurrent gap window merged during flushPendingGaps must NOT drop un-fetched suffix
    {
      const fetchedRanges: Array<{ sinceTs: number; untilTs: number }> = [];
      let releaseSecond!: () => void;
      const secondEntered = new Promise<void>((r) => { releaseSecond = r; });
      let unblockSecond!: () => void;
      const manual = createManualTickStream();
      const clockTs = t0 + 10 * minMs;
      const df = new TalariaDataFoundation({
        dataDir: makeTempDir(),
        feed: {
          async fetchHistoricalBars(inst, tf, opts) {
            fetchedRanges.push({ sinceTs: opts?.sinceTs ?? 0, untilTs: opts?.untilTs ?? 0 });
            if (fetchedRanges.length === 1) {
              throw new Error("initial failure to arm retry timer");
            }
            if (fetchedRanges.length === 2) {
              releaseSecond();
              await new Promise<void>((r) => { unblockSecond = r; });
            }
            const out: BarRecord[] = [];
            for (let ts = opts?.sinceTs ?? 0; ts <= (opts?.untilTs ?? 0); ts += minMs) {
              out.push(makeBar(inst.instrumentId, tf, ts, clockTs, "95000"));
            }
            return out;
          },
          async fetchHistoricalDerivatives() { return []; },
          streamBars: manual.streamBars,
        },
        autoBackfillOnEmpty: false,
        feedMode: "LIVE",
        gapRetryBaseMs: 20,
        gapRetryMaxMs: 20,
        gapRetryMaxAttempts: 3,
        barStreamWatchdogIntervalMs: 0,
        now: () => clockTs,
      });
      await df.promoteToArchivedDataset(btcId, "manual_ingest");
      await df.ingestBar(makeBar(btcId, "1m", t0, t0 + minMs, "95000"));
      const ac = new AbortController();
      const pump = (async () => {
        for await (const _t of df.subscribeRealtime(btcId, "1m", {
          signal: ac.signal,
          persistTarget: "auto",
          healPreSubscriptionGap: true,
          healDerivatives: false,
        })) {}
      })();
      await manual.ready;
      manual.push({
        instrumentId: btcId,
        timeframe: "1m",
        tsEvent: t0 + 3 * minMs,
        tsAvailable: clockTs,
        bar: { ...makeBar(btcId, "1m", t0 + 3 * minMs, clockTs, "95100"), isClosed: false },
        isBarClosed: false,
      });
      await secondEntered;
      manual.push({
        instrumentId: btcId,
        timeframe: "1m",
        tsEvent: t0 + 5 * minMs,
        tsAvailable: clockTs,
        bar: { ...makeBar(btcId, "1m", t0 + 5 * minMs, clockTs, "95200"), isClosed: false },
        isBarClosed: false,
      });
      await new Promise((r) => setTimeout(r, 20));
      unblockSecond();
      await new Promise((r) => setTimeout(r, 80));
      expect(
        fetchedRanges.some((r) => r.sinceTs === t0 + minMs && r.untilTs === t0 + 2 * minMs),
      ).toBe(true);
      expect(
        fetchedRanges.some((r) => r.sinceTs === t0 + 3 * minMs && r.untilTs === t0 + 4 * minMs),
      ).toBe(true);
      ac.abort();
      await pump;
      await df.close();
    }

    // H3: queued background catchup task B runs after task A succeeds and after task A requests retry
    {
      const df = new TalariaDataFoundation({
        dataDir: makeTempDir(),
        feed: {
          async fetchHistoricalBars() { return []; },
          async fetchHistoricalDerivatives() { return []; },
          async *streamBars() {},
        },
        degradedFetchCooldownMs: 20,
      });
      const internal = df as unknown as {
        scheduleBackgroundCatchupWithRetry(key: string, fn: () => Promise<boolean>): void;
      };
      const ran: string[] = [];
      let releaseA!: () => void;
      const aEntered = new Promise<void>((r) => { releaseA = r; });
      let finishA!: () => void;
      internal.scheduleBackgroundCatchupWithRetry("k1", async () => {
        ran.push("A");
        releaseA();
        await new Promise<void>((r) => { finishA = r; });
        return false;
      });
      await aEntered;
      internal.scheduleBackgroundCatchupWithRetry("k1", async () => {
        ran.push("B");
        return false;
      });
      finishA();
      await new Promise((r) => setTimeout(r, 50));
      expect(ran).toEqual(["A", "B"]);

      ran.length = 0;
      let releaseC!: () => void;
      const cEntered = new Promise<void>((r) => { releaseC = r; });
      let finishC!: () => void;
      internal.scheduleBackgroundCatchupWithRetry("k2", async () => {
        ran.push("C");
        releaseC();
        await new Promise<void>((r) => { finishC = r; });
        return true;
      });
      await cEntered;
      internal.scheduleBackgroundCatchupWithRetry("k2", async () => {
        ran.push("D");
        return false;
      });
      finishC();
      await new Promise((r) => setTimeout(r, 50));
      expect(ran).toEqual(["C", "D"]);
      await df.close();
    }

    // H4: 451 access_blocked and empty outage window do NOT trigger background retry loop
    for (const mode of ["access_blocked", "empty"] as const) {
      let clockTs = t0 + 5 * hMs;
      let calls = 0;
      const df = new TalariaDataFoundation({
        dataDir: makeTempDir(),
        feed: {
          async fetchHistoricalBars() {
            calls += 1;
            if (mode === "access_blocked") {
              throw new ExchangeAccessBlockedError({
                venue: "binance",
                scope: "fapi",
                status: 451,
                code: "EXCHANGE_GEO_BLOCKED",
                message: "geo blocked",
              });
            }
            return [];
          },
          async fetchHistoricalDerivatives() { return []; },
          async *streamBars() {},
        },
        autoBackfillOnEmpty: true,
        degradedFetchCooldownMs: 20,
        awaitTailCatchupTimeoutMs: 200,
        now: () => clockTs,
      });
      await df.promoteToArchivedDataset(ethId, "manual_ingest");
      await df.ingestBar(makeBar(ethId, "1h", t0, t0 + hMs, "3000"));
      await df.ingestBar(makeBar(ethId, "1h", t0 + 3 * hMs, t0 + 4 * hMs, "3050"));
      await df.queryPit({
        instrumentId: ethId,
        timeframe: "1h",
        cutoffTs: clockTs,
        limitBars: 10,
        includeDerivatives: false,
        awaitTailCatchup: true,
      });
      // Re-query while non-retryable cooldown is active (covers skipped_cooldown retryable: false)
      await df.queryPit({
        instrumentId: ethId,
        timeframe: "1h",
        cutoffTs: clockTs,
        limitBars: 10,
        includeDerivatives: false,
        awaitTailCatchup: true,
      });
      const initialCalls = calls;
      clockTs += 50;
      await new Promise((r) => setTimeout(r, 350));
      expect(calls).toBe(initialCalls);
      await df.close();
    }

    // M1: refreshMarketData resolves NET_STREAM_OFFLINE and records component check pass
    {
      const resolvedCodes: string[] = [];
      const checkStatuses: string[] = [];
      const reporter = {
        reportAnomaly() {},
        resolveAnomaly(input: { readonly code: string }) {
          resolvedCodes.push(input.code);
        },
        recordComponentCheck(input: { readonly status: string }) {
          checkStatuses.push(input.status);
        },
      };
      const manual = createManualTickStream();
      const clockTs = t0 + 3 * minMs;
      const df = new TalariaDataFoundation({
        dataDir: makeTempDir(),
        feed: {
          async fetchHistoricalBars(inst, tf) {
            return [makeBar(inst.instrumentId, tf, t0 + minMs, clockTs, "95100")];
          },
          async fetchHistoricalDerivatives() { return []; },
          streamBars: manual.streamBars,
        },
        health: reporter,
        autoBackfillOnEmpty: false,
        feedMode: "LIVE",
        barStreamWatchdogIntervalMs: 0,
        now: () => clockTs,
      });
      await df.promoteToArchivedDataset(btcId, "manual_ingest");
      const ac = new AbortController();
      const pump = (async () => {
        for await (const _t of df.subscribeRealtime(btcId, "1m", {
          signal: ac.signal,
          persistTarget: "auto",
          healPreSubscriptionGap: false,
          healDerivatives: false,
        })) {}
      })();
      await manual.ready;
      manual.fail(new ExchangeAccessBlockedError({
        venue: "binance",
        scope: "fapi",
        status: 451,
        code: "EXCHANGE_GEO_BLOCKED",
        message: "blocked",
      }));
      await pump;
      ac.abort();
      await df.refreshMarketData(btcId, "1m", 10);
      expect(resolvedCodes).toContain("NET_STREAM_OFFLINE");
      expect(checkStatuses).toContain("pass");
      await df.close();
    }

    // M2: recovering forming tick after outage resets retry counters and heals gap to LIVE
    {
      let clockTs = t0 + 3 * minMs + 5_000;
      let fetchCalls = 0;
      let allowHeal = false;
      const manual = createManualTickStream();
      const df = new TalariaDataFoundation({
        dataDir: makeTempDir(),
        feed: {
          async fetchHistoricalBars(inst, tf) {
            fetchCalls += 1;
            if (!allowHeal) {
              throw new Error("outage");
            }
            return [
              makeBar(inst.instrumentId, tf, t0 + minMs, clockTs, "95100"),
              makeBar(inst.instrumentId, tf, t0 + 2 * minMs, clockTs, "95200"),
            ];
          },
          async fetchHistoricalDerivatives() { return []; },
          streamBars: manual.streamBars,
        },
        autoBackfillOnEmpty: false,
        feedMode: "LIVE",
        initialBackoffMs: 120,
        maxBackoffMs: 120,
        gapRetryBaseMs: 20,
        gapRetryMaxMs: 30,
        gapRetryMaxAttempts: 1,
        barStreamWatchdogIntervalMs: 0,
        now: () => clockTs,
      });
      await df.promoteToArchivedDataset(btcId, "manual_ingest");
      await df.ingestBar(makeBar(btcId, "1m", t0, t0 + minMs, "95000"));
      const ac = new AbortController();
      const pump = (async () => {
        for await (const _t of df.subscribeRealtime(btcId, "1m", {
          signal: ac.signal,
          persistTarget: "auto",
          healPreSubscriptionGap: true,
          healDerivatives: false,
        })) {}
      })();
      await manual.ready;
      manual.push({
        instrumentId: btcId,
        timeframe: "1m",
        tsEvent: t0 + 3 * minMs,
        tsAvailable: clockTs,
        bar: { ...makeBar(btcId, "1m", t0 + 3 * minMs, clockTs, "95300"), isClosed: false },
        isBarClosed: false,
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(fetchCalls).toBe(2);
      manual.resetReady();
      manual.fail(new Error("ws down"));
      await new Promise((r) => setTimeout(r, 40));
      allowHeal = true;
      await manual.ready;
      manual.push({
        instrumentId: btcId,
        timeframe: "1m",
        tsEvent: t0 + 3 * minMs,
        tsAvailable: clockTs,
        bar: { ...makeBar(btcId, "1m", t0 + 3 * minMs, clockTs, "95310"), isClosed: false },
        isBarClosed: false,
      });
      await new Promise((r) => setTimeout(r, 150));
      expect(fetchCalls).toBe(3);
      expect(df.getFeedStatuses().find((s) => s.streamKey === `${btcId}:1m`)?.mode).toBe("LIVE");
      ac.abort();
      await pump;
      await df.close();
    }

    // H2: manual reconnect wake must NOT prune an unhealed internal gap below maxPersistedTs
    {
      const clockTs = t0 + 5 * minMs;
      let allowInternalHeal = false;
      const healedInternalTs: number[] = [];
      const manual = createManualTickStream();
      const df = new TalariaDataFoundation({
        dataDir: makeTempDir(),
        feed: {
          async fetchHistoricalBars(inst, tf, opts) {
            if (!allowInternalHeal) {
              throw new Error("internal gap still unavailable");
            }
            const out: BarRecord[] = [];
            for (let ts = opts?.sinceTs ?? 0; ts <= (opts?.untilTs ?? 0); ts += minMs) {
              healedInternalTs.push(ts);
              out.push(makeBar(inst.instrumentId, tf, ts, clockTs, "95150"));
            }
            return out;
          },
          async fetchHistoricalDerivatives() { return []; },
          streamBars: manual.streamBars,
        },
        autoBackfillOnEmpty: false,
        feedMode: "LIVE",
        initialBackoffMs: 2_000,
        maxBackoffMs: 2_000,
        gapRetryBaseMs: 30,
        gapRetryMaxMs: 30,
        gapRetryMaxAttempts: 8,
        barStreamWatchdogIntervalMs: 0,
        now: () => clockTs,
      });
      await df.promoteToArchivedDataset(btcId, "manual_ingest");
      await df.ingestBar(makeBar(btcId, "1m", t0, t0 + minMs, "95000"));
      const ac = new AbortController();
      const pump = (async () => {
        for await (const _t of df.subscribeRealtime(btcId, "1m", {
          signal: ac.signal,
          persistTarget: "auto",
          healPreSubscriptionGap: true,
          healDerivatives: false,
        })) {}
      })();
      await manual.ready;
      // Trigger gap window [t0+1m, t0+2m] while t0+3m tick arrives
      manual.push({
        instrumentId: btcId,
        timeframe: "1m",
        tsEvent: t0 + 3 * minMs,
        tsAvailable: clockTs,
        bar: { ...makeBar(btcId, "1m", t0 + 3 * minMs, clockTs, "95300"), isClosed: false },
        isBarClosed: false,
      });
      await new Promise((r) => setTimeout(r, 40));
      manual.resetReady();
      manual.fail(new Error("ws dropped"));
      await new Promise((r) => setTimeout(r, 30));
      // Externally persist t0+3m so maxPersistedTs > internal gap [t0+1m, t0+2m]
      await df.ingestBar(makeBar(btcId, "1m", t0 + 3 * minMs, clockTs, "95300"));
      // Wake backoff via refreshMarketData while internal gap fetch still fails -> H2 keeps gap window!
      await df.refreshMarketData(btcId, "1m", 10);
      await manual.ready;
      allowInternalHeal = true;
      await new Promise((r) => setTimeout(r, 120));
      expect(healedInternalTs).toContain(t0 + minMs);
      expect(healedInternalTs).toContain(t0 + 2 * minMs);
      ac.abort();
      await pump;
      await df.close();
    }
  });

  it("delivers live forming and closed ticks immediately while gap backfill hangs, without persisting a sandwich gap", async () => {
    const minMs = 60_000;
    const t0 = Date.UTC(2026, 11, 22, 10, 0, 0);
    const btcId = "BINANCE:BTC-USDT-PERP";
    const clockTs = t0 + 5 * minMs;
    const manual = createManualTickStream();
    let releaseBackfill!: () => void;
    let backfillStartedResolve!: () => void;
    const backfillStarted = new Promise<void>((r) => {
      backfillStartedResolve = r;
    });
    const backfillGate = new Promise<void>((r) => {
      releaseBackfill = r;
    });
    let fetchCalls = 0;

    const df = new TalariaDataFoundation({
      dataDir: makeTempDir(),
      feed: {
        async fetchHistoricalBars(inst, tf, opts) {
          fetchCalls += 1;
          backfillStartedResolve();
          await backfillGate;
          const out: BarRecord[] = [];
          for (let ts = opts?.sinceTs ?? 0; ts <= (opts?.untilTs ?? 0); ts += minMs) {
            out.push(makeBar(inst.instrumentId, tf, ts, clockTs, "95100"));
          }
          return out;
        },
        async fetchHistoricalDerivatives() {
          return [];
        },
        streamBars: manual.streamBars,
      },
      autoBackfillOnEmpty: false,
      feedMode: "LIVE",
      barStreamWatchdogIntervalMs: 0,
      now: () => clockTs,
    });
    await df.promoteToArchivedDataset(btcId, "manual_ingest");
    await df.ingestBar(makeBar(btcId, "1m", t0, t0 + minMs, "95000"));

    const received: Array<{ tsEvent: number; close: string; closed: boolean }> = [];
    const ac = new AbortController();
    let resolveBackfilled!: () => void;
    const backfilledDone = new Promise<void>((r) => {
      resolveBackfilled = r;
    });
    df.onBarsBackfilled(() => resolveBackfilled());

    const pump = (async () => {
      for await (const tick of df.subscribeRealtime(btcId, "1m", {
        signal: ac.signal,
        persistTarget: "auto",
        healPreSubscriptionGap: true,
        healDerivatives: false,
      })) {
        received.push({ tsEvent: tick.tsEvent, close: tick.bar.close, closed: tick.isBarClosed });
      }
    })();

    await manual.ready;
    // Trigger gap [t0+1m, t0+2m] while REST backfill hangs on backfillGate
    manual.push({
      instrumentId: btcId,
      timeframe: "1m",
      tsEvent: t0 + 3 * minMs,
      tsAvailable: t0 + 3 * minMs + 1_000,
      bar: { ...makeBar(btcId, "1m", t0 + 3 * minMs, t0 + 3 * minMs + 1_000, "95200"), isClosed: false },
      isBarClosed: false,
    });
    manual.push({
      instrumentId: btcId,
      timeframe: "1m",
      tsEvent: t0 + 3 * minMs,
      tsAvailable: t0 + 3 * minMs + 2_000,
      bar: { ...makeBar(btcId, "1m", t0 + 3 * minMs, t0 + 3 * minMs + 2_000, "95210"), isClosed: false },
      isBarClosed: false,
    });
    manual.push({
      instrumentId: btcId,
      timeframe: "1m",
      tsEvent: t0 + 3 * minMs,
      tsAvailable: t0 + 4 * minMs,
      bar: makeBar(btcId, "1m", t0 + 3 * minMs, t0 + 4 * minMs, "95230"),
      isBarClosed: true,
    });

    await backfillStarted;
    for (let i = 0; i < 40 && received.length < 3; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(fetchCalls).toBe(1);
    expect(received).toEqual([
      { tsEvent: t0 + 3 * minMs, close: "95200", closed: false },
      { tsEvent: t0 + 3 * minMs, close: "95210", closed: false },
      { tsEvent: t0 + 3 * minMs, close: "95230", closed: true },
    ]);

    // While backfill is still pending, closed t0+3m must NOT be persisted (no sandwich gap)
    const duringGap = await df.queryPit({
      instrumentId: btcId,
      timeframe: "1m",
      cutoffTs: clockTs,
      limitBars: 10,
      strictCutoff: true,
      includeDerivatives: false,
    });
    expect(duringGap.bars.map((b) => b.tsEvent)).toEqual([t0]);

    // Release backfill -> missing bars AND deferred closed t0+3m are persisted contiguously
    releaseBackfill();
    await backfilledDone;
    await new Promise((r) => setTimeout(r, 40));
    const afterHeal = await df.queryPit({
      instrumentId: btcId,
      timeframe: "1m",
      cutoffTs: clockTs,
      limitBars: 10,
      strictCutoff: true,
      includeDerivatives: false,
    });
    expect(afterHeal.bars.map((b) => b.tsEvent)).toEqual([
      t0,
      t0 + minMs,
      t0 + 2 * minMs,
      t0 + 3 * minMs,
    ]);

    ac.abort();
    await pump;
    await df.close();
  });

  it("does not drop a late revision for an earlier bar inside deferredClosedBars after a newer bar is persisted", async () => {
    const dataDir = makeTempDir();
    const minMs = 60_000;
    const t0 = 1_760_000_040_000;
    const t1 = t0 + minMs;
    const t2 = t0 + 2 * minMs;
    const t3 = t0 + 3 * minMs;
    const btcId = "BINANCE:BTC-USDT-PERP";
    let clockTs = t3 + minMs + 5_000;

    let releaseBackfill!: () => void;
    let backfillStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      backfillStarted = resolve;
    });
    const stream = createManualTickStream();
    const feed: MarketFeed = {
      async fetchHistoricalBars(inst, tf, opts) {
        if (opts?.sinceTs === t1 && opts?.untilTs === t2) {
          backfillStarted();
          await new Promise<void>((resolve) => {
            releaseBackfill = resolve;
          });
          return [
            makeBar(inst.instrumentId, tf, t1, t1 + minMs + 500, "95010"),
            makeBar(inst.instrumentId, tf, t2, t2 + minMs + 500, "95020"),
          ];
        }
        return [];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      streamBars: stream.streamBars,
    };

    const df = new TalariaDataFoundation({
      dataDir,
      feed,
      now: () => clockTs,
    });
    await df.promoteToArchivedDataset(btcId, "download_job");

    const ac = new AbortController();
    const pump = (async () => {
      for await (const _ of df.subscribeRealtime(btcId, "1m", {
        healPreSubscriptionGap: true,
        signal: ac.signal,
      })) {
        // drain
      }
    })();

    await stream.ready;

    // Persist bar t0 (rev 1)
    stream.push({
      instrumentId: btcId,
      timeframe: "1m",
      tsEvent: t0,
      tsAvailable: t0 + minMs,
      isBarClosed: true,
      bar: { ...makeBar(btcId, "1m", t0, t0 + minMs, "95000"), revision: 1 },
    });
    await new Promise((r) => setTimeout(r, 25));

    // Gap arrives: closed bar t3 triggers backfill for [t1..t2]
    stream.push({
      instrumentId: btcId,
      timeframe: "1m",
      tsEvent: t3,
      tsAvailable: t3 + minMs,
      isBarClosed: true,
      bar: { ...makeBar(btcId, "1m", t3, t3 + minMs, "95030"), revision: 1 },
    });
    await startedPromise;

    // While backfill for [t1..t2] is in flight, a late revision of t0 (rev 2) arrives!
    stream.push({
      instrumentId: btcId,
      timeframe: "1m",
      tsEvent: t0,
      tsAvailable: clockTs,
      isBarClosed: true,
      bar: {
        ...makeBar(btcId, "1m", t0, clockTs, "95009"),
        sourceTsAvailable: t3 + 5_000,
        revision: 2,
      },
    });
    await new Promise((r) => setTimeout(r, 25));

    const backfilledDone = new Promise<void>((resolve) => {
      const unsub = df.onBarsBackfilled(() => {
        unsub();
        resolve();
      });
    });
    releaseBackfill();
    await backfilledDone;
    await new Promise((r) => setTimeout(r, 50));

    const view = await df.queryPit({
      instrumentId: btcId,
      timeframe: "1m",
      cutoffTs: clockTs + 1_000,
      limitBars: 10,
      strictCutoff: true,
      includeDerivatives: false,
    });
    expect(view.bars.map((b) => [b.tsEvent, b.close, b.revision ?? 1])).toEqual([
      [t0, "95009", 2],
      [t1, "95010", 1],
      [t2, "95020", 1],
      [t3, "95030", 1],
    ]);

    ac.abort();
    await pump;
    await df.close();
  });

  it("retains persistedByEvent watermark for deferred bars across >4096-bar gap backfills", async () => {
    const dataDir = makeTempDir();
    const minMs = 60_000;
    const gapBars = 4_200;
    const t0 = 1_760_000_040_000;
    const tGap = t0 + (gapBars + 1) * minMs;
    const btcId = "BINANCE:BTC-USDT-PERP";
    const clockTs = tGap + minMs + 5_000;

    let releaseBackfill!: () => void;
    let backfillStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      backfillStarted = resolve;
    });
    const stream = createManualTickStream();
    const feed: MarketFeed = {
      async fetchHistoricalBars(inst, tf, opts) {
        if (opts?.sinceTs !== undefined && opts.sinceTs === t0 + minMs) {
          backfillStarted();
          await new Promise<void>((resolve) => {
            releaseBackfill = resolve;
          });
          const bars: BarRecord[] = [];
          const endTs = Math.min(opts.untilTs ?? tGap - minMs, tGap - minMs);
          for (let ts = opts.sinceTs; ts <= endTs; ts += minMs) {
            bars.push(makeBar(inst.instrumentId, tf, ts, ts + minMs + 500, "95010"));
          }
          return bars;
        }
        return [];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      streamBars: stream.streamBars,
    };

    const df = new TalariaDataFoundation({
      dataDir,
      feed,
      flushThreshold: 10_000,
      now: () => clockTs,
    });
    await df.promoteToArchivedDataset(btcId, "download_job");

    const ac = new AbortController();
    const pump = (async () => {
      for await (const _ of df.subscribeRealtime(btcId, "1m", {
        healPreSubscriptionGap: true,
        signal: ac.signal,
      })) {
        // drain
      }
    })();

    await stream.ready;

    // Persist initial bar t0 (revision 1, sourceTsAvailable = t0 + minMs)
    stream.push({
      instrumentId: btcId,
      timeframe: "1m",
      tsEvent: t0,
      tsAvailable: t0 + minMs,
      isBarClosed: true,
      bar: {
        ...makeBar(btcId, "1m", t0, t0 + minMs, "95000"),
        sourceTsAvailable: t0 + minMs,
        revision: 1,
      },
    });
    await new Promise((r) => setTimeout(r, 25));

    // Trigger >4096-bar gap backfill
    stream.push({
      instrumentId: btcId,
      timeframe: "1m",
      tsEvent: tGap,
      tsAvailable: tGap + minMs,
      isBarClosed: true,
      bar: { ...makeBar(btcId, "1m", tGap, tGap + minMs, "96000"), revision: 1 },
    });
    await startedPromise;

    // Queue a deferred same-revision (rev 1) update for t0 with newer sourceTsAvailable.
    // If persistedByEvent evicted t0 during the 4200-bar backfill, shouldAcceptClosedBar would drop it
    // because t0 <= lastClosedTsEvent and revision === 1.
    stream.push({
      instrumentId: btcId,
      timeframe: "1m",
      tsEvent: t0,
      tsAvailable: clockTs,
      isBarClosed: true,
      bar: {
        ...makeBar(btcId, "1m", t0, clockTs, "95099"),
        sourceTsAvailable: tGap + 5_000,
        revision: 1,
      },
    });
    await new Promise((r) => setTimeout(r, 25));

    const backfilledDone = new Promise<void>((resolve) => {
      const unsub = df.onBarsBackfilled(() => {
        unsub();
        resolve();
      });
    });
    releaseBackfill();
    await backfilledDone;
    await new Promise((r) => setTimeout(r, 150));

    const view = await df.queryPit({
      instrumentId: btcId,
      timeframe: "1m",
      cutoffTs: clockTs + 1_000,
      limitBars: 5_000,
      strictCutoff: true,
      includeDerivatives: false,
    });
    const barAtT0 = view.bars.find((b) => b.tsEvent === t0);
    expect(barAtT0?.close).toBe("95099");
    expect(view.bars.find((b) => b.tsEvent === tGap)?.close).toBe("96000");

    ac.abort();
    await pump;
    await df.close();
  });

  it("persists unqueued late revisions with omitted revision after >4096 watermarks evict events 0 and 1 (hot and cold)", async () => {
    for (const flushBeforeLateArrivals of [false, true]) {
      const dataDir = makeTempDir();
      const minMs = 60_000;
      const t0 = 1_760_000_040_000;
      const t1 = t0 + minMs;
      const fillerCount = 4_097; // t2..t4098 evicts both t0 and t1 from the 4096-entry watermark map
      const tLastFiller = t0 + (1 + fillerCount) * minMs;
      const tTrigger1 = tLastFiller + minMs;
      const tGap2Missing = tLastFiller + 2 * minMs;
      const tGap2Trigger = tLastFiller + 3 * minMs;
      const tGap3Missing = tLastFiller + 4 * minMs;
      const tGap3Trigger = tLastFiller + 5 * minMs;
      const btcId = "BINANCE:BTC-USDT-PERP";
      const clockTs = tGap3Trigger + minMs + 10_000;

      let releaseGap2!: () => void;
      let gap2Started!: () => void;
      const gap2StartedPromise = new Promise<void>((resolve) => {
        gap2Started = resolve;
      });
      let releaseGap3!: () => void;
      let gap3Started!: () => void;
      const gap3StartedPromise = new Promise<void>((resolve) => {
        gap3Started = resolve;
      });
      const stream = createManualTickStream();
      const feed: MarketFeed = {
        async fetchHistoricalBars(inst, tf, opts) {
          if (opts?.sinceTs === t0 + 2 * minMs && opts.untilTs === tLastFiller) {
            const bars: BarRecord[] = [];
            for (let ts = opts.sinceTs; ts <= opts.untilTs; ts += minMs) {
              bars.push(makeBar(inst.instrumentId, tf, ts, ts + minMs + 500, "95010"));
            }
            return bars;
          }
          if (opts?.sinceTs === tGap2Missing && opts.untilTs === tGap2Missing) {
            gap2Started();
            await new Promise<void>((resolve) => {
              releaseGap2 = resolve;
            });
            return [makeBar(inst.instrumentId, tf, opts.sinceTs, clockTs - 1_000, "96001")];
          }
          if (opts?.sinceTs === tGap3Missing && opts.untilTs === tGap3Missing) {
            gap3Started();
            await new Promise<void>((resolve) => {
              releaseGap3 = resolve;
            });
            return [makeBar(inst.instrumentId, tf, opts.sinceTs, clockTs - 500, "96003")];
          }
          return [];
        },
        async fetchHistoricalDerivatives() {
          return [];
        },
        streamBars: stream.streamBars,
      };

      const df = new TalariaDataFoundation({
        dataDir,
        feed,
        flushThreshold: 10_000,
        now: () => clockTs,
      });
      await df.promoteToArchivedDataset(btcId, "download_job");

      const ac = new AbortController();
      const pump = (async () => {
        for await (const _ of df.subscribeRealtime(btcId, "1m", {
          healPreSubscriptionGap: true,
          signal: ac.signal,
        })) {
          // drain
        }
      })();

      await stream.ready;

      // Persist events 0 and 1 (revision 1)
      stream.push({
        instrumentId: btcId,
        timeframe: "1m",
        tsEvent: t0,
        tsAvailable: t0 + minMs,
        isBarClosed: true,
        bar: { ...makeBar(btcId, "1m", t0, t0 + minMs, "95000"), revision: 1 },
      });
      stream.push({
        instrumentId: btcId,
        timeframe: "1m",
        tsEvent: t1,
        tsAvailable: t1 + minMs,
        isBarClosed: true,
        bar: { ...makeBar(btcId, "1m", t1, t1 + minMs, "95001"), revision: 1 },
      });
      await new Promise((r) => setTimeout(r, 30));

      // Trigger backfill of 4,097 distinct bars (t2..t4098), evicting both t0 and t1
      // while neither t0 nor t1 is queued in deferredClosedBars.
      const fillerDone = new Promise<void>((resolve) => {
        const unsub = df.onBarsBackfilled(() => {
          unsub();
          resolve();
        });
      });
      stream.push({
        instrumentId: btcId,
        timeframe: "1m",
        tsEvent: tTrigger1,
        tsAvailable: tTrigger1 + minMs,
        isBarClosed: true,
        bar: {
          ...makeBar(btcId, "1m", tTrigger1, tTrigger1 + minMs, "96000"),
          revision: 1,
        },
      });
      await fillerDone;
      await new Promise((r) => setTimeout(r, 50));

      if (flushBeforeLateArrivals) {
        await df.flushColdStore();
      }

      // Open gap2 ([tGap2Missing..tGap2Missing]) and pause backfill so late arrivals enter deferredClosedBars.
      const lateGapDone = new Promise<void>((resolve) => {
        const unsub = df.onBarsBackfilled(() => {
          unsub();
          resolve();
        });
      });
      stream.push({
        instrumentId: btcId,
        timeframe: "1m",
        tsEvent: tGap2Trigger,
        tsAvailable: tGap2Trigger + minMs,
        isBarClosed: true,
        bar: {
          ...makeBar(btcId, "1m", tGap2Trigger, tGap2Trigger + minMs, "96002"),
          revision: 1,
        },
      });
      await gap2StartedPromise;

      // Deliver unqueued late bars for events 0 and 1 with newer tsAvailable and omitted revision.
      stream.push({
        instrumentId: btcId,
        timeframe: "1m",
        tsEvent: t0,
        tsAvailable: clockTs,
        isBarClosed: true,
        bar: makeBar(btcId, "1m", t0, clockTs, "95090"),
      });
      stream.push({
        instrumentId: btcId,
        timeframe: "1m",
        tsEvent: t1,
        tsAvailable: clockTs,
        isBarClosed: true,
        bar: makeBar(btcId, "1m", t1, clockTs, "95091"),
      });
      await new Promise((r) => setTimeout(r, 50));

      releaseGap2();
      await lateGapDone;
      await new Promise((r) => setTimeout(r, 80));

      const range = await df.queryHistoricalRange({
        instrumentId: btcId,
        timeframe: "1m",
        startTs: t0,
        endTs: t1,
        cutoffTs: clockTs + 1_000,
        includeDerivatives: false,
        includeExecutionBars1m: false,
        includeAllBarRevisions: true,
      });

      const barAtT0 = range.bars.find((b) => b.tsEvent === t0);
      const barAtT1 = range.bars.find((b) => b.tsEvent === t1);
      expect(barAtT0?.close).toBe("95090");
      expect(barAtT0?.revision).toBe(2);
      expect(barAtT1?.close).toBe("95091");
      expect(barAtT1?.revision).toBe(2);

      // Open gap3 and push an exact duplicate of the latest t0 bar (same tsAvailable, same OHLCV,
      // omitted revision) to confirm the deferred-queue guard drops it without creating a 3rd revision.
      const gap3Done = new Promise<void>((resolve) => {
        const unsub = df.onBarsBackfilled(() => {
          unsub();
          resolve();
        });
      });
      stream.push({
        instrumentId: btcId,
        timeframe: "1m",
        tsEvent: tGap3Trigger,
        tsAvailable: tGap3Trigger + minMs,
        isBarClosed: true,
        bar: {
          ...makeBar(btcId, "1m", tGap3Trigger, tGap3Trigger + minMs, "96004"),
          revision: 1,
        },
      });
      await gap3StartedPromise;
      stream.push({
        instrumentId: btcId,
        timeframe: "1m",
        tsEvent: t0,
        tsAvailable: clockTs,
        isBarClosed: true,
        bar: makeBar(btcId, "1m", t0, clockTs, "95090"),
      });
      await new Promise((r) => setTimeout(r, 30));
      releaseGap3();
      await gap3Done;
      await new Promise((r) => setTimeout(r, 60));

      const rangeAfterDup = await df.queryHistoricalRange({
        instrumentId: btcId,
        timeframe: "1m",
        startTs: t0,
        endTs: t0,
        cutoffTs: clockTs + 1_000,
        includeDerivatives: false,
        includeExecutionBars1m: false,
        includeAllBarRevisions: true,
      });
      expect(rangeAfterDup.barRevisions?.length).toBe(2);

      ac.abort();
      await pump;
      await df.close();
    }
  });

  it("retains >128 deferred closed bars without dropping early items", async () => {
    const dataDir = makeTempDir();
    const minMs = 60_000;
    const t0 = 1_760_000_040_000;
    const t1 = t0 + minMs;
    const tGap = t0 + 2 * minMs;
    const deferredCount = 150;
    const btcId = "BINANCE:BTC-USDT-PERP";
    const clockTs = tGap + (deferredCount + 5) * minMs;
    const anomalies: Array<{ readonly code: string; readonly severity: string }> = [];

    let releaseBackfill!: () => void;
    let backfillStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      backfillStarted = resolve;
    });
    const stream = createManualTickStream();
    const feed: MarketFeed = {
      async fetchHistoricalBars(inst, tf, opts) {
        if (opts?.sinceTs === t1 && opts.untilTs === t1) {
          backfillStarted();
          await new Promise<void>((resolve) => {
            releaseBackfill = resolve;
          });
          return [makeBar(inst.instrumentId, tf, t1, t1 + minMs + 500, "95010")];
        }
        return [];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      streamBars: stream.streamBars,
    };

    const df = new TalariaDataFoundation({
      dataDir,
      feed,
      flushThreshold: 10_000,
      now: () => clockTs,
      health: {
        reportAnomaly(input: { readonly code: string; readonly severity: string }) {
          anomalies.push({ code: input.code, severity: input.severity });
        },
        resolveAnomaly() {},
        recordComponentCheck() {},
      },
    });
    await df.promoteToArchivedDataset(btcId, "download_job");

    const ac = new AbortController();
    const pump = (async () => {
      for await (const _ of df.subscribeRealtime(btcId, "1m", {
        healPreSubscriptionGap: true,
        signal: ac.signal,
      })) {
        // drain
      }
    })();

    await stream.ready;

    stream.push({
      instrumentId: btcId,
      timeframe: "1m",
      tsEvent: t0,
      tsAvailable: t0 + minMs,
      isBarClosed: true,
      bar: makeBar(btcId, "1m", t0, t0 + minMs, "95000"),
    });
    await new Promise((r) => setTimeout(r, 25));

    // Trigger gap [t1..t1] and defer 150 bars (tGap..tGap+149*minMs) while backfill is in flight.
    stream.push({
      instrumentId: btcId,
      timeframe: "1m",
      tsEvent: tGap,
      tsAvailable: tGap + minMs,
      isBarClosed: true,
      bar: makeBar(btcId, "1m", tGap, tGap + minMs, "95020"),
    });
    await startedPromise;

    for (let i = 1; i < deferredCount; i += 1) {
      const ts = tGap + i * minMs;
      stream.push({
        instrumentId: btcId,
        timeframe: "1m",
        tsEvent: ts,
        tsAvailable: ts + minMs,
        isBarClosed: true,
        bar: makeBar(btcId, "1m", ts, ts + minMs, String(95020 + i)),
      });
    }
    await new Promise((r) => setTimeout(r, 50));

    const backfilledDone = new Promise<void>((resolve) => {
      const unsub = df.onBarsBackfilled(() => {
        unsub();
        resolve();
      });
    });
    releaseBackfill();
    await backfilledDone;
    await new Promise((r) => setTimeout(r, 120));

    const view = await df.queryPit({
      instrumentId: btcId,
      timeframe: "1m",
      cutoffTs: clockTs + 1_000,
      limitBars: 200,
      strictCutoff: true,
      includeDerivatives: false,
    });
    expect(view.bars.length).toBe(2 + deferredCount);
    expect(view.bars.find((b) => b.tsEvent === tGap)?.close).toBe("95020");
    expect(view.bars.find((b) => b.tsEvent === tGap + (deferredCount - 1) * minMs)?.close).toBe(
      String(95020 + deferredCount - 1),
    );
    expect(anomalies.some((a) => a.code === "STORAGE_DEFERRED_BAR_OVERFLOW")).toBe(false);

    ac.abort();
    await pump;
    await df.close();
  });

  it("reports overflow anomaly and expands gap-heal window when deferredClosedBars exceeds 5000", async () => {
    const dataDir = makeTempDir();
    const minMs = 60_000;
    const t0 = 1_760_000_040_000;
    const t1 = t0 + minMs;
    const tGap = t0 + 2 * minMs;
    const totalDeferred = 5_001;
    const btcId = "BINANCE:BTC-USDT-PERP";
    const clockTs = tGap + (totalDeferred + 5) * minMs;

    const reported: Array<{
      readonly code: string;
      readonly severity: string;
      readonly metadata?: Record<string, unknown>;
    }> = [];
    const resolved: string[] = [];
    let resolveOverflowSeen!: () => void;
    const overflowSeen = new Promise<void>((resolve) => {
      resolveOverflowSeen = resolve;
    });
    let resolveOverflowCleared!: () => void;
    const overflowCleared = new Promise<void>((resolve) => {
      resolveOverflowCleared = resolve;
    });
    const fetchRanges: Array<{ sinceTs?: number; untilTs?: number }> = [];

    let releaseBackfill!: () => void;
    let backfillStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      backfillStarted = resolve;
    });
    const stream = createManualTickStream();
    const feed: MarketFeed = {
      async fetchHistoricalBars(inst, tf, opts) {
        fetchRanges.push({ sinceTs: opts?.sinceTs, untilTs: opts?.untilTs });
        if (opts?.sinceTs === t1 && opts.untilTs === t1) {
          backfillStarted();
          await new Promise<void>((resolve) => {
            releaseBackfill = resolve;
          });
          return [makeBar(inst.instrumentId, tf, t1, t1 + minMs + 500, "95010")];
        }
        if (opts?.sinceTs !== undefined && opts.untilTs !== undefined) {
          const bars: BarRecord[] = [];
          for (let ts = opts.sinceTs; ts <= opts.untilTs; ts += minMs) {
            bars.push(makeBar(inst.instrumentId, tf, ts, ts + minMs + 500, "95020"));
          }
          return bars;
        }
        return [];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      streamBars: stream.streamBars,
    };

    const df = new TalariaDataFoundation({
      dataDir,
      feed,
      flushThreshold: 10_000,
      now: () => clockTs,
      health: {
        reportAnomaly(input: {
          readonly code: string;
          readonly severity: string;
          readonly metadata?: Record<string, unknown>;
        }) {
          reported.push(input);
          if (input.code === "STORAGE_DEFERRED_BAR_OVERFLOW") {
            resolveOverflowSeen();
          }
        },
        resolveAnomaly(input: { readonly code: string }) {
          resolved.push(input.code);
          if (input.code === "STORAGE_DEFERRED_BAR_OVERFLOW") {
            resolveOverflowCleared();
          }
        },
        recordComponentCheck() {},
      },
    });
    await df.promoteToArchivedDataset(btcId, "download_job");

    const ac = new AbortController();
    const pump = (async () => {
      for await (const _ of df.subscribeRealtime(btcId, "1m", {
        healPreSubscriptionGap: true,
        signal: ac.signal,
      })) {
        // drain
      }
    })();

    await stream.ready;

    stream.push({
      instrumentId: btcId,
      timeframe: "1m",
      tsEvent: t0,
      tsAvailable: t0 + minMs,
      isBarClosed: true,
      bar: makeBar(btcId, "1m", t0, t0 + minMs, "95000"),
    });
    await new Promise((r) => setTimeout(r, 25));

    // Trigger gap [t1..t1] and push 5,001 deferred bars so tGap is evicted.
    stream.push({
      instrumentId: btcId,
      timeframe: "1m",
      tsEvent: tGap,
      tsAvailable: tGap + minMs,
      isBarClosed: true,
      bar: makeBar(btcId, "1m", tGap, tGap + minMs, "95020"),
    });
    await startedPromise;

    for (let i = 1; i < totalDeferred; i += 1) {
      const ts = tGap + i * minMs;
      stream.push({
        instrumentId: btcId,
        timeframe: "1m",
        tsEvent: ts,
        tsAvailable: ts + minMs,
        isBarClosed: true,
        bar: makeBar(btcId, "1m", ts, ts + minMs, String(95020 + i)),
      });
    }
    await overflowSeen;

    const overflowAnomaly = reported.find((a) => a.code === "STORAGE_DEFERRED_BAR_OVERFLOW");
    expect(overflowAnomaly?.severity).toBe("warn");
    expect(overflowAnomaly?.metadata?.evictedTsEvent).toBe(tGap);

    releaseBackfill();
    await overflowCleared;

    expect(
      fetchRanges.some(
        (r) => r.sinceTs !== undefined && r.untilTs !== undefined && r.sinceTs <= tGap && r.untilTs >= tGap,
      ),
    ).toBe(true);
    expect(resolved).toContain("STORAGE_DEFERRED_BAR_OVERFLOW");

    const view = await df.queryPit({
      instrumentId: btcId,
      timeframe: "1m",
      cutoffTs: clockTs + 1_000,
      limitBars: 5_100,
      strictCutoff: true,
      includeDerivatives: false,
    });
    expect(view.bars.find((b) => b.tsEvent === tGap)?.close).toBe("95020");
    expect(view.bars.length).toBe(2 + totalDeferred);

    ac.abort();
    await pump;
    await df.close();
  });
});
