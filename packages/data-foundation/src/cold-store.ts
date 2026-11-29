import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync } from "node:fs";
import path from "node:path";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import {
  BarRecordSchema,
  DerivativeRecordSchema,
  normalizeDecimalStr,
  type BarRecord,
  type DerivativeKind,
  type DerivativeRecord,
  type Instrument,
  type PitQueryOptions,
  type PointInTimeView,
  type Timeframe,
} from "@talaria/types";
import { bigintToSafeInt } from "./decimal-normalize.js";
import type { HotBarRow, HotDerivativeRow } from "./hot-store.js";
import type { ColdPartitionEntry } from "./manifest-store.js";
import { barQuoteScale, sha256File, sqlStringLiteral } from "./sql-helpers.js";

export function derivativeScaleForKind(instrument: Instrument, kind: DerivativeKind): number {
  switch (kind) {
    case "funding_rate":
      return 8;
    case "mark_price":
    case "index_price":
      return Math.max(instrument.priceScale, 8);
    case "open_interest":
      return Math.max(instrument.qtyScale, 4);
  }
}

/**
 * DuckDB-backed Parquet cold-store exporter and bitemporal ASOF JOIN query engine.
 */
export class ColdStore {
  private instancePromise: Promise<DuckDBInstance> | null = null;
  private readonly dataDir: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  private async getInstance(): Promise<DuckDBInstance> {
    if (!this.instancePromise) {
      this.instancePromise = DuckDBInstance.create(":memory:");
    }
    return this.instancePromise;
  }

