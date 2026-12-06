import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync } from "node:fs";
import path from "node:path";
import type { DuckDBConnection } from "@duckdb/node-api";
import {
  TIMEFRAMES,
  type BarRecord,
  type DerivativeKind,
  type DerivativeRecord,
  type Instrument,
  type LiquidationRecord,
  type OrderBookSummaryRecord,
  type PitQueryOptions,
  type PointInTimeView,
  type Timeframe,
} from "@talaria/types";
import {
  assertSafePathSegment,
  instrumentStorageSlug,
  resolvePathInsideRoot,
} from "./catalog.js";
import {
  alignDecimalToScale,
  barQuoteStorageScale,
  bigintToSafeInt,
  derivativeScaleForKind,
  timeframeToMs,
} from "./decimal-normalize.js";
import {
  DuckDbSession,
  mapDuckBarRow,
  mapDuckDerivativeRow,
  mapDuckLiquidationRow,
  mapDuckOrderBookSummaryRow,
  sha256File,
  sqlStringLiteral,
} from "./duckdb-session.js";
import type {
  HotBarRow,
  HotDerivativeRow,
  HotLiquidationRow,
  HotOrderBookSummaryRow,
} from "./hot-store.js";
import type { ColdPartitionEntry, PartitionDataKind } from "./manifest-store.js";

function computeTimeBounds<T>(
  rows: readonly T[],
  getTsEvent: (item: T) => number,
  getTsAvailable: (item: T) => number,
): {
  minTsEvent: number;
  maxTsEvent: number;
  minTsAvailable: number;
  maxTsAvailable: number;
} {
  let minTsEvent = getTsEvent(rows[0]!);
  let maxTsEvent = minTsEvent;
  let minTsAvailable = getTsAvailable(rows[0]!);
  let maxTsAvailable = minTsAvailable;
  for (const row of rows) {
    const te = getTsEvent(row);
    const ta = getTsAvailable(row);
    if (te < minTsEvent) minTsEvent = te;
    if (te > maxTsEvent) maxTsEvent = te;
    if (ta < minTsAvailable) minTsAvailable = ta;
    if (ta > maxTsAvailable) maxTsAvailable = ta;
  }
  return { minTsEvent, maxTsEvent, minTsAvailable, maxTsAvailable };
}

/**
 * DuckDB-backed Parquet cold-store exporter and bitemporal ASOF JOIN query engine.
 */
export class ColdStore {
  private readonly dataDir: string;
  private readonly session: DuckDbSession;

  constructor(dataDir: string, session: DuckDbSession = new DuckDbSession()) {
    this.dataDir = dataDir;
    this.session = session;
  }

  private async stageBarsTable(
    conn: DuckDBConnection,
    tableName: string,
    instrument: Instrument,
    rows: readonly HotBarRow[],
    includeSourceRank: boolean,
  ): Promise<void> {
    const priceScale = instrument.priceScale;
    const qtyScale = instrument.qtyScale;
    const qScale = barQuoteStorageScale(instrument);
    const rankCol = includeSourceRank ? ", source_rank INTEGER" : "";
    const rankBind = includeSourceRank ? ", $15" : "";

    await conn.run(`
      CREATE TEMP TABLE ${tableName} (
        instrument_id VARCHAR,
        timeframe VARCHAR,
        ts_event BIGINT,
        ts_available BIGINT,
        open DECIMAL(18, ${priceScale}),
        high DECIMAL(18, ${priceScale}),
        low DECIMAL(18, ${priceScale}),
        close DECIMAL(18, ${priceScale}),
        volume DECIMAL(18, ${qtyScale}),
        quote_volume DECIMAL(38, ${qScale}),
        taker_buy_volume DECIMAL(18, ${qtyScale}),
        taker_buy_quote_volume DECIMAL(38, ${qScale}),
        is_closed BOOLEAN,
        revision INTEGER
        ${rankCol}
      )
    `);
    const stmt = await conn.prepare(`
      INSERT INTO ${tableName} VALUES (
        $1, $2, $3, $4,
        CAST($5 AS DECIMAL(18, ${priceScale})),
        CAST($6 AS DECIMAL(18, ${priceScale})),
        CAST($7 AS DECIMAL(18, ${priceScale})),
        CAST($8 AS DECIMAL(18, ${priceScale})),
        CAST($9 AS DECIMAL(18, ${qtyScale})),
        CAST($10 AS DECIMAL(38, ${qScale})),
        CAST($11 AS DECIMAL(18, ${qtyScale})),
        CAST($12 AS DECIMAL(38, ${qScale})),
        $13, $14
        ${rankBind}
      )
    `);
    if (rows.length === 0) {
      stmt.destroySync();
      return;
    }
    await conn.run("BEGIN TRANSACTION");
    try {
      try {
        for (const item of rows) {
          const b = item.bar;
          stmt.bindVarchar(1, b.instrumentId);
          stmt.bindVarchar(2, b.timeframe);
          stmt.bindBigInt(3, BigInt(b.tsEvent));
          stmt.bindBigInt(4, BigInt(b.tsAvailable));
          stmt.bindVarchar(5, b.open);
          stmt.bindVarchar(6, b.high);
          stmt.bindVarchar(7, b.low);
          stmt.bindVarchar(8, b.close);
          stmt.bindVarchar(9, b.volume);
          if (b.quoteVolume !== undefined) {
            stmt.bindVarchar(10, b.quoteVolume);
          } else {
            stmt.bindNull(10);
          }
          if (b.takerBuyVolume !== undefined) {
            stmt.bindVarchar(11, b.takerBuyVolume);
          } else {
            stmt.bindNull(11);
          }
          if (b.takerBuyQuoteVolume !== undefined) {
            stmt.bindVarchar(12, b.takerBuyQuoteVolume);
          } else {
            stmt.bindNull(12);
          }
          stmt.bindBoolean(13, b.isClosed);
          stmt.bindInteger(14, item.revision);
          if (includeSourceRank) {
            stmt.bindInteger(15, item.rowId);
          }
          await stmt.run();
          stmt.clearBindings();
        }
      } finally {
        stmt.destroySync();
      }
      await conn.run("COMMIT");
    } catch (error) {
      await conn.run("ROLLBACK").catch(() => {});
      throw error;
    }
  }

  private async exportParquetAtomic(
    dataKind: PartitionDataKind,
    instrument: Instrument,
    subKey: string,
    monthKey: string,
    createdTs: number,
    writeTableAndCopy: (conn: DuckDBConnection, tmpAbsPath: string) => Promise<void>,
    rowCount: number,
    bounds: ReturnType<typeof computeTimeBounds>,
  ): Promise<ColdPartitionEntry> {
    const prefixMap: Record<PartitionDataKind, string> = {
      bars: "bars",
      derivatives: "deriv",
      liquidations: "liq",
      orderbook_summary: "ob",
    };
    const prefix = prefixMap[dataKind];
    const safeVenue = assertSafePathSegment(instrument.venue, "venue");
    const safeId = assertSafePathSegment(
      instrument.instrumentId.replaceAll(":", "-"),
      "instrumentId",
    );
    const slug = instrumentStorageSlug(instrument.instrumentId);
    const safeSubKey = assertSafePathSegment(subKey, "subKey");
    const safeMonthKey = assertSafePathSegment(monthKey, "monthKey");
    const partitionId = `${prefix}-${safeId}-${safeSubKey}-${safeMonthKey}-${createdTs}-${randomUUID().slice(0, 8)}`;
    const relDir =
      dataKind === "liquidations" || dataKind === "orderbook_summary"
        ? path.posix.join("cold", safeVenue, slug, dataKind, safeMonthKey)
        : path.posix.join("cold", safeVenue, slug, dataKind, safeSubKey, safeMonthKey);
    const absDir = resolvePathInsideRoot(this.dataDir, relDir);
    mkdirSync(absDir, { recursive: true });

    const fileName = `part-${createdTs}-${randomUUID().slice(0, 8)}.parquet`;
    const relPath = path.posix.join(relDir, fileName);
    const finalAbsPath = resolvePathInsideRoot(this.dataDir, relPath);
    const tmpAbsPath = resolvePathInsideRoot(this.dataDir, path.posix.join(relDir, `.${fileName}.tmp`));

    await this.session.withConnection(async (conn) => {
      await writeTableAndCopy(conn, tmpAbsPath);
    });

    renameSync(tmpAbsPath, finalAbsPath);
    const sha256 = sha256File(finalAbsPath);

    return {
      partitionId,
      dataKind,
      venue: instrument.venue,
      instrumentId: instrument.instrumentId,
      subKey,
      monthKey,
      filePath: relPath,
      rowCount,
      ...bounds,
      sha256,
      createdTs,
      active: true,
    };
  }

