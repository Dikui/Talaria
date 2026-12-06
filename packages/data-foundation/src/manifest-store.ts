import { mkdirSync } from "node:fs";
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

/**
 * Partition metadata manifest (`data_manifest.sqlite`) in WAL mode.
 */
export class ManifestStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.dbPath = path.join(dataDir, "data_manifest.sqlite");
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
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
    `);
    this.ensureColumn("cold_partitions", "file_size_bytes", "INTEGER");
  }

  private ensureColumn(table: string, column: string, typeDef: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${typeDef}`);
    }
  }

  isArchivedInstrument(instrumentId: string): boolean {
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
    const result = this.db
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
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const wasArchived = this.isArchivedInstrument(instrumentId);
      const partRows = this.db
        .prepare("SELECT file_path FROM cold_partitions WHERE instrument_id = ?")
        .all(instrumentId) as Array<{ file_path: string }>;
      const delParts = this.db
        .prepare("DELETE FROM cold_partitions WHERE instrument_id = ?")
        .run(instrumentId);
      this.db
        .prepare("DELETE FROM archived_instruments WHERE instrument_id = ?")
        .run(instrumentId);
      this.db
        .prepare("DELETE FROM bar_coverage_intervals WHERE instrument_id = ?")
        .run(instrumentId);
      this.db.exec("COMMIT");
      return {
        deletedPartitions: Number.parseInt(String(delParts.changes), 10),
        filePaths: partRows.map((r) => r.file_path),
        wasArchived: wasArchived || partRows.length > 0,
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  recordPartitions(partitions: readonly ColdPartitionEntry[]): void {
    if (partitions.length === 0) {
      return;
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const stmt = this.db.prepare(`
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
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listActivePartitions(filter?: {
    readonly dataKind?: PartitionDataKind;
    readonly instrumentId?: string;
    readonly subKey?: string;
    readonly maxMinTsAvailable?: number;
  }): readonly ColdPartitionEntry[] {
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
    readonly filePaths: readonly string[];
  } {
    const barBounds = this.getKindTsBounds(instrumentId, "bars");
    const derivBounds = this.getKindTsBounds(instrumentId, "derivatives");
    const microBounds = this.getMicrostructureCoverageSummary(instrumentId);
    const sizeRow = this.db
      .prepare(
        "SELECT COALESCE(SUM(file_size_bytes), 0) AS total_bytes FROM cold_partitions WHERE active = 1 AND instrument_id = ? AND file_size_bytes IS NOT NULL",
      )
      .get(instrumentId) as { total_bytes?: number } | undefined;
    const unknownFiles = this.db
      .prepare(
        "SELECT file_path FROM cold_partitions WHERE active = 1 AND instrument_id = ? AND file_size_bytes IS NULL",
      )
      .all(instrumentId) as Array<{ file_path: string }>;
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
      filePaths: files.map((f) => f.file_path),
    };
  }

  private readBarCoverageRaw(
    instrumentId: string,
    timeframe: Timeframe,
  ): BarCoverageInterval[] {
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
    const additions = mergeCoverageIntervals(intervals);
    if (additions.length === 0) {
      return;
    }
    this.db.exec("BEGIN IMMEDIATE");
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
        this.db
          .prepare("DELETE FROM bar_coverage_intervals WHERE instrument_id = ? AND timeframe = ?")
          .run(instrumentId, timeframe);
        const insertStmt = this.db.prepare(
          `
          INSERT INTO bar_coverage_intervals (instrument_id, timeframe, start_ts, end_ts)
          VALUES (?, ?, ?, ?)
        `,
        );
        for (const interval of merged) {
          insertStmt.run(instrumentId, timeframe, interval.startTs, interval.endTs);
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}
