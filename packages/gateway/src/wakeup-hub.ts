import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  NOOP_HEALTH_REPORTER,
  WakeupAnchorSchema,
  WakeupEventSchema,
  WebhookConfigSchema,
  WebhookDeliveryRecordSchema,
  type AlertTriggerEvent,
  type AnalysisMode,
  type CoreEvent,
  type DecimalStr,
  type HealthReporter,
  type SetWebhookConfigInput,
  type Timeframe,
  type WakeupAnchor,
  type WakeupBatchHit,
  type WakeupEvent,
  type WakeupFocusState,
  type WakeupSource,
  type WakeupStatus,
  type WatchlistAlertBatchEvent,
  type WebhookConfig,
  type WebhookDeliveryRecord,
  type WebhookState,
} from "@talaria/types";

const META_ACTIVE_WAKEUP_ID = "active_wakeup_id";
const META_WEBHOOK_CONFIG = "webhook_config_json";
const DEFAULT_WEBHOOK_TIMEOUT_MS = 5_000;
const MIN_WEBHOOK_TIMEOUT_MS = 500;
const MAX_WEBHOOK_TIMEOUT_MS = 30_000;
const WEBHOOK_FAILURE_ANOMALY_THRESHOLD = 3;
const WEBHOOK_COMPONENT_ID = "gateway:webhook";

interface WakeupRow {
  readonly seq: number;
  readonly wakeup_id: string;
  readonly source: string;
  readonly instrument_id: string;
  readonly timeframe: string;
  readonly snapshot_id: string;
  readonly cutoff_ts: number;
  readonly analysis_mode: string;
  readonly anchor_json: string;
  readonly note: string | null;
  readonly status: string;
  readonly alert_id: string | null;
  readonly trigger_id: string | null;
  readonly watchlist_alert_id: string | null;
  readonly batch_id: string | null;
  readonly batch_hits_json: string | null;
  readonly suppressed_count: number | null;
  readonly created_ts: number;
  readonly updated_ts: number;
  readonly read_ts: number | null;
  readonly completed_ts: number | null;
  readonly read_by: string | null;
  readonly completed_by: string | null;
  readonly result_summary: string | null;
  readonly conclusion_id: string | null;
  readonly closed_without_conclusion: number | null;
}

interface WebhookDeliveryRow {
  readonly seq: number;
  readonly delivery_id: string;
  readonly wakeup_id: string;
  readonly target_url: string;
  readonly status: string;
  readonly status_code: number | null;
  readonly error: string | null;
  readonly attempted_ts: number;
  readonly duration_ms: number;
}

export class WakeupNotFoundError extends Error {
  constructor(wakeupId: string) {
    super(`WakeupEvent not found: ${wakeupId}`);
    this.name = "WakeupNotFoundError";
  }
}

export class WakeupTransitionConflictError extends Error {
  constructor(wakeupId: string, fromStatus: WakeupStatus, toStatus: WakeupStatus) {
    super(`Cannot transition WakeupEvent ${wakeupId} from ${fromStatus} to ${toStatus}`);
    this.name = "WakeupTransitionConflictError";
  }
}

export class WebhookValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookValidationError";
  }
}

export interface WakeupListFilter {
  readonly limit?: number;
  readonly status?: WakeupStatus;
  readonly source?: WakeupSource;
  readonly instrumentId?: string;
}

export interface WakeupHubOptions {
  readonly db: DatabaseSync;
  readonly now?: () => number;
  readonly emitEvent?: (event: CoreEvent) => void;
  readonly webhookFetch?: typeof fetch;
  readonly healthReporter?: HealthReporter;
  readonly onWebhookAudit?: (
    delivery: WebhookDeliveryRecord,
    wakeup: WakeupEvent,
  ) => void;
}

/** Normalizes whitespace in a wakeup result summary for exact idempotent comparison. */
export function normalizeWakeupSummary(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/** Checks whether `existingSummary` already contains an exact normalized segment matching `candidate`. */
export function hasExactWakeupSummarySegment(
  existingSummary: string | undefined,
  candidate: string,
): boolean {
  if (!existingSummary) return false;
  const normalizedCandidate = normalizeWakeupSummary(candidate);
  if (normalizedCandidate.length === 0) return false;
  const segments = existingSummary.split("\n---\n");
  for (const segment of segments) {
    const normalizedSeg = normalizeWakeupSummary(segment);
    if (normalizedSeg === normalizedCandidate) {
      return true;
    }
    const strippedSeg = normalizeWakeupSummary(segment.replace(/^\[[^\]]+\]\s*/, ""));
    if (strippedSeg === normalizedCandidate) {
      return true;
    }
  }
  return false;
}