  async exportBarsPartition(
    instrument: Instrument,
    timeframe: Timeframe,
    monthKey: string,
    rows: readonly HotBarRow[],
    createdTs: number,
  ): Promise<ColdPartitionEntry> {
    if (rows.length === 0) {
      throw new Error("Cannot export empty bar partition");
    }
    const bounds = computeTimeBounds(
      rows,
      (r) => r.bar.tsEvent,
      (r) => r.bar.tsAvailable,
    );
    return this.exportParquetAtomic(
      "bars",
      instrument,
      timeframe,
      monthKey,
      createdTs,
      async (conn, tmpAbsPath) => {
        await this.stageBarsTable(conn, "export_bars", instrument, rows, false);
        await conn.run(
          `COPY (SELECT * FROM export_bars ORDER BY ts_event ASC, ts_available ASC, revision ASC) TO ${sqlStringLiteral(tmpAbsPath)} (FORMAT PARQUET, COMPRESSION ZSTD)`,
        );
      },
      rows.length,
      bounds,
    );
  }

  async exportDerivativesPartition(
    instrument: Instrument,
    kind: DerivativeKind,
    monthKey: string,
    rows: readonly HotDerivativeRow[],
    createdTs: number,
    granularity?: string,
  ): Promise<ColdPartitionEntry> {
    if (rows.length === 0) {
      throw new Error("Cannot export empty derivative partition");
    }
    const scale = derivativeScaleForKind(instrument, kind);
    const bounds = computeTimeBounds(
      rows,
      (r) => r.record.tsEvent,
      (r) => r.record.tsAvailable,
    );
    const subKey = granularity && granularity !== "settlement" ? `${kind}__${granularity}` : kind;
    return this.exportParquetAtomic(
      "derivatives",
      instrument,
      subKey,
      monthKey,
      createdTs,
      async (conn, tmpAbsPath) => {
        await conn.run(`
          CREATE TEMP TABLE export_derivs (
            instrument_id VARCHAR,
            kind VARCHAR,
            granularity VARCHAR,
            ts_event BIGINT,
            ts_available BIGINT,
            value DECIMAL(18, ${scale}),
            next_funding_ts BIGINT,
            funding_interval_hours INTEGER,
            revision INTEGER
          )
        `);
        const stmt = await conn.prepare(`
          INSERT INTO export_derivs VALUES (
            $1, $2, $3, $4, $5,
            CAST($6 AS DECIMAL(18, ${scale})),
            $7, $8, $9
          )
        `);
        try {
          for (const item of rows) {
            const r = item.record;
            stmt.bindVarchar(1, r.instrumentId);
            stmt.bindVarchar(2, r.kind);
            if (r.granularity !== undefined) {
              stmt.bindVarchar(3, r.granularity);
            } else {
              stmt.bindNull(3);
            }
            stmt.bindBigInt(4, BigInt(r.tsEvent));
            stmt.bindBigInt(5, BigInt(r.tsAvailable));
            stmt.bindVarchar(6, r.value);
            if (r.nextFundingTs !== undefined) {
              stmt.bindBigInt(7, BigInt(r.nextFundingTs));
            } else {
              stmt.bindNull(7);
            }
            if (r.fundingIntervalHours !== undefined) {
              stmt.bindInteger(8, r.fundingIntervalHours);
            } else {
              stmt.bindNull(8);
            }
            stmt.bindInteger(9, item.revision);
            await stmt.run();
            stmt.clearBindings();
          }
        } finally {
          stmt.destroySync();
        }
        await conn.run(
          `COPY (SELECT * FROM export_derivs ORDER BY ts_event ASC, ts_available ASC, revision ASC) TO ${sqlStringLiteral(tmpAbsPath)} (FORMAT PARQUET, COMPRESSION ZSTD)`,
        );
      },
      rows.length,
      bounds,
    );
  }

  private async stageLiquidationsTable(
    conn: DuckDBConnection,
    tableName: string,
    instrument: Instrument,
    rows: readonly HotLiquidationRow[],
    includeSourceRank: boolean,
  ): Promise<void> {
    const priceScale = instrument.priceScale;
    const qtyScale = instrument.qtyScale;
    const rankCol = includeSourceRank ? ", source_rank INTEGER" : "";
    const rankBind = includeSourceRank ? ", $11" : "";

    await conn.run(`
      CREATE TEMP TABLE ${tableName} (
        instrument_id VARCHAR,
        ts_event BIGINT,
        ts_available BIGINT,
        side VARCHAR,
        price DECIMAL(28, ${priceScale}),
        qty DECIMAL(28, ${qtyScale}),
        notional DECIMAL(38, 8),
        source VARCHAR,
        event_id VARCHAR,
        revision INTEGER
        ${rankCol}
      )
    `);
    const stmt = await conn.prepare(`
      INSERT INTO ${tableName} VALUES (
        $1, $2, $3, $4,
        CAST($5 AS DECIMAL(28, ${priceScale})),
        CAST($6 AS DECIMAL(28, ${qtyScale})),
        CAST($7 AS DECIMAL(38, 8)),
        $8, $9, $10
        ${rankBind}
      )
    `);
    if (rows.length === 0) {
      stmt.destroySync();
      return;
    }
    await conn.run("BEGIN TRANSACTION");
    try {
      try {
        for (const item of rows) {
          const r = item.record;
          stmt.bindVarchar(1, r.instrumentId);
          stmt.bindBigInt(2, BigInt(r.tsEvent));
          stmt.bindBigInt(3, BigInt(r.tsAvailable));
          stmt.bindVarchar(4, r.side);
          stmt.bindVarchar(5, r.price);
          stmt.bindVarchar(6, r.qty);
          stmt.bindVarchar(7, r.notional);
          stmt.bindVarchar(8, r.source);
          if (r.eventId !== undefined) {
            stmt.bindVarchar(9, r.eventId);
          } else {
            stmt.bindNull(9);
          }
          stmt.bindInteger(10, item.revision);
          if (includeSourceRank) {
            stmt.bindInteger(11, item.rowId);
          }
          await stmt.run();
          stmt.clearBindings();
        }
      } finally {
        stmt.destroySync();
      }
      await conn.run("COMMIT");
    } catch (error) {
      await conn.run("ROLLBACK").catch(() => {});
      throw error;
    }
  }

  async exportLiquidationsPartition(
    instrument: Instrument,
    monthKey: string,
    rows: readonly HotLiquidationRow[],
    createdTs: number,
  ): Promise<ColdPartitionEntry> {
    if (rows.length === 0) {
      throw new Error("Cannot export empty liquidations partition");
    }
    const bounds = computeTimeBounds(
      rows,
      (r) => r.record.tsEvent,
      (r) => r.record.tsAvailable,
    );
    return this.exportParquetAtomic(
      "liquidations",
      instrument,
      "raw",
      monthKey,
      createdTs,
      async (conn, tmpAbsPath) => {
        await this.stageLiquidationsTable(conn, "export_liquidations", instrument, rows, false);
        await conn.run(
          `COPY (SELECT * FROM export_liquidations ORDER BY ts_event ASC, ts_available ASC, revision ASC) TO ${sqlStringLiteral(tmpAbsPath)} (FORMAT PARQUET, COMPRESSION ZSTD)`,
        );
      },
      rows.length,
      bounds,
    );
  }

