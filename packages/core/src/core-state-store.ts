import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AlertRuleSchema,
  AlertRuleStatusSchema,
  AlertTriggerEventSchema,
  ChartOverlaySchema,
  DEFAULT_SCANNER_CONFIG,
  MarketBriefingSchema,
  migrateLegacyOutputSource,
  PluginConfigSchema,
  resolveAlertSource,
  resolveAlertStatus,
  resolveWatchlistAlertSource,
  resolveWatchlistAlertStatus,
  ScannerConfigSchema,
  SystemTradingModeSchema,
  SystemTradingModeTransitionSchema,
  WatchlistAlertBatchEventSchema,
  WatchlistAlertConditionSchema,
  WatchlistAlertHitSchema,
  WatchlistAlertRuleSchema,
  WatchlistAlertTargetSchema,
  type AlertRule,
  type AlertRuleStatus,
  type AlertTriggerEvent,
  type ChartOverlay,
  type ChartOverlayGeometry,
  type ChartOverlayKind,
  type MarketBriefing,
  type ObservationWatchlist,
  type OutputSource,
  type OverlayLineage,
  type PluginConfig,
  type ScannerConfig,
  type SystemTradingMode,
  type SystemTradingModeInterval,
  type SystemTradingModeTransition,
  type Timeframe,
  type WatchlistAlertBatchEvent,
  type WatchlistAlertTargetKind,
  type WatchlistAlertRule,
} from "@talaria/types";
import { WatchlistStore, type WatchlistListFilter } from "./watchlist-store.js";

export interface CoreStateStoreOptions {
  readonly dbPath?: string;
}

export interface OverlayListFilter {
  readonly outputSources?: readonly OutputSource[];
  readonly kinds?: readonly ChartOverlayKind[];
  readonly includeInactive?: boolean;
}

export interface BriefingListFilter {
  readonly instrumentId?: string;
  readonly timeframe?: Timeframe;
  readonly outputSources?: readonly OutputSource[];
  readonly includeInactive?: boolean;
  readonly limit?: number;
}

export interface AlertRuleListFilter {
  readonly outputSources?: readonly OutputSource[];
  readonly statuses?: readonly AlertRuleStatus[];
  readonly includeDeactivated?: boolean;
}

export interface WatchlistAlertRuleListFilter {
  readonly outputSources?: readonly OutputSource[];
  readonly statuses?: readonly AlertRuleStatus[];
  readonly includeDeactivated?: boolean;
  readonly targetKind?: WatchlistAlertTargetKind;
  readonly watchlistId?: string;
}

interface WatchlistAlertRuleRow {
  readonly watchlist_alert_id: string;
  readonly name: string;
  readonly target_json: string;
  readonly timeframe: string;
  readonly condition_json: string;
  readonly source: string | null;
  readonly status: string | null;
  readonly enabled: number;
  readonly per_instrument_cooldown_ms: number;
  readonly batch_window_ms: number;
  readonly rate_limit_window_ms: number;
  readonly max_triggers_per_window: number;
  readonly actor_id: string | null;
  readonly snapshot_id: string | null;
  readonly trace_ref: string | null;
  readonly created_ts: number;
  readonly updated_ts: number;
}

interface WatchlistAlertBatchRow {
  readonly batch_id: string;
  readonly watchlist_alert_id: string;
  readonly watchlist_alert_name: string;
  readonly target_json: string;
  readonly timeframe: string;
  readonly source: string;
  readonly window_started_ts: number;
  readonly window_ended_ts: number;
  readonly hits_json: string;
  readonly suppressed_count: number;
  readonly summary_message: string;
}

function rowToWatchlistAlertRule(row: WatchlistAlertRuleRow): WatchlistAlertRule {
  const status =
    row.status !== null && row.status !== undefined
      ? AlertRuleStatusSchema.parse(row.status)
      : row.enabled === 1
        ? "active"
        : "paused";
  const source = row.source ? migrateLegacyOutputSource(row.source) : "HUMAN";
  return WatchlistAlertRuleSchema.parse({
    watchlistAlertId: row.watchlist_alert_id,
    name: row.name,
    target: WatchlistAlertTargetSchema.parse(JSON.parse(row.target_json)),
    timeframe: row.timeframe,
    condition: WatchlistAlertConditionSchema.parse(JSON.parse(row.condition_json)),
    source,
    status,
    enabled: status === "active",
    perInstrumentCooldownMs: row.per_instrument_cooldown_ms,
    batchWindowMs: row.batch_window_ms,
    rateLimitWindowMs: row.rate_limit_window_ms,
    maxTriggersPerWindow: row.max_triggers_per_window,
    ...(row.actor_id !== null ? { actorId: row.actor_id } : {}),
    ...(row.snapshot_id !== null ? { snapshotId: row.snapshot_id } : {}),
    ...(row.trace_ref !== null ? { traceRef: row.trace_ref } : {}),
    createdTs: row.created_ts,
    updatedTs: row.updated_ts,
  });
}

function rowToWatchlistAlertBatch(row: WatchlistAlertBatchRow): WatchlistAlertBatchEvent {
  const rawHits = JSON.parse(row.hits_json) as unknown[];
  const hits = rawHits.map((h) => WatchlistAlertHitSchema.parse(h));
  return WatchlistAlertBatchEventSchema.parse({
    batchId: row.batch_id,
    watchlistAlertId: row.watchlist_alert_id,
    watchlistAlertName: row.watchlist_alert_name,
    target: WatchlistAlertTargetSchema.parse(JSON.parse(row.target_json)),
    timeframe: row.timeframe,
    source: migrateLegacyOutputSource(row.source),
    windowStartedTs: row.window_started_ts,
    windowEndedTs: row.window_ended_ts,
    hits,
    suppressedCount: row.suppressed_count,
    summaryMessage: row.summary_message,
  });
}

export interface HumanOverlayEditPatch {
  readonly title?: string;
  readonly geometry?: ChartOverlayGeometry;
  readonly editedBy: string;
  readonly editedTs: number;
  readonly newOverlayId?: string;
}

export interface SystemTradingModeTransitionMeta {
  readonly fromMode?: SystemTradingMode;
  readonly reason?: string;
  readonly actorId?: string;
}

export interface SystemTradingModeHistoryFilter {
  readonly fromTs?: number;
  readonly toTs?: number;
  readonly limit?: number;
}

interface SystemModeHistoryRow {
  readonly seq: number;
  readonly from_mode: string;
  readonly to_mode: string;
  readonly reason: string;
  readonly actor_id: string;
  readonly changed_ts: number;
}

function rowToModeTransition(row: SystemModeHistoryRow): SystemTradingModeTransition {
  return SystemTradingModeTransitionSchema.parse({
    seq: row.seq,
    fromMode: row.from_mode,
    toMode: row.to_mode,
    reason: row.reason,
    actorId: row.actor_id,
    changedTs: row.changed_ts,
  });
}

interface OverlayRow {
  readonly lifecycle_json: string | null;
  readonly history_json: string | null;
  readonly overlay_id: string;
  readonly instrument_id: string;
  readonly timeframe: string | null;
  readonly kind: string;
  readonly source: string;
  readonly title: string;
  readonly geometry_json: string;
  readonly lineage_json: string;
  readonly plugin_id: string | null;
  readonly snapshot_id: string | null;
  readonly created_ts: number;
  readonly updated_ts: number;
  readonly active: number;
}

interface BriefingRow {
  readonly thesis_json: string | null;
  readonly briefing_id: string;
  readonly instrument_id: string;
  readonly timeframe: string | null;
  readonly source: string;
  readonly title: string;
  readonly summary: string;
  readonly key_findings_json: string;
  readonly rationale: string | null;
  readonly evidence_refs_json: string;
  readonly snapshot_id: string;
  readonly wakeup_id: string | null;
  readonly analysis_mode: string | null;
  readonly cutoff_ts: number | null;
  readonly created_by: string | null;
  readonly created_ts: number;
  readonly updated_ts: number;
  readonly content_updated_ts: number | null;
  readonly deactivated_ts: number | null;
  readonly active: number;
}

interface AlertRuleRow {
  readonly alert_id: string;
  readonly instrument_id: string;
  readonly timeframe: string;
  readonly name: string;
  readonly condition_json: string;
  readonly source: string;
  readonly status: string;
  readonly enabled: number;
  readonly cooldown_ms: number;
  readonly trigger_once?: number | null;
  readonly snapshot_id: string | null;
  readonly actor_id: string | null;
  readonly trace_ref: string | null;
  readonly created_ts: number;
  readonly updated_ts: number;
}

function rowToAlertRule(row: AlertRuleRow): AlertRule {
  const source = migrateLegacyOutputSource(row.source);
  const status = AlertRuleStatusSchema.parse(row.status);
  return AlertRuleSchema.parse({
    alertId: row.alert_id,
    instrumentId: row.instrument_id,
    timeframe: row.timeframe,
    name: row.name,
    condition: JSON.parse(row.condition_json),
    source,
    status,
    enabled: status === "active",
    cooldownMs: row.cooldown_ms,
    ...(row.trigger_once === 1 ? { triggerOnce: true } : {}),
    ...(row.snapshot_id !== null ? { snapshotId: row.snapshot_id } : {}),
    ...(row.actor_id !== null ? { actorId: row.actor_id } : {}),
    ...(row.trace_ref !== null ? { traceRef: row.trace_ref } : {}),
    createdTs: row.created_ts,
    updatedTs: row.updated_ts,
  });
}

function normalizeLineageEntries(rawLineage: unknown): unknown {
  if (!Array.isArray(rawLineage)) return rawLineage;
  return rawLineage.map((entry) => {
    if (entry && typeof entry === "object" && "previousSource" in entry) {
      const rec = entry as Record<string, unknown>;
      return {
        ...rec,
        previousSource: migrateLegacyOutputSource(rec.previousSource),
      };
    }
    return entry;
  });
}

function rowToOverlay(row: OverlayRow): ChartOverlay {
  return ChartOverlaySchema.parse({
    overlayId: row.overlay_id,
    ...(row.lifecycle_json ? { lifecycle: JSON.parse(row.lifecycle_json) } : {}),
    ...(row.history_json ? { history: JSON.parse(row.history_json) } : {}),
    instrumentId: row.instrument_id,
    ...(row.timeframe !== null ? { timeframe: row.timeframe } : {}),
    kind: row.kind,
    source: migrateLegacyOutputSource(row.source),
    title: row.title,
    geometry: JSON.parse(row.geometry_json),
    lineage: normalizeLineageEntries(JSON.parse(row.lineage_json)),
    ...(row.plugin_id !== null ? { pluginId: row.plugin_id } : {}),
    ...(row.snapshot_id !== null ? { snapshotId: row.snapshot_id } : {}),
    createdTs: row.created_ts,
    updatedTs: row.updated_ts,
    active: row.active === 1,
  });
}

