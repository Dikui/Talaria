import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BarRecordSchema,
  DerivativeRecordSchema,
  LiquidationRecordSchema,
  OrderBookSummaryRecordSchema,
  type ArchivePromotionReason,
  type BarRecord,
  type DerivativeKind,
  type DerivativeRecord,
  type LiquidationRecord,
  type LiquidationSide,
  type LiquidationSource,
  type OrderBookSummaryRecord,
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

export interface HotLiquidationRow {
  readonly rowId: number;
  readonly record: LiquidationRecord;
  readonly revision: number;
}

export interface HotOrderBookSummaryRow {
  readonly rowId: number;
  readonly record: OrderBookSummaryRecord;
  readonly revision: number;
}

export interface HotStoreStats {
  readonly hotBarCount: number;
  readonly hotDerivativeCount: number;
  readonly hotLiquidationCount?: number;
  readonly hotOrderBookSummaryCount?: number;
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
        value TEXT NOT NULL,
        next_funding_ts INTEGER,
        funding_interval_hours INTEGER,
        revision INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS idx_hot_derivs_lookup
        ON hot_derivatives (instrument_id, kind, ts_available, ts_event);

      CREATE TABLE IF NOT EXISTS hot_liquidations (
        row_id INTEGER PRIMARY KEY AUTOINCREMENT,
        instrument_id TEXT NOT NULL,
        ts_event INTEGER NOT NULL,
        ts_available INTEGER NOT NULL,
        side TEXT NOT NULL,
        price TEXT NOT NULL,
        qty TEXT NOT NULL,
        notional TEXT NOT NULL,
        source TEXT NOT NULL,
        event_id TEXT,
        revision INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS idx_hot_liquidations_lookup
        ON hot_liquidations (instrument_id, ts_available, ts_event);

      CREATE TABLE IF NOT EXISTS hot_orderbook_summaries (
        row_id INTEGER PRIMARY KEY AUTOINCREMENT,
        instrument_id TEXT NOT NULL,
        ts_event INTEGER NOT NULL,
        ts_available INTEGER NOT NULL,
        best_bid TEXT NOT NULL,
        best_ask TEXT NOT NULL,
        spread_bps TEXT NOT NULL,
        bid_depth_05_pct TEXT NOT NULL,
        ask_depth_05_pct TEXT NOT NULL,
        obi_05_pct TEXT NOT NULL,
        bid_depth_20_pct TEXT NOT NULL,
        ask_depth_20_pct TEXT NOT NULL,
        obi_20_pct TEXT NOT NULL,
        wall_band_pct TEXT NOT NULL,
        bid_wall_price TEXT NOT NULL,
        bid_wall_notional TEXT NOT NULL,
        ask_wall_price TEXT NOT NULL,
        ask_wall_notional TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS idx_hot_orderbook_summaries_lookup
        ON hot_orderbook_summaries (instrument_id, ts_available, ts_event);
    `);
    this.ensureColumn("hot_bars", "taker_buy_volume", "TEXT");
    this.ensureColumn("hot_bars", "taker_buy_quote_volume", "TEXT");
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
          instrument_id, timeframe, ts_event, ts_available,
          open, high, low, close, volume, quote_volume,
          taker_buy_volume, taker_buy_quote_volume, is_closed, revision
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
      `);
      for (const parsed of parsedBars) {
        stmt.run(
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
        instrument_id, kind, granularity, ts_event, ts_available,
        value, next_funding_ts, funding_interval_hours, revision
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const result = stmt.run(
      parsed.instrumentId,
      parsed.kind,
      parsed.granularity ?? null,
      parsed.tsEvent,
      parsed.tsAvailable,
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
          instrument_id, kind, granularity, ts_event, ts_available,
          value, next_funding_ts, funding_interval_hours, revision
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const parsed of parsedRecords) {
        stmt.run(
          parsed.instrumentId,
          parsed.kind,
          parsed.granularity ?? null,
          parsed.tsEvent,
          parsed.tsAvailable,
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

  appendLiquidation(record: LiquidationRecord): number {
    const parsed = LiquidationRecordSchema.parse(record);
    const stmt = this.db.prepare(`
      INSERT INTO hot_liquidations (
        instrument_id, ts_event, ts_available, side,
        price, qty, notional, source, event_id, revision
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const result = stmt.run(
      parsed.instrumentId,
      parsed.tsEvent,
      parsed.tsAvailable,
      parsed.side,
      parsed.price,
      parsed.qty,
      parsed.notional,
      parsed.source,
      parsed.eventId ?? null,
      parsed.revision ?? 1,
    );
    return Number.parseInt(String(result.lastInsertRowid), 10);
  }

  appendOrderBookSummary(record: OrderBookSummaryRecord): number {
    const parsed = OrderBookSummaryRecordSchema.parse(record);
    const stmt = this.db.prepare(`
      INSERT INTO hot_orderbook_summaries (
        instrument_id, ts_event, ts_available, best_bid, best_ask, spread_bps,
        bid_depth_05_pct, ask_depth_05_pct, obi_05_pct,
        bid_depth_20_pct, ask_depth_20_pct, obi_20_pct,
        wall_band_pct, bid_wall_price, bid_wall_notional,
        ask_wall_price, ask_wall_notional, revision
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const result = stmt.run(
      parsed.instrumentId,
      parsed.tsEvent,
      parsed.tsAvailable,
      parsed.bestBid,
      parsed.bestAsk,
      parsed.spreadBps,
      parsed.bidDepth05Pct,
      parsed.askDepth05Pct,
      parsed.obi05Pct,
      parsed.bidDepth20Pct,
      parsed.askDepth20Pct,
      parsed.obi20Pct,
      parsed.wallBandPct,
      parsed.bidWallPrice,
      parsed.bidWallNotional,
      parsed.askWallPrice,
      parsed.askWallNotional,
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
    const liqRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM hot_liquidations").get() as {
      cnt: number;
    };
    const obRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM hot_orderbook_summaries").get() as {
      cnt: number;
    };
    const hotBarCount = barRow.cnt;
    const hotDerivativeCount = derivRow.cnt;
    const hotLiquidationCount = liqRow.cnt;
    const hotOrderBookSummaryCount = obRow.cnt;
    return {
      hotBarCount,
      hotDerivativeCount,
      ...(hotLiquidationCount > 0 ? { hotLiquidationCount } : {}),
      ...(hotOrderBookSummaryCount > 0 ? { hotOrderBookSummaryCount } : {}),
      totalHotCount:
        hotBarCount + hotDerivativeCount + hotLiquidationCount + hotOrderBookSummaryCount,
    };
  }

  getMicrostructureTsBounds(instrumentId: string): {
    readonly earliestLiquidationTs: number | undefined;
    readonly latestLiquidationTs: number | undefined;
    readonly earliestOrderBookTs: number | undefined;
    readonly latestOrderBookTs: number | undefined;
  } {
    const liqRow = this.db
      .prepare(
        "SELECT MIN(ts_event) AS min_ts, MAX(ts_event) AS max_ts FROM hot_liquidations WHERE instrument_id = ?",
      )
      .get(instrumentId) as { min_ts: number | null; max_ts: number | null } | undefined;
    const obRow = this.db
      .prepare(
        "SELECT MIN(ts_event) AS min_ts, MAX(ts_event) AS max_ts FROM hot_orderbook_summaries WHERE instrument_id = ?",
      )
      .get(instrumentId) as { min_ts: number | null; max_ts: number | null } | undefined;
    return {
      earliestLiquidationTs: typeof liqRow?.min_ts === "number" ? liqRow.min_ts : undefined,
      latestLiquidationTs: typeof liqRow?.max_ts === "number" ? liqRow.max_ts : undefined,
      earliestOrderBookTs: typeof obRow?.min_ts === "number" ? obRow.min_ts : undefined,
      latestOrderBookTs: typeof obRow?.max_ts === "number" ? obRow.max_ts : undefined,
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
        UNION
        SELECT instrument_id FROM hot_liquidations
        UNION
        SELECT instrument_id FROM hot_orderbook_summaries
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
        SELECT row_id, instrument_id, kind, granularity, ts_event, ts_available,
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
        SELECT row_id, instrument_id, kind, granularity, ts_event, ts_available,
               value, next_funding_ts, funding_interval_hours, revision
        FROM hot_derivatives
        ORDER BY row_id ASC
      `,
      )
      .all() as Record<string, unknown>[];
    return rows.map((row) => mapHotDerivativeRow(row));
  }

  readLiquidationsForQuery(instrumentId: string, cutoffTs: number): readonly HotLiquidationRow[] {
    const rows = this.db
      .prepare(
        `
        SELECT row_id, instrument_id, ts_event, ts_available, side,
               price, qty, notional, source, event_id, revision
        FROM hot_liquidations
        WHERE instrument_id = ? AND ts_available <= ?
        ORDER BY row_id ASC
      `,
      )
      .all(instrumentId, cutoffTs) as Record<string, unknown>[];
    return rows.map((row) => mapHotLiquidationRow(row));
  }

  readOrderBookSummariesForQuery(
    instrumentId: string,
    cutoffTs: number,
  ): readonly HotOrderBookSummaryRow[] {
    const rows = this.db
      .prepare(
        `
        SELECT row_id, instrument_id, ts_event, ts_available, best_bid, best_ask, spread_bps,
               bid_depth_05_pct, ask_depth_05_pct, obi_05_pct,
               bid_depth_20_pct, ask_depth_20_pct, obi_20_pct,
               wall_band_pct, bid_wall_price, bid_wall_notional,
               ask_wall_price, ask_wall_notional, revision
        FROM hot_orderbook_summaries
        WHERE instrument_id = ? AND ts_available <= ?
        ORDER BY row_id ASC
      `,
      )
      .all(instrumentId, cutoffTs) as Record<string, unknown>[];
    return rows.map((row) => mapHotOrderBookSummaryRow(row));
  }

  readAllLiquidationsForFlush(): readonly HotLiquidationRow[] {
    const rows = this.db
      .prepare(
        `
        SELECT row_id, instrument_id, ts_event, ts_available, side,
               price, qty, notional, source, event_id, revision
        FROM hot_liquidations
        ORDER BY row_id ASC
      `,
      )
      .all() as Record<string, unknown>[];
    return rows.map((row) => mapHotLiquidationRow(row));
  }

  readAllOrderBookSummariesForFlush(): readonly HotOrderBookSummaryRow[] {
    const rows = this.db
      .prepare(
        `
        SELECT row_id, instrument_id, ts_event, ts_available, best_bid, best_ask, spread_bps,
               bid_depth_05_pct, ask_depth_05_pct, obi_05_pct,
               bid_depth_20_pct, ask_depth_20_pct, obi_20_pct,
               wall_band_pct, bid_wall_price, bid_wall_notional,
               ask_wall_price, ask_wall_notional, revision
        FROM hot_orderbook_summaries
        ORDER BY row_id ASC
      `,
      )
      .all() as Record<string, unknown>[];
    return rows.map((row) => mapHotOrderBookSummaryRow(row));
  }

  readRecentLiquidations(instrumentId: string, limit = 100): readonly LiquidationRecord[] {
    if (limit <= 0) {
      return [];
    }
    const rows = this.db
      .prepare(
        `
        WITH dedup AS (
          SELECT row_id, instrument_id, ts_event, ts_available, side,
                 price, qty, notional, source, event_id, revision,
                 ROW_NUMBER() OVER (
                   PARTITION BY COALESCE(
                     event_id,
                     instrument_id || '|' || CAST(ts_event AS TEXT) || '|' || side || '|' || price || '|' || qty
                   )
                   ORDER BY ts_available DESC, revision DESC, row_id DESC
                 ) AS rn
          FROM hot_liquidations
          WHERE instrument_id = ?
        )
        SELECT row_id, instrument_id, ts_event, ts_available, side,
               price, qty, notional, source, event_id, revision
        FROM dedup
        WHERE rn = 1
        ORDER BY ts_event DESC, row_id DESC
        LIMIT ?
      `,
      )
      .all(instrumentId, limit) as Record<string, unknown>[];
    return rows.reverse().map((row) => mapHotLiquidationRow(row).record);
  }

  readLatestOrderBookSummary(instrumentId: string): OrderBookSummaryRecord | null {
    const row = this.db
      .prepare(
        `
        SELECT row_id, instrument_id, ts_event, ts_available, best_bid, best_ask, spread_bps,
               bid_depth_05_pct, ask_depth_05_pct, obi_05_pct,
               bid_depth_20_pct, ask_depth_20_pct, obi_20_pct,
               wall_band_pct, bid_wall_price, bid_wall_notional,
               ask_wall_price, ask_wall_notional, revision
        FROM hot_orderbook_summaries
        WHERE instrument_id = ?
        ORDER BY ts_event DESC, row_id DESC
        LIMIT 1
      `,
      )
      .get(instrumentId) as Record<string, unknown> | undefined;
    return row ? mapHotOrderBookSummaryRow(row).record : null;
  }

  pruneFlushedRows(
    barRowIds: readonly number[],
    derivRowIds: readonly number[],
    liqRowIds: readonly number[] = [],
    obRowIds: readonly number[] = [],
  ): void {
    if (
      barRowIds.length === 0 &&
      derivRowIds.length === 0 &&
      liqRowIds.length === 0 &&
      obRowIds.length === 0
    ) {
      return;
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.deleteRowIds("hot_bars", barRowIds);
      this.deleteRowIds("hot_derivatives", derivRowIds);
      this.deleteRowIds("hot_liquidations", liqRowIds);
      this.deleteRowIds("hot_orderbook_summaries", obRowIds);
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
    liqRowIds: readonly number[] = [],
    obRowIds: readonly number[] = [],
  ): void {
    if (
      partitions.length === 0 &&
      barRowIds.length === 0 &&
      derivRowIds.length === 0 &&
      liqRowIds.length === 0 &&
      obRowIds.length === 0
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
        this.deleteRowIds("main.hot_liquidations", liqRowIds);
        this.deleteRowIds("main.hot_orderbook_summaries", obRowIds);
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
      const liqsDel = this.db
        .prepare("DELETE FROM hot_liquidations WHERE instrument_id = ?")
        .run(instrumentId);
      const obsDel = this.db
        .prepare("DELETE FROM hot_orderbook_summaries WHERE instrument_id = ?")
        .run(instrumentId);
      this.db.exec("COMMIT");
      return (
        Number.parseInt(String(barsDel.changes), 10) +
        Number.parseInt(String(derivsDel.changes), 10) +
        Number.parseInt(String(liqsDel.changes), 10) +
        Number.parseInt(String(obsDel.changes), 10)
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
    readonly liquidations: readonly LiquidationRecord[];
    readonly orderBookSummaries: readonly OrderBookSummaryRecord[];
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
              instrument_id, timeframe, ts_event, ts_available,
              open, high, low, close, volume, quote_volume,
              taker_buy_volume, taker_buy_quote_volume, is_closed, revision
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
          `);
          for (const b of params.bars) {
            const parsed = BarRecordSchema.parse(b);
            barStmt.run(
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
          }
        }

        if (params.derivatives.length > 0) {
          const derivStmt = this.db.prepare(`
            INSERT INTO main.hot_derivatives (
              instrument_id, kind, granularity, ts_event, ts_available,
              value, next_funding_ts, funding_interval_hours, revision
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);
          for (const d of params.derivatives) {
            const parsed = DerivativeRecordSchema.parse(d);
            derivStmt.run(
              parsed.instrumentId,
              parsed.kind,
              parsed.granularity ?? null,
              parsed.tsEvent,
              parsed.tsAvailable,
              parsed.value,
              parsed.nextFundingTs ?? null,
              parsed.fundingIntervalHours ?? null,
              parsed.revision ?? 1,
            );
          }
        }

        if (params.liquidations.length > 0) {
          const liqStmt = this.db.prepare(`
            INSERT INTO main.hot_liquidations (
              instrument_id, ts_event, ts_available, side,
              price, qty, notional, source, event_id, revision
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);
          for (const l of params.liquidations) {
            const parsed = LiquidationRecordSchema.parse(l);
            liqStmt.run(
              parsed.instrumentId,
              parsed.tsEvent,
              parsed.tsAvailable,
              parsed.side,
              parsed.price,
              parsed.qty,
              parsed.notional,
              parsed.source,
              parsed.eventId ?? null,
              parsed.revision ?? 1,
            );
          }
        }

        if (params.orderBookSummaries.length > 0) {
          const obStmt = this.db.prepare(`
            INSERT INTO main.hot_orderbook_summaries (
              instrument_id, ts_event, ts_available, best_bid, best_ask, spread_bps,
              bid_depth_05_pct, ask_depth_05_pct, obi_05_pct,
              bid_depth_20_pct, ask_depth_20_pct, obi_20_pct,
              wall_band_pct, bid_wall_price, bid_wall_notional,
              ask_wall_price, ask_wall_notional, revision
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);
          for (const ob of params.orderBookSummaries) {
            const parsed = OrderBookSummaryRecordSchema.parse(ob);
            obStmt.run(
              parsed.instrumentId,
              parsed.tsEvent,
              parsed.tsAvailable,
              parsed.bestBid,
              parsed.bestAsk,
              parsed.spreadBps,
              parsed.bidDepth05Pct,
              parsed.askDepth05Pct,
              parsed.obi05Pct,
              parsed.bidDepth20Pct,
              parsed.askDepth20Pct,
              parsed.obi20Pct,
              parsed.wallBandPct,
              parsed.bidWallPrice,
              parsed.bidWallNotional,
              parsed.askWallPrice,
              parsed.askWallNotional,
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
        this.db
          .prepare("DELETE FROM viewing_db.viewing_liquidations WHERE instrument_id = ?")
          .run(params.instrumentId);
        this.db
          .prepare("DELETE FROM viewing_db.viewing_orderbook_summaries WHERE instrument_id = ?")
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

function mapHotLiquidationRow(row: Record<string, unknown>): HotLiquidationRow {
  const revision = typeof row.revision === "number" ? row.revision : 1;
  const record = LiquidationRecordSchema.parse({
    instrumentId: row.instrument_id,
    tsEvent: row.ts_event,
    tsAvailable: row.ts_available,
    side: row.side as LiquidationSide,
    price: row.price,
    qty: row.qty,
    notional: row.notional,
    source: row.source as LiquidationSource,
    ...(row.event_id !== null && row.event_id !== undefined ? { eventId: row.event_id } : {}),
    revision,
  });
  return {
    rowId: row.row_id as number,
    record,
    revision,
  };
}

function mapHotOrderBookSummaryRow(row: Record<string, unknown>): HotOrderBookSummaryRow {
  const revision = typeof row.revision === "number" ? row.revision : 1;
  const record = OrderBookSummaryRecordSchema.parse({
    instrumentId: row.instrument_id,
    tsEvent: row.ts_event,
    tsAvailable: row.ts_available,
    bestBid: row.best_bid,
    bestAsk: row.best_ask,
    spreadBps: row.spread_bps,
    bidDepth05Pct: row.bid_depth_05_pct,
    askDepth05Pct: row.ask_depth_05_pct,
    obi05Pct: row.obi_05_pct,
    bidDepth20Pct: row.bid_depth_20_pct,
    askDepth20Pct: row.ask_depth_20_pct,
    obi20Pct: row.obi_20_pct,
    wallBandPct: row.wall_band_pct,
    bidWallPrice: row.bid_wall_price,
    bidWallNotional: row.bid_wall_notional,
    askWallPrice: row.ask_wall_price,
    askWallNotional: row.ask_wall_notional,
    revision,
  });
  return {
    rowId: row.row_id as number,
    record,
    revision,
  };
}
