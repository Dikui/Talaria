import { randomUUID } from "node:crypto";
import {
  BacktestRequestSchema,
  NOOP_HEALTH_REPORTER,
  ResearchScanJobRequestSchema,
  type BacktestJobRecord,
  type BacktestJobSetResult,
  type BacktestJobSummary,
  type BacktestReport,
  type BacktestRequest,
  type BacktestStrategyConfig,
  type HealthReporter,
  type IndicatorAlertCondition,
  type ResearchScanJobProgress,
  type ResearchScanJobRecord,
  type ResearchScanJobRequest,
  type ResearchScanJobSetResult,
  type ResearchScanJobStatus,
  type ResearchScanJobSummary,
} from "@talaria/types";
import { BacktestCancelledError, type BacktestRunOptions } from "./backtest/backtest-engine.js";
import { ResearchScanCancelledError } from "./scanner.js";
import type {
  HistoricalScanReport,
  HistoricalScanRequest,
  ResearchScanExecutionOptions,
} from "./types.js";

const DEFAULT_HORIZON_BARS = 10;
const DEFAULT_MAX_JOBS = 100;

export interface ResearchJobScanner {
  scan(
    request: HistoricalScanRequest,
    executionOptions?: ResearchScanExecutionOptions,
  ): Promise<HistoricalScanReport>;
}

export interface BacktestJobRunner {
  run(request: BacktestRequest, options?: BacktestRunOptions): Promise<BacktestReport>;
}

export interface ResearchJobManagerOptions {
  readonly scanner: ResearchJobScanner;
  readonly backtestEngine?: BacktestJobRunner;
  readonly healthReporter?: HealthReporter;
  readonly now?: () => number;
  readonly maxJobs?: number;
}

interface NormalizedParameterSet {
  readonly label: string;
  readonly pluginParams: Record<string, Record<string, unknown>>;
  readonly indicatorConditions?: readonly IndicatorAlertCondition[];
}

interface InternalResearchJob {
  readonly kind: "scan";
  readonly jobId: string;
  readonly request: ResearchScanJobRequest;
  readonly normalizedSets: readonly NormalizedParameterSet[];
  readonly horizonBars: number;
  status: ResearchScanJobStatus;
  progress: ResearchScanJobProgress;
  readonly createdTs: number;
  startedTs?: number;
  completedTs?: number;
  readonly sets: ResearchScanJobSetResult[];
  error?: string;
  readonly abortController: AbortController;
  cancelRequested: boolean;
}

interface InternalBacktestJob {
  readonly kind: "backtest";
  readonly jobId: string;
  readonly request: BacktestRequest;
  readonly normalizedSets: readonly {
    readonly label: string;
    readonly strategy: BacktestStrategyConfig;
  }[];
  status: ResearchScanJobStatus;
  progress: ResearchScanJobProgress;
  readonly createdTs: number;
  startedTs?: number;
  completedTs?: number;
  readonly sets: BacktestJobSetResult[];
  error?: string;
  readonly abortController: AbortController;
  cancelRequested: boolean;
}

type InternalJob = InternalResearchJob | InternalBacktestJob;

function clonePluginParams(
  input?: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): Record<string, Record<string, unknown>> {
  if (!input) return {};
  const copy: Record<string, Record<string, unknown>> = {};
  for (const [pluginId, params] of Object.entries(input)) {
    copy[pluginId] = { ...params };
  }
  return copy;
}

function mergePluginParams(
  base?: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
  overrides?: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): Record<string, Record<string, unknown>> {
  const merged = clonePluginParams(base);
  if (!overrides) return merged;
  for (const [pluginId, params] of Object.entries(overrides)) {
    merged[pluginId] = {
      ...(merged[pluginId] ?? {}),
      ...params,
    };
  }
  return merged;
}