function rowToBriefing(row: BriefingRow): MarketBriefing {
  return MarketBriefingSchema.parse({
    ...(row.thesis_json ? JSON.parse(row.thesis_json) : {}),
    briefingId: row.briefing_id,
    instrumentId: row.instrument_id,
    ...(row.timeframe !== null ? { timeframe: row.timeframe } : {}),
    source: migrateLegacyOutputSource(row.source),
    title: row.title,
    summary: row.summary,
    keyFindings: JSON.parse(row.key_findings_json),
    ...(row.rationale !== null ? { rationale: row.rationale } : {}),
    evidenceRefs: JSON.parse(row.evidence_refs_json),
    snapshotId: row.snapshot_id,
    ...(row.wakeup_id !== null && row.wakeup_id !== undefined ? { wakeupId: row.wakeup_id } : {}),
    ...(row.analysis_mode !== null && row.analysis_mode !== undefined
      ? { analysisMode: row.analysis_mode }
      : {}),
    ...(row.cutoff_ts !== null && row.cutoff_ts !== undefined ? { cutoffTs: row.cutoff_ts } : {}),
    ...(row.created_by !== null ? { createdBy: row.created_by } : {}),
    createdTs: row.created_ts,
    updatedTs: row.updated_ts,
    ...(row.content_updated_ts !== null && row.content_updated_ts !== undefined
      ? { contentUpdatedTs: row.content_updated_ts }
      : {}),
    ...(row.deactivated_ts !== null && row.deactivated_ts !== undefined
      ? { deactivatedTs: row.deactivated_ts }
      : {}),
    active: row.active === 1,
  });
}

export class OverlayNotFoundError extends Error {
  readonly overlayId: string;

  constructor(overlayId: string) {
    super(`Overlay not found: ${overlayId}`);
    this.name = "OverlayNotFoundError";
    this.overlayId = overlayId;
  }
}

export class BriefingNotFoundError extends Error {
  readonly briefingId: string;

  constructor(briefingId: string) {
    super(`Market briefing not found: ${briefingId}`);
    this.name = "BriefingNotFoundError";
    this.briefingId = briefingId;
  }
}

export class CrossInstrumentBriefingError extends Error {
  readonly briefingId: string;
  readonly existingInstrumentId: string;
  readonly attemptedInstrumentId: string;

  constructor(briefingId: string, existingInstrumentId: string, attemptedInstrumentId: string) {
    super(
      `Cannot reassign market briefing '${briefingId}' from '${existingInstrumentId}' to '${attemptedInstrumentId}'`,
    );
    this.name = "CrossInstrumentBriefingError";
    this.briefingId = briefingId;
    this.existingInstrumentId = existingInstrumentId;
    this.attemptedInstrumentId = attemptedInstrumentId;
  }
}

export class ScriptOverlayProtectedError extends Error {
  readonly overlayId: string;
  readonly pluginId: string | undefined;

  constructor(overlayId: string, pluginId?: string) {
    const pluginHint = pluginId
      ? `disable plugin '${pluginId}' instead`
      : "disable the corresponding plugin instead";
    super(`Cannot deactivate SCRIPT overlay '${overlayId}'; ${pluginHint}`);
    this.name = "ScriptOverlayProtectedError";
    this.overlayId = overlayId;
    this.pluginId = pluginId;
  }
}

export class AlertRuleNotFoundError extends Error {
  readonly alertId: string;

  constructor(alertId: string) {
    super(`Alert rule not found: ${alertId}`);
    this.name = "AlertRuleNotFoundError";
    this.alertId = alertId;
  }
}

export class AlertRuleDeactivatedError extends Error {
  readonly alertId: string;

  constructor(alertId: string) {
    super(`Alert rule '${alertId}' is soft-deactivated and cannot be modified or resumed`);
    this.name = "AlertRuleDeactivatedError";
    this.alertId = alertId;
  }
}

export class WatchlistAlertRuleNotFoundError extends Error {
  readonly watchlistAlertId: string;

  constructor(watchlistAlertId: string) {
    super(`Watchlist alert rule not found: ${watchlistAlertId}`);
    this.name = "WatchlistAlertRuleNotFoundError";
    this.watchlistAlertId = watchlistAlertId;
  }
}

export class WatchlistAlertRuleDeactivatedError extends Error {
  readonly watchlistAlertId: string;

  constructor(watchlistAlertId: string) {
    super(
      `Watchlist alert rule '${watchlistAlertId}' is soft-deactivated and cannot be modified or resumed`,
    );
    this.name = "WatchlistAlertRuleDeactivatedError";
    this.watchlistAlertId = watchlistAlertId;
  }
}

export class CrossSourceMutationError extends Error {
  readonly entityId: string;
  readonly existingSource: OutputSource;
  readonly attemptedSource: OutputSource;

  constructor(entityId: string, existingSource: OutputSource, attemptedSource: OutputSource) {
    super(
      `Cross-source mutation denied on '${entityId}': ${attemptedSource} cannot mutate ${existingSource} item`,
    );
    this.name = "CrossSourceMutationError";
    this.entityId = entityId;
    this.existingSource = existingSource;
    this.attemptedSource = attemptedSource;
  }
}

export class CoreStateStore {
  private readonly db: DatabaseSync;
  private readonly watchlists: WatchlistStore;
  readonly journalMode: string;

