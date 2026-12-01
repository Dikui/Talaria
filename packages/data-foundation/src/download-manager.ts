import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  CreateDownloadJobInputSchema,
  DownloadJobSchema,
  type CreateDownloadJobInput,
  type DownloadCoverageSummary,
  type DownloadJob,
  type DownloadJobState,
  type DownloadRangePreset,
  type Instrument,
  type Timeframe,
} from "@talaria/types";
import { OKX_VENUE } from "./catalog.js";
import { timeframeToMs } from "./decimal-normalize.js";
import type { HotStore } from "./hot-store.js";
import type { ManifestStore } from "./manifest-store.js";

const DAY_MS = 86_400_000;
const DEFAULT_ALL_START_TS = Date.UTC(2019, 9, 1); // 2019-10-01T00:00:00Z
const MAX_CHUNKS_PER_TIMEFRAME = 240;

export interface DownloadBackfillRunner {
  resolveInstrument(instrumentId: string): Instrument;
  backfillChunk(params: {
    readonly instrument: Instrument;
    readonly timeframe: Timeframe;
    readonly sinceTs: number;
    readonly untilTs: number;
  }): Promise<number>;
  backfillDerivativesChunk(params: {
    readonly instrument: Instrument;
    readonly sinceTs: number;
    readonly untilTs: number;
  }): Promise<number>;
  flushColdStore(): Promise<void>;
}

export interface DownloadManagerOptions {
  readonly dataDir: string;
  readonly hotStore: HotStore;
  readonly manifestStore: ManifestStore;
  readonly runner: DownloadBackfillRunner;
  readonly now?: () => number;
}

function resolveRangeBounds(
  preset: DownloadRangePreset,
  explicitStartTs: number | undefined,
  explicitEndTs: number | undefined,
  nowTs: number,
): { readonly startTs: number; readonly endTs: number } {
  const endTs = explicitEndTs ?? nowTs;
  let startTs: number;
  switch (preset) {
    case "7d":
      startTs = explicitStartTs ?? endTs - 7 * DAY_MS;
      break;
    case "30d":
      startTs = explicitStartTs ?? endTs - 30 * DAY_MS;
      break;
    case "90d":
      startTs = explicitStartTs ?? endTs - 90 * DAY_MS;
      break;
    case "1y":
      startTs = explicitStartTs ?? endTs - 365 * DAY_MS;
      break;
    case "all":
      startTs = explicitStartTs ?? DEFAULT_ALL_START_TS;
      break;
    case "incremental":
      startTs = explicitStartTs ?? Math.max(0, endTs - DAY_MS);
      break;
  }
  return {
    startTs: Math.max(0, Math.min(startTs, endTs)),
    endTs,
  };
}

function buildVenueCoverageNote(venue: string, includeDerivatives: boolean): string {
  if (!includeDerivatives) {
    return venue === OKX_VENUE
      ? "OKX 历史 K 线（按合约面值折算为币数）"
      : "Binance 历史 K 线";
  }
  if (venue === OKX_VENUE) {
    return "OKX：K 线/标记价/指数价/资金费率支持多年全量；持仓量/主动买卖/多空比覆盖 5m(5d) + 1H(60d) + 1D(4y)";
  }
  return "Binance：支持多年全量 K 线及 5m 历史衍生品归档";
}

/**
 * Persistent background Download Job manager (`downloads.sqlite`).
 * Queues, chunks, tracks progress/coverage/disk usage, and supports pause/resume/cancel.
 */
export class DownloadManager {
  readonly dbPath: string;
  private readonly dataDir: string;
  private readonly db: DatabaseSync;
  private readonly manifestStore: ManifestStore;
  private readonly runner: DownloadBackfillRunner;
  private readonly now: () => number;
  private readonly listeners = new Set<(job: DownloadJob) => void>();

  private activeWorker: Promise<void> | null = null;
  private closed = false;