  private async stageOrderBookSummariesTable(
    conn: DuckDBConnection,
    tableName: string,
    instrument: Instrument,
    rows: readonly HotOrderBookSummaryRow[],
    includeSourceRank: boolean,
  ): Promise<void> {
    const priceScale = instrument.priceScale;
    const rankCol = includeSourceRank ? ", source_rank INTEGER" : "";
    const rankBind = includeSourceRank ? ", $19" : "";

    await conn.run(`
      CREATE TEMP TABLE ${tableName} (
        instrument_id VARCHAR,
        ts_event BIGINT,
        ts_available BIGINT,
        best_bid DECIMAL(28, ${priceScale}),
        best_ask DECIMAL(28, ${priceScale}),
        spread_bps DECIMAL(38, 8),
        bid_depth_05_pct DECIMAL(38, 8),
        ask_depth_05_pct DECIMAL(38, 8),
        obi_05_pct DECIMAL(38, 8),
        bid_depth_20_pct DECIMAL(38, 8),
        ask_depth_20_pct DECIMAL(38, 8),
        obi_20_pct DECIMAL(38, 8),
        wall_band_pct DECIMAL(38, 8),
        bid_wall_price DECIMAL(28, ${priceScale}),
        bid_wall_notional DECIMAL(38, 8),
        ask_wall_price DECIMAL(28, ${priceScale}),
        ask_wall_notional DECIMAL(38, 8),
        revision INTEGER
        ${rankCol}
      )
    `);
    const stmt = await conn.prepare(`
      INSERT INTO ${tableName} VALUES (
        $1, $2, $3,
        CAST($4 AS DECIMAL(28, ${priceScale})),
        CAST($5 AS DECIMAL(28, ${priceScale})),
        CAST($6 AS DECIMAL(38, 8)),
        CAST($7 AS DECIMAL(38, 8)),
        CAST($8 AS DECIMAL(38, 8)),
        CAST($9 AS DECIMAL(38, 8)),
        CAST($10 AS DECIMAL(38, 8)),
        CAST($11 AS DECIMAL(38, 8)),
        CAST($12 AS DECIMAL(38, 8)),
        CAST($13 AS DECIMAL(38, 8)),
        CAST($14 AS DECIMAL(28, ${priceScale})),
        CAST($15 AS DECIMAL(38, 8)),
        CAST($16 AS DECIMAL(28, ${priceScale})),
        CAST($17 AS DECIMAL(38, 8)),
        $18
        ${rankBind}
      )
    `);
    if (rows.length === 0) {
      stmt.destroySync();
      return;
    }
    await conn.run("BEGIN TRANSACTION");
    try {
      try {
        for (const item of rows) {
          const r = item.record;
          stmt.bindVarchar(1, r.instrumentId);
          stmt.bindBigInt(2, BigInt(r.tsEvent));
          stmt.bindBigInt(3, BigInt(r.tsAvailable));
          stmt.bindVarchar(4, r.bestBid);
          stmt.bindVarchar(5, r.bestAsk);
          stmt.bindVarchar(6, r.spreadBps);
          stmt.bindVarchar(7, r.bidDepth05Pct);
          stmt.bindVarchar(8, r.askDepth05Pct);
          stmt.bindVarchar(9, r.obi05Pct);
          stmt.bindVarchar(10, r.bidDepth20Pct);
          stmt.bindVarchar(11, r.askDepth20Pct);
          stmt.bindVarchar(12, r.obi20Pct);
          stmt.bindVarchar(13, r.wallBandPct);
          stmt.bindVarchar(14, r.bidWallPrice);
          stmt.bindVarchar(15, r.bidWallNotional);
          stmt.bindVarchar(16, r.askWallPrice);
          stmt.bindVarchar(17, r.askWallNotional);
          stmt.bindInteger(18, item.revision);
          if (includeSourceRank) {
            stmt.bindInteger(19, item.rowId);
          }
          await stmt.run();
          stmt.clearBindings();
        }
      } finally {
        stmt.destroySync();
      }
      await conn.run("COMMIT");
    } catch (error) {
      await conn.run("ROLLBACK").catch(() => {});
      throw error;
    }
  }

  async exportOrderBookSummariesPartition(
    instrument: Instrument,
    monthKey: string,
    rows: readonly HotOrderBookSummaryRow[],
    createdTs: number,
  ): Promise<ColdPartitionEntry> {
    if (rows.length === 0) {
      throw new Error("Cannot export empty orderbook_summary partition");
    }
    const bounds = computeTimeBounds(
      rows,
      (r) => r.record.tsEvent,
      (r) => r.record.tsAvailable,
    );
    return this.exportParquetAtomic(
      "orderbook_summary",
      instrument,
      "1m",
      monthKey,
      createdTs,
      async (conn, tmpAbsPath) => {
        await this.stageOrderBookSummariesTable(conn, "export_ob", instrument, rows, false);
        await conn.run(
          `COPY (SELECT * FROM export_ob ORDER BY ts_event ASC, ts_available ASC, revision ASC) TO ${sqlStringLiteral(tmpAbsPath)} (FORMAT PARQUET, COMPRESSION ZSTD)`,
        );
      },
      rows.length,
      bounds,
    );
  }

  private async queryPitBars(
    conn: DuckDBConnection,
    options: PitQueryOptions,
    instrument: Instrument,
    barPartitions: readonly ColdPartitionEntry[],
    hotBars: readonly HotBarRow[],
  ): Promise<readonly BarRecord[]> {
    const barSources: string[] = [];
    const priceScale = instrument.priceScale;
    const qtyScale = instrument.qtyScale;
    const qScale = barQuoteStorageScale(instrument);
    const maxEventClause =
      options.maxEventTs !== undefined ? `AND ts_event <= ${options.maxEventTs}` : "";
    if (barPartitions.length > 0) {
      const parquetFilesSql = barPartitions
        .map((p) => sqlStringLiteral(resolvePathInsideRoot(this.dataDir, p.filePath)))
        .join(", ");
      await conn.run(`
        CREATE TEMP TABLE stage_cold_bars (
          instrument_id VARCHAR,
          timeframe VARCHAR,
          ts_event BIGINT,
          ts_available BIGINT,
          open DECIMAL(18, ${priceScale}),
          high DECIMAL(18, ${priceScale}),
          low DECIMAL(18, ${priceScale}),
          close DECIMAL(18, ${priceScale}),
          volume DECIMAL(18, ${qtyScale}),
          quote_volume DECIMAL(38, ${qScale}),
          taker_buy_volume DECIMAL(18, ${qtyScale}),
          taker_buy_quote_volume DECIMAL(38, ${qScale}),
          is_closed BOOLEAN,
          revision INTEGER,
          source_rank INTEGER
        );
        INSERT INTO stage_cold_bars BY NAME
        SELECT *, 0 AS source_rank
        FROM read_parquet([${parquetFilesSql}], union_by_name = true)
        WHERE instrument_id = ${sqlStringLiteral(instrument.instrumentId)}
          AND timeframe = ${sqlStringLiteral(options.timeframe)}
          AND ts_available <= ${options.cutoffTs}
          ${options.beforeTs !== undefined ? `AND ts_event < ${options.beforeTs}` : ""}
          ${maxEventClause};
      `);
      barSources.push(`
        SELECT
          instrument_id, timeframe, ts_event, ts_available,
          open, high, low, close, volume, quote_volume,
          taker_buy_volume, taker_buy_quote_volume, is_closed, revision, source_rank
        FROM stage_cold_bars
      `);
    }

    if (hotBars.length > 0) {
      await this.stageBarsTable(conn, "stage_hot_bars", instrument, hotBars, true);
      barSources.push(`
        SELECT
          instrument_id, timeframe, ts_event, ts_available,
          open, high, low, close, volume, quote_volume,
          taker_buy_volume, taker_buy_quote_volume, is_closed, revision, source_rank
        FROM stage_hot_bars
        WHERE ts_available <= ${options.cutoffTs}
          ${options.beforeTs !== undefined ? `AND ts_event < ${options.beforeTs}` : ""}
          ${maxEventClause}
      `);
    }

    await conn.run(`
      CREATE TEMP TABLE pit_bars AS
      WITH combined AS (
        ${barSources.join("\nUNION ALL\n")}
      ),
      latest_rev AS (
        SELECT
          instrument_id, timeframe, ts_event, ts_available,
          open, high, low, close, volume, quote_volume,
          taker_buy_volume, taker_buy_quote_volume, is_closed, revision
        FROM combined
        QUALIFY ROW_NUMBER() OVER (
          PARTITION BY ts_event
          ORDER BY ts_available DESC, revision DESC, source_rank DESC
        ) = 1
      )
      SELECT *
      FROM latest_rev
      ORDER BY ts_event DESC
      LIMIT ${options.limitBars}
    `);

    const barsRes = await conn.run(`
      SELECT
        instrument_id, timeframe, ts_event, ts_available,
        CAST(open AS VARCHAR) AS open,
        CAST(high AS VARCHAR) AS high,
        CAST(low AS VARCHAR) AS low,
        CAST(close AS VARCHAR) AS close,
        CAST(volume AS VARCHAR) AS volume,
        CAST(quote_volume AS VARCHAR) AS quote_volume,
        CAST(taker_buy_volume AS VARCHAR) AS taker_buy_volume,
        CAST(taker_buy_quote_volume AS VARCHAR) AS taker_buy_quote_volume,
        is_closed,
        revision
      FROM pit_bars
      ORDER BY ts_event ASC
    `);
    const rawBarRows = await barsRes.getRowObjectsJS();
    return rawBarRows.map((row) => mapDuckBarRow(row, "bar"));
  }

