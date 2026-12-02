/**
 * Tests for FeedSupervisor (reconnect, gap backfill, forward catch-up & PIT invariance),
 * 1-minute streaming derivative throttling, and DownloadManager queue/progress/pause/cancel.
 * Provenance: Ticket 03, spec.md, ADR-0003.
 * Scale: medium | Kind: spec
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type DerivativeRecord,
  type FeedStreamStatus,
  type MarketTickEvent,
} from "@talaria/types";
import { TalariaDataFoundation, type MarketFeed } from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-df-sup-"));
  tempDirs.push(dir);
  return dir;
}

function makeClosedBar(
  instrumentId: string,
  tsEvent: number,
  tsAvailable: number,
  closeVal = "90000",
): BarRecord {
  return {
    instrumentId,
    timeframe: "1m",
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
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("FeedSupervisor & DownloadManager (Ticket 03)", () => {
  it("reconnects on WS error with backoff, emits status transitions, and backfills missed closed bars", async () => {
    const dataDir = makeTempDir();
    const t0 = 1_760_000_000_000;
    const t1 = t0 + 60_000;
    const t2 = t0 + 120_000;
    const t3 = t0 + 180_000;
    let streamCalls = 0;

    const mockFeed: MarketFeed = {
      async fetchHistoricalBars(inst, _tf, opts) {
        return [
          makeClosedBar(inst.instrumentId, t1, t3 + 1_000, "90010"),
          makeClosedBar(inst.instrumentId, t2, t3 + 1_000, "90020"),
        ].filter(
          (b) =>
            (opts?.sinceTs === undefined || b.tsEvent >= opts.sinceTs) &&
            (opts?.untilTs === undefined || b.tsEvent <= opts.untilTs),
        );
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars(inst, tf) {
        streamCalls += 1;
        if (streamCalls === 1) {
          yield {
            instrumentId: inst.instrumentId,
            timeframe: tf,
            tsEvent: t0,
            tsAvailable: t0 + 60_000,
            bar: makeClosedBar(inst.instrumentId, t0, t0 + 60_000, "90000"),
            isBarClosed: true,
          };
          throw new Error("Simulated WebSocket drop");
        }
        yield {
          instrumentId: inst.instrumentId,
          timeframe: tf,
          tsEvent: t3,
          tsAvailable: t3 + 60_000,
          bar: makeClosedBar(inst.instrumentId, t3, t3 + 60_000, "90030"),
          isBarClosed: true,
        };
      },
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed: mockFeed,
      feedMode: "LIVE",
      initialBackoffMs: 5,
      maxBackoffMs: 20,
      now: () => t3 + 120_000,
    });

    const statuses: FeedStreamStatus["mode"][] = [];
    foundation.onFeedStatus((st) => statuses.push(st.mode));

    const ticks: MarketTickEvent[] = [];
    for await (const tick of foundation.subscribeRealtime("OKX:BTC-USDT-PERP", "1m")) {
      ticks.push(tick);
      if (ticks.length >= 2) {
        break;
      }
    }

    expect(streamCalls).toBe(2);
    expect(statuses).toContain("RECONNECTING");
    expect(statuses).toContain("BACKFILLING");
    expect(statuses).toContain("LIVE");

    const pit = await foundation.queryPit({
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframe: "1m",
      cutoffTs: t3 + 120_000,
      limitBars: 10,
      includeDerivatives: false,
    });
    expect(pit.bars.map((b) => b.tsEvent)).toEqual([t0, t1, t2, t3]);

    await foundation.close();
  });

  it("catches up forward history on non-empty store while keeping past PIT snapshots byte-identical", async () => {
    const dataDir = makeTempDir();
    const t0 = 1_760_000_000_000;
    const t1 = t0 + 60_000;
    const t2 = t0 + 120_000;
    const t5 = t0 + 300_000;
    let currentNow = t0 + 60_000;

    const mockFeed: MarketFeed = {
      async fetchHistoricalBars(inst, _tf, opts) {
        const all = [
          makeClosedBar(inst.instrumentId, t1, currentNow, "90100"),
          makeClosedBar(inst.instrumentId, t2, currentNow, "90200"),
        ];
        return all.filter(
          (b) =>
            (opts?.sinceTs === undefined || b.tsEvent >= opts.sinceTs) &&
            (opts?.untilTs === undefined || b.tsEvent <= opts.untilTs),
        );
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed: mockFeed,
      autoBackfillOnEmpty: true,
      now: () => currentNow,
    });

    await foundation.ingestBar(makeClosedBar("OKX:BTC-USDT-PERP", t0, t0 + 60_000, "90000"));
    const earlyBaseline = await foundation.queryPit({
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframe: "1m",
      cutoffTs: t0 + 60_000,
      limitBars: 10,
      includeDerivatives: false,
    });
    expect(earlyBaseline.bars).toHaveLength(1);

    // Advance clock simulating restart 5 minutes later
    currentNow = t5;
    const liveCaughtUp = await foundation.queryPit({
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframe: "1m",
      cutoffTs: t5,
      limitBars: 10,
      includeDerivatives: false,
    });
    expect(liveCaughtUp.bars.map((b) => [b.tsEvent, b.tsAvailable])).toEqual([
      [t0, t0 + 60_000],
      [t1, t5],
      [t2, t5],
    ]);

    // Historical PIT cutoff must remain byte-identical
    const earlyAfter = await foundation.queryPit({
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframe: "1m",
      cutoffTs: t0 + 60_000,
      limitBars: 10,
      includeDerivatives: false,
    });
    expect(JSON.stringify(earlyAfter)).toBe(JSON.stringify(earlyBaseline));

    await foundation.close();
  });

  it("throttles streaming mark_price to 1 row per minute while always persisting funding_rate changes", async () => {
    const dataDir = makeTempDir();
    const min0 = 1_760_000_040_000; // aligned to a minute boundary
    const min1 = min0 + 60_000;

    const mockFeed: MarketFeed = {
      async fetchHistoricalBars() {
        return [];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
      async *streamDerivatives(inst) {
        const items: DerivativeRecord[] = [
          { instrumentId: inst.instrumentId, kind: "mark_price", tsEvent: min0 + 1_000, tsAvailable: min0 + 1_100, value: assertDecimalStr("90001") },
          { instrumentId: inst.instrumentId, kind: "mark_price", tsEvent: min0 + 15_000, tsAvailable: min0 + 15_100, value: assertDecimalStr("90002") },
          { instrumentId: inst.instrumentId, kind: "mark_price", tsEvent: min0 + 30_000, tsAvailable: min0 + 30_100, value: assertDecimalStr("90003") },
          { instrumentId: inst.instrumentId, kind: "mark_price", tsEvent: min0 + 45_000, tsAvailable: min0 + 45_100, value: assertDecimalStr("90004") },
          { instrumentId: inst.instrumentId, kind: "mark_price", tsEvent: min1 + 1_000, tsAvailable: min1 + 1_100, value: assertDecimalStr("90010") },
          { instrumentId: inst.instrumentId, kind: "funding_rate", tsEvent: min1 + 1_000, tsAvailable: min1 + 1_100, value: assertDecimalStr("0.0001") },
          { instrumentId: inst.instrumentId, kind: "funding_rate", tsEvent: min1 + 20_000, tsAvailable: min1 + 20_100, value: assertDecimalStr("0.0002") },
        ];
        for (const it of items) {
          yield it;
        }
      },
    };

    const foundation = new TalariaDataFoundation({ dataDir, feed: mockFeed });
    const emitted: DerivativeRecord[] = [];
    foundation.onDerivativeTick((d) => emitted.push(d));

    const ac = new AbortController();
    for await (const _rec of foundation.subscribeDerivatives("OKX:BTC-USDT-PERP", undefined, ac.signal)) {
      if (emitted.length >= 7) {
        ac.abort();
        break;
      }
    }

    expect(emitted).toHaveLength(7);
    expect(foundation.getLatestDerivatives("OKX:BTC-USDT-PERP").mark_price?.value).toBe("90010");
    // Non-archived live stream persists into Viewing Cache (not HotStore):
    // 2 mark_price rows (min0 + min1) + 2 funding_rate rows (value changed!) = 4 persisted rows
    expect(foundation.getHotStats().hotDerivativeCount).toBe(0);
    expect(foundation.getViewingCacheStats().derivativeCount).toBe(4);

    await foundation.close();
  });

  it("executes chunked DownloadManager jobs with progress, disk coverage, pause, and cancel", async () => {
    const dataDir = makeTempDir();
    const nowTs = 1_760_000_000_000;

    const mockFeed: MarketFeed = {
      async fetchHistoricalBars(inst, tf, opts) {
        const ts = opts?.sinceTs ?? nowTs - 900_000;
        return [
          {
            instrumentId: inst.instrumentId,
            timeframe: tf,
            tsEvent: ts,
            tsAvailable: nowTs,
            open: assertDecimalStr("90000"),
            high: assertDecimalStr("90100"),
            low: assertDecimalStr("89900"),
            close: assertDecimalStr("90050"),
            volume: assertDecimalStr("5"),
            isClosed: true,
          },
        ];
      },
      async fetchHistoricalDerivatives(inst, _kinds, opts) {
        return [
          {
            instrumentId: inst.instrumentId,
            kind: "open_interest",
            tsEvent: opts?.untilTs ?? nowTs,
            tsAvailable: nowTs,
            value: assertDecimalStr("12000"),
          },
        ];
      },
      async *streamBars() {},
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed: mockFeed,
      now: () => nowTs,
    });

    const jobUpdates: number[] = [];
    foundation.onDownloadJobUpdated((j) => jobUpdates.push(j.progressPct));

    const job = await foundation.enqueueDownloadJob({
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframes: ["15m", "1h"],
      rangePreset: "7d",
      includeDerivatives: true,
    });
    expect(job.state).toBe("QUEUED");

    await foundation.waitForDownloadsIdle();

    const jobs = foundation.listDownloadJobs();
    expect(jobs).toHaveLength(1);
    const done = jobs[0]!;
    expect(done.state).toBe("COMPLETED");
    expect(done.progressPct).toBe(100);
    expect(done.barsDownloaded).toBeGreaterThan(0);
    expect(done.derivativesDownloaded).toBeGreaterThan(0);
    expect(done.coverage.bytesOnDisk).toBeGreaterThan(0);
    expect(jobUpdates[jobUpdates.length - 1]).toBe(100);

    // Pause / cancel test on a second job
    const slowFeedJob = await foundation.enqueueDownloadJob({
      instrumentId: "BINANCE:ETH-USDT-PERP",
      timeframes: ["1h"],
      rangePreset: "30d",
      includeDerivatives: false,
    });
    const paused = await foundation.controlDownloadJob(slowFeedJob.jobId, "pause");
    if (paused && paused.state !== "COMPLETED") {
      expect(paused.state).toBe("PAUSED");
      const cancelled = await foundation.controlDownloadJob(slowFeedJob.jobId, "cancel");
      expect(cancelled?.state).toBe("CANCELLED");
    }
    await foundation.waitForDownloadsIdle();

    await foundation.close();
  });

  // Scale: medium | Kind: regression | Provenance: download-manager-deriv-chunking-and-resume
  it("chunks perpetual derivatives into 15-day steps, skips completed chunks on resume, and starts spot 'all' before 2018", async () => {
    const dataDir = makeTempDir();
    const nowTs = 1_760_000_000_000;
    const sixtyDaysMs = 60 * 86_400_000;
    const recordedCalls: Array<{
      readonly kind: "bars" | "derivs";
      readonly instrumentId: string;
      readonly sinceTs: number | undefined;
      readonly untilTs: number | undefined;
    }> = [];

    let resolveFirstBar!: () => void;
    const firstBarDone = new Promise<void>((resolve) => {
      resolveFirstBar = resolve;
    });
    let allowSecondStep!: () => void;
    const secondStepGate = new Promise<void>((resolve) => {
      allowSecondStep = resolve;
    });
    let barCallCount = 0;

    const gatedFeed: MarketFeed = {
      async fetchHistoricalBars(inst, tf, opts) {
        recordedCalls.push({
          kind: "bars",
          instrumentId: inst.instrumentId,
          sinceTs: opts?.sinceTs,
          untilTs: opts?.untilTs,
        });
        barCallCount += 1;
        if (barCallCount === 1) {
          resolveFirstBar();
        } else if (barCallCount === 2 && inst.contractType === "perpetual") {
          await secondStepGate;
        }
        return opts?.sinceTs !== undefined
          ? [{ ...makeClosedBar(inst.instrumentId, opts.sinceTs, nowTs), timeframe: tf }]
          : [];
      },
      async fetchHistoricalDerivatives(inst, _kinds, opts) {
        recordedCalls.push({
          kind: "derivs",
          instrumentId: inst.instrumentId,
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
      feed: gatedFeed,
      now: () => nowTs,
    });

    const perpJob = await foundation.enqueueDownloadJob({
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframes: ["1h"],
      rangePreset: "90d",
      startTs: nowTs - sixtyDaysMs,
      endTs: nowTs,
      includeDerivatives: true,
    });

    await firstBarDone;
    const paused = await foundation.controlDownloadJob(perpJob.jobId, "pause");
    expect(paused?.state).toBe("PAUSED");
    allowSecondStep();
    await foundation.waitForDownloadsIdle();

    const callsBeforeResume = recordedCalls.length;
    expect(callsBeforeResume).toBeGreaterThanOrEqual(1);

    const resumed = await foundation.controlDownloadJob(perpJob.jobId, "resume");
    expect(resumed?.state).toBe("QUEUED");
    await foundation.waitForDownloadsIdle();

    const finalJob = foundation.listDownloadJobs().find((j) => j.jobId === perpJob.jobId);
    expect(finalJob?.state).toBe("COMPLETED");
    expect(finalJob?.progressPct).toBe(100);

    // 60d span chunked into 15-day derivative steps (>= 4 steps), and no [kind, since, until] duplicated
    const derivCalls = recordedCalls.filter((c) => c.kind === "derivs");
    expect(derivCalls.length).toBeGreaterThanOrEqual(4);
    const keySet = new Set(
      recordedCalls.map((c) => `${c.kind}|${c.instrumentId}|${c.sinceTs}|${c.untilTs}`),
    );
    expect(keySet.size).toBe(recordedCalls.length);

    // Spot "all" preset starts in 2017 (before 2018-01-01)
    const spotJob = await foundation.enqueueDownloadJob({
      instrumentId: "BINANCE:BTC-USDT-SPOT",
      timeframes: ["1d"],
      rangePreset: "all",
      includeDerivatives: false,
    });
    expect(spotJob.startTs).toBeLessThan(Date.UTC(2018, 0, 1));
    await foundation.waitForDownloadsIdle();

    await foundation.close();
  });
});
