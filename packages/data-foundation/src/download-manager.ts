import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  CreateDownloadJobInputSchema,
  DownloadJobSchema,
  NOOP_HEALTH_REPORTER,
  resolveDownloadJobSource,
  type CreateDownloadJobInput,
  type DerivativeKind,
  type DownloadCoverageSummary,
  type DownloadJob,
  type DownloadJobState,
  type DownloadRangePreset,
  type HealthReporter,
  type Instrument,
  type OutputSource,
  type Timeframe,
} from "@talaria/types";
import { BINANCE_VENUE, OKX_VENUE, resolvePathInsideRoot } from "./catalog.js";
import { alignBarOpenFloor } from "./coverage-intervals.js";
import { timeframeToMs } from "./decimal-normalize.js";
import { listActiveHealthAnomalies } from "./health-probes.js";
import type { HotStore } from "./hot-store.js";
import type { ManifestStore } from "./manifest-store.js";
import {
  getVenueCapability,
  getVenueEarliestBarHistoryTs,
  resolveVenueDerivativeDownloadPlan,
} from "./venue-capabilities.js";

const DAY_MS = 86_400_000;
const DEFAULT_ALL_PERP_START_TS = Date.UTC(2019, 8, 1); // 2019-09-01T00:00:00Z
const DEFAULT_ALL_SPOT_START_TS = Date.UTC(2017, 7, 1); // 2017-08-01T00:00:00Z
const DERIVATIVE_CHUNK_MS = 15 * DAY_MS;
const MAX_CHUNKS_PER_TIMEFRAME = 240;
const FLUSH_ROW_THRESHOLD = 100_000;
const FLUSH_CHUNK_THRESHOLD = 20;

function resolveDerivativeChunkSpanMs(granularity: string): number {
  switch (granularity) {
    case "settlement":
      return 180 * DAY_MS;
    case "1m":
    case "3m":
      return 7 * DAY_MS;
    case "5m":
      return DERIVATIVE_CHUNK_MS;
    case "15m":
    case "30m":
    case "1h":
      return 30 * DAY_MS;
    case "2h":
    case "4h":
    case "6h":
    case "8h":
    case "12h":
      return 90 * DAY_MS;
    case "1d":
    case "3d":
    case "1w":
    case "1M":
      return 365 * DAY_MS;
    default:
      return DERIVATIVE_CHUNK_MS;
  }
}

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
    readonly kinds?: readonly DerivativeKind[];
    readonly granularity?: string;
  }): Promise<number>;
  flushColdStore(): Promise<void>;
}

export interface DownloadManagerOptions {
  readonly dataDir: string;
  readonly hotStore: HotStore;
  readonly manifestStore: ManifestStore;
  readonly runner: DownloadBackfillRunner;
  readonly now?: () => number;
  readonly readOnly?: boolean;
  readonly health?: HealthReporter;
}

function resolveRangeBounds(
  preset: DownloadRangePreset,
  explicitStartTs: number | undefined,
  explicitEndTs: number | undefined,
  nowTs: number,
  contractType?: Instrument["contractType"],
  venue?: string,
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
    case "all": {
      const capEarliest =
        venue && contractType ? getVenueEarliestBarHistoryTs(venue, contractType) : undefined;
      startTs =
        explicitStartTs ??
        capEarliest ??
        (contractType === "spot" ? DEFAULT_ALL_SPOT_START_TS : DEFAULT_ALL_PERP_START_TS);
      break;
    }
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
    return venue === BINANCE_VENUE
      ? "Binance 历史 K 线"
      : venue === OKX_VENUE
        ? "OKX 历史 K 线（按合约面值折算为币数）"
        : `${venue} 历史 K 线`;
  }
  if (venue === BINANCE_VENUE) {
    return "Binance：支持多年全量 K 线及 5m 历史衍生品归档（持仓量/多空比自 2020-09-01 起）";
  }
  if (venue === OKX_VENUE) {
    return "OKX：K 线/标记价/指数价/资金费率支持多年全量；持仓量/多空比覆盖 5m(5d) + 1H(60d) + 1D(4y)，主动买卖覆盖 5m(5d)";
  }
  return getVenueCapability(venue)?.summaryNote ?? `${venue} 历史数据归档`;
}

