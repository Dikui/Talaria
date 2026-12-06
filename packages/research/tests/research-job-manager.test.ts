/**
 * Contract tests for ResearchScanner progress/cancellation and ResearchJobManager.
 * Provenance: Task 06 (research-panel), spec.md §3.4.
 * Scale: medium | Kind: spec
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord } from "@talaria/types";
import { TalariaDataFoundation } from "@talaria/data-foundation";
import {
  ResearchJobManager,
  ResearchScanCancelledError,
  createResearchScanner,
  type HistoricalScanReport,
  type HistoricalScanRequest,
  type ResearchScanExecutionOptions,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-research-job-"));
  tempDirs.push(dir);
  return dir;
}

function makeBar(idx: number, closePrice: string): BarRecord {
  const tsEvent = 1_700_000_000_000 + idx * 900_000;
  const price = Number(closePrice);
  return {
    instrumentId: "BTC-USDT-PERP",
    timeframe: "15m",
    tsEvent,
    tsAvailable: tsEvent + 900_000,
    open: assertDecimalStr(closePrice),
    high: assertDecimalStr(String(price + 5)),
    low: assertDecimalStr(String(price - 5)),
    close: assertDecimalStr(closePrice),
    volume: assertDecimalStr("100"),
    isClosed: true,
  };
}

function makeEmptyReport(req: HistoricalScanRequest, totalEvents = 0): HistoricalScanReport {
  return {
    instrumentId: req.instrumentId,
    timeframe: req.timeframe,
    startTs: req.startTs,
    endTs: req.endTs,
    barsScanned: 10,
    horizonBars: req.horizonBars ?? 10,
    warmupBars: req.warmupBars ?? 100,
    touchTolerancePct: req.touchTolerancePct ?? assertDecimalStr("0.001"),
    summary: {
      totalEvents,
      evaluatedCount: totalEvents,
      touches: 0,
      bounces: 0,
      breaks: 0,
      touchRate: assertDecimalStr("0"),
      bounceRate: assertDecimalStr("0"),
      breakRate: assertDecimalStr("0"),
      meanMfePct: assertDecimalStr("0"),
      medianMfePct: assertDecimalStr("0"),
      meanMaePct: assertDecimalStr("0"),
      medianMaePct: assertDecimalStr("0"),
    },
    byPlugin: {},
    hits: [],
    warnings: [],
    truncated: false,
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

describe("ResearchScanner progress & cancellation", () => {
  it("reports monotonic progress and throws ResearchScanCancelledError when aborted", async () => {
    const dataDir = makeTempDir();
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pluginsDir = path.resolve(here, "../../../plugins");

    const df = new TalariaDataFoundation({
      dataDir,
      flushThreshold: 1000,
      now: () => 1_700_100_000_000,
    });
    const bars: BarRecord[] = [];
    for (let i = 0; i < 45; i += 1) {
      const wave = i % 6 === 3 ? 115 : 100 + (i % 5);
      bars.push(makeBar(i, String(wave)));
    }
    for (const bar of bars) {
      await df.ingestBar(bar);
    }

    const scanner = createResearchScanner({ dataFoundation: df, pluginsDir });
    const progressEvents: Array<{ barsProcessed: number; totalBars: number }> = [];

    const report = await scanner.scan(
      {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "15m",
        startTs: bars[5]!.tsEvent,
        endTs: bars[40]!.tsEvent,
        pluginIds: ["structure.swing-key-level"],
        horizonBars: 3,
        warmupBars: 5,
      },
      {
        onProgress: (p) => {
          progressEvents.push(p);
        },
      },
    );

    expect(report.barsScanned).toBe(36);
    expect(progressEvents.length).toBeGreaterThanOrEqual(2);
    expect(progressEvents[0]).toEqual({ barsProcessed: 0, totalBars: 36 });
    expect(progressEvents[progressEvents.length - 1]).toEqual({
      barsProcessed: 36,
      totalBars: 36,
    });
    for (let i = 1; i < progressEvents.length; i += 1) {
      expect(progressEvents[i]!.barsProcessed).toBeGreaterThanOrEqual(
        progressEvents[i - 1]!.barsProcessed,
      );
    }

    const controller = new AbortController();
    await expect(
      scanner.scan(
        {
          instrumentId: "BTC-USDT-PERP",
          timeframe: "15m",
          startTs: bars[5]!.tsEvent,
          endTs: bars[40]!.tsEvent,
          pluginIds: ["structure.swing-key-level"],
          horizonBars: 3,
          warmupBars: 5,
        },
        {
          signal: controller.signal,
          onProgress: (p) => {
            if (p.barsProcessed >= 1) {
              controller.abort();
            }
          },
        },
      ),
    ).rejects.toThrow(ResearchScanCancelledError);

    await df.close();
  });
});

describe("ResearchJobManager", () => {
  it("executes multi-parameter-set comparison jobs sequentially and stores per-set reports", async () => {
    const dataDir = makeTempDir();
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pluginsDir = path.resolve(here, "../../../plugins");

    const df = new TalariaDataFoundation({
      dataDir,
      flushThreshold: 1000,
      now: () => 1_700_100_000_000,
    });
    const bars: BarRecord[] = [];
    for (let i = 0; i < 30; i += 1) {
      const wave = i % 5 === 2 ? 120 : 100 + (i % 4);
      bars.push(makeBar(i, String(wave)));
    }
    for (const bar of bars) {
      await df.ingestBar(bar);
    }

    const scanner = createResearchScanner({ dataFoundation: df, pluginsDir });
    let clock = 1_700_100_000_000;
    const manager = new ResearchJobManager({
      scanner,
      now: () => {
        clock += 100;
        return clock;
      },
    });

    const submitted = manager.submitJob({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      startTs: bars[5]!.tsEvent,
      endTs: bars[25]!.tsEvent,
      pluginIds: ["structure.swing-key-level"],
      horizonBars: 3,
      warmupBars: 5,
      parameterSets: [
        {
          label: "Fast Confirm",
          pluginParams: { "structure.swing-key-level": { confirmBars: 1, maxLevels: 10 } },
        },
        {
          label: "Slow Confirm",
          pluginParams: { "structure.swing-key-level": { confirmBars: 3, maxLevels: 10 } },
        },
      ],
    });

    expect(submitted.status).toBe("queued");
    expect(submitted.progress.totalSets).toBe(2);

    let current = manager.getJob(submitted.jobId);
    for (let i = 0; i < 100; i += 1) {
      if (current && (current.status === "completed" || current.status === "failed")) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
      current = manager.getJob(submitted.jobId);
    }

    expect(current?.status).toBe("completed");
    expect(current?.progress.percent).toBe(100);
    expect(current?.progress.completedSets).toBe(2);
    expect(current?.sets).toHaveLength(2);
    expect(current?.sets[0]?.label).toBe("Fast Confirm");
    expect(current?.sets[1]?.label).toBe("Slow Confirm");
    expect(current?.sets[0]?.pluginParams["structure.swing-key-level"]?.confirmBars).toBe(1);
    expect(current?.sets[1]?.pluginParams["structure.swing-key-level"]?.confirmBars).toBe(3);
    expect(manager.listJobs()).toHaveLength(1);

    await manager.dispose();
    await df.close();
  });

  it("supports cancelling queued/running jobs and captures failures", async () => {
    let releaseScan!: () => void;
    const scanStarted = new Promise<void>((resolve) => {
      releaseScan = resolve;
    });

    const mockScanner = {
      async scan(
        req: HistoricalScanRequest,
        options?: ResearchScanExecutionOptions,
      ): Promise<HistoricalScanReport> {
        if (req.pluginIds?.includes("fail.plugin")) {
          throw new Error("Simulated plugin failure");
        }
        options?.onProgress?.({ barsProcessed: 2, totalBars: 10 });
        releaseScan();
        await new Promise<void>((resolve, reject) => {
          if (options?.signal?.aborted) {
            reject(new ResearchScanCancelledError("Cancelled"));
            return;
          }
          const timer = setTimeout(resolve, 500);
          options?.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(new ResearchScanCancelledError("Cancelled"));
            },
            { once: true },
          );
        });
        return makeEmptyReport(req, 1);
      },
    };

    const manager = new ResearchJobManager({ scanner: mockScanner });
    const job1 = manager.submitJob({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      startTs: 1_700_000_000_000,
      endTs: 1_700_010_000_000,
    });
    const job2 = manager.submitJob({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      startTs: 1_700_000_000_000,
      endTs: 1_700_010_000_000,
    });

    await scanStarted;
    expect(manager.getJob(job1.jobId)?.status).toBe("running");
    expect(manager.getJob(job2.jobId)?.status).toBe("queued");

    const cancelledQueued = manager.cancelJob(job2.jobId);
    expect(cancelledQueued?.status).toBe("cancelled");

    const cancelledRunning = manager.cancelJob(job1.jobId);
    expect(cancelledRunning?.status).toBe("cancelled");

    const job3 = manager.submitJob({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      startTs: 1_700_000_000_000,
      endTs: 1_700_010_000_000,
      pluginIds: ["fail.plugin"],
    });

    let failedJob = manager.getJob(job3.jobId);
    for (let i = 0; i < 50; i += 1) {
      if (failedJob?.status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
      failedJob = manager.getJob(job3.jobId);
    }
    expect(failedJob?.status).toBe("failed");
    expect(failedJob?.error).toContain("Simulated plugin failure");
    expect(manager.listJobs(2)).toHaveLength(2);

    await manager.dispose();
  });
});
