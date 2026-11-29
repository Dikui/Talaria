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
import { barQuoteScale, derivativeScaleForKind } from "./decimal-normalize.js";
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
    const rankBind = includeSourceRank ? ", $13" : "";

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
        $11, $12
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
        stmt.bindBoolean(11, b.isClosed);
        stmt.bindInteger(12, item.revision);
        if (includeSourceRank) {
          stmt.bindInteger(13, item.rowId);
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
    const partitionId = `${prefix}-${instrument.instrumentId}-${subKey}-${monthKey}-${createdTs}-${randomUUID().slice(0, 8)}`;
    const relDir = path.posix.join(
      "cold",
      instrument.venue,
      instrument.instrumentId,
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
            revision INTEGER
          )
        `);
        const stmt = await conn.prepare(`
          INSERT INTO export_derivs VALUES (
            $1, $2, $3, $4,
            CAST($5 AS DECIMAL(18, ${scale})),
            $6, $7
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
            stmt.bindInteger(7, item.revision);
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
    if (barPartitions.length > 0) {
      const parquetFilesSql = barPartitions
        .map((p) => sqlStringLiteral(path.join(this.dataDir, p.filePath)))
        .join(", ");
      barSources.push(`
        SELECT
          instrument_id, timeframe, ts_event, ts_available,
          open, high, low, close, volume, quote_volume, is_closed, revision,
          0 AS source_rank
        FROM read_parquet([${parquetFilesSql}])
        WHERE instrument_id = ${sqlStringLiteral(instrument.instrumentId)}
          AND timeframe = ${sqlStringLiteral(options.timeframe)}
          AND ts_available <= ${options.cutoffTs}
      `);
    }

    if (hotBars.length > 0) {
      await this.stageBarsTable(conn, "stage_hot_bars", instrument, hotBars, true);
      barSources.push(`
        SELECT
          instrument_id, timeframe, ts_event, ts_available,
          open, high, low, close, volume, quote_volume, is_closed, revision, source_rank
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
          open, high, low, close, volume, quote_volume, is_closed, revision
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
    for (const [, kindParts] of byKind) {
      const filesSql = kindParts
        .map((p) => sqlStringLiteral(path.join(this.dataDir, p.filePath)))
        .join(", ");
      derivSources.push(`
        SELECT
          instrument_id, kind, ts_event, ts_available,
          CAST(value AS DECIMAL(38, 12)) AS value,
          next_funding_ts, revision, 0 AS source_rank
        FROM read_parquet([${filesSql}])
        WHERE instrument_id = ${sqlStringLiteral(instrument.instrumentId)}
          AND ts_available <= ${options.cutoffTs}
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
            $6, $7, $8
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
            dStmt.bindInteger(7, item.revision);
            dStmt.bindInteger(8, item.rowId);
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
          value, next_funding_ts, revision, source_rank
        FROM stage_hot_derivs
        WHERE ts_available <= ${options.cutoffTs}
      `);
    }

    const derivRes = await conn.run(`
      WITH combined_derivs AS (
        ${derivSources.join("\nUNION ALL\n")}
      ),
      dedup_derivs AS (
        SELECT
          instrument_id, kind, ts_event, ts_available,
          value, next_funding_ts, revision
        FROM combined_derivs
        QUALIFY ROW_NUMBER() OVER (
          PARTITION BY kind, ts_event
          ORDER BY ts_available DESC, revision DESC, source_rank DESC
        ) = 1
      ),
      kinds AS (
        SELECT DISTINCT kind FROM dedup_derivs
      ),
      bar_kinds AS (
        SELECT b.ts_event AS bar_ts, k.kind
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
          d.revision
        FROM bar_kinds bk
        ASOF JOIN dedup_derivs d
          ON bk.kind = d.kind AND bk.bar_ts >= d.ts_event
      )
      SELECT DISTINCT
        instrument_id, kind, ts_event, ts_available,
        value, next_funding_ts, revision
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