function rowToWakeupEvent(row: WakeupRow): WakeupEvent {
  return WakeupEventSchema.parse({
    wakeupId: row.wakeup_id,
    seq: row.seq,
    source: row.source as WakeupSource,
    instrumentId: row.instrument_id,
    timeframe: row.timeframe as Timeframe,
    snapshotId: row.snapshot_id,
    cutoffTs: row.cutoff_ts,
    analysisMode: row.analysis_mode as AnalysisMode,
    anchor: WakeupAnchorSchema.parse(JSON.parse(row.anchor_json) as unknown),
    ...(row.note !== null ? { note: row.note } : {}),
    status: row.status as WakeupStatus,
    ...(row.alert_id !== null ? { alertId: row.alert_id } : {}),
    ...(row.trigger_id !== null ? { triggerId: row.trigger_id } : {}),
    ...(row.watchlist_alert_id !== null && row.watchlist_alert_id !== undefined
      ? { watchlistAlertId: row.watchlist_alert_id }
      : {}),
    ...(row.batch_id !== null && row.batch_id !== undefined ? { batchId: row.batch_id } : {}),
    ...(row.batch_hits_json !== null && row.batch_hits_json !== undefined
      ? { batchHits: JSON.parse(row.batch_hits_json) as WakeupBatchHit[] }
      : {}),
    ...(row.suppressed_count !== null && row.suppressed_count !== undefined
      ? { suppressedCount: row.suppressed_count }
      : {}),
    createdTs: row.created_ts,
    updatedTs: row.updated_ts,
    ...(row.read_ts !== null ? { readTs: row.read_ts } : {}),
    ...(row.completed_ts !== null ? { completedTs: row.completed_ts } : {}),
    ...(row.read_by !== null ? { readBy: row.read_by } : {}),
    ...(row.completed_by !== null ? { completedBy: row.completed_by } : {}),
    ...(row.result_summary !== null ? { resultSummary: row.result_summary } : {}),
    ...(row.conclusion_id !== null && row.conclusion_id !== undefined
      ? { conclusionId: row.conclusion_id }
      : {}),
    ...(row.closed_without_conclusion === 1 ? { closedWithoutConclusion: true } : {}),
  });
}

function rowToWebhookDelivery(row: WebhookDeliveryRow): WebhookDeliveryRecord {
  return WebhookDeliveryRecordSchema.parse({
    deliveryId: row.delivery_id,
    wakeupId: row.wakeup_id,
    targetUrl: row.target_url,
    status: row.status,
    ...(row.status_code !== null ? { statusCode: row.status_code } : {}),
    ...(row.error !== null ? { error: row.error } : {}),
    attemptedTs: row.attempted_ts,
    durationMs: row.duration_ms,
  });
}

/**
 * Strips embedded credentials or query secrets from URLs before writing audit entries.
 */
