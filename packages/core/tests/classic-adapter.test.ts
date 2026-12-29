/**
 * Contract tests for the unified Classic Indicator adapter, strict on-demand execution,
 * closed-bar PIT purity, multi-instance execution/persistence, and EvidenceSnapshot replay.
 * Provenance: Ticket 02 (Unified Indicator & Alert Engine), ADR-0011.
 * Scale: medium | Kind: spec
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classicSpecs, ema, rsi } from "@talaria/classic-indicators";
import {
  assertDecimalStr,
  type BarRecord,
  type DataFoundationPort,
  type EvidenceSnapshot,
  type FreezeEvidenceSnapshotOptions,
  type Instrument,
  type MarketTickEvent,
  type PitQueryOptions,
  type PointInTimeView,
  type SnapshotReason,
  type Timeframe,
} from "@talaria/types";
import {
  CLASSIC_STRUCTURE_SPEC_TYPES,
  DeterministicCore,
  EXCLUDED_CLASSIC_SPEC_TYPES,
  PluginRegistry,
  getClassicAdaptedPlugins,
  toClassicPluginId,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDbPath(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-classic-core-"));
  tempDirs.push(dir);
  return path.join(dir, "core_state.sqlite");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeInstrument(): Instrument {
  return {
    instrumentId: "binance_usdm:BTC/USDT:USDT",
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
}

function makeBar(
  idx: number,
  open: string,
  high: string,
  low: string,
  close: string,
  options: { isClosed?: boolean; tsAvailable?: number; volume?: string } = {},
): BarRecord {
  const tsEvent = 1_700_000_000_000 + idx * 60_000;
  return {
    instrumentId: "binance_usdm:BTC/USDT:USDT",
    timeframe: "1m",
    tsEvent,
    tsAvailable: options.tsAvailable ?? tsEvent + 60_000,
    open: assertDecimalStr(open),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr(options.volume ?? "100"),
    isClosed: options.isClosed ?? true,
  };
}

class InMemoryDataFoundation implements DataFoundationPort {
  private readonly inst = makeInstrument();
  readonly bars: BarRecord[];
  readonly pitQueries: PitQueryOptions[] = [];
  readonly frozenRequests: Array<{
    options: PitQueryOptions;
    reason: SnapshotReason;
    freezeOptions?: FreezeEvidenceSnapshotOptions;
  }> = [];

  readonly instruments = {
    get: (id: string) => (id === this.inst.instrumentId ? this.inst : null),
    list: () => [this.inst],
    findBySymbol: (venue: string, symbol: string) =>
      venue === this.inst.venue && symbol === this.inst.symbol ? this.inst : null,
  };

  constructor(bars: BarRecord[]) {
    this.bars = [...bars];
  }

  async *subscribeRealtime(): AsyncIterable<MarketTickEvent> {
    // Not used in direct processMarketTick tests
  }

  async queryPit(options: PitQueryOptions): Promise<PointInTimeView> {
    this.pitQueries.push(options);
    const visible = this.bars
      .filter((b) => b.timeframe === options.timeframe && b.tsAvailable <= options.cutoffTs)
      .slice(-options.limitBars);
    return {
      instrument: this.inst,
      timeframe: options.timeframe,
      cutoffTs: options.cutoffTs,
      bars: visible,
      derivatives: [],
    };
  }

  async freezeEvidenceSnapshot(
    options: PitQueryOptions,
    reason: SnapshotReason,
    freezeOptions?: FreezeEvidenceSnapshotOptions,
  ): Promise<EvidenceSnapshot> {
    this.frozenRequests.push({ options, reason, freezeOptions });
    const view = await this.queryPit(options);
    return {
      snapshotId: `snap-${this.frozenRequests.length}`,
      instrumentId: options.instrumentId,
      timeframe: options.timeframe,
      cutoffTs: options.cutoffTs,
      reason,
      sha256: "a".repeat(64),
      createdTs: options.cutoffTs,
      barCount: view.bars.length,
      derivativeCount: 0,
      ...(freezeOptions?.pluginContext !== undefined
        ? { pluginContext: freezeOptions.pluginContext }
        : {}),
      view,
    };
  }

  async getEvidenceSnapshot(): Promise<EvidenceSnapshot | null> {
    return null;
  }
}

describe("Classic Indicator Core Adapter & Multi-Instance Snapshot/Replay", () => {
  it("mounts all ~104 single-symbol classic studies with ADR-0011 exceptions and structure classifications", () => {
    const adapted = getClassicAdaptedPlugins();
    const expectedCount = classicSpecs.filter(
      (s) => !EXCLUDED_CLASSIC_SPEC_TYPES.has(s.type),
    ).length;

    expect(expectedCount).toBe(104);
    expect(adapted).toHaveLength(104);

    const registry = new PluginRegistry({ includeClassic: true });
    expect(registry.list()).toHaveLength(104);

    // Physical exceptions must NEVER be mounted
    expect(registry.get("classic.volume")).toBeUndefined();
    expect(registry.get("classic.vpvr")).toBeUndefined();
    expect(registry.get("classic.correlation-coefficient")).toBeUndefined();
    expect(registry.get("classic.correlation-log")).toBeUndefined();

    // Classification check: 4 structure studies vs 100 indicator studies
    for (const type of CLASSIC_STRUCTURE_SPEC_TYPES) {
      const plugin = registry.get(toClassicPluginId(type));
      expect(plugin, type).toBeDefined();
      expect(plugin!.manifest.kind).toBe("structure");
      expect((plugin!.manifest as { classic?: boolean }).classic).toBe(true);
    }

    const emaPlugin = registry.get("classic.ema");
    expect(emaPlugin).toBeDefined();
    expect(emaPlugin!.manifest.kind).toBe("indicator");
    expect(emaPlugin!.manifest.paramsSchema.length).toMatchObject({
      type: "integer",
      defaultValue: 20,
    });
    expect(emaPlugin!.manifest.seriesSchema?.ema).toMatchObject({
      pane: "price",
      style: "line",
    });

    // Decimal parameters (classic float inputs) validate strictly as DecimalStr
    const sarPlugin = registry.get("classic.parabolic-sar");
    expect(sarPlugin?.manifest.paramsSchema.start).toMatchObject({
      type: "decimal",
      defaultValue: "0.02",
    });
    expect(registry.validateParams("classic.parabolic-sar", { start: "0.03" })).toMatchObject({
      start: "0.03",
    });
    expect(registry.getMetadata("classic.ema")).toMatchObject({
      origin: "BUILTIN",
      removable: false,
    });
  });

  it("executes classic studies strictly on-demand with zero idle CPU on closed-bar ticks", async () => {
    const bars = Array.from({ length: 30 }, (_, i) =>
      makeBar(i, String(100 + i), String(102 + i), String(99 + i), String(101 + i)),
    );
    const df = new InMemoryDataFoundation(bars.slice(0, 29));
    const registry = new PluginRegistry();
    const core = new DeterministicCore({
      dataFoundation: df,
      registry,
      defaultPluginEnabled: true,
      now: () => bars[29]!.tsAvailable,
    });

    const emaPlugin = registry.get("classic.ema")!;
    const emaSpy = vi.spyOn(emaPlugin, "compute");

    // 1. Even with defaultPluginEnabled=true, unconfigured classic studies cost 0 CPU
    const idleState = await core.computeChartState(
      bars[0]!.instrumentId,
      "1m",
      bars[28]!.tsAvailable,
    );
    expect(idleState.seriesByPlugin).toEqual({});
    // H16: sunken climateSummary and marketDataSeries remain computed with 0 enabled plugins
    expect(idleState.climateSummary).toBeDefined();
    expect(idleState.marketDataSeries).toBeDefined();
    expect(emaSpy).not.toHaveBeenCalled();
    df.pitQueries.length = 0;

    // 2. Closed-bar tick with no enabled classic studies executes 0 classic computes
    df.bars.push(bars[29]!);
    await core.processMarketTick({
      instrumentId: bars[29]!.instrumentId,
      timeframe: "1m",
      tsEvent: bars[29]!.tsEvent,
      tsAvailable: bars[29]!.tsAvailable,
      bar: bars[29]!,
      isBarClosed: true,
    });
    expect(df.pitQueries).toHaveLength(0);
    expect(emaSpy).not.toHaveBeenCalled();
    expect(core.collectPluginContext()).toEqual([]);

    // 3. Explicit on-demand pluginIds request computes ONLY the requested classic study
    const onDemand = await core.computeChartState(
      bars[0]!.instrumentId,
      "1m",
      bars[29]!.tsAvailable,
      { pluginIds: ["classic.ema"] },
    );
    expect(emaSpy).toHaveBeenCalledTimes(1);
    expect(onDemand.seriesByPlugin["classic.ema"]).toHaveLength(30);

    // 4. Enabling classic.ema runs on closed bars, NEVER on unclosed forming ticks
    await core.setPluginConfig({
      pluginId: "classic.ema",
      enabled: true,
      params: { length: 5 },
      updatedTs: bars[29]!.tsAvailable,
    });
    emaSpy.mockClear();

    const formingBar = makeBar(30, "130", "135", "129", "134", {
      isClosed: false,
      tsAvailable: bars[29]!.tsAvailable + 10_000,
    });
    df.bars.push(formingBar);
    await core.processMarketTick({
      instrumentId: formingBar.instrumentId,
      timeframe: "1m",
      tsEvent: formingBar.tsEvent,
      tsAvailable: formingBar.tsAvailable,
      bar: formingBar,
      isBarClosed: false,
    });
    expect(emaSpy).not.toHaveBeenCalled();

    // Closed bar tick evaluates active classic.ema
    const closedNext = makeBar(30, "130", "136", "129", "135", {
      isClosed: true,
      tsAvailable: bars[29]!.tsAvailable + 60_000,
    });
    df.bars.push(closedNext);
    await core.processMarketTick({
      instrumentId: closedNext.instrumentId,
      timeframe: closedNext.timeframe,
      tsEvent: closedNext.tsEvent,
      tsAvailable: closedNext.tsAvailable,
      bar: closedNext,
      isBarClosed: true,
    });
    expect(emaSpy).toHaveBeenCalledTimes(1);

    core.close();
  });

  it("enforces closed-bar PIT purity, matches @talaria/classic-indicators math, and projects structure overlays", async () => {
    const bars: BarRecord[] = [];
    for (let i = 0; i < 40; i += 1) {
      const close = 100 + Math.sin(i / 3) * 10 + i * 0.25;
      const open = close - 0.5;
      bars.push(
        makeBar(
          i,
          open.toFixed(4),
          (Math.max(open, close) + 1.5).toFixed(4),
          (Math.min(open, close) - 1.5).toFixed(4),
          close.toFixed(4),
        ),
      );
    }

    const cutoffIdx = 29;
    const cutoffTs = bars[cutoffIdx]!.tsAvailable;
    // Inject an unclosed bar BEFORE cutoffTs and a closed bar AFTER cutoffTs — both must be ignored!
    const unclosedBeforeCutoff = makeBar(30, "150", "160", "140", "155", {
      isClosed: false,
      tsAvailable: cutoffTs - 1_000,
    });
    const futureBars = bars.slice(30);

    const df = new InMemoryDataFoundation([...bars.slice(0, 30), unclosedBeforeCutoff]);
    const core = new DeterministicCore({
      dataFoundation: df,
      now: () => cutoffTs,
    });

    const beforeFutureAppend = await core.computeChartState(
      bars[0]!.instrumentId,
      "1m",
      cutoffTs,
      { pluginIds: ["classic.ema", "classic.rsi", "classic.zigzag", "classic.williams-fractal"] },
    );

    // Append future bars and verify bit-identical PIT output at cutoffTs
    df.bars.push(...futureBars);
    const afterFutureAppend = await core.computeChartState(
      bars[0]!.instrumentId,
      "1m",
      cutoffTs,
      { pluginIds: ["classic.ema", "classic.rsi", "classic.zigzag", "classic.williams-fractal"] },
    );

    expect(afterFutureAppend.seriesByInstance).toEqual(beforeFutureAppend.seriesByInstance);
    expect(afterFutureAppend.overlays).toEqual(beforeFutureAppend.overlays);

    // Parity check with @talaria/classic-indicators on the exact 30 closed bars
    const expectedCloses = bars.slice(0, 30).map((b) => Number(b.close));
    const expectedEma = ema(expectedCloses, 20);
    const expectedRsi = rsi(expectedCloses, 14);
    const coreEma = beforeFutureAppend.seriesByPlugin["classic.ema"]!;
    const coreRsi = beforeFutureAppend.seriesByPlugin["classic.rsi"]!;
    expect(coreEma).toHaveLength(30);
    expect(coreRsi).toHaveLength(30);
    for (let i = 0; i < 30; i += 1) {
      if (Number.isFinite(expectedEma[i]!)) {
        expect(Number(coreEma[i]!.values.ema)).toBeCloseTo(expectedEma[i]!, 10);
      } else {
        expect(coreEma[i]!.values.ema).toBeNull();
      }
      if (Number.isFinite(expectedRsi[i]!)) {
        expect(Number(coreRsi[i]!.values.rsi)).toBeCloseTo(expectedRsi[i]!, 10);
      } else {
        expect(coreRsi[i]!.values.rsi).toBeNull();
      }
    }

    // Structure studies emit valid ChartOverlays (trendline for zigzag, annotation for fractals)
    expect(
      beforeFutureAppend.overlays.some(
        (ov) => ov.pluginId === "classic.zigzag" && ov.geometry.kind === "trendline",
      ),
    ).toBe(true);
    expect(
      beforeFutureAppend.overlays.some(
        (ov) => ov.pluginId === "classic.williams-fractal" && ov.geometry.kind === "annotation",
      ),
    ).toBe(true);

    core.close();
  });

  it("supports multiple active instances per pluginId, persists them, and replays snapshots deterministically", async () => {
    const dbPath = makeTempDbPath();
    const bars = Array.from({ length: 250 }, (_, i) =>
      makeBar(i, String(100 + i), String(102 + i), String(99 + i), String(100 + i)),
    );
    const cutoffTs = bars[249]!.tsAvailable;
    const df = new InMemoryDataFoundation(bars);

    const core1 = new DeterministicCore({ dataFoundation: df, dbPath, now: () => cutoffTs });
    await core1.setPluginConfig({
      pluginId: "classic.ema",
      instanceId: "ema-20",
      enabled: true,
      params: { length: 20 },
      updatedTs: cutoffTs,
    });
    await core1.setPluginConfig({
      pluginId: "classic.ema",
      instanceId: "ema-50",
      enabled: true,
      params: { length: 50 },
      updatedTs: cutoffTs,
    });
    await core1.setPluginConfig({
      pluginId: "classic.ema",
      instanceId: "ema-200",
      enabled: true,
      params: { length: 200 },
      updatedTs: cutoffTs,
    });
    // Also test a parameterized dynamic-plot classic indicator (OBV with smoothing MA)
    await core1.setPluginConfig({
      pluginId: "classic.on-balance-volume",
      instanceId: "obv-smooth",
      enabled: true,
      params: { smoothing: true, maLength: 10 },
      updatedTs: cutoffTs,
    });
    core1.close();

    // Reopen from SQLite and verify multi-instance configs + chart state + snapshot replay
    const core2 = new DeterministicCore({ dataFoundation: df, dbPath, now: () => cutoffTs });
    const emaInstances = await core2.listPluginInstanceConfigs("classic.ema");
    expect(emaInstances.map((c) => c.instanceId)).toEqual(["ema-20", "ema-200", "ema-50"]);

    const state = await core2.computeChartState(bars[0]!.instrumentId, "1m", cutoffTs);
    expect(Object.keys(state.seriesByInstance ?? {}).sort()).toEqual([
      "ema-20",
      "ema-200",
      "ema-50",
      "obv-smooth",
    ]);
    // Dynamic seriesMeta includes `ma` when `smoothing: true`
    expect(state.seriesMetaByInstance?.["obv-smooth"]?.ma).toMatchObject({
      pane: "subpane",
      style: "line",
    });

    const last20 = Number(state.seriesByInstance!["ema-20"]![249]!.values.ema);
    const last50 = Number(state.seriesByInstance!["ema-50"]![249]!.values.ema);
    const last200 = Number(state.seriesByInstance!["ema-200"]![249]!.values.ema);
    // In a strictly rising series, shorter EMA > longer EMA
    expect(last20).toBeGreaterThan(last50);
    expect(last50).toBeGreaterThan(last200);

    // Freeze pluginContext and verify ONLY active instances are recorded
    const frozenContext = core2.collectPluginContext();
    expect(frozenContext).toHaveLength(4);
    expect(frozenContext.map((e) => e.instanceId)).toEqual([
      "ema-20",
      "ema-200",
      "ema-50",
      "obv-smooth",
    ]);
    expect(frozenContext.every((e) => e.classic === true && e.source === "SCRIPT")).toBe(true);

    // Mutate live configs (remove ema-200, change ema-20 length to 5) AFTER freezing snapshot context
    await core2.removePluginInstanceConfig("ema-200");
    await core2.setPluginConfig({
      pluginId: "classic.ema",
      instanceId: "ema-20",
      enabled: true,
      params: { length: 5 },
      updatedTs: cutoffTs + 1000,
    });

    const frozenSnapshot = await df.freezeEvidenceSnapshot(
      {
        instrumentId: bars[0]!.instrumentId,
        timeframe: "1m",
        cutoffTs,
        limitBars: 250,
        includeDerivatives: false,
      },
      "MANUAL_VIEW",
      { pluginContext: frozenContext },
    );

    const replay = await core2.computeSnapshotReplay(frozenSnapshot);
    expect(replay.parameterSource).toBe("SNAPSHOT_CONTEXT");
    expect(replay.instances).toHaveLength(4);
    expect(Number(replay.seriesByInstance!["ema-20"]![249]!.values.ema)).toBeCloseTo(last20, 10);
    expect(Number(replay.seriesByInstance!["ema-50"]![249]!.values.ema)).toBeCloseTo(last50, 10);
    expect(Number(replay.seriesByInstance!["ema-200"]![249]!.values.ema)).toBeCloseTo(last200, 10);

    // Legacy snapshot without pluginContext falls back cleanly to CURRENT_CONFIG_FALLBACK
    const legacySnapshot: EvidenceSnapshot = {
      snapshotId: "snap-legacy-no-ctx",
      instrumentId: bars[0]!.instrumentId,
      timeframe: "1m",
      cutoffTs,
      reason: "MANUAL_VIEW",
      sha256: "b".repeat(64),
      createdTs: cutoffTs,
      barCount: 250,
      derivativeCount: 0,
      view: frozenSnapshot.view,
    };
    const legacyReplay = await core2.computeSnapshotReplay(legacySnapshot);
    expect(legacyReplay.parameterSource).toBe("CURRENT_CONFIG_FALLBACK");
    // Only ema-20 (now length=5), ema-50, and obv-smooth remain active; ema-200 was removed
    expect(legacyReplay.seriesByInstance?.["ema-200"]).toBeUndefined();
    expect(Number(legacyReplay.seriesByInstance!["ema-20"]![249]!.values.ema)).toBeGreaterThan(
      last20,
    );

    core2.close();
  });

  it("serializes extreme tiny and huge numeric outputs into valid DecimalStr without scientific notation", async () => {
    const bars = Array.from({ length: 20 }, (_, i) =>
      makeBar(
        i,
        "0.000000012",
        "0.000000015",
        "0.000000010",
        i % 2 === 0 ? "0.000000011" : "0.000000014",
        { volume: "1000000000000000000000" },
      ),
    );
    const df = new InMemoryDataFoundation(bars);
    const core = new DeterministicCore({
      dataFoundation: df,
      now: () => bars[19]!.tsAvailable,
    });

    const state = await core.computeChartState(
      bars[0]!.instrumentId,
      "1m",
      bars[19]!.tsAvailable,
      { pluginIds: ["classic.average-true-range", "classic.on-balance-volume"] },
    );

    const atrSeries = state.seriesByPlugin["classic.average-true-range"]!;
    const obvSeries = state.seriesByPlugin["classic.on-balance-volume"]!;
    expect(atrSeries.length).toBe(20);
    expect(obvSeries.length).toBe(20);
    for (const pt of atrSeries) {
      if (pt.values.atr !== null) {
        expect(() => assertDecimalStr(pt.values.atr)).not.toThrow();
        expect(pt.values.atr).not.toMatch(/[eE]/);
      }
    }
    for (const pt of obvSeries) {
      if (pt.values.obv !== null) {
        expect(() => assertDecimalStr(pt.values.obv)).not.toThrow();
        expect(pt.values.obv).not.toMatch(/[eE]/);
      }
    }

    core.close();
  });
});