  private async queryAlignedDerivatives(
    conn: DuckDBConnection,
    options: PitQueryOptions,
    instrument: Instrument,
    derivPartitions: readonly ColdPartitionEntry[],
    hotDerivatives: readonly HotDerivativeRow[],
  ): Promise<readonly DerivativeRecord[]> {
    const derivSources: string[] = [];
    const maxEventClause =
      options.maxEventTs !== undefined ? `AND ts_event <= ${options.maxEventTs}` : "";

    const byKind = new Map<string, ColdPartitionEntry[]>();
    for (const p of derivPartitions) {
      const list = byKind.get(p.subKey) ?? [];
      list.push(p);
      byKind.set(p.subKey, list);
    }
    for (const [kindKey, kindParts] of byKind) {
      const filesSql = kindParts
        .map((p) => sqlStringLiteral(resolvePathInsideRoot(this.dataDir, p.filePath)))
        .join(", ");
      const safeTableSuffix = kindKey.replace(/[^a-zA-Z0-9_]/g, "_");
      const coldTable = `stage_cold_derivs_${safeTableSuffix}`;
      await conn.run(`
        CREATE TEMP TABLE ${coldTable} (
          instrument_id VARCHAR,
          kind VARCHAR,
          granularity VARCHAR,
          ts_event BIGINT,
          ts_available BIGINT,
          value DECIMAL(38, 12),
          next_funding_ts BIGINT,
          funding_interval_hours INTEGER,
          revision INTEGER,
          source_rank INTEGER
        );
        INSERT INTO ${coldTable} BY NAME
        SELECT *, 0 AS source_rank
        FROM read_parquet([${filesSql}], union_by_name = true)
        WHERE instrument_id = ${sqlStringLiteral(instrument.instrumentId)}
          AND ts_available <= ${options.cutoffTs}
          ${maxEventClause};
      `);
      derivSources.push(`
        SELECT
          instrument_id, kind, granularity, ts_event, ts_available,
          value, next_funding_ts, funding_interval_hours, revision, source_rank
        FROM ${coldTable}
      `);
    }

    if (hotDerivatives.length > 0) {
      // Cast each hot derivative through the exact DECIMAL(18, scale) of its kind so
      // pre-flush hot queries and post-flush cold Parquet queries agree to the last digit.
      await conn.run(`
        CREATE TEMP TABLE stage_hot_derivs (
          instrument_id VARCHAR,
          kind VARCHAR,
          granularity VARCHAR,
          ts_event BIGINT,
          ts_available BIGINT,
          value DECIMAL(38, 12),
          next_funding_ts BIGINT,
          funding_interval_hours INTEGER,
          revision INTEGER,
          source_rank INTEGER
        )
      `);
      const byHotKind = new Map<DerivativeKind, HotDerivativeRow[]>();
      for (const item of hotDerivatives) {
        const list = byHotKind.get(item.record.kind) ?? [];
        list.push(item);
        byHotKind.set(item.record.kind, list);
      }
      for (const [kind, items] of byHotKind) {
        const kindScale = derivativeScaleForKind(instrument, kind);
        const dStmt = await conn.prepare(`
          INSERT INTO stage_hot_derivs VALUES (
            $1, $2, $3, $4, $5,
            CAST(CAST($6 AS DECIMAL(18, ${kindScale})) AS DECIMAL(38, 12)),
            $7, $8, $9, $10
          )
        `);
        await conn.run("BEGIN TRANSACTION");
        try {
          try {
            for (const item of items) {
              const r = item.record;
              dStmt.bindVarchar(1, r.instrumentId);
              dStmt.bindVarchar(2, r.kind);
              if (r.granularity !== undefined) {
                dStmt.bindVarchar(3, r.granularity);
              } else {
                dStmt.bindNull(3);
              }
              dStmt.bindBigInt(4, BigInt(r.tsEvent));
              dStmt.bindBigInt(5, BigInt(r.tsAvailable));
              dStmt.bindVarchar(6, r.value);
              if (r.nextFundingTs !== undefined) {
                dStmt.bindBigInt(7, BigInt(r.nextFundingTs));
              } else {
                dStmt.bindNull(7);
              }
              if (r.fundingIntervalHours !== undefined) {
                dStmt.bindInteger(8, r.fundingIntervalHours);
              } else {
                dStmt.bindNull(8);
              }
              dStmt.bindInteger(9, item.revision);
              dStmt.bindInteger(10, item.rowId);
              await dStmt.run();
              dStmt.clearBindings();
            }
          } finally {
            dStmt.destroySync();
          }
          await conn.run("COMMIT");
        } catch (error) {
          await conn.run("ROLLBACK").catch(() => {});
          throw error;
        }
      }
      derivSources.push(`
        SELECT
          instrument_id, kind, granularity, ts_event, ts_available,
          value, next_funding_ts, funding_interval_hours, revision, source_rank
        FROM stage_hot_derivs
        WHERE ts_available <= ${options.cutoffTs}
          ${maxEventClause}
      `);
    }

    const tfMs = timeframeToMs(options.timeframe);
    const tfLiteral = sqlStringLiteral(options.timeframe);
    const granMsSql = `
      CASE COALESCE(d.granularity, '5m')
        WHEN '1m' THEN 60000
        WHEN '3m' THEN 180000
        WHEN '5m' THEN 300000
        WHEN '15m' THEN 900000
        WHEN '30m' THEN 1800000
        WHEN '1h' THEN 3600000
        WHEN '2h' THEN 7200000
        WHEN '4h' THEN 14400000
        WHEN '6h' THEN 21600000
        WHEN '8h' THEN 28800000
        WHEN '12h' THEN 43200000
        WHEN '1d' THEN 86400000
        WHEN '3d' THEN 259200000
        WHEN '1w' THEN 604800000
        WHEN '1M' THEN 2592000000
        ELSE 300000
      END
    `;
    const derivRes = await conn.run(`
      WITH combined_derivs AS (
        ${derivSources.join("\nUNION ALL\n")}
      ),
      dedup_raw_derivs AS (
        SELECT
          instrument_id, kind, granularity, ts_event, ts_available,
          value, next_funding_ts, funding_interval_hours, revision
        FROM combined_derivs
        QUALIFY ROW_NUMBER() OVER (
          PARTITION BY kind, COALESCE(granularity, ''), ts_event
          ORDER BY ts_available DESC, revision DESC, source_rank DESC
        ) = 1
      ),
      bar_bounds AS (
        SELECT MIN(ts_event) AS min_bar_ts FROM pit_bars
      ),
      exact_bounds AS (
        SELECT
          kind,
          MIN(ts_event) AS exact_min_ts,
          MAX(ts_event) AS exact_max_ts
        FROM dedup_raw_derivs
        WHERE granularity = ${tfLiteral}
        GROUP BY kind
      ),
      flow_fallback_winners AS (
        SELECT
          d.kind,
          COALESCE(d.granularity, '') AS win_gran
        FROM dedup_raw_derivs d
        CROSS JOIN bar_bounds bb
        LEFT JOIN exact_bounds eb ON d.kind = eb.kind
        WHERE d.kind IN ('taker_buy_volume', 'taker_sell_volume')
          AND COALESCE(d.granularity, '') != ${tfLiteral}
          AND d.ts_event >= COALESCE(bb.min_bar_ts, 0) - ${tfMs}
          AND d.ts_event <= ${options.cutoffTs}
          ${options.maxEventTs !== undefined ? `AND d.ts_event <= ${options.maxEventTs}` : ""}
          AND (
            eb.exact_min_ts IS NULL
            OR d.ts_event < eb.exact_min_ts
            OR d.ts_event >= eb.exact_max_ts + ${tfMs}
          )
        GROUP BY d.kind, COALESCE(d.granularity, ''), (${granMsSql})
        QUALIFY ROW_NUMBER() OVER (
          PARTITION BY d.kind
          ORDER BY
            CASE
              WHEN (${granMsSql}) <= ${tfMs} THEN 0
              ELSE 1
            END ASC,
            CASE
              WHEN (${granMsSql}) <= ${tfMs} THEN -(${granMsSql})
              ELSE (${granMsSql})
            END ASC,
            CASE WHEN COALESCE(d.granularity, '') = '' THEN 1 ELSE 0 END ASC
        ) = 1
      ),
      scoped_derivs AS (
        SELECT d.*
        FROM dedup_raw_derivs d
        LEFT JOIN exact_bounds eb ON d.kind = eb.kind
        LEFT JOIN flow_fallback_winners ffw ON d.kind = ffw.kind
        WHERE
          d.kind = 'funding_rate'
          OR (
            d.kind IN ('taker_buy_volume', 'taker_sell_volume')
            AND (
              (
                eb.exact_min_ts IS NOT NULL
                AND d.ts_event >= eb.exact_min_ts
                AND d.ts_event < eb.exact_max_ts + ${tfMs}
                AND d.granularity = ${tfLiteral}
              )
              OR (
                (
                  eb.exact_min_ts IS NULL
                  OR d.ts_event < eb.exact_min_ts
                  OR d.ts_event >= eb.exact_max_ts + ${tfMs}
                )
                AND COALESCE(d.granularity, '') = ffw.win_gran
              )
            )
          )
          OR (
            d.kind NOT IN ('funding_rate', 'taker_buy_volume', 'taker_sell_volume')
            AND (
              eb.exact_min_ts IS NULL
              OR (
                d.ts_event >= eb.exact_min_ts
                AND d.ts_event < eb.exact_max_ts + ${tfMs}
                AND d.granularity = ${tfLiteral}
              )
              OR d.ts_event < eb.exact_min_ts
              OR (
                d.ts_event >= eb.exact_max_ts + ${tfMs}
                AND (d.granularity IS NULL OR (${granMsSql}) <= ${tfMs})
              )
            )
          )
      ),
      dedup_derivs AS (
        SELECT
          d.instrument_id, d.kind, d.granularity, d.ts_event, d.ts_available,
          d.value, d.next_funding_ts, d.funding_interval_hours, d.revision
        FROM scoped_derivs d
        QUALIFY ROW_NUMBER() OVER (
          PARTITION BY d.kind, d.ts_event
          ORDER BY
            CASE
              WHEN d.granularity = ${tfLiteral} THEN 0
              WHEN d.granularity IS NULL THEN 1
              WHEN (${granMsSql}) <= ${tfMs} THEN 2
              ELSE 3
            END ASC,
            CASE
              WHEN (${granMsSql}) <= ${tfMs} THEN -(${granMsSql})
              ELSE (${granMsSql})
            END ASC,
            d.ts_available DESC,
            d.revision DESC
        ) = 1
      ),
      kinds AS (
        SELECT DISTINCT kind FROM dedup_derivs
      ),
      bar_kinds AS (
        SELECT b.ts_event + ${tfMs} AS bar_close_ts, k.kind
        FROM pit_bars b
        CROSS JOIN kinds k
      ),
      aligned AS (
        SELECT
          d.instrument_id,
          d.kind,
          d.granularity,
          d.ts_event,
          d.ts_available,
          CAST(d.value AS VARCHAR) AS value,
          d.next_funding_ts,
          d.funding_interval_hours,
          d.revision
        FROM bar_kinds bk
        ASOF JOIN dedup_derivs d
          ON bk.kind = d.kind AND bk.bar_close_ts > d.ts_event
        UNION
        SELECT
          d.instrument_id,
          d.kind,
          d.granularity,
          d.ts_event,
          d.ts_available,
          CAST(d.value AS VARCHAR) AS value,
          d.next_funding_ts,
          d.funding_interval_hours,
          d.revision
        FROM dedup_derivs d, bar_bounds bb
        WHERE d.ts_event >= bb.min_bar_ts
          AND d.ts_event <= ${options.cutoffTs}
          ${options.maxEventTs !== undefined ? `AND d.ts_event <= ${options.maxEventTs}` : ""}
      )
      SELECT DISTINCT
        instrument_id, kind, granularity, ts_event, ts_available,
        value, next_funding_ts, funding_interval_hours, revision
      FROM aligned
      ORDER BY ts_event ASC, kind ASC
    `);

    const rawDerivRows = await derivRes.getRowObjectsJS();
    return rawDerivRows.map((row) => mapDuckDerivativeRow(row, "value", "deriv"));
  }