export function sanitizeWebhookUrlForAudit(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

export function validateWebhookUrl(rawUrl: string, required: boolean): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    if (required) {
      throw new WebhookValidationError("Webhook targetUrl is required when webhook is enabled");
    }
    return "";
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new WebhookValidationError(`Invalid webhook targetUrl: ${trimmed}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new WebhookValidationError(
      `Webhook targetUrl must use http: or https:, got ${parsed.protocol}`,
    );
  }
  return parsed.toString();
}

export function initWakeupSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS wakeup_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      wakeup_id TEXT NOT NULL UNIQUE,
      source TEXT NOT NULL CHECK (source IN ('HUMAN', 'SCRIPT')),
      instrument_id TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      snapshot_id TEXT NOT NULL,
      cutoff_ts INTEGER NOT NULL,
      analysis_mode TEXT NOT NULL CHECK (analysis_mode IN ('LIVE', 'BACKTEST')),
      anchor_json TEXT NOT NULL,
      note TEXT,
      status TEXT NOT NULL CHECK (status IN ('WAITING_AGENT', 'READ_BY_AGENT', 'COMPLETED')),
      alert_id TEXT,
      trigger_id TEXT,
      watchlist_alert_id TEXT,
      batch_id TEXT,
      batch_hits_json TEXT,
      suppressed_count INTEGER,
      created_ts INTEGER NOT NULL,
      updated_ts INTEGER NOT NULL,
      read_ts INTEGER,
      completed_ts INTEGER,
      read_by TEXT,
      completed_by TEXT,
      result_summary TEXT,
      conclusion_id TEXT,
      closed_without_conclusion INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_wakeup_events_created
      ON wakeup_events (created_ts DESC, seq DESC);

    CREATE INDEX IF NOT EXISTS idx_wakeup_events_status
      ON wakeup_events (status, seq DESC);

    CREATE TABLE IF NOT EXISTS wakeup_meta (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_ts INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      delivery_id TEXT NOT NULL UNIQUE,
      wakeup_id TEXT NOT NULL,
      target_url TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('DELIVERED', 'FAILED')),
      status_code INTEGER,
      error TEXT,
      attempted_ts INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_ts
      ON webhook_deliveries (attempted_ts DESC, seq DESC);
  `);

  const wakeupCols = db.prepare("PRAGMA table_info(wakeup_events)").all() as Array<{ name: string }>;
  const colNames = new Set(wakeupCols.map((c) => c.name));
  if (!colNames.has("conclusion_id")) {
    db.exec("ALTER TABLE wakeup_events ADD COLUMN conclusion_id TEXT;");
  }
  if (!colNames.has("closed_without_conclusion")) {
    db.exec(
      "ALTER TABLE wakeup_events ADD COLUMN closed_without_conclusion INTEGER NOT NULL DEFAULT 0;",
    );
  }
  if (!colNames.has("watchlist_alert_id")) {
    db.exec("ALTER TABLE wakeup_events ADD COLUMN watchlist_alert_id TEXT;");
  }
  if (!colNames.has("batch_id")) {
    db.exec("ALTER TABLE wakeup_events ADD COLUMN batch_id TEXT;");
  }
  if (!colNames.has("batch_hits_json")) {
    db.exec("ALTER TABLE wakeup_events ADD COLUMN batch_hits_json TEXT;");
  }
  if (!colNames.has("suppressed_count")) {
    db.exec("ALTER TABLE wakeup_events ADD COLUMN suppressed_count INTEGER;");
  }
}

/**
 * Unified WakeupEvent hub shared by manual chart triggers (HUMAN) and built-in
 * deterministic alert triggers (SCRIPT), with persistent active focus and
 * non-blocking audited HTTP POST Webhook dispatch.
 */
export class WakeupHub {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly emitEvent?: (event: CoreEvent) => void;
  private readonly webhookFetch: typeof fetch;
  private readonly healthReporter: HealthReporter;
  private readonly onWebhookAudit?: (
    delivery: WebhookDeliveryRecord,
    wakeup: WakeupEvent,
  ) => void;
  private readonly inFlightWebhooks = new Set<AbortController>();
  private consecutiveWebhookFailures = 0;
  private disposed = false;

  constructor(options: WakeupHubOptions) {
    this.db = options.db;
    this.now = options.now ?? (() => Date.now());
    this.emitEvent = options.emitEvent;
    this.webhookFetch = options.webhookFetch ?? globalThis.fetch;
    this.healthReporter = options.healthReporter ?? NOOP_HEALTH_REPORTER;
    this.onWebhookAudit = options.onWebhookAudit;
    initWakeupSchema(this.db);
  }

  dispose(): void {
    this.disposed = true;
    for (const controller of Array.from(this.inFlightWebhooks)) {
      controller.abort();
    }
    this.inFlightWebhooks.clear();
  }

