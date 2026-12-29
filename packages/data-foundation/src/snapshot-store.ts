import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  EvidenceSnapshotSchema,
  InstrumentSchema,
  SnapshotPluginContextEntrySchema,
  type BarRecord,
  type DerivativeRecord,
  type EvidenceSnapshot,
  type FreezeEvidenceSnapshotOptions,
  type ListEvidenceSnapshotsFilter,
  type PointInTimeView,
  type SnapshotPluginContextEntry,
  type SnapshotReason,
  type Timeframe,
} from "@talaria/types";
import { resolvePathInsideRoot } from "./catalog.js";
import { alignDecimalToScale, barQuoteStorageScale } from "./decimal-normalize.js";
import {
  DuckDbSession,
  mapDuckBarRow,
  mapDuckDerivativeRow,
  sha256Buffer,
  sha256File,
  sqlStringLiteral,
} from "./duckdb-session.js";

function stableSortJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stableSortJson(item));
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const child = record[key];
      if (child !== undefined) {
        sorted[key] = stableSortJson(child);
      }
    }
    return sorted;
  }
  return value;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizePluginContext(
  entries: readonly SnapshotPluginContextEntry[],
): SnapshotPluginContextEntry[] {
  return entries
    .map((entry) => {
      const parsed = SnapshotPluginContextEntrySchema.parse(entry);
      return {
        pluginId: parsed.pluginId,
        ...(parsed.instanceId !== undefined ? { instanceId: parsed.instanceId } : {}),
        version: parsed.version,
        enabled: parsed.enabled,
        params: stableSortJson(parsed.params) as Record<string, unknown>,
        ...(parsed.classic !== undefined ? { classic: parsed.classic } : {}),
        ...(parsed.displayName !== undefined ? { displayName: parsed.displayName } : {}),
        ...(parsed.source !== undefined ? { source: parsed.source } : {}),
      };
    })
    .sort((a, b) => {
      const pluginCmp = compareStrings(a.pluginId, b.pluginId);
      if (pluginCmp !== 0) {
        return pluginCmp;
      }
      const instanceCmp = compareStrings(a.instanceId ?? "", b.instanceId ?? "");
      if (instanceCmp !== 0) {
        return instanceCmp;
      }
      return compareStrings(JSON.stringify(a.params), JSON.stringify(b.params));
    });
}

function resolveFreezePluginContext(
  freezeOptions?: FreezeEvidenceSnapshotOptions,
): SnapshotPluginContextEntry[] | undefined {
  if (freezeOptions?.pluginContext !== undefined) {
    return normalizePluginContext(freezeOptions.pluginContext);
  }
  if (freezeOptions?.pluginInstances !== undefined) {
    return normalizePluginContext(
      freezeOptions.pluginInstances.map((inst) => ({
        pluginId: inst.pluginId,
        ...(inst.instanceId !== undefined ? { instanceId: inst.instanceId } : {}),
        version: inst.version ?? "1.0.0",
        enabled: inst.enabled ?? true,
        params: inst.params ?? {},
        ...(inst.classic !== undefined ? { classic: inst.classic } : {}),
        ...(inst.displayName !== undefined ? { displayName: inst.displayName } : {}),
        ...(inst.source !== undefined ? { source: inst.source } : {}),
      })),
    );
  }
  return undefined;
}

function canonicalizeBar(b: BarRecord): Record<string, unknown> {
  return {
    instrumentId: b.instrumentId,
    timeframe: b.timeframe,
    tsEvent: b.tsEvent,
    tsAvailable: b.tsAvailable,
    ...(b.sourceTsAvailable !== undefined ? { sourceTsAvailable: b.sourceTsAvailable } : {}),
    open: b.open,
    high: b.high,
    low: b.low,
    close: b.close,
    volume: b.volume,
    quoteVolume: b.quoteVolume ?? null,
    ...(b.takerBuyVolume !== undefined ? { takerBuyVolume: b.takerBuyVolume } : {}),
    ...(b.takerBuyQuoteVolume !== undefined
      ? { takerBuyQuoteVolume: b.takerBuyQuoteVolume }
      : {}),
    isClosed: b.isClosed,
    revision: b.revision ?? 1,
  };
}

function alignBarToStorageScales(
  b: BarRecord,
  priceScale: number,
  qtyScale: number,
  qScale: number,
): BarRecord {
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
}