  constructor(options: DownloadManagerOptions) {
    this.dataDir = options.dataDir;
    mkdirSync(this.dataDir, { recursive: true });
    this.dbPath = path.join(this.dataDir, "downloads.sqlite");
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.manifestStore = options.manifestStore;
    this.runner = options.runner;
    this.now = options.now ?? (() => Date.now());
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS download_jobs (
        job_id TEXT PRIMARY KEY,
        venue TEXT NOT NULL,
        instrument_id TEXT NOT NULL,
        timeframes_json TEXT NOT NULL,
        include_derivatives INTEGER NOT NULL,
        range_preset TEXT NOT NULL,
        start_ts INTEGER NOT NULL,
        end_ts INTEGER NOT NULL,
        state TEXT NOT NULL,
        progress_pct INTEGER NOT NULL,
        bars_downloaded INTEGER NOT NULL,
        derivatives_downloaded INTEGER NOT NULL,
        current_step TEXT,
        error_message TEXT,
        coverage_json TEXT NOT NULL,
        created_ts INTEGER NOT NULL,
        updated_ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_download_jobs_updated
        ON download_jobs (updated_ts DESC);
    `);

    // Recover interrupted RUNNING jobs on restart
    this.db
      .prepare("UPDATE download_jobs SET state = 'PAUSED', current_step = 'Interrupted on shutdown' WHERE state = 'RUNNING'")
      .run();
  }

  onUpdated(listener: (job: DownloadJob) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(job: DownloadJob): void {
    for (const listener of this.listeners) {
      listener(job);
    }
  }

  private computeCoverage(
    instrumentId: string,
    venue: string,
    includeDerivatives: boolean,
  ): DownloadCoverageSummary {
    const bounds = this.manifestStore.getCoverageSummary(instrumentId);
    let bytesOnDisk = 0;
    for (const relPath of bounds.filePaths) {
      const absPath = path.join(this.dataDir, relPath);
      if (existsSync(absPath)) {
        bytesOnDisk += statSync(absPath).size;
      }
    }
    return {
      ...(bounds.earliestBarTs !== undefined ? { earliestBarTs: bounds.earliestBarTs } : {}),
      ...(bounds.latestBarTs !== undefined ? { latestBarTs: bounds.latestBarTs } : {}),
      ...(bounds.earliestDerivativeTs !== undefined
        ? { earliestDerivativeTs: bounds.earliestDerivativeTs }
        : {}),
      ...(bounds.latestDerivativeTs !== undefined
        ? { latestDerivativeTs: bounds.latestDerivativeTs }
        : {}),
      bytesOnDisk,
      note: buildVenueCoverageNote(venue, includeDerivatives),
    };
  }

  private saveJob(job: DownloadJob): void {
    const validated = DownloadJobSchema.parse(job);
    this.db
      .prepare(
        `
        INSERT INTO download_jobs (
          job_id, venue, instrument_id, timeframes_json, include_derivatives,
          range_preset, start_ts, end_ts, state, progress_pct,
          bars_downloaded, derivatives_downloaded, current_step, error_message,
          coverage_json, created_ts, updated_ts
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(job_id) DO UPDATE SET
          state = excluded.state,
          progress_pct = excluded.progress_pct,
          bars_downloaded = excluded.bars_downloaded,
          derivatives_downloaded = excluded.derivatives_downloaded,
          current_step = excluded.current_step,
          error_message = excluded.error_message,
          coverage_json = excluded.coverage_json,
          updated_ts = excluded.updated_ts
      `,
      )
      .run(
        validated.jobId,
        validated.venue,
        validated.instrumentId,
        JSON.stringify(validated.timeframes),
        validated.includeDerivatives ? 1 : 0,
        validated.rangePreset,
        validated.startTs,
        validated.endTs,
        validated.state,
        validated.progressPct,
        validated.barsDownloaded,
        validated.derivativesDownloaded,
        validated.currentStep ?? null,
        validated.errorMessage ?? null,
        JSON.stringify(validated.coverage),
        validated.createdTs,
        validated.updatedTs,
      );
    this.emit(validated);
  }

  private rowToJob(row: Record<string, unknown>): DownloadJob {
    return DownloadJobSchema.parse({
      jobId: row.job_id,
      venue: row.venue,
      instrumentId: row.instrument_id,
      timeframes: JSON.parse(row.timeframes_json as string),
      includeDerivatives: row.include_derivatives === 1,
      rangePreset: row.range_preset,
      startTs: row.start_ts,
      endTs: row.end_ts,
      state: row.state,
      progressPct: row.progress_pct,
      barsDownloaded: row.bars_downloaded,
      derivativesDownloaded: row.derivatives_downloaded,
      ...(row.current_step !== null && row.current_step !== undefined
        ? { currentStep: row.current_step }
        : {}),
      ...(row.error_message !== null && row.error_message !== undefined
        ? { errorMessage: row.error_message }
        : {}),
      coverage: JSON.parse(row.coverage_json as string),
      createdTs: row.created_ts,
      updatedTs: row.updated_ts,
    });
  }

  getJob(jobId: string): DownloadJob | null {
    const row = this.db
      .prepare("SELECT * FROM download_jobs WHERE job_id = ?")
      .get(jobId) as Record<string, unknown> | undefined;
    return row ? this.rowToJob(row) : null;
  }

  listJobs(): readonly DownloadJob[] {
    const rows = this.db
      .prepare("SELECT * FROM download_jobs ORDER BY created_ts DESC")
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.rowToJob(r));
  }

  private findCoveringActiveJob(
    instrumentId: string,
    timeframes: readonly Timeframe[],
    startTs: number,
    endTs: number,
    includeDerivatives: boolean,
  ): DownloadJob | null {
    const rows = this.db
      .prepare(
        `
        SELECT * FROM download_jobs
        WHERE instrument_id = ? AND state IN ('QUEUED', 'RUNNING', 'PAUSED')
        ORDER BY created_ts ASC
      `,
      )
      .all(instrumentId) as Record<string, unknown>[];
    for (const row of rows) {
      const existing = this.rowToJob(row);
      const coversTimeframes = timeframes.every((tf) => existing.timeframes.includes(tf));
      const coversRange = existing.startTs <= startTs && existing.endTs >= endTs;
      const coversDerivatives = !includeDerivatives || existing.includeDerivatives;
      if (coversTimeframes && coversRange && coversDerivatives) {
        return existing;
      }
    }
    return null;
  }

  async enqueue(input: CreateDownloadJobInput): Promise<DownloadJob> {
    const parsed = CreateDownloadJobInputSchema.parse(input);
    const instrument = this.runner.resolveInstrument(parsed.instrumentId);
    const nowTs = this.now();
    const rangePreset: DownloadRangePreset = parsed.rangePreset ?? "30d";
    const { startTs, endTs } = resolveRangeBounds(
      rangePreset,
      parsed.startTs,
      parsed.endTs,
      nowTs,
    );
    const timeframes: readonly Timeframe[] = parsed.timeframes ?? ["1m", "15m", "1h"];
    const includeDerivatives =
      parsed.includeDerivatives ?? instrument.contractType === "perpetual";

    const existing = this.findCoveringActiveJob(
      instrument.instrumentId,
      timeframes,
      startTs,
      endTs,
      includeDerivatives,
    );
    if (existing) {
      return existing;
    }

    const job: DownloadJob = {
      jobId: `dl-${nowTs}-${randomUUID().slice(0, 8)}`,
      venue: instrument.venue,
      instrumentId: instrument.instrumentId,
      timeframes: [...timeframes],
      includeDerivatives,
      rangePreset,
      startTs,
      endTs,
      state: "QUEUED",
      progressPct: 0,
      barsDownloaded: 0,
      derivativesDownloaded: 0,
      currentStep: "Queued",
      coverage: this.computeCoverage(instrument.instrumentId, instrument.venue, includeDerivatives),
      createdTs: nowTs,
      updatedTs: nowTs,
    };

    this.saveJob(job);
    this.ensureWorker();
    return job;
  }

  async control(
    jobId: string,
    action: "pause" | "resume" | "cancel",
  ): Promise<DownloadJob | null> {
    const current = this.getJob(jobId);
    if (!current) {
      return null;
    }

    let nextState: DownloadJobState = current.state;
    let currentStep = current.currentStep;

    if (action === "pause" && (current.state === "QUEUED" || current.state === "RUNNING")) {
      nextState = "PAUSED";
      currentStep = "Paused by user";
    } else if (action === "resume" && (current.state === "PAUSED" || current.state === "FAILED")) {
      nextState = "QUEUED";
      currentStep = "Resumed in queue";
    } else if (
      action === "cancel" &&
      current.state !== "COMPLETED" &&
      current.state !== "CANCELLED"
    ) {
      nextState = "CANCELLED";
      currentStep = "Cancelled by user";
    }

    const updated: DownloadJob = {
      ...current,
      state: nextState,
      ...(currentStep !== undefined ? { currentStep } : {}),
      updatedTs: this.now(),
    };
    this.saveJob(updated);
    if (nextState === "QUEUED") {
      this.ensureWorker();
    }
    return updated;
  }

  private ensureWorker(): void {
    if (this.activeWorker || this.closed) {
      return;
    }
    this.activeWorker = this.runQueueLoop().finally(() => {
      this.activeWorker = null;
    });
  }

  private async runQueueLoop(): Promise<void> {
    while (!this.closed) {
      const row = this.db
        .prepare("SELECT * FROM download_jobs WHERE state = 'QUEUED' ORDER BY created_ts ASC LIMIT 1")
        .get() as Record<string, unknown> | undefined;
      if (!row) {
        return;
      }
      const job = this.rowToJob(row);
      await this.executeJob(job);
    }
  }

  private async executeJob(initialJob: DownloadJob): Promise<void> {
    let job = initialJob;
    const instrument = this.runner.resolveInstrument(job.instrumentId);

    const isHalted = (): boolean => {
      if (this.closed) return true;
      const latest = this.getJob(job.jobId);
      return !latest || latest.state === "PAUSED" || latest.state === "CANCELLED";
    };

    try {
      interface ChunkTask {
        readonly kind: "bars" | "derivatives";
        readonly timeframe?: Timeframe;
        readonly sinceTs: number;
        readonly untilTs: number;
      }

      const tasks: ChunkTask[] = [];
      for (const tf of job.timeframes) {
        const tfMs = timeframeToMs(tf);
        const span = Math.max(tfMs, job.endTs - job.startTs);
        const rawChunk = tfMs * 500;
        const minChunkForCap = Math.ceil(span / MAX_CHUNKS_PER_TIMEFRAME / tfMs) * tfMs;
        const chunkSpan = Math.max(rawChunk, minChunkForCap);
        for (let t = job.startTs; t <= job.endTs; t += chunkSpan) {
          tasks.push({
            kind: "bars",
            timeframe: tf,
            sinceTs: t,
            untilTs: Math.min(job.endTs, t + chunkSpan - tfMs),
          });
        }
      }
      if (job.includeDerivatives && instrument.contractType === "perpetual") {
        tasks.push({
          kind: "derivatives",
          sinceTs: job.startTs,
          untilTs: job.endTs,
        });
      }

      const totalSteps = Math.max(1, tasks.length);
      let completedSteps = 0;

      job = {
        ...job,
        state: "RUNNING",
        currentStep: `Starting (${totalSteps} steps)`,
        updatedTs: this.now(),
      };
      this.saveJob(job);

      for (const task of tasks) {
        if (isHalted()) {
          return;
        }
        if (task.kind === "bars" && task.timeframe) {
          const added = await this.runner.backfillChunk({
            instrument,
            timeframe: task.timeframe,
            sinceTs: task.sinceTs,
            untilTs: task.untilTs,
          });
          job = {
            ...job,
            barsDownloaded: job.barsDownloaded + added,
            currentStep: `Bars ${task.timeframe} (${new Date(task.sinceTs).toISOString().slice(0, 10)})`,
          };
        } else {
          const added = await this.runner.backfillDerivativesChunk({
            instrument,
            sinceTs: task.sinceTs,
            untilTs: task.untilTs,
          });
          job = {
            ...job,
            derivativesDownloaded: job.derivativesDownloaded + added,
            currentStep: "Derivatives (#1-#7)",
          };
        }

        completedSteps += 1;
        await this.runner.flushColdStore();

        if (isHalted()) {
          return;
        }

        const pct = Math.min(99, Math.floor((completedSteps * 100) / totalSteps));
        job = {
          ...job,
          state: "RUNNING",
          progressPct: pct,
          coverage: this.computeCoverage(
            instrument.instrumentId,
            instrument.venue,
            job.includeDerivatives,
          ),
          updatedTs: this.now(),
        };
        this.saveJob(job);
      }

      if (isHalted()) {
        return;
      }

      job = {
        ...job,
        state: "COMPLETED",
        progressPct: 100,
        currentStep: "Completed",
        coverage: this.computeCoverage(
          instrument.instrumentId,
          instrument.venue,
          job.includeDerivatives,
        ),
        updatedTs: this.now(),
      };
      this.saveJob(job);
    } catch (error) {
      if (isHalted()) {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.saveJob({
        ...job,
        state: "FAILED",
        errorMessage: message,
        currentStep: "Failed",
        updatedTs: this.now(),
      });
    }
  }

  async waitForIdle(): Promise<void> {
    if (this.activeWorker) {
      await this.activeWorker;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.activeWorker?.catch(() => {});
    this.db.close();
  }
}
