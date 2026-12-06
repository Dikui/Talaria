import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AlertRuleSchema,
  AlertTriggerEventSchema,
  ChartOverlaySchema,
  PluginConfigSchema,
  SystemTradingModeSchema,
  type AlertRule,
  type AlertTriggerEvent,
  type ChartOverlay,
  type ChartOverlayGeometry,
  type ChartOverlayKind,
  type OutputSource,
  type OverlayLineage,
  type PluginConfig,
  type SystemTradingMode,
  type Timeframe,
} from "@talaria/types";

export interface CoreStateStoreOptions {
  readonly dbPath?: string;
}

export interface OverlayListFilter {
  readonly outputSources?: readonly OutputSource[];
  readonly kinds?: readonly ChartOverlayKind[];
  readonly includeInactive?: boolean;
}

export interface HumanOverlayEditPatch {
  readonly title?: string;
  readonly geometry?: ChartOverlayGeometry;
  readonly editedBy: string;
  readonly editedTs: number;
  readonly newOverlayId?: string;
}

interface OverlayRow {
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

function rowToOverlay(row: OverlayRow): ChartOverlay {
  return ChartOverlaySchema.parse({
    overlayId: row.overlay_id,
    instrumentId: row.instrument_id,
    ...(row.timeframe !== null ? { timeframe: row.timeframe } : {}),
    kind: row.kind,
    source: row.source,
    title: row.title,
    geometry: JSON.parse(row.geometry_json),
    lineage: JSON.parse(row.lineage_json),
    ...(row.plugin_id !== null ? { pluginId: row.plugin_id } : {}),
    ...(row.snapshot_id !== null ? { snapshotId: row.snapshot_id } : {}),
    createdTs: row.created_ts,
    updatedTs: row.updated_ts,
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

export class DeterministicOverlayProtectedError extends Error {
  readonly overlayId: string;
  readonly pluginId: string | undefined;

  constructor(overlayId: string, pluginId?: string) {
    const pluginHint = pluginId
      ? `disable plugin '${pluginId}' instead`
      : "disable the corresponding plugin instead";
    super(`Cannot deactivate DETERMINISTIC overlay '${overlayId}'; ${pluginHint}`);
    this.name = "DeterministicOverlayProtectedError";
    this.overlayId = overlayId;
    this.pluginId = pluginId;
  }
}

export class CoreStateStore {
  private readonly db: DatabaseSync;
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
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS plugin_configs (
        plugin_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL,
        params_json TEXT NOT NULL,
        updated_ts INTEGER NOT NULL
      );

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
        enabled INTEGER NOT NULL,
        cooldown_ms INTEGER NOT NULL,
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

      CREATE TABLE IF NOT EXISTS pinned_collectors (
        instrument_id TEXT PRIMARY KEY,
        created_ts INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS system_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_ts INTEGER NOT NULL
      );
    `);

    this.ensureAlertTriggersColumns();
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
    const rows = this.db
      .prepare(
        "SELECT plugin_id, enabled, params_json, updated_ts FROM plugin_configs ORDER BY plugin_id ASC",
      )
      .all() as Array<{
      plugin_id: string;
      enabled: number;
      params_json: string;
      updated_ts: number;
    }>;

    return rows.map((row) =>
      PluginConfigSchema.parse({
        pluginId: row.plugin_id,
        enabled: row.enabled === 1,
        params: JSON.parse(row.params_json),
        updatedTs: row.updated_ts,
      }),
    );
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
      conditions.push("(timeframe = ? OR timeframe IS NULL)");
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

  private writeOverlayRow(overlay: ChartOverlay): void {
    this.db
      .prepare(
        `INSERT INTO chart_overlays (
           overlay_id, instrument_id, timeframe, kind, source, title,
           geometry_json, lineage_json, plugin_id, snapshot_id,
           created_ts, updated_ts, active
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(overlay_id) DO UPDATE SET
           instrument_id = excluded.instrument_id,
           timeframe = excluded.timeframe,
           kind = excluded.kind,
           source = excluded.source,
           title = excluded.title,
           geometry_json = excluded.geometry_json,
           lineage_json = excluded.lineage_json,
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
      );
  }

  syncDeterministicOverlays(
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
        if (existing && existing.source === "HUMAN") {
          continue;
        }
        const resolved = ChartOverlaySchema.parse({
          ...candidate,
          createdTs: existing?.createdTs ?? candidate.createdTs,
          lineage: existing?.lineage ?? candidate.lineage,
        });
        visibleProjected.push(resolved);
        activeIds.add(resolved.overlayId);
        if (persist) {
          this.writeOverlayRow(resolved);
        }
      }

      if (persist) {
        const existingDetRows = this.db
          .prepare(
            `SELECT * FROM chart_overlays
             WHERE instrument_id = ? AND timeframe = ? AND plugin_id = ? AND source = 'DETERMINISTIC' AND active = 1`,
          )
          .all(instrumentId, timeframe, pluginId) as unknown as OverlayRow[];

        for (const row of existingDetRows) {
          if (!activeIds.has(row.overlay_id)) {
            this.db
              .prepare("UPDATE chart_overlays SET active = 0, updated_ts = ? WHERE overlay_id = ?")
              .run(updatedTs, row.overlay_id);
          }
        }
      }

      return visibleProjected;
    });
  }

