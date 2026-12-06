import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import {
  BarRecordSchema,
  DerivativeRecordSchema,
  LiquidationRecordSchema,
  OrderBookSummaryRecordSchema,
  normalizeDecimalStr,
  type BarRecord,
  type DerivativeKind,
  type DerivativeRecord,
  type LiquidationRecord,
  type LiquidationSide,
  type LiquidationSource,
  type OrderBookSummaryRecord,
  type Timeframe,
} from "@talaria/types";
import { bigintToSafeInt } from "./decimal-normalize.js";

export function sqlStringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function sha256Buffer(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function sha256File(filePath: string): string {
  return sha256Buffer(readFileSync(filePath));
}

export function mapDuckBarRow(row: Record<string, unknown>, labelPrefix: string): BarRecord {
  return BarRecordSchema.parse({
    instrumentId: row.instrument_id as string,
    timeframe: row.timeframe as Timeframe,
    tsEvent: bigintToSafeInt(row.ts_event, `${labelPrefix}.ts_event`),
    tsAvailable: bigintToSafeInt(row.ts_available, `${labelPrefix}.ts_available`),
    open: normalizeDecimalStr(row.open as string),
    high: normalizeDecimalStr(row.high as string),
    low: normalizeDecimalStr(row.low as string),
    close: normalizeDecimalStr(row.close as string),
    volume: normalizeDecimalStr(row.volume as string),
    ...(row.quote_volume !== null && row.quote_volume !== undefined
      ? { quoteVolume: normalizeDecimalStr(row.quote_volume as string) }
      : {}),
    ...(row.taker_buy_volume !== null && row.taker_buy_volume !== undefined
      ? { takerBuyVolume: normalizeDecimalStr(row.taker_buy_volume as string) }
      : {}),
    ...(row.taker_buy_quote_volume !== null && row.taker_buy_quote_volume !== undefined
      ? { takerBuyQuoteVolume: normalizeDecimalStr(row.taker_buy_quote_volume as string) }
      : {}),
    isClosed: Boolean(row.is_closed),
    revision: bigintToSafeInt(row.revision, `${labelPrefix}.revision`),
  });
}

export function mapDuckDerivativeRow(
  row: Record<string, unknown>,
  valueField: string,
  labelPrefix: string,
): DerivativeRecord {
  return DerivativeRecordSchema.parse({
    instrumentId: row.instrument_id as string,
    kind: row.kind as DerivativeKind,
    ...(typeof row.granularity === "string" && row.granularity.length > 0
      ? { granularity: row.granularity }
      : {}),
    tsEvent: bigintToSafeInt(row.ts_event, `${labelPrefix}.ts_event`),
    tsAvailable: bigintToSafeInt(row.ts_available, `${labelPrefix}.ts_available`),
    value: normalizeDecimalStr(row[valueField] as string),
    ...(row.next_funding_ts !== null && row.next_funding_ts !== undefined
      ? {
          nextFundingTs: bigintToSafeInt(row.next_funding_ts, `${labelPrefix}.next_funding_ts`),
        }
      : {}),
    ...(row.funding_interval_hours !== null && row.funding_interval_hours !== undefined
      ? {
          fundingIntervalHours: bigintToSafeInt(
            row.funding_interval_hours,
            `${labelPrefix}.funding_interval_hours`,
          ),
        }
      : {}),
    revision: bigintToSafeInt(row.revision, `${labelPrefix}.revision`),
  });
}

export function mapDuckLiquidationRow(
  row: Record<string, unknown>,
  labelPrefix: string,
): LiquidationRecord {
  return LiquidationRecordSchema.parse({
    instrumentId: row.instrument_id as string,
    tsEvent: bigintToSafeInt(row.ts_event, `${labelPrefix}.ts_event`),
    tsAvailable: bigintToSafeInt(row.ts_available, `${labelPrefix}.ts_available`),
    side: row.side as LiquidationSide,
    price: normalizeDecimalStr(row.price as string),
    qty: normalizeDecimalStr(row.qty as string),
    notional: normalizeDecimalStr(row.notional as string),
    source: row.source as LiquidationSource,
    ...(row.event_id !== null && row.event_id !== undefined
      ? { eventId: row.event_id as string }
      : {}),
    revision: bigintToSafeInt(row.revision, `${labelPrefix}.revision`),
  });
}

export function mapDuckOrderBookSummaryRow(
  row: Record<string, unknown>,
  labelPrefix: string,
): OrderBookSummaryRecord {
  return OrderBookSummaryRecordSchema.parse({
    instrumentId: row.instrument_id as string,
    tsEvent: bigintToSafeInt(row.ts_event, `${labelPrefix}.ts_event`),
    tsAvailable: bigintToSafeInt(row.ts_available, `${labelPrefix}.ts_available`),
    bestBid: normalizeDecimalStr(row.best_bid as string),
    bestAsk: normalizeDecimalStr(row.best_ask as string),
    spreadBps: normalizeDecimalStr(row.spread_bps as string),
    bidDepth05Pct: normalizeDecimalStr(row.bid_depth_05_pct as string),
    askDepth05Pct: normalizeDecimalStr(row.ask_depth_05_pct as string),
    obi05Pct: normalizeDecimalStr(row.obi_05_pct as string),
    bidDepth20Pct: normalizeDecimalStr(row.bid_depth_20_pct as string),
    askDepth20Pct: normalizeDecimalStr(row.ask_depth_20_pct as string),
    obi20Pct: normalizeDecimalStr(row.obi_20_pct as string),
    wallBandPct: normalizeDecimalStr(row.wall_band_pct as string),
    bidWallPrice: normalizeDecimalStr(row.bid_wall_price as string),
    bidWallNotional: normalizeDecimalStr(row.bid_wall_notional as string),
    askWallPrice: normalizeDecimalStr(row.ask_wall_price as string),
    askWallNotional: normalizeDecimalStr(row.ask_wall_notional as string),
    revision: bigintToSafeInt(row.revision, `${labelPrefix}.revision`),
  });
}

/**
 * Shared in-memory DuckDB instance lifecycle manager for ColdStore and SnapshotStore.
 */
export class DuckDbSession {
  private instancePromise: Promise<DuckDBInstance> | null = null;
  private tempDir: string | null = null;

  private async getInstance(): Promise<DuckDBInstance> {
    if (!this.instancePromise) {
      this.tempDir = mkdtempSync(path.join(os.tmpdir(), "talaria-duckdb-"));
      this.instancePromise = DuckDBInstance.create(":memory:", {
        memory_limit: "768MB",
        threads: "4",
        temp_directory: this.tempDir,
      });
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

  close(): void {
    const dirToClean = this.tempDir;
    this.tempDir = null;
    if (this.instancePromise) {
      const pending = this.instancePromise;
      this.instancePromise = null;
      void pending
        .then((inst) => inst.closeSync())
        .catch(() => {})
        .finally(() => {
          if (dirToClean) {
            try {
              rmSync(dirToClean, { recursive: true, force: true });
            } catch {
              // Ignore temp dir cleanup errors
            }
          }
        });
    } else if (dirToClean) {
      try {
        rmSync(dirToClean, { recursive: true, force: true });
      } catch {
        // Ignore temp dir cleanup errors
      }
    }
  }
}
