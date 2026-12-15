/**
 * Contract tests for strictly read-only ResearchScanner bar-by-bar PIT scanning.
 * Provenance: Ticket 05, docs/architecture.md §1.2 & §4.4, ADR-0004.
 * Scale: medium | Kind: spec
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type DataFoundationPort,
  type EvidenceSnapshot,
  type Instrument,
  type MarketTickEvent,
  type PitQueryOptions,
  type PointInTimeView,
  type SnapshotReason,
  type Timeframe,
} from "@talaria/types";
import { TalariaDataFoundation } from "@talaria/data-foundation";
import type { PluginComputedResult, PluginManifest, PluginReadonlyContext, TalariaPlugin } from "@talaria/plugin-sdk";
import { PluginRegistry } from "@talaria/core";
import { createResearchScanner, resolvePluginDataRequirements } from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-research-scan-"));
  tempDirs.push(dir);
  return dir;
}

function makeBar(
  idx: number,
  open: string,
  high: string,
  low: string,
  close: string,
): BarRecord {
  const tsEvent = 1_700_000_000_000 + idx * 900_000;
  return {
    instrumentId: "BTC-USDT-PERP",
    timeframe: "15m",
    tsEvent,
    tsAvailable: tsEvent + 900_000,
    open: assertDecimalStr(open),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("100"),
    isClosed: true,
  };
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("ResearchScanner (read-only bar-by-bar PIT scan)", () => {
  it("opens dataDir read-only, runs plugins bar-by-bar with zero writes to core_state.sqlite, gateway.sqlite, or cold storage", async () => {
    const dataDir = makeTempDir();
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pluginsDir = path.resolve(here, "../../../plugins");

    // Seed real DataFoundation (hot + flushed cold Parquet) then close writer.
    const writer = new TalariaDataFoundation({
      dataDir,
      flushThreshold: 1000,
      now: () => 1_700_050_000_000,
    });

    const bars: BarRecord[] = [
      makeBar(0, "100", "101", "99", "100"),
      makeBar(1, "100", "103", "100", "102"),
      makeBar(2, "102", "106", "101", "105"),
      makeBar(3, "105", "112", "104", "110"), // swing high pivot at 112
      makeBar(4, "110", "110", "104", "105"),
      makeBar(5, "105", "106", "102", "103"), // confirms swing high at idx=3 (confirmBars=2)
      makeBar(6, "103", "107", "102", "106"),
      makeBar(7, "106", "112.5", "105", "108"), // touches 112 and bounces down
      makeBar(8, "108", "109", "104", "105"),
      makeBar(9, "105", "106", "101", "102"),
    ];

    for (let i = 0; i < 6; i += 1) {
      await writer.ingestBar(bars[i]!);
    }
    const flushRes = await writer.flushColdStore();
    for (let i = 6; i < bars.length; i += 1) {
      await writer.ingestBar(bars[i]!);
    }
    await writer.close();

    const coldParquetPath = path.join(dataDir, flushRes.partitions[0]!.filePath);
    const coldHashBefore = sha256File(coldParquetPath);
    const manifestHashBefore = sha256File(path.join(dataDir, "data_manifest.sqlite"));

    // Place pre-existing sentinel files? Verify neither core_state.sqlite nor gateway.sqlite is created.
    expect(existsSync(path.join(dataDir, "core_state.sqlite"))).toBe(false);
    expect(existsSync(path.join(dataDir, "gateway.sqlite"))).toBe(false);

    const scanner = createResearchScanner({ dataDir, pluginsDir });
    const report = await scanner.scan({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      startTs: bars[0]!.tsEvent,
      endTs: bars[9]!.tsEvent,
      pluginIds: ["structure.swing-key-level"],
      pluginParams: {
        "structure.swing-key-level": { confirmBars: 2, maxLevels: 10 },
      },
      horizonBars: 3,
      warmupBars: 20,
      touchTolerancePct: assertDecimalStr("0.001"),
    });
    await scanner.close();

    expect(existsSync(path.join(dataDir, "core_state.sqlite"))).toBe(false);
    expect(existsSync(path.join(dataDir, "gateway.sqlite"))).toBe(false);
    expect(sha256File(coldParquetPath)).toBe(coldHashBefore);
    expect(sha256File(path.join(dataDir, "data_manifest.sqlite"))).toBe(manifestHashBefore);

    expect(report.instrumentId).toBe("BTC-USDT-PERP");
    expect(report.timeframe).toBe("15m");
    expect(report.barsScanned).toBe(10);
    expect(report.horizonBars).toBe(3);
    expect(report.hits.length).toBeGreaterThanOrEqual(1);
    const swingHit = report.hits.find((h) => h.key.includes(`:${bars[3]!.tsEvent}`));
    expect(swingHit).toBeDefined();
    expect(swingHit!.activationTs).toBe(bars[5]!.tsEvent);
    expect(swingHit!.touched).toBe(true);
    expect(swingHit!.bounced).toBe(true);
    expect(swingHit!.broken).toBe(false);
  });

  it("also leaves pre-existing core_state.sqlite and gateway.sqlite untouched", async () => {
    const dataDir = makeTempDir();
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pluginsDir = path.resolve(here, "../../../plugins");

    const writer = new TalariaDataFoundation({ dataDir, flushThreshold: 100 });
    const b0 = makeBar(0, "100", "101", "99", "100");
    await writer.ingestBar(b0);
    await writer.close();

    const corePath = path.join(dataDir, "core_state.sqlite");
    const gwPath = path.join(dataDir, "gateway.sqlite");
    writeFileSync(corePath, "sentinel-core-state");
    writeFileSync(gwPath, "sentinel-gateway-state");

    const scanner = createResearchScanner({ dataDir, pluginsDir });
    await scanner.scan({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      startTs: b0.tsEvent,
      endTs: b0.tsEvent,
    });
    await scanner.close();

    expect(readFileSync(corePath, "utf8")).toBe("sentinel-core-state");
    expect(readFileSync(gwPath, "utf8")).toBe("sentinel-gateway-state");
  });

  it("steps bar-by-bar calling queryPit with cutoffTs = bar.tsAvailable and never exposes future bars to plugins", async () => {
    const inst: Instrument = {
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
    };

    const bars = [
      makeBar(0, "100", "101", "99", "100"),
      makeBar(1, "100", "102", "99", "101"),
      makeBar(2, "101", "103", "100", "102"),
      makeBar(3, "102", "104", "101", "103"),
    ];

    const observedCutoffs: number[] = [];
    const seenMaxTsAvailablePerCall: number[] = [];

    const mockPort: DataFoundationPort = {
      instruments: {
        get: (id) => (id === inst.instrumentId ? inst : null),
        list: () => [inst],
        findBySymbol: () => inst,
      },
      async *subscribeRealtime(): AsyncIterable<MarketTickEvent> {
        throw new Error("ResearchScanner must not subscribeRealtime");
      },
      async queryPit(options: PitQueryOptions): Promise<PointInTimeView> {
        const visible = bars.filter((b) => b.tsAvailable <= options.cutoffTs).slice(-options.limitBars);
        if (options.cutoffTs <= bars[bars.length - 1]!.tsAvailable) {
          observedCutoffs.push(options.cutoffTs);
        }
        return {
          instrument: inst,
          timeframe: options.timeframe,
          cutoffTs: options.cutoffTs,
          bars: visible,
          derivatives: [],
        };
      },
      async freezeEvidenceSnapshot(_opts: PitQueryOptions, _reason: SnapshotReason): Promise<EvidenceSnapshot> {
        throw new Error("ResearchScanner must not freezeEvidenceSnapshot");
      },
      async getEvidenceSnapshot(): Promise<EvidenceSnapshot | null> {
        throw new Error("ResearchScanner must not getEvidenceSnapshot");
      },
    };

    const probeManifest: PluginManifest = {
      id: "test.pit-probe",
      version: "0.1.0",
      kind: "indicator",
      displayName: "PIT Probe",
      paramsSchema: {},
    };

    const probePlugin: TalariaPlugin = {
      manifest: probeManifest,
      compute(ctx: PluginReadonlyContext) {
        for (const b of ctx.bars) {
          expect(b.tsAvailable).toBeLessThanOrEqual(ctx.cutoffTs);
        }
        const maxAvail = ctx.bars.reduce((acc, b) => Math.max(acc, b.tsAvailable), 0);
        seenMaxTsAvailablePerCall.push(maxAvail);
        return { overlays: [] };
      },
    };

    const registry = new PluginRegistry();
    registry.registerPlugin(probePlugin);

    const scanner = createResearchScanner({ dataFoundation: mockPort, registry });
    const report = await scanner.scan({
      instrumentId: inst.instrumentId,
      timeframe: "15m",
      startTs: bars[1]!.tsEvent,
      endTs: bars[3]!.tsEvent,
      warmupBars: 10,
    });
    await scanner.close();

    expect(report.barsScanned).toBe(3);
    expect(observedCutoffs).toEqual([
      bars[0]!.tsAvailable,
      bars[1]!.tsAvailable,
      bars[2]!.tsAvailable,
      bars[3]!.tsAvailable,
    ]);
    expect(seenMaxTsAvailablePerCall).toEqual([
      bars[0]!.tsAvailable,
      bars[1]!.tsAvailable,
      bars[2]!.tsAvailable,
      bars[3]!.tsAvailable,
    ]);
  });

  it("P0-2: prevents per-bar look-ahead when bars share tsAvailable or have late revisions past subsequent bars", async () => {
    const inst: Instrument = {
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
    };

    const make1mBar = (tsEvent: number, tsAvailable: number, close: string): BarRecord => ({
      instrumentId: inst.instrumentId,
      timeframe: "1m",
      tsEvent,
      tsAvailable,
      open: assertDecimalStr(close),
      high: assertDecimalStr(close),
      low: assertDecimalStr(close),
      close: assertDecimalStr(close),
      volume: assertDecimalStr("10"),
      isClosed: true,
    });

    // Case (a): 3 bars (0, 60000, 120000) all sharing tsAvailable = 240000
    const sharedAvailBars: BarRecord[] = [
      make1mBar(0, 240_000, "100"),
      make1mBar(60_000, 240_000, "101"),
      make1mBar(120_000, 240_000, "102"),
    ];
    const sharedMaxEventsPassed: Array<number | undefined> = [];
    const sharedSeenBarTsPerStep: number[][] = [];

    const makeLeakyMaxEventPort = (
      datasetBars: readonly BarRecord[],
      maxEventsOut: Array<number | undefined>,
    ): DataFoundationPort => ({
      instruments: {
        get: (id) => (id === inst.instrumentId ? inst : null),
        list: () => [inst],
        findBySymbol: () => inst,
      },
      async *subscribeRealtime(): AsyncIterable<MarketTickEvent> {
        throw new Error("read-only");
      },
      async queryPit(options: PitQueryOptions): Promise<PointInTimeView> {
        if (options.cutoffTs < Number.MAX_SAFE_INTEGER) {
          maxEventsOut.push(options.maxEventTs);
        }
        // Intentionally ignore maxEventTs to verify scanner defensive causal filtering as well
        const visible = datasetBars
          .filter((b) => b.tsAvailable <= options.cutoffTs)
          .slice(-options.limitBars);
        return {
          instrument: inst,
          timeframe: options.timeframe,
          cutoffTs: options.cutoffTs,
          bars: visible,
          derivatives: [
            {
              instrumentId: inst.instrumentId,
              kind: "funding_rate" as const,
              tsEvent: 0,
              tsAvailable: 240_000,
              value: assertDecimalStr("0.0001"),
            },
            {
              instrumentId: inst.instrumentId,
              kind: "funding_rate" as const,
              tsEvent: 60_000,
              tsAvailable: 240_000,
              value: assertDecimalStr("0.0002"),
            },
          ].filter((d) => d.tsAvailable <= options.cutoffTs),
        };
      },
      async freezeEvidenceSnapshot(): Promise<EvidenceSnapshot> {
        throw new Error("read-only");
      },
      async getEvidenceSnapshot(): Promise<EvidenceSnapshot | null> {
        return null;
      },
    });

    const seenDerivTsPerStep: number[][] = [];
    const probePlugin: TalariaPlugin = {
      manifest: {
        id: "test.p02-probe",
        version: "0.1.0",
        kind: "signal",
        displayName: "P0-2 Probe",
        paramsSchema: {},
        dataRequirements: { derivativeKinds: ["funding_rate"] },
      },
      compute(ctx: PluginReadonlyContext) {
        sharedSeenBarTsPerStep.push(ctx.bars.map((b) => b.tsEvent));
        seenDerivTsPerStep.push(ctx.derivatives.map((d) => d.tsEvent));
        const lastBar = ctx.bars[ctx.bars.length - 1];
        return {
          overlays: [],
          // Emit a bogus future signal at +180_000 to verify scanner never attributes it backward
          signals: lastBar
            ? [
                {
                  signalName: "future_leak",
                  tsEvent: lastBar.tsEvent + 180_000,
                  price: lastBar.close,
                  direction: "bullish",
                },
              ]
            : [],
        };
      },
    };

    const registryA = new PluginRegistry();
    registryA.registerPlugin(probePlugin);
    const scannerA = createResearchScanner({
      dataFoundation: makeLeakyMaxEventPort(sharedAvailBars, sharedMaxEventsPassed),
      registry: registryA,
    });
    const reportA = await scannerA.scan({
      instrumentId: inst.instrumentId,
      timeframe: "1m",
      startTs: 0,
      endTs: 120_000,
      warmupBars: 10,
      horizonBars: 1,
    });
    await scannerA.close();

    expect(sharedMaxEventsPassed).toEqual([59_999, 119_999, 179_999]);
    expect(sharedSeenBarTsPerStep).toEqual([
      [0],
      [0, 60_000],
      [0, 60_000, 120_000],
    ]);
    expect(seenDerivTsPerStep).toEqual([
      [0],
      [0, 60_000],
      [0, 60_000],
    ]);
    // Future signal at tsEvent + 180_000 must not be attributed backward to any bar
    expect(reportA.hits).toEqual([]);

    // Case (b): late revision on bar 1 pushing its tsAvailable past bar 2
    const lateRevBars: BarRecord[] = [
      make1mBar(0, 240_000, "100"),
      make1mBar(60_000, 120_000, "101"),
      make1mBar(120_000, 180_000, "102"),
    ];
    const lateSeenPerStep: number[][] = [];
    const lateMaxEvents: Array<number | undefined> = [];
    const registryB = new PluginRegistry();
    registryB.registerPlugin({
      manifest: {
        id: "test.p02-late-rev",
        version: "0.1.0",
        kind: "indicator",
        displayName: "Late Rev Probe",
        paramsSchema: {},
      },
      compute(ctx: PluginReadonlyContext) {
        lateSeenPerStep.push(ctx.bars.map((b) => b.tsEvent));
        return { overlays: [] };
      },
    });
    const scannerB = createResearchScanner({
      dataFoundation: makeLeakyMaxEventPort(lateRevBars, lateMaxEvents),
      registry: registryB,
    });
    await scannerB.scan({
      instrumentId: inst.instrumentId,
      timeframe: "1m",
      startTs: 0,
      endTs: 120_000,
      warmupBars: 10,
      horizonBars: 1,
    });
    await scannerB.close();

    expect(lateMaxEvents).toEqual([59_999, 119_999, 179_999]);
    expect(lateSeenPerStep[0]).toEqual([0]);
    expect(lateSeenPerStep[1]).toEqual([60_000]);
    expect(lateSeenPerStep[2]).toEqual([60_000, 120_000]);
  });

  it("P2-5: paginates backward with beforeTs from endTs+horizon and reports truncation when safety cap is hit", async () => {
    const inst: Instrument = {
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
    };

    const stepMs = 60_000;
    const totalBars = 120;
    const allDatasetBars: BarRecord[] = Array.from({ length: totalBars }, (_, idx) => {
      const tsEvent = 1_700_000_000_000 + idx * stepMs;
      return {
        instrumentId: inst.instrumentId,
        timeframe: "1m",
        tsEvent,
        tsAvailable: tsEvent + stepMs,
        open: assertDecimalStr("100"),
        high: assertDecimalStr("101"),
        low: assertDecimalStr("99"),
        close: assertDecimalStr("100"),
        volume: assertDecimalStr("10"),
        isClosed: true,
      };
    });

    const discoveryBeforeTsCalls: number[] = [];
    const paginatedPort: DataFoundationPort = {
      instruments: {
        get: (id) => (id === inst.instrumentId ? inst : null),
        list: () => [inst],
        findBySymbol: () => inst,
      },
      async *subscribeRealtime(): AsyncIterable<MarketTickEvent> {
        throw new Error("read-only");
      },
      async queryPit(options: PitQueryOptions): Promise<PointInTimeView> {
        if (options.cutoffTs === Number.MAX_SAFE_INTEGER && options.beforeTs !== undefined) {
          discoveryBeforeTsCalls.push(options.beforeTs);
        }
        const filtered = allDatasetBars.filter(
          (b) =>
            b.tsAvailable <= options.cutoffTs &&
            (options.beforeTs === undefined || b.tsEvent < options.beforeTs) &&
            (options.maxEventTs === undefined || b.tsEvent <= options.maxEventTs),
        );
        return {
          instrument: inst,
          timeframe: options.timeframe,
          cutoffTs: options.cutoffTs,
          bars: filtered.slice(-options.limitBars),
          derivatives: [],
        };
      },
      async freezeEvidenceSnapshot(): Promise<EvidenceSnapshot> {
        throw new Error("read-only");
      },
      async getEvidenceSnapshot(): Promise<EvidenceSnapshot | null> {
        return null;
      },
    };

    const noopPlugin: TalariaPlugin = {
      manifest: {
        id: "test.noop-pagination",
        version: "0.1.0",
        kind: "indicator",
        displayName: "Noop Pagination",
        paramsSchema: {},
      },
      compute() {
        return { overlays: [] };
      },
    };
    const registry = new PluginRegistry();
    registry.registerPlugin(noopPlugin);

    // Target older archived slice [idx=10..19] while idx=20..119 exist after it (simulating >1M newer bars)
    const scanner = createResearchScanner({
      dataFoundation: paginatedPort,
      registry,
      discoveryPageSize: 5,
      maxDiscoveryBars: 100,
    });
    const report = await scanner.scan({
      instrumentId: inst.instrumentId,
      timeframe: "1m",
      startTs: allDatasetBars[10]!.tsEvent,
      endTs: allDatasetBars[19]!.tsEvent,
      warmupBars: 6,
      horizonBars: 2,
    });

    expect(report.barsScanned).toBe(10);
    expect(report.truncated).toBe(false);
    expect(report.warnings.some((w) => w.code === "NO_LOCAL_BARS")).toBe(false);
    // Discovery started from endTs + horizon (idx=22 -> tsEvent + 3*stepMs) and paginated backward
    expect(discoveryBeforeTsCalls.length).toBeGreaterThanOrEqual(3);
    expect(discoveryBeforeTsCalls[0]).toBe(allDatasetBars[19]!.tsEvent + 3 * stepMs);

    // Now test safety cap truncation reporting
    const truncatedScanner = createResearchScanner({
      dataFoundation: paginatedPort,
      registry,
      discoveryPageSize: 4,
      maxDiscoveryBars: 8,
    });
    const truncatedReport = await truncatedScanner.scan({
      instrumentId: inst.instrumentId,
      timeframe: "1m",
      startTs: allDatasetBars[80]!.tsEvent,
      endTs: allDatasetBars[89]!.tsEvent,
      warmupBars: 10,
      horizonBars: 2,
    });

    expect(truncatedReport.truncated).toBe(true);
    expect(
      truncatedReport.warnings.some(
        (w) => w.code === "PARTIAL_BAR_COVERAGE" && w.message.includes("truncated"),
      ),
    ).toBe(true);
  });

  it("P2-6: yields to event loop during long scans so concurrent callbacks are not starved", async () => {
    const inst: Instrument = {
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
    };

    const bars: BarRecord[] = Array.from({ length: 80 }, (_, idx) => {
      const tsEvent = 1_700_000_000_000 + idx * 60_000;
      return {
        instrumentId: inst.instrumentId,
        timeframe: "1m",
        tsEvent,
        tsAvailable: tsEvent + 60_000,
        open: assertDecimalStr("100"),
        high: assertDecimalStr("101"),
        low: assertDecimalStr("99"),
        close: assertDecimalStr("100"),
        volume: assertDecimalStr("10"),
        isClosed: true,
      };
    });

    const fastSyncPort: DataFoundationPort = {
      instruments: {
        get: (id) => (id === inst.instrumentId ? inst : null),
        list: () => [inst],
        findBySymbol: () => inst,
      },
      async *subscribeRealtime(): AsyncIterable<MarketTickEvent> {
        throw new Error("read-only");
      },
      async queryPit(options: PitQueryOptions): Promise<PointInTimeView> {
        return {
          instrument: inst,
          timeframe: options.timeframe,
          cutoffTs: options.cutoffTs,
          bars: bars
            .filter(
              (b) =>
                b.tsAvailable <= options.cutoffTs &&
                (options.maxEventTs === undefined || b.tsEvent <= options.maxEventTs),
            )
            .slice(-options.limitBars),
          derivatives: [],
        };
      },
      async freezeEvidenceSnapshot(): Promise<EvidenceSnapshot> {
        throw new Error("read-only");
      },
      async getEvidenceSnapshot(): Promise<EvidenceSnapshot | null> {
        return null;
      },
    };

    const registry = new PluginRegistry();
    registry.registerPlugin({
      manifest: {
        id: "test.yield-check",
        version: "0.1.0",
        kind: "indicator",
        displayName: "Yield Check",
        paramsSchema: {},
      },
      compute() {
        return { overlays: [] };
      },
    });

    const scanner = createResearchScanner({ dataFoundation: fastSyncPort, registry });
    let timerRanDuringScan = false;
    setImmediate(() => {
      timerRanDuringScan = true;
    });

    const report = await scanner.scan({
      instrumentId: inst.instrumentId,
      timeframe: "1m",
      startTs: bars[0]!.tsEvent,
      endTs: bars[79]!.tsEvent,
      warmupBars: 0,
      horizonBars: 1,
    });
    expect(report.barsScanned).toBe(80);
    expect(timerRanDuringScan).toBe(true);
  });

  it("P0-2 + P1-1: enforces maxEventTs and strict readOnly (preserving RUNNING jobs) against real TalariaDataFoundation", async () => {
    const dataDir = makeTempDir();
    const writer = new TalariaDataFoundation({
      dataDir,
      flushThreshold: 100,
      now: () => 240_000,
    });
    const sharedBars: BarRecord[] = [
      {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        tsEvent: 0,
        tsAvailable: 240_000,
        open: assertDecimalStr("100"),
        high: assertDecimalStr("101"),
        low: assertDecimalStr("99"),
        close: assertDecimalStr("100"),
        volume: assertDecimalStr("10"),
        isClosed: true,
      },
      {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        tsEvent: 60_000,
        tsAvailable: 240_000,
        open: assertDecimalStr("100"),
        high: assertDecimalStr("102"),
        low: assertDecimalStr("99"),
        close: assertDecimalStr("101"),
        volume: assertDecimalStr("10"),
        isClosed: true,
      },
      {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        tsEvent: 120_000,
        tsAvailable: 240_000,
        open: assertDecimalStr("101"),
        high: assertDecimalStr("103"),
        low: assertDecimalStr("100"),
        close: assertDecimalStr("102"),
        volume: assertDecimalStr("10"),
        isClosed: true,
      },
    ];
    for (const b of sharedBars) {
      await writer.ingestBar(b);
    }
    await writer.close();

    // Seed a RUNNING download job in downloads.sqlite to confirm ResearchScanner({ dataDir }) stays strictly readOnly
    const downloadsDb = new DatabaseSync(path.join(dataDir, "downloads.sqlite"));
    downloadsDb
      .prepare(
        `INSERT INTO download_jobs (
          job_id, venue, instrument_id, timeframes_json, include_derivatives, range_preset,
          start_ts, end_ts, state, progress_pct, bars_downloaded, derivatives_downloaded,
          current_step, error_message, coverage_json, created_ts, updated_ts
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "job-running-1",
        "binance_usdm",
        "BTC-USDT-PERP",
        '["1m"]',
        0,
        "custom",
        0,
        120_000,
        "RUNNING",
        50,
        1,
        0,
        "Fetching",
        null,
        "{}",
        240_000,
        240_000,
      );
    downloadsDb.close();

    const seenPerStep: number[][] = [];
    const registry = new PluginRegistry();
    registry.registerPlugin({
      manifest: {
        id: "test.real-df-p02",
        version: "0.1.0",
        kind: "indicator",
        displayName: "Real DF P0-2",
        paramsSchema: {},
      },
      compute(ctx: PluginReadonlyContext) {
        seenPerStep.push(ctx.bars.map((b) => b.tsEvent));
        return { overlays: [] };
      },
    });

    const scanner = createResearchScanner({ dataDir, registry, now: () => 240_000 });
    const report = await scanner.scan({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      startTs: 0,
      endTs: 120_000,
      warmupBars: 10,
      horizonBars: 1,
    });
    await scanner.close();

    expect(report.barsScanned).toBe(3);
    expect(seenPerStep).toEqual([[0], [0, 60_000], [0, 60_000, 120_000]]);

    const verifyDb = new DatabaseSync(path.join(dataDir, "downloads.sqlite"), { readOnly: true });
    const row = verifyDb
      .prepare("SELECT state FROM download_jobs WHERE job_id = ?")
      .get("job-running-1") as { state: string } | undefined;
    verifyDb.close();
    expect(row?.state).toBe("RUNNING");
  });

  // Provenance: Ticket 01 (Part 3), spec.md §3.2 | Scale: medium | Kind: spec
  it("provides extraTimeframeBars bar-by-bar in ResearchScanner without leaking unclosed HTF bars", async () => {
    const dataDir = makeTempDir();
    const h4Start = 1_700_006_400_000; // aligned to 4h boundary
    const h4Close = h4Start + 14_400_000;
    const m15Step = 900_000;

    const df = new TalariaDataFoundation({
      dataDir,
      now: () => h4Close + m15Step * 2,
    });

    // Previous closed 4h bar [h4Start - 4h, h4Start)
    await df.ingestBar({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "4h",
      tsEvent: h4Start - 14_400_000,
      tsAvailable: h4Start,
      open: assertDecimalStr("49000"),
      high: assertDecimalStr("49500"),
      low: assertDecimalStr("48900"),
      close: assertDecimalStr("49400"),
      volume: assertDecimalStr("200"),
      isClosed: true,
    });
    // Current 4h bar [h4Start, h4Close) closes only at h4Close!
    await df.ingestBar({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "4h",
      tsEvent: h4Start,
      tsAvailable: h4Close,
      open: assertDecimalStr("49400"),
      high: assertDecimalStr("50500"),
      low: assertDecimalStr("49300"),
      close: assertDecimalStr("50400"),
      volume: assertDecimalStr("500"),
      isClosed: true,
    });

    // Ingest 15m bars spanning h4Start + 14*15m (= h4Close - 30m) .. h4Close
    for (let i = 14; i <= 16; i += 1) {
      const ts = h4Start + i * m15Step;
      await df.ingestBar({
        instrumentId: "BTC-USDT-PERP",
        timeframe: "15m",
        tsEvent: ts,
        tsAvailable: ts + m15Step,
        open: assertDecimalStr("50000"),
        high: assertDecimalStr("50100"),
        low: assertDecimalStr("49900"),
        close: assertDecimalStr("50050"),
        volume: assertDecimalStr("10"),
        isClosed: true,
      });
    }
    await df.close();

    const observedH4ByStep: Array<{ stepTs: number; h4Closes: string[] }> = [];
    const mtfPlugin: TalariaPlugin<{ readonly htf: Timeframe }, PluginComputedResult> = {
      manifest: {
        id: "test.mtf-scan",
        version: "0.1.0",
        kind: "indicator",
        displayName: "MTF Scan",
        paramsSchema: {
          htf: { type: "enum", label: "HTF", defaultValue: "1d", options: ["4h", "1d"] },
        },
      },
      resolveDataRequirements(params) {
        return { extraTimeframes: [params.htf] };
      },
      compute(ctx) {
        const last15m = ctx.bars[ctx.bars.length - 1];
        if (last15m) {
          observedH4ByStep.push({
            stepTs: last15m.tsEvent,
            h4Closes: ctx.getTimeframeBars("4h").map((b) => b.close),
          });
        }
        return { overlays: [] };
      },
    };

    const registry = new PluginRegistry();
    registry.registerPlugin(mtfPlugin);

    const reqs = resolvePluginDataRequirements(
      [{ plugin: mtfPlugin as TalariaPlugin<Record<string, unknown>, PluginComputedResult>, params: { htf: "4h" } }],
      "15m",
    );
    expect(reqs.extraTimeframes).toEqual(["4h"]);

    const scanner = createResearchScanner({
      dataDir,
      registry,
      now: () => h4Close + m15Step * 2,
    });
    await scanner.scan({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      startTs: h4Start + 14 * m15Step,
      endTs: h4Start + 15 * m15Step, // 15m bar #15 closes at h4Close!
      warmupBars: 1,
      horizonBars: 1,
      pluginIds: ["test.mtf-scan"],
      pluginParams: { "test.mtf-scan": { htf: "4h" } },
    });
    await scanner.close();

    // At bar #14 (closes 15m before h4Close), only the earlier 4h bar (49400) is visible.
    // At bar #15 (closes at h4Close), the second 4h bar (50400) becomes visible.
    expect(observedH4ByStep).toEqual([
      { stepTs: h4Start + 14 * m15Step, h4Closes: ["49400"] },
      { stepTs: h4Start + 15 * m15Step, h4Closes: ["49400", "50400"] },
    ]);
  });

  it("records static-key key_level overlay updates when price or startTs changes while deduplicating unchanged bars", async () => {
    const dataDir = makeTempDir();
    const df = new TalariaDataFoundation({ dataDir, flushThreshold: 100 });
    const bars: BarRecord[] = [
      makeBar(0, "100", "102", "99", "101"),
      makeBar(1, "101", "103", "100", "102"),
      makeBar(2, "102", "106", "101", "105"),
      makeBar(3, "105", "106", "101", "102"),
      makeBar(4, "102", "109", "101", "108"),
      makeBar(5, "108", "109", "106", "107"),
    ];
    for (const b of bars) {
      await df.ingestBar(b);
    }
    await df.close();

    const staticKeyPlugin: TalariaPlugin<Record<string, never>, PluginComputedResult> = {
      manifest: {
        id: "test.static-key-level",
        version: "0.1.0",
        kind: "indicator",
        displayName: "Static Key Level",
        paramsSchema: {},
      },
      compute(ctx) {
        const last = ctx.bars[ctx.bars.length - 1]!;
        const idx = ctx.bars.length - 1;
        // Changes level at idx=1 (price 101, startTs bar[1]), stays identical at idx=2,
        // changes again at idx=3 (price 104, startTs bar[3]), stays identical at idx=4.
        const lvl =
          idx >= 3
            ? { price: assertDecimalStr("104"), startTs: ctx.bars[3]!.tsEvent }
            : { price: assertDecimalStr("101"), startTs: ctx.bars[1]?.tsEvent ?? last.tsEvent };
        return {
          overlays: [
            {
              key: `static-flip:${ctx.instrument.instrumentId}:${ctx.timeframe}`,
              kind: "key_level",
              title: "Static Key Reversal Level",
              timeframe: ctx.timeframe,
              geometry: {
                kind: "key_level",
                price: lvl.price,
                startTs: lvl.startTs,
              },
            },
          ],
        };
      },
      describeChartOverlays(out) {
        return out.overlays ?? [];
      },
    };

    const registry = new PluginRegistry();
    registry.registerPlugin(staticKeyPlugin);

    const scanner = createResearchScanner({ dataDir, registry, now: () => bars[5]!.tsAvailable + 1000 });
    const report = await scanner.scan({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      startTs: bars[1]!.tsEvent,
      endTs: bars[4]!.tsEvent,
      warmupBars: 1,
      horizonBars: 1,
      pluginIds: ["test.static-key-level"],
    });
    await scanner.close();

    // Prime at idx=0 has startTs=bar[0].tsEvent (doesn't match idx=1), idx=1 changes to (101, bar[1]),
    // idx=2 keeps (101, bar[1]) -> deduplicated, idx=3 changes to (104, bar[3]), idx=4 keeps (104, bar[3]) -> deduplicated.
    expect(report.hits.map((h) => [h.activationTs, h.referencePrice])).toEqual([
      [bars[1]!.tsEvent, "101"],
      [bars[3]!.tsEvent, "104"],
    ]);
  });
});