  constructor(options: CoreStateStoreOptions = {}) {
    const dbPath = options.dbPath ?? ":memory:";
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    const modeRow = this.db.prepare("PRAGMA journal_mode = WAL").get() as
      | { journal_mode?: string }
      | undefined;
    this.journalMode = modeRow?.journal_mode ?? "memory";
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.initSchema();
    this.watchlists = new WatchlistStore(this.db, (fn) => this.runInTransaction(fn));
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS plugin_configs (
        plugin_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL,
        params_json TEXT NOT NULL,
        updated_ts INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS plugin_instance_configs (
        instance_id TEXT PRIMARY KEY,
        plugin_id TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        params_json TEXT NOT NULL,
        updated_ts INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_plugin_instance_configs_plugin
        ON plugin_instance_configs (plugin_id, instance_id);

      CREATE TABLE IF NOT EXISTS chart_overlays (
        overlay_id TEXT PRIMARY KEY,
        instrument_id TEXT NOT NULL,
        timeframe TEXT,
        kind TEXT NOT NULL,
        source TEXT NOT NULL,
        title TEXT NOT NULL,
        geometry_json TEXT NOT NULL,
        lineage_json TEXT NOT NULL,
        plugin_id TEXT,
        snapshot_id TEXT,
        created_ts INTEGER NOT NULL,
        updated_ts INTEGER NOT NULL,
        active INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_chart_overlays_lookup
        ON chart_overlays (instrument_id, active, source, kind);

      CREATE TABLE IF NOT EXISTS alert_rules (
        alert_id TEXT PRIMARY KEY,
        instrument_id TEXT NOT NULL,
        timeframe TEXT NOT NULL,
        name TEXT NOT NULL,
        condition_json TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'HUMAN',
        status TEXT NOT NULL DEFAULT 'active',
        enabled INTEGER NOT NULL,
        cooldown_ms INTEGER NOT NULL,
        trigger_once INTEGER NOT NULL DEFAULT 0,
        snapshot_id TEXT,
        actor_id TEXT,
        trace_ref TEXT,
        created_ts INTEGER NOT NULL,
        updated_ts INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_alert_rules_instrument
        ON alert_rules (instrument_id, timeframe, enabled);

      CREATE TABLE IF NOT EXISTS alert_triggers (
        trigger_id TEXT PRIMARY KEY,
        alert_id TEXT NOT NULL,
        instrument_id TEXT NOT NULL,
        timeframe TEXT NOT NULL,
        snapshot_id TEXT NOT NULL,
        trigger_price TEXT NOT NULL,
        ts_triggered INTEGER NOT NULL,
        message TEXT NOT NULL,
        overlay_id TEXT,
        plugin_id TEXT,
        trigger_bar_json TEXT,
        prev_close TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_alert_triggers_ts
        ON alert_triggers (ts_triggered DESC);

      CREATE TABLE IF NOT EXISTS watchlist_alert_rules (
        watchlist_alert_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        target_json TEXT NOT NULL,
        timeframe TEXT NOT NULL,
        condition_json TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'HUMAN',
        status TEXT NOT NULL DEFAULT 'active',
        enabled INTEGER NOT NULL,
        per_instrument_cooldown_ms INTEGER NOT NULL,
        batch_window_ms INTEGER NOT NULL,
        rate_limit_window_ms INTEGER NOT NULL,
        max_triggers_per_window INTEGER NOT NULL,
        actor_id TEXT,
        snapshot_id TEXT,
        trace_ref TEXT,
        created_ts INTEGER NOT NULL,
        updated_ts INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_watchlist_alert_rules_status
        ON watchlist_alert_rules (status, enabled);

      CREATE TABLE IF NOT EXISTS watchlist_alert_batches (
        batch_id TEXT PRIMARY KEY,
        watchlist_alert_id TEXT NOT NULL,
        watchlist_alert_name TEXT NOT NULL,
        target_json TEXT NOT NULL,
        timeframe TEXT NOT NULL,
        source TEXT NOT NULL,
        window_started_ts INTEGER NOT NULL,
        window_ended_ts INTEGER NOT NULL,
        hits_json TEXT NOT NULL,
        suppressed_count INTEGER NOT NULL DEFAULT 0,
        summary_message TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_watchlist_alert_batches_ts
        ON watchlist_alert_batches (window_ended_ts DESC, batch_id DESC);

      CREATE TABLE IF NOT EXISTS watchlist_alert_suppressed_carry (
        watchlist_alert_id TEXT PRIMARY KEY,
        suppressed_count INTEGER NOT NULL CHECK (suppressed_count >= 0),
        updated_ts INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pinned_collectors (
        instrument_id TEXT PRIMARY KEY,
        created_ts INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS thesis_observations (
        revision TEXT NOT NULL, bar_ts INTEGER NOT NULL, closed_ts INTEGER NOT NULL,
        available_ts INTEGER NOT NULL, PRIMARY KEY(revision, closed_ts)
      );
      CREATE TABLE IF NOT EXISTS market_briefings (
        briefing_id TEXT PRIMARY KEY,
        instrument_id TEXT NOT NULL,
        timeframe TEXT,
        source TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        key_findings_json TEXT NOT NULL,
        rationale TEXT,
        evidence_refs_json TEXT NOT NULL,
        snapshot_id TEXT NOT NULL,
        wakeup_id TEXT,
        analysis_mode TEXT,
        cutoff_ts INTEGER,
        created_by TEXT,
        created_ts INTEGER NOT NULL,
        updated_ts INTEGER NOT NULL,
        content_updated_ts INTEGER,
        deactivated_ts INTEGER,
        active INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_market_briefings_lookup
        ON market_briefings (instrument_id, active, source, created_ts DESC);

      CREATE TABLE IF NOT EXISTS system_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_ts INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS system_mode_history (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        from_mode TEXT NOT NULL,
        to_mode TEXT NOT NULL,
        reason TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        changed_ts INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_system_mode_history_ts
        ON system_mode_history (changed_ts ASC, seq ASC);

      CREATE TRIGGER IF NOT EXISTS trg_system_mode_history_no_update
      BEFORE UPDATE ON system_mode_history
      BEGIN
        SELECT RAISE(ABORT, 'system_mode_history is append-only: UPDATE is forbidden');
      END;

      CREATE TRIGGER IF NOT EXISTS trg_system_mode_history_no_delete
      BEFORE DELETE ON system_mode_history
      BEGIN
        SELECT RAISE(ABORT, 'system_mode_history is append-only: DELETE is forbidden');
      END;
    `);

    this.ensureAlertRulesColumns();
    this.ensureAlertTriggersColumns();
    this.ensureMarketBriefingsColumns();
    const columns = this.db.prepare("PRAGMA table_info(chart_overlays)").all();
    for (const name of ["lifecycle_json", "history_json"]) {
      if (!columns.some(col => col.name === name)) {
        this.db.exec(`ALTER TABLE chart_overlays ADD COLUMN ${name} TEXT`);
      }
    }
    this.migrateLegacyOutputSources();
  }

  private ensureMarketBriefingsColumns(): void {
    const cols = this.db.prepare("PRAGMA table_info(market_briefings)").all() as Array<{
      name: string;
    }>;
    const colNames = new Set(cols.map((c) => c.name));
    if (!colNames.has("thesis_json")) {
      this.db.exec("ALTER TABLE market_briefings ADD COLUMN thesis_json TEXT;");
    }
    if (!colNames.has("wakeup_id")) {
      this.db.exec("ALTER TABLE market_briefings ADD COLUMN wakeup_id TEXT;");
    }
    if (!colNames.has("analysis_mode")) {
      this.db.exec("ALTER TABLE market_briefings ADD COLUMN analysis_mode TEXT;");
    }
    if (!colNames.has("cutoff_ts")) {
      this.db.exec("ALTER TABLE market_briefings ADD COLUMN cutoff_ts INTEGER;");
    }
    if (!colNames.has("content_updated_ts")) {
      this.db.exec("ALTER TABLE market_briefings ADD COLUMN content_updated_ts INTEGER;");
    }
    if (!colNames.has("deactivated_ts")) {
      this.db.exec("ALTER TABLE market_briefings ADD COLUMN deactivated_ts INTEGER;");
    }
    this.db.exec(
      "UPDATE market_briefings SET content_updated_ts = updated_ts WHERE content_updated_ts IS NULL;",
    );
    this.db.exec(
      "UPDATE market_briefings SET deactivated_ts = updated_ts WHERE active = 0 AND deactivated_ts IS NULL;",
    );
  }

  private ensureAlertRulesColumns(): void {
    const cols = this.db.prepare("PRAGMA table_info(alert_rules)").all() as Array<{
      name: string;
    }>;
    const colNames = new Set(cols.map((c) => c.name));
    if (!colNames.has("source")) {
      this.db.exec("ALTER TABLE alert_rules ADD COLUMN source TEXT NOT NULL DEFAULT 'HUMAN';");
    }
    if (!colNames.has("status")) {
      this.db.exec("ALTER TABLE alert_rules ADD COLUMN status TEXT NOT NULL DEFAULT 'active';");
      this.db.exec(
        "UPDATE alert_rules SET status = CASE WHEN enabled = 1 THEN 'active' ELSE 'deactivated' END;",
      );
    }
    if (!colNames.has("snapshot_id")) {
      this.db.exec("ALTER TABLE alert_rules ADD COLUMN snapshot_id TEXT;");
    }
    if (!colNames.has("actor_id")) {
      this.db.exec("ALTER TABLE alert_rules ADD COLUMN actor_id TEXT;");
    }
    if (!colNames.has("trace_ref")) {
      this.db.exec("ALTER TABLE alert_rules ADD COLUMN trace_ref TEXT;");
    }
    if (!colNames.has("trigger_once")) {
      this.db.exec("ALTER TABLE alert_rules ADD COLUMN trigger_once INTEGER NOT NULL DEFAULT 0;");
    }
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_alert_rules_source_status ON alert_rules (instrument_id, status, source);",
    );
  }

  private migrateLegacyOutputSources(): void {
    this.db.exec(`
      UPDATE chart_overlays SET source = 'SCRIPT' WHERE source = 'DETERMINISTIC';
      UPDATE chart_overlays SET source = 'AI' WHERE source IN ('AGENT', 'CO_PILOT');
      UPDATE market_briefings SET source = 'SCRIPT' WHERE source = 'DETERMINISTIC';
      UPDATE market_briefings SET source = 'AI' WHERE source IN ('AGENT', 'CO_PILOT');
    `);

    const lineageRows = this.db
      .prepare("SELECT overlay_id, lineage_json FROM chart_overlays WHERE lineage_json != '[]'")
      .all() as Array<{ overlay_id: string; lineage_json: string }>;
    if (lineageRows.length > 0) {
      const updateStmt = this.db.prepare(
        "UPDATE chart_overlays SET lineage_json = ? WHERE overlay_id = ?",
      );
      for (const row of lineageRows) {
        const parsed = JSON.parse(row.lineage_json) as unknown;
        const normalized = normalizeLineageEntries(parsed);
        const nextJson = JSON.stringify(normalized);
        if (nextJson !== row.lineage_json) {
          updateStmt.run(nextJson, row.overlay_id);
        }
      }
    }

    const alertCols = this.db.prepare("PRAGMA table_info(alert_rules)").all() as Array<{
      name: string;
    }>;
    if (alertCols.some((c) => c.name === "source")) {
      this.db.exec(`
        UPDATE alert_rules SET source = 'SCRIPT' WHERE source = 'DETERMINISTIC';
        UPDATE alert_rules SET source = 'AI' WHERE source IN ('AGENT', 'CO_PILOT');
      `);
    }
  }

  private ensureAlertTriggersColumns(): void {
    const cols = this.db.prepare("PRAGMA table_info(alert_triggers)").all() as Array<{
      name: string;
    }>;
    const colNames = new Set(cols.map((c) => c.name));
    if (!colNames.has("trigger_bar_json")) {
      this.db.exec("ALTER TABLE alert_triggers ADD COLUMN trigger_bar_json TEXT;");
    }
    if (!colNames.has("prev_close")) {
      this.db.exec("ALTER TABLE alert_triggers ADD COLUMN prev_close TEXT;");
    }
  }

  close(): void {
    this.db.close();
  }

  private runInTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listPluginConfigs(): readonly PluginConfig[] {
    const singleRows = this.db
      .prepare(
        "SELECT plugin_id, enabled, params_json, updated_ts FROM plugin_configs ORDER BY plugin_id ASC",
      )
      .all() as Array<{
      plugin_id: string;
      enabled: number;
      params_json: string;
      updated_ts: number;
    }>;

    const singles = singleRows.map((row) =>
      PluginConfigSchema.parse({
        pluginId: row.plugin_id,
        enabled: row.enabled === 1,
        params: JSON.parse(row.params_json),
        updatedTs: row.updated_ts,
      }),
    );

    const instances = this.listPluginInstanceConfigs();
    return [...singles, ...instances].sort((a, b) => {
      if (a.pluginId !== b.pluginId) {
        return a.pluginId < b.pluginId ? -1 : 1;
      }
      const ia = a.instanceId ?? "";
      const ib = b.instanceId ?? "";
      return ia < ib ? -1 : ia > ib ? 1 : 0;
    });
  }

  listPluginInstanceConfigs(pluginId?: string): readonly PluginConfig[] {
    const rows = (
      pluginId !== undefined
        ? this.db
            .prepare(
              "SELECT instance_id, plugin_id, enabled, params_json, updated_ts FROM plugin_instance_configs WHERE plugin_id = ? ORDER BY instance_id ASC",
            )
            .all(pluginId)
        : this.db
            .prepare(
              "SELECT instance_id, plugin_id, enabled, params_json, updated_ts FROM plugin_instance_configs ORDER BY plugin_id ASC, instance_id ASC",
            )
            .all()
    ) as Array<{
      instance_id: string;
      plugin_id: string;
      enabled: number;
      params_json: string;
      updated_ts: number;
    }>;

    return rows.map((row) =>
      PluginConfigSchema.parse({
        pluginId: row.plugin_id,
        instanceId: row.instance_id,
        enabled: row.enabled === 1,
        params: JSON.parse(row.params_json),
        updatedTs: row.updated_ts,
      }),
    );
  }

  getPluginInstanceConfig(instanceId: string): PluginConfig | null {
    const row = this.db
      .prepare(
        "SELECT instance_id, plugin_id, enabled, params_json, updated_ts FROM plugin_instance_configs WHERE instance_id = ?",
      )
      .get(instanceId) as
      | {
          instance_id: string;
          plugin_id: string;
          enabled: number;
          params_json: string;
          updated_ts: number;
        }
      | undefined;

    if (!row) return null;
    return PluginConfigSchema.parse({
      pluginId: row.plugin_id,
      instanceId: row.instance_id,
      enabled: row.enabled === 1,
      params: JSON.parse(row.params_json),
      updatedTs: row.updated_ts,
    });
  }

  getPluginConfig(pluginId: string): PluginConfig | null {
    const row = this.db
      .prepare(
        "SELECT plugin_id, enabled, params_json, updated_ts FROM plugin_configs WHERE plugin_id = ?",
      )
      .get(pluginId) as
      | {
          plugin_id: string;
          enabled: number;
          params_json: string;
          updated_ts: number;
        }
      | undefined;

    if (!row) return null;
    return PluginConfigSchema.parse({
      pluginId: row.plugin_id,
      enabled: row.enabled === 1,
      params: JSON.parse(row.params_json),
      updatedTs: row.updated_ts,
    });
  }

  setPluginConfig(config: PluginConfig): void {
    const parsed = PluginConfigSchema.parse(config);
    if (parsed.instanceId !== undefined) {
      this.db
        .prepare(
          `INSERT INTO plugin_instance_configs (instance_id, plugin_id, enabled, params_json, updated_ts)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(instance_id) DO UPDATE SET
             plugin_id = excluded.plugin_id,
             enabled = excluded.enabled,
             params_json = excluded.params_json,
             updated_ts = excluded.updated_ts`,
        )
        .run(
          parsed.instanceId,
          parsed.pluginId,
          parsed.enabled ? 1 : 0,
          JSON.stringify(parsed.params),
          parsed.updatedTs,
        );
      return;
    }

    this.db
      .prepare(
        `INSERT INTO plugin_configs (plugin_id, enabled, params_json, updated_ts)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(plugin_id) DO UPDATE SET
           enabled = excluded.enabled,
           params_json = excluded.params_json,
           updated_ts = excluded.updated_ts`,
      )
      .run(
        parsed.pluginId,
        parsed.enabled ? 1 : 0,
        JSON.stringify(parsed.params),
        parsed.updatedTs,
      );
  }

  deletePluginInstanceConfig(instanceId: string): void {
    this.db
      .prepare("DELETE FROM plugin_instance_configs WHERE instance_id = ?")
      .run(instanceId);
  }

  getOverlay(overlayId: string): ChartOverlay | null {
    const row = this.db
      .prepare("SELECT * FROM chart_overlays WHERE overlay_id = ?")
      .get(overlayId) as OverlayRow | undefined;
    return row ? rowToOverlay(row) : null;
  }

  getSupersededParentIds(instrumentId: string): Set<string> {
    const rows = this.db
      .prepare(
        "SELECT lineage_json FROM chart_overlays WHERE instrument_id = ? AND source = 'HUMAN' AND active = 1",
      )
      .all(instrumentId) as Array<{ lineage_json: string }>;
    const parentIds = new Set<string>();
    for (const row of rows) {
      const lineage = JSON.parse(row.lineage_json) as OverlayLineage[];
      for (const entry of lineage) {
        parentIds.add(entry.parentOverlayId);
      }
    }
    return parentIds;
  }

  listOverlays(
    instrumentId: string,
    timeframe?: Timeframe,
    filter: OverlayListFilter = {},
  ): readonly ChartOverlay[] {
    const conditions: string[] = ["instrument_id = ?"];
    const params: Array<string | number> = [instrumentId];

    if (timeframe !== undefined) {
      conditions.push("(timeframe = ? OR timeframe IS NULL OR source IN ('HUMAN', 'AI'))");
      params.push(timeframe);
    }

    if (!filter.includeInactive) {
      conditions.push("active = 1");
    }

    const sources = filter.outputSources;
    if (sources && sources.length > 0) {
      const placeholders = sources.map(() => "?").join(", ");
      conditions.push(`source IN (${placeholders})`);
      params.push(...sources);
    }

    if (filter.kinds && filter.kinds.length > 0) {
      const placeholders = filter.kinds.map(() => "?").join(", ");
      conditions.push(`kind IN (${placeholders})`);
      params.push(...filter.kinds);
    }

    const sql = `SELECT * FROM chart_overlays WHERE ${conditions.join(" AND ")} ORDER BY created_ts ASC, overlay_id ASC`;
    const rows = this.db.prepare(sql).all(...params) as unknown as OverlayRow[];
    return rows.map(rowToOverlay);
  }

  // History is derived from persisted state, never accepted from the client.
  private saveRevision(next: ChartOverlay, previous: ChartOverlay | null, reason?: string): ChartOverlay {
    const { history: _ignored, ...data } = next;
    const overlay: ChartOverlay = data;
    // Legacy undo sends the original active row without lifecycle metadata.
    if (previous?.active || !next.active) overlay.lifecycle ??= previous?.lifecycle;
    if (!overlay.active && previous?.active && overlay.lifecycle?.status !== "invalid") {
      overlay.lifecycle = {
        ...previous.lifecycle,
        status: "invalid", purposes: [], reason: reason ?? "已停用",
      };
    }
    if (overlay.lifecycle) {
      overlay.active = overlay.lifecycle.status !== "invalid";
    } else {
      delete overlay.lifecycle;
    }
    if (previous) {
      const { title, geometry, lifecycle, active, updatedTs, snapshotId, timeframe } = previous;
      const changed = timeframe !== overlay.timeframe || active !== overlay.active || title !== overlay.title ||
        JSON.stringify(geometry) !== JSON.stringify(overlay.geometry) ||
        JSON.stringify(lifecycle) !== JSON.stringify(overlay.lifecycle);
      if (changed) {
        overlay.history = [...(previous.history ?? []), {
          title, geometry, active, updatedTs, timeframe, ...(lifecycle && { lifecycle }), ...(snapshotId && { snapshotId }),
        }];
      } else if (previous.history) overlay.history = previous.history;
    }
    this.writeOverlayRow(overlay);
    return overlay;
  }

  private insertOverlayRow(overlay: ChartOverlay): void {
    this.db
      .prepare(
        `INSERT INTO chart_overlays (
           overlay_id, instrument_id, timeframe, kind, source, title,
           geometry_json, lineage_json, plugin_id, snapshot_id,
           created_ts, updated_ts, active, lifecycle_json, history_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        overlay.overlayId,
        overlay.instrumentId,
        overlay.timeframe ?? null,
        overlay.kind,
        overlay.source,
        overlay.title,
        JSON.stringify(overlay.geometry),
        JSON.stringify(overlay.lineage),
        overlay.pluginId ?? null,
        overlay.snapshotId ?? null,
        overlay.createdTs,
        overlay.updatedTs,
        overlay.active ? 1 : 0,
        overlay.lifecycle ? JSON.stringify(overlay.lifecycle) : null,
        overlay.history ? JSON.stringify(overlay.history) : null,
      );
  }

  private writeOverlayRow(overlay: ChartOverlay): void {
    this.db
      .prepare(
        `INSERT INTO chart_overlays (
           overlay_id, instrument_id, timeframe, kind, source, title,
           geometry_json, lineage_json, plugin_id, snapshot_id,
           created_ts, updated_ts, active, lifecycle_json, history_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(overlay_id) DO UPDATE SET
           instrument_id = excluded.instrument_id,
           timeframe = excluded.timeframe,
           kind = excluded.kind,
           source = excluded.source,
           title = excluded.title,
           geometry_json = excluded.geometry_json,
           lineage_json = excluded.lineage_json,
           lifecycle_json = excluded.lifecycle_json,
           history_json = excluded.history_json,
           plugin_id = excluded.plugin_id,
           snapshot_id = excluded.snapshot_id,
           updated_ts = excluded.updated_ts,
           active = excluded.active`,
      )
      .run(
        overlay.overlayId,
        overlay.instrumentId,
        overlay.timeframe ?? null,
        overlay.kind,
        overlay.source,
        overlay.title,
        JSON.stringify(overlay.geometry),
        JSON.stringify(overlay.lineage),
        overlay.pluginId ?? null,
        overlay.snapshotId ?? null,
        overlay.createdTs,
        overlay.updatedTs,
        overlay.active ? 1 : 0,
        overlay.lifecycle ? JSON.stringify(overlay.lifecycle) : null,
        overlay.history ? JSON.stringify(overlay.history) : null,
      );
  }

  syncScriptOverlays(
    instrumentId: string,
    timeframe: Timeframe,
    pluginId: string,
    projected: readonly ChartOverlay[],
    updatedTs: number,
    persist: boolean,
  ): readonly ChartOverlay[] {
    return this.runInTransaction(() => {
      const supersededIds = this.getSupersededParentIds(instrumentId);
      const visibleProjected: ChartOverlay[] = [];
      const activeIds = new Set<string>();

      for (const candidate of projected) {
        if (supersededIds.has(candidate.overlayId)) {
          continue;
        }
        const existing = this.getOverlay(candidate.overlayId);
        if (existing && existing.source !== "SCRIPT") {
          continue;
        }
        const resolved = ChartOverlaySchema.parse({
          ...candidate,
          createdTs: existing?.createdTs ?? candidate.createdTs,
          lineage: existing?.lineage ?? candidate.lineage,
        });
        let saved = resolved;
        if (resolved.lifecycle) resolved.active = resolved.lifecycle.status !== "invalid";
        if (persist) {
          if (resolved.lifecycle || existing?.lifecycle) saved = this.saveRevision(resolved, existing);
          else this.writeOverlayRow(resolved);
        }
        if (saved.active) visibleProjected.push(saved);
        activeIds.add(saved.overlayId);
      }

      if (persist) {
        const protectedIds = new Set<string>(supersededIds);
        const allHumanLineageRows = this.db
          .prepare(
            "SELECT lineage_json FROM chart_overlays WHERE instrument_id = ? AND source = 'HUMAN' AND lineage_json != '[]'",
          )
          .all(instrumentId) as Array<{ lineage_json: string }>;
        for (const row of allHumanLineageRows) {
          try {
            const lineage = JSON.parse(row.lineage_json) as OverlayLineage[];
            for (const entry of lineage) {
              protectedIds.add(entry.parentOverlayId);
            }
          } catch {
            // Ignore malformed lineage JSON
          }
        }
        const triggerRows = this.db
          .prepare(
            "SELECT DISTINCT overlay_id FROM alert_triggers WHERE instrument_id = ? AND overlay_id IS NOT NULL",
          )
          .all(instrumentId) as Array<{ overlay_id: string }>;
        for (const row of triggerRows) {
          protectedIds.add(row.overlay_id);
        }
        const alertRuleRows = this.db
          .prepare("SELECT condition_json FROM alert_rules WHERE instrument_id = ?")
          .all(instrumentId) as Array<{ condition_json: string }>;
        for (const row of alertRuleRows) {
          try {
            const parsedCondition = JSON.parse(row.condition_json) as {
              readonly kind?: unknown;
              readonly overlayId?: unknown;
            };
            if (
              parsedCondition?.kind === "overlay_touch" &&
              typeof parsedCondition.overlayId === "string"
            ) {
              protectedIds.add(parsedCondition.overlayId);
            }
          } catch {
            // Ignore malformed condition JSON
          }
        }

        const existingScriptRows = this.db
          .prepare(
            `SELECT overlay_id, active, lifecycle_json FROM chart_overlays
             WHERE instrument_id = ? AND timeframe = ? AND plugin_id = ? AND source = 'SCRIPT'`,
          )
          .all(instrumentId, timeframe, pluginId) as Array<{
          overlay_id: string;
          active: number;
          lifecycle_json: string | null;
        }>;

        const deactivateStmt = this.db.prepare(
          "UPDATE chart_overlays SET active = 0, updated_ts = ? WHERE overlay_id = ?",
        );
        const deleteStmt = this.db.prepare("DELETE FROM chart_overlays WHERE overlay_id = ?");

        for (const row of existingScriptRows) {
          if (activeIds.has(row.overlay_id)) {
            continue;
          }
          if (row.lifecycle_json) {
            if (row.active) this.retireScriptOverlay(row.overlay_id, updatedTs);
          } else if (protectedIds.has(row.overlay_id)) {
            if (row.active === 1) {
              deactivateStmt.run(updatedTs, row.overlay_id);
            }
          } else {
            deleteStmt.run(row.overlay_id);
          }
        }
      }

      return visibleProjected;
    });
  }

  listActiveScriptOverlayPluginIds(instrumentId: string, timeframe: Timeframe): ReadonlySet<string> {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT plugin_id FROM chart_overlays
         WHERE instrument_id = ? AND timeframe = ? AND source = 'SCRIPT' AND active = 1 AND plugin_id IS NOT NULL`,
      )
      .all(instrumentId, timeframe) as Array<{ plugin_id: string }>;
    return new Set(rows.map((r) => r.plugin_id));
  }

  private retireScriptOverlay(overlayId: string, updatedTs: number): void {
    const previous = this.getOverlay(overlayId);
    if (previous?.source === "SCRIPT" && previous.active) {
      this.saveRevision({ ...previous, active: false, updatedTs }, previous, "插件停止输出");
    }
  }

  private retirePluginRows(pluginId: string, updatedTs: number, instrumentId?: string, timeframe?: Timeframe): void {
    const scope = instrumentId && timeframe ? " AND instrument_id = ? AND timeframe = ?" : "";
    const params = instrumentId && timeframe ? [pluginId, instrumentId, timeframe] : [pluginId];
    const where = "plugin_id = ? AND source = 'SCRIPT' AND active = 1" + scope;
    const managed = this.db.prepare(
      `SELECT overlay_id FROM chart_overlays WHERE ${where} AND lifecycle_json IS NOT NULL`,
    ).all(...params);
    for (const row of managed) this.retireScriptOverlay(String(row.overlay_id), updatedTs);
    this.db.prepare(`UPDATE chart_overlays SET active = 0, updated_ts = ? WHERE ${where}`)
      .run(updatedTs, ...params);
  }

  deactivatePluginOverlays(instrumentId: string, timeframe: Timeframe, pluginId: string, updatedTs: number): void {
    this.retirePluginRows(pluginId, updatedTs, instrumentId, timeframe);
  }

  deactivateAllOverlaysForPlugin(pluginId: string, updatedTs: number): void {
    this.retirePluginRows(pluginId, updatedTs);
  }

  deletePluginConfig(pluginId: string): void {
    this.db.prepare("DELETE FROM plugin_configs WHERE plugin_id = ?").run(pluginId);
    this.db.prepare("DELETE FROM plugin_instance_configs WHERE plugin_id = ?").run(pluginId);
  }

  editOverlayAsHuman(targetOverlayId: string, patch: HumanOverlayEditPatch): ChartOverlay {
    return this.runInTransaction(() => {
      const existing = this.getOverlay(targetOverlayId);
      if (!existing) {
        throw new OverlayNotFoundError(targetOverlayId);
      }

      if (existing.source === "HUMAN") {
        const updated = ChartOverlaySchema.parse({
          ...existing,
          title: patch.title ?? existing.title,
          geometry: patch.geometry ?? existing.geometry,
          updatedTs: patch.editedTs,
          active: true,
        });
        return this.saveRevision(updated, existing);
      }

      return this.editOverlayAsHumanInternal(existing, patch);
    });
  }

  upsertOverlay(overlay: ChartOverlay, editedBy = "human"): ChartOverlay {
    const parsed = ChartOverlaySchema.parse(overlay);
    return this.runInTransaction(() => {
      const existing = this.getOverlay(parsed.overlayId);

      if (existing && existing.source !== "HUMAN" && parsed.source === "HUMAN") {
        return this.editOverlayAsHumanInternal(existing, {
          title: parsed.title,
          geometry: parsed.geometry,
          editedBy,
          editedTs: parsed.updatedTs,
        });
      }

      if (existing && existing.source !== parsed.source) {
        throw new CrossSourceMutationError(parsed.overlayId, existing.source, parsed.source);
      }

      const lineageChanged =
        !existing ||
        existing.source !== parsed.source ||
        JSON.stringify(existing.lineage) !== JSON.stringify(parsed.lineage);
      if (lineageChanged) {
        for (const link of parsed.lineage) {
          const parent = this.getOverlay(link.parentOverlayId);
          if (parent && parent.source !== parsed.source) {
            throw new CrossSourceMutationError(parent.overlayId, parent.source, parsed.source);
          }
        }
      }

      const toWrite = existing
        ? ChartOverlaySchema.parse({
            ...parsed,
            createdTs: existing.createdTs,
            updatedTs: Math.max(existing.updatedTs + 1, parsed.updatedTs),
          })
        : parsed;
      return this.saveRevision(toWrite, existing);
    });
  }

  /**
   * Soft-deactivates a non-SCRIPT overlay while preserving its row and lineage.
   */
  deactivateOverlay(
    overlayId: string,
    updatedTs: number,
    allowedSources?: readonly OutputSource[],
    reason?: string,
  ): ChartOverlay {
    return this.runInTransaction(() => {
      const existing = this.getOverlay(overlayId);
      if (!existing) {
        throw new OverlayNotFoundError(overlayId);
      }
      if (existing.source === "SCRIPT") {
        throw new ScriptOverlayProtectedError(overlayId, existing.pluginId);
      }
      if (allowedSources && !allowedSources.includes(existing.source)) {
        throw new CrossSourceMutationError(
          overlayId,
          existing.source,
          allowedSources[0] ?? "AI",
        );
      }
      if (!existing.active) {
        return existing;
      }
      const deactivated = ChartOverlaySchema.parse({
        ...existing,
        updatedTs,
        active: false,
      });
      return this.saveRevision(deactivated, existing, reason);
    });
  }

  getBriefing(briefingId: string): MarketBriefing | null {
    const row = this.db
      .prepare("SELECT * FROM market_briefings WHERE briefing_id = ?")
      .get(briefingId) as BriefingRow | undefined;
    return row ? rowToBriefing(row) : null;
  }

  // Fetch only live AI theses with a price rule, never deserialize unrelated chart history per tick.
  priceTheses(instrumentId?: string): (ChartOverlay | MarketBriefing)[] {
    const scope = instrumentId ? "instrument_id = ? AND " : "";
    const args = instrumentId ? [instrumentId] : [];
    const rows = (table: string, column: string) => this.db.prepare(
      `SELECT * FROM ${table} WHERE ${scope}source = 'AI' AND active = 1 AND json_extract(${column}, '$.invalidation') IS NOT NULL`,
    ).all(...args);
    return [
      ...(rows("chart_overlays", "lifecycle_json") as unknown as OverlayRow[]).map(rowToOverlay),
      ...(rows("market_briefings", "thesis_json") as unknown as BriefingRow[]).map(rowToBriefing),
    ];
  }

  recordBreach(revision: string, barTs: number, closeTs: number, availableTs: number): void {
    this.db.prepare(`INSERT INTO thesis_observations VALUES (?, ?, ?, ?)
      ON CONFLICT(revision,closed_ts) DO UPDATE SET available_ts = MIN(available_ts,excluded.available_ts)`)
      .run(revision, barTs, closeTs, availableTs);
  }

  breaches(revision: string) {
    const rows = this.db.prepare(`SELECT bar_ts AS barTs, closed_ts AS closeTs, available_ts AS availableTs
      FROM thesis_observations WHERE revision = ? ORDER BY closed_ts`).all(revision) as unknown as
      { barTs: number; closeTs: number; availableTs: number }[];
    let earliest = Infinity;
    return rows.filter(row => {
      if (row.availableTs >= earliest) return false;
      earliest = row.availableTs;
      return true;
    });
  }

  listBriefings(filter: BriefingListFilter = {}): readonly MarketBriefing[] {
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (filter.instrumentId !== undefined) {
      conditions.push("instrument_id = ?");
      params.push(filter.instrumentId);
    }
    if (filter.timeframe !== undefined) {
      conditions.push("(timeframe = ? OR timeframe IS NULL)");
      params.push(filter.timeframe);
    }
    if (!filter.includeInactive) {
      conditions.push("active = 1");
    }
    if (filter.outputSources && filter.outputSources.length > 0) {
      const placeholders = filter.outputSources.map(() => "?").join(", ");
      conditions.push(`source IN (${placeholders})`);
      params.push(...filter.outputSources);
    }

    const limit = filter.limit ?? 200;
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError(`Briefing query limit must be a positive integer, got: ${limit}`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const sql = `SELECT * FROM market_briefings ${where} ORDER BY created_ts DESC, briefing_id DESC LIMIT ?`;
    params.push(limit);
    const rows = this.db.prepare(sql).all(...params) as unknown as BriefingRow[];
    return rows.map(rowToBriefing);
  }

  private writeBriefingRow(briefing: MarketBriefing): void {
    this.db
      .prepare(
        `INSERT INTO market_briefings (
           briefing_id, instrument_id, timeframe, source, title, summary,
           key_findings_json, rationale, evidence_refs_json, snapshot_id,
           wakeup_id, analysis_mode, cutoff_ts,
           created_by, created_ts, updated_ts, content_updated_ts, deactivated_ts, active, thesis_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(briefing_id) DO UPDATE SET
           thesis_json = excluded.thesis_json,
           instrument_id = excluded.instrument_id,
           timeframe = excluded.timeframe,
           source = excluded.source,
           title = excluded.title,
           summary = excluded.summary,
           key_findings_json = excluded.key_findings_json,
           rationale = excluded.rationale,
           evidence_refs_json = excluded.evidence_refs_json,
           snapshot_id = excluded.snapshot_id,
           wakeup_id = excluded.wakeup_id,
           analysis_mode = excluded.analysis_mode,
           cutoff_ts = excluded.cutoff_ts,
           created_by = excluded.created_by,
           updated_ts = excluded.updated_ts,
           content_updated_ts = excluded.content_updated_ts,
           deactivated_ts = excluded.deactivated_ts,
           active = excluded.active`,
      )
      .run(
        briefing.briefingId,
        briefing.instrumentId,
        briefing.timeframe ?? null,
        briefing.source,
        briefing.title,
        briefing.summary,
        JSON.stringify(briefing.keyFindings),
        briefing.rationale ?? null,
        JSON.stringify(briefing.evidenceRefs),
        briefing.snapshotId,
        briefing.wakeupId ?? null,
        briefing.analysisMode ?? null,
        briefing.cutoffTs ?? null,
        briefing.createdBy ?? null,
        briefing.createdTs,
        briefing.updatedTs,
        briefing.contentUpdatedTs ?? briefing.updatedTs,
        briefing.deactivatedTs ?? null,
        briefing.active ? 1 : 0,
        JSON.stringify({ invalidation: briefing.invalidation, validUntilTs: briefing.validUntilTs, inheritedOverlay: briefing.inheritedOverlay }),
      );
  }

  upsertBriefing(briefing: MarketBriefing): MarketBriefing {
    const parsed = MarketBriefingSchema.parse(briefing);
    return this.runInTransaction(() => {
      const existing = this.getBriefing(parsed.briefingId);
      if (existing && existing.source !== parsed.source) {
        throw new CrossSourceMutationError(parsed.briefingId, existing.source, parsed.source);
      }
      if (existing && existing.instrumentId !== parsed.instrumentId) {
        throw new CrossInstrumentBriefingError(
          parsed.briefingId,
          existing.instrumentId,
          parsed.instrumentId,
        );
      }
      const { deactivatedTs: _dropDeactivatedTs, ...parsedRest } = parsed;
      const contentUpdatedTs = parsed.contentUpdatedTs ?? parsed.updatedTs;
      const toWrite = MarketBriefingSchema.parse({
        ...parsedRest,
        createdTs: existing ? existing.createdTs : parsed.createdTs,
        contentUpdatedTs,
        ...(parsed.active
          ? {}
          : { deactivatedTs: parsed.deactivatedTs ?? parsed.updatedTs }),
      });
      this.writeBriefingRow(toWrite);
      return toWrite;
    });
  }

  deactivateBriefing(
    briefingId: string,
    updatedTs: number,
    allowedSources?: readonly OutputSource[],
  ): MarketBriefing {
    return this.runInTransaction(() => {
      const existing = this.getBriefing(briefingId);
      if (!existing) {
        throw new BriefingNotFoundError(briefingId);
      }
      if (existing.source === "SCRIPT") {
        throw new CrossSourceMutationError(briefingId, "SCRIPT", allowedSources?.[0] ?? "HUMAN");
      }
      if (allowedSources && !allowedSources.includes(existing.source)) {
        throw new CrossSourceMutationError(
          briefingId,
          existing.source,
          allowedSources[0] ?? "AI",
        );
      }
      if (!existing.active) {
        return existing;
      }
      const deactivated = MarketBriefingSchema.parse({
        ...existing,
        contentUpdatedTs: existing.contentUpdatedTs ?? existing.updatedTs,
        updatedTs,
        deactivatedTs: updatedTs,
        active: false,
      });
      this.writeBriefingRow(deactivated);
      return deactivated;
    });
  }

  deactivateAiOutputs(
    updatedTs: number,
    instrumentId?: string,
  ): {
    readonly overlays: readonly ChartOverlay[];
    readonly briefings: readonly MarketBriefing[];
  } {
    return this.runInTransaction(() => {
      const overlayRows = (
        instrumentId !== undefined
          ? this.db
              .prepare(
                "SELECT * FROM chart_overlays WHERE source = 'AI' AND active = 1 AND instrument_id = ?",
              )
              .all(instrumentId)
          : this.db.prepare("SELECT * FROM chart_overlays WHERE source = 'AI' AND active = 1").all()
      ) as unknown as OverlayRow[];

      const deactivatedOverlays = overlayRows.map((row) => {
        const parsed = rowToOverlay(row);
        const next = ChartOverlaySchema.parse({
          ...parsed,
          active: false,
          updatedTs,
        });
        return this.saveRevision(next, parsed, "批量清理 AI 标记");
      });

      const briefingRows = (
        instrumentId !== undefined
          ? this.db
              .prepare(
                "SELECT * FROM market_briefings WHERE source = 'AI' AND active = 1 AND instrument_id = ?",
              )
              .all(instrumentId)
          : this.db
              .prepare("SELECT * FROM market_briefings WHERE source = 'AI' AND active = 1")
              .all()
      ) as unknown as BriefingRow[];

      const deactivatedBriefings = briefingRows.map((row) => {
        const parsed = rowToBriefing(row);
        const next = MarketBriefingSchema.parse({
          ...parsed,
          contentUpdatedTs: parsed.contentUpdatedTs ?? parsed.updatedTs,
          active: false,
          updatedTs,
          deactivatedTs: updatedTs,
        });
        this.writeBriefingRow(next);
        return next;
      });

      return {
        overlays: deactivatedOverlays,
        briefings: deactivatedBriefings,
      };
    });
  }

  private editOverlayAsHumanInternal(
    existing: ChartOverlay,
    patch: HumanOverlayEditPatch,
  ): ChartOverlay {
    // ADR-0009: non-HUMAN originals (SCRIPT / AI) remain active and untouched;
    // human edits always fork as a pure INSERT with a fresh server-generated ID.
    const rootOverlayId = existing.lineage[0]?.rootOverlayId ?? existing.overlayId;
    const { history: _ignoredHistory, ...base } = existing;
    const nextOverlay = ChartOverlaySchema.parse({
      ...base,
      overlayId: `ov-human-${randomUUID()}`,
      source: "HUMAN",
      title: patch.title ?? existing.title,
      geometry: patch.geometry ?? existing.geometry,
      lineage: [
        ...existing.lineage,
        {
          parentOverlayId: existing.overlayId,
          rootOverlayId,
          previousSource: existing.source,
          editedBy: patch.editedBy,
          editedTs: patch.editedTs,
        },
      ],
      createdTs: patch.editedTs,
      updatedTs: patch.editedTs,
      active: true,
    });
    this.insertOverlayRow(nextOverlay);
    return nextOverlay;
  }

  getAlertRule(alertId: string): AlertRule | null {
    const row = this.db
      .prepare("SELECT * FROM alert_rules WHERE alert_id = ?")
      .get(alertId) as AlertRuleRow | undefined;
    return row ? rowToAlertRule(row) : null;
  }

  listAlertRules(instrumentId?: string, filter: AlertRuleListFilter = {}): readonly AlertRule[] {
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (instrumentId !== undefined) {
      conditions.push("instrument_id = ?");
      params.push(instrumentId);
    }

    if (filter.statuses && filter.statuses.length > 0) {
      const placeholders = filter.statuses.map(() => "?").join(", ");
      conditions.push(`status IN (${placeholders})`);
      params.push(...filter.statuses);
    } else if (!filter.includeDeactivated) {
      conditions.push("status != 'deactivated'");
    }

    if (filter.outputSources && filter.outputSources.length > 0) {
      const placeholders = filter.outputSources.map(() => "?").join(", ");
      conditions.push(`source IN (${placeholders})`);
      params.push(...filter.outputSources);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const sql = `SELECT * FROM alert_rules ${where} ORDER BY created_ts ASC, alert_id ASC`;
    const rows = this.db.prepare(sql).all(...params) as unknown as AlertRuleRow[];
    return rows.map(rowToAlertRule);
  }

  private writeAlertRuleRow(rule: AlertRule, source: OutputSource, status: AlertRuleStatus): void {
    this.db
      .prepare(
        `INSERT INTO alert_rules (
           alert_id, instrument_id, timeframe, name, condition_json,
           source, status, enabled, cooldown_ms, trigger_once, snapshot_id, actor_id, trace_ref,
           created_ts, updated_ts
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(alert_id) DO UPDATE SET
           instrument_id = excluded.instrument_id,
           timeframe = excluded.timeframe,
           name = excluded.name,
           condition_json = excluded.condition_json,
           source = excluded.source,
           status = excluded.status,
           enabled = excluded.enabled,
           cooldown_ms = excluded.cooldown_ms,
           trigger_once = excluded.trigger_once,
           snapshot_id = excluded.snapshot_id,
           actor_id = excluded.actor_id,
           trace_ref = excluded.trace_ref,
           updated_ts = excluded.updated_ts`,
      )
      .run(
        rule.alertId,
        rule.instrumentId,
        rule.timeframe,
        rule.name,
        JSON.stringify(rule.condition),
        source,
        status,
        status === "active" ? 1 : 0,
        rule.cooldownMs,
        rule.triggerOnce === true ? 1 : 0,
        rule.snapshotId ?? null,
        rule.actorId ?? null,
        rule.traceRef ?? null,
        rule.createdTs,
        rule.updatedTs,
      );
  }

  upsertAlertRule(rule: AlertRule): AlertRule {
    const parsed = AlertRuleSchema.parse(rule);
    return this.runInTransaction(() => {
      const existing = this.getAlertRule(parsed.alertId);
      const resolvedSource = resolveAlertSource(parsed);
      if (existing) {
        const existingSource = resolveAlertSource(existing);
        if (existingSource !== resolvedSource) {
          throw new CrossSourceMutationError(parsed.alertId, existingSource, resolvedSource);
        }
        if (resolveAlertStatus(existing) === "deactivated") {
          throw new AlertRuleDeactivatedError(parsed.alertId);
        }
      }
      const resolvedStatus = resolveAlertStatus(parsed);
      const resolvedEnabled = resolvedStatus === "active";
      const resolvedTriggerOnce =
        parsed.triggerOnce !== undefined
          ? parsed.triggerOnce
          : existing?.triggerOnce === true;
      const { triggerOnce: _ignoredTriggerOnce, ...parsedBase } = parsed;
      const nextUpdatedTs = existing
        ? Math.max(existing.updatedTs + 1, parsed.updatedTs)
        : parsed.updatedTs;
      const toWrite = AlertRuleSchema.parse({
        ...parsedBase,
        source: resolvedSource,
        status: resolvedStatus,
        enabled: resolvedEnabled,
        ...(resolvedTriggerOnce ? { triggerOnce: true } : {}),
        createdTs: existing?.createdTs ?? parsed.createdTs,
        updatedTs: nextUpdatedTs,
        ...(parsed.snapshotId !== undefined
          ? { snapshotId: parsed.snapshotId }
          : existing?.snapshotId !== undefined
            ? { snapshotId: existing.snapshotId }
            : {}),
        ...(parsed.actorId !== undefined
          ? { actorId: parsed.actorId }
          : existing?.actorId !== undefined
            ? { actorId: existing.actorId }
            : {}),
        ...(parsed.traceRef !== undefined
          ? { traceRef: parsed.traceRef }
          : existing?.traceRef !== undefined
            ? { traceRef: existing.traceRef }
            : {}),
      });
      this.writeAlertRuleRow(toWrite, resolvedSource, resolvedStatus);
      return toWrite;
    });
  }

  setAlertRuleStatus(
    alertId: string,
    nextStatus: AlertRuleStatus,
    updatedTs: number,
    allowedSources?: readonly OutputSource[],
  ): AlertRule {
    return this.runInTransaction(() => {
      const existing = this.getAlertRule(alertId);
      if (!existing) {
        throw new AlertRuleNotFoundError(alertId);
      }
      const existingSource = resolveAlertSource(existing);
      if (allowedSources && !allowedSources.includes(existingSource)) {
        throw new CrossSourceMutationError(
          alertId,
          existingSource,
          allowedSources[0] ?? "AI",
        );
      }
      const currentStatus = resolveAlertStatus(existing);
      if (currentStatus === "deactivated") {
        if (nextStatus === "deactivated") {
          return existing;
        }
        throw new AlertRuleDeactivatedError(alertId);
      }
      const updated = AlertRuleSchema.parse({
        ...existing,
        source: existingSource,
        status: nextStatus,
        enabled: nextStatus === "active",
        updatedTs: Math.max(existing.updatedTs + 1, updatedTs),
      });
      this.writeAlertRuleRow(updated, existingSource, nextStatus);
      return updated;
    });
  }

  recordAlertTrigger(trigger: AlertTriggerEvent): AlertTriggerEvent {
    const parsed = AlertTriggerEventSchema.parse(trigger);
    this.db
      .prepare(
        `INSERT INTO alert_triggers (
           trigger_id, alert_id, instrument_id, timeframe, snapshot_id,
           trigger_price, ts_triggered, message, overlay_id, plugin_id,
           trigger_bar_json, prev_close
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        parsed.triggerId,
        parsed.alertId,
        parsed.instrumentId,
        parsed.timeframe,
        parsed.snapshotId,
        parsed.triggerPrice,
        parsed.tsTriggered,
        parsed.message,
        parsed.overlayId ?? null,
        parsed.pluginId ?? null,
        parsed.triggerBar !== undefined ? JSON.stringify(parsed.triggerBar) : null,
        parsed.prevClose ?? null,
      );
    return parsed;
  }

  /**
   * Atomically re-checks rule active status and version (`updatedTs`), records the trigger event,
   * and deactivates `triggerOnce` rules inside a single SQLite transaction.
   */
  commitAlertTriggerIfActive(params: {
    readonly alertId: string;
    readonly expectedUpdatedTs: number;
    readonly trigger: AlertTriggerEvent;
    readonly deactivateOnTrigger: boolean;
    readonly deactivatedTs: number;
  }): {
    readonly committed: boolean;
    readonly trigger?: AlertTriggerEvent;
    readonly deactivatedRule?: AlertRule;
  } {
    return this.runInTransaction(() => {
      const latestRule = this.getAlertRule(params.alertId);
      if (
        !latestRule ||
        latestRule.updatedTs !== params.expectedUpdatedTs ||
        resolveAlertStatus(latestRule) !== "active" ||
        !latestRule.enabled
      ) {
        return { committed: false };
      }
      const committedTrigger = this.recordAlertTrigger(params.trigger);
      if (!params.deactivateOnTrigger) {
        return { committed: true, trigger: committedTrigger };
      }
      const existingSource = resolveAlertSource(latestRule);
      const deactivated = AlertRuleSchema.parse({
        ...latestRule,
        source: existingSource,
        status: "deactivated",
        enabled: false,
        updatedTs: Math.max(latestRule.updatedTs + 1, params.deactivatedTs),
      });
      this.writeAlertRuleRow(deactivated, existingSource, "deactivated");
      return {
        committed: true,
        trigger: committedTrigger,
        deactivatedRule: deactivated,
      };
    });
  }

  getLatestTriggerTsByAlert(): Map<string, number> {
    const rows = this.db
      .prepare(
        "SELECT alert_id, MAX(ts_triggered) AS last_ts FROM alert_triggers GROUP BY alert_id",
      )
      .all() as Array<{ alert_id: string; last_ts: number }>;
    const map = new Map<string, number>();
    for (const row of rows) {
      map.set(row.alert_id, row.last_ts);
    }
    return map;
  }

  listAlertTriggers(limit = 100): readonly AlertTriggerEvent[] {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError(`limit must be a positive integer, got: ${limit}`);
    }
    const rows = this.db
      .prepare("SELECT * FROM alert_triggers ORDER BY ts_triggered DESC, rowid DESC LIMIT ?")
      .all(limit) as Array<{
      trigger_id: string;
      alert_id: string;
      instrument_id: string;
      timeframe: string;
      snapshot_id: string;
      trigger_price: string;
      ts_triggered: number;
      message: string;
      overlay_id: string | null;
      plugin_id: string | null;
      trigger_bar_json: string | null;
      prev_close: string | null;
    }>;

    return rows.map((row) =>
      AlertTriggerEventSchema.parse({
        triggerId: row.trigger_id,
        alertId: row.alert_id,
        instrumentId: row.instrument_id,
        timeframe: row.timeframe,
        snapshotId: row.snapshot_id,
        triggerPrice: row.trigger_price,
        tsTriggered: row.ts_triggered,
        message: row.message,
        ...(row.overlay_id !== null ? { overlayId: row.overlay_id } : {}),
        ...(row.plugin_id !== null ? { pluginId: row.plugin_id } : {}),
        ...(row.trigger_bar_json !== null
          ? { triggerBar: JSON.parse(row.trigger_bar_json) }
          : {}),
        ...(row.prev_close !== null ? { prevClose: row.prev_close } : {}),
      }),
    );
  }

  getSystemTradingMode(): SystemTradingMode {
    const row = this.db
      .prepare("SELECT value FROM system_state WHERE key = 'trading_mode'")
      .get() as { value: string } | undefined;
    if (!row) {
      return "ANALYSIS_ONLY";
    }
    return SystemTradingModeSchema.parse(row.value);
  }

  setSystemTradingMode(
    mode: SystemTradingMode,
    updatedTs: number,
    meta?: SystemTradingModeTransitionMeta,
  ): void {
    const parsedTo = SystemTradingModeSchema.parse(mode);
    if (!Number.isSafeInteger(updatedTs) || updatedTs < 0) {
      throw new RangeError(`updatedTs must be a non-negative integer, got: ${updatedTs}`);
    }
    this.runInTransaction(() => {
      const previousMode = meta?.fromMode
        ? SystemTradingModeSchema.parse(meta.fromMode)
        : this.getSystemTradingMode();
      const reason = (meta?.reason ?? "").trim() || `Mode changed to ${parsedTo}`;
      const actorId = (meta?.actorId ?? "").trim() || "system";
      this.db
        .prepare(
          `INSERT INTO system_state (key, value, updated_ts)
           VALUES ('trading_mode', ?, ?)
           ON CONFLICT(key) DO UPDATE SET
             value = excluded.value,
             updated_ts = excluded.updated_ts`,
        )
        .run(parsedTo, updatedTs);
      this.db
        .prepare(
          `INSERT INTO system_mode_history (
             from_mode, to_mode, reason, actor_id, changed_ts
           ) VALUES (?, ?, ?, ?, ?)`,
        )
        .run(previousMode, parsedTo, reason, actorId, updatedTs);
    });
  }

  getScannerConfig(): ScannerConfig {
    const row = this.db
      .prepare("SELECT value FROM system_state WHERE key = 'market_scanner_config'")
      .get() as { value: string } | undefined;
    if (!row) {
      return DEFAULT_SCANNER_CONFIG;
    }
    try {
      return ScannerConfigSchema.parse(JSON.parse(row.value));
    } catch {
      return DEFAULT_SCANNER_CONFIG;
    }
  }

  setScannerConfig(config: ScannerConfig): ScannerConfig {
    const parsed = ScannerConfigSchema.parse(config);
    const existing = this.getScannerConfig();
    const monotonic: ScannerConfig = {
      ...parsed,
      updatedTs: Math.max(parsed.updatedTs, existing.updatedTs + 1),
    };
    this.db
      .prepare(
        `INSERT INTO system_state (key, value, updated_ts)
         VALUES ('market_scanner_config', ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_ts = excluded.updated_ts`,
      )
      .run(JSON.stringify(monotonic), monotonic.updatedTs);
    return monotonic;
  }

  listSystemTradingModeTransitions(
    filter: SystemTradingModeHistoryFilter = {},
  ): readonly SystemTradingModeTransition[] {
    const clauses: string[] = [];
    const params: Array<number> = [];
    if (filter.fromTs !== undefined) {
      if (!Number.isSafeInteger(filter.fromTs) || filter.fromTs < 0) {
        throw new RangeError(`fromTs must be a non-negative integer, got: ${filter.fromTs}`);
      }
      clauses.push("changed_ts >= ?");
      params.push(filter.fromTs);
    }
    if (filter.toTs !== undefined) {
      if (!Number.isSafeInteger(filter.toTs) || filter.toTs < 0) {
        throw new RangeError(`toTs must be a non-negative integer, got: ${filter.toTs}`);
      }
      clauses.push("changed_ts <= ?");
      params.push(filter.toTs);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    let limitSql = "";
    if (filter.limit !== undefined) {
      if (!Number.isInteger(filter.limit) || filter.limit < 1) {
        throw new RangeError(`limit must be a positive integer, got: ${filter.limit}`);
      }
      limitSql = " LIMIT ?";
      params.push(filter.limit);
    }
    const rows = this.db
      .prepare(
        `SELECT seq, from_mode, to_mode, reason, actor_id, changed_ts
         FROM system_mode_history
         ${whereSql}
         ORDER BY changed_ts ASC, seq ASC${limitSql}`,
      )
      .all(...params) as unknown as SystemModeHistoryRow[];
    return rows.map(rowToModeTransition);
  }

  querySystemTradingModeIntervals(
    fromTs: number,
    toTs: number,
  ): readonly SystemTradingModeInterval[] {
    if (!Number.isSafeInteger(fromTs) || fromTs < 0) {
      throw new RangeError(`fromTs must be a non-negative integer, got: ${fromTs}`);
    }
    if (!Number.isSafeInteger(toTs) || toTs < 0) {
      throw new RangeError(`toTs must be a non-negative integer, got: ${toTs}`);
    }
    if (toTs < fromTs) {
      throw new RangeError(`toTs (${toTs}) must be >= fromTs (${fromTs})`);
    }

    const beforeRow = this.db
      .prepare(
        `SELECT seq, from_mode, to_mode, reason, actor_id, changed_ts
         FROM system_mode_history
         WHERE changed_ts <= ?
         ORDER BY changed_ts DESC, seq DESC
         LIMIT 1`,
      )
      .get(fromTs) as SystemModeHistoryRow | undefined;

    const inWindowRows = this.db
      .prepare(
        `SELECT seq, from_mode, to_mode, reason, actor_id, changed_ts
         FROM system_mode_history
         WHERE changed_ts > ? AND changed_ts <= ?
         ORDER BY changed_ts ASC, seq ASC`,
      )
      .all(fromTs, toTs) as unknown as SystemModeHistoryRow[];

    const before = beforeRow ? rowToModeTransition(beforeRow) : undefined;
    const inWindow = inWindowRows.map(rowToModeTransition);

    let activeState: {
      mode: SystemTradingMode;
      reason: string;
      actorId: string;
    };

    if (before) {
      activeState = {
        mode: before.toMode,
        reason: before.reason,
        actorId: before.actorId,
      };
    } else if (inWindow.length > 0) {
      const first = inWindow[0]!;
      activeState = {
        mode: first.fromMode,
        reason: `Initial mode prior to transition at ${first.changedTs}`,
        actorId: "system",
      };
    } else {
      const firstAfterRow = this.db
        .prepare(
          `SELECT seq, from_mode, to_mode, reason, actor_id, changed_ts
           FROM system_mode_history
           WHERE changed_ts > ?
           ORDER BY changed_ts ASC, seq ASC
           LIMIT 1`,
        )
        .get(toTs) as SystemModeHistoryRow | undefined;
      if (firstAfterRow) {
        const firstAfter = rowToModeTransition(firstAfterRow);
        return [
          {
            mode: firstAfter.fromMode,
            startTs: fromTs,
            endTs: toTs,
            reason: `Initial mode prior to transition at ${firstAfter.changedTs}`,
            actorId: "system",
          },
        ];
      }
      return [
        {
          mode: this.getSystemTradingMode(),
          startTs: fromTs,
          endTs: toTs,
          reason: "Current system mode (no transition history)",
          actorId: "system",
        },
      ];
    }

    if (fromTs === toTs) {
      const latestAtWindow = inWindow.length > 0 ? inWindow[inWindow.length - 1]! : undefined;
      return [
        latestAtWindow
          ? {
              mode: latestAtWindow.toMode,
              startTs: fromTs,
              endTs: toTs,
              reason: latestAtWindow.reason,
              actorId: latestAtWindow.actorId,
            }
          : {
              mode: activeState.mode,
              startTs: fromTs,
              endTs: toTs,
              reason: activeState.reason,
              actorId: activeState.actorId,
            },
      ];
    }

    const intervals: SystemTradingModeInterval[] = [];
    let cursorTs = fromTs;
    for (const transition of inWindow) {
      if (transition.changedTs > cursorTs) {
        intervals.push({
          mode: activeState.mode,
          startTs: cursorTs,
          endTs: transition.changedTs,
          reason: activeState.reason,
          actorId: activeState.actorId,
        });
        cursorTs = transition.changedTs;
      }
      activeState = {
        mode: transition.toMode,
        reason: transition.reason,
        actorId: transition.actorId,
      };
    }

    if (cursorTs < toTs) {
      intervals.push({
        mode: activeState.mode,
        startTs: cursorTs,
        endTs: toTs,
        reason: activeState.reason,
        actorId: activeState.actorId,
      });
    }

    return intervals;
  }

  listPinnedCollectors(): readonly string[] {
    const rows = this.db
      .prepare("SELECT instrument_id FROM pinned_collectors ORDER BY instrument_id ASC")
      .all() as Array<{ instrument_id: string }>;
    return rows.map((row) => row.instrument_id);
  }

  setPinnedCollectors(instrumentIds: readonly string[], updatedTs: number): readonly string[] {
    const unique = Array.from(new Set(instrumentIds));
    return this.runInTransaction(() => {
      this.db.prepare("DELETE FROM pinned_collectors").run();
      const insert = this.db.prepare(
        "INSERT INTO pinned_collectors (instrument_id, created_ts) VALUES (?, ?)",
      );
      for (const instrumentId of unique) {
        insert.run(instrumentId, updatedTs);
      }
      return this.listPinnedCollectors();
    });
  }

  getWatchlist(watchlistId: string): ObservationWatchlist | null {
    return this.watchlists.getWatchlist(watchlistId);
  }

  listWatchlists(filter?: WatchlistListFilter): readonly ObservationWatchlist[] {
    return this.watchlists.listWatchlists(filter);
  }

  upsertWatchlist(watchlist: ObservationWatchlist): ObservationWatchlist {
    return this.watchlists.upsertWatchlist(watchlist);
  }

  deactivateWatchlist(
    watchlistId: string,
    updatedTs: number,
    allowedSources?: readonly OutputSource[],
  ): ObservationWatchlist {
    return this.watchlists.deactivateWatchlist(watchlistId, updatedTs, allowedSources);
  }

  getWatchlistAlertRule(watchlistAlertId: string): WatchlistAlertRule | null {
    const row = this.db
      .prepare("SELECT * FROM watchlist_alert_rules WHERE watchlist_alert_id = ?")
      .get(watchlistAlertId) as unknown as WatchlistAlertRuleRow | undefined;
    return row ? rowToWatchlistAlertRule(row) : null;
  }

  listWatchlistAlertRules(
    filter: WatchlistAlertRuleListFilter = {},
  ): readonly WatchlistAlertRule[] {
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (filter.statuses && filter.statuses.length > 0) {
      const placeholders = filter.statuses.map(() => "?").join(", ");
      conditions.push(`status IN (${placeholders})`);
      params.push(...filter.statuses);
    } else if (!filter.includeDeactivated) {
      conditions.push("status != 'deactivated'");
    }

    if (filter.outputSources && filter.outputSources.length > 0) {
      const placeholders = filter.outputSources.map(() => "?").join(", ");
      conditions.push(`source IN (${placeholders})`);
      params.push(...filter.outputSources);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const sql = `SELECT * FROM watchlist_alert_rules ${where} ORDER BY created_ts ASC, watchlist_alert_id ASC`;
    const rows = this.db.prepare(sql).all(...params) as unknown as WatchlistAlertRuleRow[];
    let rules = rows.map(rowToWatchlistAlertRule);
    if (filter.targetKind !== undefined) {
      rules = rules.filter((r) => r.target.kind === filter.targetKind);
    }
    if (filter.watchlistId !== undefined) {
      rules = rules.filter(
        (r) => r.target.kind === "watchlist" && r.target.watchlistId === filter.watchlistId,
      );
    }
    return rules;
  }

  private writeWatchlistAlertRuleRow(
    rule: WatchlistAlertRule,
    source: OutputSource,
    status: AlertRuleStatus,
  ): void {
    this.db
      .prepare(
        `INSERT INTO watchlist_alert_rules (
           watchlist_alert_id, name, target_json, timeframe, condition_json,
           source, status, enabled, per_instrument_cooldown_ms, batch_window_ms,
           rate_limit_window_ms, max_triggers_per_window, actor_id, snapshot_id,
           trace_ref, created_ts, updated_ts
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(watchlist_alert_id) DO UPDATE SET
           name = excluded.name,
           target_json = excluded.target_json,
           timeframe = excluded.timeframe,
           condition_json = excluded.condition_json,
           source = excluded.source,
           status = excluded.status,
           enabled = excluded.enabled,
           per_instrument_cooldown_ms = excluded.per_instrument_cooldown_ms,
           batch_window_ms = excluded.batch_window_ms,
           rate_limit_window_ms = excluded.rate_limit_window_ms,
           max_triggers_per_window = excluded.max_triggers_per_window,
           actor_id = excluded.actor_id,
           snapshot_id = excluded.snapshot_id,
           trace_ref = excluded.trace_ref,
           updated_ts = excluded.updated_ts`,
      )
      .run(
        rule.watchlistAlertId,
        rule.name,
        JSON.stringify(rule.target),
        rule.timeframe,
        JSON.stringify(rule.condition),
        source,
        status,
        status === "active" ? 1 : 0,
        rule.perInstrumentCooldownMs,
        rule.batchWindowMs,
        rule.rateLimitWindowMs,
        rule.maxTriggersPerWindow,
        rule.actorId ?? null,
        rule.snapshotId ?? null,
        rule.traceRef ?? null,
        rule.createdTs,
        rule.updatedTs,
      );
  }

  upsertWatchlistAlertRule(rule: WatchlistAlertRule): WatchlistAlertRule {
    const parsed = WatchlistAlertRuleSchema.parse(rule);
    return this.runInTransaction(() => {
      const existing = this.getWatchlistAlertRule(parsed.watchlistAlertId);
      const resolvedSource = resolveWatchlistAlertSource(parsed);
      if (existing) {
        const existingSource = resolveWatchlistAlertSource(existing);
        if (existingSource !== resolvedSource) {
          throw new CrossSourceMutationError(
            parsed.watchlistAlertId,
            existingSource,
            resolvedSource,
          );
        }
        if (resolveWatchlistAlertStatus(existing) === "deactivated") {
          throw new WatchlistAlertRuleDeactivatedError(parsed.watchlistAlertId);
        }
      }
      const resolvedStatus = resolveWatchlistAlertStatus(parsed);
      const resolvedEnabled = resolvedStatus === "active";
      const nextUpdatedTs = existing
        ? Math.max(parsed.updatedTs, existing.updatedTs + 1)
        : parsed.updatedTs;
      const toWrite = WatchlistAlertRuleSchema.parse({
        ...parsed,
        source: resolvedSource,
        status: resolvedStatus,
        enabled: resolvedEnabled,
        createdTs: existing?.createdTs ?? parsed.createdTs,
        updatedTs: nextUpdatedTs,
        ...(parsed.snapshotId !== undefined
          ? { snapshotId: parsed.snapshotId }
          : existing?.snapshotId !== undefined
            ? { snapshotId: existing.snapshotId }
            : {}),
        ...(parsed.actorId !== undefined
          ? { actorId: parsed.actorId }
          : existing?.actorId !== undefined
            ? { actorId: existing.actorId }
            : {}),
        ...(parsed.traceRef !== undefined
          ? { traceRef: parsed.traceRef }
          : existing?.traceRef !== undefined
            ? { traceRef: existing.traceRef }
            : {}),
      });
      this.writeWatchlistAlertRuleRow(toWrite, resolvedSource, resolvedStatus);
      return toWrite;
    });
  }

  setWatchlistAlertRuleStatus(
    watchlistAlertId: string,
    nextStatus: AlertRuleStatus,
    updatedTs: number,
    allowedSources?: readonly OutputSource[],
  ): WatchlistAlertRule {
    return this.runInTransaction(() => {
      const existing = this.getWatchlistAlertRule(watchlistAlertId);
      if (!existing) {
        throw new WatchlistAlertRuleNotFoundError(watchlistAlertId);
      }
      const existingSource = resolveWatchlistAlertSource(existing);
      if (allowedSources && !allowedSources.includes(existingSource)) {
        throw new CrossSourceMutationError(
          watchlistAlertId,
          existingSource,
          allowedSources[0] ?? "AI",
        );
      }
      const currentStatus = resolveWatchlistAlertStatus(existing);
      if (currentStatus === "deactivated") {
        if (nextStatus === "deactivated") {
          return existing;
        }
        throw new WatchlistAlertRuleDeactivatedError(watchlistAlertId);
      }
      const nextUpdatedTs = Math.max(updatedTs, existing.updatedTs + 1);
      const updated = WatchlistAlertRuleSchema.parse({
        ...existing,
        source: existingSource,
        status: nextStatus,
        enabled: nextStatus === "active",
        updatedTs: nextUpdatedTs,
      });
      this.writeWatchlistAlertRuleRow(updated, existingSource, nextStatus);
      return updated;
    });
  }

  recordWatchlistAlertBatch(
    batch: WatchlistAlertBatchEvent,
    carryUpdate?: { readonly remainingSuppressedCarry: number; readonly updatedTs: number },
  ): WatchlistAlertBatchEvent {
    const parsed = WatchlistAlertBatchEventSchema.parse(batch);
    return this.runInTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO watchlist_alert_batches (
             batch_id, watchlist_alert_id, watchlist_alert_name, target_json,
             timeframe, source, window_started_ts, window_ended_ts,
             hits_json, suppressed_count, summary_message
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          parsed.batchId,
          parsed.watchlistAlertId,
          parsed.watchlistAlertName,
          JSON.stringify(parsed.target),
          parsed.timeframe,
          parsed.source,
          parsed.windowStartedTs,
          parsed.windowEndedTs,
          JSON.stringify(parsed.hits),
          parsed.suppressedCount,
          parsed.summaryMessage,
        );
      if (carryUpdate !== undefined) {
        this.setWatchlistAlertSuppressedCarry(
          parsed.watchlistAlertId,
          carryUpdate.remainingSuppressedCarry,
          carryUpdate.updatedTs,
        );
      }
      return parsed;
    });
  }

  listWatchlistAlertBatches(
    limit = 100,
    watchlistAlertId?: string,
  ): readonly WatchlistAlertBatchEvent[] {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError(`limit must be a positive integer, got: ${limit}`);
    }
    if (watchlistAlertId !== undefined) {
      const rows = this.db
        .prepare(
          `SELECT * FROM watchlist_alert_batches
           WHERE watchlist_alert_id = ?
           ORDER BY window_ended_ts DESC, rowid DESC
           LIMIT ?`,
        )
        .all(watchlistAlertId, limit) as unknown as WatchlistAlertBatchRow[];
      return rows.map(rowToWatchlistAlertBatch);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM watchlist_alert_batches
         ORDER BY window_ended_ts DESC, rowid DESC
         LIMIT ?`,
      )
      .all(limit) as unknown as WatchlistAlertBatchRow[];
    return rows.map(rowToWatchlistAlertBatch);
  }

  getLatestTriggerTsByWatchlistAlertInstrument(): Map<string, number> {
    const rows = this.db
      .prepare("SELECT watchlist_alert_id, hits_json FROM watchlist_alert_batches")
      .all() as Array<{ watchlist_alert_id: string; hits_json: string }>;
    const map = new Map<string, number>();
    for (const row of rows) {
      const rawHits = JSON.parse(row.hits_json) as Array<{
        instrumentId?: unknown;
        tsTriggered?: unknown;
      }>;
      for (const hit of rawHits) {
        if (
          typeof hit.instrumentId === "string" &&
          typeof hit.tsTriggered === "number" &&
          Number.isFinite(hit.tsTriggered)
        ) {
          const key = `${row.watchlist_alert_id}|${hit.instrumentId}`;
          const prev = map.get(key);
          if (prev === undefined || hit.tsTriggered > prev) {
            map.set(key, hit.tsTriggered);
          }
        }
      }
    }
    return map;
  }

  getWatchlistAlertTriggerTimestampsInRange(
    watchlistAlertId: string,
    minTsExclusive: number,
    maxTsInclusive: number,
  ): { readonly timestamps: readonly number[]; readonly highestOlderTs: number | null } {
    const rows = this.db
      .prepare("SELECT hits_json FROM watchlist_alert_batches WHERE watchlist_alert_id = ?")
      .all(watchlistAlertId) as Array<{ hits_json: string }>;
    const timestamps: number[] = [];
    let highestOlderTs: number | null = null;
    for (const row of rows) {
      const rawHits = JSON.parse(row.hits_json) as Array<{ tsTriggered?: unknown }>;
      for (const hit of rawHits) {
        if (typeof hit.tsTriggered !== "number" || !Number.isFinite(hit.tsTriggered)) {
          continue;
        }
        const ts = hit.tsTriggered;
        if (ts > minTsExclusive && ts <= maxTsInclusive) {
          timestamps.push(ts);
        } else if (ts <= minTsExclusive) {
          if (highestOlderTs === null || ts > highestOlderTs) {
            highestOlderTs = ts;
          }
        }
      }
    }
    timestamps.sort((a, b) => a - b);
    return { timestamps, highestOlderTs };
  }

  setWatchlistAlertSuppressedCarry(
    watchlistAlertId: string,
    suppressedCount: number,
    updatedTs: number,
  ): void {
    const normalizedCount = Math.max(0, Math.trunc(suppressedCount));
    if (normalizedCount <= 0) {
      this.db
        .prepare("DELETE FROM watchlist_alert_suppressed_carry WHERE watchlist_alert_id = ?")
        .run(watchlistAlertId);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO watchlist_alert_suppressed_carry (
           watchlist_alert_id, suppressed_count, updated_ts
         ) VALUES (?, ?, ?)
         ON CONFLICT(watchlist_alert_id) DO UPDATE SET
           suppressed_count = excluded.suppressed_count,
           updated_ts = excluded.updated_ts`,
      )
      .run(watchlistAlertId, normalizedCount, updatedTs);
  }

  getWatchlistAlertSuppressedCarry(): Map<string, number> {
    const rows = this.db
      .prepare(
        "SELECT watchlist_alert_id, suppressed_count FROM watchlist_alert_suppressed_carry WHERE suppressed_count > 0",
      )
      .all() as Array<{ watchlist_alert_id: string; suppressed_count: number }>;
    const map = new Map<string, number>();
    for (const row of rows) {
      if (
        typeof row.watchlist_alert_id === "string" &&
        typeof row.suppressed_count === "number" &&
        Number.isFinite(row.suppressed_count) &&
        row.suppressed_count > 0
      ) {
        map.set(row.watchlist_alert_id, Math.trunc(row.suppressed_count));
      }
    }
    return map;
  }
}