function normalizeExtraTimeframeBars(
  raw: Readonly<Partial<Record<Timeframe, readonly BarRecord[]>>> | undefined,
  priceScale: number,
  qtyScale: number,
  qScale: number,
): Readonly<Partial<Record<Timeframe, readonly BarRecord[]>>> | undefined {
  if (!raw) {
    return undefined;
  }
  const sortedKeys = (Object.keys(raw) as Timeframe[]).sort(compareStrings);
  const out: Partial<Record<Timeframe, readonly BarRecord[]>> = {};
  let hasAny = false;
  for (const tf of sortedKeys) {
    const bars = raw[tf];
    if (!bars || bars.length === 0) {
      continue;
    }
    out[tf] = bars.map((b) => alignBarToStorageScales(b, priceScale, qtyScale, qScale));
    hasAny = true;
  }
  return hasAny ? out : undefined;
}

function canonicalPayloadHash(
  view: PointInTimeView,
  pluginContext?: readonly SnapshotPluginContextEntry[],
): string {
  const canonicalBars = view.bars.map(canonicalizeBar);
  const canonicalDerivs = view.derivatives.map((d) => ({
    instrumentId: d.instrumentId,
    kind: d.kind,
    ...(d.granularity !== undefined ? { granularity: d.granularity } : {}),
    tsEvent: d.tsEvent,
    tsAvailable: d.tsAvailable,
    ...(d.sourceTsAvailable !== undefined ? { sourceTsAvailable: d.sourceTsAvailable } : {}),
    value: d.value,
    nextFundingTs: d.nextFundingTs ?? null,
    ...(d.fundingIntervalHours !== undefined
      ? { fundingIntervalHours: d.fundingIntervalHours }
      : {}),
    revision: d.revision ?? 1,
  }));
  const payloadObj: Record<string, unknown> = {
    instrumentId: view.instrument.instrumentId,
    timeframe: view.timeframe,
    cutoffTs: view.cutoffTs,
    bars: canonicalBars,
    derivatives: canonicalDerivs,
  };
  if (view.extraTimeframeBars) {
    const extraKeys = (Object.keys(view.extraTimeframeBars) as Timeframe[]).sort(compareStrings);
    const canonicalExtra: Record<string, unknown> = {};
    for (const tf of extraKeys) {
      const bars = view.extraTimeframeBars[tf];
      if (!bars || bars.length === 0) {
        continue;
      }
      canonicalExtra[tf] = bars.map(canonicalizeBar);
    }
    if (Object.keys(canonicalExtra).length > 0) {
      payloadObj.extraTimeframeBars = canonicalExtra;
    }
  }
  if (pluginContext !== undefined) {
    payloadObj.pluginContext = normalizePluginContext(pluginContext);
  }
  return sha256Buffer(JSON.stringify(payloadObj));
}

const KNOWN_RETIRED_LEGACY_ROW_TYPES: ReadonlySet<string> = new Set([
  "liquidation",
  "orderbook_summary",
]);

export interface SnapshotStoreOptions {
  readonly readOnly?: boolean;
}

/**
 * Immutable EvidenceSnapshot store (`snapshots.sqlite` + `snapshots/<id>.parquet`).
 */
export class SnapshotStore {
  readonly dbPath: string;
  readonly snapshotsDir: string;
  private readonly dataDir: string;
  private readonly readOnly: boolean;
  private db: DatabaseSync | null = null;
  private readonly session: DuckDbSession;

  constructor(
    dataDir: string,
    session?: DuckDbSession,
    options: SnapshotStoreOptions = {},
  ) {
    this.dataDir = dataDir;
    this.readOnly = options.readOnly === true;
    this.session =
      session ??
      new DuckDbSession(
        !this.readOnly || existsSync(path.join(dataDir, "runtime"))
          ? { tempRootDir: path.join(dataDir, "runtime", "duckdb-tmp") }
          : {},
      );
    this.snapshotsDir = path.join(dataDir, "snapshots");
    this.dbPath = path.join(dataDir, "snapshots.sqlite");
    if (!this.readOnly) {
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(this.snapshotsDir, { recursive: true });
      this.db = new DatabaseSync(this.dbPath);
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
      this.initSchema();
    }
  }

  private getDbForRead(): DatabaseSync | null {
    if (this.db) {
      return this.db;
    }
    if (!existsSync(this.dbPath)) {
      return null;
    }
    this.db = new DatabaseSync(this.dbPath, { readOnly: true });
    this.db.exec("PRAGMA busy_timeout = 5000;");
    return this.db;
  }