  createWakeup(
    input: {
      readonly source: WakeupSource;
      readonly instrumentId: string;
      readonly timeframe: Timeframe;
      readonly snapshotId: string;
      readonly cutoffTs: number;
      readonly analysisMode: AnalysisMode;
      readonly anchor: WakeupAnchor;
      readonly note?: string;
      readonly alertId?: string;
      readonly triggerId?: string;
      readonly watchlistAlertId?: string;
      readonly batchId?: string;
      readonly batchHits?: readonly WakeupBatchHit[];
      readonly suppressedCount?: number;
    },
    options: { readonly setActive?: boolean } = {},
  ): { readonly wakeup: WakeupEvent; readonly webhookQueued: boolean } {
    const ts = this.now();
    const wakeup = WakeupEventSchema.parse({
      wakeupId: `wk-${randomUUID()}`,
      source: input.source,
      instrumentId: input.instrumentId,
      timeframe: input.timeframe,
      snapshotId: input.snapshotId,
      cutoffTs: input.cutoffTs,
      analysisMode: input.analysisMode,
      anchor: input.anchor,
      ...(input.note !== undefined && input.note.trim().length > 0
        ? { note: input.note.trim() }
        : {}),
      status: "WAITING_AGENT",
      ...(input.alertId !== undefined ? { alertId: input.alertId } : {}),
      ...(input.triggerId !== undefined ? { triggerId: input.triggerId } : {}),
      ...(input.watchlistAlertId !== undefined
        ? { watchlistAlertId: input.watchlistAlertId }
        : {}),
      ...(input.batchId !== undefined ? { batchId: input.batchId } : {}),
      ...(input.batchHits !== undefined && input.batchHits.length > 0
        ? { batchHits: input.batchHits }
        : {}),
      ...(input.suppressedCount !== undefined ? { suppressedCount: input.suppressedCount } : {}),
      createdTs: ts,
      updatedTs: ts,
    });

    this.db
      .prepare(
        `INSERT INTO wakeup_events (
           wakeup_id, source, instrument_id, timeframe, snapshot_id,
           cutoff_ts, analysis_mode, anchor_json, note, status,
           alert_id, trigger_id, watchlist_alert_id, batch_id, batch_hits_json,
           suppressed_count, created_ts, updated_ts
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        wakeup.wakeupId,
        wakeup.source,
        wakeup.instrumentId,
        wakeup.timeframe,
        wakeup.snapshotId,
        wakeup.cutoffTs,
        wakeup.analysisMode,
        JSON.stringify(wakeup.anchor),
        wakeup.note ?? null,
        wakeup.status,
        wakeup.alertId ?? null,
        wakeup.triggerId ?? null,
        wakeup.watchlistAlertId ?? null,
        wakeup.batchId ?? null,
        wakeup.batchHits !== undefined ? JSON.stringify(wakeup.batchHits) : null,
        wakeup.suppressedCount ?? null,
        wakeup.createdTs,
        wakeup.updatedTs,
      );

    if (options.setActive !== false) {
      this.setActiveWakeupId(wakeup.wakeupId, ts);
    }

    const stored = this.getWakeup(wakeup.wakeupId)!;
    this.emitEvent?.({
      type: "wakeup.created",
      tsUtc: ts,
      wakeup: stored,
    });
    const webhookQueued = this.scheduleWebhookDispatch(stored);
    return { wakeup: stored, webhookQueued };
  }

  handleAlertTriggered(trigger: AlertTriggerEvent): WakeupEvent {
    const activeId = this.getActiveWakeupId();
    const active = activeId ? this.getWakeup(activeId) : null;
    const preserveHumanFocus =
      active !== null &&
      active.source === "HUMAN" &&
      (active.status === "WAITING_AGENT" || active.status === "READ_BY_AGENT");

    const barTs = trigger.triggerBar?.tsEvent ?? trigger.tsTriggered;
    const { wakeup } = this.createWakeup(
      {
        source: "SCRIPT",
        instrumentId: trigger.instrumentId,
        timeframe: trigger.timeframe,
        snapshotId: trigger.snapshotId,
        cutoffTs: trigger.tsTriggered,
        analysisMode: "LIVE",
        anchor: {
          kind: "single_bar",
          startTs: barTs,
          endTs: barTs,
          barCount: 1,
          price: trigger.triggerPrice,
          label: trigger.message,
        },
        note: trigger.message,
        alertId: trigger.alertId,
        triggerId: trigger.triggerId,
      },
      { setActive: !preserveHumanFocus },
    );
    return wakeup;
  }

  handleWatchlistAlertBatch(batch: WatchlistAlertBatchEvent): WakeupEvent {
    const activeId = this.getActiveWakeupId();
    const active = activeId ? this.getWakeup(activeId) : null;
    const preserveHumanFocus =
      active !== null &&
      active.source === "HUMAN" &&
      (active.status === "WAITING_AGENT" || active.status === "READ_BY_AGENT");

    const primary = batch.hits[0]!;
    const barTs = primary.triggerBar?.tsEvent ?? primary.tsTriggered;
    const batchHits: WakeupBatchHit[] = batch.hits.map((hit) => ({
      triggerId: hit.triggerId,
      instrumentId: hit.instrumentId,
      snapshotId: hit.snapshotId,
      triggerPrice: hit.triggerPrice,
      tsTriggered: hit.tsTriggered,
      message: hit.message,
    }));

    const { wakeup } = this.createWakeup(
      {
        source: "SCRIPT",
        instrumentId: primary.instrumentId,
        timeframe: batch.timeframe,
        snapshotId: primary.snapshotId,
        cutoffTs: primary.tsTriggered,
        analysisMode: "LIVE",
        anchor: {
          kind: "single_bar",
          startTs: barTs,
          endTs: barTs,
          barCount: 1,
          price: primary.triggerPrice,
          label: batch.summaryMessage,
        },
        note: batch.summaryMessage,
        triggerId: primary.triggerId,
        watchlistAlertId: batch.watchlistAlertId,
        batchId: batch.batchId,
        batchHits,
        suppressedCount: batch.suppressedCount,
      },
      { setActive: !preserveHumanFocus },
    );
    return wakeup;
  }

  handleExecutionLifecycleEvent(params: {
    readonly instrumentId: string;
    readonly timeframe?: Timeframe;
    readonly snapshotId: string;
    readonly cutoffTs: number;
    readonly price?: DecimalStr;
    readonly label: string;
    readonly note: string;
  }): WakeupEvent {
    const activeId = this.getActiveWakeupId();
    const active = activeId ? this.getWakeup(activeId) : null;
    const preserveHumanFocus =
      active !== null &&
      active.source === "HUMAN" &&
      (active.status === "WAITING_AGENT" || active.status === "READ_BY_AGENT");

    const { wakeup } = this.createWakeup(
      {
        source: "SCRIPT",
        instrumentId: params.instrumentId,
        timeframe: params.timeframe ?? "1m",
        snapshotId: params.snapshotId,
        cutoffTs: params.cutoffTs,
        analysisMode: "LIVE",
        anchor: {
          kind: "single_bar",
          startTs: params.cutoffTs,
          endTs: params.cutoffTs,
          barCount: 1,
          ...(params.price !== undefined ? { price: params.price } : {}),
          label: params.label,
        },
        note: params.note,
      },
      { setActive: !preserveHumanFocus },
    );
    return wakeup;
  }

  getWakeup(wakeupId: string): WakeupEvent | null {
    const row = this.db
      .prepare("SELECT * FROM wakeup_events WHERE wakeup_id = ?")
      .get(wakeupId) as WakeupRow | undefined;
    return row ? rowToWakeupEvent(row) : null;
  }

  listWakeups(filter: WakeupListFilter = {}): readonly WakeupEvent[] {
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (filter.status !== undefined) {
      conditions.push("status = ?");
      params.push(filter.status);
    }
    if (filter.source !== undefined) {
      conditions.push("source = ?");
      params.push(filter.source);
    }
    if (filter.instrumentId !== undefined) {
      conditions.push("instrument_id = ?");
      params.push(filter.instrumentId);
    }

    const limit = filter.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError(`Wakeup query limit must be a positive integer, got: ${limit}`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const sql = `SELECT * FROM wakeup_events ${where} ORDER BY seq DESC LIMIT ?`;
    params.push(limit);

    const rows = this.db.prepare(sql).all(...params) as unknown as WakeupRow[];
    return rows.map(rowToWakeupEvent);
  }

  getActiveFocus(): WakeupFocusState {
    const activeId = this.getActiveWakeupId();
    const activeWakeup = activeId ? this.getWakeup(activeId) : null;
    const waitingRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM wakeup_events WHERE status = 'WAITING_AGENT'")
      .get() as { cnt: number };
    return {
      status: activeWakeup ? activeWakeup.status : "IDLE",
      activeWakeup,
      waitingCount: waitingRow.cnt,
    };
  }

  clearActiveFocus(): WakeupFocusState {
    this.db.prepare("DELETE FROM wakeup_meta WHERE key = ?").run(META_ACTIVE_WAKEUP_ID);
    return this.getActiveFocus();
  }

  updateWakeupStatus(
    wakeupId: string,
    nextStatus: "READ_BY_AGENT" | "COMPLETED",
    actor: string,
    resultSummary?: string,
    options?: {
      readonly conclusionId?: string;
      readonly closeWithoutConclusion?: boolean;
    },
  ): {
    readonly changed: boolean;
    readonly supplemented?: boolean;
    readonly wakeup: WakeupEvent;
  } {
    const existing = this.getWakeup(wakeupId);
    if (!existing) {
      throw new WakeupNotFoundError(wakeupId);
    }

    if (existing.status === "COMPLETED" && nextStatus === "READ_BY_AGENT") {
      throw new WakeupTransitionConflictError(wakeupId, existing.status, nextStatus);
    }

    const trimmedInputSummary =
      resultSummary !== undefined && resultSummary.trim().length > 0
        ? resultSummary.trim()
        : undefined;
    const normalizedConclusionId =
      options?.conclusionId !== undefined && options.conclusionId.trim().length > 0
        ? options.conclusionId.trim()
        : undefined;

    if (existing.status === nextStatus) {
      if (nextStatus !== "COMPLETED") {
        return { changed: false, wakeup: existing };
      }
      const hadNoConclusion =
        (!existing.resultSummary && !existing.conclusionId) ||
        existing.closedWithoutConclusion === true;
      const isNewSummary =
        trimmedInputSummary !== undefined &&
        !hasExactWakeupSummarySegment(existing.resultSummary, trimmedInputSummary);
      const isNewConclusionId =
        normalizedConclusionId !== undefined && normalizedConclusionId !== existing.conclusionId;

      if (!isNewSummary && !isNewConclusionId) {
        return { changed: false, supplemented: false, wakeup: existing };
      }

      const ts = this.now();
      const nextSummary = isNewSummary
        ? existing.resultSummary && existing.resultSummary.trim().length > 0
          ? `${existing.resultSummary}\n---\n[${actor}] ${trimmedInputSummary}`
          : trimmedInputSummary!
        : existing.resultSummary ?? null;
      const nextConclusionId = normalizedConclusionId ?? existing.conclusionId ?? null;
      const nextCompletedBy = hadNoConclusion ? actor : (existing.completedBy ?? actor);

      this.db
        .prepare(
          `UPDATE wakeup_events
           SET result_summary = ?,
               conclusion_id = ?,
               closed_without_conclusion = 0,
               completed_by = ?,
               updated_ts = ?
           WHERE wakeup_id = ?`,
        )
        .run(nextSummary ?? null, nextConclusionId, nextCompletedBy, ts, wakeupId);

      const updated = this.getWakeup(wakeupId)!;
      this.emitEvent?.({
        type: "wakeup.updated",
        tsUtc: ts,
        wakeup: updated,
      });
      return { changed: true, supplemented: true, wakeup: updated };
    }

    const ts = this.now();
    const trimmedSummary = trimmedInputSummary ?? existing.resultSummary;

    if (nextStatus === "READ_BY_AGENT") {
      this.db
        .prepare(
          `UPDATE wakeup_events
           SET status = 'READ_BY_AGENT',
               read_ts = COALESCE(read_ts, ?),
               read_by = COALESCE(read_by, ?),
               updated_ts = ?
           WHERE wakeup_id = ?`,
        )
        .run(ts, actor, ts, wakeupId);
    } else {
      const nextConclusionId = normalizedConclusionId ?? existing.conclusionId ?? null;
      const closedWithoutConclusion =
        !trimmedSummary && !nextConclusionId && options?.closeWithoutConclusion === true ? 1 : 0;
      this.db
        .prepare(
          `UPDATE wakeup_events
           SET status = 'COMPLETED',
               read_ts = COALESCE(read_ts, ?),
               read_by = COALESCE(read_by, ?),
               completed_ts = ?,
               completed_by = ?,
               result_summary = ?,
               conclusion_id = ?,
               closed_without_conclusion = ?,
               updated_ts = ?
           WHERE wakeup_id = ?`,
        )
        .run(
          ts,
          actor,
          ts,
          actor,
          trimmedSummary ?? null,
          nextConclusionId,
          closedWithoutConclusion,
          ts,
          wakeupId,
        );
    }

    const updated = this.getWakeup(wakeupId)!;
    this.emitEvent?.({
      type: "wakeup.updated",
      tsUtc: ts,
      wakeup: updated,
    });
    return { changed: true, wakeup: updated };
  }

  getWebhookConfig(): WebhookConfig {
    const row = this.db
      .prepare("SELECT value_json FROM wakeup_meta WHERE key = ?")
      .get(META_WEBHOOK_CONFIG) as { value_json: string } | undefined;
    if (!row) {
      return {
        enabled: false,
        targetUrl: "",
        timeoutMs: DEFAULT_WEBHOOK_TIMEOUT_MS,
        updatedTs: 0,
      };
    }
    return WebhookConfigSchema.parse(JSON.parse(row.value_json) as unknown);
  }

  listWebhookDeliveries(limit = 20): readonly WebhookDeliveryRecord[] {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError(`Webhook delivery limit must be a positive integer, got: ${limit}`);
    }
    const rows = this.db
      .prepare("SELECT * FROM webhook_deliveries ORDER BY seq DESC LIMIT ?")
      .all(limit) as unknown as WebhookDeliveryRow[];
    return rows.map(rowToWebhookDelivery);
  }

  getWebhookState(limit = 20): WebhookState {
    return {
      config: this.getWebhookConfig(),
      deliveries: this.listWebhookDeliveries(limit),
    };
  }

  setWebhookConfig(input: SetWebhookConfigInput): WebhookState {
    const validatedUrl = validateWebhookUrl(input.targetUrl, input.enabled);
    const timeoutMs =
      input.timeoutMs !== undefined
        ? Math.min(MAX_WEBHOOK_TIMEOUT_MS, Math.max(MIN_WEBHOOK_TIMEOUT_MS, input.timeoutMs))
        : DEFAULT_WEBHOOK_TIMEOUT_MS;
    const ts = this.now();
    const config: WebhookConfig = WebhookConfigSchema.parse({
      enabled: input.enabled,
      targetUrl: validatedUrl,
      timeoutMs,
      updatedTs: ts,
    });
    this.db
      .prepare(
        `INSERT INTO wakeup_meta (key, value_json, updated_ts)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_ts = excluded.updated_ts`,
      )
      .run(META_WEBHOOK_CONFIG, JSON.stringify(config), ts);
    if (!config.enabled) {
      this.consecutiveWebhookFailures = 0;
    }
    return this.getWebhookState();
  }

  private getActiveWakeupId(): string | null {
    const row = this.db
      .prepare("SELECT value_json FROM wakeup_meta WHERE key = ?")
      .get(META_ACTIVE_WAKEUP_ID) as { value_json: string } | undefined;
    if (!row) return null;
    const parsed = JSON.parse(row.value_json) as unknown;
    return typeof parsed === "string" && parsed.length > 0 ? parsed : null;
  }

  private setActiveWakeupId(wakeupId: string, ts: number): void {
    this.db
      .prepare(
        `INSERT INTO wakeup_meta (key, value_json, updated_ts)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_ts = excluded.updated_ts`,
      )
      .run(META_ACTIVE_WAKEUP_ID, JSON.stringify(wakeupId), ts);
  }

  private scheduleWebhookDispatch(wakeup: WakeupEvent): boolean {
    if (this.disposed) return false;
    const config = this.getWebhookConfig();
    if (!config.enabled || !config.targetUrl) {
      return false;
    }
    queueMicrotask(() => {
      if (this.disposed) return;
      void this.dispatchWebhook(wakeup, config);
    });
    return true;
  }

  private async dispatchWebhook(wakeup: WakeupEvent, config: WebhookConfig): Promise<void> {
    if (this.disposed) return;
    const startedTs = this.now();
    const timeoutMs = config.timeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS;
    const controller = new AbortController();
    this.inFlightWebhooks.add(controller);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    let status: "DELIVERED" | "FAILED" = "FAILED";
    let statusCode: number | undefined;
    let errorMessage: string | undefined;

    try {
      const response = await this.webhookFetch(config.targetUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "Talaria-Wakeup-Hub/1.0",
          "x-talaria-wakeup-id": wakeup.wakeupId,
          "x-talaria-wakeup-source": wakeup.source,
        },
        body: JSON.stringify({
          event: "wakeup.created",
          tsUtc: startedTs,
          wakeup,
        }),
        signal: controller.signal,
      });
      statusCode = response.status;
      if (response.ok) {
        status = "DELIVERED";
      } else {
        errorMessage = `HTTP ${response.status} ${response.statusText || ""}`.trim();
      }
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
    } finally {
      clearTimeout(timer);
      this.inFlightWebhooks.delete(controller);
    }

    if (this.disposed) {
      return;
    }

    const finishedTs = this.now();
    const durationMs = Math.max(0, finishedTs - startedTs);
    const delivery: WebhookDeliveryRecord = WebhookDeliveryRecordSchema.parse({
      deliveryId: `whd-${randomUUID()}`,
      wakeupId: wakeup.wakeupId,
      targetUrl: sanitizeWebhookUrlForAudit(config.targetUrl),
      status,
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(errorMessage !== undefined ? { error: errorMessage } : {}),
      attemptedTs: startedTs,
      durationMs,
    });

    try {
      this.db
        .prepare(
          `INSERT INTO webhook_deliveries (
             delivery_id, wakeup_id, target_url, status, status_code, error, attempted_ts, duration_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          delivery.deliveryId,
          delivery.wakeupId,
          delivery.targetUrl,
          delivery.status,
          delivery.statusCode ?? null,
          delivery.error ?? null,
          delivery.attemptedTs,
          delivery.durationMs,
        );
      this.onWebhookAudit?.(delivery, wakeup);
    } catch {
      // Ignore SQLite writes if store was closed concurrently during teardown
    }

    this.reportWebhookDeliveryHealth(delivery, errorMessage, finishedTs);
  }

