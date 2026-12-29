/**
 * Spec tests for the single EvidenceSnapshot path (`freezeEvidenceSnapshot` & `getEvidenceSnapshot`).
 * Provenance: Ticket 02, GLOSSARY.md, docs/architecture.md §4.1, ADR-0003.
 * Scale: medium | Kind: spec
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { assertDecimalStr } from "@talaria/types";
import { SnapshotStore, TalariaDataFoundation } from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDataDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-df-snap-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("EvidenceSnapshot single freeze & integrity verification (Seam 5)", () => {
  it("freezes immutable Parquet snapshot from queryPit and verifies readback", async () => {
    const dataDir = makeTempDataDir();
    const t0 = 1_700_000_000_000;
    const t1 = 1_700_000_900_000;
    const cutoff = t1 + 900_000;

    const foundation = new TalariaDataFoundation({
      dataDir,
      now: () => cutoff + 1_000,
    });

    await foundation.ingestBar({
      instrumentId: "ETH-USDT-PERP",
      timeframe: "15m",
      tsEvent: t0,
      tsAvailable: t0 + 900_000,
      open: assertDecimalStr("2000.12"),
      high: assertDecimalStr("2010.55"),
      low: assertDecimalStr("1995.01"),
      close: assertDecimalStr("2005.34"),
      volume: assertDecimalStr("150.25"),
      quoteVolume: assertDecimalStr("301254.125"),
      isClosed: true,
    });
    await foundation.ingestBar({
      instrumentId: "ETH-USDT-PERP",
      timeframe: "15m",
      tsEvent: t1,
      tsAvailable: cutoff,
      open: assertDecimalStr("2005.34"),
      high: assertDecimalStr("2020.00"),
      low: assertDecimalStr("2004.10"),
      close: assertDecimalStr("2018.75"),
      volume: assertDecimalStr("220.5"),
      isClosed: true,
    });
    await foundation.ingestDerivative({
      instrumentId: "ETH-USDT-PERP",
      kind: "funding_rate",
      tsEvent: t0,
      tsAvailable: t0 + 5_000,
      value: assertDecimalStr("0.000125"),
      nextFundingTs: t0 + 28_800_000,
    });

    const queryOptions = {
      instrumentId: "ETH-USDT-PERP",
      timeframe: "15m" as const,
      cutoffTs: cutoff,
      limitBars: 10,
      includeDerivatives: true,
    };

    const expectedView = await foundation.queryPit(queryOptions);
    const frozen = await foundation.freezeEvidenceSnapshot(queryOptions, "ALERT_TRIGGER");

    expect(frozen.instrumentId).toBe("ETH-USDT-PERP");
    expect(frozen.reason).toBe("ALERT_TRIGGER");
    expect(frozen.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(frozen.barCount).toBe(2);
    expect(frozen.derivativeCount).toBe(1);
    expect(frozen.parquetPath).toBeDefined();
    expect(existsSync(frozen.parquetPath!)).toBe(true);
    expect(frozen.view).toEqual(expectedView);

    const loaded = await foundation.getEvidenceSnapshot(frozen.snapshotId);
    expect(loaded).not.toBeNull();
    expect(loaded?.sha256).toBe(frozen.sha256);
    expect(loaded?.view).toEqual(expectedView);

    expect(await foundation.getEvidenceSnapshot("non-existent-snap")).toBeNull();

    await foundation.close();
  });

  it("detects Parquet corruption or deletion on getEvidenceSnapshot readback", async () => {
    const dataDir = makeTempDataDir();
    const t0 = 1_700_000_000_000;
    const cutoff = t0 + 900_000;

    const foundation = new TalariaDataFoundation({
      dataDir,
      now: () => cutoff + 500,
    });

    await foundation.ingestBar({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      tsEvent: t0,
      tsAvailable: cutoff,
      open: assertDecimalStr("50000"),
      high: assertDecimalStr("50100"),
      low: assertDecimalStr("49900"),
      close: assertDecimalStr("50050.5"),
      volume: assertDecimalStr("10.5"),
      isClosed: true,
    });

    const frozen = await foundation.freezeEvidenceSnapshot(
      {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "15m",
        cutoffTs: cutoff,
        limitBars: 5,
        includeDerivatives: false,
      },
      "AGENT_PROPOSAL",
    );

    // Corrupt Parquet file
    const originalBytes = readFileSync(frozen.parquetPath!);
    const corrupted = Buffer.from(originalBytes);
    corrupted[0] = (corrupted[0]! + 1) % 256;
    writeFileSync(frozen.parquetPath!, corrupted);

    await expect(foundation.getEvidenceSnapshot(frozen.snapshotId)).rejects.toThrow(
      /integrity mismatch/i,
    );

    // Delete Parquet file
    unlinkSync(frozen.parquetPath!);
    await expect(foundation.getEvidenceSnapshot(frozen.snapshotId)).rejects.toThrow(
      /Parquet file missing/i,
    );

    await foundation.close();
  });

  // Scale: medium | Kind: regression | Provenance: P1-2-consistent-decimal-scale
  it("produces byte-for-byte identical >6-decimal quoteVolume across hot fast-path, DuckDB hot+derivs, cold flush, and snapshot round-trip", async () => {
    const dataDir = makeTempDataDir();
    const t0 = 1_700_000_000_000;
    const cutoff = t0 + 900_000;

    const foundation = new TalariaDataFoundation({
      dataDir,
      flushThreshold: 1_000,
      now: () => cutoff + 1_000,
    });

    await foundation.ingestBar({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      tsEvent: t0,
      tsAvailable: cutoff,
      open: assertDecimalStr("50000.1"),
      high: assertDecimalStr("50100.2"),
      low: assertDecimalStr("49950.3"),
      close: assertDecimalStr("50080.4"),
      volume: assertDecimalStr("12.345"),
      quoteVolume: assertDecimalStr("618242.12345678"),
      takerBuyVolume: assertDecimalStr("6.123"),
      takerBuyQuoteVolume: assertDecimalStr("306641.87654321"),
      isClosed: true,
    });
    await foundation.ingestDerivative({
      instrumentId: "BTC-USDT-PERP",
      kind: "funding_rate",
      tsEvent: t0,
      tsAvailable: t0 + 5_000,
      value: assertDecimalStr("0.000125"),
    });

    const baseOpts = {
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m" as const,
      cutoffTs: cutoff,
      limitBars: 10,
    };

    // 1. Hot-only fast-path
    const hotFastView = await foundation.queryPit({
      ...baseOpts,
      includeDerivatives: false,
    });
    // 2. Derivatives-included DuckDB query (pre-flush)
    const hotDuckView = await foundation.queryPit({
      ...baseOpts,
      includeDerivatives: true,
    });

    expect(hotFastView.bars).toEqual(hotDuckView.bars);
    expect(hotFastView.bars[0]?.quoteVolume).toBe("618242.12345678");
    expect(hotFastView.bars[0]?.takerBuyQuoteVolume).toBe("306641.87654321");

    // 3. Freeze & getVerified from hot path -> zero SHA-256 mismatch
    const frozenHot = await foundation.freezeEvidenceSnapshot(
      { ...baseOpts, includeDerivatives: false },
      "RESEARCH_AUDIT",
    );
    const verifiedHot = await foundation.getEvidenceSnapshot(frozenHot.snapshotId);
    expect(verifiedHot?.sha256).toBe(frozenHot.sha256);
    expect(verifiedHot?.view?.bars).toEqual(hotFastView.bars);

    // 4. Flush to cold Parquet & query + freeze round-trip
    await foundation.flushColdStore();
    const coldView = await foundation.queryPit({
      ...baseOpts,
      includeDerivatives: true,
    });
    expect(coldView.bars).toEqual(hotFastView.bars);
    expect(coldView.derivatives).toEqual(hotDuckView.derivatives);

    const frozenCold = await foundation.freezeEvidenceSnapshot(
      { ...baseOpts, includeDerivatives: true },
      "RESEARCH_AUDIT",
    );
    const verifiedCold = await foundation.getEvidenceSnapshot(frozenCold.snapshotId);
    expect(verifiedCold?.sha256).toBe(frozenCold.sha256);
    expect(verifiedCold?.view).toEqual(coldView);

    await foundation.close();
  });

  // Provenance: Ticket 01 (Part 3), spec.md §3.3 | Scale: medium | Kind: spec
  it("persists canonicalized pluginContext in SQLite/manifest, verifies integrity on tamper, and remains compatible with legacy snapshots", async () => {
    const dataDir = makeTempDataDir();
    const t0 = 1_700_000_000_000;
    const cutoff = t0 + 900_000;

    const foundation = new TalariaDataFoundation({
      dataDir,
      now: () => cutoff + 1_000,
    });

    await foundation.ingestBar({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      tsEvent: t0,
      tsAvailable: cutoff,
      open: assertDecimalStr("50000"),
      high: assertDecimalStr("50100"),
      low: assertDecimalStr("49900"),
      close: assertDecimalStr("50050"),
      volume: assertDecimalStr("10"),
      isClosed: true,
    });

    const queryOptions = {
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m" as const,
      cutoffTs: cutoff,
      limitBars: 10,
      includeDerivatives: false,
    };

    // Legacy 2-arg freeze (pluginContext === undefined)
    const legacySnap = await foundation.freezeEvidenceSnapshot(queryOptions, "MANUAL_VIEW");
    expect(legacySnap.pluginContext).toBeUndefined();
    const legacyLoaded = await foundation.getEvidenceSnapshot(legacySnap.snapshotId);
    expect(legacyLoaded?.pluginContext).toBeUndefined();
    expect(legacyLoaded?.sha256).toBe(legacySnap.sha256);

    // Freeze with unsorted pluginContext entries and unsorted param keys
    const ctxSnap = await foundation.freezeEvidenceSnapshot(queryOptions, "ALERT_TRIGGER", {
      pluginContext: [
        {
          pluginId: "structure.fvg",
          version: "0.1.0",
          enabled: false,
          params: { onlyUnfilled: true, minGapPct: "0.05" },
        },
        {
          pluginId: "indicator.orderflow-cvd",
          version: "0.1.0",
          enabled: true,
          params: { resetWindowBars: 0 },
        },
      ],
    });

    expect(ctxSnap.pluginContext).toEqual([
      {
        pluginId: "indicator.orderflow-cvd",
        version: "0.1.0",
        enabled: true,
        params: { resetWindowBars: 0 },
      },
      {
        pluginId: "structure.fvg",
        version: "0.1.0",
        enabled: false,
        params: { minGapPct: "0.05", onlyUnfilled: true },
      },
    ]);
    expect(ctxSnap.sha256).not.toBe(legacySnap.sha256);

    const manifestPath = path.join(dataDir, "snapshots", `${ctxSnap.snapshotId}.manifest.json`);
    const manifestJson = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      pluginContext?: unknown;
    };
    expect(manifestJson.pluginContext).toEqual(ctxSnap.pluginContext);

    const loadedCtxSnap = await foundation.getEvidenceSnapshot(ctxSnap.snapshotId);
    expect(loadedCtxSnap?.pluginContext).toEqual(ctxSnap.pluginContext);
    expect(loadedCtxSnap?.sha256).toBe(ctxSnap.sha256);
    await foundation.close();

    // Tampering plugin_context_json in SQLite must fail SHA-256 verification
    const snapDb = new DatabaseSync(path.join(dataDir, "snapshots.sqlite"));
    snapDb
      .prepare("UPDATE evidence_snapshots SET plugin_context_json = ? WHERE snapshot_id = ?")
      .run(
        JSON.stringify([
          {
            pluginId: "indicator.orderflow-cvd",
            version: "0.1.0",
            enabled: false,
            params: { resetWindowBars: 50 },
          },
        ]),
        ctxSnap.snapshotId,
      );
    snapDb.close();

    const readFoundation = new TalariaDataFoundation({ dataDir, readOnly: true });
    await expect(readFoundation.getEvidenceSnapshot(ctxSnap.snapshotId)).rejects.toThrow(
      /SHA-256 mismatch/i,
    );
    await readFoundation.close();

    // Pre-migration SQLite DB without plugin_context_json column opened read-only must still verify legacy snapshots
    const legacyOnlyDir = makeTempDataDir();
    const legacyStore = new SnapshotStore(legacyOnlyDir);
    const legacyOnlySnap = await legacyStore.freeze(
      {
        instrument: {
          instrumentId: "BTC-USDT-PERP",
          venue: "binance_usdm",
          symbol: "BTC/USDT:USDT",
          baseAsset: "BTC",
          quoteAsset: "USDT",
          contractType: "perpetual",
          priceTick: assertDecimalStr("0.1"),
          qtyStep: assertDecimalStr("0.001"),
          priceScale: 1,
          qtyScale: 3,
          active: true,
        },
        timeframe: "15m",
        cutoffTs: cutoff,
        bars: legacyLoaded!.view!.bars,
        derivatives: [],
      },
      "MANUAL_VIEW",
      cutoff,
    );
    legacyStore.close();

    const migrateSimDb = new DatabaseSync(path.join(legacyOnlyDir, "snapshots.sqlite"));
    migrateSimDb.exec("ALTER TABLE evidence_snapshots DROP COLUMN plugin_context_json");
    migrateSimDb.close();

    const roStore = new SnapshotStore(legacyOnlyDir, undefined, { readOnly: true });
    const verifiedLegacy = await roStore.getVerified(legacyOnlySnap.snapshotId);
    expect(verifiedLegacy?.sha256).toBe(legacyOnlySnap.sha256);
    expect(verifiedLegacy?.pluginContext).toBeUndefined();
    roStore.close();
  });

  it("lists evidence snapshot metadata newest-first without view and supports filtering", async () => {
    const emptyDir = makeTempDataDir();
    const emptyRoStore = new SnapshotStore(emptyDir, undefined, { readOnly: true });
    expect(emptyRoStore.list()).toEqual([]);
    emptyRoStore.close();

    const dataDir = makeTempDataDir();
    let tick = 1_700_000_000_000;
    const foundation = new TalariaDataFoundation({
      dataDir,
      now: () => {
        tick += 1_000;
        return tick;
      },
    });
    const t0 = 1_700_000_000_000;
    await foundation.ingestBar({
      instrumentId: "ETH-USDT-PERP",
      timeframe: "15m",
      tsEvent: t0,
      tsAvailable: t0 + 900_000,
      open: assertDecimalStr("2000"),
      high: assertDecimalStr("2010"),
      low: assertDecimalStr("1995"),
      close: assertDecimalStr("2005"),
      volume: assertDecimalStr("100"),
      isClosed: true,
    });
    await foundation.ingestBar({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1h",
      tsEvent: t0,
      tsAvailable: t0 + 3_600_000,
      open: assertDecimalStr("50000"),
      high: assertDecimalStr("50200"),
      low: assertDecimalStr("49900"),
      close: assertDecimalStr("50100"),
      volume: assertDecimalStr("25"),
      isClosed: true,
    });

    const snap1 = await foundation.freezeEvidenceSnapshot(
      {
        instrumentId: "ETH-USDT-PERP",
        timeframe: "15m",
        cutoffTs: t0 + 900_000,
        limitBars: 10,
        includeDerivatives: false,
      },
      "ALERT_TRIGGER",
    );
    const snap2 = await foundation.freezeEvidenceSnapshot(
      {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1h",
        cutoffTs: t0 + 3_600_000,
        limitBars: 10,
        includeDerivatives: false,
      },
      "MANUAL_VIEW",
    );
    const snap3 = await foundation.freezeEvidenceSnapshot(
      {
        instrumentId: "ETH-USDT-PERP",
        timeframe: "15m",
        cutoffTs: t0 + 900_000,
        limitBars: 10,
        includeDerivatives: false,
      },
      "MANUAL_VIEW",
    );

    const all = await foundation.listEvidenceSnapshots();
    expect(all.map((s) => s.snapshotId)).toEqual([
      snap3.snapshotId,
      snap2.snapshotId,
      snap1.snapshotId,
    ]);
    for (const item of all) {
      expect(item.view).toBeUndefined();
    }

    const manualOnly = await foundation.listEvidenceSnapshots({ reason: "MANUAL_VIEW" });
    expect(manualOnly.map((s) => s.snapshotId)).toEqual([snap3.snapshotId, snap2.snapshotId]);

    const ethOnly = await foundation.listEvidenceSnapshots({
      instrumentId: "ETH-USDT-PERP",
      timeframe: "15m",
    });
    expect(ethOnly.map((s) => s.snapshotId)).toEqual([snap3.snapshotId, snap1.snapshotId]);

    const limited = await foundation.listEvidenceSnapshots({ limit: 2 });
    expect(limited.map((s) => s.snapshotId)).toEqual([snap3.snapshotId, snap2.snapshotId]);

    await foundation.close();
  });

  // Provenance: Ticket 02 (Unified Indicator & Alert Engine), ADR-0011 | Scale: medium | Kind: spec
  it("supports multi-instance SnapshotPluginContextEntry sorting, SHA-256 tamper detection, and preserves legacy SHA-256 identity", async () => {
    const dataDir = makeTempDataDir();
    const t0 = 1_700_000_000_000;
    const cutoff = t0 + 900_000;

    const foundation = new TalariaDataFoundation({
      dataDir,
      now: () => cutoff + 1_000,
    });

    await foundation.ingestBar({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      tsEvent: t0,
      tsAvailable: cutoff,
      open: assertDecimalStr("50000"),
      high: assertDecimalStr("50100"),
      low: assertDecimalStr("49900"),
      close: assertDecimalStr("50050"),
      volume: assertDecimalStr("10"),
      isClosed: true,
    });

    const queryOptions = {
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m" as const,
      cutoffTs: cutoff,
      limitBars: 10,
      includeDerivatives: false,
    };

    // 1. Legacy SnapshotPluginContextEntry without instanceId must match exact legacy SHA-256
    const legacyEntrySnap = await foundation.freezeEvidenceSnapshot(queryOptions, "MANUAL_VIEW", {
      pluginContext: [
        {
          pluginId: "indicator.orderflow-cvd",
          version: "0.1.0",
          enabled: true,
          params: { resetWindowBars: 0 },
        },
      ],
    });
    expect(legacyEntrySnap.pluginContext).toEqual([
      {
        pluginId: "indicator.orderflow-cvd",
        version: "0.1.0",
        enabled: true,
        params: { resetWindowBars: 0 },
      },
    ]);

    // 2. Multi-instance classic indicator entries (same pluginId, distinct instanceId + params)
    const multiSnap = await foundation.freezeEvidenceSnapshot(queryOptions, "MANUAL_VIEW", {
      pluginContext: [
        {
          pluginId: "classic.ema",
          instanceId: "ema-200",
          version: "1.0.0",
          enabled: true,
          params: { source: "close", length: 200 },
          classic: true,
          displayName: "EMA (200)",
          source: "HUMAN",
        },
        {
          pluginId: "classic.ema",
          instanceId: "ema-20",
          version: "1.0.0",
          enabled: true,
          params: { source: "close", length: 20 },
          classic: true,
          displayName: "EMA (20)",
          source: "HUMAN",
        },
        {
          pluginId: "classic.ema",
          version: "1.0.0",
          enabled: true,
          params: { length: 50, source: "close" },
        },
        {
          pluginId: "classic.ema",
          version: "1.0.0",
          enabled: true,
          params: { length: 10, source: "close" },
        },
      ],
    });

    // Sorted by (pluginId, instanceId ?? "", stableJson(params))
    expect(multiSnap.pluginContext).toEqual([
      {
        pluginId: "classic.ema",
        version: "1.0.0",
        enabled: true,
        params: { length: 10, source: "close" },
      },
      {
        pluginId: "classic.ema",
        version: "1.0.0",
        enabled: true,
        params: { length: 50, source: "close" },
      },
      {
        pluginId: "classic.ema",
        instanceId: "ema-20",
        version: "1.0.0",
        enabled: true,
        params: { length: 20, source: "close" },
        classic: true,
        displayName: "EMA (20)",
        source: "HUMAN",
      },
      {
        pluginId: "classic.ema",
        instanceId: "ema-200",
        version: "1.0.0",
        enabled: true,
        params: { length: 200, source: "close" },
        classic: true,
        displayName: "EMA (200)",
        source: "HUMAN",
      },
    ]);

    const verifiedMulti = await foundation.getEvidenceSnapshot(multiSnap.snapshotId);
    expect(verifiedMulti?.sha256).toBe(multiSnap.sha256);
    expect(verifiedMulti?.pluginContext).toEqual(multiSnap.pluginContext);

    // 3. Freezing via pluginInstances option
    const instSnap = await foundation.freezeEvidenceSnapshot(queryOptions, "MANUAL_VIEW", {
      pluginInstances: [
        {
          pluginId: "classic.rsi",
          instanceId: "rsi-14",
          params: { length: 14 },
          classic: true,
          source: "AI",
        },
      ],
    });
    expect(instSnap.pluginContext).toEqual([
      {
        pluginId: "classic.rsi",
        instanceId: "rsi-14",
        version: "1.0.0",
        enabled: true,
        params: { length: 14 },
        classic: true,
        source: "AI",
      },
    ]);
    await foundation.close();

    // 4. Tampering instanceId in SQLite plugin_context_json must fail SHA-256 verification
    const snapDb = new DatabaseSync(path.join(dataDir, "snapshots.sqlite"));
    const tamperedCtx = multiSnap.pluginContext!.map((entry, idx) =>
      idx === 2 ? { ...entry, instanceId: "ema-21" } : entry,
    );
    snapDb
      .prepare("UPDATE evidence_snapshots SET plugin_context_json = ? WHERE snapshot_id = ?")
      .run(JSON.stringify(tamperedCtx), multiSnap.snapshotId);
    snapDb.close();

    const readFoundation = new TalariaDataFoundation({ dataDir, readOnly: true });
    await expect(readFoundation.getEvidenceSnapshot(multiSnap.snapshotId)).rejects.toThrow(
      /SHA-256 mismatch/i,
    );
    await readFoundation.close();
  });

  it("freezes pre-evaluated views with extraTimeframeBars, validates PIT invariants, preserves sourceTsAvailable, and rejects unknown legacy record_type", async () => {
    const dataDir = makeTempDataDir();
    const t0 = 1_700_000_000_000;
    const m15 = 900_000;
    const cutoff = t0 + 3_600_000;

    const foundation = new TalariaDataFoundation({
      dataDir,
      now: () => cutoff + 500,
    });

    await foundation.ingestBar({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      tsEvent: t0,
      tsAvailable: t0 + m15 + 1_000,
      sourceTsAvailable: t0 + m15 + 200,
      open: assertDecimalStr("50000"),
      high: assertDecimalStr("50100"),
      low: assertDecimalStr("49900"),
      close: assertDecimalStr("50050"),
      volume: assertDecimalStr("10"),
      isClosed: true,
    });

    const queryOptions = {
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m" as const,
      cutoffTs: cutoff,
      limitBars: 10,
      includeDerivatives: false,
    };

    const evaluatedView = await foundation.queryPit(queryOptions);
    const extra1hBar = {
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1h" as const,
      tsEvent: t0,
      tsAvailable: cutoff,
      sourceTsAvailable: cutoff - 100,
      open: assertDecimalStr("50000"),
      high: assertDecimalStr("50200"),
      low: assertDecimalStr("49800"),
      close: assertDecimalStr("50150"),
      volume: assertDecimalStr("40"),
      isClosed: true,
      revision: 1,
    };

    // Baseline without extraTimeframeBars has identical SHA-256 to empty extraTimeframeBars: {}
    const baseSnap = await foundation.freezeEvidenceSnapshot(queryOptions, "MANUAL_VIEW", {
      evaluatedView,
    });
    const emptyExtraSnap = await foundation.freezeEvidenceSnapshot(queryOptions, "MANUAL_VIEW", {
      evaluatedView,
      extraTimeframeBars: {},
    });
    expect(emptyExtraSnap.sha256).toBe(baseSnap.sha256);

    // Rejects future bar inside evaluatedView or extraTimeframeBars
    await expect(
      foundation.freezeEvidenceSnapshot(queryOptions, "MANUAL_VIEW", {
        evaluatedView: {
          ...evaluatedView,
          bars: [{ ...evaluatedView.bars[0]!, tsAvailable: cutoff + 1 }],
        },
      }),
    ).rejects.toThrow(/cutoffTs/i);
    await expect(
      foundation.freezeEvidenceSnapshot(queryOptions, "MANUAL_VIEW", {
        evaluatedView,
        extraTimeframeBars: { "1h": [{ ...extra1hBar, tsAvailable: cutoff + 1 }] },
      }),
    ).rejects.toThrow(/extraTimeframeBars/i);

    // Persists extraTimeframeBars + sourceTsAvailable and verifies round-trip & SHA-256 change
    const withExtraSnap = await foundation.freezeEvidenceSnapshot(queryOptions, "ALERT_TRIGGER", {
      evaluatedView,
      extraTimeframeBars: { "1h": [extra1hBar] },
    });
    expect(withExtraSnap.sha256).not.toBe(baseSnap.sha256);
    const verifiedExtra = await foundation.getEvidenceSnapshot(withExtraSnap.snapshotId);
    expect(verifiedExtra?.sha256).toBe(withExtraSnap.sha256);
    expect(verifiedExtra?.view?.bars[0]?.sourceTsAvailable).toBe(t0 + m15 + 200);
    expect(verifiedExtra?.view?.extraTimeframeBars?.["1h"]).toEqual([extra1hBar]);
    await foundation.close();

    // Rewrite Parquet with a known retired legacy row kind ("liquidation") -> allowed
    const { DuckDbSession, sha256File, sqlStringLiteral } = await import("../src/duckdb-session.js");
    const session = new DuckDbSession();
    const retiredParquetPath = path.join(dataDir, "snapshots", "legacy-retired.parquet");
    const unknownParquetPath = path.join(dataDir, "snapshots", "legacy-unknown.parquet");
    await session.withConnection(async (conn) => {
      await conn.run(
        `COPY (
          SELECT * FROM read_parquet(${sqlStringLiteral(baseSnap.parquetPath!)})
          UNION ALL
          (
            SELECT
              'liquidation' AS record_type,
              999 AS seq,
              instrument_id, timeframe, kind, ts_event, ts_available, source_ts_available,
              open, high, low, close, volume, quote_volume, taker_buy_volume, taker_buy_quote_volume,
              is_closed, deriv_value, next_funding_ts, funding_interval_hours, revision, granularity
            FROM read_parquet(${sqlStringLiteral(baseSnap.parquetPath!)})
            LIMIT 1
          )
        ) TO ${sqlStringLiteral(retiredParquetPath)} (FORMAT PARQUET, COMPRESSION ZSTD)`,
      );
      await conn.run(
        `COPY (
          SELECT * FROM read_parquet(${sqlStringLiteral(baseSnap.parquetPath!)})
          UNION ALL
          (
            SELECT
              'bogus_record_type' AS record_type,
              999 AS seq,
              instrument_id, timeframe, kind, ts_event, ts_available, source_ts_available,
              open, high, low, close, volume, quote_volume, taker_buy_volume, taker_buy_quote_volume,
              is_closed, deriv_value, next_funding_ts, funding_interval_hours, revision, granularity
            FROM read_parquet(${sqlStringLiteral(baseSnap.parquetPath!)})
            LIMIT 1
          )
        ) TO ${sqlStringLiteral(unknownParquetPath)} (FORMAT PARQUET, COMPRESSION ZSTD)`,
      );
    });

    const db = new DatabaseSync(path.join(dataDir, "snapshots.sqlite"));
    const srcRow = db
      .prepare("SELECT * FROM evidence_snapshots WHERE snapshot_id = ?")
      .get(baseSnap.snapshotId) as Record<string, unknown>;
    const insertSnap = db.prepare(`
      INSERT INTO evidence_snapshots (
        snapshot_id, instrument_id, timeframe, cutoff_ts, reason,
        sha256, parquet_sha256, created_ts, bar_count, derivative_count,
        parquet_path, instrument_json, plugin_context_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertSnap.run(
      "snap-legacy-retired",
      srcRow.instrument_id as string,
      srcRow.timeframe as string,
      srcRow.cutoff_ts as number,
      srcRow.reason as string,
      srcRow.sha256 as string,
      sha256File(retiredParquetPath),
      srcRow.created_ts as number,
      srcRow.bar_count as number,
      srcRow.derivative_count as number,
      "snapshots/legacy-retired.parquet",
      srcRow.instrument_json as string,
      null,
    );
    insertSnap.run(
      "snap-legacy-unknown",
      srcRow.instrument_id as string,
      srcRow.timeframe as string,
      srcRow.cutoff_ts as number,
      srcRow.reason as string,
      srcRow.sha256 as string,
      sha256File(unknownParquetPath),
      srcRow.created_ts as number,
      srcRow.bar_count as number,
      srcRow.derivative_count as number,
      "snapshots/legacy-unknown.parquet",
      srcRow.instrument_json as string,
      null,
    );
    db.close();

    const roStore = new SnapshotStore(dataDir, session, { readOnly: true });
    const retiredLoaded = await roStore.getVerified("snap-legacy-retired");
    expect(retiredLoaded?.barCount).toBe(1);
    await expect(roStore.getVerified("snap-legacy-unknown")).rejects.toThrow(
      /Unknown snapshot record_type "bogus_record_type"/,
    );
    roStore.close();
  });

  it("round-trips empty frozenExtraTimeframes and pairedSpotBars, enforces strict evaluatedView validation, and rejects tampered legacy retired snapshots", async () => {
    const dataDir = makeTempDataDir();
    const t0 = 1_700_000_000_000;
    const m15 = 900_000;
    const cutoff = t0 + m15;

    const foundation = new TalariaDataFoundation({
      dataDir,
      now: () => cutoff + 1_000,
    });
    await foundation.ingestBar({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      tsEvent: t0,
      tsAvailable: cutoff,
      open: assertDecimalStr("50000"),
      high: assertDecimalStr("50100"),
      low: assertDecimalStr("49900"),
      close: assertDecimalStr("50050"),
      volume: assertDecimalStr("10"),
      isClosed: true,
    });

    const queryOptions = {
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m" as const,
      cutoffTs: cutoff,
      limitBars: 10,
      includeDerivatives: false,
    };
    const evaluatedView = await foundation.queryPit(queryOptions);

    // Rejects wrong instrumentId, wrong timeframe, unclosed bar, and barCloseTs > cutoffTs
    await expect(
      foundation.freezeEvidenceSnapshot(queryOptions, "MANUAL_VIEW", {
        evaluatedView: {
          ...evaluatedView,
          bars: [{ ...evaluatedView.bars[0]!, instrumentId: "ETH-USDT-PERP" }],
        },
      }),
    ).rejects.toThrow(/instrumentId mismatch/i);
    await expect(
      foundation.freezeEvidenceSnapshot(queryOptions, "MANUAL_VIEW", {
        evaluatedView: {
          ...evaluatedView,
          bars: [{ ...evaluatedView.bars[0]!, timeframe: "1h" }],
        },
      }),
    ).rejects.toThrow(/timeframe mismatch/i);
    await expect(
      foundation.freezeEvidenceSnapshot(queryOptions, "MANUAL_VIEW", {
        evaluatedView: {
          ...evaluatedView,
          bars: [{ ...evaluatedView.bars[0]!, isClosed: false }],
        },
      }),
    ).rejects.toThrow(/must be closed/i);
    await expect(
      foundation.freezeEvidenceSnapshot(queryOptions, "MANUAL_VIEW", {
        evaluatedView: {
          ...evaluatedView,
          bars: [{ ...evaluatedView.bars[0]!, tsEvent: t0 + 1, tsAvailable: cutoff }],
        },
      }),
    ).rejects.toThrow(/closeTs violates PIT cutoffTs/i);

    const spotBar = {
      instrumentId: "BINANCE:BTC-USDT",
      timeframe: "15m" as const,
      tsEvent: t0,
      tsAvailable: cutoff,
      open: assertDecimalStr("49990"),
      high: assertDecimalStr("50090"),
      low: assertDecimalStr("49890"),
      close: assertDecimalStr("50040"),
      volume: assertDecimalStr("25"),
      isClosed: true,
      revision: 1,
    };
    await expect(
      foundation.freezeEvidenceSnapshot(queryOptions, "MANUAL_VIEW", {
        evaluatedView,
        pairedSpotInstrumentId: "BINANCE:BTC-USDT",
        pairedSpotBars: [{ ...spotBar, instrumentId: "BINANCE:ETH-USDT" }],
      }),
    ).rejects.toThrow(/pairedSpotBars bar instrumentId mismatch/i);

    // Explicit empty extraTimeframeBars["1h"] = [] and pairedSpotBars round-trip cleanly
    const frozen = await foundation.freezeEvidenceSnapshot(queryOptions, "RESEARCH_AUDIT", {
      evaluatedView,
      extraTimeframeBars: { "1h": [] },
      pairedSpotInstrumentId: "BINANCE:BTC-USDT",
      pairedSpotBars: [spotBar],
    });
    const listed = await foundation.listEvidenceSnapshots({ reason: "RESEARCH_AUDIT" });
    expect(listed[0]?.frozenExtraTimeframes).toEqual(["1h"]);
    expect(listed[0]?.pairedSpotInstrumentId).toBe("BINANCE:BTC-USDT");

    const verified = await foundation.getEvidenceSnapshot(frozen.snapshotId);
    expect(verified?.frozenExtraTimeframes).toEqual(["1h"]);
    expect(verified?.view?.frozenExtraTimeframes).toEqual(["1h"]);
    expect(verified?.view?.extraTimeframeBars?.["1h"]).toEqual([]);
    expect(verified?.pairedSpotInstrumentId).toBe("BINANCE:BTC-USDT");
    expect(verified?.pairedSpotBars).toEqual([spotBar]);
    expect(verified?.view?.pairedSpotBars).toEqual([spotBar]);

    // Empty pairedSpotBars: [] also round-trips distinct from undefined
    const emptySpotSnap = await foundation.freezeEvidenceSnapshot(queryOptions, "MANUAL_VIEW", {
      evaluatedView,
      pairedSpotInstrumentId: "BINANCE:BTC-USDT",
      pairedSpotBars: [],
    });
    const verifiedEmptySpot = await foundation.getEvidenceSnapshot(emptySpotSnap.snapshotId);
    expect(verifiedEmptySpot?.pairedSpotInstrumentId).toBe("BINANCE:BTC-USDT");
    expect(verifiedEmptySpot?.pairedSpotBars).toEqual([]);
    expect(verifiedEmptySpot?.view?.pairedSpotBars).toEqual([]);

    // Tampered legacy retired snapshot (with liquidation row + tampered pluginContext) is rejected
    const baseCtxSnap = await foundation.freezeEvidenceSnapshot(queryOptions, "ALERT_TRIGGER", {
      evaluatedView,
      pluginContext: [
        { pluginId: "classic.ema", version: "1.0.0", enabled: true, params: { length: 20 } },
      ],
    });
    await foundation.close();

    const { DuckDbSession, sha256File, sqlStringLiteral } = await import("../src/duckdb-session.js");
    const session = new DuckDbSession();
    const tamperedParquet = path.join(dataDir, "snapshots", "legacy-retired-tampered.parquet");
    await session.withConnection(async (conn) => {
      await conn.run(
        `COPY (
          SELECT * FROM read_parquet(${sqlStringLiteral(baseCtxSnap.parquetPath!)})
          UNION ALL
          (
            SELECT
              'liquidation' AS record_type,
              999 AS seq,
              instrument_id, timeframe, kind, ts_event, ts_available, source_ts_available,
              open, high, low, close, volume, quote_volume, taker_buy_volume, taker_buy_quote_volume,
              is_closed, deriv_value, next_funding_ts, funding_interval_hours, revision, granularity
            FROM read_parquet(${sqlStringLiteral(baseCtxSnap.parquetPath!)})
            LIMIT 1
          )
        ) TO ${sqlStringLiteral(tamperedParquet)} (FORMAT PARQUET, COMPRESSION ZSTD)`,
      );
    });
    const validManifest = JSON.parse(
      readFileSync(path.join(dataDir, "snapshots", `${baseCtxSnap.snapshotId}.manifest.json`), "utf8"),
    ) as Record<string, unknown>;
    writeFileSync(
      path.join(dataDir, "snapshots", "snap-legacy-tampered-ctx.manifest.json"),
      `${JSON.stringify({ ...validManifest, snapshotId: "snap-legacy-tampered-ctx", parquetSha256: sha256File(tamperedParquet) })}\n`,
      "utf8",
    );
    const db = new DatabaseSync(path.join(dataDir, "snapshots.sqlite"));
    const srcRow = db
      .prepare("SELECT * FROM evidence_snapshots WHERE snapshot_id = ?")
      .get(baseCtxSnap.snapshotId) as Record<string, unknown>;
    db.prepare(
      `
      INSERT INTO evidence_snapshots (
        snapshot_id, instrument_id, timeframe, cutoff_ts, reason,
        sha256, parquet_sha256, created_ts, bar_count, derivative_count,
        parquet_path, instrument_json, plugin_context_json,
        frozen_extra_timeframes_json, paired_spot_instrument_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(
      "snap-legacy-tampered-ctx",
      srcRow.instrument_id as string,
      srcRow.timeframe as string,
      srcRow.cutoff_ts as number,
      srcRow.reason as string,
      srcRow.sha256 as string,
      sha256File(tamperedParquet),
      srcRow.created_ts as number,
      srcRow.bar_count as number,
      srcRow.derivative_count as number,
      "snapshots/legacy-retired-tampered.parquet",
      srcRow.instrument_json as string,
      JSON.stringify([
        { pluginId: "classic.ema", version: "1.0.0", enabled: false, params: { length: 99 } },
      ]),
      null,
      null,
    );
    db.close();

    const roStore = new SnapshotStore(dataDir, session, { readOnly: true });
    await expect(roStore.getVerified("snap-legacy-tampered-ctx")).rejects.toThrow(
      /SHA-256 mismatch/i,
    );
    roStore.close();
  });
});