  private async queryPitLiquidations(
    conn: DuckDBConnection,
    options: PitQueryOptions,
    instrument: Instrument,
    liqPartitions: readonly ColdPartitionEntry[],
    hotLiquidations: readonly HotLiquidationRow[],
  ): Promise<readonly LiquidationRecord[]> {
    const liqSources: string[] = [];
    const priceScale = instrument.priceScale;
    const qtyScale = instrument.qtyScale;
    const maxEventClause =
      options.maxEventTs !== undefined ? `AND ts_event <= ${options.maxEventTs}` : "";

    if (liqPartitions.length > 0) {
      const filesSql = liqPartitions
        .map((p) => sqlStringLiteral(resolvePathInsideRoot(this.dataDir, p.filePath)))
        .join(", ");
      await conn.run(`
        CREATE TEMP TABLE stage_cold_liquidations (
          instrument_id VARCHAR,
          ts_event BIGINT,
          ts_available BIGINT,
          side VARCHAR,
          price DECIMAL(28, ${priceScale}),
          qty DECIMAL(28, ${qtyScale}),
          notional DECIMAL(38, 8),
          source VARCHAR,
          event_id VARCHAR,
          revision INTEGER,
          source_rank INTEGER
        );
        INSERT INTO stage_cold_liquidations BY NAME
        SELECT *, 0 AS source_rank
        FROM read_parquet([${filesSql}], union_by_name = true)
        WHERE instrument_id = ${sqlStringLiteral(instrument.instrumentId)}
          AND ts_available <= ${options.cutoffTs}
          ${maxEventClause};
      `);
      liqSources.push(`
        SELECT
          instrument_id, ts_event, ts_available, side,
          price, qty, notional, source, event_id, revision, source_rank
        FROM stage_cold_liquidations
      `);
    }

    if (hotLiquidations.length > 0) {
      await this.stageLiquidationsTable(
        conn,
        "stage_hot_liquidations",
        instrument,
        hotLiquidations,
        true,
      );
      liqSources.push(`
        SELECT
          instrument_id, ts_event, ts_available, side,
          price, qty, notional, source, event_id, revision, source_rank
        FROM stage_hot_liquidations
        WHERE ts_available <= ${options.cutoffTs}
          ${maxEventClause}
      `);
    }

    const liqRes = await conn.run(`
      WITH combined_liqs AS (
        ${liqSources.join("\nUNION ALL\n")}
      ),
      dedup_liqs AS (
        SELECT
          instrument_id, ts_event, ts_available, side,
          price, qty, notional, source, event_id, revision
        FROM combined_liqs
        QUALIFY ROW_NUMBER() OVER (
          PARTITION BY COALESCE(
            event_id,
            instrument_id || '|' || CAST(ts_event AS VARCHAR) || '|' || side || '|' || CAST(price AS VARCHAR) || '|' || CAST(qty AS VARCHAR)
          )
          ORDER BY ts_available DESC, revision DESC, source_rank DESC
        ) = 1
      ),
      bar_bounds AS (
        SELECT MIN(ts_event) AS min_bar_ts FROM pit_bars
      )
      SELECT
        l.instrument_id,
        l.ts_event,
        l.ts_available,
        l.side,
        CAST(l.price AS VARCHAR) AS price,
        CAST(l.qty AS VARCHAR) AS qty,
        CAST(l.notional AS VARCHAR) AS notional,
        l.source,
        l.event_id,
        l.revision
      FROM dedup_liqs l, bar_bounds bb
      WHERE l.ts_event >= bb.min_bar_ts
        AND l.ts_event <= ${options.cutoffTs}
        ${options.maxEventTs !== undefined ? `AND l.ts_event <= ${options.maxEventTs}` : ""}
      ORDER BY l.ts_event ASC, l.ts_available ASC, l.side ASC, l.price ASC, l.qty ASC, COALESCE(l.event_id, '') ASC
    `);

    const rawLiqRows = await liqRes.getRowObjectsJS();
    return rawLiqRows.map((row) => mapDuckLiquidationRow(row, "liq"));
  }

