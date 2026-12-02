import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync } from "node:fs";
import path from "node:path";
import type { DuckDBConnection } from "@duckdb/node-api";
import type {
  BarRecord,
  DerivativeKind,
  DerivativeRecord,
  Instrument,
  LiquidationRecord,
  OrderBookSummaryRecord,
  PitQueryOptions,
  PointInTimeView,
  Timeframe,
} from "@talaria/types";
import { instrumentStorageSlug } from "./catalog.js";
import {
  barQuoteScale,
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
    const qScale = barQuoteScale(instrument);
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
        quote_volume DECIMAL(18, ${qScale}),
        taker_buy_volume DECIMAL(18, ${qtyScale}),
        taker_buy_quote_volume DECIMAL(18, ${qScale}),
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
        CAST($10 AS DECIMAL(18, ${qScale})),
        CAST($11 AS DECIMAL(18, ${qtyScale})),
        CAST($12 AS DECIMAL(18, ${qScale})),
        $13, $14
        ${rankBind}
      )
    `);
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
    const safeId = instrument.instrumentId.replaceAll(":", "-");
    const slug = instrumentStorageSlug(instrument.instrumentId);
    const partitionId = `${prefix}-${safeId}-${subKey}-${monthKey}-${createdTs}-${randomUUID().slice(0, 8)}`;
    const relDir =
      dataKind === "liquidations" || dataKind === "orderbook_summary"
        ? path.posix.join("cold", instrument.venue, slug, dataKind, monthKey)
        : path.posix.join("cold", instrument.venue, slug, dataKind, subKey, monthKey);
    const absDir = path.join(this.dataDir, relDir);
    mkdirSync(absDir, { recursive: true });

    const fileName = `part-${createdTs}-${randomUUID().slice(0, 8)}.parquet`;
    const relPath = path.posix.join(relDir, fileName);
    const finalAbsPath = path.join(this.dataDir, relPath);
    const tmpAbsPath = path.join(absDir, `.${fileName}.tmp`);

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
    return this.exportParquetAtomic(
      "derivatives",
      instrument,
      kind,
      monthKey,
      createdTs,
      async (conn, tmpAbsPath) => {
        await conn.run(`
          CREATE TEMP TABLE export_derivs (
            instrument_id VARCHAR,
            kind VARCHAR,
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
            $1, $2, $3, $4,
            CAST($5 AS DECIMAL(18, ${scale})),
            $6, $7, $8
          )
        `);
        try {
          for (const item of rows) {
            const r = item.record;
            stmt.bindVarchar(1, r.instrumentId);
            stmt.bindVarchar(2, r.kind);
            stmt.bindBigInt(3, BigInt(r.tsEvent));
            stmt.bindBigInt(4, BigInt(r.tsAvailable));
            stmt.bindVarchar(5, r.value);
            if (r.nextFundingTs !== undefined) {
              stmt.bindBigInt(6, BigInt(r.nextFundingTs));
            } else {
              stmt.bindNull(6);
            }
            if (r.fundingIntervalHours !== undefined) {
              stmt.bindInteger(7, r.fundingIntervalHours);
            } else {
              stmt.bindNull(7);
            }
            stmt.bindInteger(8, item.revision);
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
    const qScale = barQuoteScale(instrument);
    if (barPartitions.length > 0) {
      const parquetFilesSql = barPartitions
        .map((p) => sqlStringLiteral(path.join(this.dataDir, p.filePath)))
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
          quote_volume DECIMAL(18, ${qScale}),
          taker_buy_volume DECIMAL(18, ${qtyScale}),
          taker_buy_quote_volume DECIMAL(18, ${qScale}),
          is_closed BOOLEAN,
          revision INTEGER,
          source_rank INTEGER
        );
        INSERT INTO stage_cold_bars BY NAME
        SELECT *, 0 AS source_rank
        FROM read_parquet([${parquetFilesSql}], union_by_name = true)
        WHERE instrument_id = ${sqlStringLiteral(instrument.instrumentId)}
          AND timeframe = ${sqlStringLiteral(options.timeframe)}
          AND ts_available <= ${options.cutoffTs};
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

    const byKind = new Map<string, ColdPartitionEntry[]>();
    for (const p of derivPartitions) {
      const list = byKind.get(p.subKey) ?? [];
      list.push(p);
      byKind.set(p.subKey, list);
    }
    for (const [kindKey, kindParts] of byKind) {
      const filesSql = kindParts
        .map((p) => sqlStringLiteral(path.join(this.dataDir, p.filePath)))
        .join(", ");
      const safeTableSuffix = kindKey.replace(/[^a-zA-Z0-9_]/g, "_");
      const coldTable = `stage_cold_derivs_${safeTableSuffix}`;
      await conn.run(`
        CREATE TEMP TABLE ${coldTable} (
          instrument_id VARCHAR,
          kind VARCHAR,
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
          AND ts_available <= ${options.cutoffTs};
      `);
      derivSources.push(`
        SELECT
          instrument_id, kind, ts_event, ts_available,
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
            $1, $2, $3, $4,
            CAST(CAST($5 AS DECIMAL(18, ${kindScale})) AS DECIMAL(38, 12)),
            $6, $7, $8, $9
          )
        `);
        try {
          for (const item of items) {
            const r = item.record;
            dStmt.bindVarchar(1, r.instrumentId);
            dStmt.bindVarchar(2, r.kind);
            dStmt.bindBigInt(3, BigInt(r.tsEvent));
            dStmt.bindBigInt(4, BigInt(r.tsAvailable));
            dStmt.bindVarchar(5, r.value);
            if (r.nextFundingTs !== undefined) {
              dStmt.bindBigInt(6, BigInt(r.nextFundingTs));
            } else {
              dStmt.bindNull(6);
            }
            if (r.fundingIntervalHours !== undefined) {
              dStmt.bindInteger(7, r.fundingIntervalHours);
            } else {
              dStmt.bindNull(7);
            }
            dStmt.bindInteger(8, item.revision);
            dStmt.bindInteger(9, item.rowId);
            await dStmt.run();
            dStmt.clearBindings();
          }
        } finally {
          dStmt.destroySync();
        }
      }
      derivSources.push(`
        SELECT
          instrument_id, kind, ts_event, ts_available,
          value, next_funding_ts, funding_interval_hours, revision, source_rank
        FROM stage_hot_derivs
        WHERE ts_available <= ${options.cutoffTs}
      `);
    }

    const tfMs = timeframeToMs(options.timeframe);
    const derivRes = await conn.run(`
      WITH combined_derivs AS (
        ${derivSources.join("\nUNION ALL\n")}
      ),
      dedup_derivs AS (
        SELECT
          instrument_id, kind, ts_event, ts_available,
          value, next_funding_ts, funding_interval_hours, revision
        FROM combined_derivs
        QUALIFY ROW_NUMBER() OVER (
          PARTITION BY kind, ts_event
          ORDER BY ts_available DESC, revision DESC, source_rank DESC
        ) = 1
      ),
      kinds AS (
        SELECT DISTINCT kind FROM dedup_derivs
      ),
      bar_bounds AS (
        SELECT MIN(ts_event) AS min_bar_ts FROM pit_bars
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
          d.ts_event,
          d.ts_available,
          CAST(d.value AS VARCHAR) AS value,
          d.next_funding_ts,
          d.funding_interval_hours,
          d.revision
        FROM dedup_derivs d, bar_bounds bb
        WHERE d.ts_event >= bb.min_bar_ts AND d.ts_event <= ${options.cutoffTs}
      )
      SELECT DISTINCT
        instrument_id, kind, ts_event, ts_available,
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

    if (liqPartitions.length > 0) {
      const filesSql = liqPartitions
        .map((p) => sqlStringLiteral(path.join(this.dataDir, p.filePath)))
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
          AND ts_available <= ${options.cutoffTs};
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
      WHERE l.ts_event >= bb.min_bar_ts AND l.ts_event <= ${options.cutoffTs}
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

    if (obPartitions.length > 0) {
      const filesSql = obPartitions
        .map((p) => sqlStringLiteral(path.join(this.dataDir, p.filePath)))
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
          AND ts_available <= ${options.cutoffTs};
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
        WHERE s.ts_event >= bb.min_bar_ts AND s.ts_event <= ${options.cutoffTs}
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
        .map((p) => sqlStringLiteral(path.join(this.dataDir, p.filePath)))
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
    hotPairs: ReadonlyArray<{ readonly kind: DerivativeKind; readonly tsEvent: number }>,
  ): Promise<
    ReadonlyMap<
      DerivativeKind,
      { readonly earliestTs: number; readonly latestTs: number; readonly recordCount: number }
    >
  > {
    const out = new Map<
      DerivativeKind,
      { readonly earliestTs: number; readonly latestTs: number; readonly recordCount: number }
    >();
    if (derivPartitions.length === 0 && hotPairs.length === 0) {
      return out;
    }
    if (derivPartitions.length === 0) {
      const seenByKind = new Map<DerivativeKind, Set<number>>();
      for (const pair of hotPairs) {
        let set = seenByKind.get(pair.kind);
        if (!set) {
          set = new Set<number>();
          seenByKind.set(pair.kind, set);
        }
        set.add(pair.tsEvent);
      }
      for (const [kind, tsSet] of seenByKind) {
        let minTs = Infinity;
        let maxTs = -Infinity;
        for (const ts of tsSet) {
          if (ts < minTs) minTs = ts;
          if (ts > maxTs) maxTs = ts;
        }
        if (tsSet.size > 0) {
          out.set(kind, {
            earliestTs: minTs,
            latestTs: maxTs,
            recordCount: tsSet.size,
          });
        }
      }
      return out;
    }

    return this.session.withConnection(async (conn) => {
      const sources: string[] = [];
      const parquetFilesSql = derivPartitions
        .map((p) => sqlStringLiteral(path.join(this.dataDir, p.filePath)))
        .join(", ");
      sources.push(`
        SELECT kind, ts_event
        FROM read_parquet([${parquetFilesSql}], union_by_name = true)
        WHERE instrument_id = ${sqlStringLiteral(instrumentId)}
      `);

      if (hotPairs.length > 0) {
        await conn.run("CREATE TEMP TABLE stage_hot_deriv_ts (kind VARCHAR, ts_event BIGINT)");
        const stmt = await conn.prepare("INSERT INTO stage_hot_deriv_ts VALUES ($1, $2)");
        try {
          for (const pair of hotPairs) {
            stmt.bindVarchar(1, pair.kind);
            stmt.bindBigInt(2, BigInt(pair.tsEvent));
            await stmt.run();
            stmt.clearBindings();
          }
        } finally {
          stmt.destroySync();
        }
        sources.push("SELECT kind, ts_event FROM stage_hot_deriv_ts");
      }

      const res = await conn.run(`
        WITH combined AS (
          ${sources.join("\nUNION ALL\n")}
        )
        SELECT
          kind,
          MIN(ts_event) AS min_ts,
          MAX(ts_event) AS max_ts,
          COUNT(DISTINCT ts_event) AS cnt
        FROM combined
        GROUP BY kind
      `);
      const rows = await res.getRowObjectsJS();
      for (const row of rows) {
        const kind = row.kind as DerivativeKind;
        const earliestTs = bigintToSafeInt(row.min_ts, "deriv_min_ts");
        const latestTs = bigintToSafeInt(row.max_ts, "deriv_max_ts");
        const recordCount = bigintToSafeInt(row.cnt, "deriv_count");
        if (recordCount > 0) {
          out.set(kind, { earliestTs, latestTs, recordCount });
        }
      }
      return out;
    });
  }

  close(): void {
    this.session.close();
  }
}