function normalizeParameterSets(request: ResearchScanJobRequest): readonly NormalizedParameterSet[] {
  if (request.parameterSets && request.parameterSets.length > 0) {
    return request.parameterSets.map((set) => {
      const indicatorConditions = set.indicatorConditions ?? request.indicatorConditions;
      return {
        label: set.label,
        pluginParams: mergePluginParams(request.pluginParams, set.pluginParams),
        ...(indicatorConditions !== undefined ? { indicatorConditions } : {}),
      };
    });
  }
  return [
    {
      label: "Default",
      pluginParams: clonePluginParams(request.pluginParams),
      ...(request.indicatorConditions !== undefined
        ? { indicatorConditions: request.indicatorConditions }
        : {}),
    },
  ];
}

function toJobSummary(entry: InternalResearchJob): ResearchScanJobSummary {
  const latestSet = entry.sets[entry.sets.length - 1];
  const totalHits =
    entry.sets.length > 0
      ? entry.sets.reduce((acc, s) => acc + s.report.hits.length, 0)
      : undefined;
  const warningCount =
    latestSet !== undefined ? latestSet.report.warnings.length : undefined;

  return {
    jobId: entry.jobId,
    instrumentId: entry.request.instrumentId,
    timeframe: entry.request.timeframe,
    startTs: entry.request.startTs,
    endTs: entry.request.endTs,
    ...(entry.request.pluginIds ? { pluginIds: [...entry.request.pluginIds] } : {}),
    horizonBars: entry.horizonBars,
    status: entry.status,
    progress: { ...entry.progress },
    createdTs: entry.createdTs,
    ...(entry.startedTs !== undefined ? { startedTs: entry.startedTs } : {}),
    ...(entry.completedTs !== undefined ? { completedTs: entry.completedTs } : {}),
    ...(totalHits !== undefined ? { totalHits } : {}),
    ...(warningCount !== undefined ? { warningCount } : {}),
    ...(entry.error !== undefined ? { error: entry.error } : {}),
  };
}

function toJobRecord(entry: InternalResearchJob): ResearchScanJobRecord {
  return {
    ...toJobSummary(entry),
    request: entry.request,
    sets: entry.sets.map((s) => ({
      label: s.label,
      pluginParams: clonePluginParams(s.pluginParams),
      ...(s.indicatorConditions !== undefined
        ? { indicatorConditions: s.indicatorConditions }
        : {}),
      report: s.report,
    })),
  };
}

function toBacktestJobSummary(entry: InternalBacktestJob): BacktestJobSummary {
  const latestSet = entry.sets[entry.sets.length - 1];
  const totalTrades =
    entry.sets.length > 0
      ? entry.sets.reduce((acc, s) => acc + s.report.trades.length, 0)
      : undefined;
  const netReturnPct = latestSet?.report.metrics.netReturnPct;
  const warningCount = latestSet?.report.warnings.length;
  return {
    jobId: entry.jobId,
    instrumentId: entry.request.instrumentId,
    timeframe: entry.request.timeframe,
    startTs: entry.request.startTs,
    endTs: entry.request.endTs,
    status: entry.status,
    progress: { ...entry.progress },
    createdTs: entry.createdTs,
    ...(entry.startedTs !== undefined ? { startedTs: entry.startedTs } : {}),
    ...(entry.completedTs !== undefined ? { completedTs: entry.completedTs } : {}),
    ...(totalTrades !== undefined ? { totalTrades } : {}),
    ...(netReturnPct !== undefined ? { netReturnPct } : {}),
    ...(warningCount !== undefined ? { warningCount } : {}),
    ...(entry.error !== undefined ? { error: entry.error } : {}),
  };
}

function toBacktestJobRecord(entry: InternalBacktestJob): BacktestJobRecord {
  return {
    ...toBacktestJobSummary(entry),
    request: entry.request,
    sets: [...entry.sets],
  };
}

/**
 * Manages asynchronous background historical scan jobs with 1–5 parameter-set comparisons,
 * monotonic progress tracking, cooperative cancellation, and graceful disposal.
 */