  private getDbForWrite(): DatabaseSync {
    if (this.readOnly || !this.db) {
      throw new Error("SnapshotStore is in read-only mode");
    }
    return this.db;
  }

  private initSchema(): void {
    const db = this.getDbForWrite();
    db.exec(`
      CREATE TABLE IF NOT EXISTS evidence_snapshots (
        snapshot_id TEXT PRIMARY KEY,
        instrument_id TEXT NOT NULL,
        timeframe TEXT NOT NULL,
        cutoff_ts INTEGER NOT NULL,
        reason TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        parquet_sha256 TEXT NOT NULL,
        created_ts INTEGER NOT NULL,
        bar_count INTEGER NOT NULL,
        derivative_count INTEGER NOT NULL,
        parquet_path TEXT NOT NULL,
        instrument_json TEXT NOT NULL,
        plugin_context_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_snapshots_instrument_cutoff
        ON evidence_snapshots (instrument_id, timeframe, cutoff_ts);
      CREATE INDEX IF NOT EXISTS idx_snapshots_created
        ON evidence_snapshots (created_ts DESC);
    `);
    this.ensureColumn("evidence_snapshots", "plugin_context_json", "TEXT");
  }

  private ensureColumn(table: string, column: string, typeDef: string): void {
    const db = this.getDbForWrite();
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
    if (!cols.some((c) => c.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${typeDef}`);
    }
  }

  async freeze(
    view: PointInTimeView,
    reason: SnapshotReason,
    createdTs: number,
    freezeOptions?: FreezeEvidenceSnapshotOptions,
  ): Promise<EvidenceSnapshot> {
    const db = this.getDbForWrite();
    const snapshotId = `snap-${createdTs}-${randomUUID().slice(0, 8)}`;
    const relParquetPath = path.posix.join("snapshots", `${snapshotId}.parquet`);
    const absParquetPath = resolvePathInsideRoot(this.dataDir, relParquetPath);
    const tmpParquetPath = resolvePathInsideRoot(
      this.dataDir,
      path.posix.join("snapshots", `.${snapshotId}.parquet.tmp`),
    );
    const manifestPath = resolvePathInsideRoot(
      this.dataDir,
      path.posix.join("snapshots", `${snapshotId}.manifest.json`),
    );

    const priceScale = view.instrument.priceScale;
    const qtyScale = view.instrument.qtyScale;
    const qScale = barQuoteStorageScale(view.instrument);

    // Align decimals to exact Parquet storage scales before computing canonicalPayloadHash
    // so freeze and getVerified readback match byte-for-byte with zero SHA-256 mismatch.
    const alignedBars: BarRecord[] = view.bars.map((b) =>
      alignBarToStorageScales(b, priceScale, qtyScale, qScale),
    );
    const alignedDerivs: DerivativeRecord[] = view.derivatives.map((d) => ({
      ...d,
      value: alignDecimalToScale(d.value, 12),
    }));
    const alignedExtraTimeframeBars = normalizeExtraTimeframeBars(
      freezeOptions?.extraTimeframeBars ?? view.extraTimeframeBars,
      priceScale,
      qtyScale,
      qScale,
    );
    const normalizedView: PointInTimeView = {
      instrument: view.instrument,
      timeframe: view.timeframe,
      cutoffTs: view.cutoffTs,
      bars: alignedBars,
      derivatives: alignedDerivs,
      ...(alignedExtraTimeframeBars !== undefined
        ? { extraTimeframeBars: alignedExtraTimeframeBars }
        : {}),
    };
    const normalizedPluginContext = resolveFreezePluginContext(freezeOptions);
    const sha256 = canonicalPayloadHash(normalizedView, normalizedPluginContext);

    await this.session.withConnection(async (conn) => {
      await conn.run(`
        CREATE TEMP TABLE snap_rows (
          record_type VARCHAR,
          seq INTEGER,
          instrument_id VARCHAR,
          timeframe VARCHAR,
          kind VARCHAR,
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
          deriv_value DECIMAL(38, 12),
          next_funding_ts BIGINT,
          funding_interval_hours INTEGER,
          revision INTEGER,
          granularity VARCHAR
        )
      `);
      const stmt = await conn.prepare(`
        INSERT INTO snap_rows VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8,
          CAST($9 AS DECIMAL(18, ${priceScale})),
          CAST($10 AS DECIMAL(18, ${priceScale})),
          CAST($11 AS DECIMAL(18, ${priceScale})),
          CAST($12 AS DECIMAL(18, ${priceScale})),
          CAST($13 AS DECIMAL(18, ${qtyScale})),
          CAST($14 AS DECIMAL(38, ${qScale})),
          CAST($15 AS DECIMAL(18, ${qtyScale})),
          CAST($16 AS DECIMAL(38, ${qScale})),
          $17,
          CAST($18 AS DECIMAL(38, 12)),
          $19, $20, $21, $22
        )
      `);
      const bindNullRange = (fromIdx: number, toIdx: number): void => {
        for (let idx = fromIdx; idx <= toIdx; idx += 1) {
          stmt.bindNull(idx);
        }
      };
      const insertBarRow = async (
        recordType: "bar" | "extra_bar",
        seq: number,
        bar: BarRecord,
      ): Promise<void> => {
        stmt.bindVarchar(1, recordType);
        stmt.bindInteger(2, seq);
        stmt.bindVarchar(3, bar.instrumentId);
        stmt.bindVarchar(4, bar.timeframe);
        stmt.bindNull(5);
        stmt.bindBigInt(6, BigInt(bar.tsEvent));
        stmt.bindBigInt(7, BigInt(bar.tsAvailable));
        if (bar.sourceTsAvailable !== undefined) {
          stmt.bindBigInt(8, BigInt(bar.sourceTsAvailable));
        } else {
          stmt.bindNull(8);
        }
        stmt.bindVarchar(9, bar.open);
        stmt.bindVarchar(10, bar.high);
        stmt.bindVarchar(11, bar.low);
        stmt.bindVarchar(12, bar.close);
        stmt.bindVarchar(13, bar.volume);
        if (bar.quoteVolume !== undefined) {
          stmt.bindVarchar(14, bar.quoteVolume);
        } else {
          stmt.bindNull(14);
        }
        if (bar.takerBuyVolume !== undefined) {
          stmt.bindVarchar(15, bar.takerBuyVolume);
        } else {
          stmt.bindNull(15);
        }
        if (bar.takerBuyQuoteVolume !== undefined) {
          stmt.bindVarchar(16, bar.takerBuyQuoteVolume);
        } else {
          stmt.bindNull(16);
        }
        stmt.bindBoolean(17, bar.isClosed);
        bindNullRange(18, 20);
        stmt.bindInteger(21, bar.revision ?? 1);
        stmt.bindNull(22);
        await stmt.run();
        stmt.clearBindings();
      };
      try {
        let seq = 0;
        for (const bar of normalizedView.bars) {
          seq += 1;
          await insertBarRow("bar", seq, bar);
        }
        for (const deriv of normalizedView.derivatives) {
          seq += 1;
          stmt.bindVarchar(1, "derivative");
          stmt.bindInteger(2, seq);
          stmt.bindVarchar(3, deriv.instrumentId);
          stmt.bindNull(4);
          stmt.bindVarchar(5, deriv.kind);
          stmt.bindBigInt(6, BigInt(deriv.tsEvent));
          stmt.bindBigInt(7, BigInt(deriv.tsAvailable));
          if (deriv.sourceTsAvailable !== undefined) {
            stmt.bindBigInt(8, BigInt(deriv.sourceTsAvailable));
          } else {
            stmt.bindNull(8);
          }
          bindNullRange(9, 17);
          stmt.bindVarchar(18, deriv.value);
          if (deriv.nextFundingTs !== undefined) {
            stmt.bindBigInt(19, BigInt(deriv.nextFundingTs));
          } else {
            stmt.bindNull(19);
          }
          if (deriv.fundingIntervalHours !== undefined) {
            stmt.bindInteger(20, deriv.fundingIntervalHours);
          } else {
            stmt.bindNull(20);
          }
          stmt.bindInteger(21, deriv.revision ?? 1);
          if (deriv.granularity !== undefined) {
            stmt.bindVarchar(22, deriv.granularity);
          } else {
            stmt.bindNull(22);
          }
          await stmt.run();
          stmt.clearBindings();
        }
        if (normalizedView.extraTimeframeBars) {
          const extraKeys = (Object.keys(normalizedView.extraTimeframeBars) as Timeframe[]).sort(
            compareStrings,
          );
          for (const tf of extraKeys) {
            const bars = normalizedView.extraTimeframeBars[tf];
            if (!bars) continue;
            for (const bar of bars) {
              seq += 1;
              await insertBarRow("extra_bar", seq, bar);
            }
          }
        }
      } finally {
        stmt.destroySync();
      }
      await conn.run(
        `COPY (SELECT * FROM snap_rows ORDER BY seq ASC) TO ${sqlStringLiteral(tmpParquetPath)} (FORMAT PARQUET, COMPRESSION ZSTD)`,
      );
    });

    renameSync(tmpParquetPath, absParquetPath);
    const parquetSha256 = sha256File(absParquetPath);

    const manifestPayload = {
      snapshotId,
      instrument: view.instrument,
      timeframe: view.timeframe,
      cutoffTs: view.cutoffTs,
      reason,
      sha256,
      parquetSha256,
      createdTs,
      barCount: view.bars.length,
      derivativeCount: view.derivatives.length,
      parquetPath: relParquetPath,
      ...(normalizedView.extraTimeframeBars !== undefined
        ? {
            extraTimeframeBarCounts: Object.fromEntries(
              Object.entries(normalizedView.extraTimeframeBars).map(([tf, bars]) => [
                tf,
                bars?.length ?? 0,
              ]),
            ),
          }
        : {}),
      ...(normalizedPluginContext !== undefined ? { pluginContext: normalizedPluginContext } : {}),
    };
    writeFileSync(manifestPath, `${JSON.stringify(manifestPayload, null, 2)}\n`, "utf8");

    const pluginContextJson =
      normalizedPluginContext !== undefined ? JSON.stringify(normalizedPluginContext) : null;

    db.exec("BEGIN IMMEDIATE");
    try {
      db
        .prepare(
          `
          INSERT INTO evidence_snapshots (
            snapshot_id, instrument_id, timeframe, cutoff_ts, reason,
            sha256, parquet_sha256, created_ts, bar_count, derivative_count,
            parquet_path, instrument_json, plugin_context_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        )
        .run(
          snapshotId,
          normalizedView.instrument.instrumentId,
          normalizedView.timeframe,
          normalizedView.cutoffTs,
          reason,
          sha256,
          parquetSha256,
          createdTs,
          normalizedView.bars.length,
          normalizedView.derivatives.length,
          relParquetPath,
          JSON.stringify(normalizedView.instrument),
          pluginContextJson,
        );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }

    const base = EvidenceSnapshotSchema.parse({
      snapshotId,
      instrumentId: normalizedView.instrument.instrumentId,
      timeframe: normalizedView.timeframe,
      cutoffTs: normalizedView.cutoffTs,
      reason,
      sha256,
      createdTs,
      barCount: normalizedView.bars.length,
      derivativeCount: normalizedView.derivatives.length,
      parquetPath: absParquetPath,
      ...(normalizedPluginContext !== undefined ? { pluginContext: normalizedPluginContext } : {}),
    });
    return { ...base, view: normalizedView };
  }