  deactivatePluginOverlays(
    instrumentId: string,
    timeframe: Timeframe,
    pluginId: string,
    updatedTs: number,
  ): void {
    this.db
      .prepare(
        `UPDATE chart_overlays
         SET active = 0, updated_ts = ?
         WHERE instrument_id = ? AND timeframe = ? AND plugin_id = ? AND source = 'DETERMINISTIC' AND active = 1`,
      )
      .run(updatedTs, instrumentId, timeframe, pluginId);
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
        this.writeOverlayRow(updated);
        return updated;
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

      if (parsed.source === "HUMAN" && parsed.lineage.length > 0) {
        const lastParentId = parsed.lineage[parsed.lineage.length - 1]!.parentOverlayId;
        const parent = this.getOverlay(lastParentId);
        if (parent && parent.source !== "HUMAN" && parent.active) {
          this.writeOverlayRow({
            ...parent,
            active: false,
            updatedTs: parsed.updatedTs,
          });
        }
      }

      this.writeOverlayRow(parsed);
      return parsed;
    });
  }

  /**
   * Deactivates a non-DETERMINISTIC overlay while preserving its row and lineage.
   */
  deactivateOverlay(overlayId: string, updatedTs: number): ChartOverlay {
    return this.runInTransaction(() => {
      const existing = this.getOverlay(overlayId);
      if (!existing) {
        throw new OverlayNotFoundError(overlayId);
      }
      if (existing.source === "DETERMINISTIC") {
        throw new DeterministicOverlayProtectedError(overlayId, existing.pluginId);
      }
      if (!existing.active) {
        return existing;
      }
      const deactivated = ChartOverlaySchema.parse({
        ...existing,
        updatedTs,
        active: false,
      });
      this.writeOverlayRow(deactivated);
      return deactivated;
    });
  }

  private editOverlayAsHumanInternal(
    existing: ChartOverlay,
    patch: HumanOverlayEditPatch,
  ): ChartOverlay {
    const hiddenOriginal = ChartOverlaySchema.parse({
      ...existing,
      active: false,
      updatedTs: patch.editedTs,
    });
    this.writeOverlayRow(hiddenOriginal);

    const rootOverlayId = existing.lineage[0]?.rootOverlayId ?? existing.overlayId;
    const nextOverlay = ChartOverlaySchema.parse({
      ...existing,
      overlayId: patch.newOverlayId ?? `ov-human-${randomUUID()}`,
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
    this.writeOverlayRow(nextOverlay);
    return nextOverlay;
  }

  listAlertRules(instrumentId?: string): readonly AlertRule[] {
    const rows = (
      instrumentId !== undefined
        ? this.db
            .prepare("SELECT * FROM alert_rules WHERE instrument_id = ? ORDER BY created_ts ASC")
            .all(instrumentId)
        : this.db.prepare("SELECT * FROM alert_rules ORDER BY created_ts ASC").all()
    ) as Array<{
      alert_id: string;
      instrument_id: string;
      timeframe: string;
      name: string;
      condition_json: string;
      enabled: number;
      cooldown_ms: number;
      created_ts: number;
      updated_ts: number;
    }>;

    return rows.map((row) =>
      AlertRuleSchema.parse({
        alertId: row.alert_id,
        instrumentId: row.instrument_id,
        timeframe: row.timeframe,
        name: row.name,
        condition: JSON.parse(row.condition_json),
        enabled: row.enabled === 1,
        cooldownMs: row.cooldown_ms,
        createdTs: row.created_ts,
        updatedTs: row.updated_ts,
      }),
    );
  }

  upsertAlertRule(rule: AlertRule): AlertRule {
    const parsed = AlertRuleSchema.parse(rule);
    this.db
      .prepare(
        `INSERT INTO alert_rules (
           alert_id, instrument_id, timeframe, name, condition_json,
           enabled, cooldown_ms, created_ts, updated_ts
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(alert_id) DO UPDATE SET
           instrument_id = excluded.instrument_id,
           timeframe = excluded.timeframe,
           name = excluded.name,
           condition_json = excluded.condition_json,
           enabled = excluded.enabled,
           cooldown_ms = excluded.cooldown_ms,
           updated_ts = excluded.updated_ts`,
      )
      .run(
        parsed.alertId,
        parsed.instrumentId,
        parsed.timeframe,
        parsed.name,
        JSON.stringify(parsed.condition),
        parsed.enabled ? 1 : 0,
        parsed.cooldownMs,
        parsed.createdTs,
        parsed.updatedTs,
      );
    return parsed;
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

  setSystemTradingMode(mode: SystemTradingMode, updatedTs: number): void {
    const parsed = SystemTradingModeSchema.parse(mode);
    this.db
      .prepare(
        `INSERT INTO system_state (key, value, updated_ts)
         VALUES ('trading_mode', ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_ts = excluded.updated_ts`,
      )
      .run(parsed, updatedTs);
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
}
