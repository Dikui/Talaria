import { existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BarRecordSchema,
  DerivativeRecordSchema,
  LiquidationRecordSchema,
  OrderBookSummaryRecordSchema,
  type BarRecord,
  type ClearViewingCacheResult,
  type DerivativeKind,
  type DerivativeRecord,
  type LiquidationRecord,
  type LiquidationSide,
  type LiquidationSource,
  type OrderBookSummaryRecord,
  type Timeframe,
  type ViewingCacheStats,
} from "@talaria/types";
import type {
  HotBarRow,
  HotDerivativeRow,
  HotLiquidationRow,
  HotOrderBookSummaryRow,
} from "./hot-store.js";
import { timeframeToMs } from "./decimal-normalize.js";

export const DEFAULT_VIEWING_CACHE_MAX_DAYS = 7;
export const DEFAULT_VIEWING_CACHE_MAX_BARS = 1_000;
const DEFAULT_MAX_DERIVATIVES_PER_KIND = 2_500;
const DEFAULT_MAX_LIQUIDATIONS_PER_INSTRUMENT = 1_000;
const DEFAULT_MAX_ORDERBOOK_SUMMARIES_PER_INSTRUMENT = 1_000;
const DAY_MS = 86_400_000;

export interface ViewingCacheStoreOptions {
  readonly maxRetentionDays?: number;
  readonly maxBarsPerInstrument?: number;
  readonly maxDerivativesPerKind?: number;
  readonly maxLiquidationsPerInstrument?: number;
  readonly maxOrderBookSummariesPerInstrument?: number;
}

export interface ViewingCacheMigrationBundle {
  readonly bars: readonly BarRecord[];
  readonly derivatives: readonly DerivativeRecord[];
  readonly liquidations: readonly LiquidationRecord[];
  readonly orderBookSummaries: readonly OrderBookSummaryRecord[];
}

/**
 * Dedicated rolling disk cache (`viewing_cache.sqlite`) for non-archived instrument browsing.
 * Physically isolated from `data_hot.sqlite`, `cold/`, and `data_manifest.sqlite`.
 */
export class ViewingCacheStore {
  readonly dbPath: string;
  readonly maxRetentionDays: number;
  readonly maxBarsPerInstrument: number;
  private readonly maxDerivativesPerKind: number;
  private readonly maxLiquidationsPerInstrument: number;
  private readonly maxOrderBookSummariesPerInstrument: number;
  private readonly db: DatabaseSync;

