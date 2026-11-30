import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BarRecordSchema,
  DerivativeRecordSchema,
  type BarRecord,
  type DerivativeKind,
  type DerivativeRecord,
  type Timeframe,
} from "@talaria/types";
import { sqlStringLiteral } from "./duckdb-session.js";
import type { ColdPartitionEntry } from "./manifest-store.js";

export interface HotBarRow {
  readonly rowId: number;
  readonly bar: BarRecord;
  readonly revision: number;
}

export interface HotDerivativeRow {
  readonly rowId: number;
  readonly record: DerivativeRecord;
  readonly revision: number;
}

export interface HotStoreStats {
  readonly hotBarCount: number;
  readonly hotDerivativeCount: number;
  readonly totalHotCount: number;
}

/**
 * Append-only SQLite hot buffer (`data_hot.sqlite`) in WAL mode.
 * Stores only closed bars and derivative ticks with `(ts_event, ts_available)`.
 */
export class HotStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.dbPath = path.join(dataDir, "data_hot.sqlite");
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS hot_bars (
        row_id INTEGER PRIMARY KEY AUTOINCREMENT,
        instrument_id TEXT NOT NULL,
        timeframe TEXT NOT NULL,
        ts_event INTEGER NOT NULL,
        ts_available INTEGER NOT NULL,
        open TEXT NOT NULL,
        high TEXT NOT NULL,
        low TEXT NOT NULL,
        close TEXT NOT NULL,
        volume TEXT NOT NULL,
        quote_volume TEXT,
        taker_buy_volume TEXT,
        taker_buy_quote_volume TEXT,
        is_closed INTEGER NOT NULL CHECK (is_closed = 1),
        revision INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS idx_hot_bars_lookup
        ON hot_bars (instrument_id, timeframe, ts_available, ts_event);

      CREATE TABLE IF NOT EXISTS hot_derivatives (
        row_id INTEGER PRIMARY KEY AUTOINCREMENT,
        instrument_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        ts_event INTEGER NOT NULL,
        ts_available INTEGER NOT NULL,
        value TEXT NOT NULL,
        next_funding_ts INTEGER,
        funding_interval_hours INTEGER,
        revision INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS idx_hot_derivs_lookup
        ON hot_derivatives (instrument_id, kind, ts_available, ts_event);
    `);
    this.ensureColumn("hot_bars", "taker_buy_volume", "TEXT");
    this.ensureColumn("hot_bars", "taker_buy_quote_volume", "TEXT");
    this.ensureColumn("hot_derivatives", "funding_interval_hours", "INTEGER");
  }

  private ensureColumn(table: string, column: string, typeDef: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${typeDef}`);
    }
  }

  appendBar(bar: BarRecord): number {
    const parsed = BarRecordSchema.parse(bar);
    if (!parsed.isClosed) {
      throw new Error("HotStore only accepts closed bars (isClosed = true)");
    }
    const stmt = this.db.prepare(`
      INSERT INTO hot_bars (
        instrument_id, timeframe, ts_event, ts_available,
        open, high, low, close, volume, quote_volume,
        taker_buy_volume, taker_buy_quote_volume, is_closed, revision
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
    `);
    const result = stmt.run(
      parsed.instrumentId,
      parsed.timeframe,
      parsed.tsEvent,
      parsed.tsAvailable,
      parsed.open,
      parsed.high,
      parsed.low,
      parsed.close,
      parsed.volume,
      parsed.quoteVolume ?? null,
      parsed.takerBuyVolume ?? null,
      parsed.takerBuyQuoteVolume ?? null,
      parsed.revision ?? 1,
    );
    return Number.parseInt(String(result.lastInsertRowid), 10);
  }

  appendDerivative(record: DerivativeRecord): number {
    const parsed = DerivativeRecordSchema.parse(record);
    const stmt = this.db.prepare(`
      INSERT INTO hot_derivatives (
        instrument_id, kind, ts_event, ts_available,
        value, next_funding_ts, funding_interval_hours, revision
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const result = stmt.run(
      parsed.instrumentId,
      parsed.kind,
      parsed.tsEvent,
      parsed.tsAvailable,
      parsed.value,
      parsed.nextFundingTs ?? null,
      parsed.fundingIntervalHours ?? null,
      parsed.revision ?? 1,
    );
    return Number.parseInt(String(result.lastInsertRowid), 10);
  }

  getStats(): HotStoreStats {
    const barRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM hot_bars").get() as {
      cnt: number;
    };
    const derivRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM hot_derivatives").get() as {
      cnt: number;
    };
    const hotBarCount = barRow.cnt;
    const hotDerivativeCount = derivRow.cnt;
    return {
      hotBarCount,
      hotDerivativeCount,
      totalHotCount: hotBarCount + hotDerivativeCount,
    };
  }

  getMaxBarTsEvent(instrumentId: string, timeframe: Timeframe): number | null {
    const row = this.db
      .prepare(
        "SELECT MAX(ts_event) AS max_ts FROM hot_bars WHERE instrument_id = ? AND timeframe = ?",
      )
      .get(instrumentId, timeframe) as { max_ts: number | null } | undefined;
    return typeof row?.max_ts === "number" ? row.max_ts : null;
  }

  getLatestDerivativeEventTs(instrumentId: string, kind: DerivativeKind): number | null {
    const row = this.db
      .prepare(
        "SELECT MAX(ts_event) AS max_ts FROM hot_derivatives WHERE instrument_id = ? AND kind = ?",
      )
      .get(instrumentId, kind) as { max_ts: number | null } | undefined;
    return typeof row?.max_ts === "number" ? row.max_ts : null;
  }

  readBarsForQuery(
    instrumentId: string,
    timeframe: Timeframe,
    cutoffTs: number,
  ): readonly HotBarRow[] {
    const rows = this.db
      .prepare(
        `
        SELECT row_id, instrument_id, timeframe, ts_event, ts_available,
               open, high, low, close, volume, quote_volume,
               taker_buy_volume, taker_buy_quote_volume, is_closed, revision
        FROM hot_bars
        WHERE instrument_id = ? AND timeframe = ? AND ts_available <= ?
        ORDER BY row_id ASC
      `,
      )
      .all(instrumentId, timeframe, cutoffTs) as Record<string, unknown>[];
    return rows.map((row) => mapHotBarRow(row));
  }

  readDerivativesForQuery(instrumentId: string, cutoffTs: number): readonly HotDerivativeRow[] {
    const rows = this.db
      .prepare(
        `
        SELECT row_id, instrument_id, kind, ts_event, ts_available,
               value, next_funding_ts, funding_interval_hours, revision
        FROM hot_derivatives
        WHERE instrument_id = ? AND ts_available <= ?
        ORDER BY row_id ASC
      `,
      )
      .all(instrumentId, cutoffTs) as Record<string, unknown>[];
    return rows.map((row) => mapHotDerivativeRow(row));
  }

  readAllBarsForFlush(): readonly HotBarRow[] {
    const rows = this.db
      .prepare(
        `
        SELECT row_id, instrument_id, timeframe, ts_event, ts_available,
               open, high, low, close, volume, quote_volume,
               taker_buy_volume, taker_buy_quote_volume, is_closed, revision
        FROM hot_bars
        ORDER BY row_id ASC
      `,
      )
      .all() as Record<string, unknown>[];
    return rows.map((row) => mapHotBarRow(row));
  }

  readAllDerivativesForFlush(): readonly HotDerivativeRow[] {
    const rows = this.db
      .prepare(
        `
        SELECT row_id, instrument_id, kind, ts_event, ts_available,
               value, next_funding_ts, funding_interval_hours, revision
        FROM hot_derivatives
        ORDER BY row_id ASC
      `,
      )
      .all() as Record<string, unknown>[];
    return rows.map((row) => mapHotDerivativeRow(row));
  }

  pruneFlushedRows(barRowIds: readonly number[], derivRowIds: readonly number[]): void {
    if (barRowIds.length === 0 && derivRowIds.length === 0) {
      return;
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (barRowIds.length > 0) {
        const delBar = this.db.prepare("DELETE FROM hot_bars WHERE row_id = ?");
        for (const rowId of barRowIds) {
          delBar.run(rowId);
        }
      }
      if (derivRowIds.length > 0) {
        const delDeriv = this.db.prepare("DELETE FROM hot_derivatives WHERE row_id = ?");
        for (const rowId of derivRowIds) {
          delDeriv.run(rowId);
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Atomically records newly flushed cold partitions into `data_manifest.sqlite`
   * AND prunes the corresponding flushed hot rows in one SQLite transaction.
   */
  commitFlushWithManifest(
    manifestDbPath: string,
    partitions: readonly ColdPartitionEntry[],
    barRowIds: readonly number[],
    derivRowIds: readonly number[],
  ): void {
    if (partitions.length === 0 && barRowIds.length === 0 && derivRowIds.length === 0) {
      return;
    }
    this.db.exec(`ATTACH DATABASE ${sqlStringLiteral(manifestDbPath)} AS manifest_db`);
    try {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        if (partitions.length > 0) {
          const insertPart = this.db.prepare(`
            INSERT INTO manifest_db.cold_partitions (
              partition_id, data_kind, venue, instrument_id, sub_key, month_key,
              file_path, row_count, min_ts_event, max_ts_event,
              min_ts_available, max_ts_available, sha256, created_ts, active
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);
          for (const p of partitions) {
            insertPart.run(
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
        }
        if (barRowIds.length > 0) {
          const delBar = this.db.prepare("DELETE FROM main.hot_bars WHERE row_id = ?");
          for (const rowId of barRowIds) {
            delBar.run(rowId);
          }
        }
        if (derivRowIds.length > 0) {
          const delDeriv = this.db.prepare("DELETE FROM main.hot_derivatives WHERE row_id = ?");
          for (const rowId of derivRowIds) {
            delDeriv.run(rowId);
          }
        }
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    } finally {
      this.db.exec("DETACH DATABASE manifest_db");
    }
  }

  close(): void {
    this.db.close();
  }
}