/**
 * Persistent background Download Job manager (`downloads.sqlite`).
 * Queues, chunks, tracks progress/coverage/disk usage, and supports pause/resume/cancel.
 */
export class DownloadManager {
  readonly dbPath: string;
  private readonly dataDir: string;
  private readonly readOnly: boolean;
  private db: DatabaseSync | null = null;
  private readonly manifestStore: ManifestStore;
  private readonly runner: DownloadBackfillRunner;
  private readonly now: () => number;
  private readonly health: HealthReporter;
  private readonly listeners = new Set<(job: DownloadJob) => void>();

  private activeWorker: Promise<void> | null = null;
  private closed = false;
  private completionSeq = 0;
  private readonly completedSeqByJobId = new Map<string, number>();
  private readonly activeFailedJobIds = new Set<string>();

  constructor(options: DownloadManagerOptions) {
    this.dataDir = options.dataDir;
    this.readOnly = options.readOnly === true;
    this.dbPath = path.join(this.dataDir, "downloads.sqlite");
    this.manifestStore = options.manifestStore;
    this.runner = options.runner;
    this.now = options.now ?? (() => Date.now());
    this.health = options.health ?? NOOP_HEALTH_REPORTER;
    if (!this.readOnly) {
      mkdirSync(this.dataDir, { recursive: true });
      this.db = new DatabaseSync(this.dbPath);
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
      this.db.exec("PRAGMA busy_timeout = 5000;");
      this.initSchema();
      this.reconcileRestoredHealthState();
    }
  }

  private reconcileRestoredHealthState(): void {
    for (const record of listActiveHealthAnomalies(this.health, { code: "DOWNLOAD_JOB_FAILED" })) {
      const jobId =
        typeof record.metadata?.jobId === "string" && record.metadata.jobId.length > 0
          ? record.metadata.jobId
          : record.streamKey?.startsWith("download:")
            ? record.streamKey.slice("download:".length)
            : undefined;
      if (!jobId) {
        continue;
      }
      const job = this.getJob(jobId);
      if (job && job.state === "FAILED") {
        this.activeFailedJobIds.add(jobId);
      } else {
        this.health.resolveAnomaly({
          fingerprint: record.fingerprint,
          code: "DOWNLOAD_JOB_FAILED",
          ...(record.venue !== undefined ? { venue: record.venue } : {}),
          ...(record.instrumentId !== undefined ? { instrumentId: record.instrumentId } : {}),
          ...(record.streamKey !== undefined ? { streamKey: record.streamKey } : {}),
          immediate: true,
          ts: this.now(),
          reason: "download_job_state_reconciled",
        });
      }
    }
  }

  private getDbForRead(): DatabaseSync | null {
    if (this.db) {
      return this.db;
    }
    if (!existsSync(this.dbPath)) {
      return null;
    }
    this.db = new DatabaseSync(this.dbPath, { readOnly: true });
    this.db.exec("PRAGMA busy_timeout = 5000;");
    return this.db;
  }

  private getDbForWrite(): DatabaseSync {
    if (this.readOnly || !this.db) {
      throw new Error("DownloadManager is in read-only mode");
    }
    return this.db;
  }

