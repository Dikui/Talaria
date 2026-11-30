import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync } from "node:fs";
import path from "node:path";
import type { DuckDBConnection } from "@duckdb/node-api";
import type {
  BarRecord,
  DerivativeKind,
  DerivativeRecord,
  Instrument,
  PitQueryOptions,
  PointInTimeView,
  Timeframe,
} from "@talaria/types";
import { instrumentStorageSlug } from "./catalog.js";
import { barQuoteScale, derivativeScaleForKind, timeframeToMs } from "./decimal-normalize.js";
import {
  DuckDbSession,
  mapDuckBarRow,
  mapDuckDerivativeRow,
  sha256File,
  sqlStringLiteral,
} from "./duckdb-session.js";
import type { HotBarRow, HotDerivativeRow } from "./hot-store.js";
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
    const prefix = dataKind === "bars" ? "bars" : "deriv";
    const safeId = instrument.instrumentId.replaceAll(":", "-");
    const slug = instrumentStorageSlug(instrument.instrumentId);
    const partitionId = `${prefix}-${safeId}-${subKey}-${monthKey}-${createdTs}-${randomUUID().slice(0, 8)}`;
    const relDir = path.posix.join(
      "cold",
      instrument.venue,
      slug,
      dataKind,
      subKey,
      monthKey,
    );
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

  async queryPit(
    options: PitQueryOptions,
    instrument: Instrument,
    barPartitions: readonly ColdPartitionEntry[],
    derivPartitions: readonly ColdPartitionEntry[],
    hotBars: readonly HotBarRow[],
    hotDerivatives: readonly HotDerivativeRow[],
  ): Promise<PointInTimeView> {
    if (barPartitions.length === 0 && hotBars.length === 0) {
      return {
        instrument,
        timeframe: options.timeframe,
        cutoffTs: options.cutoffTs,
        bars: [],
        derivatives: [],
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

      return {
        instrument,
        timeframe: options.timeframe,
        cutoffTs: options.cutoffTs,
        bars,
        derivatives,
      };
    });
  }

  close(): void {
    this.session.close();
  }
}
