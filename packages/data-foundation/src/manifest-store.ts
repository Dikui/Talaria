import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ArchivePromotionReason, Timeframe } from "@talaria/types";
import { mergeCoverageIntervals, type BarCoverageInterval } from "./coverage-intervals.js";

export type PartitionDataKind = "bars" | "derivatives" | "liquidations" | "orderbook_summary";

export interface ColdPartitionEntry {
  readonly partitionId: string;
  readonly dataKind: PartitionDataKind;
  readonly venue: string;
  readonly instrumentId: string;
  readonly subKey: string; // timeframe for bars, kind for derivatives
  readonly monthKey: string; // YYYY-MM
  readonly filePath: string; // relative to dataDir
  readonly rowCount: number;
  readonly minTsEvent: number;
  readonly maxTsEvent: number;
  readonly minTsAvailable: number;
  readonly maxTsAvailable: number;
  readonly sha256: string;
  readonly fileSizeBytes?: number;
  readonly createdTs: number;
  readonly active: boolean;
}

export interface ManifestStoreOptions {
  readonly readOnly?: boolean;
}

/**
 * Partition metadata manifest (`data_manifest.sqlite`) in WAL mode.
 */
export class ManifestStore {
  readonly dbPath: string;
  private readonly readOnly: boolean;
  private readonly db: DatabaseSync | null;

  constructor(dataDir: string, options?: ManifestStoreOptions) {
    this.readOnly = options?.readOnly === true;
    this.dbPath = path.join(dataDir, "data_manifest.sqlite");
    if (this.readOnly) {
      this.db = existsSync(this.dbPath)
        ? new DatabaseSync(this.dbPath, { readOnly: true })
        : null;
      this.db?.exec("PRAGMA busy_timeout = 5000;");
    } else {
      mkdirSync(dataDir, { recursive: true });
      this.db = new DatabaseSync(this.dbPath);
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
      this.db.exec("PRAGMA busy_timeout = 5000;");
      this.initSchema();
    }
  }

  private requireWritableDb(): DatabaseSync {
    if (this.readOnly || !this.db) {
      throw new Error("ManifestStore is read-only");
    }
    return this.db;
  }

  private initSchema(): void {
    const db = this.requireWritableDb();
    db.exec(`
      CREATE TABLE IF NOT EXISTS cold_partitions (
        partition_id TEXT PRIMARY KEY,
        data_kind TEXT NOT NULL,
        venue TEXT NOT NULL,
        instrument_id TEXT NOT NULL,
        sub_key TEXT NOT NULL,
        month_key TEXT NOT NULL,
        file_path TEXT NOT NULL UNIQUE,
        row_count INTEGER NOT NULL,
        min_ts_event INTEGER NOT NULL,
        max_ts_event INTEGER NOT NULL,
        min_ts_available INTEGER NOT NULL,
        max_ts_available INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        file_size_bytes INTEGER,
        created_ts INTEGER NOT NULL,
        active INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS idx_cold_partitions_lookup
        ON cold_partitions (active, data_kind, instrument_id, sub_key, min_ts_available);

      CREATE TABLE IF NOT EXISTS archived_instruments (
        instrument_id TEXT PRIMARY KEY,
        reason TEXT NOT NULL,
        archived_ts INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS bar_coverage_intervals (
        instrument_id TEXT NOT NULL,
        timeframe TEXT NOT NULL,
        start_ts INTEGER NOT NULL,
        end_ts INTEGER NOT NULL,
        PRIMARY KEY (instrument_id, timeframe, start_ts)
      );
      CREATE INDEX IF NOT EXISTS idx_bar_coverage_lookup
        ON bar_coverage_intervals (instrument_id, timeframe, start_ts);

      CREATE TABLE IF NOT EXISTS cold_coverage_cache (
        cache_key TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        updated_ts INTEGER NOT NULL
      );
    `);
    this.ensureColumn("cold_partitions", "file_size_bytes", "INTEGER");
  }

