import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type PartitionDataKind = "bars" | "derivatives";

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
        created_ts INTEGER NOT NULL,
        active INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS idx_cold_partitions_lookup
        ON cold_partitions (active, data_kind, instrument_id, sub_key, min_ts_available);
    `);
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
          min_ts_available, max_ts_available, sha256, created_ts, active
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
             min_ts_available, max_ts_available, sha256, created_ts, active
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
      createdTs: r.created_ts as number,
      active: r.active === 1,
    }));
  }

  close(): void {
    this.db.close();
  }
}
