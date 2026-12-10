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
  type LiquidationRecord,
  type ListEvidenceSnapshotsFilter,
  type OrderBookSummaryRecord,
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
  mapDuckLiquidationRow,
  mapDuckOrderBookSummaryRow,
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

function canonicalPayloadHash(
  view: PointInTimeView,
  pluginContext?: readonly SnapshotPluginContextEntry[],
): string {
  const canonicalBars = view.bars.map((b) => ({
    instrumentId: b.instrumentId,
    timeframe: b.timeframe,
    tsEvent: b.tsEvent,
    tsAvailable: b.tsAvailable,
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
  }));
  const canonicalDerivs = view.derivatives.map((d) => ({
    instrumentId: d.instrumentId,
    kind: d.kind,
    ...(d.granularity !== undefined ? { granularity: d.granularity } : {}),
    tsEvent: d.tsEvent,
    tsAvailable: d.tsAvailable,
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
  if (view.liquidations && view.liquidations.length > 0) {
    payloadObj.liquidations = view.liquidations.map((l) => ({
      instrumentId: l.instrumentId,
      tsEvent: l.tsEvent,
      tsAvailable: l.tsAvailable,
      side: l.side,
      price: l.price,
      qty: l.qty,
      notional: l.notional,
      source: l.source,
      ...(l.eventId !== undefined ? { eventId: l.eventId } : {}),
      revision: l.revision ?? 1,
    }));
  }
  if (view.orderBookSummaries && view.orderBookSummaries.length > 0) {
    payloadObj.orderBookSummaries = view.orderBookSummaries.map((ob) => ({
      instrumentId: ob.instrumentId,
      tsEvent: ob.tsEvent,
      tsAvailable: ob.tsAvailable,
      bestBid: ob.bestBid,
      bestAsk: ob.bestAsk,
      spreadBps: ob.spreadBps,
      bidDepth05Pct: ob.bidDepth05Pct,
      askDepth05Pct: ob.askDepth05Pct,
      obi05Pct: ob.obi05Pct,
      bidDepth20Pct: ob.bidDepth20Pct,
      askDepth20Pct: ob.askDepth20Pct,
      obi20Pct: ob.obi20Pct,
      wallBandPct: ob.wallBandPct,
      bidWallPrice: ob.bidWallPrice,
      bidWallNotional: ob.bidWallNotional,
      askWallPrice: ob.askWallPrice,
      askWallNotional: ob.askWallNotional,
      revision: ob.revision ?? 1,
    }));
  }
  if (pluginContext !== undefined) {
    payloadObj.pluginContext = normalizePluginContext(pluginContext);
  }
  return sha256Buffer(JSON.stringify(payloadObj));
}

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
    session: DuckDbSession = new DuckDbSession(),
    options: SnapshotStoreOptions = {},
  ) {
    this.dataDir = dataDir;
    this.session = session;
    this.readOnly = options.readOnly === true;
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
        liquidation_count INTEGER NOT NULL DEFAULT 0,
        orderbook_summary_count INTEGER NOT NULL DEFAULT 0,
        parquet_path TEXT NOT NULL,
        instrument_json TEXT NOT NULL,
        plugin_context_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_snapshots_instrument_cutoff
        ON evidence_snapshots (instrument_id, timeframe, cutoff_ts);
      CREATE INDEX IF NOT EXISTS idx_snapshots_created
        ON evidence_snapshots (created_ts DESC);
    `);
    this.ensureColumn("evidence_snapshots", "liquidation_count", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("evidence_snapshots", "orderbook_summary_count", "INTEGER NOT NULL DEFAULT 0");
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
    const alignedBars: BarRecord[] = view.bars.map((b) => ({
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
    }));
    const alignedDerivs: DerivativeRecord[] = view.derivatives.map((d) => ({
      ...d,
      value: alignDecimalToScale(d.value, 12),
    }));
    const alignedLiqs: LiquidationRecord[] = (view.liquidations ?? []).map((l) => ({
      ...l,
      price: alignDecimalToScale(l.price, priceScale),
      qty: alignDecimalToScale(l.qty, qtyScale),
      notional: alignDecimalToScale(l.notional, 12),
    }));
    const alignedObs: OrderBookSummaryRecord[] = (view.orderBookSummaries ?? []).map((ob) => ({
      ...ob,
      bestBid: alignDecimalToScale(ob.bestBid, priceScale),
      bestAsk: alignDecimalToScale(ob.bestAsk, priceScale),
      spreadBps: alignDecimalToScale(ob.spreadBps, 12),
      bidDepth05Pct: alignDecimalToScale(ob.bidDepth05Pct, 12),
      askDepth05Pct: alignDecimalToScale(ob.askDepth05Pct, 12),
      obi05Pct: alignDecimalToScale(ob.obi05Pct, 12),
      bidDepth20Pct: alignDecimalToScale(ob.bidDepth20Pct, 12),
      askDepth20Pct: alignDecimalToScale(ob.askDepth20Pct, 12),
      obi20Pct: alignDecimalToScale(ob.obi20Pct, 12),
      wallBandPct: alignDecimalToScale(ob.wallBandPct, 12),
      bidWallPrice: alignDecimalToScale(ob.bidWallPrice, priceScale),
      bidWallNotional: alignDecimalToScale(ob.bidWallNotional, 12),
      askWallPrice: alignDecimalToScale(ob.askWallPrice, priceScale),
      askWallNotional: alignDecimalToScale(ob.askWallNotional, 12),
    }));
    const normalizedView: PointInTimeView = {
      ...view,
      bars: alignedBars,
      derivatives: alignedDerivs,
      ...(view.liquidations !== undefined ? { liquidations: alignedLiqs } : {}),
      ...(view.orderBookSummaries !== undefined ? { orderBookSummaries: alignedObs } : {}),
    };
    const normalizedPluginContext = resolveFreezePluginContext(freezeOptions);
    const sha256 = canonicalPayloadHash(normalizedView, normalizedPluginContext);

    const liquidations = alignedLiqs;
    const orderBookSummaries = alignedObs;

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
          liq_side VARCHAR,
          liq_price DECIMAL(28, ${priceScale}),
          liq_qty DECIMAL(28, ${qtyScale}),
          liq_notional DECIMAL(38, 12),
          liq_source VARCHAR,
          liq_event_id VARCHAR,
          ob_best_bid DECIMAL(28, ${priceScale}),
          ob_best_ask DECIMAL(28, ${priceScale}),
          ob_spread_bps DECIMAL(38, 12),
          ob_bid_depth_05_pct DECIMAL(38, 12),
          ob_ask_depth_05_pct DECIMAL(38, 12),
          ob_obi_05_pct DECIMAL(38, 12),
          ob_bid_depth_20_pct DECIMAL(38, 12),
          ob_ask_depth_20_pct DECIMAL(38, 12),
          ob_obi_20_pct DECIMAL(38, 12),
          ob_wall_band_pct DECIMAL(38, 12),
          ob_bid_wall_price DECIMAL(28, ${priceScale}),
          ob_bid_wall_notional DECIMAL(38, 12),
          ob_ask_wall_price DECIMAL(28, ${priceScale}),
          ob_ask_wall_notional DECIMAL(38, 12),
          granularity VARCHAR
        )
      `);
      const stmt = await conn.prepare(`
        INSERT INTO snap_rows VALUES (
          $1, $2, $3, $4, $5, $6, $7,
          CAST($8 AS DECIMAL(18, ${priceScale})),
          CAST($9 AS DECIMAL(18, ${priceScale})),
          CAST($10 AS DECIMAL(18, ${priceScale})),
          CAST($11 AS DECIMAL(18, ${priceScale})),
          CAST($12 AS DECIMAL(18, ${qtyScale})),
          CAST($13 AS DECIMAL(38, ${qScale})),
          CAST($14 AS DECIMAL(18, ${qtyScale})),
          CAST($15 AS DECIMAL(38, ${qScale})),
          $16,
          CAST($17 AS DECIMAL(38, 12)),
          $18, $19, $20,
          $21,
          CAST($22 AS DECIMAL(28, ${priceScale})),
          CAST($23 AS DECIMAL(28, ${qtyScale})),
          CAST($24 AS DECIMAL(38, 12)),
          $25, $26,
          CAST($27 AS DECIMAL(28, ${priceScale})),
          CAST($28 AS DECIMAL(28, ${priceScale})),
          CAST($29 AS DECIMAL(38, 12)),
          CAST($30 AS DECIMAL(38, 12)),
          CAST($31 AS DECIMAL(38, 12)),
          CAST($32 AS DECIMAL(38, 12)),
          CAST($33 AS DECIMAL(38, 12)),
          CAST($34 AS DECIMAL(38, 12)),
          CAST($35 AS DECIMAL(38, 12)),
          CAST($36 AS DECIMAL(38, 12)),
          CAST($37 AS DECIMAL(28, ${priceScale})),
          CAST($38 AS DECIMAL(38, 12)),
          CAST($39 AS DECIMAL(28, ${priceScale})),
          CAST($40 AS DECIMAL(38, 12)),
          $41
        )
      `);
      const bindNullRange = (fromIdx: number, toIdx: number): void => {
        for (let idx = fromIdx; idx <= toIdx; idx += 1) {
          stmt.bindNull(idx);
        }
      };
      try {
        let seq = 0;
        for (const bar of normalizedView.bars) {
          seq += 1;
          stmt.bindVarchar(1, "bar");
          stmt.bindInteger(2, seq);
          stmt.bindVarchar(3, bar.instrumentId);
          stmt.bindVarchar(4, bar.timeframe);
          stmt.bindNull(5);
          stmt.bindBigInt(6, BigInt(bar.tsEvent));
          stmt.bindBigInt(7, BigInt(bar.tsAvailable));
          stmt.bindVarchar(8, bar.open);
          stmt.bindVarchar(9, bar.high);
          stmt.bindVarchar(10, bar.low);
          stmt.bindVarchar(11, bar.close);
          stmt.bindVarchar(12, bar.volume);
          if (bar.quoteVolume !== undefined) {
            stmt.bindVarchar(13, bar.quoteVolume);
          } else {
            stmt.bindNull(13);
          }
          if (bar.takerBuyVolume !== undefined) {
            stmt.bindVarchar(14, bar.takerBuyVolume);
          } else {
            stmt.bindNull(14);
          }
          if (bar.takerBuyQuoteVolume !== undefined) {
            stmt.bindVarchar(15, bar.takerBuyQuoteVolume);
          } else {
            stmt.bindNull(15);
          }
          stmt.bindBoolean(16, bar.isClosed);
          bindNullRange(17, 19);
          stmt.bindInteger(20, bar.revision ?? 1);
          bindNullRange(21, 41);
          await stmt.run();
          stmt.clearBindings();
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
          bindNullRange(8, 16);
          stmt.bindVarchar(17, deriv.value);
          if (deriv.nextFundingTs !== undefined) {
            stmt.bindBigInt(18, BigInt(deriv.nextFundingTs));
          } else {
            stmt.bindNull(18);
          }
          if (deriv.fundingIntervalHours !== undefined) {
            stmt.bindInteger(19, deriv.fundingIntervalHours);
          } else {
            stmt.bindNull(19);
          }
          stmt.bindInteger(20, deriv.revision ?? 1);
          bindNullRange(21, 40);
          if (deriv.granularity !== undefined) {
            stmt.bindVarchar(41, deriv.granularity);
          } else {
            stmt.bindNull(41);
          }
          await stmt.run();
          stmt.clearBindings();
        }
        for (const liq of liquidations) {
          seq += 1;
          stmt.bindVarchar(1, "liquidation");
          stmt.bindInteger(2, seq);
          stmt.bindVarchar(3, liq.instrumentId);
          stmt.bindNull(4);
          stmt.bindNull(5);
          stmt.bindBigInt(6, BigInt(liq.tsEvent));
          stmt.bindBigInt(7, BigInt(liq.tsAvailable));
          bindNullRange(8, 19);
          stmt.bindInteger(20, liq.revision ?? 1);
          stmt.bindVarchar(21, liq.side);
          stmt.bindVarchar(22, liq.price);
          stmt.bindVarchar(23, liq.qty);
          stmt.bindVarchar(24, liq.notional);
          stmt.bindVarchar(25, liq.source);
          if (liq.eventId !== undefined) {
            stmt.bindVarchar(26, liq.eventId);
          } else {
            stmt.bindNull(26);
          }
          bindNullRange(27, 41);
          await stmt.run();
          stmt.clearBindings();
        }
        for (const ob of orderBookSummaries) {
          seq += 1;
          stmt.bindVarchar(1, "orderbook_summary");
          stmt.bindInteger(2, seq);
          stmt.bindVarchar(3, ob.instrumentId);
          stmt.bindNull(4);
          stmt.bindNull(5);
          stmt.bindBigInt(6, BigInt(ob.tsEvent));
          stmt.bindBigInt(7, BigInt(ob.tsAvailable));
          bindNullRange(8, 19);
          stmt.bindInteger(20, ob.revision ?? 1);
          bindNullRange(21, 26);
          stmt.bindVarchar(27, ob.bestBid);
          stmt.bindVarchar(28, ob.bestAsk);
          stmt.bindVarchar(29, ob.spreadBps);
          stmt.bindVarchar(30, ob.bidDepth05Pct);
          stmt.bindVarchar(31, ob.askDepth05Pct);
          stmt.bindVarchar(32, ob.obi05Pct);
          stmt.bindVarchar(33, ob.bidDepth20Pct);
          stmt.bindVarchar(34, ob.askDepth20Pct);
          stmt.bindVarchar(35, ob.obi20Pct);
          stmt.bindVarchar(36, ob.wallBandPct);
          stmt.bindVarchar(37, ob.bidWallPrice);
          stmt.bindVarchar(38, ob.bidWallNotional);
          stmt.bindVarchar(39, ob.askWallPrice);
          stmt.bindVarchar(40, ob.askWallNotional);
          stmt.bindNull(41);
          await stmt.run();
          stmt.clearBindings();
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
      liquidationCount: liquidations.length,
      orderBookSummaryCount: orderBookSummaries.length,
      parquetPath: relParquetPath,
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
            liquidation_count, orderbook_summary_count,
            parquet_path, instrument_json, plugin_context_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
          liquidations.length,
          orderBookSummaries.length,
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
      liquidationCount: liquidations.length,
      orderBookSummaryCount: orderBookSummaries.length,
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
    const hasLiqCol = cols.some((c) => c.name === "liquidation_count");
    const hasObCol = cols.some((c) => c.name === "orderbook_summary_count");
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
               ${hasLiqCol ? "liquidation_count" : "0 AS liquidation_count"},
               ${hasObCol ? "orderbook_summary_count" : "0 AS orderbook_summary_count"},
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
          liquidationCount:
            typeof row.liquidation_count === "number" ? row.liquidation_count : 0,
          orderBookSummaryCount:
            typeof row.orderbook_summary_count === "number" ? row.orderbook_summary_count : 0,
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
               liquidation_count, orderbook_summary_count,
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

    const { bars, derivatives, liquidations, orderBookSummaries } =
      await this.session.withConnection(async (conn) => {
        await conn.run(`
          CREATE TEMP TABLE read_snap_rows (
            record_type VARCHAR,
            seq INTEGER,
            instrument_id VARCHAR,
            timeframe VARCHAR,
            kind VARCHAR,
            ts_event BIGINT,
            ts_available BIGINT,
            open VARCHAR,
            high VARCHAR,
            low VARCHAR,
            close VARCHAR,
            volume VARCHAR,
            quote_volume VARCHAR,
            taker_buy_volume VARCHAR,
            taker_buy_quote_volume VARCHAR,
            is_closed BOOLEAN,
            deriv_value VARCHAR,
            next_funding_ts BIGINT,
            funding_interval_hours INTEGER,
            revision INTEGER,
            liq_side VARCHAR,
            liq_price VARCHAR,
            liq_qty VARCHAR,
            liq_notional VARCHAR,
            liq_source VARCHAR,
            liq_event_id VARCHAR,
            ob_best_bid VARCHAR,
            ob_best_ask VARCHAR,
            ob_spread_bps VARCHAR,
            ob_bid_depth_05_pct VARCHAR,
            ob_ask_depth_05_pct VARCHAR,
            ob_obi_05_pct VARCHAR,
            ob_bid_depth_20_pct VARCHAR,
            ob_ask_depth_20_pct VARCHAR,
            ob_obi_20_pct VARCHAR,
            ob_wall_band_pct VARCHAR,
            ob_bid_wall_price VARCHAR,
            ob_bid_wall_notional VARCHAR,
            ob_ask_wall_price VARCHAR,
            ob_ask_wall_notional VARCHAR,
            granularity VARCHAR
          );
          INSERT INTO read_snap_rows BY NAME
          SELECT * FROM read_parquet(${sqlStringLiteral(absParquetPath)});
        `);
        const res = await conn.run(`
          SELECT
            record_type,
            seq,
            instrument_id,
            timeframe,
            kind,
            granularity,
            ts_event,
            ts_available,
            open,
            high,
            low,
            close,
            volume,
            quote_volume,
            taker_buy_volume,
            taker_buy_quote_volume,
            is_closed,
            deriv_value,
            next_funding_ts,
            funding_interval_hours,
            revision,
            liq_side,
            liq_price,
            liq_qty,
            liq_notional,
            liq_source,
            liq_event_id,
            ob_best_bid,
            ob_best_ask,
            ob_spread_bps,
            ob_bid_depth_05_pct,
            ob_ask_depth_05_pct,
            ob_obi_05_pct,
            ob_bid_depth_20_pct,
            ob_ask_depth_20_pct,
            ob_obi_20_pct,
            ob_wall_band_pct,
            ob_bid_wall_price,
            ob_bid_wall_notional,
            ob_ask_wall_price,
            ob_ask_wall_notional
          FROM read_snap_rows
          ORDER BY seq ASC
        `);
        const rows = await res.getRowObjectsJS();
        const loadedBars: BarRecord[] = [];
        const loadedDerivs: DerivativeRecord[] = [];
        const loadedLiqs: LiquidationRecord[] = [];
        const loadedObs: OrderBookSummaryRecord[] = [];

        for (const item of rows) {
          if (item.record_type === "bar") {
            loadedBars.push(mapDuckBarRow(item, "snap.bar"));
          } else if (item.record_type === "derivative") {
            loadedDerivs.push(mapDuckDerivativeRow(item, "deriv_value", "snap.deriv"));
          } else if (item.record_type === "liquidation") {
            loadedLiqs.push(
              mapDuckLiquidationRow(
                {
                  instrument_id: item.instrument_id,
                  ts_event: item.ts_event,
                  ts_available: item.ts_available,
                  side: item.liq_side,
                  price: item.liq_price,
                  qty: item.liq_qty,
                  notional: item.liq_notional,
                  source: item.liq_source,
                  event_id: item.liq_event_id,
                  revision: item.revision,
                },
                "snap.liq",
              ),
            );
          } else if (item.record_type === "orderbook_summary") {
            loadedObs.push(
              mapDuckOrderBookSummaryRow(
                {
                  instrument_id: item.instrument_id,
                  ts_event: item.ts_event,
                  ts_available: item.ts_available,
                  best_bid: item.ob_best_bid,
                  best_ask: item.ob_best_ask,
                  spread_bps: item.ob_spread_bps,
                  bid_depth_05_pct: item.ob_bid_depth_05_pct,
                  ask_depth_05_pct: item.ob_ask_depth_05_pct,
                  obi_05_pct: item.ob_obi_05_pct,
                  bid_depth_20_pct: item.ob_bid_depth_20_pct,
                  ask_depth_20_pct: item.ob_ask_depth_20_pct,
                  obi_20_pct: item.ob_obi_20_pct,
                  wall_band_pct: item.ob_wall_band_pct,
                  bid_wall_price: item.ob_bid_wall_price,
                  bid_wall_notional: item.ob_bid_wall_notional,
                  ask_wall_price: item.ob_ask_wall_price,
                  ask_wall_notional: item.ob_ask_wall_notional,
                  revision: item.revision,
                },
                "snap.ob",
              ),
            );
          }
        }
        return {
          bars: loadedBars,
          derivatives: loadedDerivs,
          liquidations: loadedLiqs,
          orderBookSummaries: loadedObs,
        };
      });

    const view: PointInTimeView = {
      instrument,
      timeframe,
      cutoffTs,
      bars,
      derivatives,
      liquidations,
      orderBookSummaries,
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
    if (recomputedSha !== row.sha256) {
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
      liquidationCount: typeof row.liquidation_count === "number" ? row.liquidation_count : 0,
      orderBookSummaryCount:
        typeof row.orderbook_summary_count === "number" ? row.orderbook_summary_count : 0,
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