  private ensureColumn(table: string, column: string, typeDef: string): void {
    const db = this.requireWritableDb();
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
    if (!cols.some((c) => c.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${typeDef}`);
    }
  }

  isArchivedInstrument(instrumentId: string): boolean {
    if (!this.db) return false;
    const row = this.db
      .prepare("SELECT 1 AS found FROM archived_instruments WHERE instrument_id = ? LIMIT 1")
      .get(instrumentId) as { found?: number } | undefined;
    return row?.found === 1;
  }

  markArchivedInstrument(
    instrumentId: string,
    reason: ArchivePromotionReason,
    archivedTs: number,
  ): boolean {
    const db = this.requireWritableDb();
    const result = db
      .prepare(
        `
        INSERT OR IGNORE INTO archived_instruments (instrument_id, reason, archived_ts)
        VALUES (?, ?, ?)
      `,
      )
      .run(instrumentId, reason, archivedTs);
    return Number.parseInt(String(result.changes), 10) > 0;
  }

  listArchivedInstrumentIds(): readonly string[] {
    if (!this.db) return [];
    const rows = this.db
      .prepare("SELECT instrument_id FROM archived_instruments ORDER BY instrument_id ASC")
      .all() as Array<{ instrument_id: string }>;
    return rows.map((r) => r.instrument_id);
  }

  deleteArchivedInstrumentData(instrumentId: string): {
    readonly deletedPartitions: number;
    readonly filePaths: readonly string[];
    readonly wasArchived: boolean;
  } {
    const db = this.requireWritableDb();
    db.exec("BEGIN IMMEDIATE");
    try {
      const wasArchived = this.isArchivedInstrument(instrumentId);
      const partRows = db
        .prepare("SELECT file_path FROM cold_partitions WHERE instrument_id = ?")
        .all(instrumentId) as Array<{ file_path: string }>;
      const delParts = db
        .prepare("DELETE FROM cold_partitions WHERE instrument_id = ?")
        .run(instrumentId);
      db
        .prepare("DELETE FROM archived_instruments WHERE instrument_id = ?")
        .run(instrumentId);
      db
        .prepare("DELETE FROM bar_coverage_intervals WHERE instrument_id = ?")
        .run(instrumentId);
      db
        .prepare("DELETE FROM cold_coverage_cache WHERE cache_key LIKE ? OR cache_key LIKE ?")
        .run(`bars:${instrumentId}:%`, `deriv:${instrumentId}:%`);
      db.exec("COMMIT");
      return {
        deletedPartitions: Number.parseInt(String(delParts.changes), 10),
        filePaths: partRows.map((r) => r.file_path),
        wasArchived: wasArchived || partRows.length > 0,
      };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  recordPartitions(partitions: readonly ColdPartitionEntry[]): void {
    if (partitions.length === 0) {
      return;
    }
    const db = this.requireWritableDb();
    db.exec("BEGIN IMMEDIATE");
    try {
      const stmt = db.prepare(`
        INSERT INTO cold_partitions (
          partition_id, data_kind, venue, instrument_id, sub_key, month_key,
          file_path, row_count, min_ts_event, max_ts_event,
          min_ts_available, max_ts_available, sha256, file_size_bytes, created_ts, active
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const p of partitions) {
        stmt.run(
          p.partitionId,
          p.dataKind,
          p.venue,
          p.instrumentId,
          p.subKey,
          p.monthKey,
          p.filePath,
          p.rowCount,
          p.minTsEvent,
          p.maxTsEvent,
          p.minTsAvailable,
          p.maxTsAvailable,
          p.sha256,
          p.fileSizeBytes ?? null,
          p.createdTs,
          p.active ? 1 : 0,
        );
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  listActivePartitions(filter?: {
    readonly dataKind?: PartitionDataKind;
    readonly instrumentId?: string;
    readonly subKey?: string;
    readonly maxMinTsAvailable?: number;
  }): readonly ColdPartitionEntry[] {
    if (!this.db) return [];
    const clauses: string[] = ["active = 1"];
    const params: (string | number)[] = [];

    if (filter?.dataKind !== undefined) {
      clauses.push("data_kind = ?");
      params.push(filter.dataKind);
    }
    if (filter?.instrumentId !== undefined) {
      clauses.push("instrument_id = ?");
      params.push(filter.instrumentId);
    }
    if (filter?.subKey !== undefined) {
      clauses.push("sub_key = ?");
      params.push(filter.subKey);
    }
    if (filter?.maxMinTsAvailable !== undefined) {
      clauses.push("min_ts_available <= ?");
      params.push(filter.maxMinTsAvailable);
    }

    const sql = `
      SELECT partition_id, data_kind, venue, instrument_id, sub_key, month_key,
             file_path, row_count, min_ts_event, max_ts_event,
             min_ts_available, max_ts_available, sha256, file_size_bytes, created_ts, active
      FROM cold_partitions
      WHERE ${clauses.join(" AND ")}
      ORDER BY min_ts_event ASC, created_ts ASC
    `;
    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[];
    return rows.map((r) => ({
      partitionId: r.partition_id as string,
      dataKind: r.data_kind as PartitionDataKind,
      venue: r.venue as string,
      instrumentId: r.instrument_id as string,
      subKey: r.sub_key as string,
      monthKey: r.month_key as string,
      filePath: r.file_path as string,
      rowCount: r.row_count as number,
      minTsEvent: r.min_ts_event as number,
      maxTsEvent: r.max_ts_event as number,
      minTsAvailable: r.min_ts_available as number,
      maxTsAvailable: r.max_ts_available as number,
      sha256: r.sha256 as string,
      ...(typeof r.file_size_bytes === "number" ? { fileSizeBytes: r.file_size_bytes } : {}),
      createdTs: r.created_ts as number,
      active: r.active === 1,
    }));
  }

  getMaxBarTsEvent(instrumentId: string, timeframe: Timeframe): number | null {
    if (!this.db) return null;
    const row = this.db
      .prepare(
        `
        SELECT MAX(max_ts_event) AS max_ts
        FROM cold_partitions
        WHERE active = 1 AND data_kind = 'bars' AND instrument_id = ? AND sub_key = ?
      `,
      )
      .get(instrumentId, timeframe) as { max_ts: number | null } | undefined;
    return typeof row?.max_ts === "number" ? row.max_ts : null;
  }

  listStoredInstrumentIds(): readonly string[] {
    if (!this.db) return [];
    const rows = this.db
      .prepare(
        `
        SELECT DISTINCT instrument_id
        FROM cold_partitions
        WHERE active = 1
        ORDER BY instrument_id ASC
      `,
      )
      .all() as Array<{ instrument_id: string }>;
    return rows.map((r) => r.instrument_id);
  }

  listBarTimeframesForInstrument(instrumentId: string): readonly Timeframe[] {
    if (!this.db) return [];
    const rows = this.db
      .prepare(
        `
        SELECT DISTINCT sub_key
        FROM cold_partitions
        WHERE active = 1 AND data_kind = 'bars' AND instrument_id = ?
      `,
      )
      .all(instrumentId) as Array<{ sub_key: string }>;
    return rows.map((r) => r.sub_key as Timeframe);
  }

  private getKindTsBounds(
    instrumentId: string,
    dataKind: PartitionDataKind,
  ): { readonly minTs: number | undefined; readonly maxTs: number | undefined } {
    if (!this.db) {
      return { minTs: undefined, maxTs: undefined };
    }
    const row = this.db
      .prepare(
        `
        SELECT MIN(min_ts_event) AS min_ts, MAX(max_ts_event) AS max_ts
        FROM cold_partitions
        WHERE active = 1 AND data_kind = ? AND instrument_id = ?
      `,
      )
      .get(dataKind, instrumentId) as { min_ts: number | null; max_ts: number | null } | undefined;
    return {
      minTs: typeof row?.min_ts === "number" ? row.min_ts : undefined,
      maxTs: typeof row?.max_ts === "number" ? row.max_ts : undefined,
    };
  }

  getMicrostructureCoverageSummary(instrumentId: string): {
    readonly earliestLiquidationTs: number | undefined;
    readonly latestLiquidationTs: number | undefined;
    readonly earliestOrderBookTs: number | undefined;
    readonly latestOrderBookTs: number | undefined;
  } {
    const liqBounds = this.getKindTsBounds(instrumentId, "liquidations");
    const obBounds = this.getKindTsBounds(instrumentId, "orderbook_summary");
    return {
      earliestLiquidationTs: liqBounds.minTs,
      latestLiquidationTs: liqBounds.maxTs,
      earliestOrderBookTs: obBounds.minTs,
      latestOrderBookTs: obBounds.maxTs,
    };
  }

  getCoverageSummary(instrumentId: string): {
    readonly earliestBarTs: number | undefined;
    readonly latestBarTs: number | undefined;
    readonly earliestDerivativeTs: number | undefined;
    readonly latestDerivativeTs: number | undefined;
    readonly earliestLiquidationTs: number | undefined;
    readonly latestLiquidationTs: number | undefined;
    readonly earliestOrderBookTs: number | undefined;
    readonly latestOrderBookTs: number | undefined;
    readonly knownBytesOnDisk: number;
    readonly unknownSizeFilePaths: readonly string[];
    readonly unknownSizeFiles: ReadonlyArray<{
      readonly partitionId: string;
      readonly filePath: string;
    }>;
    readonly filePaths: readonly string[];
  } {
    const barBounds = this.getKindTsBounds(instrumentId, "bars");
    const derivBounds = this.getKindTsBounds(instrumentId, "derivatives");
    const microBounds = this.getMicrostructureCoverageSummary(instrumentId);
    if (!this.db) {
      return {
        earliestBarTs: barBounds.minTs,
        latestBarTs: barBounds.maxTs,
        earliestDerivativeTs: derivBounds.minTs,
        latestDerivativeTs: derivBounds.maxTs,
        ...microBounds,
        knownBytesOnDisk: 0,
        unknownSizeFilePaths: [],
        unknownSizeFiles: [],
        filePaths: [],
      };
    }
    const sizeRow = this.db
      .prepare(
        "SELECT COALESCE(SUM(file_size_bytes), 0) AS total_bytes FROM cold_partitions WHERE active = 1 AND instrument_id = ? AND file_size_bytes IS NOT NULL",
      )
      .get(instrumentId) as { total_bytes?: number } | undefined;
    const unknownFiles = this.db
      .prepare(
        "SELECT partition_id, file_path FROM cold_partitions WHERE active = 1 AND instrument_id = ? AND file_size_bytes IS NULL",
      )
      .all(instrumentId) as Array<{ partition_id: string; file_path: string }>;
    const files = this.db
      .prepare(
        "SELECT file_path FROM cold_partitions WHERE active = 1 AND instrument_id = ?",
      )
      .all(instrumentId) as Array<{ file_path: string }>;

    return {
      earliestBarTs: barBounds.minTs,
      latestBarTs: barBounds.maxTs,
      earliestDerivativeTs: derivBounds.minTs,
      latestDerivativeTs: derivBounds.maxTs,
      ...microBounds,
      knownBytesOnDisk: typeof sizeRow?.total_bytes === "number" ? sizeRow.total_bytes : 0,
      unknownSizeFilePaths: unknownFiles.map((f) => f.file_path),
      unknownSizeFiles: unknownFiles.map((f) => ({
        partitionId: f.partition_id,
        filePath: f.file_path,
      })),
      filePaths: files.map((f) => f.file_path),
    };
  }

  backfillPartitionFileSizes(
    updates: ReadonlyArray<{ readonly partitionId: string; readonly fileSizeBytes: number }>,
  ): void {
    if (this.readOnly || !this.db || updates.length === 0) {
      return;
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const stmt = this.db.prepare(
        "UPDATE cold_partitions SET file_size_bytes = ? WHERE partition_id = ? AND file_size_bytes IS NULL",
      );
      for (const item of updates) {
        stmt.run(item.fileSizeBytes, item.partitionId);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getColdCoverageCache(cacheKey: string, fingerprint: string): string | null {
    if (!this.db) return null;
    try {
      const row = this.db
        .prepare(
          "SELECT payload_json FROM cold_coverage_cache WHERE cache_key = ? AND fingerprint = ? LIMIT 1",
        )
        .get(cacheKey, fingerprint) as { payload_json?: string } | undefined;
      return typeof row?.payload_json === "string" ? row.payload_json : null;
    } catch {
      return null;
    }
  }

  setColdCoverageCache(
    cacheKey: string,
    fingerprint: string,
    payloadJson: string,
    updatedTs: number,
  ): void {
    if (this.readOnly || !this.db) return;
    this.db
      .prepare(
        `
        INSERT INTO cold_coverage_cache (cache_key, fingerprint, payload_json, updated_ts)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(cache_key) DO UPDATE SET
          fingerprint = excluded.fingerprint,
          payload_json = excluded.payload_json,
          updated_ts = excluded.updated_ts
      `,
      )
      .run(cacheKey, fingerprint, payloadJson, updatedTs);
  }

  listCompactableBuckets(minPartitions = 4): ReadonlyArray<{
    readonly dataKind: PartitionDataKind;
    readonly instrumentId: string;
    readonly subKey: string;
    readonly monthKey: string;
    readonly partitionCount: number;
  }> {
    if (!this.db) return [];
    const rows = this.db
      .prepare(
        `
        SELECT data_kind, instrument_id, sub_key, month_key, COUNT(*) AS cnt
        FROM cold_partitions
        WHERE active = 1
        GROUP BY data_kind, instrument_id, sub_key, month_key
        HAVING COUNT(*) >= ?
        ORDER BY COUNT(*) DESC, month_key DESC, instrument_id ASC, sub_key ASC
      `,
      )
      .all(minPartitions) as Array<{
      data_kind: PartitionDataKind;
      instrument_id: string;
      sub_key: string;
      month_key: string;
      cnt: number;
    }>;
    return rows.map((r) => ({
      dataKind: r.data_kind,
      instrumentId: r.instrument_id,
      subKey: r.sub_key,
      monthKey: r.month_key,
      partitionCount: r.cnt,
    }));
  }

  listBucketPartitions(
    dataKind: PartitionDataKind,
    instrumentId: string,
    subKey: string,
    monthKey: string,
  ): readonly ColdPartitionEntry[] {
    if (!this.db) return [];
    const rows = this.db
      .prepare(
        `
        SELECT partition_id, data_kind, venue, instrument_id, sub_key, month_key,
               file_path, row_count, min_ts_event, max_ts_event,
               min_ts_available, max_ts_available, sha256, file_size_bytes, created_ts, active
        FROM cold_partitions
        WHERE active = 1
          AND data_kind = ?
          AND instrument_id = ?
          AND sub_key = ?
          AND month_key = ?
        ORDER BY min_ts_event ASC, created_ts ASC
      `,
      )
      .all(dataKind, instrumentId, subKey, monthKey) as Record<string, unknown>[];
    return rows.map((r) => ({
      partitionId: r.partition_id as string,
      dataKind: r.data_kind as PartitionDataKind,
      venue: r.venue as string,
      instrumentId: r.instrument_id as string,
      subKey: r.sub_key as string,
      monthKey: r.month_key as string,
      filePath: r.file_path as string,
      rowCount: r.row_count as number,
      minTsEvent: r.min_ts_event as number,
      maxTsEvent: r.max_ts_event as number,
      minTsAvailable: r.min_ts_available as number,
      maxTsAvailable: r.max_ts_available as number,
      sha256: r.sha256 as string,
      ...(typeof r.file_size_bytes === "number" ? { fileSizeBytes: r.file_size_bytes } : {}),
      createdTs: r.created_ts as number,
      active: r.active === 1,
    }));
  }

  replaceCompactedPartitions(
    oldPartitionIds: readonly string[],
    newPartition: ColdPartitionEntry,
  ): {
    readonly replaced: boolean;
    readonly oldFilePaths: readonly string[];
  } {
    if (oldPartitionIds.length === 0) {
      return { replaced: false, oldFilePaths: [] };
    }
    const db = this.requireWritableDb();
    const placeholders = oldPartitionIds.map(() => "?").join(", ");
    db.exec("BEGIN IMMEDIATE");
    try {
      const existingRows = db
        .prepare(
          `SELECT partition_id, file_path FROM cold_partitions WHERE active = 1 AND partition_id IN (${placeholders})`,
        )
        .all(...oldPartitionIds) as Array<{ partition_id: string; file_path: string }>;
      if (existingRows.length !== oldPartitionIds.length) {
        db.exec("ROLLBACK");
        return { replaced: false, oldFilePaths: [] };
      }

      db.prepare(
        `
        INSERT INTO cold_partitions (
          partition_id, data_kind, venue, instrument_id, sub_key, month_key,
          file_path, row_count, min_ts_event, max_ts_event,
          min_ts_available, max_ts_available, sha256, file_size_bytes, created_ts, active
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      ).run(
        newPartition.partitionId,
        newPartition.dataKind,
        newPartition.venue,
        newPartition.instrumentId,
        newPartition.subKey,
        newPartition.monthKey,
        newPartition.filePath,
        newPartition.rowCount,
        newPartition.minTsEvent,
        newPartition.maxTsEvent,
        newPartition.minTsAvailable,
        newPartition.maxTsAvailable,
        newPartition.sha256,
        newPartition.fileSizeBytes ?? null,
        newPartition.createdTs,
        newPartition.active ? 1 : 0,
      );

      db.prepare(`DELETE FROM cold_partitions WHERE partition_id IN (${placeholders})`).run(
        ...oldPartitionIds,
      );
      db.exec("COMMIT");
      return {
        replaced: true,
        oldFilePaths: existingRows.map((r) => r.file_path),
      };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  private readBarCoverageRaw(
    instrumentId: string,
    timeframe: Timeframe,
  ): BarCoverageInterval[] {
    if (!this.db) return [];
    const rows = this.db
      .prepare(
        `
        SELECT start_ts, end_ts
        FROM bar_coverage_intervals
        WHERE instrument_id = ? AND timeframe = ?
        ORDER BY start_ts ASC
      `,
      )
      .all(instrumentId, timeframe) as Array<{ start_ts: number; end_ts: number }>;
    return rows.map((r) => ({ startTs: r.start_ts, endTs: r.end_ts }));
  }

  getBarCoverage(instrumentId: string, timeframe: Timeframe): readonly BarCoverageInterval[] {
    return mergeCoverageIntervals(this.readBarCoverageRaw(instrumentId, timeframe));
  }

  recordBarCoverage(
    instrumentId: string,
    timeframe: Timeframe,
    intervals: readonly BarCoverageInterval[],
  ): void {
    if (this.readOnly) {
      return;
    }
    const additions = mergeCoverageIntervals(intervals);
    if (additions.length === 0) {
      return;
    }
    const db = this.requireWritableDb();
    db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.readBarCoverageRaw(instrumentId, timeframe);
      const merged = mergeCoverageIntervals([...existing, ...additions]);
      const unchanged =
        merged.length === existing.length &&
        merged.every(
          (item, idx) =>
            item.startTs === existing[idx]!.startTs && item.endTs === existing[idx]!.endTs,
        );
      if (!unchanged) {
        db
          .prepare("DELETE FROM bar_coverage_intervals WHERE instrument_id = ? AND timeframe = ?")
          .run(instrumentId, timeframe);
        const insertStmt = db.prepare(
          `
          INSERT INTO bar_coverage_intervals (instrument_id, timeframe, start_ts, end_ts)
          VALUES (?, ?, ?, ?)
        `,
        );
        for (const interval of merged) {
          insertStmt.run(instrumentId, timeframe, interval.startTs, interval.endTs);
        }
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.db?.close();
  }
}
