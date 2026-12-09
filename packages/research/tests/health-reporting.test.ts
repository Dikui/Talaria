/**
 * Contract tests for HealthReporter integration in ResearchScanner & ResearchJobManager.
 * Provenance: Ticket 05 (System Health Monitor), ADR-0010.
 * Scale: small | Kind: spec
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertDecimalStr,
  type AnomalyReportInput,
  type AnomalyResolveInput,
  type BarRecord,
  type ComponentHealthCheckInput,
  type HealthReporter,
} from "@talaria/types";
import { TalariaDataFoundation } from "@talaria/data-foundation";
import {
  ResearchJobManager,
  createResearchScanner,
  type HistoricalScanReport,
  type HistoricalScanRequest,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-research-health-"));
  tempDirs.push(dir);
  return dir;
}

function makeBar(idx: number, closePrice: string): BarRecord {
  const tsEvent = 1_700_000_000_000 + idx * 900_000;
  return {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: "15m",
    tsEvent,
    tsAvailable: tsEvent + 900_000,
    open: assertDecimalStr(closePrice),
    high: assertDecimalStr("105"),
    low: assertDecimalStr("95"),
    close: assertDecimalStr(closePrice),
    volume: assertDecimalStr("100"),
    isClosed: true,
  };
}

function createRecordingHealthReporter() {
  const reported: AnomalyReportInput[] = [];
  const resolved: AnomalyResolveInput[] = [];
  const checks: ComponentHealthCheckInput[] = [];
  const reporter: HealthReporter = {
    reportAnomaly(input) {
      reported.push(input);
    },
    resolveAnomaly(input) {
      resolved.push(input);
    },
    recordComponentCheck(check) {
      checks.push(check);
    },
  };
  return { reporter, reported, resolved, checks };
}

function makeReport(req: HistoricalScanRequest): HistoricalScanReport {
  return {
    instrumentId: req.instrumentId,
    timeframe: req.timeframe,
    startTs: req.startTs,
    endTs: req.endTs,
    barsScanned: 5,
    horizonBars: req.horizonBars ?? 10,
    warmupBars: req.warmupBars ?? 100,
    touchTolerancePct: req.touchTolerancePct ?? assertDecimalStr("0.001"),
    summary: {
      totalEvents: 0,
      evaluatedCount: 0,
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

describe("Research health reporting (Ticket 05)", () => {
  it("ResearchJobManager reports RESEARCH_JOB_FAILED on failure and resolves on subsequent success", async () => {
    const { reporter, reported, resolved, checks } = createRecordingHealthReporter();
    let shouldFail = true;

    const manager = new ResearchJobManager({
      healthReporter: reporter,
      now: () => 1_700_000_123_000,
      scanner: {
        async scan(req) {
          if (shouldFail) {
            throw new Error("Simulated DuckDB scan crash");
          }
          return makeReport(req);
        },
      },
    });

    const failedJob = manager.submitJob({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m",
      startTs: 1_700_000_000_000,
      endTs: 1_700_003_600_000,
    });

    await vi.waitFor(() => {
      expect(manager.getJob(failedJob.jobId)?.status).toBe("failed");
    });

    expect(reported).toHaveLength(1);
    expect(reported[0]).toMatchObject({
      code: "RESEARCH_JOB_FAILED",
      category: "plugin",
      severity: "error",
      sourceLayer: "research",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      streamKey: "research:jobs",
    });
    expect(checks.some((c) => c.componentId === "research:jobs" && c.status === "fail")).toBe(true);

    shouldFail = false;
    const okJob = manager.submitJob({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m",
      startTs: 1_700_000_000_000,
      endTs: 1_700_003_600_000,
    });

    await vi.waitFor(() => {
      expect(manager.getJob(okJob.jobId)?.status).toBe("completed");
    });

    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({
      code: "RESEARCH_JOB_FAILED",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      streamKey: "research:jobs",
      immediate: true,
    });
    expect(checks.some((c) => c.componentId === "research:jobs" && c.status === "pass")).toBe(true);
    await manager.dispose();
  });

  it("ResearchScanner reports RESEARCH_COVERAGE_GAP when local bars have gaps and clears when clean", async () => {
    const dataDir = makeTempDir();
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pluginsDir = path.resolve(here, "../../../plugins");
    const df = new TalariaDataFoundation({
      dataDir,
      flushThreshold: 1_000,
      now: () => 1_700_100_000_000,
    });

    // Ingest bars starting at idx 10..30 so [idx 0..9] has a gap warning
    const bars: BarRecord[] = [];
    for (let i = 10; i <= 30; i += 1) {
      bars.push(makeBar(i, "100"));
    }
    for (const b of bars) {
      await df.ingestBar(b);
    }

    const { reporter, reported, resolved } = createRecordingHealthReporter();
    const scanner = createResearchScanner({
      dataFoundation: df,
      pluginsDir,
      healthReporter: reporter,
      now: () => 1_700_100_000_000,
    });

    const gapReport = await scanner.scan({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m",
      startTs: 1_700_000_000_000,
      endTs: bars[bars.length - 1]!.tsEvent,
      pluginIds: ["structure.swing-key-level"],
      warmupBars: 2,
      horizonBars: 2,
    });
    expect(gapReport.warnings.length).toBeGreaterThan(0);
    expect(reported.some((r) => r.code === "RESEARCH_COVERAGE_GAP" && r.severity === "warn")).toBe(
      true,
    );

    // Clean scan over covered sub-range resolves RESEARCH_COVERAGE_GAP
    const cleanReport = await scanner.scan({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m",
      startTs: bars[5]!.tsEvent,
      endTs: bars[bars.length - 1]!.tsEvent,
      pluginIds: ["structure.swing-key-level"],
      warmupBars: 2,
      horizonBars: 2,
    });
    expect(cleanReport.warnings).toHaveLength(0);
    expect(resolved.some((r) => r.code === "RESEARCH_COVERAGE_GAP" && r.immediate === true)).toBe(
      true,
    );
    await df.close();
  });
});
