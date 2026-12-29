/**
 * Spec tests for bitemporal append-only revisions, cold-store Parquet flush,
 * and DuckDB ASOF JOIN point-in-time queries without look-ahead bias.
 * Provenance: Ticket 02, GLOSSARY.md, docs/architecture.md §4.1 & §5.2, ADR-0003.
 * Scale: medium | Kind: spec
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterEach, describe, expect, it } from "vitest";
import { Decimal } from "decimal.js";
import { assertDecimalStr, type BarRecord, type DerivativeRecord } from "@talaria/types";
import {
  ColdStore,
  FixtureMarketFeed,
  HotStore,
  ManifestStore,
  TalariaDataFoundation,
  instrumentStorageSlug,
  selectDerivativePartitionsForQuery,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDataDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-df-pit-"));
  tempDirs.push(dir);
  return dir;
}

function makeBar(overrides: Partial<BarRecord> & { tsEvent: number; tsAvailable: number }): BarRecord {
  const open = overrides.open ?? assertDecimalStr("50000");
  const close = overrides.close ?? assertDecimalStr("50080.2");
  const maxOc = Decimal.max(new Decimal(open), new Decimal(close));
  const minOc = Decimal.min(new Decimal(open), new Decimal(close));
  const defaultHigh = Decimal.max(new Decimal("50100.5"), maxOc);
  const defaultLow = Decimal.min(new Decimal("49950.1"), minOc);
  return {
    instrumentId: "BTC-USDT-PERP",
    timeframe: "15m",
    open,
    high: overrides.high ?? assertDecimalStr(defaultHigh.toFixed()),
    low: overrides.low ?? assertDecimalStr(defaultLow.toFixed()),
    close,
    volume: assertDecimalStr("12.345"),
    isClosed: true,
    ...overrides,
  };
}

function makeDeriv(
  overrides: Omit<Partial<DerivativeRecord>, "value"> & {
    kind: DerivativeRecord["kind"];
    tsEvent: number;
    tsAvailable: number;
    value: string;
  },
): DerivativeRecord {
  return {
    instrumentId: "BTC-USDT-PERP",
    ...overrides,
    value: assertDecimalStr(overrides.value),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Bitemporal Cold-Hot Storage & Point-in-Time Query (Seam 3 & Seam 4)", () => {
  it("appends revisions without overwriting, flushes DECIMAL(18, s) Parquet partitions, and prunes hot store atomically", async () => {
    const dataDir = makeTempDataDir();
    // 2023-11-14T22:13:20Z -> 2023-11
    const ts1 = 1_700_000_000_000;
    const ts2 = 1_700_000_900_000;

    const foundation = new TalariaDataFoundation({
      dataDir,
      flushThreshold: 100,
      now: () => 1_700_002_000_000,
    });

    await foundation.ingestBar(makeBar({ tsEvent: ts1, tsAvailable: ts1 + 900_000, close: assertDecimalStr("50010.1") }));
    // Revision for ts1 with larger tsAvailable
    await foundation.ingestBar(
      makeBar({ tsEvent: ts1, tsAvailable: ts1 + 950_000, close: assertDecimalStr("50012.3"), revision: 2 }),
    );
    await foundation.ingestBar(makeBar({ tsEvent: ts2, tsAvailable: ts2 + 900_000, close: assertDecimalStr("50090.4") }));
    await foundation.ingestDerivative(
      makeDeriv({ kind: "funding_rate", tsEvent: ts1, tsAvailable: ts1 + 5_000, value: "0.0001" }),
    );

    expect(foundation.getHotStats()).toEqual({
      hotBarCount: 3,
      hotDerivativeCount: 1,
      totalHotCount: 4,
    });

    const flush = await foundation.flushColdStore();
    expect(flush.flushedBars).toBe(3);
    expect(flush.flushedDerivatives).toBe(1);
    expect(flush.partitions).toHaveLength(2);

    // Hot store pruned atomically
    expect(foundation.getHotStats()).toEqual({
      hotBarCount: 0,
      hotDerivativeCount: 0,
      totalHotCount: 0,
    });

    const barPart = flush.partitions.find((p) => p.dataKind === "bars")!;
    const derivPart = flush.partitions.find((p) => p.dataKind === "derivatives")!;
    expect(barPart.filePath).toMatch(
      /^cold\/binance\/BTC-USDT-PERP\/bars\/15m\/2023-11\/part-.*\.parquet$/,
    );
    expect(derivPart.filePath).toMatch(
      /^cold\/binance\/BTC-USDT-PERP\/derivatives\/funding_rate\/2023-11\/part-.*\.parquet$/,
    );

    const absBarParquet = path.join(dataDir, barPart.filePath);
    expect(existsSync(absBarParquet)).toBe(true);
    const actualSha = createHash("sha256").update(readFileSync(absBarParquet)).digest("hex");
    expect(barPart.sha256).toBe(actualSha);
    expect(barPart.rowCount).toBe(3);

    // Verify manifest sqlite persisted all metadata
    const manifestDb = new DatabaseSync(path.join(dataDir, "data_manifest.sqlite"), {
      readOnly: true,
    });
    const manifestRows = manifestDb
      .prepare("SELECT partition_id, row_count, sha256 FROM cold_partitions WHERE active = 1")
      .all() as { partition_id: string; row_count: number; sha256: string }[];
    manifestDb.close();
    expect(manifestRows).toHaveLength(2);

    // Verify Parquet column types are DECIMAL(18, s)
    const ddb = await DuckDBInstance.create(":memory:");
    const conn = await ddb.connect();
    const desc = await conn.run(`DESCRIBE SELECT * FROM read_parquet('${absBarParquet}')`);
    const cols = await desc.getRowObjectsJS();
    conn.closeSync();
    ddb.closeSync();

    const colTypes = Object.fromEntries(cols.map((c) => [c.column_name, c.column_type]));
    expect(colTypes.open).toBe("DECIMAL(18,1)");
    expect(colTypes.close).toBe("DECIMAL(18,1)");
    expect(colTypes.volume).toBe("DECIMAL(18,3)");

    await foundation.close();
  });

  it("auto-flushes when batch threshold is reached during backfill", async () => {
    const dataDir = makeTempDataDir();
    const baseTs = 1_700_000_000_000;
    const bars: BarRecord[] = [
      makeBar({ tsEvent: baseTs, tsAvailable: baseTs + 900_000 }),
      makeBar({ tsEvent: baseTs + 900_000, tsAvailable: baseTs + 1_800_000 }),
      makeBar({ tsEvent: baseTs + 1_800_000, tsAvailable: baseTs + 2_700_000 }),
    ];
    const feed = new FixtureMarketFeed({ bars });
    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      flushThreshold: 3,
      now: () => baseTs + 3_000_000,
    });

    const result = await foundation.backfill({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
    });
    expect(result.barsIngested).toBe(3);
    expect(foundation.getHotStats().totalHotCount).toBe(0);
    expect(foundation.getManifestPartitions()).toHaveLength(1);

    await foundation.close();
  });

  it("combines cold Parquet + hot SQLite with ASOF JOIN and remains byte-for-byte invariant under future bars, late revisions, and flushes", async () => {
    const dataDir = makeTempDataDir();
    const t0 = 1_700_000_000_000;
    const t1 = 1_700_000_900_000;
    const t2 = 1_700_001_800_000;
    const t3 = 1_700_002_700_000;
    const cutoff = t2 + 900_000; // 1_700_002_700_000

    const foundation = new TalariaDataFoundation({
      dataDir,
      flushThreshold: 100,
      now: () => cutoff + 5_000_000,
    });

    // Cold bars (t0, t1) + pre-window funding_rate before t1
    await foundation.ingestBar(makeBar({ tsEvent: t0, tsAvailable: t0 + 900_000, close: assertDecimalStr("50000.1") }));
    await foundation.ingestBar(makeBar({ tsEvent: t1, tsAvailable: t1 + 900_000, close: assertDecimalStr("50100.2") }));
    await foundation.ingestDerivative(
      makeDeriv({ kind: "funding_rate", tsEvent: t0 - 300_000, tsAvailable: t0 - 295_000, value: "0.0001" }),
    );
    await foundation.ingestDerivative(
      makeDeriv({ kind: "mark_price", tsEvent: t1, tsAvailable: t1 + 1_000, value: "50101.25" }),
    );
    await foundation.flushColdStore();

    // Hot bar (t2) + hot derivative revision before cutoff
    await foundation.ingestBar(makeBar({ tsEvent: t2, tsAvailable: cutoff, close: assertDecimalStr("50200.3") }));
    await foundation.ingestDerivative(
      makeDeriv({ kind: "open_interest", tsEvent: t2, tsAvailable: cutoff - 1_000, value: "90000.5" }),
    );

    // Query with limitBars = 2 (covers t1, t2; pre-window funding_rate at t0 - 300_000 should still align via ASOF JOIN)
    const baseline = await foundation.queryPit({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      cutoffTs: cutoff,
      limitBars: 2,
      includeDerivatives: true,
    });

    expect(baseline.bars.map((b) => [b.tsEvent, b.close])).toEqual([
      [t1, "50100.2"],
      [t2, "50200.3"],
    ]);
    expect(baseline.derivatives.map((d) => [d.kind, d.tsEvent, d.value])).toEqual([
      ["funding_rate", t0 - 300_000, "0.0001"],
      ["mark_price", t1, "50101.25"],
      ["open_interest", t2, "90000.5"],
    ]);

    // Append future bar (tsAvailable > cutoff), late revision for t1 (tsAvailable > cutoff),
    // and future derivative with tsEvent <= t2 but tsAvailable > cutoff (look-ahead trap!)
    await foundation.ingestBar(makeBar({ tsEvent: t3, tsAvailable: cutoff + 900_000, close: assertDecimalStr("50999.9") }));
    await foundation.ingestBar(
      makeBar({ tsEvent: t1, tsAvailable: cutoff + 1, close: assertDecimalStr("50199.9"), revision: 2 }),
    );
    await foundation.ingestDerivative(
      makeDeriv({
        kind: "mark_price",
        tsEvent: t2,
        tsAvailable: cutoff + 1,
        value: "50299.99",
        revision: 2,
      }),
    );

    const afterFutureHot = await foundation.queryPit({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      cutoffTs: cutoff,
      limitBars: 2,
      includeDerivatives: true,
    });
    expect(JSON.stringify(afterFutureHot)).toBe(JSON.stringify(baseline));

    // Now flush everything to cold Parquet and re-query same cutoffTs
    await foundation.flushColdStore();
    const afterFlush = await foundation.queryPit({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      cutoffTs: cutoff,
      limitBars: 2,
      includeDerivatives: true,
    });
    expect(JSON.stringify(afterFlush)).toBe(JSON.stringify(baseline));

    // At later cutoffTs, the revision for t1 and future bar t3 become visible
    const laterView = await foundation.queryPit({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      cutoffTs: cutoff + 1_000_000,
      limitBars: 10,
      includeDerivatives: false,
    });
    expect(laterView.bars.map((b) => [b.tsEvent, b.close])).toEqual([
      [t0, "50000.1"],
      [t1, "50199.9"],
      [t2, "50200.3"],
      [t3, "50999.9"],
    ]);
    expect(laterView.derivatives).toEqual([]);

    await foundation.close();
  });

  it("keeps pre-flush hot and post-flush cold queryPit output identical even for sub-scale derivative inputs", async () => {
    const dataDir = makeTempDataDir();
    const t0 = 1_700_000_000_000;
    const cutoff = t0 + 900_000;

    const foundation = new TalariaDataFoundation({
      dataDir,
      flushThreshold: 100,
      now: () => cutoff + 1_000,
    });

    await foundation.ingestBar(makeBar({ tsEvent: t0, tsAvailable: cutoff }));
    await foundation.ingestDerivative(
      makeDeriv({ kind: "open_interest", tsEvent: t0, tsAvailable: t0 + 1_000, value: "100.123456" }),
    );
    await foundation.ingestDerivative(
      makeDeriv({ kind: "funding_rate", tsEvent: t0, tsAvailable: t0 + 1_000, value: "0.000123456" }),
    );

    const beforeFlush = await foundation.queryPit({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      cutoffTs: cutoff,
      limitBars: 10,
      includeDerivatives: true,
    });
    await foundation.flushColdStore();
    const afterFlush = await foundation.queryPit({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      cutoffTs: cutoff,
      limitBars: 10,
      includeDerivatives: true,
    });

    expect(JSON.stringify(afterFlush)).toBe(JSON.stringify(beforeFlush));

    await foundation.close();
  });

  it("isolates multi-granularity derivative partitions, resolves exact vs fallback without interleaving or flow mixing, and reports archived granularities", async () => {
    const dataDir = makeTempDataDir();
    const hourMs = 3_600_000;
    const fiveMinMs = 300_000;
    const baseTs = 1_700_000_400_000; // aligned to 1h (not exact 1h? let's align cleanly)
    const tHour0 = Math.floor(baseTs / hourMs) * hourMs;
    const tHour1 = tHour0 + hourMs;
    const cutoff = tHour1 + hourMs;

    const foundation = new TalariaDataFoundation({
      dataDir,
      flushThreshold: 100,
      now: () => cutoff + 1_000,
    });

    await foundation.ingestBar(
      makeBar({ timeframe: "1h", tsEvent: tHour0, tsAvailable: tHour0 + hourMs }),
    );
    await foundation.ingestBar(
      makeBar({ timeframe: "1h", tsEvent: tHour1, tsAvailable: tHour1 + hourMs }),
    );

    // tHour0: only 5m exists (before exact 1h window starts at tHour1)
    for (let m = 0; m < 12; m += 1) {
      const ts = tHour0 + m * fiveMinMs;
      await foundation.ingestDerivative(
        makeDeriv({
          kind: "open_interest",
          granularity: "5m",
          tsEvent: ts,
          tsAvailable: ts + fiveMinMs,
          value: String(1000 + m),
        }),
      );
      await foundation.ingestDerivative(
        makeDeriv({
          kind: "taker_buy_volume",
          granularity: "5m",
          tsEvent: ts,
          tsAvailable: ts + fiveMinMs,
          value: "10",
        }),
      );
    }

    // tHour1: both 5m and exact 1h exist -> 1h must win cleanly without 5m interleaving or mixing!
    for (let m = 0; m < 12; m += 1) {
      const ts = tHour1 + m * fiveMinMs;
      await foundation.ingestDerivative(
        makeDeriv({
          kind: "open_interest",
          granularity: "5m",
          tsEvent: ts,
          tsAvailable: ts + fiveMinMs,
          value: String(2000 + m),
        }),
      );
      await foundation.ingestDerivative(
        makeDeriv({
          kind: "taker_buy_volume",
          granularity: "5m",
          tsEvent: ts,
          tsAvailable: ts + fiveMinMs,
          value: "99",
        }),
      );
    }
    await foundation.ingestDerivative(
      makeDeriv({
        kind: "open_interest",
        granularity: "1h",
        tsEvent: tHour1,
        tsAvailable: tHour1 + hourMs,
        value: "5555",
      }),
    );
    await foundation.ingestDerivative(
      makeDeriv({
        kind: "taker_buy_volume",
        granularity: "1h",
        tsEvent: tHour1,
        tsAvailable: tHour1 + hourMs,
        value: "777",
      }),
    );

    await foundation.flushColdStore();

    const view1h = await foundation.queryPit({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1h",
      cutoffTs: cutoff,
      limitBars: 10,
      includeDerivatives: true,
    });

    const oiHour1 = view1h.derivatives.filter(
      (d) => d.kind === "open_interest" && d.tsEvent >= tHour1 && d.tsEvent < tHour1 + hourMs,
    );
    expect(oiHour1).toEqual([
      expect.objectContaining({ kind: "open_interest", granularity: "1h", tsEvent: tHour1, value: "5555" }),
    ]);
    const oiHour0 = view1h.derivatives.filter(
      (d) => d.kind === "open_interest" && d.tsEvent >= tHour0 && d.tsEvent < tHour1,
    );
    expect(oiHour0).toEqual([
      expect.objectContaining({
        kind: "open_interest",
        granularity: "5m",
        tsEvent: tHour0 + 11 * fiveMinMs,
        value: "1011",
      }),
    ]);

    const takerHour0 = view1h.derivatives.filter(
      (d) => d.kind === "taker_buy_volume" && d.tsEvent >= tHour0 && d.tsEvent < tHour1,
    );
    expect(takerHour0).toHaveLength(12);
    expect(takerHour0.every((d) => d.granularity === "5m")).toBe(true);

    const takerHour1 = view1h.derivatives.filter(
      (d) => d.kind === "taker_buy_volume" && d.tsEvent >= tHour1 && d.tsEvent < tHour1 + hourMs,
    );
    expect(takerHour1).toEqual([
      expect.objectContaining({ kind: "taker_buy_volume", granularity: "1h", tsEvent: tHour1, value: "777" }),
    ]);

    const datasets = await foundation.listLocalDatasets();
    const btcDs = datasets.find((d) => d.instrumentId === "BTC-USDT-PERP");
    const oiCov = btcDs?.derivativeCoverages?.find((c) => c.kind === "open_interest");
    expect(oiCov?.granularities).toEqual(["5m", "1h"]);

    await foundation.close();
  });

  // Scale: medium | Kind: regression | Provenance: P0-2-maxEventTs
  it("enforces inclusive maxEventTs across hot-only fast-path and DuckDB cold/hot bars and derivatives", async () => {
    const dataDir = makeTempDataDir();
    const m15Ms = 900_000;
    const t0 = 1_700_000_000_000;
    const t1 = t0 + m15Ms;
    const t2 = t0 + 2 * m15Ms;
    const cutoff = t2 + m15Ms + 10_000;

    const foundation = new TalariaDataFoundation({
      dataDir,
      flushThreshold: 1_000,
      now: () => cutoff,
    });

    await foundation.ingestBar(makeBar({ tsEvent: t0, tsAvailable: t0 + m15Ms, close: assertDecimalStr("50000") }));
    await foundation.ingestBar(makeBar({ tsEvent: t1, tsAvailable: t1 + m15Ms, close: assertDecimalStr("50100") }));
    await foundation.ingestBar(makeBar({ tsEvent: t2, tsAvailable: t2 + m15Ms, close: assertDecimalStr("50200") }));

    await foundation.ingestDerivative(
      makeDeriv({ kind: "funding_rate", tsEvent: t0, tsAvailable: t0 + 1_000, value: "0.0001" }),
    );
    await foundation.ingestDerivative(
      makeDeriv({ kind: "funding_rate", tsEvent: t2, tsAvailable: t2 + 1_000, value: "0.0003" }),
    );

    // 1. Hot-only fast-path (includeDerivatives: false)
    const hotFast = await foundation.queryPit({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      cutoffTs: cutoff,
      maxEventTs: t1,
      limitBars: 10,
      includeDerivatives: false,
    });
    expect(hotFast.bars.map((b) => b.tsEvent)).toEqual([t0, t1]);

    // 2. Hot DuckDB path across bars and derivatives
    const hotFull = await foundation.queryPit({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      cutoffTs: cutoff,
      maxEventTs: t1,
      limitBars: 10,
      includeDerivatives: true,
    });
    expect(hotFull.bars.map((b) => b.tsEvent)).toEqual([t0, t1]);
    expect(hotFull.derivatives.map((d) => d.tsEvent)).toEqual([t0]);

    // 3. Cold Parquet + DuckDB path after flushColdStore
    await foundation.flushColdStore();
    const coldFull = await foundation.queryPit({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      cutoffTs: cutoff,
      maxEventTs: t1,
      limitBars: 10,
      includeDerivatives: true,
    });
    expect(coldFull.bars.map((b) => b.tsEvent)).toEqual([t0, t1]);
    expect(coldFull.derivatives.map((d) => d.tsEvent)).toEqual([t0]);

    // Unbounded maxEventTs still sees t2 since ts_available <= cutoffTs
    const unbounded = await foundation.queryPit({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      cutoffTs: cutoff,
      limitBars: 10,
      includeDerivatives: true,
    });
    expect(unbounded.bars.map((b) => b.tsEvent)).toEqual([t0, t1, t2]);
    expect(unbounded.derivatives.map((d) => d.tsEvent)).toEqual([t0, t2]);

    await foundation.close();
  });

  // Scale: small | Kind: regression | Provenance: P2-7-cold-path-traversal
  it("rejects path traversal in instrumentStorageSlug, ColdStore exports/reads, and deleteArchivedDataset", async () => {
    const dataDir = makeTempDataDir();
    expect(() => instrumentStorageSlug("../../etc/passwd")).toThrow();
    expect(() => instrumentStorageSlug("BINANCE:foo/bar")).toThrow();
    expect(() => instrumentStorageSlug("BINANCE:foo\\bar")).toThrow();
    expect(() => instrumentStorageSlug("BINANCE:foo\0bar")).toThrow();

    const coldStore = new ColdStore(dataDir);
    const ts = 1_700_000_000_000;
    const sampleRow = {
      rowId: 1,
      revision: 1,
      bar: makeBar({ tsEvent: ts, tsAvailable: ts + 900_000 }),
    };
    const validInst = {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      venue: "binance",
      symbol: "BTC/USDT:USDT",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      contractType: "perpetual" as const,
      priceTick: assertDecimalStr("0.1"),
      qtyStep: assertDecimalStr("0.001"),
      priceScale: 1,
      qtyScale: 3,
      active: true,
    };

    await expect(
      coldStore.exportBarsPartition({ ...validInst, venue: "../evil" }, "15m", "2023-11", [sampleRow], ts),
    ).rejects.toThrow();
    await expect(
      coldStore.exportBarsPartition(
        { ...validInst, instrumentId: "BINANCE:../evil" },
        "15m",
        "2023-11",
        [sampleRow],
        ts,
      ),
    ).rejects.toThrow();
    await expect(
      coldStore.exportBarsPartition(validInst, "15m", "../2023-11", [sampleRow], ts),
    ).rejects.toThrow();
    await expect(
      coldStore.exportBarsPartition(validInst, "../15m" as never, "2023-11", [sampleRow], ts),
    ).rejects.toThrow();

    // Tampered manifest partition filePath outside dataDir must be rejected on read and delete
    await expect(
      coldStore.queryPit(
        {
          instrumentId: validInst.instrumentId,
          timeframe: "15m",
          cutoffTs: ts + 1_000_000,
          limitBars: 10,
          includeDerivatives: false,
        },
        validInst,
        [
          {
            partitionId: "evil-part",
            dataKind: "bars",
            venue: "binance",
            instrumentId: validInst.instrumentId,
            subKey: "15m",
            monthKey: "2023-11",
            filePath: "../../outside.parquet",
            rowCount: 1,
            minTsEvent: ts,
            maxTsEvent: ts,
            minTsAvailable: ts + 900_000,
            maxTsAvailable: ts + 900_000,
            sha256: "0".repeat(64),
            createdTs: ts,
            active: true,
          },
        ],
        [],
        [],
        [],
      ),
    ).rejects.toThrow(/escapes dataDir root/i);

    coldStore.close();

    const foundation = new TalariaDataFoundation({ dataDir });
    const manifestDb = new DatabaseSync(path.join(dataDir, "data_manifest.sqlite"));
    manifestDb
      .prepare(
        `INSERT INTO cold_partitions (
          partition_id, data_kind, venue, instrument_id, sub_key, month_key,
          file_path, row_count, min_ts_event, max_ts_event,
          min_ts_available, max_ts_available, sha256, created_ts, active
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      )
      .run(
        "evil-part",
        "bars",
        "binance",
        validInst.instrumentId,
        "15m",
        "2023-11",
        "../../outside.parquet",
        1,
        ts,
        ts,
        ts + 900_000,
        ts + 900_000,
        "0".repeat(64),
        ts,
      );
    manifestDb.close();

    await expect(foundation.deleteArchivedDataset(validInst.instrumentId)).rejects.toThrow(
      /escapes dataDir root/i,
    );
    await foundation.close();
  });

  // Scale: small | Kind: regression | Provenance: tier1-appender-batch-filesize
  it("batches HotStore writes, exports via DuckDB Appender with exact decimal/NULL fidelity, and tracks file_size_bytes alongside legacy NULL rows", async () => {
    const dataDir = makeTempDataDir();
    const hotStore = new HotStore(dataDir);
    const manifestStore = new ManifestStore(dataDir);
    const coldStore = new ColdStore(dataDir);

    const t0 = Date.UTC(2025, 0, 1, 0, 0, 0);
    const t1 = t0 + 60_000;
    const validInst = {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      venue: "binance",
      symbol: "BTC/USDT:USDT",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      contractType: "perpetual" as const,
      priceTick: assertDecimalStr("0.1"),
      qtyStep: assertDecimalStr("0.001"),
      priceScale: 1,
      qtyScale: 3,
      active: true,
    };

    const barCount = hotStore.appendBarsBatch([
      makeBar({
        instrumentId: validInst.instrumentId,
        timeframe: "1m",
        tsEvent: t0,
        tsAvailable: t0 + 60_000,
        open: assertDecimalStr("90000.1"),
        high: assertDecimalStr("90050.5"),
        low: assertDecimalStr("89950.2"),
        close: assertDecimalStr("90010.3"),
        volume: assertDecimalStr("12.345"),
        quoteVolume: assertDecimalStr("1111177.1535"),
        takerBuyVolume: assertDecimalStr("7.001"),
        takerBuyQuoteVolume: assertDecimalStr("630162.1103"),
      }),
      makeBar({
        instrumentId: validInst.instrumentId,
        timeframe: "1m",
        tsEvent: t1,
        tsAvailable: t1 + 60_000,
        open: assertDecimalStr("90010.3"),
        high: assertDecimalStr("90020.4"),
        low: assertDecimalStr("90000"),
        close: assertDecimalStr("90015"),
        volume: assertDecimalStr("1.5"),
        // Optional fields intentionally omitted (NULL in DuckDB Appender)
      }),
    ]);
    expect(barCount).toBe(2);

    const derivCount = hotStore.appendDerivativesBatch([
      makeDeriv({
        instrumentId: validInst.instrumentId,
        kind: "funding_rate",
        granularity: "settlement",
        tsEvent: t0,
        tsAvailable: t0 + 1_000,
        value: "0.00012345",
        nextFundingTs: t0 + 28_800_000,
        fundingIntervalHours: 8,
      }),
      makeDeriv({
        instrumentId: validInst.instrumentId,
        kind: "mark_price",
        granularity: "1m",
        tsEvent: t1,
        tsAvailable: t1 + 1_000,
        value: "90012.7",
      }),
    ]);
    expect(derivCount).toBe(2);

    const hotBars = hotStore.readAllBarsForFlush();
    const hotDerivs = hotStore.readAllDerivativesForFlush();
    const barPart = await coldStore.exportBarsPartition(validInst, "1m", "2025-01", hotBars, t1 + 120_000);
    const fundingPart = await coldStore.exportDerivativesPartition(
      validInst,
      "funding_rate",
      "2025-01",
      [hotDerivs[0]!],
      t1 + 120_000,
      "settlement",
    );
    const markPart = await coldStore.exportDerivativesPartition(
      validInst,
      "mark_price",
      "2025-01",
      [hotDerivs[1]!],
      t1 + 120_000,
      "1m",
    );

    expect(barPart.fileSizeBytes).toBeGreaterThan(0);
    expect(fundingPart.fileSizeBytes).toBeGreaterThan(0);
    expect(markPart.fileSizeBytes).toBeGreaterThan(0);

    hotStore.commitFlushWithManifest(
      manifestStore.dbPath,
      [barPart, fundingPart, markPart],
      hotBars.map((r) => r.rowId),
      hotDerivs.map((r) => r.rowId),
    );

    // Simulate a legacy row whose file_size_bytes is NULL (must still be summed via unknownSizeFilePaths)
    const mfDb = new DatabaseSync(manifestStore.dbPath);
    mfDb
      .prepare("UPDATE cold_partitions SET file_size_bytes = NULL WHERE partition_id = ?")
      .run(markPart.partitionId);
    mfDb.close();

    const summary = manifestStore.getCoverageSummary(validInst.instrumentId);
    expect(summary.knownBytesOnDisk).toBe((barPart.fileSizeBytes ?? 0) + (fundingPart.fileSizeBytes ?? 0));
    expect(summary.unknownSizeFilePaths).toEqual([markPart.filePath]);

    const pit = await coldStore.queryPit(
      {
        instrumentId: validInst.instrumentId,
        timeframe: "1m",
        cutoffTs: t1 + 120_000,
        limitBars: 10,
        includeDerivatives: true,
      },
      validInst,
      [barPart],
      [fundingPart, markPart],
      [],
      [],
    );
    expect(pit.bars).toHaveLength(2);
    expect(pit.bars[0]!.quoteVolume).toBe("1111177.1535");
    expect(pit.bars[1]!.quoteVolume).toBeUndefined();
    expect(pit.derivatives.find((d) => d.kind === "funding_rate")?.value).toBe("0.00012345");
    expect(pit.derivatives.find((d) => d.kind === "mark_price")?.value).toBe("90012.7");

    coldStore.close();
    manifestStore.close();
    hotStore.close();
  });

  // Scale: medium | Kind: regression | Provenance: partition-pruning-pit-and-streaming-coverage
  it("preserves exact bitemporal PIT bars, ASOF carry-forward anchors, beforeTs scroll, and streaming bar gap coverage across >10 partitions", async () => {
    const dataDir = makeTempDataDir();
    const hotStore = new HotStore(dataDir);
    const manifestStore = new ManifestStore(dataDir);
    const coldStore = new ColdStore(dataDir);

    const validInst = {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      venue: "binance",
      symbol: "BTC/USDT:USDT",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      contractType: "perpetual" as const,
      priceTick: assertDecimalStr("0.1"),
      qtyStep: assertDecimalStr("0.001"),
      priceScale: 1,
      qtyScale: 3,
      active: true,
    };

    const hMs = 3_600_000;
    const barPartitions = [];
    const derivPartitions = [];

    // Create 12 monthly bar partitions (months 0..11 of 2024), 4 hourly bars per month,
    // leaving an intentional 1-hour interior gap in month 5 (bar index 2 skipped).
    for (let m = 0; m < 12; m += 1) {
      const monthKey = `2024-${String(m + 1).padStart(2, "0")}`;
      const baseTs = Date.UTC(2024, m, 1, 0, 0, 0);
      const monthBars: BarRecord[] = [];
      for (let b = 0; b < 4; b += 1) {
        if (m === 5 && b === 2) continue; // intentional gap at baseTs + 2*hMs
        const tsEvent = baseTs + b * hMs;
        monthBars.push(
          makeBar({
            instrumentId: validInst.instrumentId,
            timeframe: "1h",
            tsEvent,
            tsAvailable: tsEvent + hMs,
            close: assertDecimalStr(String(40_000 + m * 100 + b)),
          }),
        );
      }
      hotStore.appendBarsBatch(monthBars);
      const hotRows = hotStore.readAllBarsForFlush();
      const bPart = await coldStore.exportBarsPartition(
        validInst,
        "1h",
        monthKey,
        hotRows,
        baseTs + 10 * hMs,
      );
      barPartitions.push(bPart);

      // Export an older pre-window ASOF carry-forward funding_rate in month 2 (and another in month 11)
      // plus monthly mark_price across all 12 months.
      const derivRowsInput: DerivativeRecord[] = [
        makeDeriv({
          instrumentId: validInst.instrumentId,
          kind: "mark_price",
          granularity: "1h",
          tsEvent: baseTs,
          tsAvailable: baseTs + hMs,
          value: String(40_000 + m * 100),
        }),
      ];
      if (m === 2 || m === 11) {
        derivRowsInput.push(
          makeDeriv({
            instrumentId: validInst.instrumentId,
            kind: "funding_rate",
            granularity: "settlement",
            tsEvent: baseTs,
            tsAvailable: baseTs + hMs,
            value: m === 2 ? "0.00025" : "0.0005",
          }),
        );
      }
      hotStore.appendDerivativesBatch(derivRowsInput);
      const hotDerivs = hotStore.readAllDerivativesForFlush();
      const markRows = hotDerivs.filter((r) => r.record.kind === "mark_price");
      const fundingRows = hotDerivs.filter((r) => r.record.kind === "funding_rate");
      const createdParts = [];
      const markPart = await coldStore.exportDerivativesPartition(
        validInst,
        "mark_price",
        monthKey,
        markRows,
        baseTs + 10 * hMs,
        "1h",
      );
      createdParts.push(markPart);
      derivPartitions.push(markPart);
      if (fundingRows.length > 0) {
        const fPart = await coldStore.exportDerivativesPartition(
          validInst,
          "funding_rate",
          monthKey,
          fundingRows,
          baseTs + 10 * hMs,
          "settlement",
        );
        createdParts.push(fPart);
        derivPartitions.push(fPart);
      }
      hotStore.commitFlushWithManifest(
        manifestStore.dbPath,
        [bPart, ...createdParts],
        hotRows.map((r) => r.rowId),
        hotDerivs.map((r) => r.rowId),
      );
    }

    // Add an overlapping bitemporal revision in month 11 with a later tsAvailable
    const decBase = Date.UTC(2024, 11, 1, 0, 0, 0);
    const revAvailableTs = decBase + 20 * hMs;
    hotStore.appendBarsBatch([
      makeBar({
        instrumentId: validInst.instrumentId,
        timeframe: "1h",
        tsEvent: decBase + 3 * hMs,
        tsAvailable: revAvailableTs,
        close: assertDecimalStr("99999.9"),
      }),
    ]);
    const revHot = hotStore.readAllBarsForFlush();
    const revPart = await coldStore.exportBarsPartition(
      validInst,
      "1h",
      "2024-12",
      revHot,
      revAvailableTs,
    );
    hotStore.commitFlushWithManifest(
      manifestStore.dbPath,
      [revPart],
      revHot.map((r) => r.rowId),
      [],
    );
    barPartitions.push(revPart);

    // 1) Tail query before revision (cutoff = decBase + 4*hMs) must ignore revPart and still get Dec bars + Dec funding_rate
    const beforeRev = await coldStore.queryPit(
      {
        instrumentId: validInst.instrumentId,
        timeframe: "1h",
        cutoffTs: decBase + 4 * hMs,
        limitBars: 4,
        includeDerivatives: true,
      },
      validInst,
      barPartitions.filter((p) => p.minTsAvailable <= decBase + 4 * hMs),
      derivPartitions.filter((p) => p.minTsAvailable <= decBase + 4 * hMs),
      [],
      [],
    );
    expect(beforeRev.bars).toHaveLength(4);
    expect(beforeRev.bars[3]!.close).toBe("41103");
    expect(beforeRev.derivatives.find((d) => d.kind === "funding_rate")?.value).toBe("0.0005");

    // 2) Tail query after revision sees "99999.9"
    const afterRev = await coldStore.queryPit(
      {
        instrumentId: validInst.instrumentId,
        timeframe: "1h",
        cutoffTs: revAvailableTs,
        limitBars: 4,
        includeDerivatives: true,
      },
      validInst,
      barPartitions,
      derivPartitions,
      [],
      [],
    );
    expect(afterRev.bars[3]!.close).toBe("99999.9");

    // 3) Scrolled-back beforeTs query in month 8 (Sep 2024) must trigger tail fallback & carry forward month 2 funding_rate (0.00025)!
    const sepCutoff = Date.UTC(2024, 8, 1, 2, 0, 0);
    const sepView = await coldStore.queryPit(
      {
        instrumentId: validInst.instrumentId,
        timeframe: "1h",
        cutoffTs: revAvailableTs,
        beforeTs: sepCutoff,
        maxEventTs: sepCutoff - hMs,
        limitBars: 6,
        includeDerivatives: true,
      },
      validInst,
      barPartitions,
      derivPartitions,
      [],
      [],
    );
    expect(sepView.bars).toHaveLength(6);
    expect(sepView.bars[5]!.tsEvent).toBe(Date.UTC(2024, 8, 1, 1, 0, 0));
    expect(sepView.derivatives.find((d) => d.kind === "funding_rate")?.value).toBe("0.00025");

    // 4) summarizeBarTimeframeCoverage detects the month-5 interior gap across 13 cold partitions + 1 hot bar
    const jan2025 = Date.UTC(2025, 0, 1, 0, 0, 0);
    hotStore.appendBarsBatch([
      makeBar({
        instrumentId: validInst.instrumentId,
        timeframe: "1h",
        tsEvent: jan2025,
        tsAvailable: jan2025 + hMs,
        close: assertDecimalStr("50000"),
      }),
    ]);
    const cov = await coldStore.summarizeBarTimeframeCoverage(
      validInst.instrumentId,
      "1h",
      barPartitions,
      hotStore.readBarTsEvents(validInst.instrumentId, "1h"),
    );
    expect(cov?.barCount).toBe(12 * 4 - 1 + 1);
    const junBase = Date.UTC(2024, 5, 1, 0, 0, 0);
    expect(cov?.gapWindows).toContainEqual({
      startTs: junBase + 2 * hMs,
      endTs: junBase + 2 * hMs,
    });

    coldStore.close();
    manifestStore.close();
    hotStore.close();
  });

  it("prunes superseded derivative partitions before DuckDB read_parquet and caps coarse-timeframe snapshots to O(bars)", async () => {
    const dataDir = makeTempDataDir();
    const hotStore = new HotStore(dataDir);
    const manifestStore = new ManifestStore(dataDir);
    const coldStore = new ColdStore(dataDir);

    const dayMs = 86_400_000;
    const fiveMinMs = 300_000;
    const tDay0 = Date.UTC(2025, 0, 1, 0, 0, 0);
    const tDay1 = tDay0 + dayMs;
    const cutoff = tDay1 + dayMs;

    const validInst = {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      venue: "binance",
      symbol: "BTC/USDT:USDT",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      contractType: "perpetual" as const,
      priceTick: assertDecimalStr("0.1"),
      qtyStep: assertDecimalStr("0.001"),
      priceScale: 1,
      qtyScale: 3,
      active: true,
    };

    hotStore.appendBarsBatch([
      makeBar({
        instrumentId: validInst.instrumentId,
        timeframe: "1d",
        tsEvent: tDay0,
        tsAvailable: tDay0 + dayMs,
      }),
      makeBar({
        instrumentId: validInst.instrumentId,
        timeframe: "1d",
        tsEvent: tDay1,
        tsAvailable: tDay1 + dayMs,
      }),
    ]);
    const hotBars = hotStore.readAllBarsForFlush();
    const barPart = await coldStore.exportBarsPartition(validInst, "1d", "2025-01", hotBars, cutoff);

    // Seed 5m open_interest_value across both days (24 points in day0, 24 points in day1)
    // and exact 1d open_interest_value for day1 (and a future-cutoff exact 1d partition for day0)
    const derivs5mDay0: DerivativeRecord[] = [];
    const derivs5mDay1: DerivativeRecord[] = [];
    for (let i = 0; i < 24; i += 1) {
      const ts0 = tDay0 + i * fiveMinMs * 12;
      derivs5mDay0.push(
        makeDeriv({
          instrumentId: validInst.instrumentId,
          kind: "open_interest_value",
          granularity: "5m",
          tsEvent: ts0,
          tsAvailable: ts0 + fiveMinMs,
          value: String(1000 + i),
        }),
      );
      const ts1 = tDay1 + i * fiveMinMs * 12;
      derivs5mDay1.push(
        makeDeriv({
          instrumentId: validInst.instrumentId,
          kind: "open_interest_value",
          granularity: "5m",
          tsEvent: ts1,
          tsAvailable: ts1 + fiveMinMs,
          value: String(2000 + i),
        }),
      );
    }

    hotStore.appendDerivativesBatch(derivs5mDay0);
    const h5m0 = hotStore.readAllDerivativesForFlush();
    const part5mDay0 = await coldStore.exportDerivativesPartition(
      validInst,
      "open_interest_value",
      "2025-01",
      h5m0,
      tDay0 + dayMs,
      "5m",
    );
    hotStore.commitFlushWithManifest(
      manifestStore.dbPath,
      [barPart, part5mDay0],
      hotBars.map((r) => r.rowId),
      h5m0.map((r) => r.rowId),
    );

    hotStore.appendDerivativesBatch(derivs5mDay1);
    const h5m1 = hotStore.readAllDerivativesForFlush();
    const part5mDay1 = await coldStore.exportDerivativesPartition(
      validInst,
      "open_interest_value",
      "2025-01",
      h5m1,
      tDay1 + dayMs,
      "5m",
    );
    hotStore.commitFlushWithManifest(manifestStore.dbPath, [part5mDay1], [], h5m1.map((r) => r.rowId));

    hotStore.appendDerivativesBatch([
      makeDeriv({
        instrumentId: validInst.instrumentId,
        kind: "open_interest_value",
        granularity: "1d",
        tsEvent: tDay1,
        tsAvailable: tDay1 + dayMs,
        value: "9999",
      }),
    ]);
    const h1d1 = hotStore.readAllDerivativesForFlush();
    const part1dDay1 = await coldStore.exportDerivativesPartition(
      validInst,
      "open_interest_value",
      "2025-01",
      h1d1,
      tDay1 + dayMs,
      "1d",
    );
    hotStore.commitFlushWithManifest(manifestStore.dbPath, [part1dDay1], [], h1d1.map((r) => r.rowId));

    // Exact 1d partition for day0 available AFTER cutoff -> must NOT prune day0 5m fallback at cutoff!
    hotStore.appendDerivativesBatch([
      makeDeriv({
        instrumentId: validInst.instrumentId,
        kind: "open_interest_value",
        granularity: "1d",
        tsEvent: tDay0,
        tsAvailable: cutoff + 60_000,
        value: "8888",
      }),
    ]);
    const h1d0Future = hotStore.readAllDerivativesForFlush();
    const part1dDay0Future = await coldStore.exportDerivativesPartition(
      validInst,
      "open_interest_value",
      "2025-01",
      h1d0Future,
      cutoff + 60_000,
      "1d",
    );
    hotStore.commitFlushWithManifest(manifestStore.dbPath, [part1dDay0Future], [], h1d0Future.map((r) => r.rowId));

    const allParts = [part5mDay0, part5mDay1, part1dDay1, part1dDay0Future];
    const selected = selectDerivativePartitionsForQuery(allParts, "1d", tDay0 - dayMs, cutoff, cutoff);
    expect(selected.inWindowPartitions.map((p) => p.partitionId)).not.toContain(part5mDay1.partitionId);
    expect(selected.inWindowPartitions.map((p) => p.partitionId)).toContain(part5mDay0.partitionId);

    const pit = await coldStore.queryPit(
      {
        instrumentId: validInst.instrumentId,
        timeframe: "1d",
        cutoffTs: cutoff,
        limitBars: 10,
        includeDerivatives: true,
      },
      validInst,
      [barPart],
      allParts,
      [],
      [],
    );
    const oi = pit.derivatives.filter((d) => d.kind === "open_interest_value");
    expect(oi).toHaveLength(2);
    expect(oi[0]).toMatchObject({ granularity: "5m", value: "1023" });
    expect(oi[1]).toMatchObject({ granularity: "1d", value: "9999" });

    coldStore.close();
    manifestStore.close();
    hotStore.close();
  });

  it("compacts fragmented cold partitions while preserving all bitemporal revisions and PIT outputs", async () => {
    const dataDir = makeTempDataDir();
    const hMs = 3_600_000;
    const baseTs = Date.UTC(2025, 2, 1, 0, 0, 0);
    const instrumentId = "BINANCE:BTC-USDT-PERP";
    const foundation = new TalariaDataFoundation({ dataDir, flushThreshold: 100 });

    // Create 6 separate cold partitions in 2025-03 (below auto-compaction threshold 8, including a bitemporal revision on bar 2)
    for (let i = 0; i < 5; i += 1) {
      const tsEvent = baseTs + i * hMs;
      await foundation.ingestBar(
        makeBar({
          instrumentId,
          timeframe: "1h",
          tsEvent,
          tsAvailable: tsEvent + hMs,
          close: assertDecimalStr(String(80_000 + i)),
        }),
      );
      await foundation.ingestDerivative(
        makeDeriv({
          instrumentId,
          kind: "mark_price",
          granularity: "1h",
          tsEvent,
          tsAvailable: tsEvent + hMs,
          value: String(80_000 + i),
        }),
      );
      await foundation.flushColdStore();
    }

    // 6th flush: late revision for bar 2 at a later tsAvailable
    const revTsAvailable = baseTs + 20 * hMs;
    await foundation.ingestBar(
      makeBar({
        instrumentId,
        timeframe: "1h",
        tsEvent: baseTs + 2 * hMs,
        tsAvailable: revTsAvailable,
        close: assertDecimalStr("89999.5"),
        revision: 2,
      }),
    );
    await foundation.flushColdStore();

    const partsBefore = foundation.getManifestPartitions();
    const barPartsBefore = partsBefore.filter((p) => p.dataKind === "bars");
    expect(barPartsBefore).toHaveLength(6);

    const viewEarlyBefore = await foundation.queryPit({
      instrumentId,
      timeframe: "1h",
      cutoffTs: baseTs + 10 * hMs,
      limitBars: 20,
      includeDerivatives: true,
    });
    const viewLateBefore = await foundation.queryPit({
      instrumentId,
      timeframe: "1h",
      cutoffTs: revTsAvailable,
      limitBars: 20,
      includeDerivatives: true,
    });
    expect(viewEarlyBefore.bars[2]?.close).toBe("80002");
    expect(viewLateBefore.bars[2]?.close).toBe("89999.5");

    const compactRes = await foundation.compactColdPartitions({ minPartitions: 5 });
    expect(compactRes.bucketsCompacted).toBe(2);
    expect(compactRes.partitionsRemoved).toBe(9);

    const partsAfter = foundation.getManifestPartitions();
    expect(partsAfter.filter((p) => p.dataKind === "bars")).toHaveLength(1);
    expect(partsAfter.filter((p) => p.dataKind === "derivatives")).toHaveLength(1);

    // Old files should be unlinked from disk
    for (const oldPart of barPartsBefore) {
      expect(existsSync(path.join(dataDir, oldPart.filePath))).toBe(false);
    }

    const viewEarlyAfter = await foundation.queryPit({
      instrumentId,
      timeframe: "1h",
      cutoffTs: baseTs + 10 * hMs,
      limitBars: 20,
      includeDerivatives: true,
    });
    const viewLateAfter = await foundation.queryPit({
      instrumentId,
      timeframe: "1h",
      cutoffTs: revTsAvailable,
      limitBars: 20,
      includeDerivatives: true,
    });

    expect(viewEarlyAfter.bars).toEqual(viewEarlyBefore.bars);
    expect(viewEarlyAfter.derivatives).toEqual(viewEarlyBefore.derivatives);
    expect(viewLateAfter.bars).toEqual(viewLateBefore.bars);
    expect(viewLateAfter.derivatives).toEqual(viewLateBefore.derivatives);

    await foundation.close();
  });

  // Provenance: Ticket 04 (P2 Cold Parquet Compaction Tuning) | Scale: medium | Kind: spec
  it("compacts 4-7 partition buckets automatically on startup ordered by fragmentation, preserving EvidenceSnapshot SHA-256 and ZSTD Parquet", async () => {
    const dataDir = makeTempDataDir();
    const hMs = 3_600_000;
    const h4Ms = 4 * hMs;
    const d1Ms = 24 * hMs;
    const baseTs = Date.UTC(2025, 4, 1, 0, 0, 0);
    const instrumentId = "BINANCE:BTC-USDT-PERP";

    // Seed fragmented monthly buckets with 4, 5, and 7 small Parquet files (all < old threshold 8)
    // Use a large delay so seeding completes before background compaction runs, then close and reopen.
    const seeder = new TalariaDataFoundation({
      dataDir,
      flushThreshold: 100,
      autoCompactionDelayMs: 60_000,
    });

    const ingestAndFlushCount = async (
      tf: "1h" | "4h" | "1d",
      stepMs: number,
      count: number,
      baseClose: number,
    ) => {
      for (let i = 0; i < count; i += 1) {
        const tsEvent = baseTs + i * stepMs;
        await seeder.ingestBar(
          makeBar({
            instrumentId,
            timeframe: tf,
            tsEvent,
            tsAvailable: tsEvent + stepMs,
            close: assertDecimalStr(String(baseClose + i)),
          }),
        );
        await seeder.flushColdStore();
      }
    };

    await ingestAndFlushCount("1h", hMs, 7, 90_000);
    await ingestAndFlushCount("4h", h4Ms, 5, 91_000);
    // Include a bitemporal revision in the 4-partition 1d bucket
    await ingestAndFlushCount("1d", d1Ms, 3, 92_000);
    const revTsAvailable = baseTs + 10 * d1Ms;
    await seeder.ingestBar(
      makeBar({
        instrumentId,
        timeframe: "1d",
        tsEvent: baseTs + d1Ms,
        tsAvailable: revTsAvailable,
        close: assertDecimalStr("99999.5"),
        revision: 2,
      }),
    );
    await seeder.flushColdStore();

    expect(seeder.getManifestPartitions()).toHaveLength(16);

    const earlySnapCutoff = baseTs + 4 * d1Ms;
    const earlySnapBefore = await seeder.freezeEvidenceSnapshot(
      {
        instrumentId,
        timeframe: "1d",
        cutoffTs: earlySnapCutoff,
        limitBars: 20,
        includeDerivatives: false,
      },
      "RESEARCH_AUDIT",
    );
    const lateSnapBefore = await seeder.freezeEvidenceSnapshot(
      {
        instrumentId,
        timeframe: "1d",
        cutoffTs: revTsAvailable,
        limitBars: 20,
        includeDerivatives: false,
      },
      "RESEARCH_AUDIT",
    );
    await seeder.close();

    // Verify ManifestStore default threshold=4 and descending partitionCount order [7, 5, 4]
    const manifestCheck = new ManifestStore(dataDir, { readOnly: true });
    const buckets = manifestCheck.listCompactableBuckets();
    expect(buckets.map((b) => [b.subKey, b.partitionCount])).toEqual([
      ["1h", 7],
      ["4h", 5],
      ["1d", 4],
    ]);
    manifestCheck.close();

    // Reopen writable with short autoCompactionDelayMs: startup schedules background compaction non-blockingly
    const foundation = new TalariaDataFoundation({
      dataDir,
      flushThreshold: 100,
      autoCompactionDelayMs: 15,
    });
    // Constructor must return immediately before background compaction runs
    expect(foundation.getManifestPartitions()).toHaveLength(16);

    for (let i = 0; i < 80 && foundation.getManifestPartitions().length > 3; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const partsAfter = foundation.getManifestPartitions();
    expect(partsAfter).toHaveLength(3);
    expect(partsAfter.map((p) => p.subKey).sort()).toEqual(["1d", "1h", "4h"]);

    // Verify compacted Parquet uses ZSTD compression and preserves bitemporal rows ordered by ts_event
    const part1d = partsAfter.find((p) => p.subKey === "1d")!;
    expect(part1d.rowCount).toBe(4);
    const duck = await DuckDBInstance.create(":memory:");
    const conn = await duck.connect();
    const metaRes = await conn.run(
      `SELECT compression FROM parquet_metadata('${path.join(dataDir, part1d.filePath).replace(/'/g, "''")}')`,
    );
    const metaRows = await metaRes.getRowObjectsJS();
    expect(metaRows.length).toBeGreaterThan(0);
    expect(metaRows.every((r) => String(r.compression).toUpperCase().includes("ZSTD"))).toBe(true);
    conn.closeSync();
    duck.closeSync();

    // Existing snapshots remain verifiable and newly frozen snapshots have identical SHA-256 & view
    const verifiedEarly = await foundation.getEvidenceSnapshot(earlySnapBefore.snapshotId);
    expect(verifiedEarly?.sha256).toBe(earlySnapBefore.sha256);
    const earlySnapAfter = await foundation.freezeEvidenceSnapshot(
      {
        instrumentId,
        timeframe: "1d",
        cutoffTs: earlySnapCutoff,
        limitBars: 20,
        includeDerivatives: false,
      },
      "RESEARCH_AUDIT",
    );
    const lateSnapAfter = await foundation.freezeEvidenceSnapshot(
      {
        instrumentId,
        timeframe: "1d",
        cutoffTs: revTsAvailable,
        limitBars: 20,
        includeDerivatives: false,
      },
      "RESEARCH_AUDIT",
    );
    expect(earlySnapAfter.sha256).toBe(earlySnapBefore.sha256);
    expect(lateSnapAfter.sha256).toBe(lateSnapBefore.sha256);
    expect(earlySnapAfter.view?.bars[1]?.close).toBe("92001");
    expect(lateSnapAfter.view?.bars[1]?.close).toBe("99999.5");

    await foundation.close();
  });

  // Provenance: Ticket 04 (Concurrent Cold Query & Deferred Unlink + Safe Close) | Scale: medium | Kind: regression
  it("defers unlinking old Parquet files while an active cold query is running and closes cleanly on pending compaction", async () => {
    const dataDir = makeTempDataDir();
    const hMs = 3_600_000;
    const baseTs = Date.UTC(2025, 5, 1, 0, 0, 0);
    const instrumentId = "BINANCE:BTC-USDT-PERP";

    const foundation = new TalariaDataFoundation({
      dataDir,
      flushThreshold: 100,
      autoCompactionDelayMs: 60_000,
    });

    for (let i = 0; i < 4; i += 1) {
      const tsEvent = baseTs + i * hMs;
      await foundation.ingestBar(
        makeBar({
          instrumentId,
          timeframe: "1h",
          tsEvent,
          tsAvailable: tsEvent + hMs,
          close: assertDecimalStr(String(95_000 + i)),
        }),
      );
      await foundation.flushColdStore();
    }

    const oldPartitions = foundation.getManifestPartitions();
    expect(oldPartitions).toHaveLength(4);

    // Hold an active cold query open by intercepting coldStore.queryPit inside readPitView
    const coldStoreInternal = (foundation as unknown as { coldStore: ColdStore }).coldStore;
    const origColdQuery = coldStoreInternal.queryPit.bind(coldStoreInternal);
    let signalColdQueryEntered!: () => void;
    const coldQueryEntered = new Promise<void>((resolve) => {
      signalColdQueryEntered = resolve;
    });
    let releaseColdQuery!: () => void;
    const coldQueryGate = new Promise<void>((resolve) => {
      releaseColdQuery = resolve;
    });
    let interceptedOnce = false;
    coldStoreInternal.queryPit = async (...args) => {
      if (!interceptedOnce) {
        interceptedOnce = true;
        signalColdQueryEntered();
        await coldQueryGate;
      }
      return origColdQuery(...args);
    };

    const coldQueryPromise = foundation.queryPit({
      instrumentId,
      timeframe: "1h",
      cutoffTs: baseTs + 10 * hMs,
      limitBars: 10,
      includeDerivatives: false,
    });
    await coldQueryEntered;

    // Run compaction while activeColdQueryCount > 0
    const compactRes = await foundation.compactColdPartitions();
    expect(compactRes).toEqual({ bucketsCompacted: 1, partitionsRemoved: 3 });

    // Old Parquet files must NOT be unlinked while the active cold query is still reading
    for (const oldPart of oldPartitions) {
      expect(existsSync(path.join(dataDir, oldPart.filePath))).toBe(true);
    }

    // Release the active cold query -> finally drains pendingUnlinkPaths
    releaseColdQuery();
    const coldView = await coldQueryPromise;
    expect(coldView.bars).toHaveLength(4);
    for (const oldPart of oldPartitions) {
      expect(existsSync(path.join(dataDir, oldPart.filePath))).toBe(false);
    }

    await foundation.close();

    // Reopen with short autoCompactionDelayMs after creating another 4-part bucket and close immediately
    const foundation2 = new TalariaDataFoundation({
      dataDir,
      flushThreshold: 100,
      autoCompactionDelayMs: 5,
    });
    await foundation2.close();
  });

  it("preserves sourceTsAvailable across hot SQLite, cold Parquet, compaction, and filters retired manifest data_kinds", async () => {
    const dataDir = makeTempDataDir();
    const t0 = 1_700_000_000_000;
    const hMs = 3_600_000;
    const hubAvail = t0 + hMs + 500;
    const localAvail = t0 + hMs + 12_000;

    const foundation = new TalariaDataFoundation({
      dataDir,
      flushThreshold: 100,
      now: () => localAvail,
    });

    await foundation.ingestBar({
      ...makeBar({
        timeframe: "1h",
        tsEvent: t0,
        tsAvailable: localAvail,
        sourceTsAvailable: hubAvail,
        close: assertDecimalStr("50123.5"),
      }),
    });
    await foundation.ingestDerivative({
      ...makeDeriv({
        kind: "funding_rate",
        tsEvent: t0,
        tsAvailable: localAvail,
        sourceTsAvailable: hubAvail,
        value: "0.000125",
      }),
    });

    // Hot read preserves sourceTsAvailable
    const hotView = await foundation.queryPit({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1h",
      cutoffTs: localAvail + 1_000,
      limitBars: 10,
      includeDerivatives: true,
    });
    expect(hotView.bars[0]?.tsAvailable).toBe(localAvail);
    expect(hotView.bars[0]?.sourceTsAvailable).toBe(hubAvail);
    expect(hotView.derivatives[0]?.tsAvailable).toBe(localAvail);
    expect(hotView.derivatives[0]?.sourceTsAvailable).toBe(hubAvail);

    // Flush to cold Parquet and verify round-trip preserves sourceTsAvailable
    await foundation.flushColdStore();
    const coldView = await foundation.queryPit({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1h",
      cutoffTs: localAvail + 1_000,
      limitBars: 10,
      includeDerivatives: true,
    });
    expect(coldView.bars[0]?.tsAvailable).toBe(localAvail);
    expect(coldView.bars[0]?.sourceTsAvailable).toBe(hubAvail);
    expect(coldView.derivatives[0]?.tsAvailable).toBe(localAvail);
    expect(coldView.derivatives[0]?.sourceTsAvailable).toBe(hubAvail);

    await foundation.close();

    // Inject retired microstructure rows into data_manifest.sqlite and confirm ManifestStore filters them out
    const manifestDb = new DatabaseSync(path.join(dataDir, "data_manifest.sqlite"));
    manifestDb
      .prepare(
        `
        INSERT INTO cold_partitions (
          partition_id, data_kind, venue, instrument_id, sub_key, month_key,
          file_path, row_count, min_ts_event, max_ts_event,
          min_ts_available, max_ts_available, sha256, file_size_bytes, created_ts, active
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
      `,
      )
      .run(
        "legacy-liq-1",
        "liquidations",
        "binance",
        "LEGACY:RETIRED-PERP",
        "all",
        "2023-11",
        "cold/legacy/liq.parquet",
        5,
        t0,
        t0,
        t0,
        t0,
        "0".repeat(64),
        4096,
        t0,
      );
    manifestDb
      .prepare(
        `
        INSERT INTO cold_partitions (
          partition_id, data_kind, venue, instrument_id, sub_key, month_key,
          file_path, row_count, min_ts_event, max_ts_event,
          min_ts_available, max_ts_available, sha256, file_size_bytes, created_ts, active
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
      `,
      )
      .run(
        "legacy-ob-1",
        "orderbook_summaries",
        "binance",
        "BTC-USDT-PERP",
        "l2",
        "2023-11",
        "cold/legacy/ob.parquet",
        5,
        t0,
        t0,
        t0,
        t0,
        "1".repeat(64),
        null,
        t0,
      );
    manifestDb.close();

    const manifestStore = new ManifestStore(dataDir);
    const activeParts = manifestStore.listActivePartitions();
    expect(activeParts.every((p) => p.dataKind === "bars" || p.dataKind === "derivatives")).toBe(
      true,
    );
    expect(manifestStore.listStoredInstrumentIds()).toEqual(["BTC-USDT-PERP"]);
    const coverage = manifestStore.getCoverageSummary("BTC-USDT-PERP");
    expect(coverage.filePaths.some((fp) => fp.includes("ob.parquet"))).toBe(false);
    expect(coverage.unknownSizeFilePaths.some((fp) => fp.includes("ob.parquet"))).toBe(false);
    manifestStore.close();
  });
});