  constructor(dataDir: string, options: ViewingCacheStoreOptions = {}) {
    mkdirSync(dataDir, { recursive: true });
    this.dbPath = path.join(dataDir, "viewing_cache.sqlite");
    this.maxRetentionDays = options.maxRetentionDays ?? DEFAULT_VIEWING_CACHE_MAX_DAYS;
    this.maxBarsPerInstrument = options.maxBarsPerInstrument ?? DEFAULT_VIEWING_CACHE_MAX_BARS;
    this.maxDerivativesPerKind =
      options.maxDerivativesPerKind ?? DEFAULT_MAX_DERIVATIVES_PER_KIND;
    this.maxLiquidationsPerInstrument =
      options.maxLiquidationsPerInstrument ?? DEFAULT_MAX_LIQUIDATIONS_PER_INSTRUMENT;
    this.maxOrderBookSummariesPerInstrument =
      options.maxOrderBookSummariesPerInstrument ??
      DEFAULT_MAX_ORDERBOOK_SUMMARIES_PER_INSTRUMENT;

    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS viewing_bars (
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
      CREATE INDEX IF NOT EXISTS idx_viewing_bars_lookup
        ON viewing_bars (instrument_id, timeframe, ts_available, ts_event);
      CREATE INDEX IF NOT EXISTS idx_viewing_bars_evict
        ON viewing_bars (instrument_id, ts_event DESC, ts_available DESC, revision DESC, row_id DESC);
      CREATE INDEX IF NOT EXISTS idx_viewing_bars_tf_evict
        ON viewing_bars (instrument_id, timeframe, ts_event DESC, ts_available DESC, revision DESC, row_id DESC);

      CREATE TABLE IF NOT EXISTS viewing_derivatives (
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
      CREATE INDEX IF NOT EXISTS idx_viewing_derivs_lookup
        ON viewing_derivatives (instrument_id, kind, ts_available, ts_event);

      CREATE TABLE IF NOT EXISTS viewing_liquidations (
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
      CREATE INDEX IF NOT EXISTS idx_viewing_liqs_lookup
        ON viewing_liquidations (instrument_id, ts_available, ts_event);

      CREATE TABLE IF NOT EXISTS viewing_orderbook_summaries (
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
      CREATE INDEX IF NOT EXISTS idx_viewing_ob_lookup
        ON viewing_orderbook_summaries (instrument_id, ts_available, ts_event);
    `);
    this.ensureColumn("viewing_derivatives", "granularity", "TEXT");
  }

  private ensureColumn(table: string, column: string, typeDef: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${typeDef}`);
    }
  }

  private getAnchorMaxTsEvent(instrumentId: string): number | null {
    const row = this.db
      .prepare(
        `
        SELECT MAX(ts_val) AS max_ts FROM (
          SELECT MAX(ts_event) AS ts_val FROM viewing_bars WHERE instrument_id = ?
          UNION ALL
          SELECT MAX(ts_event) AS ts_val FROM viewing_derivatives WHERE instrument_id = ?
          UNION ALL
          SELECT MAX(ts_event) AS ts_val FROM viewing_liquidations WHERE instrument_id = ?
          UNION ALL
          SELECT MAX(ts_event) AS ts_val FROM viewing_orderbook_summaries WHERE instrument_id = ?
        )
      `,
      )
      .get(instrumentId, instrumentId, instrumentId, instrumentId) as
      | { max_ts: number | null }
      | undefined;
    return typeof row?.max_ts === "number" ? row.max_ts : null;
  }

  private getBarRetentionSpanMs(timeframe: Timeframe): number {
    const baseMs = this.maxRetentionDays * DAY_MS;
    if (timeframe === "1M") {
      return Math.max(baseMs, 28 * 31 * DAY_MS);
    }
    if (timeframe === "1w") {
      return Math.max(baseMs, 80 * 7 * DAY_MS);
    }
    return Math.max(baseMs, 220 * timeframeToMs(timeframe));
  }

  private evictBarsForTimeframe(
    instrumentId: string,
    timeframe: Timeframe,
    anchorMaxTs?: number | null,
  ): void {
    const resolvedAnchor =
      anchorMaxTs === undefined ? this.getAnchorMaxTsEvent(instrumentId) : anchorMaxTs;
    if (resolvedAnchor !== null) {
      const minKeepTs = resolvedAnchor - this.getBarRetentionSpanMs(timeframe);
      this.db
        .prepare("DELETE FROM viewing_bars WHERE instrument_id = ? AND timeframe = ? AND ts_event < ?")
        .run(instrumentId, timeframe, minKeepTs);
    }

    this.db
      .prepare(
        `
        DELETE FROM viewing_bars
        WHERE instrument_id = ? AND timeframe = ?
          AND row_id NOT IN (
            SELECT row_id FROM viewing_bars
            WHERE instrument_id = ? AND timeframe = ?
            ORDER BY ts_event DESC, ts_available DESC, revision DESC, row_id DESC
            LIMIT ?
          )
      `,
      )
      .run(instrumentId, timeframe, instrumentId, timeframe, this.maxBarsPerInstrument);
  }

  private evictNonBarsForInstrument(instrumentId: string, anchorMaxTs: number | null): void {
    if (anchorMaxTs !== null) {
      const minKeepTs = anchorMaxTs - this.maxRetentionDays * DAY_MS;
      this.db
        .prepare("DELETE FROM viewing_derivatives WHERE instrument_id = ? AND ts_event < ?")
        .run(instrumentId, minKeepTs);
      this.db
        .prepare("DELETE FROM viewing_liquidations WHERE instrument_id = ? AND ts_event < ?")
        .run(instrumentId, minKeepTs);
      this.db
        .prepare(
          "DELETE FROM viewing_orderbook_summaries WHERE instrument_id = ? AND ts_event < ?",
        )
        .run(instrumentId, minKeepTs);
    }

    const derivKinds = this.db
      .prepare("SELECT DISTINCT kind FROM viewing_derivatives WHERE instrument_id = ?")
      .all(instrumentId) as Array<{ kind: string }>;
    for (const { kind } of derivKinds) {
      this.db
        .prepare(
          `
          DELETE FROM viewing_derivatives
          WHERE instrument_id = ? AND kind = ?
            AND row_id NOT IN (
              SELECT row_id FROM viewing_derivatives
              WHERE instrument_id = ? AND kind = ?
              ORDER BY ts_event DESC, ts_available DESC, revision DESC, row_id DESC
              LIMIT ?
            )
        `,
        )
        .run(instrumentId, kind, instrumentId, kind, this.maxDerivativesPerKind);
    }

    this.db
      .prepare(
        `
        DELETE FROM viewing_liquidations
        WHERE instrument_id = ?
          AND row_id NOT IN (
            SELECT row_id FROM viewing_liquidations
            WHERE instrument_id = ?
            ORDER BY ts_event DESC, ts_available DESC, revision DESC, row_id DESC
            LIMIT ?
          )
      `,
      )
      .run(instrumentId, instrumentId, this.maxLiquidationsPerInstrument);

    this.db
      .prepare(
        `
        DELETE FROM viewing_orderbook_summaries
        WHERE instrument_id = ?
          AND row_id NOT IN (
            SELECT row_id FROM viewing_orderbook_summaries
            WHERE instrument_id = ?
            ORDER BY ts_event DESC, ts_available DESC, revision DESC, row_id DESC
            LIMIT ?
          )
      `,
      )
      .run(instrumentId, instrumentId, this.maxOrderBookSummariesPerInstrument);
  }

  private evictForInstrument(instrumentId: string): void {
    const anchorMaxTs = this.getAnchorMaxTsEvent(instrumentId);
    const tfs = this.db
      .prepare("SELECT DISTINCT timeframe FROM viewing_bars WHERE instrument_id = ?")
      .all(instrumentId) as Array<{ timeframe: string }>;
    for (const { timeframe } of tfs) {
      this.evictBarsForTimeframe(instrumentId, timeframe as Timeframe, anchorMaxTs);
    }
    this.evictNonBarsForInstrument(instrumentId, anchorMaxTs);
  }

  private runInTransaction(fn: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  appendBar(bar: BarRecord): number {
    const parsed = BarRecordSchema.parse(bar);
    if (!parsed.isClosed) {
      throw new Error("ViewingCacheStore only accepts closed bars (isClosed = true)");
    }
    let insertedId = 0;
    this.runInTransaction(() => {
      const result = this.db
        .prepare(
          `
          INSERT INTO viewing_bars (
            instrument_id, timeframe, ts_event, ts_available,
            open, high, low, close, volume, quote_volume,
            taker_buy_volume, taker_buy_quote_volume, is_closed, revision
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
        `,
        )
        .run(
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
      insertedId = Number.parseInt(String(result.lastInsertRowid), 10);
      this.evictBarsForTimeframe(parsed.instrumentId, parsed.timeframe);
    });
    return insertedId;
  }

  appendBars(bars: readonly BarRecord[]): number {
    if (bars.length === 0) {
      return 0;
    }
    const parsedBars = bars.map((bar) => {
      const parsed = BarRecordSchema.parse(bar);
      if (!parsed.isClosed) {
        throw new Error("ViewingCacheStore only accepts closed bars (isClosed = true)");
      }
      return parsed;
    });
    const touched = new Map<string, Set<Timeframe>>();
    this.runInTransaction(() => {
      const stmt = this.db.prepare(
        `
        INSERT INTO viewing_bars (
          instrument_id, timeframe, ts_event, ts_available,
          open, high, low, close, volume, quote_volume,
          taker_buy_volume, taker_buy_quote_volume, is_closed, revision
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
      `,
      );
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
        let tfSet = touched.get(parsed.instrumentId);
        if (!tfSet) {
          tfSet = new Set<Timeframe>();
          touched.set(parsed.instrumentId, tfSet);
        }
        tfSet.add(parsed.timeframe);
      }
      for (const [instrumentId, tfSet] of touched.entries()) {
        const anchorMaxTs = this.getAnchorMaxTsEvent(instrumentId);
        for (const tf of tfSet) {
          this.evictBarsForTimeframe(instrumentId, tf, anchorMaxTs);
        }
      }
    });
    return parsedBars.length;
  }

  appendDerivative(record: DerivativeRecord): number {
    const parsed = DerivativeRecordSchema.parse(record);
    let insertedId = 0;
    this.runInTransaction(() => {
      const result = this.db
        .prepare(
          `
          INSERT INTO viewing_derivatives (
            instrument_id, kind, granularity, ts_event, ts_available,
            value, next_funding_ts, funding_interval_hours, revision
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        )
        .run(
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
      insertedId = Number.parseInt(String(result.lastInsertRowid), 10);
      this.evictForInstrument(parsed.instrumentId);
    });
    return insertedId;
  }

  appendDerivatives(records: readonly DerivativeRecord[]): number {
    if (records.length === 0) {
      return 0;
    }
    const parsedRecords = records.map((record) => DerivativeRecordSchema.parse(record));
    const touched = new Set<string>();
    this.runInTransaction(() => {
      const stmt = this.db.prepare(
        `
        INSERT INTO viewing_derivatives (
          instrument_id, kind, granularity, ts_event, ts_available,
          value, next_funding_ts, funding_interval_hours, revision
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      );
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
        touched.add(parsed.instrumentId);
      }
      for (const instrumentId of touched) {
        this.evictForInstrument(instrumentId);
      }
    });
    return parsedRecords.length;
  }

  appendLiquidation(record: LiquidationRecord): number {
    const parsed = LiquidationRecordSchema.parse(record);
    let insertedId = 0;
    this.runInTransaction(() => {
      const result = this.db
        .prepare(
          `
          INSERT INTO viewing_liquidations (
            instrument_id, ts_event, ts_available, side,
            price, qty, notional, source, event_id, revision
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        )
        .run(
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
      insertedId = Number.parseInt(String(result.lastInsertRowid), 10);
      this.evictForInstrument(parsed.instrumentId);
    });
    return insertedId;
  }

  appendOrderBookSummary(record: OrderBookSummaryRecord): number {
    const parsed = OrderBookSummaryRecordSchema.parse(record);
    let insertedId = 0;
    this.runInTransaction(() => {
      const result = this.db
        .prepare(
          `
          INSERT INTO viewing_orderbook_summaries (
            instrument_id, ts_event, ts_available, best_bid, best_ask, spread_bps,
            bid_depth_05_pct, ask_depth_05_pct, obi_05_pct,
            bid_depth_20_pct, ask_depth_20_pct, obi_20_pct,
            wall_band_pct, bid_wall_price, bid_wall_notional,
            ask_wall_price, ask_wall_notional, revision
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        )
        .run(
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
      insertedId = Number.parseInt(String(result.lastInsertRowid), 10);
      this.evictForInstrument(parsed.instrumentId);
    });
    return insertedId;
  }

  getMaxBarTsEvent(instrumentId: string, timeframe: Timeframe): number | null {
    const row = this.db
      .prepare(
        "SELECT MAX(ts_event) AS max_ts FROM viewing_bars WHERE instrument_id = ? AND timeframe = ?",
      )
      .get(instrumentId, timeframe) as { max_ts: number | null } | undefined;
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
        FROM viewing_bars
        WHERE instrument_id = ? AND timeframe = ? AND ts_available <= ?
        ORDER BY row_id ASC
      `,
      )
      .all(instrumentId, timeframe, cutoffTs) as Record<string, unknown>[];
    return rows.map((row) => mapViewingBarRow(row));
  }

  readDerivativesForQuery(instrumentId: string, cutoffTs: number): readonly HotDerivativeRow[] {
    const rows = this.db
      .prepare(
        `
        SELECT row_id, instrument_id, kind, granularity, ts_event, ts_available,
               value, next_funding_ts, funding_interval_hours, revision
        FROM viewing_derivatives
        WHERE instrument_id = ? AND ts_available <= ?
        ORDER BY row_id ASC
      `,
      )
      .all(instrumentId, cutoffTs) as Record<string, unknown>[];
    return rows.map((row) => mapViewingDerivativeRow(row));
  }

  readLiquidationsForQuery(
    instrumentId: string,
    cutoffTs: number,
  ): readonly HotLiquidationRow[] {
    const rows = this.db
      .prepare(
        `
        SELECT row_id, instrument_id, ts_event, ts_available, side,
               price, qty, notional, source, event_id, revision
        FROM viewing_liquidations
        WHERE instrument_id = ? AND ts_available <= ?
        ORDER BY row_id ASC
      `,
      )
      .all(instrumentId, cutoffTs) as Record<string, unknown>[];
    return rows.map((row) => mapViewingLiquidationRow(row));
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
        FROM viewing_orderbook_summaries
        WHERE instrument_id = ? AND ts_available <= ?
        ORDER BY row_id ASC
      `,
      )
      .all(instrumentId, cutoffTs) as Record<string, unknown>[];
    return rows.map((row) => mapViewingOrderBookSummaryRow(row));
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
          FROM viewing_liquidations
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
    return rows.reverse().map((row) => mapViewingLiquidationRow(row).record);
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
        FROM viewing_orderbook_summaries
        WHERE instrument_id = ?
        ORDER BY ts_event DESC, row_id DESC
        LIMIT 1
      `,
      )
      .get(instrumentId) as Record<string, unknown> | undefined;
    return row ? mapViewingOrderBookSummaryRow(row).record : null;
  }

  getMicrostructureTsBounds(instrumentId: string): {
    readonly earliestLiquidationTs: number | undefined;
    readonly latestLiquidationTs: number | undefined;
    readonly earliestOrderBookTs: number | undefined;
    readonly latestOrderBookTs: number | undefined;
  } {
    const liqRow = this.db
      .prepare(
        "SELECT MIN(ts_event) AS min_ts, MAX(ts_event) AS max_ts FROM viewing_liquidations WHERE instrument_id = ?",
      )
      .get(instrumentId) as { min_ts: number | null; max_ts: number | null } | undefined;
    const obRow = this.db
      .prepare(
        "SELECT MIN(ts_event) AS min_ts, MAX(ts_event) AS max_ts FROM viewing_orderbook_summaries WHERE instrument_id = ?",
      )
      .get(instrumentId) as { min_ts: number | null; max_ts: number | null } | undefined;
    return {
      earliestLiquidationTs: typeof liqRow?.min_ts === "number" ? liqRow.min_ts : undefined,
      latestLiquidationTs: typeof liqRow?.max_ts === "number" ? liqRow.max_ts : undefined,
      earliestOrderBookTs: typeof obRow?.min_ts === "number" ? obRow.min_ts : undefined,
      latestOrderBookTs: typeof obRow?.max_ts === "number" ? obRow.max_ts : undefined,
    };
  }

  listStoredInstrumentIds(): readonly string[] {
    const rows = this.db
      .prepare(
        `
        SELECT instrument_id FROM viewing_bars
        UNION
        SELECT instrument_id FROM viewing_derivatives
        UNION
        SELECT instrument_id FROM viewing_liquidations
        UNION
        SELECT instrument_id FROM viewing_orderbook_summaries
        ORDER BY instrument_id ASC
      `,
      )
      .all() as Array<{ instrument_id: string }>;
    return rows.map((r) => r.instrument_id);
  }

  readAllForInstrument(instrumentId: string): ViewingCacheMigrationBundle {
    const barRows = this.db
      .prepare(
        `
        SELECT row_id, instrument_id, timeframe, ts_event, ts_available,
               open, high, low, close, volume, quote_volume,
               taker_buy_volume, taker_buy_quote_volume, is_closed, revision
        FROM viewing_bars
        WHERE instrument_id = ?
        ORDER BY row_id ASC
      `,
      )
      .all(instrumentId) as Record<string, unknown>[];
    const derivRows = this.db
      .prepare(
        `
        SELECT row_id, instrument_id, kind, granularity, ts_event, ts_available,
               value, next_funding_ts, funding_interval_hours, revision
        FROM viewing_derivatives
        WHERE instrument_id = ?
        ORDER BY row_id ASC
      `,
      )
      .all(instrumentId) as Record<string, unknown>[];
    const liqRows = this.db
      .prepare(
        `
        SELECT row_id, instrument_id, ts_event, ts_available, side,
               price, qty, notional, source, event_id, revision
        FROM viewing_liquidations
        WHERE instrument_id = ?
        ORDER BY row_id ASC
      `,
      )
      .all(instrumentId) as Record<string, unknown>[];
    const obRows = this.db
      .prepare(
        `
        SELECT row_id, instrument_id, ts_event, ts_available, best_bid, best_ask, spread_bps,
               bid_depth_05_pct, ask_depth_05_pct, obi_05_pct,
               bid_depth_20_pct, ask_depth_20_pct, obi_20_pct,
               wall_band_pct, bid_wall_price, bid_wall_notional,
               ask_wall_price, ask_wall_notional, revision
        FROM viewing_orderbook_summaries
        WHERE instrument_id = ?
        ORDER BY row_id ASC
      `,
      )
      .all(instrumentId) as Record<string, unknown>[];

    return {
      bars: barRows.map((r) => mapViewingBarRow(r).bar),
      derivatives: derivRows.map((r) => mapViewingDerivativeRow(r).record),
      liquidations: liqRows.map((r) => mapViewingLiquidationRow(r).record),
      orderBookSummaries: obRows.map((r) => mapViewingOrderBookSummaryRow(r).record),
    };
  }

  getStats(): ViewingCacheStats {
    const instrumentIds = [...this.listStoredInstrumentIds()];
    const barCount = (
      this.db.prepare("SELECT COUNT(*) AS cnt FROM viewing_bars").get() as { cnt: number }
    ).cnt;
    const derivativeCount = (
      this.db.prepare("SELECT COUNT(*) AS cnt FROM viewing_derivatives").get() as { cnt: number }
    ).cnt;
    const liquidationCount = (
      this.db.prepare("SELECT COUNT(*) AS cnt FROM viewing_liquidations").get() as { cnt: number }
    ).cnt;
    const orderBookSummaryCount = (
      this.db.prepare("SELECT COUNT(*) AS cnt FROM viewing_orderbook_summaries").get() as {
        cnt: number;
      }
    ).cnt;
    const totalRowCount =
      barCount + derivativeCount + liquidationCount + orderBookSummaryCount;

    let bytesOnDisk = 0;
    for (const candidate of [this.dbPath, `${this.dbPath}-wal`, `${this.dbPath}-shm`]) {
      if (existsSync(candidate)) {
        bytesOnDisk += statSync(candidate).size;
      }
    }

    return {
      instrumentIds,
      instrumentCount: instrumentIds.length,
      barCount,
      derivativeCount,
      liquidationCount,
      orderBookSummaryCount,
      totalRowCount,
      bytesOnDisk,
      maxRetentionDays: this.maxRetentionDays,
      maxBarsPerInstrument: this.maxBarsPerInstrument,
    };
  }

  clear(instrumentId?: string): ClearViewingCacheResult {
    const before = this.getStats();
    let clearedInstrumentIds: string[];
    let clearedRowCount = 0;

    if (instrumentId !== undefined) {
      const counts = this.db
        .prepare(
          `
          SELECT
            (SELECT COUNT(*) FROM viewing_bars WHERE instrument_id = ?) +
            (SELECT COUNT(*) FROM viewing_derivatives WHERE instrument_id = ?) +
            (SELECT COUNT(*) FROM viewing_liquidations WHERE instrument_id = ?) +
            (SELECT COUNT(*) FROM viewing_orderbook_summaries WHERE instrument_id = ?) AS total
        `,
        )
        .get(instrumentId, instrumentId, instrumentId, instrumentId) as { total: number };
      clearedRowCount = counts.total;
      clearedInstrumentIds = clearedRowCount > 0 ? [instrumentId] : [];
      this.runInTransaction(() => {
        this.db.prepare("DELETE FROM viewing_bars WHERE instrument_id = ?").run(instrumentId);
        this.db
          .prepare("DELETE FROM viewing_derivatives WHERE instrument_id = ?")
          .run(instrumentId);
        this.db
          .prepare("DELETE FROM viewing_liquidations WHERE instrument_id = ?")
          .run(instrumentId);
        this.db
          .prepare("DELETE FROM viewing_orderbook_summaries WHERE instrument_id = ?")
          .run(instrumentId);
      });
    } else {
      clearedInstrumentIds = [...before.instrumentIds];
      clearedRowCount = before.totalRowCount;
      this.runInTransaction(() => {
        this.db.exec("DELETE FROM viewing_bars");
        this.db.exec("DELETE FROM viewing_derivatives");
        this.db.exec("DELETE FROM viewing_liquidations");
        this.db.exec("DELETE FROM viewing_orderbook_summaries");
      });
    }

    return {
      clearedInstrumentIds,
      clearedRowCount,
      remainingStats: this.getStats(),
    };
  }

  close(): void {
    this.db.close();
  }
}

function mapViewingBarRow(row: Record<string, unknown>): HotBarRow {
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

function mapViewingDerivativeRow(row: Record<string, unknown>): HotDerivativeRow {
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

function mapViewingLiquidationRow(row: Record<string, unknown>): HotLiquidationRow {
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

function mapViewingOrderBookSummaryRow(row: Record<string, unknown>): HotOrderBookSummaryRow {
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