export class ResearchJobManager {
  private readonly scanner: ResearchJobScanner;
  private readonly backtestEngine?: BacktestJobRunner;
  private readonly healthReporter: HealthReporter;
  private readonly now: () => number;
  private readonly maxJobs: number;
  private readonly jobs = new Map<string, InternalResearchJob>();
  private readonly backtestJobs = new Map<string, InternalBacktestJob>();
  private readonly queue: InternalJob[] = [];
  private activePromise: Promise<void> | null = null;
  private disposed = false;

  constructor(options: ResearchJobManagerOptions) {
    this.scanner = options.scanner;
    this.backtestEngine = options.backtestEngine;
    this.healthReporter = options.healthReporter ?? NOOP_HEALTH_REPORTER;
    this.now = options.now ?? (() => Date.now());
    this.maxJobs = options.maxJobs ?? DEFAULT_MAX_JOBS;
  }

  submitJob(request: ResearchScanJobRequest): ResearchScanJobRecord {
    if (this.disposed) {
      throw new Error("ResearchJobManager has been disposed");
    }
    const parsed = ResearchScanJobRequestSchema.parse(request);
    const normalizedSets = normalizeParameterSets(parsed);
    const horizonBars = parsed.horizonBars ?? DEFAULT_HORIZON_BARS;
    const jobId = `scan-${randomUUID().slice(0, 12)}`;

    const entry: InternalResearchJob = {
      kind: "scan",
      jobId,
      request: parsed,
      normalizedSets,
      horizonBars,
      status: "queued",
      progress: {
        completedSets: 0,
        totalSets: normalizedSets.length,
        currentSetIndex: 0,
        currentSetLabel: normalizedSets[0]!.label,
        barsProcessed: 0,
        totalBars: 0,
        percent: 0,
      },
      createdTs: this.now(),
      sets: [],
      abortController: new AbortController(),
      cancelRequested: false,
    };

    this.jobs.set(jobId, entry);
    this.pruneHistory();
    this.queue.push(entry);
    this.scheduleWorker();
    return toJobRecord(entry);
  }

  submitBacktestJob(request: BacktestRequest): BacktestJobRecord {
    if (this.disposed) {
      throw new Error("ResearchJobManager has been disposed");
    }
    if (!this.backtestEngine) {
      throw new Error("BACKTEST_ENGINE_UNAVAILABLE: backtestEngine is not configured");
    }
    const parsed = BacktestRequestSchema.parse(request);
    const normalizedSets =
      parsed.parameterSets && parsed.parameterSets.length > 0
        ? parsed.parameterSets.map((set) => ({
            label: set.label,
            strategy: { ...parsed.strategy, ...(set.strategyOverrides ?? {}) },
          }))
        : [{ label: "Default", strategy: parsed.strategy }];
    const jobId = `bt-${randomUUID().slice(0, 12)}`;
    const entry: InternalBacktestJob = {
      kind: "backtest",
      jobId,
      request: parsed,
      normalizedSets,
      status: "queued",
      progress: {
        completedSets: 0,
        totalSets: normalizedSets.length,
        currentSetIndex: 0,
        currentSetLabel: normalizedSets[0]!.label,
        barsProcessed: 0,
        totalBars: 0,
        percent: 0,
      },
      createdTs: this.now(),
      sets: [],
      abortController: new AbortController(),
      cancelRequested: false,
    };
    this.backtestJobs.set(jobId, entry);
    this.queue.push(entry);
    this.scheduleWorker();
    return toBacktestJobRecord(entry);
  }

  getBacktestJob(jobId: string): BacktestJobRecord | null {
    const entry = this.backtestJobs.get(jobId);
    return entry ? toBacktestJobRecord(entry) : null;
  }

  listBacktestJobs(limit?: number): readonly BacktestJobSummary[] {
    const all = Array.from(this.backtestJobs.values()).reverse();
    const sliced = limit !== undefined && limit > 0 ? all.slice(0, limit) : all;
    return sliced.map(toBacktestJobSummary);
  }