  private async queryAlignedOrderBookSummaries(
    conn: DuckDBConnection,
    options: PitQueryOptions,
    instrument: Instrument,
    obPartitions: readonly ColdPartitionEntry[],
    hotOrderBookSummaries: readonly HotOrderBookSummaryRow[],
  ): Promise<readonly OrderBookSummaryRecord[]> {
    const obSources: string[] = [];
    const priceScale = instrument.priceScale;
    const maxEventClause =
      options.maxEventTs !== undefined ? `AND ts_event <= ${options.maxEventTs}` : "";

    if (obPartitions.length > 0) {
      const filesSql = obPartitions
        .map((p) => sqlStringLiteral(resolvePathInsideRoot(this.dataDir, p.filePath)))
        .join(", ");
      await conn.run(`
        CREATE TEMP TABLE stage_cold_ob (
          instrument_id VARCHAR,
          ts_event BIGINT,
          ts_available BIGINT,
          best_bid DECIMAL(28, ${priceScale}),
          best_ask DECIMAL(28, ${priceScale}),
          spread_bps DECIMAL(38, 8),
          bid_depth_05_pct DECIMAL(38, 8),
          ask_depth_05_pct DECIMAL(38, 8),
          obi_05_pct DECIMAL(38, 8),
          bid_depth_20_pct DECIMAL(38, 8),
          ask_depth_20_pct DECIMAL(38, 8),
          obi_20_pct DECIMAL(38, 8),
          wall_band_pct DECIMAL(38, 8),
          bid_wall_price DECIMAL(28, ${priceScale}),
          bid_wall_notional DECIMAL(38, 8),
          ask_wall_price DECIMAL(28, ${priceScale}),
          ask_wall_notional DECIMAL(38, 8),
          revision INTEGER,
          source_rank INTEGER
        );
        INSERT INTO stage_cold_ob BY NAME
        SELECT *, 0 AS source_rank
        FROM read_parquet([${filesSql}], union_by_name = true)
        WHERE instrument_id = ${sqlStringLiteral(instrument.instrumentId)}
          AND ts_available <= ${options.cutoffTs}
          ${maxEventClause};
      `);
      obSources.push(`
        SELECT
          instrument_id, ts_event, ts_available, best_bid, best_ask, spread_bps,
          bid_depth_05_pct, ask_depth_05_pct, obi_05_pct,
          bid_depth_20_pct, ask_depth_20_pct, obi_20_pct,
          wall_band_pct, bid_wall_price, bid_wall_notional,
          ask_wall_price, ask_wall_notional, revision, source_rank
        FROM stage_cold_ob
      `);
    }

    if (hotOrderBookSummaries.length > 0) {
      await this.stageOrderBookSummariesTable(
        conn,
        "stage_hot_ob",
        instrument,
        hotOrderBookSummaries,
        true,
      );
      obSources.push(`
        SELECT
          instrument_id, ts_event, ts_available, best_bid, best_ask, spread_bps,
          bid_depth_05_pct, ask_depth_05_pct, obi_05_pct,
          bid_depth_20_pct, ask_depth_20_pct, obi_20_pct,
          wall_band_pct, bid_wall_price, bid_wall_notional,
          ask_wall_price, ask_wall_notional, revision, source_rank
        FROM stage_hot_ob
        WHERE ts_available <= ${options.cutoffTs}
          ${maxEventClause}
      `);
    }

    const tfMs = timeframeToMs(options.timeframe);
    const obRes = await conn.run(`
      WITH combined_ob AS (
        ${obSources.join("\nUNION ALL\n")}
      ),
      dedup_ob AS (
        SELECT
          instrument_id, ts_event, ts_available, best_bid, best_ask, spread_bps,
          bid_depth_05_pct, ask_depth_05_pct, obi_05_pct,
          bid_depth_20_pct, ask_depth_20_pct, obi_20_pct,
          wall_band_pct, bid_wall_price, bid_wall_notional,
          ask_wall_price, ask_wall_notional, revision
        FROM combined_ob
        QUALIFY ROW_NUMBER() OVER (
          PARTITION BY ts_event
          ORDER BY ts_available DESC, revision DESC, source_rank DESC
        ) = 1
      ),
      bar_bounds AS (
        SELECT MIN(ts_event) AS min_bar_ts FROM pit_bars
      ),
      bar_closes AS (
        SELECT ts_event + ${tfMs} - 1 AS bar_close_ts FROM pit_bars
      ),
      aligned AS (
        SELECT
          s.instrument_id,
          s.ts_event,
          s.ts_available,
          CAST(s.best_bid AS VARCHAR) AS best_bid,
          CAST(s.best_ask AS VARCHAR) AS best_ask,
          CAST(s.spread_bps AS VARCHAR) AS spread_bps,
          CAST(s.bid_depth_05_pct AS VARCHAR) AS bid_depth_05_pct,
          CAST(s.ask_depth_05_pct AS VARCHAR) AS ask_depth_05_pct,
          CAST(s.obi_05_pct AS VARCHAR) AS obi_05_pct,
          CAST(s.bid_depth_20_pct AS VARCHAR) AS bid_depth_20_pct,
          CAST(s.ask_depth_20_pct AS VARCHAR) AS ask_depth_20_pct,
          CAST(s.obi_20_pct AS VARCHAR) AS obi_20_pct,
          CAST(s.wall_band_pct AS VARCHAR) AS wall_band_pct,
          CAST(s.bid_wall_price AS VARCHAR) AS bid_wall_price,
          CAST(s.bid_wall_notional AS VARCHAR) AS bid_wall_notional,
          CAST(s.ask_wall_price AS VARCHAR) AS ask_wall_price,
          CAST(s.ask_wall_notional AS VARCHAR) AS ask_wall_notional,
          s.revision
        FROM bar_closes bc
        ASOF JOIN dedup_ob s
          ON bc.bar_close_ts >= s.ts_event
        UNION
        SELECT
          s.instrument_id,
          s.ts_event,
          s.ts_available,
          CAST(s.best_bid AS VARCHAR) AS best_bid,
          CAST(s.best_ask AS VARCHAR) AS best_ask,
          CAST(s.spread_bps AS VARCHAR) AS spread_bps,
          CAST(s.bid_depth_05_pct AS VARCHAR) AS bid_depth_05_pct,
          CAST(s.ask_depth_05_pct AS VARCHAR) AS ask_depth_05_pct,
          CAST(s.obi_05_pct AS VARCHAR) AS obi_05_pct,
          CAST(s.bid_depth_20_pct AS VARCHAR) AS bid_depth_20_pct,
          CAST(s.ask_depth_20_pct AS VARCHAR) AS ask_depth_20_pct,
          CAST(s.obi_20_pct AS VARCHAR) AS obi_20_pct,
          CAST(s.wall_band_pct AS VARCHAR) AS wall_band_pct,
          CAST(s.bid_wall_price AS VARCHAR) AS bid_wall_price,
          CAST(s.bid_wall_notional AS VARCHAR) AS bid_wall_notional,
          CAST(s.ask_wall_price AS VARCHAR) AS ask_wall_price,
          CAST(s.ask_wall_notional AS VARCHAR) AS ask_wall_notional,
          s.revision
        FROM dedup_ob s, bar_bounds bb
        WHERE s.ts_event >= bb.min_bar_ts
          AND s.ts_event <= ${options.cutoffTs}
          ${options.maxEventTs !== undefined ? `AND s.ts_event <= ${options.maxEventTs}` : ""}
      )
      SELECT DISTINCT
        instrument_id, ts_event, ts_available, best_bid, best_ask, spread_bps,
        bid_depth_05_pct, ask_depth_05_pct, obi_05_pct,
        bid_depth_20_pct, ask_depth_20_pct, obi_20_pct,
        wall_band_pct, bid_wall_price, bid_wall_notional,
        ask_wall_price, ask_wall_notional, revision
      FROM aligned
      ORDER BY ts_event ASC
    `);

    const rawObRows = await obRes.getRowObjectsJS();
    return rawObRows.map((row) => mapDuckOrderBookSummaryRow(row, "ob"));
  }