  list(filter?: ListEvidenceSnapshotsFilter): EvidenceSnapshot[] {
    const db = this.getDbForRead();
    if (!db) {
      return [];
    }
    const cols = db.prepare("PRAGMA table_info(evidence_snapshots)").all() as Array<{
      name?: string;
    }>;
    if (cols.length === 0) {
      return [];
    }
    const hasPluginContextCol = cols.some((c) => c.name === "plugin_context_json");

    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.instrumentId) {
      conditions.push("instrument_id = ?");
      params.push(filter.instrumentId);
    }
    if (filter?.timeframe) {
      conditions.push("timeframe = ?");
      params.push(filter.timeframe);
    }
    if (filter?.reason) {
      conditions.push("reason = ?");
      params.push(filter.reason);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = Math.min(200, Math.max(1, Math.floor(filter?.limit ?? 50)));

    const rows = db
      .prepare(
        `
        SELECT snapshot_id, instrument_id, timeframe, cutoff_ts, reason,
               sha256, created_ts, bar_count, derivative_count,
               parquet_path${hasPluginContextCol ? ", plugin_context_json" : ""}
        FROM evidence_snapshots
        ${whereClause}
        ORDER BY created_ts DESC, snapshot_id DESC
        LIMIT ?
      `,
      )
      .all(...params, limit) as Array<Record<string, unknown>>;

    const snapshots: EvidenceSnapshot[] = [];
    for (const row of rows) {
      const absParquetPath = resolvePathInsideRoot(this.dataDir, row.parquet_path as string);
      let pluginContext: SnapshotPluginContextEntry[] | undefined;
      if (
        hasPluginContextCol &&
        typeof row.plugin_context_json === "string"
      ) {
        const rawCtx = JSON.parse(row.plugin_context_json) as unknown;
        if (Array.isArray(rawCtx)) {
          pluginContext = normalizePluginContext(
            rawCtx.map((entry) => SnapshotPluginContextEntrySchema.parse(entry)),
          );
        }
      }
      snapshots.push(
        EvidenceSnapshotSchema.parse({
          snapshotId: row.snapshot_id,
          instrumentId: row.instrument_id,
          timeframe: row.timeframe,
          cutoffTs: row.cutoff_ts,
          reason: row.reason,
          sha256: row.sha256,
          createdTs: row.created_ts,
          barCount: row.bar_count,
          derivativeCount: row.derivative_count,
          parquetPath: absParquetPath,
          ...(pluginContext !== undefined ? { pluginContext } : {}),
        }),
      );
    }
    return snapshots;
  }