  private reportWebhookDeliveryHealth(
    delivery: WebhookDeliveryRecord,
    errorMessage: string | undefined,
    ts: number,
  ): void {
    if (delivery.status === "DELIVERED") {
      const hadFailures = this.consecutiveWebhookFailures > 0;
      this.consecutiveWebhookFailures = 0;
      this.healthReporter.recordComponentCheck({
        componentId: WEBHOOK_COMPONENT_ID,
        sourceLayer: "gateway",
        status: "pass",
        checkedTs: ts,
        message: `Webhook delivered (${delivery.statusCode ?? 200}) to ${delivery.targetUrl}`,
      });
      this.healthReporter.resolveAnomaly({
        code: "GATEWAY_WEBHOOK_FAILED",
        streamKey: WEBHOOK_COMPONENT_ID,
        immediate: true,
        reason: hadFailures ? "webhook_delivered" : "webhook_healthy",
        ts,
      });
      return;
    }

    this.consecutiveWebhookFailures += 1;
    const isDegraded = this.consecutiveWebhookFailures >= WEBHOOK_FAILURE_ANOMALY_THRESHOLD;
    this.healthReporter.recordComponentCheck({
      componentId: WEBHOOK_COMPONENT_ID,
      sourceLayer: "gateway",
      status: isDegraded ? "warn" : "pass",
      checkedTs: ts,
      message: isDegraded
        ? `Webhook delivery failed ${this.consecutiveWebhookFailures} consecutive times (${errorMessage ?? "unknown error"})`
        : `Webhook delivery failed (${this.consecutiveWebhookFailures}/${WEBHOOK_FAILURE_ANOMALY_THRESHOLD})`,
      details: {
        consecutiveFailures: this.consecutiveWebhookFailures,
        targetUrl: delivery.targetUrl,
        ...(delivery.statusCode !== undefined ? { statusCode: delivery.statusCode } : {}),
      },
    });
    if (isDegraded) {
      this.healthReporter.reportAnomaly({
        code: "GATEWAY_WEBHOOK_FAILED",
        category: "gateway",
        severity: "warn",
        sourceLayer: "gateway",
        streamKey: WEBHOOK_COMPONENT_ID,
        ts,
        message: `Webhook delivery failed ${this.consecutiveWebhookFailures} consecutive times to ${delivery.targetUrl}: ${errorMessage ?? "unknown error"}`,
        metadata: {
          componentId: WEBHOOK_COMPONENT_ID,
          consecutiveFailures: this.consecutiveWebhookFailures,
          targetUrl: delivery.targetUrl,
          ...(delivery.statusCode !== undefined ? { statusCode: delivery.statusCode } : {}),
        },
      });
    }
  }
}