  async queryPit(
    options: PitQueryOptions,
    instrument: Instrument,
    barPartitions: readonly ColdPartitionEntry[],
    derivPartitions: readonly ColdPartitionEntry[],
    hotBars: readonly HotBarRow[],
    hotDerivatives: readonly HotDerivativeRow[],
    liqPartitions: readonly ColdPartitionEntry[] = [],
    obPartitions: readonly ColdPartitionEntry[] = [],
    hotLiquidations: readonly HotLiquidationRow[] = [],
    hotOrderBookSummaries: readonly HotOrderBookSummaryRow[] = [],
  ): Promise<PointInTimeView> {
    if (barPartitions.length === 0 && hotBars.length === 0) {
      return {
        instrument,
        timeframe: options.timeframe,
        cutoffTs: options.cutoffTs,
        bars: [],
        derivatives: [],
        liquidations: [],
        orderBookSummaries: [],
      };
    }

    const wantLiq = options.includeLiquidations ?? options.includeDerivatives;
    const wantOb = options.includeOrderBookSummaries ?? options.includeDerivatives;

    if (barPartitions.length === 0 && !options.includeDerivatives && !wantLiq && !wantOb) {
      const priceScale = instrument.priceScale;
      const qtyScale = instrument.qtyScale;
      const qScale = barQuoteStorageScale(instrument);
      const dedupByTs = new Map<number, HotBarRow>();
      for (const row of hotBars) {
        const bar = row.bar;
        if (bar.instrumentId !== instrument.instrumentId || bar.timeframe !== options.timeframe) {
          continue;
        }
        if (bar.tsAvailable > options.cutoffTs) {
          continue;
        }
        if (options.beforeTs !== undefined && bar.tsEvent >= options.beforeTs) {
          continue;
        }
        if (options.maxEventTs !== undefined && bar.tsEvent > options.maxEventTs) {
          continue;
        }
        const existing = dedupByTs.get(bar.tsEvent);
        if (
          !existing ||
          bar.tsAvailable > existing.bar.tsAvailable ||
          (bar.tsAvailable === existing.bar.tsAvailable &&
            (row.revision > existing.revision ||
              (row.revision === existing.revision && row.rowId > existing.rowId)))
        ) {
          dedupByTs.set(bar.tsEvent, row);
        }
      }
      const selected = Array.from(dedupByTs.values())
        .sort((a, b) => b.bar.tsEvent - a.bar.tsEvent)
        .slice(0, options.limitBars)
        .reverse()
        .map((row) => {
          const b = row.bar;
          return {
            ...b,
            open: alignDecimalToScale(b.open, priceScale),
            high: alignDecimalToScale(b.high, priceScale),
            low: alignDecimalToScale(b.low, priceScale),
            close: alignDecimalToScale(b.close, priceScale),
            volume: alignDecimalToScale(b.volume, qtyScale),
            ...(b.quoteVolume !== undefined
              ? { quoteVolume: alignDecimalToScale(b.quoteVolume, qScale) }
              : {}),
            ...(b.takerBuyVolume !== undefined
              ? { takerBuyVolume: alignDecimalToScale(b.takerBuyVolume, qtyScale) }
              : {}),
            ...(b.takerBuyQuoteVolume !== undefined
              ? { takerBuyQuoteVolume: alignDecimalToScale(b.takerBuyQuoteVolume, qScale) }
              : {}),
          };
        });
      return {
        instrument,
        timeframe: options.timeframe,
        cutoffTs: options.cutoffTs,
        bars: selected,
        derivatives: [],
        liquidations: [],
        orderBookSummaries: [],
      };
    }

    return this.session.withConnection(async (conn) => {
      const bars = await this.queryPitBars(conn, options, instrument, barPartitions, hotBars);
      const hasDerivInputs = derivPartitions.length > 0 || hotDerivatives.length > 0;
      const derivatives =
        options.includeDerivatives && bars.length > 0 && hasDerivInputs
          ? await this.queryAlignedDerivatives(
              conn,
              options,
              instrument,
              derivPartitions,
              hotDerivatives,
            )
          : [];
      const hasLiqInputs = liqPartitions.length > 0 || hotLiquidations.length > 0;
      const liquidations =
        wantLiq && bars.length > 0 && hasLiqInputs
          ? await this.queryPitLiquidations(
              conn,
              options,
              instrument,
              liqPartitions,
              hotLiquidations,
            )
          : [];
      const hasObInputs = obPartitions.length > 0 || hotOrderBookSummaries.length > 0;
      const orderBookSummaries =
        wantOb && bars.length > 0 && hasObInputs
          ? await this.queryAlignedOrderBookSummaries(
              conn,
              options,
              instrument,
              obPartitions,
              hotOrderBookSummaries,
            )
          : [];

      return {
        instrument,
        timeframe: options.timeframe,
        cutoffTs: options.cutoffTs,
        bars,
        derivatives,
        liquidations,
        orderBookSummaries,
      };
    });
  }

  async listDistinctBarTsEvents(
    instrumentId: string,
    timeframe: Timeframe,
    barPartitions: readonly ColdPartitionEntry[],
    hotTsEvents: readonly number[],
  ): Promise<readonly number[]> {
    if (barPartitions.length === 0 && hotTsEvents.length === 0) {
      return [];
    }
    if (barPartitions.length === 0) {
      return Array.from(new Set(hotTsEvents)).sort((a, b) => a - b);
    }

    return this.session.withConnection(async (conn) => {
      const sources: string[] = [];
      const parquetFilesSql = barPartitions
        .map((p) => sqlStringLiteral(resolvePathInsideRoot(this.dataDir, p.filePath)))
        .join(", ");
      sources.push(`
        SELECT ts_event
        FROM read_parquet([${parquetFilesSql}], union_by_name = true)
        WHERE instrument_id = ${sqlStringLiteral(instrumentId)}
          AND timeframe = ${sqlStringLiteral(timeframe)}
      `);

      if (hotTsEvents.length > 0) {
        await conn.run("CREATE TEMP TABLE stage_hot_bar_ts (ts_event BIGINT)");
        const stmt = await conn.prepare("INSERT INTO stage_hot_bar_ts VALUES ($1)");
        try {
          for (const ts of hotTsEvents) {
            stmt.bindBigInt(1, BigInt(ts));
            await stmt.run();
            stmt.clearBindings();
          }
        } finally {
          stmt.destroySync();
        }
        sources.push("SELECT ts_event FROM stage_hot_bar_ts");
      }

      const res = await conn.run(`
        WITH combined AS (
          ${sources.join("\nUNION ALL\n")}
        )
        SELECT DISTINCT ts_event
        FROM combined
        ORDER BY ts_event ASC
      `);
      const rows = await res.getRowObjectsJS();
      return rows.map((row) => bigintToSafeInt(row.ts_event, "bar_ts_event"));
    });
  }

