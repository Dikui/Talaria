import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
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
    ...(row.source_ts_available !== null && row.source_ts_available !== undefined
      ? {
          sourceTsAvailable: bigintToSafeInt(
            row.source_ts_available,
            `${labelPrefix}.source_ts_available`,
          ),
        }
      : {}),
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
    ...(row.source_ts_available !== null && row.source_ts_available !== undefined
      ? {
          sourceTsAvailable: bigintToSafeInt(
            row.source_ts_available,
            `${labelPrefix}.source_ts_available`,
          ),
        }
      : {}),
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

export interface DuckDbSessionOptions {
  readonly tempRootDir?: string;
}

function createResilientTempDir(preferredRoot?: string): string {
  const candidates: string[] = [];
  const pushCandidate = (dir?: string) => {
    if (!dir) return;
    const resolved = path.resolve(dir);
    if (!candidates.includes(resolved)) {
      candidates.push(resolved);
    }
  };

  pushCandidate(preferredRoot);
  pushCandidate(os.tmpdir());
  if (process.platform !== "win32") {
    pushCandidate("/tmp");
  }

  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      mkdirSync(candidate, { recursive: true });
      return mkdtempSync(path.join(candidate, "talaria-duckdb-"));
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("Failed to create DuckDB temporary directory");
}

function isDuckDbTempDirError(err: unknown, tempDir: string | null): boolean {
  if (tempDir !== null && !existsSync(tempDir)) {
    return true;
  }
  const message = err instanceof Error ? err.message : String(err);
  return (
    /(?:temp_directory|talaria-duckdb-|\.tmp\b).*(?:No such file|ENOENT|cannot open|IO Error)/i.test(
      message,
    ) ||
    /(?:No such file|ENOENT).*(?:temp_directory|talaria-duckdb-|\.tmp\b)/i.test(message)
  );
}

/**
 * Shared in-memory DuckDB instance lifecycle manager for ColdStore and SnapshotStore.
 */
export class DuckDbSession {
  private readonly tempRootDir?: string;
  private instancePromise: Promise<DuckDBInstance> | null = null;
  private tempDir: string | null = null;

  constructor(options: DuckDbSessionOptions = {}) {
    if (options.tempRootDir !== undefined) {
      this.tempRootDir = options.tempRootDir;
    }
  }

  getTempDir(): string | null {
    return this.tempDir;
  }

  private async getInstance(): Promise<DuckDBInstance> {
    if (this.instancePromise && this.tempDir && !existsSync(this.tempDir)) {
      try {
        mkdirSync(this.tempDir, { recursive: true });
      } catch {
        const stale = this.instancePromise;
        this.instancePromise = null;
        this.tempDir = null;
        void stale.then((inst) => inst.closeSync()).catch(() => {});
      }
    }

    if (!this.instancePromise) {
      const tempDir = createResilientTempDir(this.tempRootDir);
      this.tempDir = tempDir;
      this.instancePromise = DuckDBInstance.create(":memory:", {
        memory_limit: "768MB",
        threads: "4",
        temp_directory: tempDir,
      }).catch((err) => {
        if (this.tempDir === tempDir) {
          this.tempDir = null;
        }
        this.instancePromise = null;
        try {
          rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // Ignore temp dir cleanup errors
        }
        throw err;
      });
    }
    return this.instancePromise;
  }

  private resetInstance(expectedPromise?: Promise<DuckDBInstance> | null): void {
    if (expectedPromise !== undefined && this.instancePromise !== expectedPromise) {
      return;
    }
    const stale = this.instancePromise;
    const staleDir = this.tempDir;
    this.instancePromise = null;
    this.tempDir = null;
    if (stale) {
      void stale
        .then((inst) => inst.closeSync())
        .catch(() => {})
        .finally(() => {
          if (staleDir) {
            try {
              rmSync(staleDir, { recursive: true, force: true });
            } catch {
              // Ignore temp dir cleanup errors
            }
          }
        });
    } else if (staleDir) {
      try {
        rmSync(staleDir, { recursive: true, force: true });
      } catch {
        // Ignore temp dir cleanup errors
      }
    }
  }

  async withConnection<T>(fn: (conn: DuckDBConnection) => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const inst = await this.getInstance();
      const activePromise = this.instancePromise;
      const activeTempDir = this.tempDir;
      const conn = await inst.connect();
      try {
        return await fn(conn);
      } catch (err) {
        if (attempt === 0 && isDuckDbTempDirError(err, activeTempDir)) {
          this.resetInstance(activePromise);
          continue;
        }
        throw err;
      } finally {
        try {
          conn.closeSync();
        } catch {
          // Ignore close errors on invalidated connection
        }
      }
    }
    throw new Error("DuckDB connection retry exhausted");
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
