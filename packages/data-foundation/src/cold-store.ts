import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync } from "node:fs";
import path from "node:path";
import type { DuckDBConnection } from "@duckdb/node-api";
import {
  TIMEFRAMES,
  type BarGapWindow,
  type BarRecord,
  type DerivativeKind,
  type DerivativeRecord,
  type HistoricalRangeDataset,
  type HistoricalRangeQueryOptions,
  type Instrument,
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
  barCloseTs,
  barQuoteStorageScale,
  bigintToSafeInt,
  derivativeScaleForKind,
  timeframeToMs,
} from "./decimal-normalize.js";
import {
  DuckDbSession,
  mapDuckBarRow,
  mapDuckDerivativeRow,
  sha256Buffer,
  sqlStringLiteral,
} from "./duckdb-session.js";
import type {
  HotBarRow,
  HotDerivativeRow,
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

function barCloseSql(col: string, timeframe: Timeframe): string {
  if (timeframe === "1M") {
    return `epoch_ms(make_timestamp(CAST(${col} AS BIGINT) * 1000) + INTERVAL 1 MONTH)`;
  }
  return `(${col} + ${timeframeToMs(timeframe)})`;
}

const VALID_TIMEFRAMES_SET: ReadonlySet<string> = new Set(TIMEFRAMES);

interface ParsedDerivSubKey {
  readonly kind: string;
  readonly gran: string | null;
}

function parseDerivativeSubKey(subKey: string): ParsedDerivSubKey {
  const sepIdx = subKey.indexOf("__");
  if (sepIdx > 0) {
    return {
      kind: subKey.slice(0, sepIdx),
      gran: subKey.slice(sepIdx + 2),
    };
  }
  return { kind: subKey, gran: null };
}

function derivativeGranularityMs(gran: string | null): number {
  if (gran !== null && VALID_TIMEFRAMES_SET.has(gran)) {
    return timeframeToMs(gran as Timeframe);
  }
  return 300_000;
}

interface FallbackGranRank {
  readonly tier: number;
  readonly secondary: number;
  readonly nullTieBreak: number;
}

function fallbackGranularityRank(gran: string | null, tfMs: number): FallbackGranRank {
  const granMs = derivativeGranularityMs(gran);
  return {
    tier: granMs <= tfMs ? 0 : 1,
    secondary: granMs <= tfMs ? -granMs : granMs,
    nullTieBreak: gran === null || gran === "" ? 1 : 0,
  };
}

function compareFallbackRank(a: FallbackGranRank, b: FallbackGranRank): number {
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (a.secondary !== b.secondary) return a.secondary - b.secondary;
  return a.nullTieBreak - b.nullTieBreak;
}

/**
 * Prunes derivative cold partitions before DuckDB `read_parquet` using exact-granularity
 * manifest coverage bounds and SQL fallback ranking without weakening bitemporal PIT semantics.
 */
export function selectDerivativePartitionsForQuery(
  derivPartitions: readonly ColdPartitionEntry[],
  timeframe: Timeframe,
  windowStartTs: number,
  upperBoundTs: number,
  cutoffTs: number,
): {
  readonly inWindowPartitions: readonly ColdPartitionEntry[];
  readonly anchorPartitions: readonly ColdPartitionEntry[];
} {
  const tfMs = timeframeToMs(timeframe);
  const byKind = new Map<string, ColdPartitionEntry[]>();
  for (const p of derivPartitions) {
    if (p.minTsEvent > upperBoundTs) continue;
    const { kind } = parseDerivativeSubKey(p.subKey);
    let list = byKind.get(kind);
    if (!list) {
      list = [];
      byKind.set(kind, list);
    }
    list.push(p);
  }

  const inWindowPartitions: ColdPartitionEntry[] = [];
  const anchorPartitions: ColdPartitionEntry[] = [];

  for (const [kind, kindParts] of byKind) {
    let surviving = kindParts;
    let skipNonExactAnchors = false;

    if (kind !== "funding_rate") {
      let exactAnchorMin = false;
      let exactMin = Number.POSITIVE_INFINITY;
      let exactMax = Number.NEGATIVE_INFINITY;

      for (const p of kindParts) {
        const { gran } = parseDerivativeSubKey(p.subKey);
        if (gran !== timeframe || p.maxTsAvailable > cutoffTs) {
          continue;
        }
        if (p.minTsEvent < windowStartTs) {
          exactAnchorMin = true;
        }
        if (p.minTsEvent >= windowStartTs && p.minTsEvent <= upperBoundTs) {
          if (p.minTsEvent < exactMin) exactMin = p.minTsEvent;
        }
        if (p.maxTsEvent >= windowStartTs && p.maxTsEvent <= upperBoundTs) {
          if (p.maxTsEvent > exactMax) exactMax = p.maxTsEvent;
        }
      }

      if (exactAnchorMin && Number.isFinite(exactMax)) {
        exactMin = Math.min(exactMin, windowStartTs);
      }

      const hasGuaranteedExact =
        Number.isFinite(exactMin) && Number.isFinite(exactMax) && exactMin <= exactMax;
      if (hasGuaranteedExact && exactMin <= windowStartTs) {
        skipNonExactAnchors = true;
      }

      const isFlowKind = kind === "taker_buy_volume" || kind === "taker_sell_volume";
      surviving = kindParts.filter((p) => {
        const { gran } = parseDerivativeSubKey(p.subKey);
        if (gran === timeframe) {
          return true;
        }
        if (hasGuaranteedExact && p.minTsEvent >= exactMin && p.maxTsEvent < exactMax + tfMs) {
          return false;
        }
        if (
          !isFlowKind &&
          hasGuaranteedExact &&
          p.minTsEvent >= exactMax + tfMs &&
          gran !== null &&
          derivativeGranularityMs(gran) > tfMs
        ) {
          return false;
        }
        return true;
      });

      if (isFlowKind) {
        const effectiveCutoffUpper = Math.min(upperBoundTs, cutoffTs);
        let bestRank: FallbackGranRank | null = null;
        for (const p of surviving) {
          const { gran } = parseDerivativeSubKey(p.subKey);
          if (gran === timeframe || p.maxTsAvailable > cutoffTs) {
            continue;
          }
          const hasUncoveredStart =
            p.minTsEvent >= windowStartTs &&
            p.minTsEvent <= effectiveCutoffUpper &&
            (!hasGuaranteedExact || p.minTsEvent < exactMin);
          const hasUncoveredEnd =
            p.maxTsEvent >= windowStartTs &&
            p.maxTsEvent <= effectiveCutoffUpper &&
            (!hasGuaranteedExact || p.maxTsEvent >= exactMax + tfMs);
          if (!hasUncoveredStart && !hasUncoveredEnd) {
            continue;
          }
          const rank = fallbackGranularityRank(gran, tfMs);
          if (!bestRank || compareFallbackRank(rank, bestRank) < 0) {
            bestRank = rank;
          }
        }
        if (bestRank !== null) {
          const winningRank = bestRank;
          surviving = surviving.filter((p) => {
            const { gran } = parseDerivativeSubKey(p.subKey);
            if (gran === timeframe) {
              return true;
            }
            return compareFallbackRank(fallbackGranularityRank(gran, tfMs), winningRank) <= 0;
          });
        }
      }
    }

    const bySubKey = new Map<string, ColdPartitionEntry[]>();
    for (const p of surviving) {
      let list = bySubKey.get(p.subKey);
      if (!list) {
        list = [];
        bySubKey.set(p.subKey, list);
      }
      list.push(p);
    }

    for (const [subKey, subParts] of bySubKey) {
      const { gran } = parseDerivativeSubKey(subKey);
      const isNonExact = kind !== "funding_rate" && gran !== timeframe;
      const preWindow: ColdPartitionEntry[] = [];
      for (const p of subParts) {
        if (p.maxTsEvent >= windowStartTs) {
          inWindowPartitions.push(p);
        } else if (!isNonExact || !skipNonExactAnchors) {
          preWindow.push(p);
        }
      }
      if (preWindow.length > 0) {
        preWindow.sort((a, b) => b.maxTsEvent - a.maxTsEvent || b.createdTs - a.createdTs);
        const anchorTop = preWindow.find((p) => p.maxTsAvailable <= cutoffTs);
        if (anchorTop) {
          for (const p of preWindow) {
            if (p.maxTsEvent >= anchorTop.minTsEvent) {
              anchorPartitions.push(p);
            }
          }
        } else {
          anchorPartitions.push(...preWindow);
        }
      }
    }
  }

  return { inWindowPartitions, anchorPartitions };
}

export interface ColdDerivativeSubKeyStatEntry {
  readonly kind: DerivativeKind;
  readonly gran: string;
  readonly earliestTs: number;
  readonly latestTs: number;
  readonly recordCount: number;
}

/**
 * DuckDB-backed Parquet cold-store exporter and bitemporal ASOF JOIN query engine.
 */
export class ColdStore {
  private readonly dataDir: string;
  private readonly session: DuckDbSession;

  constructor(
    dataDir: string,
    session: DuckDbSession = new DuckDbSession({
      tempRootDir: path.join(dataDir, "runtime", "duckdb-tmp"),
    }),
  ) {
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
    const rankColDef = includeSourceRank ? ", source_rank INTEGER" : "";
    const rankSelect = includeSourceRank ? ", source_rank" : "";

    if (rows.length === 0) {
      await conn.run(`
        CREATE TEMP TABLE ${tableName} (
          instrument_id VARCHAR,
          timeframe VARCHAR,
          ts_event BIGINT,
          ts_available BIGINT,
          source_ts_available BIGINT,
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
          ${rankColDef}
        )
      `);
      return;
    }

    const rawTable = `${tableName}_raw`;
    await conn.run(`
      CREATE TEMP TABLE ${rawTable} (
        instrument_id VARCHAR,
        timeframe VARCHAR,
        ts_event BIGINT,
        ts_available BIGINT,
        source_ts_available BIGINT,
        open VARCHAR,
        high VARCHAR,
        low VARCHAR,
        close VARCHAR,
        volume VARCHAR,
        quote_volume VARCHAR,
        taker_buy_volume VARCHAR,
        taker_buy_quote_volume VARCHAR,
        is_closed BOOLEAN,
        revision INTEGER
        ${rankColDef}
      )
    `);
    const appender = await conn.createAppender(rawTable, null, "temp");
    try {
      for (const item of rows) {
        const b = item.bar;
        appender.appendVarchar(b.instrumentId);
        appender.appendVarchar(b.timeframe);
        appender.appendBigInt(BigInt(b.tsEvent));
        appender.appendBigInt(BigInt(b.tsAvailable));
        if (b.sourceTsAvailable !== undefined) {
          appender.appendBigInt(BigInt(b.sourceTsAvailable));
        } else {
          appender.appendNull();
        }
        appender.appendVarchar(b.open);
        appender.appendVarchar(b.high);
        appender.appendVarchar(b.low);
        appender.appendVarchar(b.close);
        appender.appendVarchar(b.volume);
        if (b.quoteVolume !== undefined) {
          appender.appendVarchar(b.quoteVolume);
        } else {
          appender.appendNull();
        }
        if (b.takerBuyVolume !== undefined) {
          appender.appendVarchar(b.takerBuyVolume);
        } else {
          appender.appendNull();
        }
        if (b.takerBuyQuoteVolume !== undefined) {
          appender.appendVarchar(b.takerBuyQuoteVolume);
        } else {
          appender.appendNull();
        }
        appender.appendBoolean(b.isClosed);
        appender.appendInteger(item.revision);
        if (includeSourceRank) {
          appender.appendInteger(item.rowId >= 0 ? item.rowId + 1 : 1);
        }
        appender.endRow();
      }
      appender.flushSync();
    } finally {
      appender.closeSync();
    }
    await conn.run(`
      CREATE TEMP TABLE ${tableName} AS
      SELECT
        instrument_id,
        timeframe,
        ts_event,
        ts_available,
        source_ts_available,
        CAST(open AS DECIMAL(18, ${priceScale})) AS open,
        CAST(high AS DECIMAL(18, ${priceScale})) AS high,
        CAST(low AS DECIMAL(18, ${priceScale})) AS low,
        CAST(close AS DECIMAL(18, ${priceScale})) AS close,
        CAST(volume AS DECIMAL(18, ${qtyScale})) AS volume,
        CAST(quote_volume AS DECIMAL(38, ${qScale})) AS quote_volume,
        CAST(taker_buy_volume AS DECIMAL(18, ${qtyScale})) AS taker_buy_volume,
        CAST(taker_buy_quote_volume AS DECIMAL(38, ${qScale})) AS taker_buy_quote_volume,
        is_closed,
        revision${rankSelect}
      FROM ${rawTable};
      DROP TABLE ${rawTable};
    `);
  }

  private async exportParquetAtomic(
    dataKind: PartitionDataKind,
    instrument: Instrument,
    subKey: string,
    monthKey: string,
    createdTs: number,
    writeTableAndCopy: (conn: DuckDBConnection, tmpAbsPath: string) => Promise<{
      readonly rowCount: number;
      readonly bounds: ReturnType<typeof computeTimeBounds>;
    } | void>,
    rowCount: number,
    bounds: ReturnType<typeof computeTimeBounds>,
  ): Promise<ColdPartitionEntry> {
    const prefixMap: Record<PartitionDataKind, string> = {
      bars: "bars",
      derivatives: "deriv",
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
    const relDir = path.posix.join("cold", safeVenue, slug, dataKind, safeSubKey, safeMonthKey);
    const absDir = resolvePathInsideRoot(this.dataDir, relDir);
    mkdirSync(absDir, { recursive: true });

    const fileName = `part-${createdTs}-${randomUUID().slice(0, 8)}.parquet`;
    const relPath = path.posix.join(relDir, fileName);
    const finalAbsPath = resolvePathInsideRoot(this.dataDir, relPath);
    const tmpAbsPath = resolvePathInsideRoot(this.dataDir, path.posix.join(relDir, `.${fileName}.tmp`));

    let actualMeta:
      | {
          readonly rowCount: number;
          readonly bounds: ReturnType<typeof computeTimeBounds>;
        }
      | undefined;
    await this.session.withConnection(async (conn) => {
      const res = await writeTableAndCopy(conn, tmpAbsPath);
      if (res) {
        actualMeta = res;
      }
    });

    renameSync(tmpAbsPath, finalAbsPath);
    const fileBuf = readFileSync(finalAbsPath);
    const sha256 = sha256Buffer(fileBuf);
    const fileSizeBytes = fileBuf.byteLength;
    const finalRowCount = actualMeta ? actualMeta.rowCount : rowCount;
    const finalBounds = actualMeta ? actualMeta.bounds : bounds;

    return {
      partitionId,
      dataKind,
      venue: instrument.venue,
      instrumentId: instrument.instrumentId,
      subKey,
      monthKey,
      filePath: relPath,
      rowCount: finalRowCount,
      ...finalBounds,
      fileSizeBytes,
      sha256,
      createdTs,
      active: true,
    };
  }

  /**
   * Compacts multiple active cold Parquet partitions in a single `(instrument, dataKind, subKey, monthKey)`
   * bucket into one sorted ZSTD Parquet file without deduplicating or mutating bitemporal revisions.
   */
  async compactPartitionGroup(
    instrument: Instrument,
    dataKind: PartitionDataKind,
    subKey: string,
    monthKey: string,
    partitions: readonly ColdPartitionEntry[],
    createdTs: number,
  ): Promise<ColdPartitionEntry> {
    if (partitions.length === 0) {
      throw new Error("Cannot compact empty partition group");
    }
    const parquetFilesSql = partitions
      .map((p) => sqlStringLiteral(resolvePathInsideRoot(this.dataDir, p.filePath)))
      .join(", ");
    const fallbackBounds = {
      minTsEvent: Math.min(...partitions.map((p) => p.minTsEvent)),
      maxTsEvent: Math.max(...partitions.map((p) => p.maxTsEvent)),
      minTsAvailable: Math.min(...partitions.map((p) => p.minTsAvailable)),
      maxTsAvailable: Math.max(...partitions.map((p) => p.maxTsAvailable)),
    };
    const fallbackCount = partitions.reduce((sum, p) => sum + p.rowCount, 0);

    return this.exportParquetAtomic(
      dataKind,
      instrument,
      subKey,
      monthKey,
      createdTs,
      async (conn, tmpAbsPath) => {
        const descRes = await conn.run(
          `DESCRIBE SELECT * FROM read_parquet([${parquetFilesSql}], union_by_name = true)`,
        );
        const descRows = await descRes.getRowObjectsJS();
        const colNames = new Set(descRows.map((r) => String(r.column_name)));

        let selectSql: string;
        if (dataKind === "bars") {
          const priceScale = instrument.priceScale;
          const qtyScale = instrument.qtyScale;
          const qScale = barQuoteStorageScale(instrument);
          const qvExpr = colNames.has("quote_volume")
            ? `CAST(quote_volume AS DECIMAL(38, ${qScale}))`
            : `CAST(NULL AS DECIMAL(38, ${qScale}))`;
          const tbvExpr = colNames.has("taker_buy_volume")
            ? `CAST(taker_buy_volume AS DECIMAL(18, ${qtyScale}))`
            : `CAST(NULL AS DECIMAL(18, ${qtyScale}))`;
          const tbqvExpr = colNames.has("taker_buy_quote_volume")
            ? `CAST(taker_buy_quote_volume AS DECIMAL(38, ${qScale}))`
            : `CAST(NULL AS DECIMAL(38, ${qScale}))`;
          const srcTaExpr = colNames.has("source_ts_available")
            ? "CAST(source_ts_available AS BIGINT)"
            : "CAST(NULL AS BIGINT)";
          selectSql = `
            SELECT
              CAST(instrument_id AS VARCHAR) AS instrument_id,
              CAST(timeframe AS VARCHAR) AS timeframe,
              CAST(ts_event AS BIGINT) AS ts_event,
              CAST(ts_available AS BIGINT) AS ts_available,
              ${srcTaExpr} AS source_ts_available,
              CAST(open AS DECIMAL(18, ${priceScale})) AS open,
              CAST(high AS DECIMAL(18, ${priceScale})) AS high,
              CAST(low AS DECIMAL(18, ${priceScale})) AS low,
              CAST(close AS DECIMAL(18, ${priceScale})) AS close,
              CAST(volume AS DECIMAL(18, ${qtyScale})) AS volume,
              ${qvExpr} AS quote_volume,
              ${tbvExpr} AS taker_buy_volume,
              ${tbqvExpr} AS taker_buy_quote_volume,
              CAST(is_closed AS BOOLEAN) AS is_closed,
              CAST(revision AS INTEGER) AS revision
            FROM read_parquet([${parquetFilesSql}], union_by_name = true)
            ORDER BY ts_event ASC, ts_available ASC, revision ASC
          `;
        } else {
          const { kind } = parseDerivativeSubKey(subKey);
          const scale = derivativeScaleForKind(instrument, kind as DerivativeKind);
          const granExpr = colNames.has("granularity")
            ? "CAST(granularity AS VARCHAR)"
            : "CAST(NULL AS VARCHAR)";
          const nftExpr = colNames.has("next_funding_ts")
            ? "CAST(next_funding_ts AS BIGINT)"
            : "CAST(NULL AS BIGINT)";
          const fihExpr = colNames.has("funding_interval_hours")
            ? "CAST(funding_interval_hours AS INTEGER)"
            : "CAST(NULL AS INTEGER)";
          const srcTaExpr = colNames.has("source_ts_available")
            ? "CAST(source_ts_available AS BIGINT)"
            : "CAST(NULL AS BIGINT)";
          selectSql = `
            SELECT
              CAST(instrument_id AS VARCHAR) AS instrument_id,
              CAST(kind AS VARCHAR) AS kind,
              ${granExpr} AS granularity,
              CAST(ts_event AS BIGINT) AS ts_event,
              CAST(ts_available AS BIGINT) AS ts_available,
              ${srcTaExpr} AS source_ts_available,
              CAST(value AS DECIMAL(18, ${scale})) AS value,
              ${nftExpr} AS next_funding_ts,
              ${fihExpr} AS funding_interval_hours,
              CAST(revision AS INTEGER) AS revision
            FROM read_parquet([${parquetFilesSql}], union_by_name = true)
            ORDER BY ts_event ASC, ts_available ASC, revision ASC
          `;
        }

        await conn.run(`CREATE TEMP TABLE compact_stage AS ${selectSql}`);
        const statsRes = await conn.run(`
          SELECT
            COUNT(*) AS cnt,
            MIN(ts_event) AS min_te,
            MAX(ts_event) AS max_te,
            MIN(ts_available) AS min_ta,
            MAX(ts_available) AS max_ta
          FROM compact_stage
        `);
        const statsRows = await statsRes.getRowObjectsJS();
        const stats = statsRows[0];
        const actualRowCount = stats ? bigintToSafeInt(stats.cnt, "compact_cnt") : fallbackCount;
        const actualBounds =
          stats &&
          stats.min_te !== null &&
          stats.max_te !== null &&
          stats.min_ta !== null &&
          stats.max_ta !== null
            ? {
                minTsEvent: bigintToSafeInt(stats.min_te, "compact_min_te"),
                maxTsEvent: bigintToSafeInt(stats.max_te, "compact_max_te"),
                minTsAvailable: bigintToSafeInt(stats.min_ta, "compact_min_ta"),
                maxTsAvailable: bigintToSafeInt(stats.max_ta, "compact_max_ta"),
              }
            : fallbackBounds;

        await conn.run(
          `COPY (SELECT * FROM compact_stage ORDER BY ts_event ASC, ts_available ASC, revision ASC) TO ${sqlStringLiteral(tmpAbsPath)} (FORMAT PARQUET, COMPRESSION ZSTD, ROW_GROUP_SIZE 250000);
           DROP TABLE compact_stage;`,
        );

        return { rowCount: actualRowCount, bounds: actualBounds };
      },
      fallbackCount,
      fallbackBounds,
    );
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
          CREATE TEMP TABLE export_derivs_raw (
            instrument_id VARCHAR,
            kind VARCHAR,
            granularity VARCHAR,
            ts_event BIGINT,
            ts_available BIGINT,
            source_ts_available BIGINT,
            value VARCHAR,
            next_funding_ts BIGINT,
            funding_interval_hours INTEGER,
            revision INTEGER
          )
        `);
        const appender = await conn.createAppender("export_derivs_raw", null, "temp");
        try {
          for (const item of rows) {
            const r = item.record;
            appender.appendVarchar(r.instrumentId);
            appender.appendVarchar(r.kind);
            if (r.granularity !== undefined) {
              appender.appendVarchar(r.granularity);
            } else {
              appender.appendNull();
            }
            appender.appendBigInt(BigInt(r.tsEvent));
            appender.appendBigInt(BigInt(r.tsAvailable));
            if (r.sourceTsAvailable !== undefined) {
              appender.appendBigInt(BigInt(r.sourceTsAvailable));
            } else {
              appender.appendNull();
            }
            appender.appendVarchar(r.value);
            if (r.nextFundingTs !== undefined) {
              appender.appendBigInt(BigInt(r.nextFundingTs));
            } else {
              appender.appendNull();
            }
            if (r.fundingIntervalHours !== undefined) {
              appender.appendInteger(r.fundingIntervalHours);
            } else {
              appender.appendNull();
            }
            appender.appendInteger(item.revision);
            appender.endRow();
          }
          appender.flushSync();
        } finally {
          appender.closeSync();
        }
        await conn.run(
          `COPY (
            SELECT
              instrument_id,
              kind,
              granularity,
              ts_event,
              ts_available,
              source_ts_available,
              CAST(value AS DECIMAL(18, ${scale})) AS value,
              next_funding_ts,
              funding_interval_hours,
              revision
            FROM export_derivs_raw
            ORDER BY ts_event ASC, ts_available ASC, revision ASC
          ) TO ${sqlStringLiteral(tmpAbsPath)} (FORMAT PARQUET, COMPRESSION ZSTD);
          DROP TABLE export_derivs_raw;`,
        );
      },
      rows.length,
      bounds,
    );
  }

  private async loadPitBarsAndOptionalRevisions(
    conn: DuckDBConnection,
    options: Omit<PitQueryOptions, "limitBars"> & {
      readonly limitBars?: number;
      readonly useSourceTsAvailable?: boolean;
    },
    instrument: Instrument,
    selectedPartitions: readonly ColdPartitionEntry[],
    hotBars: readonly HotBarRow[],
    minTsEventFloor?: number,
    collectAllRevisions = false,
  ): Promise<{
    readonly bars: readonly BarRecord[];
    readonly barRevisions?: readonly BarRecord[];
  }> {
    const barSources: string[] = [];
    const priceScale = instrument.priceScale;
    const qtyScale = instrument.qtyScale;
    const qScale = barQuoteStorageScale(instrument);
    const useSourceAvail = options.useSourceTsAvailable === true;
    const availExpr = useSourceAvail
      ? "COALESCE(source_ts_available, ts_available)"
      : "ts_available";
    const latestOrderBy = useSourceAvail
      ? `${availExpr} DESC, revision DESC, ts_available DESC, source_rank DESC`
      : "ts_available DESC, revision DESC, source_rank DESC";
    const revOrderBy = useSourceAvail
      ? `${availExpr} ASC, ts_event ASC, revision ASC, ts_available ASC`
      : "ts_available ASC, ts_event ASC, revision ASC";
    const maxEventClause =
      options.maxEventTs !== undefined ? `AND ts_event <= ${options.maxEventTs}` : "";
    const minEventClause =
      minTsEventFloor !== undefined ? `AND ts_event >= ${minTsEventFloor}` : "";
    const instLiteral = sqlStringLiteral(instrument.instrumentId);
    const tfLiteral = sqlStringLiteral(options.timeframe);

    if (selectedPartitions.length > 0) {
      const parquetFilesSql = selectedPartitions
        .map((p) => sqlStringLiteral(resolvePathInsideRoot(this.dataDir, p.filePath)))
        .join(", ");
      await conn.run(`
        CREATE TEMP TABLE stage_cold_bars (
          instrument_id VARCHAR,
          timeframe VARCHAR,
          ts_event BIGINT,
          ts_available BIGINT,
          source_ts_available BIGINT,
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
        WHERE instrument_id = ${instLiteral}
          AND timeframe = ${tfLiteral}
          AND ${availExpr} <= ${options.cutoffTs}
          ${options.beforeTs !== undefined ? `AND ts_event < ${options.beforeTs}` : ""}
          ${minEventClause}
          ${maxEventClause};
      `);
      barSources.push(`
        SELECT
          instrument_id, timeframe, ts_event, ts_available, source_ts_available,
          open, high, low, close, volume, quote_volume,
          taker_buy_volume, taker_buy_quote_volume, is_closed, revision, source_rank
        FROM stage_cold_bars
      `);
    }

    const filteredHotBars =
      minTsEventFloor !== undefined
        ? hotBars.filter((r) => r.bar.tsEvent >= minTsEventFloor)
        : hotBars;
    if (filteredHotBars.length > 0) {
      await this.stageBarsTable(conn, "stage_hot_bars", instrument, filteredHotBars, true);
      barSources.push(`
        SELECT
          instrument_id, timeframe, ts_event, ts_available, source_ts_available,
          open, high, low, close, volume, quote_volume,
          taker_buy_volume, taker_buy_quote_volume, is_closed, revision, source_rank
        FROM stage_hot_bars
        WHERE instrument_id = ${instLiteral}
          AND timeframe = ${tfLiteral}
          AND ${availExpr} <= ${options.cutoffTs}
          ${options.beforeTs !== undefined ? `AND ts_event < ${options.beforeTs}` : ""}
          ${minEventClause}
          ${maxEventClause}
      `);
    }

    if (barSources.length === 0) {
      await conn.run(`
        CREATE TEMP TABLE pit_bars (
          instrument_id VARCHAR,
          timeframe VARCHAR,
          ts_event BIGINT,
          ts_available BIGINT,
          source_ts_available BIGINT,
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
        );
      `);
      return {
        bars: [],
        ...(collectAllRevisions ? { barRevisions: [] } : {}),
      };
    }

    const unionSql = barSources.join("\nUNION ALL\n");
    const castColumnsSql = `
      instrument_id, timeframe, ts_event, ts_available, source_ts_available,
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
    `;

    await conn.run(`
      CREATE TEMP TABLE pit_bars AS
      WITH combined AS (
        ${unionSql}
      ),
      latest_rev AS (
        SELECT
          instrument_id, timeframe, ts_event, ts_available, source_ts_available,
          open, high, low, close, volume, quote_volume,
          taker_buy_volume, taker_buy_quote_volume, is_closed, revision
        FROM combined
        QUALIFY ROW_NUMBER() OVER (
          PARTITION BY ts_event
          ORDER BY ${latestOrderBy}
        ) = 1
      )
      SELECT *
      FROM latest_rev
      ${
        options.limitBars !== undefined
          ? `ORDER BY ts_event DESC\n      LIMIT ${options.limitBars}`
          : "ORDER BY ts_event ASC"
      }
    `);

    let barRevisions: readonly BarRecord[] | undefined;
    if (collectAllRevisions) {
      const revRes = await conn.run(`
        WITH combined AS (
          ${unionSql}
        ),
        dedup_revisions AS (
          SELECT
            instrument_id, timeframe, ts_event, ts_available, source_ts_available,
            open, high, low, close, volume, quote_volume,
            taker_buy_volume, taker_buy_quote_volume, is_closed, revision
          FROM combined
          QUALIFY ROW_NUMBER() OVER (
            PARTITION BY ts_event, ts_available, revision
            ORDER BY source_rank DESC
          ) = 1
        )
        SELECT
          ${castColumnsSql}
        FROM dedup_revisions
        ORDER BY ${revOrderBy}
      `);
      const rawRevRows = await revRes.getRowObjectsJS();
      barRevisions = rawRevRows.map((row) => mapDuckBarRow(row, "barRevision"));
    }

    await conn.run("DROP TABLE IF EXISTS stage_cold_bars; DROP TABLE IF EXISTS stage_hot_bars;");

    const barsRes = await conn.run(`
      SELECT
        ${castColumnsSql}
      FROM pit_bars
      ORDER BY ts_event ASC
    `);
    const rawBarRows = await barsRes.getRowObjectsJS();
    return {
      bars: rawBarRows.map((row) => mapDuckBarRow(row, "bar")),
      ...(barRevisions !== undefined ? { barRevisions } : {}),
    };
  }

  async readBarsAtEvent(
    instrument: Instrument,
    timeframe: Timeframe,
    tsEvent: number,
    barPartitions: readonly ColdPartitionEntry[],
  ): Promise<readonly BarRecord[]> {
    if (!Number.isSafeInteger(tsEvent)) {
      throw new RangeError(`Expected safe integer tsEvent, got: ${tsEvent}`);
    }
    const candidates = barPartitions.filter(
      (p) => p.minTsEvent <= tsEvent && p.maxTsEvent >= tsEvent,
    );
    if (candidates.length === 0) {
      return [];
    }
    const parquetFilesSql = candidates
      .map((p) => sqlStringLiteral(resolvePathInsideRoot(this.dataDir, p.filePath)))
      .join(", ");
    const instLiteral = sqlStringLiteral(instrument.instrumentId);
    const tfLiteral = sqlStringLiteral(timeframe);
    return this.session.withConnection(async (conn) => {
      const res = await conn.run(`
        SELECT
          instrument_id, timeframe, ts_event, ts_available, source_ts_available,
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
        FROM read_parquet([${parquetFilesSql}], union_by_name = true)
        WHERE instrument_id = ${instLiteral}
          AND timeframe = ${tfLiteral}
          AND ts_event = ${tsEvent}
        ORDER BY ts_available ASC, revision ASC
      `);
      const rows = await res.getRowObjectsJS();
      return rows.map((row) => mapDuckBarRow(row, "bar"));
    });
  }

  private async loadPitBarsFromPartitions(
    conn: DuckDBConnection,
    options: Omit<PitQueryOptions, "limitBars"> & {
      readonly limitBars?: number;
      readonly useSourceTsAvailable?: boolean;
    },
    instrument: Instrument,
    selectedPartitions: readonly ColdPartitionEntry[],
    hotBars: readonly HotBarRow[],
    minTsEventFloor?: number,
  ): Promise<readonly BarRecord[]> {
    const res = await this.loadPitBarsAndOptionalRevisions(
      conn,
      options,
      instrument,
      selectedPartitions,
      hotBars,
      minTsEventFloor,
      false,
    );
    return res.bars;
  }

  private async queryPitBars(
    conn: DuckDBConnection,
    options: PitQueryOptions,
    instrument: Instrument,
    barPartitions: readonly ColdPartitionEntry[],
    hotBars: readonly HotBarRow[],
  ): Promise<readonly BarRecord[]> {
    const candidates = barPartitions.filter((p) => {
      if (options.beforeTs !== undefined && p.minTsEvent >= options.beforeTs) return false;
      if (options.maxEventTs !== undefined && p.minTsEvent > options.maxEventTs) return false;
      return true;
    });

    if (candidates.length > 8) {
      const sorted = [...candidates].sort(
        (a, b) => b.maxTsEvent - a.maxTsEvent || b.createdTs - a.createdTs,
      );
      const minEstRows = Math.max(options.limitBars * 3, 2_000);
      let estRows = 0;
      let tailMinTs = Number.MAX_SAFE_INTEGER;
      let pickedCount = 0;
      for (const p of sorted) {
        estRows += p.rowCount;
        if (p.minTsEvent < tailMinTs) tailMinTs = p.minTsEvent;
        pickedCount += 1;
        if (pickedCount >= 2 && estRows >= minEstRows) {
          break;
        }
      }
      const tailPartitions = candidates.filter((p) => p.maxTsEvent >= tailMinTs);
      const tailBars = await this.loadPitBarsFromPartitions(
        conn,
        options,
        instrument,
        tailPartitions,
        hotBars,
        tailMinTs,
      );
      if (tailBars.length >= options.limitBars || tailPartitions.length === candidates.length) {
        return tailBars;
      }
      await conn.run("DROP TABLE IF EXISTS pit_bars;");
    }

    return this.loadPitBarsFromPartitions(conn, options, instrument, candidates, hotBars);
  }

  private async queryAlignedDerivatives(
    conn: DuckDBConnection,
    options: Pick<PitQueryOptions, "timeframe" | "cutoffTs" | "maxEventTs"> & {
      readonly useSourceTsAvailable?: boolean;
    },
    instrument: Instrument,
    bars: readonly BarRecord[],
    derivPartitions: readonly ColdPartitionEntry[],
    hotDerivatives: readonly HotDerivativeRow[],
    onlyKinds?: readonly DerivativeKind[],
    includeAllInWindowKinds: readonly DerivativeKind[] = [
      "taker_buy_volume",
      "taker_sell_volume",
      "funding_rate",
    ],
  ): Promise<readonly DerivativeRecord[]> {
    const useSourceAvail = options.useSourceTsAvailable === true;
    const availExpr = useSourceAvail
      ? "COALESCE(source_ts_available, ts_available)"
      : "ts_available";
    const dAvailExpr = useSourceAvail
      ? "COALESCE(d.source_ts_available, d.ts_available)"
      : "d.ts_available";
    const kindSet = onlyKinds ? new Set<string>(onlyKinds) : null;
    const scopedPartitions = kindSet
      ? derivPartitions.filter((p) => kindSet.has(parseDerivativeSubKey(p.subKey).kind))
      : derivPartitions;
    const scopedHotDerivatives = kindSet
      ? hotDerivatives.filter((d) => kindSet.has(d.record.kind))
      : hotDerivatives;
    const derivSources: string[] = [];
    const maxEventClause =
      options.maxEventTs !== undefined ? `AND ts_event <= ${options.maxEventTs}` : "";
    const minBarTs = bars[0]!.tsEvent;
    const maxBarTs = bars[bars.length - 1]!.tsEvent;
    const tfMs = timeframeToMs(options.timeframe);
    const windowStartTs = minBarTs - tfMs;
    const rawUpper = Math.max(barCloseTs(maxBarTs, options.timeframe), options.cutoffTs);
    const upperBoundTs =
      options.maxEventTs !== undefined ? Math.min(rawUpper, options.maxEventTs) : rawUpper;

    const { inWindowPartitions, anchorPartitions } = selectDerivativePartitionsForQuery(
      scopedPartitions,
      options.timeframe,
      windowStartTs,
      upperBoundTs,
      options.cutoffTs,
    );

    if (inWindowPartitions.length > 0 || anchorPartitions.length > 0) {
      await conn.run(`
        CREATE TEMP TABLE stage_cold_derivs (
          instrument_id VARCHAR,
          kind VARCHAR,
          granularity VARCHAR,
          ts_event BIGINT,
          ts_available BIGINT,
          source_ts_available BIGINT,
          value DECIMAL(38, 12),
          next_funding_ts BIGINT,
          funding_interval_hours INTEGER,
          revision INTEGER,
          source_rank INTEGER
        )
      `);
      if (inWindowPartitions.length > 0) {
        const inWindowFilesSql = inWindowPartitions
          .map((p) => sqlStringLiteral(resolvePathInsideRoot(this.dataDir, p.filePath)))
          .join(", ");
        await conn.run(`
          INSERT INTO stage_cold_derivs BY NAME
          SELECT *, 0 AS source_rank
          FROM read_parquet([${inWindowFilesSql}], union_by_name = true)
          WHERE instrument_id = ${sqlStringLiteral(instrument.instrumentId)}
            AND ${availExpr} <= ${options.cutoffTs}
            AND ts_event >= ${windowStartTs}
            AND ts_event <= ${upperBoundTs};
        `);
      }
      if (anchorPartitions.length > 0) {
        const anchorFilesSql = anchorPartitions
          .map((p) => sqlStringLiteral(resolvePathInsideRoot(this.dataDir, p.filePath)))
          .join(", ");
        await conn.run(`
          CREATE TEMP TABLE stage_cold_derivs_anchor (
            instrument_id VARCHAR,
            kind VARCHAR,
            granularity VARCHAR,
            ts_event BIGINT,
            ts_available BIGINT,
            source_ts_available BIGINT,
            value DECIMAL(38, 12),
            next_funding_ts BIGINT,
            funding_interval_hours INTEGER,
            revision INTEGER,
            source_rank INTEGER
          );
          INSERT INTO stage_cold_derivs_anchor BY NAME
          SELECT *, 0 AS source_rank
          FROM read_parquet([${anchorFilesSql}], union_by_name = true)
          WHERE instrument_id = ${sqlStringLiteral(instrument.instrumentId)}
            AND ${availExpr} <= ${options.cutoffTs}
            AND ts_event < ${windowStartTs};
          INSERT INTO stage_cold_derivs
          SELECT
            instrument_id, kind, granularity, ts_event, ts_available, source_ts_available,
            value, next_funding_ts, funding_interval_hours, revision, source_rank
          FROM stage_cold_derivs_anchor
          QUALIFY ROW_NUMBER() OVER (
            PARTITION BY kind, COALESCE(granularity, '')
            ORDER BY ${
              useSourceAvail
                ? `ts_event DESC, ${availExpr} DESC, revision DESC, ts_available DESC`
                : "ts_event DESC, ts_available DESC, revision DESC"
            }
          ) = 1;
          DROP TABLE stage_cold_derivs_anchor;
        `);
      }
      derivSources.push(`
        SELECT
          instrument_id, kind, granularity, ts_event, ts_available, source_ts_available,
          value, next_funding_ts, funding_interval_hours, revision, source_rank
        FROM stage_cold_derivs
      `);
    }

    if (scopedHotDerivatives.length > 0) {
      // Cast each hot derivative through the exact DECIMAL(18, scale) of its kind so
      // pre-flush hot queries and post-flush cold Parquet queries agree to the last digit.
      await conn.run(`
        CREATE TEMP TABLE stage_hot_derivs (
          instrument_id VARCHAR,
          kind VARCHAR,
          granularity VARCHAR,
          ts_event BIGINT,
          ts_available BIGINT,
          source_ts_available BIGINT,
          value DECIMAL(38, 12),
          next_funding_ts BIGINT,
          funding_interval_hours INTEGER,
          revision INTEGER,
          source_rank INTEGER
        )
      `);
      const byHotKind = new Map<DerivativeKind, HotDerivativeRow[]>();
      for (const item of scopedHotDerivatives) {
        const list = byHotKind.get(item.record.kind) ?? [];
        list.push(item);
        byHotKind.set(item.record.kind, list);
      }
      for (const [kind, items] of byHotKind) {
        const kindScale = derivativeScaleForKind(instrument, kind);
        await conn.run(`
          CREATE TEMP TABLE stage_hot_derivs_raw (
            instrument_id VARCHAR,
            kind VARCHAR,
            granularity VARCHAR,
            ts_event BIGINT,
            ts_available BIGINT,
            source_ts_available BIGINT,
            value VARCHAR,
            next_funding_ts BIGINT,
            funding_interval_hours INTEGER,
            revision INTEGER,
            source_rank INTEGER
          )
        `);
        const appender = await conn.createAppender("stage_hot_derivs_raw", null, "temp");
        try {
          for (const item of items) {
            const r = item.record;
            appender.appendVarchar(r.instrumentId);
            appender.appendVarchar(r.kind);
            if (r.granularity !== undefined) {
              appender.appendVarchar(r.granularity);
            } else {
              appender.appendNull();
            }
            appender.appendBigInt(BigInt(r.tsEvent));
            appender.appendBigInt(BigInt(r.tsAvailable));
            if (r.sourceTsAvailable !== undefined) {
              appender.appendBigInt(BigInt(r.sourceTsAvailable));
            } else {
              appender.appendNull();
            }
            appender.appendVarchar(r.value);
            if (r.nextFundingTs !== undefined) {
              appender.appendBigInt(BigInt(r.nextFundingTs));
            } else {
              appender.appendNull();
            }
            if (r.fundingIntervalHours !== undefined) {
              appender.appendInteger(r.fundingIntervalHours);
            } else {
              appender.appendNull();
            }
            appender.appendInteger(item.revision);
            appender.appendInteger(item.rowId);
            appender.endRow();
          }
          appender.flushSync();
        } finally {
          appender.closeSync();
        }
        await conn.run(`
          INSERT INTO stage_hot_derivs
          SELECT
            instrument_id,
            kind,
            granularity,
            ts_event,
            ts_available,
            source_ts_available,
            CAST(CAST(value AS DECIMAL(18, ${kindScale})) AS DECIMAL(38, 12)),
            next_funding_ts,
            funding_interval_hours,
            revision,
            source_rank
          FROM stage_hot_derivs_raw;
          DROP TABLE stage_hot_derivs_raw;
        `);
      }
      derivSources.push(`
        SELECT
          instrument_id, kind, granularity, ts_event, ts_available, source_ts_available,
          value, next_funding_ts, funding_interval_hours, revision, source_rank
        FROM stage_hot_derivs
        WHERE ${availExpr} <= ${options.cutoffTs}
          ${maxEventClause}
      `);
    }

    if (derivSources.length === 0) {
      return [];
    }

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
    const tfLiteral = sqlStringLiteral(options.timeframe);
    const allInWindowSql = includeAllInWindowKinds.map((k) => sqlStringLiteral(k)).join(", ");
    const derivRes = await conn.run(`
      WITH combined_derivs AS (
        ${derivSources.join("\nUNION ALL\n")}
      ),
      dedup_raw_derivs AS (
        SELECT
          instrument_id, kind, granularity, ts_event, ts_available, source_ts_available,
          value, next_funding_ts, funding_interval_hours, revision
        FROM combined_derivs
        QUALIFY ROW_NUMBER() OVER (
          PARTITION BY kind, COALESCE(granularity, ''), ts_event
          ORDER BY ${
            useSourceAvail
              ? `${availExpr} DESC, revision DESC, ts_available DESC, source_rank DESC`
              : "ts_available DESC, revision DESC, source_rank DESC"
          }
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
          d.instrument_id, d.kind, d.granularity, d.ts_event, d.ts_available, d.source_ts_available,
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
            ${
              useSourceAvail
                ? `${dAvailExpr} DESC, d.revision DESC, d.ts_available DESC`
                : "d.ts_available DESC, d.revision DESC"
            }
        ) = 1
      ),
      kinds AS (
        SELECT DISTINCT kind FROM dedup_derivs
      ),
      bar_kinds AS (
        SELECT ${barCloseSql("b.ts_event", options.timeframe)} AS bar_close_ts, k.kind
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
          d.source_ts_available,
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
          d.source_ts_available,
          CAST(d.value AS VARCHAR) AS value,
          d.next_funding_ts,
          d.funding_interval_hours,
          d.revision
        FROM dedup_derivs d, bar_bounds bb
        WHERE d.kind IN (${allInWindowSql})
          AND d.ts_event >= bb.min_bar_ts
          AND d.ts_event <= ${options.cutoffTs}
          ${options.maxEventTs !== undefined ? `AND d.ts_event <= ${options.maxEventTs}` : ""}
        UNION
        SELECT
          d.instrument_id,
          d.kind,
          d.granularity,
          d.ts_event,
          d.ts_available,
          d.source_ts_available,
          CAST(d.value AS VARCHAR) AS value,
          d.next_funding_ts,
          d.funding_interval_hours,
          d.revision
        FROM dedup_derivs d, bar_bounds bb
        WHERE d.kind NOT IN (${allInWindowSql})
          AND d.ts_event >= bb.min_bar_ts
          AND d.ts_event <= ${options.cutoffTs}
          ${options.maxEventTs !== undefined ? `AND d.ts_event <= ${options.maxEventTs}` : ""}
        QUALIFY ROW_NUMBER() OVER (
          PARTITION BY d.kind
          ORDER BY d.ts_event DESC
        ) = 1
      )
      SELECT DISTINCT
        instrument_id, kind, granularity, ts_event, ts_available, source_ts_available,
        value, next_funding_ts, funding_interval_hours, revision
      FROM aligned
      ORDER BY ts_event ASC, kind ASC
    `);

    const rawDerivRows = await derivRes.getRowObjectsJS();
    await conn.run("DROP TABLE IF EXISTS stage_cold_derivs; DROP TABLE IF EXISTS stage_hot_derivs;");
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

    if (barPartitions.length === 0 && !options.includeDerivatives) {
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
              bars,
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

  async queryRange(
    options: HistoricalRangeQueryOptions,
    instrument: Instrument,
    inputs: {
      readonly primaryBarPartitions: readonly ColdPartitionEntry[];
      readonly execution1mPartitions: readonly ColdPartitionEntry[];
      readonly derivPartitions: readonly ColdPartitionEntry[];
      readonly hotPrimaryBars: readonly HotBarRow[];
      readonly hot1mBars: readonly HotBarRow[];
      readonly hotDerivatives: readonly HotDerivativeRow[];
    },
  ): Promise<HistoricalRangeDataset> {
    const wantDerivatives = options.includeDerivatives ?? true;
    const want1m = options.includeExecutionBars1m ?? true;
    const wantAllBarRevisions = options.includeAllBarRevisions === true;
    const useSourceTsAvailable = options.useSourceTsAvailable === true;
    const requestedKinds: readonly DerivativeKind[] = options.derivativeKinds ?? [
      "funding_rate",
      "mark_price",
      "index_price",
    ];

    const hasPrimary = inputs.primaryBarPartitions.length > 0 || inputs.hotPrimaryBars.length > 0;
    const has1m =
      options.timeframe === "1m"
        ? hasPrimary
        : want1m && (inputs.execution1mPartitions.length > 0 || inputs.hot1mBars.length > 0);
    if (!hasPrimary && !has1m) {
      return {
        instrument,
        timeframe: options.timeframe,
        startTs: options.startTs,
        endTs: options.endTs,
        cutoffTs: options.cutoffTs,
        bars: [],
        ...(wantAllBarRevisions ? { barRevisions: [] } : {}),
        executionBars1m: [],
        ...(want1m && wantAllBarRevisions ? { executionBarRevisions1m: [] } : {}),
        fundingRates: [],
        markPrices: [],
        indexPrices: [],
      };
    }

    return this.session.withConnection(async (conn) => {
      const primaryCandidates = inputs.primaryBarPartitions.filter(
        (p) => p.maxTsEvent >= options.startTs && p.minTsEvent <= options.endTs,
      );
      const primaryResult = hasPrimary
        ? await this.loadPitBarsAndOptionalRevisions(
            conn,
            {
              instrumentId: options.instrumentId,
              timeframe: options.timeframe,
              cutoffTs: options.cutoffTs,
              maxEventTs: options.endTs,
              includeDerivatives: wantDerivatives,
              useSourceTsAvailable,
            },
            instrument,
            primaryCandidates,
            inputs.hotPrimaryBars,
            options.startTs,
            wantAllBarRevisions,
          )
        : {
            bars: [] as readonly BarRecord[],
            ...(wantAllBarRevisions ? { barRevisions: [] as readonly BarRecord[] } : {}),
          };
      const bars = primaryResult.bars;
      const barRevisions = primaryResult.barRevisions;

      let executionBars1m: readonly BarRecord[] = [];
      let executionBarRevisions1m: readonly BarRecord[] | undefined;
      let activePitTimeframe: Timeframe = options.timeframe;
      let activePitBars: readonly BarRecord[] = bars;

      if (want1m) {
        if (options.timeframe === "1m") {
          executionBars1m = bars;
          if (wantAllBarRevisions) {
            executionBarRevisions1m = barRevisions ?? [];
          }
        } else if (has1m) {
          const candidates1m = inputs.execution1mPartitions.filter(
            (p) => p.maxTsEvent >= options.startTs && p.minTsEvent <= options.endTs,
          );
          await conn.run("DROP TABLE IF EXISTS pit_bars;");
          const exec1mResult = await this.loadPitBarsAndOptionalRevisions(
            conn,
            {
              instrumentId: options.instrumentId,
              timeframe: "1m",
              cutoffTs: options.cutoffTs,
              maxEventTs: options.endTs,
              includeDerivatives: wantDerivatives,
              useSourceTsAvailable,
            },
            instrument,
            candidates1m,
            inputs.hot1mBars,
            options.startTs,
            wantAllBarRevisions,
          );
          executionBars1m = exec1mResult.bars;
          if (wantAllBarRevisions) {
            executionBarRevisions1m = exec1mResult.barRevisions ?? [];
          }
          if (executionBars1m.length > 0) {
            activePitTimeframe = "1m";
            activePitBars = executionBars1m;
          } else if (bars.length > 0) {
            await conn.run("DROP TABLE IF EXISTS pit_bars;");
            await this.loadPitBarsFromPartitions(
              conn,
              {
                instrumentId: options.instrumentId,
                timeframe: options.timeframe,
                cutoffTs: options.cutoffTs,
                maxEventTs: options.endTs,
                includeDerivatives: wantDerivatives,
                useSourceTsAvailable,
              },
              instrument,
              primaryCandidates,
              inputs.hotPrimaryBars,
              options.startTs,
            );
          }
        } else if (wantAllBarRevisions) {
          executionBarRevisions1m = [];
        }
      }

      const hasDerivInputs =
        inputs.derivPartitions.length > 0 || inputs.hotDerivatives.length > 0;
      const derivatives =
        wantDerivatives && activePitBars.length > 0 && hasDerivInputs
          ? await this.queryAlignedDerivatives(
              conn,
              {
                timeframe: activePitTimeframe,
                cutoffTs: options.cutoffTs,
                maxEventTs: options.endTs,
                useSourceTsAvailable,
              },
              instrument,
              activePitBars,
              inputs.derivPartitions,
              inputs.hotDerivatives,
              requestedKinds,
              ["funding_rate", "mark_price", "index_price"],
            )
          : [];

      await conn.run("DROP TABLE IF EXISTS pit_bars;");

      return {
        instrument,
        timeframe: options.timeframe,
        startTs: options.startTs,
        endTs: options.endTs,
        cutoffTs: options.cutoffTs,
        bars,
        ...(barRevisions !== undefined ? { barRevisions } : {}),
        executionBars1m,
        ...(executionBarRevisions1m !== undefined ? { executionBarRevisions1m } : {}),
        fundingRates: derivatives.filter((d) => d.kind === "funding_rate"),
        markPrices: derivatives.filter((d) => d.kind === "mark_price"),
        indexPrices: derivatives.filter((d) => d.kind === "index_price"),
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

  async summarizeBarTimeframeCoverage(
    instrumentId: string,
    timeframe: Timeframe,
    barPartitions: readonly ColdPartitionEntry[],
    hotTsEvents: readonly number[],
  ): Promise<{
    readonly earliestBarTs: number;
    readonly latestBarTs: number;
    readonly barCount: number;
    readonly gapWindows: readonly BarGapWindow[];
  } | null> {
    if (barPartitions.length === 0 && hotTsEvents.length === 0) {
      return null;
    }
    const tfMs = timeframeToMs(timeframe);
    if (barPartitions.length === 0 || timeframe === "1M") {
      const tsEvents =
        barPartitions.length === 0
          ? Array.from(new Set(hotTsEvents)).sort((a, b) => a - b)
          : await this.listDistinctBarTsEvents(instrumentId, timeframe, barPartitions, hotTsEvents);
      if (tsEvents.length === 0) {
        return null;
      }
      const gapWindows: BarGapWindow[] = [];
      for (let i = 1; i < tsEvents.length; i += 1) {
        const prevTs = tsEvents[i - 1]!;
        const nextTs = tsEvents[i]!;
        const expectedNext = barCloseTs(prevTs, timeframe);
        if (nextTs > expectedNext) {
          gapWindows.push({
            startTs: expectedNext,
            endTs: Math.max(expectedNext, nextTs - tfMs),
          });
        }
      }
      return {
        earliestBarTs: tsEvents[0]!,
        latestBarTs: tsEvents[tsEvents.length - 1]!,
        barCount: tsEvents.length,
        gapWindows,
      };
    }

    return this.session.withConnection(async (conn) => {
      const sources: string[] = [];
      const parquetFilesSql = barPartitions
        .map((p) => sqlStringLiteral(resolvePathInsideRoot(this.dataDir, p.filePath)))
        .join(", ");
      sources.push(`
        SELECT ts_event
        FROM read_parquet([${parquetFilesSql}])
        WHERE instrument_id = ${sqlStringLiteral(instrumentId)}
          AND timeframe = ${sqlStringLiteral(timeframe)}
      `);

      if (hotTsEvents.length > 0) {
        await conn.run("CREATE TEMP TABLE stage_hot_bar_ts (ts_event BIGINT)");
        const appender = await conn.createAppender("stage_hot_bar_ts", null, "temp");
        try {
          for (const ts of hotTsEvents) {
            appender.appendBigInt(BigInt(ts));
            appender.endRow();
          }
          appender.flushSync();
        } finally {
          appender.closeSync();
        }
        sources.push("SELECT ts_event FROM stage_hot_bar_ts");
      }

      await conn.run(`
        CREATE TEMP TABLE distinct_bar_ts AS
        SELECT DISTINCT ts_event
        FROM (
          ${sources.join("\nUNION ALL\n")}
        )
        ORDER BY ts_event ASC;
      `);
      await conn.run("DROP TABLE IF EXISTS stage_hot_bar_ts;");

      const summaryRes = await conn.run(
        "SELECT MIN(ts_event) AS min_ts, MAX(ts_event) AS max_ts, COUNT(*) AS cnt FROM distinct_bar_ts",
      );
      const summaryRows = await summaryRes.getRowObjectsJS();
      const summary = summaryRows[0];
      const barCount = summary ? bigintToSafeInt(summary.cnt, "bar_cov_count") : 0;
      if (!summary || barCount === 0 || summary.min_ts === null || summary.max_ts === null) {
        await conn.run("DROP TABLE IF EXISTS distinct_bar_ts;");
        return null;
      }
      const earliestBarTs = bigintToSafeInt(summary.min_ts, "bar_cov_min_ts");
      const latestBarTs = bigintToSafeInt(summary.max_ts, "bar_cov_max_ts");

      const gapsRes = await conn.run(`
        SELECT prev_ts, next_ts
        FROM (
          SELECT
            ts_event AS prev_ts,
            LEAD(ts_event) OVER (ORDER BY ts_event ASC) AS next_ts
          FROM distinct_bar_ts
        )
        WHERE next_ts IS NOT NULL
          AND next_ts > prev_ts + ${tfMs}
        ORDER BY prev_ts ASC
      `);
      const gapRows = await gapsRes.getRowObjectsJS();
      await conn.run("DROP TABLE IF EXISTS distinct_bar_ts;");

      const gapWindows: BarGapWindow[] = gapRows.map((row) => {
        const prevTs = bigintToSafeInt(row.prev_ts, "bar_gap_prev_ts");
        const nextTs = bigintToSafeInt(row.next_ts, "bar_gap_next_ts");
        const expectedNext = prevTs + tfMs;
        return {
          startTs: expectedNext,
          endTs: Math.max(expectedNext, nextTs - tfMs),
        };
      });

      return {
        earliestBarTs,
        latestBarTs,
        barCount,
        gapWindows,
      };
    });
  }

  async summarizeColdDerivativeSubKeyStats(
    instrumentId: string,
    subKey: string,
    subParts: readonly ColdPartitionEntry[],
  ): Promise<readonly ColdDerivativeSubKeyStatEntry[]> {
    if (subParts.length === 0) {
      return [];
    }
    return this.session.withConnection(async (conn) => {
      const sepIdx = subKey.indexOf("__");
      const parquetFilesSql = subParts
        .map((p) => sqlStringLiteral(resolvePathInsideRoot(this.dataDir, p.filePath)))
        .join(", ");

      if (sepIdx > 0) {
        const kind = subKey.slice(0, sepIdx) as DerivativeKind;
        const gran = subKey.slice(sepIdx + 2);
        const res = await conn.run(`
          SELECT
            MIN(ts_event) AS min_ts,
            MAX(ts_event) AS max_ts,
            COUNT(DISTINCT ts_event) AS cnt
          FROM read_parquet([${parquetFilesSql}])
          WHERE instrument_id = ${sqlStringLiteral(instrumentId)}
        `);
        const rows = await res.getRowObjectsJS();
        const row = rows[0];
        if (!row || row.min_ts === null || row.max_ts === null) {
          return [];
        }
        return [
          {
            kind,
            gran,
            earliestTs: bigintToSafeInt(row.min_ts, "deriv_sub_min_ts"),
            latestTs: bigintToSafeInt(row.max_ts, "deriv_sub_max_ts"),
            recordCount: bigintToSafeInt(row.cnt, "deriv_sub_cnt"),
          },
        ];
      }

      const descRes = await conn.run(
        `DESCRIBE SELECT * FROM read_parquet([${parquetFilesSql}], union_by_name = true)`,
      );
      const descRows = await descRes.getRowObjectsJS();
      const hasGranCol = descRows.some((r) => r.column_name === "granularity");
      const granExpr = hasGranCol ? "COALESCE(granularity, '')" : "''";

      const res = await conn.run(`
        SELECT
          kind,
          ${granExpr} AS gran,
          MIN(ts_event) AS min_ts,
          MAX(ts_event) AS max_ts,
          COUNT(DISTINCT ts_event) AS cnt
        FROM read_parquet([${parquetFilesSql}], union_by_name = true)
        WHERE instrument_id = ${sqlStringLiteral(instrumentId)}
        GROUP BY kind, gran
      `);
      const rows = await res.getRowObjectsJS();
      const entries: ColdDerivativeSubKeyStatEntry[] = [];
      for (const row of rows) {
        if (row.min_ts === null || row.max_ts === null) continue;
        entries.push({
          kind: row.kind as DerivativeKind,
          gran: (row.gran as string) ?? "",
          earliestTs: bigintToSafeInt(row.min_ts, "deriv_kind_min_ts"),
          latestTs: bigintToSafeInt(row.max_ts, "deriv_kind_max_ts"),
          recordCount: bigintToSafeInt(row.cnt, "deriv_kind_cnt"),
        });
      }
      return entries;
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

    const accByKind = new Map<
      DerivativeKind,
      {
        earliestTs: number;
        latestTs: number;
        recordCount: number;
        readonly granularities: Set<string>;
      }
    >();
    const mergeKindStat = (
      kind: DerivativeKind,
      gran: string,
      minTs: number,
      maxTs: number,
      cnt: number,
    ): void => {
      if (cnt <= 0) return;
      let acc = accByKind.get(kind);
      if (!acc) {
        acc = {
          earliestTs: minTs,
          latestTs: maxTs,
          recordCount: cnt,
          granularities: new Set<string>(),
        };
        accByKind.set(kind, acc);
      } else {
        if (minTs < acc.earliestTs) acc.earliestTs = minTs;
        if (maxTs > acc.latestTs) acc.latestTs = maxTs;
        acc.recordCount += cnt;
      }
      if (gran.length > 0) {
        acc.granularities.add(gran);
      }
    };

    if (derivPartitions.length === 0) {
      const seenByKindGran = new Map<string, Set<number>>();
      const boundsByKindGran = new Map<string, { kind: DerivativeKind; gran: string; minTs: number; maxTs: number }>();
      for (const pair of hotPairs) {
        const gran = pair.granularity ?? "";
        const mapKey = `${pair.kind}|${gran}`;
        let tsSet = seenByKindGran.get(mapKey);
        if (!tsSet) {
          tsSet = new Set<number>();
          seenByKindGran.set(mapKey, tsSet);
        }
        tsSet.add(pair.tsEvent);
        const cur = boundsByKindGran.get(mapKey);
        if (!cur) {
          boundsByKindGran.set(mapKey, { kind: pair.kind, gran, minTs: pair.tsEvent, maxTs: pair.tsEvent });
        } else {
          if (pair.tsEvent < cur.minTs) cur.minTs = pair.tsEvent;
          if (pair.tsEvent > cur.maxTs) cur.maxTs = pair.tsEvent;
        }
      }
      for (const [mapKey, tsSet] of seenByKindGran) {
        const meta = boundsByKindGran.get(mapKey)!;
        mergeKindStat(meta.kind, meta.gran, meta.minTs, meta.maxTs, tsSet.size);
      }
      for (const [kind, acc] of accByKind) {
        out.set(kind, {
          earliestTs: acc.earliestTs,
          latestTs: acc.latestTs,
          recordCount: acc.recordCount,
          granularities: sortGrans(acc.granularities),
        });
      }
      return out;
    }

    const partsBySubKey = new Map<string, ColdPartitionEntry[]>();
    for (const part of derivPartitions) {
      let list = partsBySubKey.get(part.subKey);
      if (!list) {
        list = [];
        partsBySubKey.set(part.subKey, list);
      }
      list.push(part);
    }

    type HotPair = (typeof hotPairs)[number];
    const hotBySubKey = new Map<string, HotPair[]>();
    for (const pair of hotPairs) {
      const exactSubKey =
        pair.granularity && pair.granularity !== "settlement"
          ? `${pair.kind}__${pair.granularity}`
          : pair.kind;
      const targetSubKey = partsBySubKey.has(exactSubKey)
        ? exactSubKey
        : partsBySubKey.has(pair.kind)
          ? pair.kind
          : exactSubKey;
      let list = hotBySubKey.get(targetSubKey);
      if (!list) {
        list = [];
        hotBySubKey.set(targetSubKey, list);
      }
      list.push(pair);
    }

    const allSubKeys = Array.from(
      new Set<string>([...partsBySubKey.keys(), ...hotBySubKey.keys()]),
    );

    await this.session.withConnection(async (conn) => {
      for (const subKey of allSubKeys) {
        const subParts = partsBySubKey.get(subKey) ?? [];
        const subHot = hotBySubKey.get(subKey) ?? [];
        const sepIdx = subKey.indexOf("__");

        if (subParts.length === 0) {
          const seenByGran = new Map<string, Set<number>>();
          const boundsByGran = new Map<string, { minTs: number; maxTs: number }>();
          for (const pair of subHot) {
            const gran = pair.granularity ?? "";
            let set = seenByGran.get(gran);
            if (!set) {
              set = new Set<number>();
              seenByGran.set(gran, set);
            }
            set.add(pair.tsEvent);
            const cur = boundsByGran.get(gran);
            if (!cur) {
              boundsByGran.set(gran, { minTs: pair.tsEvent, maxTs: pair.tsEvent });
            } else {
              if (pair.tsEvent < cur.minTs) cur.minTs = pair.tsEvent;
              if (pair.tsEvent > cur.maxTs) cur.maxTs = pair.tsEvent;
            }
          }
          for (const [gran, set] of seenByGran) {
            const b = boundsByGran.get(gran)!;
            const kind = (sepIdx > 0 ? subKey.slice(0, sepIdx) : subHot[0]!.kind) as DerivativeKind;
            mergeKindStat(kind, gran, b.minTs, b.maxTs, set.size);
          }
          continue;
        }

        const parquetFilesSql = subParts
          .map((p) => sqlStringLiteral(resolvePathInsideRoot(this.dataDir, p.filePath)))
          .join(", ");

        if (sepIdx > 0) {
          const kind = subKey.slice(0, sepIdx) as DerivativeKind;
          const gran = subKey.slice(sepIdx + 2);
          const sources: string[] = [
            `
            SELECT ts_event
            FROM read_parquet([${parquetFilesSql}])
            WHERE instrument_id = ${sqlStringLiteral(instrumentId)}
            `,
          ];
          if (subHot.length > 0) {
            await conn.run("CREATE TEMP TABLE stage_sub_hot_ts (ts_event BIGINT)");
            const appender = await conn.createAppender("stage_sub_hot_ts", null, "temp");
            try {
              for (const pair of subHot) {
                appender.appendBigInt(BigInt(pair.tsEvent));
                appender.endRow();
              }
              appender.flushSync();
            } finally {
              appender.closeSync();
            }
            sources.push("SELECT ts_event FROM stage_sub_hot_ts");
          }
          const res = await conn.run(`
            SELECT
              MIN(ts_event) AS min_ts,
              MAX(ts_event) AS max_ts,
              COUNT(DISTINCT ts_event) AS cnt
            FROM (
              ${sources.join("\nUNION ALL\n")}
            )
          `);
          await conn.run("DROP TABLE IF EXISTS stage_sub_hot_ts;");
          const rows = await res.getRowObjectsJS();
          const row = rows[0];
          if (row && row.min_ts !== null && row.max_ts !== null) {
            const cnt = bigintToSafeInt(row.cnt, "deriv_sub_cnt");
            mergeKindStat(
              kind,
              gran,
              bigintToSafeInt(row.min_ts, "deriv_sub_min_ts"),
              bigintToSafeInt(row.max_ts, "deriv_sub_max_ts"),
              cnt,
            );
          }
        } else {
          const descRes = await conn.run(
            `DESCRIBE SELECT * FROM read_parquet([${parquetFilesSql}], union_by_name = true)`,
          );
          const descRows = await descRes.getRowObjectsJS();
          const hasGranCol = descRows.some((r) => r.column_name === "granularity");
          const granExpr = hasGranCol ? "COALESCE(granularity, '')" : "''";

          const sources: string[] = [
            `
            SELECT kind, ${granExpr} AS gran, ts_event
            FROM read_parquet([${parquetFilesSql}], union_by_name = true)
            WHERE instrument_id = ${sqlStringLiteral(instrumentId)}
            `,
          ];
          if (subHot.length > 0) {
            await conn.run(
              "CREATE TEMP TABLE stage_sub_hot_deriv_ts (kind VARCHAR, gran VARCHAR, ts_event BIGINT)",
            );
            const appender = await conn.createAppender("stage_sub_hot_deriv_ts", null, "temp");
            try {
              for (const pair of subHot) {
                appender.appendVarchar(pair.kind);
                appender.appendVarchar(pair.granularity ?? "");
                appender.appendBigInt(BigInt(pair.tsEvent));
                appender.endRow();
              }
              appender.flushSync();
            } finally {
              appender.closeSync();
            }
            sources.push("SELECT kind, gran, ts_event FROM stage_sub_hot_deriv_ts");
          }
          const res = await conn.run(`
            SELECT
              kind,
              gran,
              MIN(ts_event) AS min_ts,
              MAX(ts_event) AS max_ts,
              COUNT(DISTINCT ts_event) AS cnt
            FROM (
              ${sources.join("\nUNION ALL\n")}
            )
            GROUP BY kind, gran
          `);
          await conn.run("DROP TABLE IF EXISTS stage_sub_hot_deriv_ts;");
          const rows = await res.getRowObjectsJS();
          for (const row of rows) {
            if (row.min_ts === null || row.max_ts === null) continue;
            const kind = row.kind as DerivativeKind;
            const gran = (row.gran as string) ?? "";
            const cnt = bigintToSafeInt(row.cnt, "deriv_kind_cnt");
            mergeKindStat(
              kind,
              gran,
              bigintToSafeInt(row.min_ts, "deriv_kind_min_ts"),
              bigintToSafeInt(row.max_ts, "deriv_kind_max_ts"),
              cnt,
            );
          }
        }
      }
    });

    for (const [kind, acc] of accByKind) {
      out.set(kind, {
        earliestTs: acc.earliestTs,
        latestTs: acc.latestTs,
        recordCount: acc.recordCount,
        granularities: sortGrans(acc.granularities),
      });
    }
    return out;
  }

  close(): void {
    this.session.close();
  }
}