function mapHotBarRow(row: Record<string, unknown>): HotBarRow {
  const revision = typeof row.revision === "number" ? row.revision : 1;
  const bar = BarRecordSchema.parse({
    instrumentId: row.instrument_id,
    timeframe: row.timeframe as Timeframe,
    tsEvent: row.ts_event,
    tsAvailable: row.ts_available,
    open: row.open,
    high: row.high,
    low: row.low,
    close: row.close,
    volume: row.volume,
    ...(row.quote_volume !== null && row.quote_volume !== undefined
      ? { quoteVolume: row.quote_volume }
      : {}),
    ...(row.taker_buy_volume !== null && row.taker_buy_volume !== undefined
      ? { takerBuyVolume: row.taker_buy_volume }
      : {}),
    ...(row.taker_buy_quote_volume !== null && row.taker_buy_quote_volume !== undefined
      ? { takerBuyQuoteVolume: row.taker_buy_quote_volume }
      : {}),
    isClosed: true,
    revision,
  });
  return {
    rowId: row.row_id as number,
    bar,
    revision,
  };
}

function mapHotDerivativeRow(row: Record<string, unknown>): HotDerivativeRow {
  const revision = typeof row.revision === "number" ? row.revision : 1;
  const record = DerivativeRecordSchema.parse({
    instrumentId: row.instrument_id,
    kind: row.kind as DerivativeKind,
    tsEvent: row.ts_event,
    tsAvailable: row.ts_available,
    value: row.value,
    ...(row.next_funding_ts !== null && row.next_funding_ts !== undefined
      ? { nextFundingTs: row.next_funding_ts }
      : {}),
    ...(row.funding_interval_hours !== null && row.funding_interval_hours !== undefined
      ? { fundingIntervalHours: row.funding_interval_hours }
      : {}),
    revision,
  });
  return {
    rowId: row.row_id as number,
    record,
    revision,
  };
}
