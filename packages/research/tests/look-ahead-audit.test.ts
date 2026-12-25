/**
 * Spec tests for look-ahead parity audits (runLookAheadAudit & auditFutureAppendInvariance).
 * Provenance: Ticket 05, docs/architecture.md §5.2, ADR-0003, ADR-0004.
 * Scale: medium | Kind: spec
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type DataFoundationPort,
  type DerivativeRecord,
  type EvidenceSnapshot,
  type Instrument,
  type MarketTickEvent,
  type PitQueryOptions,
  type PointInTimeView,
  type SnapshotReason,
} from "@talaria/types";
import { TalariaDataFoundation } from "@talaria/data-foundation";
import { PluginRegistry } from "@talaria/core";
import type { PluginReadonlyContext, TalariaPlugin } from "@talaria/plugin-sdk";
import {
  auditFutureAppendInvariance,
  createResearchScanner,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-research-audit-"));
  tempDirs.push(dir);
  return dir;
}

const BASE_TS = 1_700_000_000_000;
const STEP_MS = 900_000;

function makeBar(
  idx: number,
  open: string,
  high: string,
  low: string,
  close: string,
  tsAvailableOverride?: number,
  revision?: number,
): BarRecord {
  const tsEvent = BASE_TS + idx * STEP_MS;
  return {
    instrumentId: "BTC-USDT-PERP",
    timeframe: "15m",
    tsEvent,
    tsAvailable: tsAvailableOverride ?? tsEvent + STEP_MS,
    open: assertDecimalStr(open),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("25"),
    isClosed: true,
    ...(revision !== undefined ? { revision } : {}),
  };
}

function makeDeriv(idx: number, value: string): DerivativeRecord {
  const tsEvent = BASE_TS + idx * STEP_MS;
  return {
    instrumentId: "BTC-USDT-PERP",
    kind: "funding_rate",
    tsEvent,
    tsAvailable: tsEvent + 5_000,
    value: assertDecimalStr(value),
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

describe("Look-Ahead Parity Audit", () => {
  it("verifies byte-identical plugin outputs and overlay sets before and after future bars and late revisions are appended", async () => {
    const pastDir = makeTempDir();
    const extendedDir = makeTempDir();
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pluginsDir = path.resolve(here, "../../../plugins");

    const initialBars: BarRecord[] = [
      makeBar(0, "100", "102", "99", "101"),
      makeBar(1, "101", "107", "100", "106"),
      makeBar(2, "106", "110", "104", "109"),
      makeBar(3, "109", "116", "108", "115"),
      makeBar(4, "115", "115", "108", "109"),
      makeBar(5, "109", "110", "103", "104"),
      makeBar(6, "104", "108", "101", "107"),
      makeBar(7, "107", "114", "106", "113"),
      makeBar(8, "113", "114", "109", "110"),
      makeBar(9, "110", "111", "104", "105"),
    ];
    const futureBars: BarRecord[] = [
      makeBar(10, "105", "120", "104", "119"),
      makeBar(11, "119", "125", "118", "124"),
      makeBar(12, "124", "126", "112", "114"),
      // Late revision to bar 5 available only at bar 12's tsAvailable
      makeBar(5, "109", "110", "103", "104.5", BASE_TS + 13 * STEP_MS, 2),
    ];

    const pastFoundation = new TalariaDataFoundation({ dataDir: pastDir, flushThreshold: 100 });
    const extFoundation = new TalariaDataFoundation({ dataDir: extendedDir, flushThreshold: 100 });

    for (let i = 0; i < initialBars.length; i += 1) {
      await pastFoundation.ingestBar(initialBars[i]!);
      await extFoundation.ingestBar(initialBars[i]!);
      await pastFoundation.ingestDerivative(makeDeriv(i, "0.0001"));
      await extFoundation.ingestDerivative(makeDeriv(i, "0.0001"));
    }
    await pastFoundation.flushColdStore();
    await extFoundation.flushColdStore();

    for (const fb of futureBars) {
      await extFoundation.ingestBar(fb);
    }

    const registry = new PluginRegistry({ pluginsDir });
    await registry.reload();

    const cutoffs = [
      initialBars[4]!.tsAvailable,
      initialBars[7]!.tsAvailable,
      initialBars[9]!.tsAvailable,
    ];

    const report = await auditFutureAppendInvariance({
      pastDataFoundation: pastFoundation,
      extendedDataFoundation: extFoundation,
      registry,
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      cutoffTimestamps: cutoffs,
      warmupBars: 50,
    });

    await pastFoundation.close();
    await extFoundation.close();

    expect(report.passed).toBe(true);
    expect(report.mismatches).toEqual([]);
    expect(report.checkedCutoffs).toEqual(cutoffs);
    expect(report.checkedPlugins).toEqual([
      "indicator.kagi-state",
      "indicator.market-regime",
      "indicator.orderflow-cvd",
      "indicator.perp-derivatives",
      "indicator.renko-state",
      "indicator.three-line-break",
      "signal.bos-pullback",
      "signal.candlestick-patterns",
      "signal.liquidity-sweep",
      "signal.pa-pullback",
      "signal.record-sessions",
      "signal.structure-touch",
      "structure.auto-fibonacci",
      "structure.auto-trendlines",
      "structure.bos-choch",
      "structure.confluence-band",
      "structure.fvg",
      "structure.liquidation-clusters",
      "structure.nison-zones",
      "structure.swing-key-level",
      "structure.trading-range",
    ]);
  });

  it("runs standalone look-ahead audit across sampled or explicit cutoffs and catches PIT/state leaks", async () => {
    const dataDir = makeTempDir();
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pluginsDir = path.resolve(here, "../../../plugins");

    const writer = new TalariaDataFoundation({ dataDir, flushThreshold: 100 });
    const bars = Array.from({ length: 12 }, (_, i) =>
      makeBar(i, String(100 + i), String(103 + i), String(99 + i), String(101 + i)),
    );
    for (const b of bars) {
      await writer.ingestBar(b);
    }
    await writer.close();

    const scanner = createResearchScanner({ dataDir, pluginsDir });
    const cleanAudit = await scanner.runLookAheadAudit({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      sampleCount: 4,
      warmupBars: 50,
    });
    await scanner.close();

    expect(cleanAudit.passed).toBe(true);
    expect(cleanAudit.checkedCutoffs.length).toBe(4);
    expect(cleanAudit.mismatches).toEqual([]);

    // Now test mismatch detection on a leaky DataFoundationPort + stateful leaky plugin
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

    const leakyPort: DataFoundationPort = {
      instruments: {
        get: (id) => (id === inst.instrumentId ? inst : null),
        list: () => [inst],
        findBySymbol: () => inst,
      },
      async *subscribeRealtime(): AsyncIterable<MarketTickEvent> {
        throw new Error("read-only");
      },
      async queryPit(options: PitQueryOptions): Promise<PointInTimeView> {
        // Intentionally ignore cutoffTs to simulate look-ahead leak!
        return {
          instrument: inst,
          timeframe: options.timeframe,
          cutoffTs: options.cutoffTs,
          bars: bars.slice(-options.limitBars),
          derivatives: [],
        };
      },
      async freezeEvidenceSnapshot(_opts: PitQueryOptions, _reason: SnapshotReason): Promise<EvidenceSnapshot> {
        throw new Error("read-only");
      },
      async getEvidenceSnapshot(): Promise<EvidenceSnapshot | null> {
        return null;
      },
    };

    const leakyScanner = createResearchScanner({ dataFoundation: leakyPort, pluginsDir });
    const leakyReport = await leakyScanner.runLookAheadAudit({
      instrumentId: inst.instrumentId,
      timeframe: "15m",
      cutoffTimestamps: [bars[3]!.tsAvailable],
    });
    expect(leakyReport.passed).toBe(false);
    expect(leakyReport.mismatches.some((m) => m.reason === "PIT_RECORD_LEAK")).toBe(true);

    // Stateful plugin leak test (clean DataFoundationPort, buggy plugin mutating internal state across calls)
    const cleanPort: DataFoundationPort = {
      ...leakyPort,
      async queryPit(options: PitQueryOptions): Promise<PointInTimeView> {
        return {
          instrument: inst,
          timeframe: options.timeframe,
          cutoffTs: options.cutoffTs,
          bars: bars.filter((b) => b.tsAvailable <= options.cutoffTs).slice(-options.limitBars),
          derivatives: [],
        };
      },
    };

    let leakedMaxBarCount = 0;
    const statefulLeakyPlugin: TalariaPlugin = {
      manifest: {
        id: "test.stateful-leak",
        version: "0.1.0",
        kind: "indicator",
        displayName: "Stateful Leaky Plugin",
        paramsSchema: {},
      },
      compute(ctx: PluginReadonlyContext) {
        if (ctx.bars.length > leakedMaxBarCount) {
          leakedMaxBarCount = ctx.bars.length;
        }
        return {
          series: {
            leaked: [
              {
                tsEvent: ctx.cutoffTs,
                value: assertDecimalStr(String(leakedMaxBarCount)),
              },
            ],
          },
        };
      },
    };

    const leakyRegistry = new PluginRegistry();
    leakyRegistry.registerPlugin(statefulLeakyPlugin);

    const statefulScanner = createResearchScanner({
      dataFoundation: cleanPort,
      registry: leakyRegistry,
    });
    const statefulReport = await statefulScanner.runLookAheadAudit({
      instrumentId: inst.instrumentId,
      timeframe: "15m",
      cutoffTimestamps: [bars[2]!.tsAvailable],
    });
    expect(statefulReport.passed).toBe(false);
    expect(statefulReport.mismatches.some((m) => m.reason === "NON_DETERMINISTIC_OUTPUT")).toBe(true);
  });

  // Provenance: Ticket 01 (Part 3), spec.md §3.2 | Scale: medium | Kind: spec
  it("verifies look-ahead and future-append invariance for multi-timeframe plugins", async () => {
    const h4Start = 1_700_006_400_000;
    const h4Close = h4Start + 14_400_000;
    const m15Step = 900_000;

    const pastDir = makeTempDir();
    const extDir = makeTempDir();
    const pastDf = new TalariaDataFoundation({ dataDir: pastDir, now: () => h4Close });
    const extDf = new TalariaDataFoundation({ dataDir: extDir, now: () => h4Close + 14_400_000 });

    const sharedBars: BarRecord[] = [
      {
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
      },
      {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "15m",
        tsEvent: h4Start,
        tsAvailable: h4Start + m15Step,
        open: assertDecimalStr("49400"),
        high: assertDecimalStr("49600"),
        low: assertDecimalStr("49350"),
        close: assertDecimalStr("49550"),
        volume: assertDecimalStr("20"),
        isClosed: true,
      },
    ];

    for (const bar of sharedBars) {
      await pastDf.ingestBar(bar);
      await extDf.ingestBar(bar);
    }

    // Future 4h bar appended ONLY to extended DataFoundation
    await extDf.ingestBar({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "4h",
      tsEvent: h4Start,
      tsAvailable: h4Close,
      open: assertDecimalStr("49400"),
      high: assertDecimalStr("52000"),
      low: assertDecimalStr("49300"),
      close: assertDecimalStr("51800"),
      volume: assertDecimalStr("900"),
      isClosed: true,
    });

    const mtfPlugin: TalariaPlugin = {
      manifest: {
        id: "test.mtf-audit",
        version: "0.1.0",
        kind: "indicator",
        displayName: "MTF Audit",
        paramsSchema: {},
        dataRequirements: { extraTimeframes: ["4h"] },
      },
      compute(ctx) {
        const h4Bars = ctx.getTimeframeBars("4h");
        const lastH4 = h4Bars[h4Bars.length - 1];
        return {
          series: {
            h4Close: lastH4 ? [{ tsEvent: lastH4.tsEvent, value: lastH4.close }] : [],
          },
        };
      },
    };
    const registry = new PluginRegistry();
    registry.registerPlugin(mtfPlugin);

    const scanner = createResearchScanner({ dataFoundation: extDf, registry });
    const lookAheadReport = await scanner.runLookAheadAudit({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      cutoffTimestamps: [h4Start + m15Step, h4Close],
    });
    expect(lookAheadReport.passed).toBe(true);
    expect(lookAheadReport.mismatches).toEqual([]);

    const appendReport = await auditFutureAppendInvariance({
      pastDataFoundation: pastDf,
      extendedDataFoundation: extDf,
      registry,
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      cutoffTimestamps: [h4Start + m15Step],
    });
    expect(appendReport.passed).toBe(true);
    expect(appendReport.mismatches).toEqual([]);

    await pastDf.close();
    await extDf.close();
  });

  // Provenance: Ticket 03 (Part 3), spec.md §3.2 & §6 | Scale: medium | Kind: spec
  it("verifies look-ahead and future-append invariance for built-in structure.confluence-band with in-progress HTF bars", async () => {
    const h4Start = 1_700_006_400_000;
    const h4Step = 14_400_000;
    const h1Step = 3_600_000;
    const m15Step = 900_000;

    const pastDir = makeTempDir();
    const extDir = makeTempDir();
    const pastDf = new TalariaDataFoundation({
      dataDir: pastDir,
      now: () => h4Start + h4Step,
    });
    const extDf = new TalariaDataFoundation({
      dataDir: extDir,
      now: () => h4Start + 3 * h4Step,
    });

    const mkTfBar = (
      timeframe: "15m" | "1h" | "4h",
      tsEvent: number,
      tsAvailable: number,
      high: string,
      low: string,
    ): BarRecord => ({
      instrumentId: "BTC-USDT-PERP",
      timeframe,
      tsEvent,
      tsAvailable,
      open: assertDecimalStr(low),
      high: assertDecimalStr(high),
      low: assertDecimalStr(low),
      close: assertDecimalStr(high),
      volume: assertDecimalStr("100"),
      isClosed: true,
    });

    const sharedBars: BarRecord[] = [
      // Closed 4h bars 0 and 1 (bar 2 not yet closed at cutoff = h4Start + 3h)
      mkTfBar("4h", h4Start - 2 * h4Step, h4Start - h4Step, "50000", "49500"),
      mkTfBar("4h", h4Start - h4Step, h4Start, "50200", "49600"),
      // Closed 1h bars 0, 1, 2
      mkTfBar("1h", h4Start, h4Start + h1Step, "49950", "49600"),
      mkTfBar("1h", h4Start + h1Step, h4Start + 2 * h1Step, "50150", "49700"),
      mkTfBar("1h", h4Start + 2 * h1Step, h4Start + 3 * h1Step, "49900", "49650"),
      // Primary 15m bar at h4Start + 2h45m (tsAvailable = h4Start + 3h)
      mkTfBar("15m", h4Start + 11 * m15Step, h4Start + 3 * h1Step, "49900", "49800"),
    ];

    for (const bar of sharedBars) {
      await pastDf.ingestBar(bar);
      await extDf.ingestBar(bar);
    }

    // Future 4h bar that confirms the 4h swing high 50200 -> only in extDf!
    await extDf.ingestBar(
      mkTfBar("4h", h4Start, h4Start + h4Step, "49900", "49500"),
    );

    const here = path.dirname(fileURLToPath(import.meta.url));
    const pluginsDir = path.resolve(here, "../../../plugins");
    const registry = new PluginRegistry({ pluginsDir });
    await registry.reload();

    const cutoff = h4Start + 3 * h1Step;
    const scanner = createResearchScanner({ dataFoundation: extDf, registry });
    const lookAheadReport = await scanner.runLookAheadAudit({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      cutoffTimestamps: [cutoff],
      pluginIds: ["structure.confluence-band"],
      pluginParams: {
        "structure.confluence-band": { confirmBars: 1, timeframeGroup: "1h,4h,1d" },
      },
    });
    expect(lookAheadReport.passed).toBe(true);
    expect(lookAheadReport.mismatches).toEqual([]);

    const appendReport = await auditFutureAppendInvariance({
      pastDataFoundation: pastDf,
      extendedDataFoundation: extDf,
      registry,
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      cutoffTimestamps: [cutoff],
      pluginIds: ["structure.confluence-band"],
      pluginParams: {
        "structure.confluence-band": { confirmBars: 1, timeframeGroup: "1h,4h,1d" },
      },
    });
    expect(appendReport.passed).toBe(true);
    expect(appendReport.mismatches).toEqual([]);

    await pastDf.close();
    await extDf.close();
  });

  it("verifies look-ahead and future-append invariance for BOS follow-through, auto-trendlines and auto-fibonacci", async () => {
    const pastDir = makeTempDir();
    const extDir = makeTempDir();
    const pastDf = new TalariaDataFoundation({ dataDir: pastDir, flushThreshold: 100 });
    const extDf = new TalariaDataFoundation({ dataDir: extDir, flushThreshold: 100 });

    const allBars: BarRecord[] = [];
    for (let i = 0; i < 50; i += 1) {
      // Multi-swing wave rising from ~100 to ~220 with oscillations every 6 bars
      const base = 100 + i * 2.2 + Math.sin((i * Math.PI) / 3) * 14;
      const open = base - 1.5;
      const close = base + (i % 2 === 0 ? 2 : -1.5);
      const high = Math.max(open, close) + 4;
      const low = Math.min(open, close) - 4;
      allBars.push(
        makeBar(i, open.toFixed(2), high.toFixed(2), low.toFixed(2), close.toFixed(2)),
      );
    }

    for (let i = 0; i < 40; i += 1) {
      await pastDf.ingestBar(allBars[i]!);
      await extDf.ingestBar(allBars[i]!);
    }
    await pastDf.flushColdStore();
    await extDf.flushColdStore();

    for (let i = 40; i < allBars.length; i += 1) {
      await extDf.ingestBar(allBars[i]!);
    }
    // Late revision to bar 20 arriving only after bar 49
    await extDf.ingestBar(
      makeBar(20, "144", "150", "140", "146", BASE_TS + 50 * STEP_MS, 2),
    );

    const here = path.dirname(fileURLToPath(import.meta.url));
    const pluginsDir = path.resolve(here, "../../../plugins");
    const registry = new PluginRegistry({ pluginsDir });
    await registry.reload();

    const cutoffs = [
      allBars[24]!.tsAvailable,
      allBars[32]!.tsAvailable,
      allBars[39]!.tsAvailable,
    ];

    const configs: Array<{
      readonly pluginId: "structure.bos-choch" | "structure.auto-trendlines" | "structure.auto-fibonacci";
      readonly params: Record<string, unknown>;
    }> = [
      {
        pluginId: "structure.bos-choch",
        params: { confirmBars: 2, showFollowThrough: true },
      },
      {
        pluginId: "structure.auto-trendlines",
        params: {
          engine: "pivot_clustered",
          swingLeft: 2,
          swingRight: 2,
          priceScaleMode: "linear",
          islandAtrMult: "0",
          enableChannels: true,
        },
      },
      {
        pluginId: "structure.auto-trendlines",
        params: {
          engine: "rolling_envelope",
          envelopeLookbackBars: 18,
          priceScaleMode: "log",
        },
      },
      {
        pluginId: "structure.auto-trendlines",
        params: {
          engine: "both",
          swingLeft: 2,
          swingRight: 2,
          envelopeLookbackBars: 18,
          priceScaleMode: "log",
          islandAtrMult: "0",
        },
      },
      {
        pluginId: "structure.auto-fibonacci",
        params: {
          swingLeft: 2,
          swingRight: 2,
          minSwingAtrMult: "1",
          priceScaleMode: "linear",
          enableExtensions: true,
        },
      },
      {
        pluginId: "structure.auto-fibonacci",
        params: {
          swingLeft: 2,
          swingRight: 2,
          minSwingAtrMult: "1",
          priceScaleMode: "log",
          enableExtensions: true,
        },
      },
    ];

    const scanner = createResearchScanner({ dataFoundation: extDf, registry });
    for (const cfg of configs) {
      // Ensure non-vacuous audit: plugin produces overlays at the final prefix cutoff
      const pitView = await pastDf.queryPit({
        instrumentId: "BTC-USDT-PERP",
        timeframe: "15m",
        cutoffTs: allBars[39]!.tsAvailable,
        limitBars: 100,
        includeDerivatives: false,
      });
      const out = registry
        .get(cfg.pluginId)!
        .compute(
          {
            instrument: pitView.instrument,
            timeframe: pitView.timeframe,
            cutoffTs: pitView.cutoffTs,
            bars: pitView.bars,
            derivatives: [],
            getTimeframeBars: () => [],
            getDerivatives: () => [],
            getAlignedDerivative: () => null,
            alignDerivativesToBars: () => [],
            getDerivativesInBarWindows: () => [],
          },
          registry.validateParams(cfg.pluginId, cfg.params),
        );
      expect(out.overlays?.length ?? 0).toBeGreaterThan(0);
      if (cfg.pluginId === "structure.bos-choch") {
        expect(out.overlays?.some((item) => item.kind === "annotation")).toBe(true);
      }

      const lookAheadReport = await scanner.runLookAheadAudit({
        instrumentId: "BTC-USDT-PERP",
        timeframe: "15m",
        cutoffTimestamps: cutoffs,
        pluginIds: [cfg.pluginId],
        pluginParams: { [cfg.pluginId]: cfg.params },
      });
      expect(lookAheadReport.passed).toBe(true);
      expect(lookAheadReport.mismatches).toEqual([]);

      const appendReport = await auditFutureAppendInvariance({
        pastDataFoundation: pastDf,
        extendedDataFoundation: extDf,
        registry,
        instrumentId: "BTC-USDT-PERP",
        timeframe: "15m",
        cutoffTimestamps: cutoffs,
        pluginIds: [cfg.pluginId],
        pluginParams: { [cfg.pluginId]: cfg.params },
      });
      expect(appendReport.passed).toBe(true);
      expect(appendReport.mismatches).toEqual([]);
    }

    await scanner.close();
    await pastDf.close();
    await extDf.close();
  });
});
