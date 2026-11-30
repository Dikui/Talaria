import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  EvidenceSnapshotSchema,
  InstrumentSchema,
  type BarRecord,
  type DerivativeRecord,
  type EvidenceSnapshot,
  type PointInTimeView,
  type SnapshotReason,
  type Timeframe,
} from "@talaria/types";
import { barQuoteScale } from "./decimal-normalize.js";
import {
  DuckDbSession,
  mapDuckBarRow,
  mapDuckDerivativeRow,
  sha256Buffer,
  sha256File,
  sqlStringLiteral,
} from "./duckdb-session.js";

function canonicalPayloadHash(view: PointInTimeView): string {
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
    tsEvent: d.tsEvent,
    tsAvailable: d.tsAvailable,
    value: d.value,
    nextFundingTs: d.nextFundingTs ?? null,
    ...(d.fundingIntervalHours !== undefined
      ? { fundingIntervalHours: d.fundingIntervalHours }
      : {}),
    revision: d.revision ?? 1,
  }));
  const payload = JSON.stringify({
    instrumentId: view.instrument.instrumentId,
    timeframe: view.timeframe,
    cutoffTs: view.cutoffTs,
    bars: canonicalBars,
    derivatives: canonicalDerivs,
  });
  return sha256Buffer(payload);
}

/**
 * Immutable EvidenceSnapshot store (`snapshots.sqlite` + `snapshots/<id>.parquet`).
 */
export class SnapshotStore {
  readonly dbPath: string;
  readonly snapshotsDir: string;
  private readonly dataDir: string;
  private readonly db: DatabaseSync;
  private readonly session: DuckDbSession;

  constructor(dataDir: string, session: DuckDbSession = new DuckDbSession()) {
    this.dataDir = dataDir;
    this.session = session;
    mkdirSync(dataDir, { recursive: true });
    this.snapshotsDir = path.join(dataDir, "snapshots");
    mkdirSync(this.snapshotsDir, { recursive: true });
    this.dbPath = path.join(dataDir, "snapshots.sqlite");
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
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
        instrument_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_snapshots_instrument_cutoff
        ON evidence_snapshots (instrument_id, timeframe, cutoff_ts);
    `);
  }

  async freeze(
    view: PointInTimeView,
    reason: SnapshotReason,
    createdTs: number,
  ): Promise<EvidenceSnapshot> {
    const snapshotId = `snap-${createdTs}-${randomUUID().slice(0, 8)}`;
    const sha256 = canonicalPayloadHash(view);
    const relParquetPath = path.posix.join("snapshots", `${snapshotId}.parquet`);
    const absParquetPath = path.join(this.dataDir, relParquetPath);
    const tmpParquetPath = path.join(this.snapshotsDir, `.${snapshotId}.parquet.tmp`);
    const manifestPath = path.join(this.snapshotsDir, `${snapshotId}.manifest.json`);

    const priceScale = view.instrument.priceScale;
    const qtyScale = view.instrument.qtyScale;
    const qScale = barQuoteScale(view.instrument);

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
          quote_volume DECIMAL(18, ${qScale}),
          taker_buy_volume DECIMAL(18, ${qtyScale}),
          taker_buy_quote_volume DECIMAL(18, ${qScale}),
          is_closed BOOLEAN,
          deriv_value DECIMAL(38, 12),
          next_funding_ts BIGINT,
          funding_interval_hours INTEGER,
          revision INTEGER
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
          CAST($13 AS DECIMAL(18, ${qScale})),
          CAST($14 AS DECIMAL(18, ${qtyScale})),
          CAST($15 AS DECIMAL(18, ${qScale})),
          $16,
          CAST($17 AS DECIMAL(38, 12)),
          $18, $19, $20
        )
      `);
      try {
        let seq = 0;
        for (const bar of view.bars) {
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
          stmt.bindNull(17);
          stmt.bindNull(18);
          stmt.bindNull(19);
          stmt.bindInteger(20, bar.revision ?? 1);
          await stmt.run();
          stmt.clearBindings();
        }
        for (const deriv of view.derivatives) {
          seq += 1;
          stmt.bindVarchar(1, "derivative");
          stmt.bindInteger(2, seq);
          stmt.bindVarchar(3, deriv.instrumentId);
          stmt.bindNull(4);
          stmt.bindVarchar(5, deriv.kind);
          stmt.bindBigInt(6, BigInt(deriv.tsEvent));
          stmt.bindBigInt(7, BigInt(deriv.tsAvailable));
          stmt.bindNull(8);
          stmt.bindNull(9);
          stmt.bindNull(10);
          stmt.bindNull(11);
          stmt.bindNull(12);
          stmt.bindNull(13);
          stmt.bindNull(14);
          stmt.bindNull(15);
          stmt.bindNull(16);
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
      parquetPath: relParquetPath,
    };
    writeFileSync(manifestPath, `${JSON.stringify(manifestPayload, null, 2)}\n`, "utf8");

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `
          INSERT INTO evidence_snapshots (
            snapshot_id, instrument_id, timeframe, cutoff_ts, reason,
            sha256, parquet_sha256, created_ts, bar_count, derivative_count,
            parquet_path, instrument_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        )
        .run(
          snapshotId,
          view.instrument.instrumentId,
          view.timeframe,
          view.cutoffTs,
          reason,
          sha256,
          parquetSha256,
          createdTs,
          view.bars.length,
          view.derivatives.length,
          relParquetPath,
          JSON.stringify(view.instrument),
        );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }

    const base = EvidenceSnapshotSchema.parse({
      snapshotId,
      instrumentId: view.instrument.instrumentId,
      timeframe: view.timeframe,
      cutoffTs: view.cutoffTs,
      reason,
      sha256,
      createdTs,
      barCount: view.bars.length,
      derivativeCount: view.derivatives.length,
      parquetPath: absParquetPath,
    });
    return { ...base, view };
  }

  async getVerified(snapshotId: string): Promise<EvidenceSnapshot | null> {
    const row = this.db
      .prepare(
        `
        SELECT snapshot_id, instrument_id, timeframe, cutoff_ts, reason,
               sha256, parquet_sha256, created_ts, bar_count, derivative_count,
               parquet_path, instrument_json
        FROM evidence_snapshots
        WHERE snapshot_id = ?
      `,
      )
      .get(snapshotId) as Record<string, unknown> | undefined;

    if (!row) {
      return null;
    }

    const relParquetPath = row.parquet_path as string;
    const absParquetPath = path.join(this.dataDir, relParquetPath);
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

    const { bars, derivatives } = await this.session.withConnection(async (conn) => {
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
          revision INTEGER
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
          revision
        FROM read_snap_rows
        ORDER BY seq ASC
      `);
      const rows = await res.getRowObjectsJS();
      const loadedBars: BarRecord[] = [];
      const loadedDerivs: DerivativeRecord[] = [];

      for (const item of rows) {
        if (item.record_type === "bar") {
          loadedBars.push(mapDuckBarRow(item, "snap.bar"));
        } else if (item.record_type === "derivative") {
          loadedDerivs.push(mapDuckDerivativeRow(item, "deriv_value", "snap.deriv"));
        }
      }
      return { bars: loadedBars, derivatives: loadedDerivs };
    });

    const view: PointInTimeView = {
      instrument,
      timeframe,
      cutoffTs,
      bars,
      derivatives,
    };
    const recomputedSha = canonicalPayloadHash(view);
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
      parquetPath: absParquetPath,
    });
    return { ...base, view };
  }

  close(): void {
    this.db.close();
  }
}
