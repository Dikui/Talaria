import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BarRecordSchema,
  DerivativeRecordSchema,
  type ArchivePromotionReason,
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
    this.db.exec("PRAGMA busy_timeout = 5000;");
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
        source_ts_available INTEGER,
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
        granularity TEXT,
        ts_event INTEGER NOT NULL,
        ts_available INTEGER NOT NULL,
        source_ts_available INTEGER,
        value TEXT NOT NULL,
        next_funding_ts INTEGER,
        funding_interval_hours INTEGER,
        revision INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS idx_hot_derivs_lookup
        ON hot_derivatives (instrument_id, kind, ts_available, ts_event);

      DROP TABLE IF EXISTS hot_liquidations;
      DROP TABLE IF EXISTS hot_orderbook_summaries;
    `);
    this.ensureColumn("hot_bars", "source_ts_available", "INTEGER");
    this.ensureColumn("hot_bars", "taker_buy_volume", "TEXT");
    this.ensureColumn("hot_bars", "taker_buy_quote_volume", "TEXT");
    this.ensureColumn("hot_derivatives", "source_ts_available", "INTEGER");
    this.ensureColumn("hot_derivatives", "granularity", "TEXT");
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
        instrument_id, timeframe, ts_event, ts_available, source_ts_available,
        open, high, low, close, volume, quote_volume,
        taker_buy_volume, taker_buy_quote_volume, is_closed, revision
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
    `);
    const result = stmt.run(
      parsed.instrumentId,
      parsed.timeframe,
      parsed.tsEvent,
      parsed.tsAvailable,
      parsed.sourceTsAvailable ?? null,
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

  appendBarsBatch(bars: readonly BarRecord[]): number {
    if (bars.length === 0) {
      return 0;
    }
    const parsedBars: BarRecord[] = [];
    for (const bar of bars) {
      const parsed = BarRecordSchema.parse(bar);
      if (!parsed.isClosed) {
        throw new Error("HotStore only accepts closed bars (isClosed = true)");
      }
      parsedBars.push(parsed);
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const stmt = this.db.prepare(`
        INSERT INTO hot_bars (
          instrument_id, timeframe, ts_event, ts_available, source_ts_available,
          open, high, low, close, volume, quote_volume,
          taker_buy_volume, taker_buy_quote_volume, is_closed, revision
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
      `);
      for (const parsed of parsedBars) {
        stmt.run(
          parsed.instrumentId,
          parsed.timeframe,
          parsed.tsEvent,
          parsed.tsAvailable,
          parsed.sourceTsAvailable ?? null,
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
      }
      this.db.exec("COMMIT");
      return parsedBars.length;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  appendDerivative(record: DerivativeRecord): number {
    const parsed = DerivativeRecordSchema.parse(record);
    const stmt = this.db.prepare(`
      INSERT INTO hot_derivatives (
        instrument_id, kind, granularity, ts_event, ts_available, source_ts_available,
        value, next_funding_ts, funding_interval_hours, revision
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const result = stmt.run(
      parsed.instrumentId,
      parsed.kind,
      parsed.granularity ?? null,
      parsed.tsEvent,
      parsed.tsAvailable,
      parsed.sourceTsAvailable ?? null,
      parsed.value,
      parsed.nextFundingTs ?? null,
      parsed.fundingIntervalHours ?? null,
      parsed.revision ?? 1,
    );
    return Number.parseInt(String(result.lastInsertRowid), 10);
  }

  appendDerivativesBatch(records: readonly DerivativeRecord[]): number {
    if (records.length === 0) {
      return 0;
    }
    const parsedRecords: DerivativeRecord[] = [];
    for (const record of records) {
      parsedRecords.push(DerivativeRecordSchema.parse(record));
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const stmt = this.db.prepare(`
        INSERT INTO hot_derivatives (
          instrument_id, kind, granularity, ts_event, ts_available, source_ts_available,
          value, next_funding_ts, funding_interval_hours, revision
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const parsed of parsedRecords) {
        stmt.run(
          parsed.instrumentId,
          parsed.kind,
          parsed.granularity ?? null,
          parsed.tsEvent,
          parsed.tsAvailable,
          parsed.sourceTsAvailable ?? null,
          parsed.value,
          parsed.nextFundingTs ?? null,
          parsed.fundingIntervalHours ?? null,
          parsed.revision ?? 1,
        );
      }
      this.db.exec("COMMIT");
      return parsedRecords.length;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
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

  listStoredInstrumentIds(): readonly string[] {
    const rows = this.db
      .prepare(
        `
        SELECT instrument_id FROM hot_bars
        UNION
        SELECT instrument_id FROM hot_derivatives
        ORDER BY instrument_id ASC
      `,
      )
      .all() as Array<{ instrument_id: string }>;
    return rows.map((r) => r.instrument_id);
  }

  listBarTimeframesForInstrument(instrumentId: string): readonly Timeframe[] {
    const rows = this.db
      .prepare("SELECT DISTINCT timeframe FROM hot_bars WHERE instrument_id = ?")
      .all(instrumentId) as Array<{ timeframe: string }>;
    return rows.map((r) => r.timeframe as Timeframe);
  }

  readBarTsEvents(instrumentId: string, timeframe: Timeframe): readonly number[] {
    const rows = this.db
      .prepare(
        `
        SELECT DISTINCT ts_event
        FROM hot_bars
        WHERE instrument_id = ? AND timeframe = ?
        ORDER BY ts_event ASC
      `,
      )
      .all(instrumentId, timeframe) as Array<{ ts_event: number }>;
    return rows.map((r) => r.ts_event);
  }

  getDerivativeTsBounds(instrumentId: string): {
    readonly earliestDerivativeTs: number | undefined;
    readonly latestDerivativeTs: number | undefined;
  } {
    const row = this.db
      .prepare("SELECT MIN(ts_event) AS min_ts, MAX(ts_event) AS max_ts FROM hot_derivatives WHERE instrument_id = ?")
      .get(instrumentId) as { min_ts: number | null; max_ts: number | null } | undefined;
    return {
      earliestDerivativeTs: typeof row?.min_ts === "number" ? row.min_ts : undefined,
      latestDerivativeTs: typeof row?.max_ts === "number" ? row.max_ts : undefined,
    };
  }

  getHotDerivativeStatsByKind(
    instrumentId: string,
  ): ReadonlyMap<
    DerivativeKind,
    {
      readonly earliestTs: number;
      readonly latestTs: number;
      readonly recordCount: number;
      readonly granularities: readonly string[];
    }
  > {
    const rows = this.db
      .prepare(
        `
        SELECT kind, MIN(ts_event) AS min_ts, MAX(ts_event) AS max_ts,
               COUNT(DISTINCT COALESCE(granularity, '') || '|' || CAST(ts_event AS TEXT)) AS cnt
        FROM hot_derivatives
        WHERE instrument_id = ?
        GROUP BY kind
      `,
      )
      .all(instrumentId) as Array<{
      kind: DerivativeKind;
      min_ts: number | null;
      max_ts: number | null;
      cnt: number;
    }>;
    const granRows = this.db
      .prepare(
        `
        SELECT DISTINCT kind, granularity
        FROM hot_derivatives
        WHERE instrument_id = ? AND granularity IS NOT NULL AND granularity != ''
      `,
      )
      .all(instrumentId) as Array<{ kind: DerivativeKind; granularity: string }>;
    const gransByKind = new Map<DerivativeKind, string[]>();
    for (const gr of granRows) {
      const list = gransByKind.get(gr.kind) ?? [];
      list.push(gr.granularity);
      gransByKind.set(gr.kind, list);
    }
    const out = new Map<
      DerivativeKind,
      {
        readonly earliestTs: number;
        readonly latestTs: number;
        readonly recordCount: number;
        readonly granularities: readonly string[];
      }
    >();
    for (const row of rows) {
      if (typeof row.min_ts === "number" && typeof row.max_ts === "number" && row.cnt > 0) {
        out.set(row.kind, {
          earliestTs: row.min_ts,
          latestTs: row.max_ts,
          recordCount: row.cnt,
          granularities: gransByKind.get(row.kind) ?? [],
        });
      }
    }
    return out;
  }

  readDerivativeKindTsEvents(
    instrumentId: string,
  ): ReadonlyArray<{ readonly kind: DerivativeKind; readonly granularity?: string; readonly tsEvent: number }> {
    const rows = this.db
      .prepare(
        `
        SELECT DISTINCT kind, granularity, ts_event
        FROM hot_derivatives
        WHERE instrument_id = ?
        ORDER BY kind ASC, ts_event ASC
      `,
      )
      .all(instrumentId) as Array<{ kind: DerivativeKind; granularity: string | null; ts_event: number }>;
    return rows.map((r) => ({
      kind: r.kind,
      ...(r.granularity ? { granularity: r.granularity } : {}),
      tsEvent: r.ts_event,
    }));
  }

  readBarsForQuery(
    instrumentId: string,
    timeframe: Timeframe,
    cutoffTs: number,
    useSourceTsAvailable = false,
  ): readonly HotBarRow[] {
    const availClause = useSourceTsAvailable
      ? "COALESCE(source_ts_available, ts_available) <= ?"
      : "ts_available <= ?";
    const rows = this.db
      .prepare(
        `
        SELECT row_id, instrument_id, timeframe, ts_event, ts_available, source_ts_available,
               open, high, low, close, volume, quote_volume,
               taker_buy_volume, taker_buy_quote_volume, is_closed, revision
        FROM hot_bars
        WHERE instrument_id = ? AND timeframe = ? AND ${availClause}
        ORDER BY row_id ASC
      `,
      )
      .all(instrumentId, timeframe, cutoffTs) as Record<string, unknown>[];
    return rows.map((row) => mapHotBarRow(row));
  }

  readBarsInEventRange(
    instrumentId: string,
    timeframe: Timeframe,
    minTsEvent: number,
    maxTsEvent: number,
    cutoffTs: number,
  ): readonly HotBarRow[] {
    const rows = this.db
      .prepare(
        `
        SELECT row_id, instrument_id, timeframe, ts_event, ts_available, source_ts_available,
               open, high, low, close, volume, quote_volume,
               taker_buy_volume, taker_buy_quote_volume, is_closed, revision
        FROM hot_bars
        WHERE instrument_id = ? AND timeframe = ? AND ts_available <= ? AND ts_event >= ? AND ts_event <= ?
        ORDER BY row_id ASC
      `,
      )
      .all(instrumentId, timeframe, cutoffTs, minTsEvent, maxTsEvent) as Record<string, unknown>[];
    return rows.map((row) => mapHotBarRow(row));
  }

  readBarsAtEvent(
    instrumentId: string,
    timeframe: Timeframe,
    tsEvent: number,
  ): readonly HotBarRow[] {
    const rows = this.db
      .prepare(
        `
        SELECT row_id, instrument_id, timeframe, ts_event, ts_available, source_ts_available,
               open, high, low, close, volume, quote_volume,
               taker_buy_volume, taker_buy_quote_volume, is_closed, revision
        FROM hot_bars
        WHERE instrument_id = ? AND timeframe = ? AND ts_event = ?
        ORDER BY row_id ASC
      `,
      )
      .all(instrumentId, timeframe, tsEvent) as Record<string, unknown>[];
    return rows.map((row) => mapHotBarRow(row));
  }

  readDerivativesForQuery(
    instrumentId: string,
    cutoffTs: number,
    useSourceTsAvailable = false,
  ): readonly HotDerivativeRow[] {
    const availClause = useSourceTsAvailable
      ? "COALESCE(source_ts_available, ts_available) <= ?"
      : "ts_available <= ?";
    const rows = this.db
      .prepare(
        `
        SELECT row_id, instrument_id, kind, granularity, ts_event, ts_available, source_ts_available,
               value, next_funding_ts, funding_interval_hours, revision
        FROM hot_derivatives
        WHERE instrument_id = ? AND ${availClause}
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
        SELECT row_id, instrument_id, timeframe, ts_event, ts_available, source_ts_available,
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
        SELECT row_id, instrument_id, kind, granularity, ts_event, ts_available, source_ts_available,
               value, next_funding_ts, funding_interval_hours, revision
        FROM hot_derivatives
        ORDER BY row_id ASC
      `,
      )
      .all() as Record<string, unknown>[];
    return rows.map((row) => mapHotDerivativeRow(row));
  }

  pruneFlushedRows(
    barRowIds: readonly number[],
    derivRowIds: readonly number[],
  ): void {
    if (barRowIds.length === 0 && derivRowIds.length === 0) {
      return;
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.deleteRowIds("hot_bars", barRowIds);
      this.deleteRowIds("hot_derivatives", derivRowIds);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private deleteRowIds(tableExpr: string, rowIds: readonly number[]): void {
    if (rowIds.length === 0) {
      return;
    }
    const stmt = this.db.prepare(`DELETE FROM ${tableExpr} WHERE row_id = ?`);
    for (const rowId of rowIds) {
      stmt.run(rowId);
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
    if (
      partitions.length === 0 &&
      barRowIds.length === 0 &&
      derivRowIds.length === 0
    ) {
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
              min_ts_available, max_ts_available, sha256, file_size_bytes, created_ts, active
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
              p.fileSizeBytes ?? null,
              p.createdTs,
              p.active ? 1 : 0,
            );
          }
        }
        this.deleteRowIds("main.hot_bars", barRowIds);
        this.deleteRowIds("main.hot_derivatives", derivRowIds);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    } finally {
      this.db.exec("DETACH DATABASE manifest_db");
    }
  }

  deleteInstrumentData(instrumentId: string): number {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const barsDel = this.db
        .prepare("DELETE FROM hot_bars WHERE instrument_id = ?")
        .run(instrumentId);
      const derivsDel = this.db
        .prepare("DELETE FROM hot_derivatives WHERE instrument_id = ?")
        .run(instrumentId);
      this.db.exec("COMMIT");
      return (
        Number.parseInt(String(barsDel.changes), 10) +
        Number.parseInt(String(derivsDel.changes), 10)
      );
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Atomically promotes an instrument to archived status:
   * inserts migrated Viewing Cache rows into `data_hot.sqlite`, registers the
   * instrument in `data_manifest.sqlite`, and removes its rows from `viewing_cache.sqlite`.
   */
  commitArchivePromotion(params: {
    readonly instrumentId: string;
    readonly reason: ArchivePromotionReason;
    readonly archivedTs: number;
    readonly manifestDbPath: string;
    readonly viewingCacheDbPath: string;
    readonly bars: readonly BarRecord[];
    readonly derivatives: readonly DerivativeRecord[];
  }): boolean {
    this.db.exec(`ATTACH DATABASE ${sqlStringLiteral(params.manifestDbPath)} AS manifest_db`);
    this.db.exec(`ATTACH DATABASE ${sqlStringLiteral(params.viewingCacheDbPath)} AS viewing_db`);
    try {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const existing = this.db
          .prepare(
            "SELECT 1 AS found FROM manifest_db.archived_instruments WHERE instrument_id = ? LIMIT 1",
          )
          .get(params.instrumentId) as { found?: number } | undefined;
        if (existing?.found === 1) {
          this.db.exec("ROLLBACK");
          return false;
        }

        if (params.bars.length > 0) {
          const barStmt = this.db.prepare(`
            INSERT INTO main.hot_bars (
              instrument_id, timeframe, ts_event, ts_available, source_ts_available,
              open, high, low, close, volume, quote_volume,
              taker_buy_volume, taker_buy_quote_volume, is_closed, revision
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
          `);
          for (const b of params.bars) {
            const parsed = BarRecordSchema.parse(b);
            barStmt.run(
              parsed.instrumentId,
              parsed.timeframe,
              parsed.tsEvent,
              parsed.tsAvailable,
              parsed.sourceTsAvailable ?? null,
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
          }
        }

        if (params.derivatives.length > 0) {
          const derivStmt = this.db.prepare(`
            INSERT INTO main.hot_derivatives (
              instrument_id, kind, granularity, ts_event, ts_available, source_ts_available,
              value, next_funding_ts, funding_interval_hours, revision
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);
          for (const d of params.derivatives) {
            const parsed = DerivativeRecordSchema.parse(d);
            derivStmt.run(
              parsed.instrumentId,
              parsed.kind,
              parsed.granularity ?? null,
              parsed.tsEvent,
              parsed.tsAvailable,
              parsed.sourceTsAvailable ?? null,
              parsed.value,
              parsed.nextFundingTs ?? null,
              parsed.fundingIntervalHours ?? null,
              parsed.revision ?? 1,
            );
          }
        }

        this.db
          .prepare(
            `
            INSERT OR IGNORE INTO manifest_db.archived_instruments (instrument_id, reason, archived_ts)
            VALUES (?, ?, ?)
          `,
          )
          .run(params.instrumentId, params.reason, params.archivedTs);

        this.db
          .prepare("DELETE FROM viewing_db.viewing_bars WHERE instrument_id = ?")
          .run(params.instrumentId);
        const hasCoverageTable = this.db
          .prepare(
            "SELECT 1 AS ok FROM viewing_db.sqlite_master WHERE type = 'table' AND name = 'viewing_bar_coverage' LIMIT 1",
          )
          .get() as { ok?: number } | undefined;
        if (hasCoverageTable?.ok === 1) {
          this.db
            .prepare("DELETE FROM viewing_db.viewing_bar_coverage WHERE instrument_id = ?")
            .run(params.instrumentId);
        }
        this.db
          .prepare("DELETE FROM viewing_db.viewing_derivatives WHERE instrument_id = ?")
          .run(params.instrumentId);

        this.db.exec("COMMIT");
        return true;
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    } finally {
      this.db.exec("DETACH DATABASE viewing_db");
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
    ...(typeof row.source_ts_available === "number"
      ? { sourceTsAvailable: row.source_ts_available }
      : {}),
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
    ...(typeof row.granularity === "string" && row.granularity.length > 0
      ? { granularity: row.granularity }
      : {}),
    tsEvent: row.ts_event,
    tsAvailable: row.ts_available,
    ...(typeof row.source_ts_available === "number"
      ? { sourceTsAvailable: row.source_ts_available }
      : {}),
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