  async withConnection<T>(fn: (conn: DuckDBConnection) => Promise<T>): Promise<T> {
    const inst = await this.getInstance();
    const conn = await inst.connect();
    try {
      return await fn(conn);
    } finally {
      conn.closeSync();
    }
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
    const priceScale = instrument.priceScale;
    const qtyScale = instrument.qtyScale;
    const qScale = barQuoteScale(instrument);
    const partitionId = `bars-${instrument.instrumentId}-${timeframe}-${monthKey}-${createdTs}-${randomUUID().slice(0, 8)}`;
    const relDir = path.posix.join(
      "cold",
      instrument.venue,
      instrument.instrumentId,
      "bars",
      timeframe,
      monthKey,
    );
    const absDir = path.join(this.dataDir, relDir);
    mkdirSync(absDir, { recursive: true });

    const fileName = `part-${createdTs}-${randomUUID().slice(0, 8)}.parquet`;
    const relPath = path.posix.join(relDir, fileName);
    const finalAbsPath = path.join(this.dataDir, relPath);
    const tmpAbsPath = path.join(absDir, `.${fileName}.tmp`);

    await this.withConnection(async (conn) => {
      await conn.run(`
        CREATE TEMP TABLE export_bars (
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
        )
      `);
      const stmt = await conn.prepare(`
        INSERT INTO export_bars VALUES (
          $1, $2, $3, $4,
          CAST($5 AS DECIMAL(18, ${priceScale})),
          CAST($6 AS DECIMAL(18, ${priceScale})),
          CAST($7 AS DECIMAL(18, ${priceScale})),
          CAST($8 AS DECIMAL(18, ${priceScale})),
          CAST($9 AS DECIMAL(18, ${qtyScale})),
          CAST($10 AS DECIMAL(18, ${qScale})),
          $11, $12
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
          await stmt.run();
          stmt.clearBindings();
        }
      } finally {
        stmt.destroySync();
      }
      await conn.run(
        `COPY (SELECT * FROM export_bars ORDER BY ts_event ASC, ts_available ASC, revision ASC) TO ${sqlStringLiteral(tmpAbsPath)} (FORMAT PARQUET, COMPRESSION ZSTD)`,
      );
    });

    renameSync(tmpAbsPath, finalAbsPath);
    const sha256 = sha256File(finalAbsPath);

    let minTsEvent = rows[0]!.bar.tsEvent;
    let maxTsEvent = rows[0]!.bar.tsEvent;
    let minTsAvailable = rows[0]!.bar.tsAvailable;
    let maxTsAvailable = rows[0]!.bar.tsAvailable;
    for (const item of rows) {
      if (item.bar.tsEvent < minTsEvent) minTsEvent = item.bar.tsEvent;
      if (item.bar.tsEvent > maxTsEvent) maxTsEvent = item.bar.tsEvent;
      if (item.bar.tsAvailable < minTsAvailable) minTsAvailable = item.bar.tsAvailable;
      if (item.bar.tsAvailable > maxTsAvailable) maxTsAvailable = item.bar.tsAvailable;
    }

    return {
      partitionId,
      dataKind: "bars",
      venue: instrument.venue,
      instrumentId: instrument.instrumentId,
      subKey: timeframe,
      monthKey,
      filePath: relPath,
      rowCount: rows.length,
      minTsEvent,
      maxTsEvent,
      minTsAvailable,
      maxTsAvailable,
      sha256,
      createdTs,
      active: true,
    };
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
    const partitionId = `deriv-${instrument.instrumentId}-${kind}-${monthKey}-${createdTs}-${randomUUID().slice(0, 8)}`;
    const relDir = path.posix.join(
      "cold",
      instrument.venue,
      instrument.instrumentId,
      "derivatives",
      kind,
      monthKey,
    );
    const absDir = path.join(this.dataDir, relDir);
    mkdirSync(absDir, { recursive: true });

    const fileName = `part-${createdTs}-${randomUUID().slice(0, 8)}.parquet`;
    const relPath = path.posix.join(relDir, fileName);
    const finalAbsPath = path.join(this.dataDir, relPath);
    const tmpAbsPath = path.join(absDir, `.${fileName}.tmp`);

    await this.withConnection(async (conn) => {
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
    });

    renameSync(tmpAbsPath, finalAbsPath);
    const sha256 = sha256File(finalAbsPath);

    let minTsEvent = rows[0]!.record.tsEvent;
    let maxTsEvent = rows[0]!.record.tsEvent;
    let minTsAvailable = rows[0]!.record.tsAvailable;
    let maxTsAvailable = rows[0]!.record.tsAvailable;
    for (const item of rows) {
      if (item.record.tsEvent < minTsEvent) minTsEvent = item.record.tsEvent;
      if (item.record.tsEvent > maxTsEvent) maxTsEvent = item.record.tsEvent;
      if (item.record.tsAvailable < minTsAvailable) minTsAvailable = item.record.tsAvailable;
      if (item.record.tsAvailable > maxTsAvailable) maxTsAvailable = item.record.tsAvailable;
    }

    return {
      partitionId,
      dataKind: "derivatives",
      venue: instrument.venue,
      instrumentId: instrument.instrumentId,
      subKey: kind,
      monthKey,
      filePath: relPath,
      rowCount: rows.length,
      minTsEvent,
      maxTsEvent,
      minTsAvailable,
      maxTsAvailable,
      sha256,
      createdTs,
      active: true,
    };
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

    return this.withConnection(async (conn) => {
      const priceScale = instrument.priceScale;
      const qtyScale = instrument.qtyScale;
      const qScale = barQuoteScale(instrument);

      // 1. Build unified bars view (cold Parquet + hot SQLite stage) in DuckDB
      const barSources: string[] = [];
      if (barPartitions.length > 0) {
        const parquetFilesSql = barPartitions
          .map((p) => sqlStringLiteral(path.join(this.dataDir, p.filePath)))
          .join(", ");
        barSources.push(`
          SELECT
            instrument_id,
            timeframe,
            ts_event,
            ts_available,
            open,
            high,
            low,
            close,
            volume,
            quote_volume,
            is_closed,
            revision,
            0 AS source_rank
          FROM read_parquet([${parquetFilesSql}])
          WHERE instrument_id = ${sqlStringLiteral(instrument.instrumentId)}
            AND timeframe = ${sqlStringLiteral(options.timeframe)}
            AND ts_available <= ${options.cutoffTs}
        `);
      }

      if (hotBars.length > 0) {
        await conn.run(`
          CREATE TEMP TABLE stage_hot_bars (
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
            revision INTEGER,
            source_rank INTEGER
          )
        `);
        const stmt = await conn.prepare(`
          INSERT INTO stage_hot_bars VALUES (
            $1, $2, $3, $4,
            CAST($5 AS DECIMAL(18, ${priceScale})),
            CAST($6 AS DECIMAL(18, ${priceScale})),
            CAST($7 AS DECIMAL(18, ${priceScale})),
            CAST($8 AS DECIMAL(18, ${priceScale})),
            CAST($9 AS DECIMAL(18, ${qtyScale})),
            CAST($10 AS DECIMAL(18, ${qScale})),
            $11, $12, $13
          )
        `);
        try {
          for (const item of hotBars) {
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
            stmt.bindInteger(13, item.rowId);
            await stmt.run();
            stmt.clearBindings();
          }
        } finally {
          stmt.destroySync();
        }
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
          instrument_id,
          timeframe,
          ts_event,
          ts_available,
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
      const bars: BarRecord[] = rawBarRows.map((row) =>
        BarRecordSchema.parse({
          instrumentId: row.instrument_id as string,
          timeframe: row.timeframe as Timeframe,
          tsEvent: bigintToSafeInt(row.ts_event, "bar.ts_event"),
          tsAvailable: bigintToSafeInt(row.ts_available, "bar.ts_available"),
          open: normalizeDecimalStr(row.open as string),
          high: normalizeDecimalStr(row.high as string),
          low: normalizeDecimalStr(row.low as string),
          close: normalizeDecimalStr(row.close as string),
          volume: normalizeDecimalStr(row.volume as string),
          ...(row.quote_volume !== null && row.quote_volume !== undefined
            ? { quoteVolume: normalizeDecimalStr(row.quote_volume as string) }
            : {}),
          isClosed: Boolean(row.is_closed),
          revision: bigintToSafeInt(row.revision, "bar.revision"),
        }),
      );

      let derivatives: DerivativeRecord[] = [];
      if (
        options.includeDerivatives &&
        bars.length > 0 &&
        (derivPartitions.length > 0 || hotDerivatives.length > 0)
      ) {
        const derivSources: string[] = [];

        // Group derivative Parquet partitions by kind so heterogeneous scales promote cleanly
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
              instrument_id,
              kind,
              ts_event,
              ts_available,
              CAST(value AS DECIMAL(38, 12)) AS value,
              next_funding_ts,
              revision,
              0 AS source_rank
            FROM read_parquet([${filesSql}])
            WHERE instrument_id = ${sqlStringLiteral(instrument.instrumentId)}
              AND ts_available <= ${options.cutoffTs}
          `);
        }

        if (hotDerivatives.length > 0) {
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
          const dStmt = await conn.prepare(`
            INSERT INTO stage_hot_derivs VALUES (
              $1, $2, $3, $4,
              CAST($5 AS DECIMAL(38, 12)),
              $6, $7, $8
            )
          `);
          try {
            for (const item of hotDerivatives) {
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
        derivatives = rawDerivRows.map((row) =>
          DerivativeRecordSchema.parse({
            instrumentId: row.instrument_id as string,
            kind: row.kind as DerivativeKind,
            tsEvent: bigintToSafeInt(row.ts_event, "deriv.ts_event"),
            tsAvailable: bigintToSafeInt(row.ts_available, "deriv.ts_available"),
            value: normalizeDecimalStr(row.value as string),
            ...(row.next_funding_ts !== null && row.next_funding_ts !== undefined
              ? {
                  nextFundingTs: bigintToSafeInt(
                    row.next_funding_ts,
                    "deriv.next_funding_ts",
                  ),
                }
              : {}),
            revision: bigintToSafeInt(row.revision, "deriv.revision"),
          }),
        );
      }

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
    if (this.instancePromise) {
      void this.instancePromise.then((inst) => inst.closeSync()).catch(() => {});
      this.instancePromise = null;
    }
  }
}
