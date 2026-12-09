import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SystemAnomalyRecordSchema, type SystemAnomalyRecord } from "@talaria/types";

export interface HealthStoreOptions {
  readonly dbPath: string;
  readonly maxRows: number;
  readonly retentionMs: number;
  readonly now: () => number;
}

interface AnomalyDbRow {
  readonly seq: number;
  readonly anomaly_id: string;
  readonly fingerprint: string;
  readonly code: string;
  readonly category: string;
  readonly severity: string;
  readonly status: string;
  readonly source_layer: string;
  readonly message: string;
  readonly venue: string | null;
  readonly instrument_id: string | null;
  readonly stream_key: string | null;
  readonly plugin_id: string | null;
  readonly occurrence_count: number;
  readonly first_seen_ts: number;
  readonly last_seen_ts: number;
  readonly resolved_ts: number | null;
  readonly resolution_reason: string | null;
  readonly metadata_json: string | null;
}

function rowToRecord(row: AnomalyDbRow): SystemAnomalyRecord | null {
  let metadata: Record<string, unknown> | undefined;
  if (row.metadata_json !== null) {
    try {
      const parsed: unknown = JSON.parse(row.metadata_json);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        metadata = parsed as Record<string, unknown>;
      }
    } catch {
      metadata = undefined;
    }
  }

  const candidate = {
    anomalyId: row.anomaly_id,
    fingerprint: row.fingerprint,
    code: row.code,
    category: row.category,
    severity: row.severity,
    status: row.status,
    sourceLayer: row.source_layer,
    message: row.message,
    ...(row.venue !== null ? { venue: row.venue } : {}),
    ...(row.instrument_id !== null ? { instrumentId: row.instrument_id } : {}),
    ...(row.stream_key !== null ? { streamKey: row.stream_key } : {}),
    ...(row.plugin_id !== null ? { pluginId: row.plugin_id } : {}),
    occurrenceCount: row.occurrence_count,
    firstSeenTs: row.first_seen_ts,
    lastSeenTs: row.last_seen_ts,
    ...(row.resolved_ts !== null ? { resolvedTs: row.resolved_ts } : {}),
    ...(row.resolution_reason !== null ? { resolutionReason: row.resolution_reason } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
  };

  const parsed = SystemAnomalyRecordSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/**
 * Single-writer SQLite persistence store for `health.sqlite` (WAL mode).
 * Writes are queued in memory and flushed asynchronously via `setImmediate`
 * so hot-path monitoring calls never block on SQLite I/O.
 */
export class HealthStore {
  readonly dbPath: string;
  readonly journalMode: string;
  private readonly db: DatabaseSync;
  private readonly maxRows: number;
  private readonly retentionMs: number;
  private readonly now: () => number;

  private readonly pendingWrites = new Map<string, SystemAnomalyRecord>();
  private immediateHandle: ReturnType<typeof setImmediate> | null = null;
  private closed = false;

  private readonly upsertStmt: ReturnType<DatabaseSync["prepare"]>;
  private readonly pruneByAgeStmt: ReturnType<DatabaseSync["prepare"]>;
  private readonly pruneByCountStmt: ReturnType<DatabaseSync["prepare"]>;
  private readonly selectAllStmt: ReturnType<DatabaseSync["prepare"]>;

  constructor(options: HealthStoreOptions) {
    this.dbPath = options.dbPath;
    this.maxRows = Math.max(1, options.maxRows);
    this.retentionMs = Math.max(1, options.retentionMs);
    this.now = options.now;

    if (this.dbPath !== ":memory:") {
      mkdirSync(path.dirname(path.resolve(this.dbPath)), { recursive: true });
    }

    this.db = new DatabaseSync(this.dbPath);
    const modeRow = this.db.prepare("PRAGMA journal_mode = WAL").get() as
      | { journal_mode?: string }
      | undefined;
    this.journalMode = modeRow?.journal_mode ?? "memory";
    this.db.exec("PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");

    this.initSchema();

    this.upsertStmt = this.db.prepare(`
      INSERT INTO system_anomalies (
        anomaly_id,
        fingerprint,
        code,
        category,
        severity,
        status,
        source_layer,
        message,
        venue,
        instrument_id,
        stream_key,
        plugin_id,
        occurrence_count,
        first_seen_ts,
        last_seen_ts,
        resolved_ts,
        resolution_reason,
        metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(anomaly_id) DO UPDATE SET
        severity = excluded.severity,
        status = excluded.status,
        message = excluded.message,
        occurrence_count = excluded.occurrence_count,
        last_seen_ts = excluded.last_seen_ts,
        resolved_ts = excluded.resolved_ts,
        resolution_reason = excluded.resolution_reason,
        metadata_json = excluded.metadata_json
    `);

    this.pruneByAgeStmt = this.db.prepare(`
      DELETE FROM system_anomalies
      WHERE (resolved_ts IS NOT NULL AND resolved_ts < ?)
         OR (resolved_ts IS NULL AND last_seen_ts < ?)
    `);

    this.pruneByCountStmt = this.db.prepare(`
      DELETE FROM system_anomalies
      WHERE seq NOT IN (
        SELECT seq FROM system_anomalies
        ORDER BY last_seen_ts DESC, seq DESC
        LIMIT ?
      )
    `);

    this.selectAllStmt = this.db.prepare(`
      SELECT
        seq,
        anomaly_id,
        fingerprint,
        code,
        category,
        severity,
        status,
        source_layer,
        message,
        venue,
        instrument_id,
        stream_key,
        plugin_id,
        occurrence_count,
        first_seen_ts,
        last_seen_ts,
        resolved_ts,
        resolution_reason,
        metadata_json
      FROM system_anomalies
      ORDER BY last_seen_ts DESC, seq DESC
      LIMIT ?
    `);
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS system_anomalies (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        anomaly_id TEXT NOT NULL UNIQUE,
        fingerprint TEXT NOT NULL,
        code TEXT NOT NULL,
        category TEXT NOT NULL,
        severity TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'resolved')),
        source_layer TEXT NOT NULL,
        message TEXT NOT NULL,
        venue TEXT,
        instrument_id TEXT,
        stream_key TEXT,
        plugin_id TEXT,
        occurrence_count INTEGER NOT NULL,
        first_seen_ts INTEGER NOT NULL,
        last_seen_ts INTEGER NOT NULL,
        resolved_ts INTEGER,
        resolution_reason TEXT,
        metadata_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_system_anomalies_status_ts
        ON system_anomalies (status, last_seen_ts DESC, seq DESC);

      CREATE INDEX IF NOT EXISTS idx_system_anomalies_fingerprint
        ON system_anomalies (fingerprint, status);

      CREATE INDEX IF NOT EXISTS idx_system_anomalies_instrument
        ON system_anomalies (instrument_id, status, last_seen_ts DESC);
    `);
  }

  /**
   * Prunes expired/excess rows on startup and loads persisted anomalies newest-first.
   */
  loadAll(): SystemAnomalyRecord[] {
    if (this.closed) {
      return [];
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.pruneSync(this.now());
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }

    const rows = this.selectAllStmt.all(this.maxRows) as unknown as AnomalyDbRow[];
    const records: SystemAnomalyRecord[] = [];
    for (const row of rows) {
      const parsed = rowToRecord(row);
      if (parsed !== null) {
        records.push(parsed);
      }
    }
    return records;
  }

  /**
   * Queues an anomaly record for asynchronous batched persistence without blocking the caller.
   */
  enqueue(record: SystemAnomalyRecord): void {
    if (this.closed) {
      return;
    }
    this.pendingWrites.set(record.anomalyId, record);
    if (this.immediateHandle === null) {
      this.immediateHandle = setImmediate(() => {
        this.immediateHandle = null;
        try {
          this.flushSync(this.now());
        } catch {
          // Background micro-flush never throws unhandled exceptions onto the event loop.
        }
      });
    }
  }

  /**
   * Flushes all queued writes and enforces retention/row-cap pruning.
   */
  async flush(): Promise<void> {
    if (this.closed) {
      return;
    }
    if (this.immediateHandle !== null) {
      clearImmediate(this.immediateHandle);
      this.immediateHandle = null;
    }
    this.flushSync(this.now());
  }

  /**
   * Flushes any pending writes and closes the underlying SQLite connection.
   */
  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    if (this.immediateHandle !== null) {
      clearImmediate(this.immediateHandle);
      this.immediateHandle = null;
    }
    try {
      this.flushSync(this.now());
    } finally {
      this.closed = true;
      this.db.close();
    }
  }

  private flushSync(nowTs: number): void {
    if (this.closed || this.pendingWrites.size === 0) {
      return;
    }
    const batch = Array.from(this.pendingWrites.values());
    this.pendingWrites.clear();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const record of batch) {
        this.upsertStmt.run(
          record.anomalyId,
          record.fingerprint,
          record.code,
          record.category,
          record.severity,
          record.status,
          record.sourceLayer,
          record.message,
          record.venue ?? null,
          record.instrumentId ?? null,
          record.streamKey ?? null,
          record.pluginId ?? null,
          record.occurrenceCount,
          record.firstSeenTs,
          record.lastSeenTs,
          record.resolvedTs ?? null,
          record.resolutionReason ?? null,
          record.metadata !== undefined ? JSON.stringify(record.metadata) : null,
        );
      }
      this.pruneSync(nowTs);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      for (const record of batch) {
        if (!this.pendingWrites.has(record.anomalyId)) {
          this.pendingWrites.set(record.anomalyId, record);
        }
      }
      throw error;
    }
  }

  private pruneSync(nowTs: number): void {
    const cutoffTs = Math.max(0, nowTs - this.retentionMs);
    this.pruneByAgeStmt.run(cutoffTs, cutoffTs);
    this.pruneByCountStmt.run(this.maxRows);
  }
}