  async getVerified(snapshotId: string): Promise<EvidenceSnapshot | null> {
    const db = this.getDbForRead();
    if (!db) {
      return null;
    }
    const cols = db.prepare("PRAGMA table_info(evidence_snapshots)").all() as Array<{
      name?: string;
    }>;
    const hasPluginContextCol = cols.some((c) => c.name === "plugin_context_json");
    const row = db
      .prepare(
        `
        SELECT snapshot_id, instrument_id, timeframe, cutoff_ts, reason,
               sha256, parquet_sha256, created_ts, bar_count, derivative_count,
               parquet_path, instrument_json${hasPluginContextCol ? ", plugin_context_json" : ""}
        FROM evidence_snapshots
        WHERE snapshot_id = ?
      `,
      )
      .get(snapshotId) as Record<string, unknown> | undefined;

    if (!row) {
      return null;
    }

    const relParquetPath = row.parquet_path as string;
    const absParquetPath = resolvePathInsideRoot(this.dataDir, relParquetPath);
    if (!existsSync(absParquetPath)) {
      throw new Error(`Snapshot Parquet file missing for ${snapshotId}: ${absParquetPath}`);
    }

    const actualParquetSha = sha256File(absParquetPath);
    if (actualParquetSha !== row.parquet_sha256) {
      throw new Error(
        `Snapshot Parquet integrity mismatch for ${snapshotId}: expected ${String(row.parquet_sha256)}, got ${actualParquetSha}`,
      );
    }

    const instrument = InstrumentSchema.parse(JSON.parse(row.instrument_json as string));
    const timeframe = row.timeframe as Timeframe;
    const cutoffTs = row.cutoff_ts as number;

    const { bars, derivatives, extraTimeframeBars, ignoredLegacyRowCount } =
      await this.session.withConnection(async (conn) => {
        const descRes = await conn.run(
          `DESCRIBE SELECT * FROM read_parquet(${sqlStringLiteral(absParquetPath)})`,
        );
        const descRows = await descRes.getRowObjectsJS();
        const colNames = new Set(descRows.map((r) => String(r.column_name)));
        const granExpr = colNames.has("granularity")
          ? "CAST(granularity AS VARCHAR) AS granularity"
          : "CAST(NULL AS VARCHAR) AS granularity";
        const srcTaExpr = colNames.has("source_ts_available")
          ? "CAST(source_ts_available AS BIGINT) AS source_ts_available"
          : "CAST(NULL AS BIGINT) AS source_ts_available";
        const res = await conn.run(`
          SELECT
            CAST(record_type AS VARCHAR) AS record_type,
            CAST(seq AS INTEGER) AS seq,
            CAST(instrument_id AS VARCHAR) AS instrument_id,
            CAST(timeframe AS VARCHAR) AS timeframe,
            CAST(kind AS VARCHAR) AS kind,
            ${granExpr},
            CAST(ts_event AS BIGINT) AS ts_event,
            CAST(ts_available AS BIGINT) AS ts_available,
            ${srcTaExpr},
            CAST(open AS VARCHAR) AS open,
            CAST(high AS VARCHAR) AS high,
            CAST(low AS VARCHAR) AS low,
            CAST(close AS VARCHAR) AS close,
            CAST(volume AS VARCHAR) AS volume,
            CAST(quote_volume AS VARCHAR) AS quote_volume,
            CAST(taker_buy_volume AS VARCHAR) AS taker_buy_volume,
            CAST(taker_buy_quote_volume AS VARCHAR) AS taker_buy_quote_volume,
            CAST(is_closed AS BOOLEAN) AS is_closed,
            CAST(deriv_value AS VARCHAR) AS deriv_value,
            CAST(next_funding_ts AS BIGINT) AS next_funding_ts,
            CAST(funding_interval_hours AS INTEGER) AS funding_interval_hours,
            CAST(revision AS INTEGER) AS revision
          FROM read_parquet(${sqlStringLiteral(absParquetPath)})
          ORDER BY seq ASC
        `);
        const rows = await res.getRowObjectsJS();
        const loadedBars: BarRecord[] = [];
        const loadedDerivs: DerivativeRecord[] = [];
        const extraByTf = new Map<Timeframe, BarRecord[]>();
        let ignoredCount = 0;

        for (const item of rows) {
          if (item.record_type === "bar") {
            loadedBars.push(mapDuckBarRow(item, "snap.bar"));
          } else if (item.record_type === "derivative") {
            loadedDerivs.push(mapDuckDerivativeRow(item, "deriv_value", "snap.deriv"));
          } else if (item.record_type === "extra_bar") {
            const extraBar = mapDuckBarRow(item, "snap.extraBar");
            let list = extraByTf.get(extraBar.timeframe);
            if (!list) {
              list = [];
              extraByTf.set(extraBar.timeframe, list);
            }
            list.push(extraBar);
          } else if (
            typeof item.record_type === "string" &&
            KNOWN_RETIRED_LEGACY_ROW_TYPES.has(item.record_type)
          ) {
            ignoredCount += 1;
          } else {
            throw new Error(
              `Unknown snapshot record_type "${String(item.record_type)}" in ${snapshotId}`,
            );
          }
        }
        let loadedExtra: Partial<Record<Timeframe, readonly BarRecord[]>> | undefined;
        if (extraByTf.size > 0) {
          loadedExtra = {};
          for (const tf of Array.from(extraByTf.keys()).sort(compareStrings)) {
            loadedExtra[tf] = extraByTf.get(tf)!;
          }
        }
        return {
          bars: loadedBars,
          derivatives: loadedDerivs,
          extraTimeframeBars: loadedExtra,
          ignoredLegacyRowCount: ignoredCount,
        };
      });

    const view: PointInTimeView = {
      instrument,
      timeframe,
      cutoffTs,
      bars,
      derivatives,
      ...(extraTimeframeBars !== undefined ? { extraTimeframeBars } : {}),
    };

    let pluginContext: SnapshotPluginContextEntry[] | undefined;
    if (
      hasPluginContextCol &&
      row.plugin_context_json !== null &&
      row.plugin_context_json !== undefined
    ) {
      if (typeof row.plugin_context_json !== "string") {
        throw new Error(`Invalid plugin_context_json type for ${snapshotId}`);
      }
      const rawCtx = JSON.parse(row.plugin_context_json) as unknown;
      if (!Array.isArray(rawCtx)) {
        throw new Error(`Invalid plugin_context_json array for ${snapshotId}`);
      }
      pluginContext = normalizePluginContext(
        rawCtx.map((entry) => SnapshotPluginContextEntrySchema.parse(entry)),
      );
    }

    const recomputedSha = canonicalPayloadHash(view, pluginContext);
    if (ignoredLegacyRowCount === 0 && recomputedSha !== row.sha256) {
      throw new Error(
        `Snapshot payload SHA-256 mismatch for ${snapshotId}: expected ${String(row.sha256)}, got ${recomputedSha}`,
      );
    }

    const base = EvidenceSnapshotSchema.parse({
      snapshotId: row.snapshot_id,
      instrumentId: row.instrument_id,
      timeframe,
      cutoffTs,
      reason: row.reason,
      sha256: row.sha256,
      createdTs: row.created_ts,
      barCount: row.bar_count,
      derivativeCount: row.derivative_count,
      parquetPath: absParquetPath,
      ...(pluginContext !== undefined ? { pluginContext } : {}),
    });
    return { ...base, view };
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }
}
