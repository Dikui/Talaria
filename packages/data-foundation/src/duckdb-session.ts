import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import {
  BarRecordSchema,
  DerivativeRecordSchema,
  normalizeDecimalStr,
  type BarRecord,
  type DerivativeKind,
  type DerivativeRecord,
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

/**
 * Shared in-memory DuckDB instance lifecycle manager for ColdStore and SnapshotStore.
 */
export class DuckDbSession {
  private instancePromise: Promise<DuckDBInstance> | null = null;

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

  close(): void {
    if (this.instancePromise) {
      void this.instancePromise.then((inst) => inst.closeSync()).catch(() => {});
      this.instancePromise = null;
    }
  }
}
