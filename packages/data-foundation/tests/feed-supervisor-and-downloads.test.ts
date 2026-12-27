/**
 * Tests for FeedSupervisor (reconnect, gap backfill, forward catch-up & PIT invariance),
 * 1-minute streaming derivative throttling, and DownloadManager queue/progress/pause/cancel.
 * Provenance: Ticket 03, spec.md, ADR-0003.
 * Scale: medium | Kind: spec
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  NOOP_HEALTH_REPORTER,
  assertDecimalStr,
  type BarRecord,
  type DerivativeRecord,
  type FeedStreamStatus,
  type MarketTickEvent,
} from "@talaria/types";
import {
  DownloadManager,
  HotStore,
  ManifestStore,
  TalariaDataFoundation,
  type MarketFeed,
} from "../src/index.js";
import { STALE_STREAM_ABORT_REASON } from "../src/feed-microstructure-helpers.js";
import { UnsupportedDerivativeChannelError } from "../src/health-probes.js";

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
  it.each([
    ["OKX:BTC-USDT-PERP", ["index_price"], undefined, 75_000],
    ["OKX:BTC-USDT-PERP", ["index_price", "mark_price"], undefined, 30_000],
    ["BINANCE:BTC-USDT-PERP", ["index_price"], undefined, 30_000],
    ["OKX:BTC-USDT-PERP", ["index_price"], 12_000, 12_000],
  ] as const)("uses the expected silence window for %s %j (override %s)", async (id, kinds, override, limit) => {
    let now = 1_760_000_000_000;
    const ac = new AbortController();
    const statuses: FeedStreamStatus[] = [];
    const foundation = new TalariaDataFoundation({
      dataDir: makeTempDir(),
      feedMode: "LIVE",
      now: () => now,
      auxStreamWatchdogIntervalMs: 1_000,
      ...(override === undefined ? {} : { derivStaleTimeoutMs: override }),
      feed: {
        async fetchHistoricalBars() { return []; },
        async fetchHistoricalDerivatives() { return []; },
        async *streamBars() {},
        async *streamDerivatives(_instrument, _kinds, signal) {
          await new Promise<void>((resolve) => {
            if (signal?.aborted) resolve();
            else signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        },
      },
    });
    const off = foundation.onFeedStatus((status) => statuses.push(status));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const reader = foundation.subscribeDerivatives(id, kinds, ac.signal)[Symbol.asyncIterator]();
    const pending = reader.next();
    try {
      now += limit - 1;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(statuses.map((status) => status.mode)).toEqual(["LIVE"]);
      now++;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(statuses.some((status) => status.mode === "STALE")).toBe(true);
    } finally {
      ac.abort();
      await pending;
      vi.useRealTimers();
      off();
      await foundation.close();
    }
  });

  it("ends an unsupported derivative without leaving a live stream or retrying", async () => {
    const recordComponentCheck = vi.fn();
    const reportAnomaly = vi.fn();
    let attempts = 0;
    const foundation = new TalariaDataFoundation({
      dataDir: makeTempDir(),
      feedMode: "LIVE",
      health: { ...NOOP_HEALTH_REPORTER, recordComponentCheck, reportAnomaly },
      feed: {
        async fetchHistoricalBars() { return []; },
        async fetchHistoricalDerivatives() { return []; },
        async *streamBars() {},
        async *streamDerivatives() {
          attempts++;
          throw new UnsupportedDerivativeChannelError("unsupported index");
        },
      },
    });
    try {
      const reader = foundation.subscribeDerivatives("OKX:BTC-USDT-PERP", ["index_price"])[Symbol.asyncIterator]();
      expect((await reader.next()).done).toBe(true);
      expect(attempts).toBe(1);
      expect(foundation.getFeedStatuses()).toEqual([]);
      expect(reportAnomaly).not.toHaveBeenCalled();
      expect(recordComponentCheck).toHaveBeenLastCalledWith(expect.objectContaining({
        componentId: "stream:deriv:OKX:BTC-USDT-PERP",
        status: "warn",
        details: { advisory: true },
      }));
    } finally {
      await foundation.close();
    }
  });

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
    let resolveBackfilled!: () => void;
    const backfilledDone = new Promise<void>((resolve) => {
      resolveBackfilled = resolve;
    });
    foundation.onBarsBackfilled(() => resolveBackfilled());

    const ticks: MarketTickEvent[] = [];
    for await (const tick of foundation.subscribeRealtime("OKX:BTC-USDT-PERP", "1m")) {
      ticks.push(tick);
      if (ticks.length >= 2) {
        await backfilledDone;
        await new Promise((r) => setTimeout(r, 20));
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

    // Advance clock simulating restart 5 minutes later: SWR returns local t0 immediately and catches up [t1, t2] asynchronously
    currentNow = t5;
    const backfilledPromise = new Promise<number[]>((resolve) => {
      const unsub = foundation.onBarsBackfilled((ev) => {
        if (ev.reason === "catchup") {
          unsub();
          resolve(ev.bars.map((b) => b.tsEvent));
        }
      });
    });
    const swrInitial = await foundation.queryPit({
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframe: "1m",
      cutoffTs: t5,
      limitBars: 10,
      includeDerivatives: false,
    });
    expect(swrInitial.bars.map((b) => [b.tsEvent, b.tsAvailable])).toEqual([[t0, t0 + 60_000]]);

    const caughtUpTs = await backfilledPromise;
    expect(caughtUpTs).toEqual([t1, t2]);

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

  // Scale: medium | Kind: regression | Provenance: P1-4-contiguous-chunking
  it("keeps bar download chunks contiguous without dropping boundary candles when startTs/endTs have sub-bar offsets", async () => {
    const m1Ms = 60_000;
    const t0 = Date.UTC(2025, 0, 1, 0, 0, 0);

    // Case 1: explicit 30s sub-bar offset across >500 bars (2 chunks on 1m)
    {
      const dataDir = makeTempDir();
      const startTs = t0 + 30_000;
      const endTs = t0 + 600 * m1Ms + 30_000;
      const nowTs = endTs + m1Ms;

      const feed: MarketFeed = {
        async fetchHistoricalBars(inst, _tf, opts) {
          const since = opts?.sinceTs ?? startTs;
          const until = opts?.untilTs ?? endTs;
          const out: BarRecord[] = [];
          const firstBar = Math.ceil(since / m1Ms) * m1Ms;
          const lastBar = Math.floor(until / m1Ms) * m1Ms;
          for (let ts = firstBar; ts <= lastBar; ts += m1Ms) {
            out.push(makeClosedBar(inst.instrumentId, ts, nowTs, "50000"));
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
        now: () => nowTs,
      });

      await foundation.enqueueDownloadJob({
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframes: ["1m"],
        rangePreset: "7d",
        startTs,
        endTs,
        includeDerivatives: false,
      });
      await foundation.waitForDownloadsIdle();

      const view = await foundation.queryPit({
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: nowTs,
        limitBars: 1_000,
        includeDerivatives: false,
      });
      expect(view.bars).toHaveLength(601);
      for (let i = 0; i <= 600; i += 1) {
        expect(view.bars[i]!.tsEvent).toBe(t0 + i * m1Ms);
      }
      const datasets = await foundation.listLocalDatasets();
      expect(datasets[0]?.hasGaps).toBe(false);

      await foundation.close();
    }

    // Case 2: 7d preset with sub-bar ms offset on nowTs covers all 7d*96+1 15m bars contiguously across multiple chunks
    {
      const dataDir = makeTempDir();
      const m15Ms = 15 * m1Ms;
      const nowTs = t0 + 7 * 86_400_000 + 30_123;
      const expectedFirstBar = t0;
      const expectedLastBar = t0 + 7 * 86_400_000;

      const feed: MarketFeed = {
        async fetchHistoricalBars(inst, tf, opts) {
          const since = opts?.sinceTs ?? 0;
          const until = opts?.untilTs ?? nowTs;
          const out: BarRecord[] = [];
          const firstBar = Math.ceil(since / m15Ms) * m15Ms;
          const lastBar = Math.floor(until / m15Ms) * m15Ms;
          for (let ts = firstBar; ts <= lastBar; ts += m15Ms) {
            out.push({ ...makeClosedBar(inst.instrumentId, ts, nowTs, "50000"), timeframe: tf });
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
        flushThreshold: 5_000,
        now: () => nowTs,
      });

      await foundation.enqueueDownloadJob({
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframes: ["15m"],
        rangePreset: "7d",
        includeDerivatives: false,
      });
      await foundation.waitForDownloadsIdle();

      const datasets = await foundation.listLocalDatasets();
      expect(datasets[0]?.hasGaps).toBe(false);
      expect(datasets[0]?.timeframes[0]?.earliestBarTs).toBe(expectedFirstBar);
      expect(datasets[0]?.timeframes[0]?.latestBarTs).toBe(expectedLastBar);
      expect(datasets[0]?.timeframes[0]?.barCount).toBe(7 * 96 + 1);

      await foundation.close();
    }
  }, 15_000);

  // Scale: medium | Kind: regression | Provenance: P1-1-readOnly-mode
  it("supports readOnly mode without mutating RUNNING download jobs, triggering autoBackfill, or allowing writes", async () => {
    const dataDir = makeTempDir();
    const t0 = 1_760_000_040_000;
    const cutoff = t0 + 120_000;
    let feedFetchCount = 0;

    const spyFeed: MarketFeed = {
      async fetchHistoricalBars() {
        feedFetchCount += 1;
        return [];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
    };

    // 1. Seed writable foundation with a bar, snapshot, and a RUNNING download job in downloads.sqlite
    const rw = new TalariaDataFoundation({
      dataDir,
      feed: spyFeed,
      now: () => cutoff,
    });
    await rw.ingestBar(makeClosedBar("OKX:BTC-USDT-PERP", t0, t0 + 60_000, "90000"));
    const frozen = await rw.freezeEvidenceSnapshot(
      {
        instrumentId: "OKX:BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: cutoff,
        limitBars: 10,
        includeDerivatives: false,
      },
      "RESEARCH_AUDIT",
    );
    await rw.close();

    // Insert a RUNNING download job directly (simulating another active daemon)
    const dlDb = new DatabaseSync(path.join(dataDir, "downloads.sqlite"));
    dlDb
      .prepare(
        `INSERT INTO download_jobs (
          job_id, venue, instrument_id, timeframes_json, include_derivatives,
          range_preset, start_ts, end_ts, state, progress_pct,
          bars_downloaded, derivatives_downloaded, current_step, error_message,
          coverage_json, created_ts, updated_ts
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'RUNNING', 40, 10, 0, 'Bars 1m', NULL, ?, ?, ?)`,
      )
      .run(
        "dl-active-running",
        "okx",
        "OKX:BTC-USDT-PERP",
        JSON.stringify(["1m"]),
        0,
        "7d",
        t0,
        cutoff,
        JSON.stringify({ bytesOnDisk: 0, note: "OKX" }),
        t0,
        cutoff,
      );
    dlDb.close();

    // 2. Open readOnly: true foundation (even with autoBackfillOnEmpty: true requested)
    const ro = new TalariaDataFoundation({
      dataDir,
      feed: spyFeed,
      readOnly: true,
      autoBackfillOnEmpty: true,
      now: () => cutoff,
    });

    // RUNNING job must stay RUNNING
    const roJobs = ro.listDownloadJobs();
    expect(roJobs).toHaveLength(1);
    expect(roJobs[0]?.jobId).toBe("dl-active-running");
    expect(roJobs[0]?.state).toBe("RUNNING");

    // Reads work cleanly and queryPit never triggers auto-backfill
    expect(ro.isArchivedInstrument("OKX:BTC-USDT-PERP")).toBe(true);
    const view = await ro.queryPit({
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframe: "1m",
      cutoffTs: cutoff,
      limitBars: 10,
      includeDerivatives: false,
    });
    expect(view.bars).toHaveLength(1);
    const emptyUnarchivedView = await ro.queryPit({
      instrumentId: "BINANCE:SOL-USDT-PERP",
      timeframe: "1m",
      cutoffTs: cutoff,
      limitBars: 10,
      includeDerivatives: false,
    });
    expect(emptyUnarchivedView.bars).toEqual([]);
    expect(feedFetchCount).toBe(0);

    const datasets = await ro.listLocalDatasets();
    expect(datasets.map((d) => d.instrumentId)).toEqual(["OKX:BTC-USDT-PERP"]);
    const snap = await ro.getEvidenceSnapshot(frozen.snapshotId);
    expect(snap?.sha256).toBe(frozen.sha256);

    // Writes reject cleanly
    await expect(
      ro.backfill({ instrumentId: "OKX:BTC-USDT-PERP", timeframe: "1m" }),
    ).rejects.toThrow(/read-only/i);
    await expect(
      ro.ingestBar(makeClosedBar("OKX:BTC-USDT-PERP", t0 + 60_000, cutoff, "90100")),
    ).rejects.toThrow(/read-only/i);
    await expect(
      ro.ingestDerivative({
        instrumentId: "OKX:BTC-USDT-PERP",
        kind: "funding_rate",
        tsEvent: t0,
        tsAvailable: cutoff,
        value: assertDecimalStr("0.0001"),
      }),
    ).rejects.toThrow(/read-only/i);
    await expect(
      ro.promoteToArchivedDataset("BINANCE:SOL-USDT-PERP", "manual_ingest"),
    ).rejects.toThrow(/read-only/i);
    await expect(ro.flushColdStore()).rejects.toThrow(/read-only/i);
    await expect(ro.deleteArchivedDataset("OKX:BTC-USDT-PERP")).rejects.toThrow(/read-only/i);

    await ro.close();

    // Confirm on disk downloads.sqlite still has state='RUNNING'
    const verifyDb = new DatabaseSync(path.join(dataDir, "downloads.sqlite"), { readOnly: true });
    const row = verifyDb
      .prepare("SELECT state FROM download_jobs WHERE job_id = ?")
      .get("dl-active-running") as { state: string };
    verifyDb.close();
    expect(row.state).toBe("RUNNING");
  });

  // Scale: small | Kind: regression | Provenance: tier1-batched-flush-download-manager
  it("batches cold flushes across multiple chunks instead of flushing every chunk", async () => {
    const dataDir = makeTempDir();
    const nowTs = Date.UTC(2025, 6, 1, 0, 0, 0);
    const hotStore = new HotStore(dataDir);
    const manifestStore = new ManifestStore(dataDir);
    let flushCalls = 0;

    // 700 minutes -> 2 chunks (500 bars + 200 bars) on 1m
    const dm = new DownloadManager({
      dataDir,
      hotStore,
      manifestStore,
      now: () => nowTs,
      runner: {
        resolveInstrument(instrumentId) {
          return {
            instrumentId,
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
        },
        async backfillChunk({ instrument, timeframe, sinceTs, untilTs }) {
          let count = 0;
          const batch: BarRecord[] = [];
          for (let ts = sinceTs; ts <= untilTs; ts += 60_000) {
            batch.push({ ...makeClosedBar(instrument.instrumentId, ts, nowTs, "90000"), timeframe });
            count += 1;
          }
          hotStore.appendBarsBatch(batch);
          return count;
        },
        async backfillDerivativesChunk() {
          return 0;
        },
        async flushColdStore() {
          flushCalls += 1;
        },
      },
    });

    const job = await dm.enqueue({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframes: ["1m"],
      rangePreset: "7d",
      startTs: nowTs - 700 * 60_000,
      endTs: nowTs,
      includeDerivatives: false,
    });
    await dm.waitForIdle();

    const done = dm.getJob(job.jobId);
    expect(done?.state).toBe("COMPLETED");
    expect(done?.progressPct).toBe(100);
    expect(done?.barsDownloaded).toBe(701);
    expect(flushCalls).toBe(1);

    dm.close();
    manifestStore.close();
    hotStore.close();
  });

  it("marks bar stream STALE when no live ticks arrive and recovers to LIVE once a tick arrives", async () => {
    const dataDir = makeTempDir();
    const t0 = 1_760_000_000_000;
    let currentNow = t0;
    let releaseTick!: () => void;
    const tickGate = new Promise<void>((resolve) => {
      releaseTick = resolve;
    });

    const mockFeed: MarketFeed = {
      async fetchHistoricalBars() {
        return [];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars(inst, tf, signal) {
        await Promise.race([
          tickGate,
          new Promise<void>((resolve) => {
            if (signal?.aborted) {
              resolve();
              return;
            }
            signal?.addEventListener("abort", () => resolve(), { once: true });
          }),
        ]);
        if (signal?.aborted) return;
        yield {
          instrumentId: inst.instrumentId,
          timeframe: tf,
          tsEvent: t0,
          tsAvailable: currentNow,
          bar: {
            ...makeClosedBar(inst.instrumentId, t0, currentNow, "90010"),
            isClosed: false,
          },
          isBarClosed: false,
        };
      },
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed: mockFeed,
      feedMode: "LIVE",
      barStreamWatchdogIntervalMs: 10,
      barStreamInitialTickTimeoutMs: 25,
      barStreamCloseGraceMs: 25,
      now: () => currentNow,
    });

    const modes: FeedStreamStatus["mode"][] = [];
    const unsubStatus = foundation.onFeedStatus((st) => {
      if (st.kind === "bars") {
        modes.push(st.mode);
      }
    });

    const ac = new AbortController();
    const ticks: MarketTickEvent[] = [];
    const consumer = (async () => {
      for await (const tick of foundation.subscribeRealtime("OKX:BTC-USDT-PERP", "1m")) {
        ticks.push(tick);
        if (ticks.length >= 1) {
          ac.abort();
          break;
        }
      }
    })();

    // Advance mock clock past initial tick timeout without emitting any tick -> STALE
    await new Promise((r) => setTimeout(r, 15));
    currentNow = t0 + 35;
    await new Promise((r) => setTimeout(r, 25));

    expect(modes).toContain("STALE");

    // Emit a live tick -> recovers to LIVE
    releaseTick();
    await consumer;
    unsubStatus();

    expect(ticks).toHaveLength(1);
    expect(modes[modes.length - 1]).toBe("LIVE");

    await foundation.close();
  });

  it("catches up missed closed bars and reconnects when an open bar misses its close deadline", async () => {
    const dataDir = makeTempDir();
    const t0 = 1_760_000_000_000;
    const t1 = t0 + 60_000;
    let currentNow = t0 + 5_000;
    let streamCalls = 0;

    const mockFeed: MarketFeed = {
      async fetchHistoricalBars(inst) {
        return [makeClosedBar(inst.instrumentId, t0, currentNow, "90005")];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars(inst, tf, signal) {
        streamCalls += 1;
        if (streamCalls === 1) {
          // Emit one open tick for t0 then stall past t0 close + grace
          yield {
            instrumentId: inst.instrumentId,
            timeframe: tf,
            tsEvent: t0,
            tsAvailable: currentNow,
            bar: {
              ...makeClosedBar(inst.instrumentId, t0, currentNow, "90000"),
              isClosed: false,
            },
            isBarClosed: false,
          };
          await new Promise<void>((resolve) => {
            if (signal?.aborted) {
              resolve();
              return;
            }
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return;
        }
        yield {
          instrumentId: inst.instrumentId,
          timeframe: tf,
          tsEvent: t1,
          tsAvailable: currentNow,
          bar: makeClosedBar(inst.instrumentId, t1, currentNow, "90020"),
          isBarClosed: true,
        };
      },
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed: mockFeed,
      feedMode: "LIVE",
      initialBackoffMs: 5,
      maxBackoffMs: 10,
      barStreamWatchdogIntervalMs: 10,
      barStreamInitialTickTimeoutMs: 25,
      barStreamCloseGraceMs: 25,
      now: () => currentNow,
    });

    const statuses: FeedStreamStatus[] = [];
    const backfilled: Array<{ reason: string; tsList: number[] }> = [];
    const unsubStatus = foundation.onFeedStatus((s) => {
      if (s.kind === "bars") statuses.push(s);
    });
    const unsubBackfill = foundation.onBarsBackfilled((ev) => {
      backfilled.push({ reason: ev.reason, tsList: ev.bars.map((b) => b.tsEvent) });
    });

    const ticks: MarketTickEvent[] = [];
    const consumer = (async () => {
      for await (const tick of foundation.subscribeRealtime("OKX:BTC-USDT-PERP", "1m")) {
        ticks.push(tick);
        if (ticks.length >= 2) {
          break;
        }
      }
    })();

    // Wait for first open tick, then advance clock past t0 close (t0 + 60s) + grace (25ms)
    await new Promise((r) => setTimeout(r, 20));
    currentNow = t0 + 60_000 + 30;
    await consumer;

    unsubStatus();
    unsubBackfill();

    expect(streamCalls).toBeGreaterThanOrEqual(2);
    expect(statuses.some((s) => s.mode === "STALE")).toBe(true);
    expect(backfilled.some((b) => b.reason === "catchup" && b.tsList.includes(t0))).toBe(true);
    expect(ticks.map((t) => t.tsEvent)).toEqual([t0, t1]);

    await foundation.close();
  });

  it("detects mid-bar silent freeze via updating mark_price and reconnects with STALE_STREAM_ABORT_REASON", async () => {
    const dataDir = makeTempDir();
    const h1Ms = 3_600_000;
    const t0 = 1_760_000_400_000;
    let currentNow = t0 + 10_000;
    let streamCalls = 0;
    const capturedAbortReasons: unknown[] = [];

    let markVal = "90000";
    const mockFeed: MarketFeed = {
      async fetchHistoricalBars() {
        return [];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars(inst, tf, signal) {
        streamCalls += 1;
        if (streamCalls === 1) {
          yield {
            instrumentId: inst.instrumentId,
            timeframe: tf,
            tsEvent: t0,
            tsAvailable: currentNow,
            bar: {
              ...makeClosedBar(inst.instrumentId, t0, currentNow, "90000"),
              timeframe: tf,
              isClosed: false,
            },
            isBarClosed: false,
          };
          await new Promise<void>((resolve) => {
            if (signal?.aborted) {
              capturedAbortReasons.push(signal.reason);
              resolve();
              return;
            }
            signal?.addEventListener(
              "abort",
              () => {
                capturedAbortReasons.push(signal.reason);
                resolve();
              },
              { once: true },
            );
          });
          return;
        }
        yield {
          instrumentId: inst.instrumentId,
          timeframe: tf,
          tsEvent: t0,
          tsAvailable: currentNow,
          bar: {
            ...makeClosedBar(inst.instrumentId, t0, currentNow, "90080"),
            timeframe: tf,
            isClosed: false,
          },
          isBarClosed: false,
        };
      },
      async *streamDerivatives(inst, _kinds, signal) {
        while (!signal?.aborted) {
          yield {
            instrumentId: inst.instrumentId,
            kind: "mark_price",
            tsEvent: currentNow,
            tsAvailable: currentNow,
            value: assertDecimalStr(markVal),
          };
          await new Promise((r) => setTimeout(r, 15));
        }
      },
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed: mockFeed,
      feedMode: "LIVE",
      initialBackoffMs: 5,
      maxBackoffMs: 10,
      barStreamWatchdogIntervalMs: 10,
      barStreamInitialTickTimeoutMs: 500,
      barStreamCloseGraceMs: 500,
      barStreamMidBarStaleMs: 40,
      barStreamMaxSilenceMs: 10_000,
      now: () => currentNow,
    });

    const derivAc = new AbortController();
    const derivConsumer = (async () => {
      for await (const _d of foundation.subscribeDerivatives("OKX:BTC-USDT-PERP", ["mark_price"], derivAc.signal)) {
        // drive latestDerivativesByInstrument
      }
    })();

    const statuses: FeedStreamStatus[] = [];
    const unsubStatus = foundation.onFeedStatus((s) => {
      if (s.kind === "bars") statuses.push(s);
    });

    const ticks: MarketTickEvent[] = [];
    const consumer = (async () => {
      for await (const tick of foundation.subscribeRealtime("OKX:BTC-USDT-PERP", "1h")) {
        ticks.push(tick);
        if (ticks.length >= 2) {
          break;
        }
      }
    })();

    // Advance clock only 50ms into a 1h bar while mark_price updates (still ~59m before barCloseTs)
    await new Promise((r) => setTimeout(r, 20));
    currentNow += 50;
    markVal = "90075";
    await consumer;
    derivAc.abort();
    await derivConsumer;
    unsubStatus();

    expect(streamCalls).toBeGreaterThanOrEqual(2);
    expect(capturedAbortReasons).toContain(STALE_STREAM_ABORT_REASON);
    expect(
      statuses.some(
        (s) => s.mode === "STALE" && s.message?.includes("mark price is updating"),
      ),
    ).toBe(true);
    expect(ticks.map((t) => t.bar.close)).toEqual(["90000", "90080"]);
    expect(t0 + h1Ms - currentNow).toBeGreaterThan(3_000_000);

    await foundation.close();
  });

  it("detects prolonged mid-bar silence without derivatives via barStreamMaxSilenceMs", async () => {
    const dataDir = makeTempDir();
    const t0 = 1_760_000_400_000;
    let currentNow = t0 + 10_000;
    let streamCalls = 0;

    const mockFeed: MarketFeed = {
      async fetchHistoricalBars() {
        return [];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars(inst, tf, signal) {
        streamCalls += 1;
        if (streamCalls === 1) {
          yield {
            instrumentId: inst.instrumentId,
            timeframe: tf,
            tsEvent: t0,
            tsAvailable: currentNow,
            bar: {
              ...makeClosedBar(inst.instrumentId, t0, currentNow, "90000"),
              timeframe: tf,
              isClosed: false,
            },
            isBarClosed: false,
          };
          await new Promise<void>((resolve) => {
            if (signal?.aborted) {
              resolve();
              return;
            }
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return;
        }
        yield {
          instrumentId: inst.instrumentId,
          timeframe: tf,
          tsEvent: t0,
          tsAvailable: currentNow,
          bar: {
            ...makeClosedBar(inst.instrumentId, t0, currentNow, "90055"),
            timeframe: tf,
            isClosed: false,
          },
          isBarClosed: false,
        };
      },
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed: mockFeed,
      feedMode: "LIVE",
      initialBackoffMs: 5,
      maxBackoffMs: 10,
      barStreamWatchdogIntervalMs: 10,
      barStreamInitialTickTimeoutMs: 500,
      barStreamCloseGraceMs: 500,
      barStreamMidBarStaleMs: 0,
      barStreamMaxSilenceMs: 45,
      now: () => currentNow,
    });

    const statuses: FeedStreamStatus[] = [];
    const unsubStatus = foundation.onFeedStatus((s) => {
      if (s.kind === "bars") statuses.push(s);
    });

    const ticks: MarketTickEvent[] = [];
    const consumer = (async () => {
      for await (const tick of foundation.subscribeRealtime("OKX:BTC-USDT-PERP", "1h")) {
        ticks.push(tick);
        if (ticks.length >= 2) {
          break;
        }
      }
    })();

    await new Promise((r) => setTimeout(r, 20));
    currentNow += 50;
    await consumer;
    unsubStatus();

    expect(streamCalls).toBeGreaterThanOrEqual(2);
    expect(
      statuses.some((s) => s.mode === "STALE" && s.message?.includes("prolonged period")),
    ).toBe(true);
    expect(ticks.map((t) => t.bar.close)).toEqual(["90000", "90055"]);

    await foundation.close();
  });

  it("heals missed closed bars immediately on the first intra-bar tick of a newer bar without re-fetching", async () => {
    const dataDir = makeTempDir();
    const t0 = 1_760_000_000_000;
    const t1 = t0 + 60_000;
    const t2 = t0 + 120_000;
    const nowTs = t2 + 10_000;
    let restFetchCalls = 0;

    const mockFeed: MarketFeed = {
      async fetchHistoricalBars(inst) {
        restFetchCalls += 1;
        return [makeClosedBar(inst.instrumentId, t1, nowTs, "90010")];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars(inst, tf) {
        // Closed t0, then skip t1 and emit two intra-bar ticks for t2
        yield {
          instrumentId: inst.instrumentId,
          timeframe: tf,
          tsEvent: t0,
          tsAvailable: t0 + 60_000,
          bar: makeClosedBar(inst.instrumentId, t0, t0 + 60_000, "90000"),
          isBarClosed: true,
        };
        yield {
          instrumentId: inst.instrumentId,
          timeframe: tf,
          tsEvent: t2,
          tsAvailable: t2 + 2_000,
          bar: { ...makeClosedBar(inst.instrumentId, t2, t2 + 2_000, "90020"), isClosed: false },
          isBarClosed: false,
        };
        yield {
          instrumentId: inst.instrumentId,
          timeframe: tf,
          tsEvent: t2,
          tsAvailable: t2 + 4_000,
          bar: { ...makeClosedBar(inst.instrumentId, t2, t2 + 4_000, "90025"), isClosed: false },
          isBarClosed: false,
        };
      },
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed: mockFeed,
      feedMode: "LIVE",
      barStreamWatchdogIntervalMs: 0,
      now: () => nowTs,
    });

    const backfilled: Array<{ reason: string; tsList: number[] }> = [];
    let resolveBackfill!: () => void;
    const backfillDone = new Promise<void>((resolve) => {
      resolveBackfill = resolve;
    });
    const unsubBackfill = foundation.onBarsBackfilled((ev) => {
      backfilled.push({ reason: ev.reason, tsList: ev.bars.map((b) => b.tsEvent) });
      resolveBackfill();
    });

    const ticks: MarketTickEvent[] = [];
    for await (const tick of foundation.subscribeRealtime("OKX:BTC-USDT-PERP", "1m")) {
      ticks.push(tick);
      if (ticks.length >= 3) {
        await backfillDone;
        break;
      }
    }
    unsubBackfill();

    expect(restFetchCalls).toBe(1);
    expect(backfilled).toEqual([{ reason: "gap_heal", tsList: [t1] }]);

    const pit = await foundation.queryPit({
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframe: "1m",
      cutoffTs: nowTs,
      limitBars: 10,
      includeDerivatives: false,
    });
    expect(pit.bars.map((b) => b.tsEvent)).toEqual([t0, t1]);

    await foundation.close();
  });

  // Provenance: Ticket 05 (Part 4), ADR-0009 | Scale: medium | Kind: spec
  it("persists DownloadJob source, enforces VenueDataCapability bounds, and reports getLocalTimeframeCoverage", async () => {
    const dataDir = makeTempDir();
    const baseTs = Date.UTC(2026, 0, 10, 0, 0, 0);
    const nowTs = baseTs + 600_000;
    const feed: MarketFeed = {
      async fetchHistoricalBars(inst, tf, opts) {
        const since = opts?.sinceTs ?? baseTs;
        return [
          { ...makeClosedBar(inst.instrumentId, since, since + 60_000, "50000"), timeframe: tf },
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
      now: () => nowTs,
    });

    // Rejects unsupported OKX timeframe ("8h") per VenueDataCapability
    await expect(
      foundation.enqueueDownloadJob({
        instrumentId: "OKX:BTC-USDT-PERP",
        timeframes: ["8h"],
        rangePreset: "7d",
        source: "AI",
      }),
    ).rejects.toThrow(/Unsupported timeframe/i);

    // Rejects range strictly preceding venue earliest history
    await expect(
      foundation.enqueueDownloadJob({
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframes: ["1h"],
        startTs: Date.UTC(2016, 0, 1),
        endTs: Date.UTC(2016, 1, 1),
        source: "AI",
      }),
    ).rejects.toThrow(/earliest history/i);

    // Persists AI source and clamps startTs to venue earliest history
    const aiJob = await foundation.enqueueDownloadJob({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframes: ["1m"],
      startTs: baseTs,
      endTs: baseTs + 120_000,
      includeDerivatives: false,
      source: "AI",
    });
    expect(aiJob.source).toBe("AI");
    await foundation.waitForDownloadsIdle();

    const persisted = foundation.listDownloadJobs().find((j) => j.jobId === aiJob.jobId);
    expect(persisted?.source).toBe("AI");
    expect(persisted?.state).toBe("COMPLETED");

    const cov = await foundation.getLocalTimeframeCoverage("BINANCE:BTC-USDT-PERP", "1m");
    expect(cov.isArchived).toBe(true);
    expect(cov.barCount).toBeGreaterThanOrEqual(1);
    expect(cov.coveredIntervals.length).toBeGreaterThanOrEqual(1);

    const emptyCov = await foundation.getLocalTimeframeCoverage("OKX:ETH-USDT-PERP", "15m");
    expect(emptyCov.isArchived).toBe(false);
    expect(emptyCov.barCount).toBe(0);
    expect(emptyCov.coveredIntervals).toEqual([]);

    await foundation.close();
  });

  it("clears historyGenesisTs and sessionHistoryCoverage when Download Job completes so queryPit immediately sees newly downloaded older bars", async () => {
    const dataDir = makeTempDir();
    const hourMs = 3_600_000;
    const oldBarTs = Date.UTC(2026, 11, 1, 0, 0, 0);
    const recentBarTs = Date.UTC(2026, 11, 5, 0, 0, 0);
    const cutoffTs = recentBarTs + hourMs;
    let downloadHistoryUnlocked = false;
    let fetchCalls = 0;

    const mockFeed: MarketFeed = {
      async fetchHistoricalBars(inst, tf, opts) {
        fetchCalls += 1;
        const all = downloadHistoryUnlocked
          ? [
              {
                ...makeClosedBar(inst.instrumentId, oldBarTs, oldBarTs + hourMs, "90100"),
                timeframe: tf,
              },
              {
                ...makeClosedBar(inst.instrumentId, recentBarTs, recentBarTs + hourMs, "90500"),
                timeframe: tf,
              },
            ]
          : [
              {
                ...makeClosedBar(inst.instrumentId, recentBarTs, recentBarTs + hourMs, "90500"),
                timeframe: tf,
              },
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
      now: () => cutoffTs + hourMs,
    });

    // Archive recent bar first, then query deeper window while older history is empty (sets historyGenesisTs)
    const seedJob = await foundation.enqueueDownloadJob({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframes: ["1h"],
      startTs: recentBarTs,
      endTs: cutoffTs,
      includeDerivatives: false,
    });
    expect(seedJob.jobId).toBeTruthy();
    await foundation.waitForDownloadsIdle();

    const beforeDownload = await foundation.queryPit({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      cutoffTs,
      limitBars: 100,
      includeDerivatives: false,
    });
    expect(beforeDownload.bars.map((b) => b.tsEvent)).toEqual([recentBarTs]);

    // While download hasn't run, historyGenesisTs prevents re-fetching old bars
    downloadHistoryUnlocked = true;
    const callsBeforeDownload = fetchCalls;
    const stillCachedGenesis = await foundation.queryPit({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      cutoffTs,
      limitBars: 100,
      includeDerivatives: false,
    });
    expect(stillCachedGenesis.bars.map((b) => b.tsEvent)).toEqual([recentBarTs]);
    expect(fetchCalls).toBe(callsBeforeDownload);

    // 2. Completing a Download Job clears historyGenesisTs + sessionHistoryCoverage
    const job = await foundation.enqueueDownloadJob({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframes: ["1h"],
      startTs: oldBarTs,
      endTs: recentBarTs,
      includeDerivatives: false,
    });
    await foundation.waitForDownloadsIdle();
    const completed = foundation.listDownloadJobs().find((j) => j.jobId === job.jobId);
    expect(completed?.state).toBe("COMPLETED");

    const afterDownload = await foundation.queryPit({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      cutoffTs,
      limitBars: 100,
      includeDerivatives: false,
    });
    expect(afterDownload.bars.map((b) => b.tsEvent)).toEqual([oldBarTs, recentBarTs]);

    await foundation.close();
  });

  it("runs disjoint DownloadManager jobs concurrently, respects per-venue caps, serializes overlapping bar scopes, and chunks completed Binance months", async () => {
    const dataDir = makeTempDir();
    const nowTs = Date.UTC(2026, 11, 20, 10, 0, 0);
    const hotStore = new HotStore(dataDir);
    const manifestStore = new ManifestStore(dataDir);

    let maxConcurrentVenue = 0;
    let currentVenueActive = 0;
    const chunkCalls: Array<{ instrumentId: string; timeframe: string; sinceTs: number; untilTs: number }> = [];

    const dm = new DownloadManager({
      dataDir,
      hotStore,
      manifestStore,
      now: () => nowTs,
      maxConcurrentJobs: 4,
      maxConcurrentChunksPerVenue: { binance: 3, okx: 2 },
      runner: {
        resolveInstrument(instrumentId) {
          const venue = instrumentId.startsWith("OKX:") ? "okx" : "binance";
          return {
            instrumentId,
            venue,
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
        },
        async backfillChunk({ instrument, timeframe, sinceTs, untilTs }) {
          chunkCalls.push({ instrumentId: instrument.instrumentId, timeframe, sinceTs, untilTs });
          if (instrument.venue === "binance") {
            currentVenueActive += 1;
            if (currentVenueActive > maxConcurrentVenue) maxConcurrentVenue = currentVenueActive;
          }
          await new Promise((r) => setTimeout(r, 40));
          if (instrument.venue === "binance") {
            currentVenueActive -= 1;
          }
          return 1;
        },
        async backfillDerivativesChunk() {
          return 0;
        },
        async flushColdStore() {},
      },
    });

    // 1) Disjoint Binance jobs execute concurrently up to venue cap (3)
    const startMs = Date.now();
    const j1 = await dm.enqueue({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframes: ["1h"],
      rangePreset: "incremental",
      startTs: nowTs - 3_600_000,
      endTs: nowTs,
      includeDerivatives: false,
    });
    const j2 = await dm.enqueue({
      instrumentId: "BINANCE:ETH-USDT-PERP",
      timeframes: ["1h"],
      rangePreset: "incremental",
      startTs: nowTs - 3_600_000,
      endTs: nowTs,
      includeDerivatives: false,
    });
    const j3 = await dm.enqueue({
      instrumentId: "BINANCE:SOL-USDT-PERP",
      timeframes: ["1h"],
      rangePreset: "incremental",
      startTs: nowTs - 3_600_000,
      endTs: nowTs,
      includeDerivatives: false,
    });
    const j4 = await dm.enqueue({
      instrumentId: "BINANCE:XRP-USDT-PERP",
      timeframes: ["1h"],
      rangePreset: "incremental",
      startTs: nowTs - 3_600_000,
      endTs: nowTs,
      includeDerivatives: false,
    });
    await dm.waitForIdle();
    const elapsed = Date.now() - startMs;
    expect([j1, j2, j3, j4].map((j) => dm.getJob(j.jobId)?.state)).toEqual([
      "COMPLETED",
      "COMPLETED",
      "COMPLETED",
      "COMPLETED",
    ]);
    expect(maxConcurrentVenue).toBe(3);
    expect(elapsed).toBeLessThan(150);

    // 2) Calendar-month chunking for completed Binance 1m months (Sep, Oct, Nov 2026 = 3 chunks)
    chunkCalls.length = 0;
    const sepStart = Date.UTC(2026, 8, 1, 0, 0, 0);
    const novEnd = Date.UTC(2026, 10, 30, 23, 59, 0);
    const monthJob = await dm.enqueue({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframes: ["1m"],
      rangePreset: "90d",
      startTs: sepStart,
      endTs: novEnd,
      includeDerivatives: false,
    });
    await dm.waitForIdle();
    expect(dm.getJob(monthJob.jobId)?.state).toBe("COMPLETED");
    expect(chunkCalls).toHaveLength(3);
    expect(chunkCalls.map((c) => c.sinceTs).sort((a, b) => a - b)).toEqual([
      Date.UTC(2026, 8, 1, 0, 0, 0),
      Date.UTC(2026, 9, 1, 0, 0, 0),
      Date.UTC(2026, 10, 1, 0, 0, 0),
    ]);

    dm.close();
    manifestStore.close();
    hotStore.close();

    // 3) Overlapping (instrumentId, timeframe) jobs do NOT run concurrently
    const overlapDir = makeTempDir();
    const overlapHot = new HotStore(overlapDir);
    const overlapManifest = new ManifestStore(overlapDir);
    const runningByJob = new Set<string>();
    let sameScopeOverlap = false;
    const overlapDm = new DownloadManager({
      dataDir: overlapDir,
      hotStore: overlapHot,
      manifestStore: overlapManifest,
      now: () => nowTs,
      maxConcurrentJobs: 4,
      maxConcurrentChunksPerVenue: { binance: 4 },
      runner: {
        resolveInstrument(instrumentId) {
          return {
            instrumentId,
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
        },
        async backfillChunk({ sinceTs }) {
          const bucket = String(sinceTs);
          if (runningByJob.size > 0) {
            sameScopeOverlap = true;
          }
          runningByJob.add(bucket);
          await new Promise((r) => setTimeout(r, 25));
          runningByJob.delete(bucket);
          return 1;
        },
        async backfillDerivativesChunk() {
          return 0;
        },
        async flushColdStore() {},
      },
    });
    const oa = await overlapDm.enqueue({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframes: ["15m"],
      rangePreset: "incremental",
      startTs: nowTs - 15 * 60_000,
      endTs: nowTs,
      includeDerivatives: false,
    });
    const ob = await overlapDm.enqueue({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframes: ["15m"],
      rangePreset: "incremental",
      startTs: nowTs - 2 * 86_400_000,
      endTs: nowTs - 86_400_000,
      includeDerivatives: false,
    });
    await overlapDm.waitForIdle();
    expect(overlapDm.getJob(oa.jobId)?.state).toBe("COMPLETED");
    expect(overlapDm.getJob(ob.jobId)?.state).toBe("COMPLETED");
    expect(sameScopeOverlap).toBe(false);

    overlapDm.close();
    overlapManifest.close();
    overlapHot.close();
  });

  it("uses tightened default watchdog thresholds (15s mid-bar stale, 30s max silence, 30s deriv stale)", async () => {
    const dataDir = makeTempDir();
    const t0 = 1_760_000_400_000;
    let currentNow = t0 + 10_000;
    let barStreamCalls = 0;
    let derivStreamCalls = 0;
    const barStatuses: FeedStreamStatus[] = [];
    const derivStatuses: FeedStreamStatus[] = [];

    const mockFeed: MarketFeed = {
      async fetchHistoricalBars() {
        return [];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars(inst, tf, signal) {
        barStreamCalls += 1;
        yield {
          instrumentId: inst.instrumentId,
          timeframe: tf,
          tsEvent: t0,
          tsAvailable: currentNow,
          bar: {
            ...makeClosedBar(inst.instrumentId, t0, currentNow, "90000"),
            timeframe: tf,
            isClosed: false,
          },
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
      async *streamDerivatives(inst, _kinds, signal) {
        derivStreamCalls += 1;
        yield {
          instrumentId: inst.instrumentId,
          kind: "mark_price",
          tsEvent: currentNow,
          tsAvailable: currentNow,
          value: assertDecimalStr("90000"),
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
      feed: mockFeed,
      feedMode: "LIVE",
      initialBackoffMs: 5,
      maxBackoffMs: 10,
      barStreamWatchdogIntervalMs: 15,
      auxStreamWatchdogIntervalMs: 15,
      now: () => currentNow,
    });
    const unsub = foundation.onFeedStatus((s) => {
      if (s.kind === "bars") barStatuses.push(s);
      if (s.kind === "derivatives") derivStatuses.push(s);
    });

    const ac = new AbortController();
    const barPump = (async () => {
      for await (const _t of foundation.subscribeRealtime("OKX:BTC-USDT-PERP", "1h", {
        signal: ac.signal,
      })) {
        // drain
      }
    })();
    const derivPump = (async () => {
      for await (const _d of foundation.subscribeDerivatives(
        "OKX:BTC-USDT-PERP",
        ["mark_price"],
        ac.signal,
      )) {
        // drain
      }
    })();

    await new Promise((r) => setTimeout(r, 40));
    expect(barStreamCalls).toBe(1);
    expect(derivStreamCalls).toBe(1);

    // 29s silence must NOT trigger default 30s maxSilenceMs or 30s derivStaleTimeoutMs
    currentNow += 29_000;
    await new Promise((r) => setTimeout(r, 60));
    expect(barStreamCalls).toBe(1);
    expect(derivStreamCalls).toBe(1);

    // 30s silence MUST trigger both default 30s watchdogs
    currentNow += 1_000;
    await new Promise((r) => setTimeout(r, 80));
    expect(barStreamCalls).toBeGreaterThanOrEqual(2);
    expect(derivStreamCalls).toBeGreaterThanOrEqual(2);
    expect(barStatuses.some((s) => s.mode === "STALE" && s.message?.includes("prolonged period"))).toBe(true);
    expect(derivStatuses.some((s) => s.mode === "STALE")).toBe(true);

    ac.abort();
    await Promise.all([barPump, derivPump]);
    unsub();
    await foundation.close();

    // Verify 15s default mid-bar stale when mark_price moves
    const midDir = makeTempDir();
    let midNow = t0 + 10_000;
    let midBarCalls = 0;
    let midDerivEmitCount = 0;
    const midBarStatuses: FeedStreamStatus[] = [];
    const midFeed: MarketFeed = {
      async fetchHistoricalBars() {
        return [];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars(inst, tf, signal) {
        midBarCalls += 1;
        yield {
          instrumentId: inst.instrumentId,
          timeframe: tf,
          tsEvent: t0,
          tsAvailable: midNow,
          bar: {
            ...makeClosedBar(inst.instrumentId, t0, midNow, "90000"),
            timeframe: tf,
            isClosed: false,
          },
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
      async *streamDerivatives(inst, _kinds, signal) {
        while (!signal?.aborted) {
          midDerivEmitCount += 1;
          yield {
            instrumentId: inst.instrumentId,
            kind: "mark_price",
            tsEvent: midNow,
            tsAvailable: midNow,
            value: assertDecimalStr(midDerivEmitCount === 1 ? "90000" : "90123"),
          };
          await new Promise((r) => setTimeout(r, 30));
        }
      },
    };
    const midFoundation = new TalariaDataFoundation({
      dataDir: midDir,
      feed: midFeed,
      feedMode: "LIVE",
      initialBackoffMs: 5,
      maxBackoffMs: 10,
      barStreamWatchdogIntervalMs: 15,
      auxStreamWatchdogIntervalMs: 0,
      now: () => midNow,
    });
    midFoundation.onFeedStatus((s) => {
      if (s.kind === "bars") midBarStatuses.push(s);
    });
    const ac2 = new AbortController();
    const midBarPump = (async () => {
      for await (const _t of midFoundation.subscribeRealtime("OKX:BTC-USDT-PERP", "1h", {
        signal: ac2.signal,
      })) {
        // drain
      }
    })();
    const midDerivPump = (async () => {
      for await (const _d of midFoundation.subscribeDerivatives(
        "OKX:BTC-USDT-PERP",
        ["mark_price"],
        ac2.signal,
      )) {
        // drain
      }
    })();
    await new Promise((r) => setTimeout(r, 30));
    midNow += 14_000;
    await new Promise((r) => setTimeout(r, 60));
    expect(midBarCalls).toBe(1);
    midNow += 1_000;
    await new Promise((r) => setTimeout(r, 80));
    expect(midBarCalls).toBeGreaterThanOrEqual(2);
    expect(midBarStatuses.some((s) => s.mode === "STALE" && s.message?.includes("mark price is updating"))).toBe(true);
    ac2.abort();
    await Promise.all([midBarPump, midDerivPump]);
    await midFoundation.close();
  });
});