  cancelBacktestJob(jobId: string): BacktestJobRecord | null {
    const entry = this.backtestJobs.get(jobId);
    if (!entry) return null;
    if (entry.status === "completed" || entry.status === "cancelled" || entry.status === "failed") {
      return toBacktestJobRecord(entry);
    }
    entry.cancelRequested = true;
    entry.abortController.abort();
    entry.status = "cancelled";
    entry.completedTs = this.now();
    entry.progress = { ...entry.progress, currentSetLabel: null };
    return toBacktestJobRecord(entry);
  }

  getJob(jobId: string): ResearchScanJobRecord | null {
    const entry = this.jobs.get(jobId);
    return entry ? toJobRecord(entry) : null;
  }

  listJobs(limit?: number): readonly ResearchScanJobSummary[] {
    const all = Array.from(this.jobs.values()).reverse();
    const sliced = limit !== undefined && limit > 0 ? all.slice(0, limit) : all;
    return sliced.map(toJobSummary);
  }

  cancelJob(jobId: string): ResearchScanJobRecord | null {
    const entry = this.jobs.get(jobId);
    if (!entry) {
      return null;
    }
    if (entry.status === "completed" || entry.status === "cancelled" || entry.status === "failed") {
      return toJobRecord(entry);
    }

    entry.cancelRequested = true;
    entry.abortController.abort();
    entry.status = "cancelled";
    entry.completedTs = this.now();
    entry.progress = {
      ...entry.progress,
      currentSetLabel: null,
    };
    return toJobRecord(entry);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const entry of this.jobs.values()) {
      if (entry.status === "queued" || entry.status === "running") {
        entry.cancelRequested = true;
        entry.abortController.abort();
        entry.status = "cancelled";
        entry.completedTs = this.now();
        entry.progress = {
          ...entry.progress,
          currentSetLabel: null,
        };
      }
    }
    for (const entry of this.backtestJobs.values()) {
      if (entry.status === "queued" || entry.status === "running") {
        entry.cancelRequested = true;
        entry.abortController.abort();
        entry.status = "cancelled";
        entry.completedTs = this.now();
        entry.progress = {
          ...entry.progress,
          currentSetLabel: null,
        };
      }
    }
    this.queue.length = 0;
    if (this.activePromise) {
      await this.activePromise.catch(() => {});
    }
  }

  private scheduleWorker(): void {
    if (this.activePromise || this.disposed) {
      return;
    }
    this.activePromise = Promise.resolve()
      .then(() => this.drainQueue())
      .finally(() => {
        this.activePromise = null;
        if (!this.disposed && this.queue.length > 0) {
          this.scheduleWorker();
        }
      });
  }

  private async drainQueue(): Promise<void> {
    while (!this.disposed && this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (next.cancelRequested || next.status === "cancelled") {
        continue;
      }
      if (next.kind === "backtest") {
        await this.executeBacktestJob(next);
      } else {
        await this.executeJob(next);
      }
    }
  }

  private async executeJob(entry: InternalResearchJob): Promise<void> {
    if (entry.cancelRequested || entry.abortController.signal.aborted || this.disposed) {
      if (entry.status !== "cancelled") {
        entry.status = "cancelled";
        entry.completedTs = this.now();
        entry.progress = { ...entry.progress, currentSetLabel: null };
      }
      return;
    }

    entry.status = "running";
    entry.startedTs = this.now();
    const totalSets = entry.normalizedSets.length;

    try {
      for (let setIdx = 0; setIdx < totalSets; setIdx += 1) {
        if (entry.cancelRequested || entry.abortController.signal.aborted || this.disposed) {
          throw new ResearchScanCancelledError("Historical scan job cancelled");
        }

        const paramSet = entry.normalizedSets[setIdx]!;
        entry.progress = {
          ...entry.progress,
          completedSets: setIdx,
          totalSets,
          currentSetIndex: setIdx,
          currentSetLabel: paramSet.label,
          barsProcessed: 0,
          totalBars: 0,
          percent: Math.min(99, Math.round((setIdx / totalSets) * 100)),
        };

        const scanRequest: HistoricalScanRequest = {
          instrumentId: entry.request.instrumentId,
          timeframe: entry.request.timeframe,
          startTs: entry.request.startTs,
          endTs: entry.request.endTs,
          ...(entry.request.pluginIds ? { pluginIds: entry.request.pluginIds } : {}),
          ...(Object.keys(paramSet.pluginParams).length > 0
            ? { pluginParams: paramSet.pluginParams }
            : {}),
          ...(paramSet.indicatorConditions !== undefined
            ? { indicatorConditions: paramSet.indicatorConditions }
            : {}),
          ...(entry.request.horizonBars !== undefined
            ? { horizonBars: entry.request.horizonBars }
            : {}),
          ...(entry.request.warmupBars !== undefined
            ? { warmupBars: entry.request.warmupBars }
            : {}),
          ...(entry.request.touchTolerancePct !== undefined
            ? { touchTolerancePct: entry.request.touchTolerancePct }
            : {}),
          ...(entry.request.referenceTs !== undefined
            ? { referenceTs: entry.request.referenceTs }
            : {}),
        };

        const report = await this.scanner.scan(scanRequest, {
          signal: entry.abortController.signal,
          onProgress: ({ barsProcessed, totalBars }) => {
            if (entry.cancelRequested) {
              return;
            }
            const setFraction =
              totalBars > 0 ? Math.min(1, Math.max(0, barsProcessed / totalBars)) : 0;
            const overall = (setIdx + setFraction) / totalSets;
            entry.progress = {
              completedSets: setIdx,
              totalSets,
              currentSetIndex: setIdx,
              currentSetLabel: paramSet.label,
              barsProcessed,
              totalBars,
              percent: Math.min(99, Math.max(0, Math.round(overall * 100))),
            };
          },
        });

        if (entry.cancelRequested || entry.abortController.signal.aborted || this.disposed) {
          throw new ResearchScanCancelledError("Historical scan job cancelled");
        }

        entry.sets.push({
          label: paramSet.label,
          pluginParams: clonePluginParams(paramSet.pluginParams),
          ...(paramSet.indicatorConditions !== undefined
            ? { indicatorConditions: paramSet.indicatorConditions }
            : {}),
          report,
        });

        entry.progress = {
          completedSets: setIdx + 1,
          totalSets,
          currentSetIndex: setIdx,
          currentSetLabel: setIdx + 1 < totalSets ? entry.normalizedSets[setIdx + 1]!.label : null,
          barsProcessed: report.barsScanned,
          totalBars: report.barsScanned,
          percent:
            setIdx + 1 === totalSets
              ? 100
              : Math.min(99, Math.round(((setIdx + 1) / totalSets) * 100)),
        };
      }

      if (!entry.cancelRequested) {
        entry.status = "completed";
        entry.completedTs = this.now();
        entry.progress = {
          ...entry.progress,
          completedSets: totalSets,
          currentSetLabel: null,
          percent: 100,
        };
        this.healthReporter.resolveAnomaly({
          code: "RESEARCH_JOB_FAILED",
          instrumentId: entry.request.instrumentId,
          streamKey: "research:jobs",
          immediate: true,
          reason: "research_job_completed",
          ts: entry.completedTs,
        });
        this.healthReporter.recordComponentCheck({
          componentId: "research:jobs",
          sourceLayer: "research",
          status: "pass",
          checkedTs: entry.completedTs,
          message: `Research scan job ${entry.jobId} completed`,
        });
      }
    } catch (error) {
      if (
        error instanceof ResearchScanCancelledError ||
        entry.cancelRequested ||
        entry.abortController.signal.aborted ||
        this.disposed
      ) {
        entry.status = "cancelled";
        entry.completedTs = entry.completedTs ?? this.now();
        entry.progress = { ...entry.progress, currentSetLabel: null };
        return;
      }
      entry.status = "failed";
      entry.completedTs = this.now();
      entry.error = error instanceof Error ? error.message : String(error);
      entry.progress = { ...entry.progress, currentSetLabel: null };
      this.healthReporter.reportAnomaly({
        code: "RESEARCH_JOB_FAILED",
        category: "plugin",
        severity: "error",
        sourceLayer: "research",
        instrumentId: entry.request.instrumentId,
        streamKey: "research:jobs",
        ts: entry.completedTs,
        message: `Research scan job ${entry.jobId} failed: ${entry.error}`,
        metadata: {
          componentId: "research:jobs",
          jobId: entry.jobId,
          timeframe: entry.request.timeframe,
        },
      });
      this.healthReporter.recordComponentCheck({
        componentId: "research:jobs",
        sourceLayer: "research",
        status: "fail",
        checkedTs: entry.completedTs,
        message: `Research scan job ${entry.jobId} failed: ${entry.error}`,
      });
    }
  }

  private async executeBacktestJob(entry: InternalBacktestJob): Promise<void> {
    if (entry.cancelRequested || entry.abortController.signal.aborted || this.disposed) {
      if (entry.status !== "cancelled") {
        entry.status = "cancelled";
        entry.completedTs = this.now();
        entry.progress = { ...entry.progress, currentSetLabel: null };
      }
      return;
    }

    entry.status = "running";
    entry.startedTs = this.now();
    const totalSets = entry.normalizedSets.length;
    try {
      for (let setIdx = 0; setIdx < totalSets; setIdx += 1) {
        if (entry.cancelRequested || entry.abortController.signal.aborted || this.disposed) {
          throw new BacktestCancelledError("Backtest job cancelled");
        }
        const paramSet = entry.normalizedSets[setIdx]!;
        entry.progress = {
          ...entry.progress,
          completedSets: setIdx,
          totalSets,
          currentSetIndex: setIdx,
          currentSetLabel: paramSet.label,
          percent: Math.min(99, Math.round((setIdx / totalSets) * 100)),
        };

        const report = await this.backtestEngine!.run(
          { ...entry.request, strategy: paramSet.strategy },
          {
            signal: entry.abortController.signal,
            onProgress: ({ barsProcessed, totalBars }) => {
              if (entry.cancelRequested) return;
              const setFraction = totalBars > 0 ? Math.min(1, barsProcessed / totalBars) : 0;
              const overall = (setIdx + setFraction) / totalSets;
              entry.progress = {
                completedSets: setIdx,
                totalSets,
                currentSetIndex: setIdx,
                currentSetLabel: paramSet.label,
                barsProcessed,
                totalBars,
                percent: Math.min(99, Math.max(0, Math.round(overall * 100))),
              };
            },
          },
        );
        if (entry.cancelRequested || entry.abortController.signal.aborted || this.disposed) {
          throw new BacktestCancelledError("Backtest job cancelled");
        }
        entry.sets.push({
          label: paramSet.label,
          strategy: paramSet.strategy,
          report,
        });
      }

      if (!entry.cancelRequested) {
        entry.status = "completed";
        entry.completedTs = this.now();
        entry.progress = {
          ...entry.progress,
          completedSets: totalSets,
          currentSetLabel: null,
          percent: 100,
        };
      }
    } catch (error) {
      if (
        error instanceof BacktestCancelledError ||
        entry.cancelRequested ||
        entry.abortController.signal.aborted ||
        this.disposed
      ) {
        entry.status = "cancelled";
        entry.completedTs = entry.completedTs ?? this.now();
        entry.progress = { ...entry.progress, currentSetLabel: null };
        return;
      }
      entry.status = "failed";
      entry.completedTs = this.now();
      entry.error = error instanceof Error ? error.message : String(error);
      entry.progress = { ...entry.progress, currentSetLabel: null };
    }
  }

  private pruneHistory(): void {
    if (this.jobs.size <= this.maxJobs) {
      return;
    }
    for (const [id, job] of this.jobs.entries()) {
      if (this.jobs.size <= this.maxJobs) break;
      if (job.status === "completed" || job.status === "cancelled" || job.status === "failed") {
        this.jobs.delete(id);
      }
    }
  }
}