  async listDerivativeCoverageStatsByKind(
    instrumentId: string,
    derivPartitions: readonly ColdPartitionEntry[],
    hotPairs: ReadonlyArray<{
      readonly kind: DerivativeKind;
      readonly granularity?: string;
      readonly tsEvent: number;
    }>,
  ): Promise<
    ReadonlyMap<
      DerivativeKind,
      {
        readonly earliestTs: number;
        readonly latestTs: number;
        readonly recordCount: number;
        readonly granularities: readonly string[];
      }
    >
  > {
    const out = new Map<
      DerivativeKind,
      {
        readonly earliestTs: number;
        readonly latestTs: number;
        readonly recordCount: number;
        readonly granularities: readonly string[];
      }
    >();
    if (derivPartitions.length === 0 && hotPairs.length === 0) {
      return out;
    }

    const tfOrder = new Map<string, number>(TIMEFRAMES.map((tf, idx) => [tf, idx]));
    const sortGrans = (grans: Iterable<string>): readonly string[] =>
      Array.from(new Set(grans))
        .filter((g) => g.length > 0)
        .sort((a, b) => {
          if (a === b) return 0;
          if (a === "settlement") return -1;
          if (b === "settlement") return 1;
          const ia = tfOrder.get(a);
          const ib = tfOrder.get(b);
          if (ia !== undefined && ib !== undefined) return ia - ib;
          if (ia !== undefined) return -1;
          if (ib !== undefined) return 1;
          return a.localeCompare(b);
        });

    if (derivPartitions.length === 0) {
      const seenByKind = new Map<DerivativeKind, Set<string>>();
      const gransByKind = new Map<DerivativeKind, Set<string>>();
      const boundsByKind = new Map<DerivativeKind, { minTs: number; maxTs: number }>();
      for (const pair of hotPairs) {
        let keySet = seenByKind.get(pair.kind);
        if (!keySet) {
          keySet = new Set<string>();
          seenByKind.set(pair.kind, keySet);
        }
        keySet.add(`${pair.granularity ?? ""}|${pair.tsEvent}`);
        if (pair.granularity) {
          let gSet = gransByKind.get(pair.kind);
          if (!gSet) {
            gSet = new Set<string>();
            gransByKind.set(pair.kind, gSet);
          }
          gSet.add(pair.granularity);
        }
        const cur = boundsByKind.get(pair.kind);
        if (!cur) {
          boundsByKind.set(pair.kind, { minTs: pair.tsEvent, maxTs: pair.tsEvent });
        } else {
          if (pair.tsEvent < cur.minTs) cur.minTs = pair.tsEvent;
          if (pair.tsEvent > cur.maxTs) cur.maxTs = pair.tsEvent;
        }
      }
      for (const [kind, keySet] of seenByKind) {
        const bounds = boundsByKind.get(kind);
        if (bounds && keySet.size > 0) {
          out.set(kind, {
            earliestTs: bounds.minTs,
            latestTs: bounds.maxTs,
            recordCount: keySet.size,
            granularities: sortGrans(gransByKind.get(kind) ?? []),
          });
        }
      }
      return out;
    }

    const partitionGransByKind = new Map<DerivativeKind, Set<string>>();
    for (const part of derivPartitions) {
      const sepIdx = part.subKey.indexOf("__");
      if (sepIdx > 0) {
        const kind = part.subKey.slice(0, sepIdx) as DerivativeKind;
        const gran = part.subKey.slice(sepIdx + 2);
        if (gran.length > 0) {
          let gSet = partitionGransByKind.get(kind);
          if (!gSet) {
            gSet = new Set<string>();
            partitionGransByKind.set(kind, gSet);
          }
          gSet.add(gran);
        }
      }
    }

    return this.session.withConnection(async (conn) => {
      const sources: string[] = [];
      const parquetFilesSql = derivPartitions
        .map((p) => sqlStringLiteral(resolvePathInsideRoot(this.dataDir, p.filePath)))
        .join(", ");
      await conn.run(`
        CREATE TEMP TABLE stage_cold_deriv_cov (
          instrument_id VARCHAR,
          kind VARCHAR,
          granularity VARCHAR,
          ts_event BIGINT,
          ts_available BIGINT,
          value DECIMAL(38, 12),
          next_funding_ts BIGINT,
          funding_interval_hours INTEGER,
          revision INTEGER
        );
        INSERT INTO stage_cold_deriv_cov BY NAME
        SELECT *
        FROM read_parquet([${parquetFilesSql}], union_by_name = true)
        WHERE instrument_id = ${sqlStringLiteral(instrumentId)};
      `);
      sources.push("SELECT kind, granularity, ts_event FROM stage_cold_deriv_cov");

      if (hotPairs.length > 0) {
        await conn.run(
          "CREATE TEMP TABLE stage_hot_deriv_ts (kind VARCHAR, granularity VARCHAR, ts_event BIGINT)",
        );
        const stmt = await conn.prepare("INSERT INTO stage_hot_deriv_ts VALUES ($1, $2, $3)");
        try {
          for (const pair of hotPairs) {
            stmt.bindVarchar(1, pair.kind);
            if (pair.granularity) {
              stmt.bindVarchar(2, pair.granularity);
            } else {
              stmt.bindNull(2);
            }
            stmt.bindBigInt(3, BigInt(pair.tsEvent));
            await stmt.run();
            stmt.clearBindings();
          }
        } finally {
          stmt.destroySync();
        }
        sources.push("SELECT kind, granularity, ts_event FROM stage_hot_deriv_ts");
      }

      const res = await conn.run(`
        WITH combined AS (
          ${sources.join("\nUNION ALL\n")}
        )
        SELECT
          kind,
          MIN(ts_event) AS min_ts,
          MAX(ts_event) AS max_ts,
          COUNT(DISTINCT COALESCE(granularity, '') || '|' || CAST(ts_event AS VARCHAR)) AS cnt
        FROM combined
        GROUP BY kind
      `);
      const granRes = await conn.run(`
        WITH combined AS (
          ${sources.join("\nUNION ALL\n")}
        )
        SELECT DISTINCT kind, granularity
        FROM combined
        WHERE granularity IS NOT NULL AND granularity != ''
      `);
      const granRows = await granRes.getRowObjectsJS();
      const gransByKind = new Map<DerivativeKind, Set<string>>();
      for (const [k, set] of partitionGransByKind) {
        gransByKind.set(k, new Set(set));
      }
      for (const grow of granRows) {
        const k = grow.kind as DerivativeKind;
        const g = grow.granularity as string;
        let gSet = gransByKind.get(k);
        if (!gSet) {
          gSet = new Set<string>();
          gransByKind.set(k, gSet);
        }
        gSet.add(g);
      }

      const rows = await res.getRowObjectsJS();
      for (const row of rows) {
        const kind = row.kind as DerivativeKind;
        const earliestTs = bigintToSafeInt(row.min_ts, "deriv_min_ts");
        const latestTs = bigintToSafeInt(row.max_ts, "deriv_max_ts");
        const recordCount = bigintToSafeInt(row.cnt, "deriv_count");
        if (recordCount > 0) {
          out.set(kind, {
            earliestTs,
            latestTs,
            recordCount,
            granularities: sortGrans(gransByKind.get(kind) ?? []),
          });
        }
      }
      return out;
    });
  }

  close(): void {
    this.session.close();
  }
}