  private isMissingTableError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return message.includes("no such table");
  }

  private initSchema(): void {
    const db = this.getDbForWrite();
    db.exec(`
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

    this.ensureColumn("completed_keys_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("skip_bars", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("derivative_granularities_json", "TEXT");
    this.ensureColumn("source", "TEXT NOT NULL DEFAULT 'HUMAN'");

    // Recover interrupted RUNNING jobs on restart
    db
      .prepare("UPDATE download_jobs SET state = 'PAUSED', current_step = 'Interrupted on shutdown' WHERE state = 'RUNNING'")
      .run();
  }

  private ensureColumn(columnName: string, definitionSql: string): void {
    const db = this.getDbForWrite();
    const cols = db
      .prepare("PRAGMA table_info(download_jobs)")
      .all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === columnName)) {
      db.exec(`ALTER TABLE download_jobs ADD COLUMN ${columnName} ${definitionSql}`);
    }
  }

  private getJobInternalMeta(jobId: string): {
    readonly completedKeys: Set<string>;
    readonly skipBars: boolean;
  } {
    const db = this.getDbForWrite();
    const row = db
      .prepare("SELECT completed_keys_json, skip_bars FROM download_jobs WHERE job_id = ?")
      .get(jobId) as { completed_keys_json?: string; skip_bars?: number } | undefined;
    let parsedKeys: string[] = [];
    if (typeof row?.completed_keys_json === "string") {
      try {
        const raw = JSON.parse(row.completed_keys_json);
        if (Array.isArray(raw)) {
          parsedKeys = raw.filter((v): v is string => typeof v === "string");
        }
      } catch {
        parsedKeys = [];
      }
    }
    return {
      completedKeys: new Set(parsedKeys),
      skipBars: row?.skip_bars === 1,
    };
  }

  private saveCompletedKeys(jobId: string, keys: ReadonlySet<string>): void {
    this.getDbForWrite()
      .prepare("UPDATE download_jobs SET completed_keys_json = ? WHERE job_id = ?")
      .run(JSON.stringify(Array.from(keys)), jobId);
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
    let bytesOnDisk = bounds.knownBytesOnDisk;
    for (const relPath of bounds.unknownSizeFilePaths) {
      const absPath = resolvePathInsideRoot(this.dataDir, relPath);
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

  private saveJob(job: DownloadJob, skipBars = false): void {
    const validated = DownloadJobSchema.parse(job);
    this.getDbForWrite()
      .prepare(
        `
        INSERT INTO download_jobs (
          job_id, venue, instrument_id, timeframes_json, include_derivatives,
          derivative_granularities_json,
          range_preset, start_ts, end_ts, state, source, progress_pct,
          bars_downloaded, derivatives_downloaded, current_step, error_message,
          coverage_json, created_ts, updated_ts, skip_bars
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        validated.derivativeGranularities
          ? JSON.stringify(validated.derivativeGranularities)
          : null,
        validated.rangePreset,
        validated.startTs,
        validated.endTs,
        validated.state,
        resolveDownloadJobSource(validated),
        validated.progressPct,
        validated.barsDownloaded,
        validated.derivativesDownloaded,
        validated.currentStep ?? null,
        validated.errorMessage ?? null,
        JSON.stringify(validated.coverage),
        validated.createdTs,
        validated.updatedTs,
        skipBars ? 1 : 0,
      );
    this.emit(validated);
  }

  private rowToJob(row: Record<string, unknown>): DownloadJob {
    let parsedDerivGrans: string[] | undefined;
    if (typeof row.derivative_granularities_json === "string") {
      try {
        const raw = JSON.parse(row.derivative_granularities_json);
        if (Array.isArray(raw) && raw.length > 0) {
          parsedDerivGrans = raw.filter((v): v is string => typeof v === "string" && v.length > 0);
        }
      } catch {
        parsedDerivGrans = undefined;
      }
    }
    return DownloadJobSchema.parse({
      jobId: row.job_id,
      venue: row.venue,
      instrumentId: row.instrument_id,
      timeframes: JSON.parse(row.timeframes_json as string),
      includeDerivatives: row.include_derivatives === 1,
      ...(parsedDerivGrans && parsedDerivGrans.length > 0
        ? { derivativeGranularities: parsedDerivGrans }
        : {}),
      rangePreset: row.range_preset,
      startTs: row.start_ts,
      endTs: row.end_ts,
      state: row.state,
      ...(row.source === "HUMAN" || row.source === "SCRIPT" || row.source === "AI"
        ? { source: row.source }
        : {}),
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
    const db = this.getDbForRead();
    if (!db) {
      return null;
    }
    try {
      const row = db
        .prepare("SELECT * FROM download_jobs WHERE job_id = ?")
        .get(jobId) as Record<string, unknown> | undefined;
      return row ? this.rowToJob(row) : null;
    } catch (error) {
      if (this.readOnly && this.isMissingTableError(error)) {
        return null;
      }
      throw error;
    }
  }

  listJobs(): readonly DownloadJob[] {
    const db = this.getDbForRead();
    if (!db) {
      return [];
    }
    try {
      const rows = db
        .prepare("SELECT * FROM download_jobs ORDER BY created_ts DESC")
        .all() as Record<string, unknown>[];
      return rows.map((r) => this.rowToJob(r));
    } catch (error) {
      if (this.readOnly && this.isMissingTableError(error)) {
        return [];
      }
      throw error;
    }
  }

  getCompletionSeq(): number {
    return this.completionSeq;
  }

  private findCoveringActiveJob(
    instrumentId: string,
    timeframes: readonly Timeframe[],
    startTs: number,
    endTs: number,
    includeDerivatives: boolean,
    skipBars: boolean,
    source: OutputSource,
    derivativeGranularities?: readonly string[],
    dedupCompletedAfterSeq?: number,
  ): DownloadJob | null {
    const statesSql =
      dedupCompletedAfterSeq !== undefined
        ? "('QUEUED', 'RUNNING', 'PAUSED', 'COMPLETED')"
        : "('QUEUED', 'RUNNING', 'PAUSED')";
    const rows = this.getDbForWrite()
      .prepare(
        `
        SELECT * FROM download_jobs
        WHERE instrument_id = ? AND state IN ${statesSql}
        ORDER BY created_ts ASC
      `,
      )
      .all(instrumentId) as Record<string, unknown>[];
    for (const row of rows) {
      const existing = this.rowToJob(row);
      if (resolveDownloadJobSource(existing) !== source) {
        continue;
      }
      if (existing.state === "COMPLETED") {
        const seq = this.completedSeqByJobId.get(existing.jobId) ?? 0;
        if (dedupCompletedAfterSeq === undefined || seq <= dedupCompletedAfterSeq) {
          continue;
        }
      }
      const existingSkipBars = row.skip_bars === 1;
      const coversBars = skipBars
        ? true
        : !existingSkipBars && timeframes.every((tf) => existing.timeframes.includes(tf));
      const coversRange = existing.startTs <= startTs && existing.endTs >= endTs;
      const coversDerivGrans =
        !includeDerivatives ||
        !derivativeGranularities ||
        derivativeGranularities.length === 0 ||
        (existing.derivativeGranularities !== undefined &&
          derivativeGranularities.every((g) => existing.derivativeGranularities!.includes(g)));
      const coversDerivatives = !includeDerivatives || (existing.includeDerivatives && coversDerivGrans);
      if (coversBars && coversRange && coversDerivatives) {
        return existing;
      }
    }
    return null;
  }

  hasCompletedDerivativeRange(instrumentId: string, startTs: number, endTs: number): boolean {
    const db = this.getDbForRead();
    if (!db) {
      return false;
    }
    try {
      const row = db
        .prepare(
          `
          SELECT 1 AS found
          FROM download_jobs
          WHERE instrument_id = ?
            AND state = 'COMPLETED'
            AND include_derivatives = 1
            AND start_ts <= ?
            AND end_ts >= ?
          LIMIT 1
        `,
        )
        .get(instrumentId, startTs, endTs) as { found?: number } | undefined;
      return row?.found === 1;
    } catch (error) {
      if (this.readOnly && this.isMissingTableError(error)) {
        return false;
      }
      throw error;
    }
  }

  async enqueue(
    input: CreateDownloadJobInput,
    options?: { readonly skipBars?: boolean; readonly dedupCompletedAfterSeq?: number },
  ): Promise<DownloadJob> {
    if (this.readOnly) {
      throw new Error("DownloadManager is in read-only mode");
    }
    const parsed = CreateDownloadJobInputSchema.parse(input);
    const instrument = this.runner.resolveInstrument(parsed.instrumentId);
    const nowTs = this.now();
    const source: OutputSource = parsed.source ?? "HUMAN";
    const rangePreset: DownloadRangePreset = parsed.rangePreset ?? "30d";
    const resolvedBounds = resolveRangeBounds(
      rangePreset,
      parsed.startTs,
      parsed.endTs,
      nowTs,
      instrument.contractType,
      instrument.venue,
    );
    let { startTs } = resolvedBounds;
    const { endTs } = resolvedBounds;
    const timeframes: readonly Timeframe[] = parsed.timeframes ?? ["1m", "15m", "1h"];
    const venueCap = getVenueCapability(instrument.venue);
    if (venueCap) {
      const supportedSet = new Set<Timeframe>(venueCap.bars.supportedTimeframes);
      const unsupportedTimeframes = timeframes.filter((tf) => !supportedSet.has(tf));
      if (unsupportedTimeframes.length > 0) {
        throw new Error(
          `Unsupported timeframe(s) [${unsupportedTimeframes.join(", ")}] for venue ${instrument.venue} (supported: ${venueCap.bars.supportedTimeframes.join(", ")})`,
        );
      }
      const capEarliest = getVenueEarliestBarHistoryTs(instrument.venue, instrument.contractType);
      if (capEarliest !== undefined) {
        if (parsed.endTs !== undefined && parsed.endTs < capEarliest) {
          throw new Error(
            `Requested endTs (${parsed.endTs}) precedes ${instrument.venue} ${instrument.contractType} earliest history (${capEarliest})`,
          );
        }
        if (startTs < capEarliest) {
          startTs = Math.min(endTs, capEarliest);
        }
      }
    }
    const hasDownloadableDerivatives = venueCap
      ? venueCap.derivatives.some((d) => d.downloadable && d.tier !== "UNAVAILABLE")
      : true;
    const includeDerivatives =
      instrument.contractType === "perpetual" &&
      hasDownloadableDerivatives &&
      (parsed.includeDerivatives ?? true);
    const derivativeGranularities =
      includeDerivatives && parsed.derivativeGranularities && parsed.derivativeGranularities.length > 0
        ? Array.from(new Set(parsed.derivativeGranularities))
        : undefined;
    if (venueCap && derivativeGranularities) {
      const supportedGrans = new Set<string>();
      for (const deriv of venueCap.derivatives) {
        if (!deriv.downloadable || deriv.tier === "UNAVAILABLE") continue;
        for (const g of deriv.granularities) {
          supportedGrans.add(g.granularity);
        }
      }
      const unsupportedGrans = derivativeGranularities.filter((g) => !supportedGrans.has(g));
      if (unsupportedGrans.length > 0) {
        throw new Error(
          `Unsupported derivative granularity(ies) [${unsupportedGrans.join(", ")}] for venue ${instrument.venue}`,
        );
      }
    }
    const skipBars = options?.skipBars === true;

    const existing = this.findCoveringActiveJob(
      instrument.instrumentId,
      timeframes,
      startTs,
      endTs,
      includeDerivatives,
      skipBars,
      source,
      derivativeGranularities,
      options?.dedupCompletedAfterSeq,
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
      ...(derivativeGranularities ? { derivativeGranularities } : {}),
      rangePreset,
      startTs,
      endTs,
      state: "QUEUED",
      source,
      progressPct: 0,
      barsDownloaded: 0,
      derivativesDownloaded: 0,
      currentStep: "Queued",
      coverage: this.computeCoverage(instrument.instrumentId, instrument.venue, includeDerivatives),
      createdTs: nowTs,
      updatedTs: nowTs,
    };

    this.saveJob(job, skipBars);
    this.ensureWorker();
    return job;
  }

  async control(
    jobId: string,
    action: "pause" | "resume" | "cancel",
  ): Promise<DownloadJob | null> {
    if (this.readOnly) {
      throw new Error("DownloadManager is in read-only mode");
    }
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
    if (nextState === "CANCELLED" && this.activeFailedJobIds.delete(jobId)) {
      this.health.resolveAnomaly({
        code: "DOWNLOAD_JOB_FAILED",
        venue: updated.venue,
        instrumentId: updated.instrumentId,
        streamKey: `download:${jobId}`,
        ts: updated.updatedTs,
        reason: "download_job_cancelled",
      });
      if (this.activeFailedJobIds.size === 0) {
        this.health.recordComponentCheck({
          componentId: "storage:download_manager",
          sourceLayer: "data-foundation",
          status: "pass",
          checkedTs: updated.updatedTs,
        });
      }
    }
    if (nextState === "QUEUED") {
      this.ensureWorker();
    }
    return updated;
  }

  private ensureWorker(): void {
    if (this.readOnly || this.activeWorker || this.closed) {
      return;
    }
    this.activeWorker = this.runQueueLoop().finally(() => {
      this.activeWorker = null;
    });
  }

  private async runQueueLoop(): Promise<void> {
    while (!this.closed) {
      const row = this.getDbForWrite()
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
        readonly key: string;
        readonly kind: "bars" | "derivatives";
        readonly timeframe?: Timeframe;
        readonly granularity?: string;
        readonly derivativeKinds?: readonly DerivativeKind[];
        readonly sinceTs: number;
        readonly untilTs: number;
      }

      const { completedKeys, skipBars } = this.getJobInternalMeta(job.jobId);
      const tasks: ChunkTask[] = [];
      if (!skipBars) {
        for (const tf of job.timeframes) {
          const tfMs = timeframeToMs(tf);
          const alignedStart = alignBarOpenFloor(job.startTs, tf);
          const exclusiveEnd = job.endTs + 1;
          const span = Math.max(tfMs, exclusiveEnd - alignedStart);
          const rawChunk = tfMs * 500;
          const minChunkForCap = Math.ceil(span / MAX_CHUNKS_PER_TIMEFRAME / tfMs) * tfMs;
          const chunkSpan = Math.max(rawChunk, minChunkForCap);
          for (
            let chunkStart = alignedStart;
            chunkStart < exclusiveEnd;
            chunkStart += chunkSpan
          ) {
            const chunkEndExclusive = Math.min(exclusiveEnd, chunkStart + chunkSpan);
            const untilTs = chunkEndExclusive - 1;
            tasks.push({
              key: `bars:${tf}:${chunkStart}:${untilTs}`,
              kind: "bars",
              timeframe: tf,
              sinceTs: chunkStart,
              untilTs,
            });
          }
        }
      }
      if (job.includeDerivatives && instrument.contractType === "perpetual") {
        const refNowTs = this.now();
        const granPlans = resolveVenueDerivativeDownloadPlan(
          instrument.venue,
          job.startTs,
          job.endTs,
          job.derivativeGranularities,
          refNowTs,
          job.timeframes,
        );
        for (const granPlan of granPlans) {
          const totalSpan = Math.max(1, granPlan.latestTs - granPlan.earliestTs + 1);
          const baseChunkSpan = resolveDerivativeChunkSpanMs(granPlan.granularity);
          const minChunkForCap = Math.ceil(totalSpan / MAX_CHUNKS_PER_TIMEFRAME);
          const chunkSpan = Math.max(baseChunkSpan, minChunkForCap);
          for (let t = granPlan.earliestTs; t <= granPlan.latestTs; t += chunkSpan) {
            const chunkUntil = Math.min(granPlan.latestTs, t + chunkSpan - 1);
            const chunkPlan = resolveVenueDerivativeDownloadPlan(
              instrument.venue,
              t,
              chunkUntil,
              [granPlan.granularity],
              refNowTs,
            ).find((p) => p.granularity === granPlan.granularity);
            if (!chunkPlan || chunkPlan.eligibleKinds.length === 0) {
              continue;
            }
            tasks.push({
              key: `deriv:${granPlan.granularity}:${chunkPlan.earliestTs}:${chunkPlan.latestTs}`,
              kind: "derivatives",
              granularity: granPlan.granularity,
              derivativeKinds: chunkPlan.eligibleKinds,
              sinceTs: chunkPlan.earliestTs,
              untilTs: chunkPlan.latestTs,
            });
          }
        }
      }

      const totalSteps = Math.max(1, tasks.length);
      let completedSteps = tasks.reduce(
        (acc, task) => acc + (completedKeys.has(task.key) ? 1 : 0),
        0,
      );

      job = {
        ...job,
        state: "RUNNING",
        currentStep: `Starting (${totalSteps} steps)`,
        updatedTs: this.now(),
      };
      this.saveJob(job);

      let pendingFlushRows = 0;
      let pendingFlushChunks = 0;
      let inFlightFlush: Promise<void> | null = null;
      let latestCoverage = job.coverage;

      const refreshCoverage = (): void => {
        latestCoverage = this.computeCoverage(
          instrument.instrumentId,
          instrument.venue,
          job.includeDerivatives,
        );
      };

      const awaitInFlightFlush = async (): Promise<void> => {
        if (!inFlightFlush) {
          return;
        }
        const active = inFlightFlush;
        inFlightFlush = null;
        await active;
        refreshCoverage();
      };

      const triggerFlush = async (blocking: boolean): Promise<void> => {
        await awaitInFlightFlush();
        pendingFlushRows = 0;
        pendingFlushChunks = 0;
        const flushPromise = this.runner.flushColdStore();
        flushPromise.catch(() => {});
        if (blocking) {
          await flushPromise;
          refreshCoverage();
        } else {
          inFlightFlush = flushPromise;
        }
      };

      try {
        for (let idx = 0; idx < tasks.length; idx += 1) {
          const task = tasks[idx]!;
          if (isHalted()) {
            if (pendingFlushRows > 0) {
              await triggerFlush(true);
            } else {
              await awaitInFlightFlush();
            }
            return;
          }
          if (completedKeys.has(task.key)) {
            continue;
          }
          let added = 0;
          if (task.kind === "bars" && task.timeframe) {
            added = await this.runner.backfillChunk({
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
            added = await this.runner.backfillDerivativesChunk({
              instrument,
              sinceTs: task.sinceTs,
              untilTs: task.untilTs,
              ...(task.derivativeKinds ? { kinds: task.derivativeKinds } : {}),
              ...(task.granularity ? { granularity: task.granularity } : {}),
            });
            job = {
              ...job,
              derivativesDownloaded: job.derivativesDownloaded + added,
              currentStep: `Derivatives ${task.granularity ?? "default"} (${new Date(task.sinceTs).toISOString().slice(0, 10)})`,
            };
          }

          completedSteps += 1;
          completedKeys.add(task.key);
          this.saveCompletedKeys(job.jobId, completedKeys);
          pendingFlushRows += added;
          pendingFlushChunks += 1;

          const haltedNow = isHalted();
          const nextTask = tasks[idx + 1];
          const isLastTask = idx === tasks.length - 1;
          const groupBoundary =
            !nextTask ||
            nextTask.kind !== task.kind ||
            nextTask.timeframe !== task.timeframe ||
            nextTask.granularity !== task.granularity;

          if (haltedNow) {
            await triggerFlush(true);
            return;
          }
          if (isLastTask) {
            await triggerFlush(true);
          } else if (
            pendingFlushRows >= FLUSH_ROW_THRESHOLD ||
            pendingFlushChunks >= FLUSH_CHUNK_THRESHOLD ||
            groupBoundary
          ) {
            await triggerFlush(false);
          }

          const pct = Math.min(99, Math.floor((completedSteps * 100) / totalSteps));
          job = {
            ...job,
            state: "RUNNING",
            progressPct: pct,
            coverage: latestCoverage,
            updatedTs: this.now(),
          };
          this.saveJob(job);
        }

        if (pendingFlushRows > 0) {
          await triggerFlush(true);
        } else {
          await awaitInFlightFlush();
        }

        if (isHalted()) {
          return;
        }

        this.completionSeq += 1;
        this.completedSeqByJobId.set(job.jobId, this.completionSeq);
        const completedTs = this.now();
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
          updatedTs: completedTs,
        };
        this.saveJob(job);
        if (this.activeFailedJobIds.delete(job.jobId)) {
          this.health.resolveAnomaly({
            code: "DOWNLOAD_JOB_FAILED",
            venue: job.venue,
            instrumentId: job.instrumentId,
            streamKey: `download:${job.jobId}`,
            ts: completedTs,
            reason: "download_job_completed",
          });
          if (this.activeFailedJobIds.size === 0) {
            this.health.recordComponentCheck({
              componentId: "storage:download_manager",
              sourceLayer: "data-foundation",
              status: "pass",
              checkedTs: completedTs,
            });
          }
        }
      } catch (innerError) {
        if (inFlightFlush) {
          await (inFlightFlush as Promise<void>).catch(() => {});
          inFlightFlush = null;
        }
        if (pendingFlushRows > 0 && !isHalted()) {
          await this.runner.flushColdStore().catch(() => {});
        }
        throw innerError;
      }
    } catch (error) {
      if (isHalted()) {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      const failedTs = this.now();
      const failedJob: DownloadJob = {
        ...job,
        state: "FAILED",
        errorMessage: message,
        currentStep: "Failed",
        updatedTs: failedTs,
      };
      this.saveJob(failedJob);
      this.activeFailedJobIds.add(failedJob.jobId);
      this.health.reportAnomaly({
        code: "DOWNLOAD_JOB_FAILED",
        category: "storage",
        severity: "error",
        sourceLayer: "data-foundation",
        venue: failedJob.venue,
        instrumentId: failedJob.instrumentId,
        streamKey: `download:${failedJob.jobId}`,
        ts: failedTs,
        message: `Download job ${failedJob.jobId} failed for ${failedJob.instrumentId}: ${message}`,
        metadata: {
          componentId: "storage:download_manager",
          jobId: failedJob.jobId,
          rangePreset: failedJob.rangePreset,
          timeframes: failedJob.timeframes,
        },
      });
      this.health.recordComponentCheck({
        componentId: "storage:download_manager",
        sourceLayer: "data-foundation",
        status: "fail",
        checkedTs: failedTs,
        instrumentId: failedJob.instrumentId,
        streamKey: `download:${failedJob.jobId}`,
        message: `Download job ${failedJob.jobId} failed: ${message}`,
        details: {
          jobId: failedJob.jobId,
          activeFailedCount: this.activeFailedJobIds.size,
        },
      });
    }
  }

  async waitForIdle(): Promise<void> {
    if (this.activeWorker) {
      await this.activeWorker;
    }
  }

  async cancelAndClearJobsForInstrument(instrumentId: string): Promise<void> {
    const db = this.getDbForWrite();
    const activeRows = db
      .prepare(
        "SELECT job_id FROM download_jobs WHERE instrument_id = ? AND state IN ('QUEUED', 'RUNNING', 'PAUSED')",
      )
      .all(instrumentId) as Array<{ job_id: string }>;
    for (const row of activeRows) {
      await this.control(row.job_id, "cancel");
    }
    if (this.activeWorker) {
      await this.activeWorker.catch(() => {});
    }
    db.prepare("DELETE FROM download_jobs WHERE instrument_id = ?").run(instrumentId);
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.activeWorker?.catch(() => {});
    this.db?.close();
    this.db = null;
  }
}
