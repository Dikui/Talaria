/**
 * Contract tests for DeterministicCore online plugin calculation, real-time tick/bar-close
 * evaluation, AlertRule triggering with EvidenceSnapshot freezing, and CoreEventStream.
 * Provenance: Ticket 03, docs/architecture.md §4.2, ADR-0004, ADR-0005.
 * Scale: medium | Kind: spec
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type ChartOverlay,
  type CoreEvent,
  type DataFoundationPort,
  type DerivativeRecord,
  type DeterministicCorePort,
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
  OverlayNotFoundError,
  ScriptOverlayProtectedError,
} from "../src/core-state-store.js";
import { DeterministicCore } from "../src/deterministic-core.js";
import { PluginRegistry } from "../src/plugin-registry.js";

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
  isClosed = true,
): BarRecord {
  return {
    instrumentId: "binance_usdm:BTC/USDT:USDT",
    timeframe: "15m",
    tsEvent: 1_700_000_000_000 + idx * 900_000,
    tsAvailable: 1_700_000_900_000 + idx * 900_000,
    open: assertDecimalStr(open),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("100"),
    isClosed,
  };
}

/**
 * In-memory DataFoundationPort fake replacing DuckDB/Parquet/ccxt DataFoundation for core unit tests.
 */
class FakeDataFoundation implements DataFoundationPort {
  private readonly inst = makeInstrument();
  readonly bars: BarRecord[];
  readonly frozenRequests: Array<{
    options: PitQueryOptions;
    reason: SnapshotReason;
    freezeOptions?: FreezeEvidenceSnapshotOptions;
  }> = [];
  readonly snapshots = new Map<string, EvidenceSnapshot>();
  private readonly streamTicks: MarketTickEvent[] = [];
  private readonly barsBackfilledListeners = new Set<
    (event: {
      readonly instrumentId: string;
      readonly timeframe: Timeframe;
      readonly bars: readonly BarRecord[];
      readonly reason: "gap_heal" | "catchup";
    }) => void
  >();
  private readonly derivativesBackfilledListeners = new Set<
    (event: {
      readonly instrumentId: string;
      readonly derivatives: readonly DerivativeRecord[];
      readonly reason: "warmup" | "history";
    }) => void
  >();

  readonly instruments = {
    get: (id: string) => (id === this.inst.instrumentId ? this.inst : null),
    list: () => [this.inst],
    findBySymbol: (venue: string, symbol: string) =>
      venue === this.inst.venue && symbol === this.inst.symbol ? this.inst : null,
  };

  constructor(initialBars: BarRecord[], streamTicks: MarketTickEvent[] = []) {
    this.bars = [...initialBars];
    this.streamTicks = streamTicks;
  }

  async *subscribeRealtime(
    _instrumentId: string,
    _timeframe: Timeframe,
  ): AsyncIterable<MarketTickEvent> {
    for (const tick of this.streamTicks) {
      yield tick;
    }
  }

  async queryPit(options: PitQueryOptions): Promise<PointInTimeView> {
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
    const snapshotId = `snap-${this.frozenRequests.length}`;
    const snap: EvidenceSnapshot = {
      snapshotId,
      instrumentId: options.instrumentId,
      timeframe: options.timeframe,
      cutoffTs: options.cutoffTs,
      reason,
      sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      createdTs: options.cutoffTs,
      barCount: view.bars.length,
      derivativeCount: 0,
      ...(freezeOptions?.pluginContext !== undefined
        ? { pluginContext: freezeOptions.pluginContext }
        : {}),
      view,
    };
    this.snapshots.set(snapshotId, snap);
    return snap;
  }

  async getEvidenceSnapshot(snapshotId: string): Promise<EvidenceSnapshot | null> {
    return this.snapshots.get(snapshotId) ?? null;
  }

  onBarsBackfilled(
    listener: (event: {
      readonly instrumentId: string;
      readonly timeframe: Timeframe;
      readonly bars: readonly BarRecord[];
      readonly reason: "gap_heal" | "catchup";
    }) => void,
  ): () => void {
    this.barsBackfilledListeners.add(listener);
    return () => {
      this.barsBackfilledListeners.delete(listener);
    };
  }

  emitBarsBackfilled(event: {
    readonly instrumentId: string;
    readonly timeframe: Timeframe;
    readonly bars: readonly BarRecord[];
    readonly reason: "gap_heal" | "catchup";
  }): void {
    for (const listener of this.barsBackfilledListeners) {
      listener(event);
    }
  }

  onDerivativesBackfilled(
    listener: (event: {
      readonly instrumentId: string;
      readonly derivatives: readonly DerivativeRecord[];
      readonly reason: "warmup" | "history";
    }) => void,
  ): () => void {
    this.derivativesBackfilledListeners.add(listener);
    return () => {
      this.derivativesBackfilledListeners.delete(listener);
    };
  }

  emitDerivativesBackfilled(event: {
    readonly instrumentId: string;
    readonly derivatives: readonly DerivativeRecord[];
    readonly reason: "warmup" | "history";
  }): void {
    for (const listener of this.derivativesBackfilledListeners) {
      listener(event);
    }
  }
}

describe("DeterministicCore", () => {
  it("computes active plugin series and overlays via computeChartState and allows runtime param updates", async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const registry = new PluginRegistry({ pluginsDir: path.resolve(here, "../../../plugins") });
    await registry.reload();

    const dataFoundation = new FakeDataFoundation([
      { ...makeBar(0, "10", "12", "9", "10"), takerBuyVolume: assertDecimalStr("60") },
      { ...makeBar(1, "10", "15", "10", "20"), takerBuyVolume: assertDecimalStr("60") },
      { ...makeBar(2, "20", "32", "19", "30"), takerBuyVolume: assertDecimalStr("70") },
      { ...makeBar(3, "30", "52", "29", "50"), takerBuyVolume: assertDecimalStr("65") },
    ]);

    const core = new DeterministicCore({
      dataFoundation,
      registry,
      dbPath: ":memory:",
      now: () => 1_700_005_000_000,
    });

    // Verify structural conformance to DeterministicCorePort
    const port: DeterministicCorePort = core;
    expect(port.executionSeam.mode).toBe("ANALYSIS_ONLY");

    await core.setPluginConfig({
      pluginId: "indicator.orderflow-cvd",
      enabled: true,
      params: { resetWindowBars: 0 },
      updatedTs: 1_700_000_000_000,
    });
    await core.setPluginConfig({
      pluginId: "structure.swing-key-level",
      enabled: false,
      params: {},
      updatedTs: 1_700_000_000_000,
    });
    await core.setPluginConfig({
      pluginId: "structure.fvg",
      enabled: false,
      params: {},
      updatedTs: 1_700_000_000_000,
    });
    await core.setPluginConfig({
      pluginId: "signal.structure-touch",
      enabled: false,
      params: {},
      updatedTs: 1_700_000_000_000,
    });

    const state = await core.computeChartState(
      "binance_usdm:BTC/USDT:USDT",
      "15m",
      1_700_003_600_000,
    );
    expect(state.seriesByPlugin["indicator.orderflow-cvd"]?.map((p) => p.values.cvd)).toEqual([
      "20",
      "40",
      "80",
      "110",
    ]);

    // Update CVD resetWindowBars at runtime to 2 -> immediately reflected without core code changes
    await core.setPluginConfig({
      pluginId: "indicator.orderflow-cvd",
      enabled: true,
      params: { resetWindowBars: 2 },
      updatedTs: 1_700_004_000_000,
    });
    const updatedState = await core.computeChartState(
      "binance_usdm:BTC/USDT:USDT",
      "15m",
      1_700_003_600_000,
    );
    // Rolling 2-bar delta sum at idx 2 = 20 + 40 = 60
    expect(updatedState.seriesByPlugin["indicator.orderflow-cvd"]?.[2]?.values.cvd).toBe("60");
    core.close();
  });

  it("evaluates alerts on ticks and closed bars, freezes EvidenceSnapshot on trigger, and broadcasts CoreEventStream", async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const registry = new PluginRegistry({ pluginsDir: path.resolve(here, "../../../plugins") });
    await registry.reload();

    // Bars 0..2 form confirmed swing high at idx 1 (120) with confirmBars=1
    const bars = [
      makeBar(0, "98", "100", "95", "99"),
      makeBar(1, "99", "120", "98", "110"),
      makeBar(2, "110", "112", "105", "108"),
    ];
    const bar3 = makeBar(3, "108", "126", "107", "125", true);
    const dataFoundation = new FakeDataFoundation(bars);

    const core = new DeterministicCore({
      dataFoundation,
      registry,
      dbPath: ":memory:",
      now: () => 1_700_005_000_000,
    });

    const events: CoreEvent[] = [];
    core.eventStream.subscribe((e) => events.push(e));

    await core.setPluginConfig({
      pluginId: "signal.structure-touch",
      enabled: true,
      params: { confirmBars: 1, tolerancePct: "0", minGapPct: "0" },
      updatedTs: 1_700_000_000_000,
    });
    await core.setPluginConfig({
      pluginId: "indicator.orderflow-cvd",
      enabled: false,
      params: {},
      updatedTs: 1_700_000_000_000,
    });
    await core.setPluginConfig({
      pluginId: "structure.swing-key-level",
      enabled: true,
      params: { confirmBars: 1, maxLevels: 12 },
      updatedTs: 1_700_000_000_000,
    });
    await core.setPluginConfig({
      pluginId: "structure.fvg",
      enabled: false,
      params: {},
      updatedTs: 1_700_000_000_000,
    });

    const humanLevel: ChartOverlay = {
      overlayId: "ov-key-120",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      kind: "key_level",
      source: "HUMAN",
      title: "Key Resistance 120",
      geometry: { kind: "key_level", price: assertDecimalStr("120"), startTs: 1_700_000_000_000 },
      lineage: [],
      createdTs: 1_700_000_000_000,
      updatedTs: 1_700_000_000_000,
      active: true,
    };
    await core.upsertOverlay(humanLevel);

    await core.upsertAlertRule({
      alertId: "rule-price-above",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      name: "Price > 120",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("120") },
      enabled: true,
      cooldownMs: 60_000,
      createdTs: 1_700_000_000_000,
      updatedTs: 1_700_000_000_000,
    });
    await core.upsertAlertRule({
      alertId: "rule-overlay-touch",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      name: "Touch key 120",
      condition: { kind: "overlay_touch", overlayId: "ov-key-120", toleranceTicks: 0 },
      enabled: true,
      cooldownMs: 60_000,
      createdTs: 1_700_000_000_000,
      updatedTs: 1_700_000_000_000,
    });
    await core.upsertAlertRule({
      alertId: "rule-signal-break",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      name: "Signal break up",
      condition: {
        kind: "plugin_signal",
        pluginId: "signal.structure-touch",
        signalName: "structure_break_up",
      },
      enabled: true,
      cooldownMs: 60_000,
      createdTs: 1_700_000_000_000,
      updatedTs: 1_700_000_000_000,
    });

    // Tick 1 (unclosed bar at 108) establishes prior price below 120 without triggering
    const unclosedTick: MarketTickEvent = {
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      tsEvent: bar3.tsEvent,
      tsAvailable: bar3.tsAvailable - 10_000,
      bar: makeBar(3, "108", "110", "107", "108", false),
      isBarClosed: false,
    };
    expect(await core.processMarketTick(unclosedTick)).toEqual([]);

    // Append closed bar3 to dataFoundation and process bar-close tick
    dataFoundation.bars.push(bar3);
    const triggers = await core.processMarketTick({
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      tsEvent: bar3.tsEvent,
      tsAvailable: bar3.tsAvailable,
      bar: bar3,
      isBarClosed: true,
    });

    expect(triggers).toHaveLength(3);
    expect(dataFoundation.frozenRequests).toHaveLength(3);
    expect(dataFoundation.frozenRequests.every((r) => r.reason === "ALERT_TRIGGER")).toBe(true);
    expect(triggers.map((t) => t.alertId).sort()).toEqual([
      "rule-overlay-touch",
      "rule-price-above",
      "rule-signal-break",
    ]);
    expect(await core.listAlertTriggers(10)).toHaveLength(3);
    expect(events.some((e) => e.type === "alert.triggered")).toBe(true);
    expect(events.some((e) => e.type === "plugin.evaluated")).toBe(true);

    core.close();
  });

  it("consumes subscribeRealtime stream and preserves human override over re-evaluated deterministic overlays", async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const registry = new PluginRegistry({ pluginsDir: path.resolve(here, "../../../plugins") });
    await registry.reload();

    const bars = [
      makeBar(0, "98", "100", "95", "99"),
      makeBar(1, "99", "120", "98", "110"),
      makeBar(2, "110", "112", "105", "108"),
    ];
    const bar3 = makeBar(3, "108", "115", "107", "112", true);
    const dataFoundation = new FakeDataFoundation(
      [...bars, bar3],
      [
        {
          instrumentId: "binance_usdm:BTC/USDT:USDT",
          timeframe: "15m",
          tsEvent: bar3.tsEvent,
          tsAvailable: bar3.tsAvailable,
          bar: bar3,
          isBarClosed: true,
        },
      ],
    );

    const core = new DeterministicCore({
      dataFoundation,
      registry,
      dbPath: ":memory:",
      now: () => 1_700_005_000_000,
    });

    await core.setPluginConfig({
      pluginId: "structure.swing-key-level",
      enabled: true,
      params: { confirmBars: 1, maxLevels: 12 },
      updatedTs: 1_700_000_000_000,
    });
    for (const p of registry.list()) {
      if (p.manifest.id !== "structure.swing-key-level") {
        await core.setPluginConfig({
          pluginId: p.manifest.id,
          enabled: false,
          params: {},
          updatedTs: 1_700_000_000_000,
        });
      }
    }

    // First compute persists the deterministic swing high overlay
    await core.computeChartState("binance_usdm:BTC/USDT:USDT", "15m", bars[2]!.tsAvailable, {
      persistOverlays: true,
    });
    const detOverlays = await core.listOverlays("binance_usdm:BTC/USDT:USDT", "15m");
    expect(detOverlays).toHaveLength(1);
    const detId = detOverlays[0]!.overlayId;

    // Human edits the deterministic overlay
    const humanVersion = await core.editOverlayAsHuman(detId, {
      geometry: { kind: "key_level", price: assertDecimalStr("121"), startTs: bars[1]!.tsEvent },
      editedBy: "trader-1",
      editedTs: 1_700_003_000_000,
    });

    // Running realtime stream processes bar3 and re-computes swing-key-level,
    // which must NOT reactivate or overwrite the hidden deterministic overlay,
    // AND computeChartState / plugin.evaluated must not leak the superseded deterministic overlay.
    const eventsAfterHuman: CoreEvent[] = [];
    core.eventStream.subscribe((e) => eventsAfterHuman.push(e));
    await core.consumeRealtimeOnce("binance_usdm:BTC/USDT:USDT", "15m");

    const activeAfter = await core.listOverlays("binance_usdm:BTC/USDT:USDT", "15m");
    expect(activeAfter.find((o) => o.overlayId === humanVersion.overlayId)?.source).toBe("HUMAN");
    // Original SCRIPT overlay stayed active upon human edit; syncScriptOverlays then retired it as superseded (preserved in history)
    const allAfter = await core.listOverlays("binance_usdm:BTC/USDT:USDT", "15m", {
      includeInactive: true,
    });
    expect(allAfter.find((o) => o.overlayId === detId)).toBeDefined();

    const evaluatedEvt = eventsAfterHuman.find(
      (e) => e.type === "plugin.evaluated" && e.pluginId === "structure.swing-key-level",
    );
    expect(evaluatedEvt?.type === "plugin.evaluated" && evaluatedEvt.overlays).toEqual([]);

    // Disabling the plugin triggers recompute of tracked view; both untouched SCRIPT original and HUMAN fork remain preserved
    await core.setPluginConfig({
      pluginId: "structure.swing-key-level",
      enabled: false,
      params: {},
      updatedTs: 1_700_004_000_000,
    });
    expect(
      (await core.listOverlays("binance_usdm:BTC/USDT:USDT", "15m")).some(
        (o) => o.overlayId === humanVersion.overlayId && o.source === "HUMAN",
      ),
    ).toBe(true);

    core.close();
  });

  it("evaluates log-scale trendline overlay_touch and prevents first-tick false cross without bar crossing", async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const registry = new PluginRegistry({ pluginsDir: path.resolve(here, "../../../plugins") });
    await registry.reload();

    const dataFoundation = new FakeDataFoundation([makeBar(0, "100", "105", "95", "102")]);
    const core = new DeterministicCore({
      dataFoundation,
      registry,
      dbPath: ":memory:",
      now: () => 1_700_005_000_000,
    });
    for (const id of registry.list().map((p) => p.manifest.id)) {
      await core.setPluginConfig({
        pluginId: id,
        enabled: false,
        params: {},
        updatedTs: 1_700_000_000_000,
      });
    }

    // Log trendline from (t=0, price=100) to (t=2*900_000, price=400); midpoint at t=900_000 is sqrt(100*400) = 200
    const t0 = 1_700_000_000_000;
    await core.upsertOverlay({
      overlayId: "ov-log-line",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      kind: "trendline",
      source: "HUMAN",
      title: "Log Trendline",
      geometry: {
        kind: "trendline",
        start: { ts: t0, price: assertDecimalStr("100") },
        end: { ts: t0 + 2 * 900_000, price: assertDecimalStr("400") },
        priceScaleMode: "log",
      },
      lineage: [],
      createdTs: t0,
      updatedTs: t0,
      active: true,
    });

    await core.upsertAlertRule({
      alertId: "rule-log-touch",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      name: "Log touch",
      condition: { kind: "overlay_touch", overlayId: "ov-log-line", toleranceTicks: 1 },
      enabled: true,
      cooldownMs: 60_000,
      createdTs: t0,
      updatedTs: t0,
    });

    await core.upsertAlertRule({
      alertId: "rule-no-false-cross",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      name: "Cross above 150",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("150") },
      enabled: true,
      cooldownMs: 60_000,
      createdTs: t0,
      updatedTs: t0,
    });

    // Bar 1 opens at 195 (> 150 already, so NOT a cross_above 150), touches log-interpolated 200
    const bar1 = makeBar(1, "195", "200.05", "194", "199", false);
    const triggers = await core.processMarketTick({
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      tsEvent: bar1.tsEvent,
      tsAvailable: bar1.tsAvailable,
      bar: bar1,
      isBarClosed: false,
    });

    expect(triggers.map((t) => t.alertId)).toEqual(["rule-log-touch"]);
    core.close();
  });

  it("does not false-trigger mid-bar armed overlay_touch on pre-arm bar extremes (W30 regression)", async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const registry = new PluginRegistry({ pluginsDir: path.resolve(here, "../../../plugins") });
    await registry.reload();

    const barOpenTs = Date.UTC(2026, 11, 19, 0, 0, 0);
    const armTs = Date.UTC(2026, 11, 19, 1, 30, 5, 821);
    const make4hTick = (tsAvailable: number, close: string, low = "45688.4", high = "46980"): MarketTickEvent => ({
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "4h",
      tsEvent: barOpenTs,
      tsAvailable,
      isBarClosed: false,
      bar: {
        instrumentId: "binance_usdm:BTC/USDT:USDT",
        timeframe: "4h",
        tsEvent: barOpenTs,
        tsAvailable,
        open: assertDecimalStr("46000"),
        high: assertDecimalStr(high),
        low: assertDecimalStr(low),
        close: assertDecimalStr(close),
        volume: assertDecimalStr("1000"),
        isClosed: false,
      },
    });

    // Case A: Prior tick established sameBarExtreme before rule was armed mid-bar
    const dfWarm = new FakeDataFoundation([]);
    const coreWarm = new DeterministicCore({
      dataFoundation: dfWarm,
      registry,
      dbPath: ":memory:",
      now: () => armTs,
    });
    for (const id of registry.list().map((p) => p.manifest.id)) {
      await coreWarm.setPluginConfig({ pluginId: id, enabled: false, params: {}, updatedTs: barOpenTs });
    }
    expect(await coreWarm.processMarketTick(make4hTick(armTs - 5_000, "46815"))).toEqual([]);

    await coreWarm.upsertOverlay({
      overlayId: "ov-w30",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "4h",
      kind: "key_level",
      source: "AI",
      title: "Support 46168.9",
      geometry: { kind: "key_level", price: assertDecimalStr("46168.9"), startTs: barOpenTs - 14_400_000 },
      lineage: [],
      createdTs: armTs,
      updatedTs: armTs,
      active: true,
    });
    await coreWarm.upsertAlertRule({
      alertId: "rule-w30",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "4h",
      name: "Touch 46168.9",
      condition: { kind: "overlay_touch", overlayId: "ov-w30", toleranceTicks: 10 },
      enabled: true,
      cooldownMs: 60_000,
      createdTs: armTs,
      updatedTs: armTs,
    });

    // Tick 0.227s later at 46818.6 (same cumulative low 45688.4) must NOT trigger
    expect(await coreWarm.processMarketTick(make4hTick(armTs + 227, "46818.6"))).toEqual([]);
    // Subsequent pullback to 46169.5 (within 10 ticks of 46168.9 at priceTick=0.1) MUST trigger
    const pullbackTriggers = await coreWarm.processMarketTick(make4hTick(armTs + 60_000, "46169.5"));
    expect(pullbackTriggers.map((t) => t.alertId)).toEqual(["rule-w30"]);
    coreWarm.close();

    // Case B: Cold-start (sameBarExtreme === undefined) after rule armed mid-bar
    const dfCold = new FakeDataFoundation([]);
    const coreCold = new DeterministicCore({
      dataFoundation: dfCold,
      registry,
      dbPath: ":memory:",
      now: () => armTs,
    });
    for (const id of registry.list().map((p) => p.manifest.id)) {
      await coreCold.setPluginConfig({ pluginId: id, enabled: false, params: {}, updatedTs: barOpenTs });
    }
    await coreCold.upsertOverlay({
      overlayId: "ov-w30-cold",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "4h",
      kind: "key_level",
      source: "AI",
      title: "Support 46168.9",
      geometry: { kind: "key_level", price: assertDecimalStr("46168.9"), startTs: barOpenTs - 14_400_000 },
      lineage: [],
      createdTs: armTs,
      updatedTs: armTs,
      active: true,
    });
    await coreCold.upsertAlertRule({
      alertId: "rule-w30-cold",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "4h",
      name: "Touch 46168.9",
      condition: { kind: "overlay_touch", overlayId: "ov-w30-cold", toleranceTicks: 10 },
      enabled: true,
      cooldownMs: 60_000,
      createdTs: armTs,
      updatedTs: armTs,
    });
    expect(await coreCold.processMarketTick(make4hTick(armTs + 227, "46818.6"))).toEqual([]);
    const coldPullback = await coreCold.processMarketTick(make4hTick(armTs + 60_000, "46169.5"));
    expect(coldPullback.map((t) => t.alertId)).toEqual(["rule-w30-cold"]);
    coreCold.close();
  });

  it("forwards DataFoundation onBarsBackfilled events onto core.eventStream", async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const registry = new PluginRegistry({ pluginsDir: path.resolve(here, "../../../plugins") });
    await registry.reload();

    const b0 = makeBar(0, "100", "105", "99", "102");
    const df = new FakeDataFoundation([b0]);
    const core = new DeterministicCore({
      dataFoundation: df,
      registry,
      dbPath: ":memory:",
      now: () => 1_700_009_000_000,
    });

    const events: CoreEvent[] = [];
    core.eventStream.subscribe((event) => events.push(event));

    const healedBar = makeBar(1, "102", "108", "101", "107");
    df.emitBarsBackfilled({
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      bars: [healedBar],
      reason: "gap_heal",
    });

    expect(events).toEqual([
      {
        type: "market.bars_backfilled",
        tsUtc: 1_700_009_000_000,
        instrumentId: "binance_usdm:BTC/USDT:USDT",
        timeframe: "15m",
        bars: [healedBar],
        reason: "gap_heal",
      },
    ]);

    core.close();

    // Closed core must not emit further backfilled events
    df.emitBarsBackfilled({
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      bars: [healedBar],
      reason: "catchup",
    });
    expect(events).toHaveLength(1);
  });

  it("forwards DataFoundation onDerivativesBackfilled events onto core.eventStream", async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const registry = new PluginRegistry({ pluginsDir: path.resolve(here, "../../../plugins") });
    await registry.reload();

    const b0 = makeBar(0, "100", "105", "99", "102");
    const df = new FakeDataFoundation([b0]);
    const core = new DeterministicCore({
      dataFoundation: df,
      registry,
      dbPath: ":memory:",
      now: () => 1_700_009_500_000,
    });

    const events: CoreEvent[] = [];
    core.eventStream.subscribe((event) => events.push(event));

    const warmedDeriv: DerivativeRecord = {
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      kind: "open_interest_value",
      granularity: "15m",
      tsEvent: 1_700_000_000_000,
      tsAvailable: 1_700_009_400_000,
      value: assertDecimalStr("950000000"),
    };
    df.emitDerivativesBackfilled({
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      derivatives: [warmedDeriv],
      reason: "warmup",
    });

    expect(events).toEqual([
      {
        type: "market.derivatives_backfilled",
        tsUtc: 1_700_009_500_000,
        instrumentId: "binance_usdm:BTC/USDT:USDT",
        derivatives: [warmedDeriv],
        reason: "warmup",
      },
    ]);

    core.close();

    df.emitDerivativesBackfilled({
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      derivatives: [warmedDeriv],
      reason: "history",
    });
    expect(events).toHaveLength(1);
  });

  it("deduplicates unclosed price_cross_above/below pullbacks (99 -> 101 -> 99 -> 99) while preserving closed-bar OHLC range checks (P1-9, P1-10)", async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const registry = new PluginRegistry({ pluginsDir: path.resolve(here, "../../../plugins") });
    await registry.reload();

    const df = new FakeDataFoundation([makeBar(0, "98", "100", "95", "99")]);
    const core = new DeterministicCore({
      dataFoundation: df,
      registry,
      dbPath: ":memory:",
      defaultPluginEnabled: false,
      now: () => 1_700_005_000_000,
    });

    await core.upsertAlertRule({
      alertId: "rule-cross-above-100",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      name: "Cross above 100",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("100") },
      enabled: true,
      cooldownMs: 0,
      createdTs: 1_700_000_000_000,
      updatedTs: 1_700_000_000_000,
    });

    await core.upsertAlertRule({
      alertId: "rule-cross-below-90",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      name: "Cross below 90",
      condition: { kind: "price_cross_below", threshold: assertDecimalStr("90") },
      enabled: true,
      cooldownMs: 0,
      createdTs: 1_700_000_000_000,
      updatedTs: 1_700_000_000_000,
    });

    const mkTick = (
      idx: number,
      open: string,
      high: string,
      low: string,
      close: string,
      isBarClosed: boolean,
      offsetMs: number,
    ): MarketTickEvent => {
      const bar = makeBar(idx, open, high, low, close, isBarClosed);
      return {
        instrumentId: bar.instrumentId,
        timeframe: bar.timeframe,
        tsEvent: bar.tsEvent,
        tsAvailable: bar.tsEvent + offsetMs,
        bar,
        isBarClosed,
      };
    };

    // Unclosed bar 1: 99 -> 101 -> 99 -> 99 (barHigh stays 101 across ticks 2..4)
    expect(await core.processMarketTick(mkTick(1, "99", "99", "99", "99", false, 1000))).toEqual([]);
    const t2 = await core.processMarketTick(mkTick(1, "99", "101", "99", "101", false, 2000));
    expect(t2.map((t) => t.alertId)).toEqual(["rule-cross-above-100"]);
    expect(t2[0]?.prevClose).toBe("99");
    expect(t2[0]?.triggerBar?.close).toBe("101");

    // Pullback to 99 and flat 99 on the same unclosed bar must NOT re-trigger
    expect(await core.processMarketTick(mkTick(1, "99", "101", "99", "99", false, 3000))).toEqual([]);
    expect(await core.processMarketTick(mkTick(1, "99", "101", "99", "99", false, 4000))).toEqual([]);

    // Same for price_cross_below(90): 91 -> 89 -> 91 -> 91
    expect(await core.processMarketTick(mkTick(2, "91", "91", "91", "91", false, 1000))).toEqual([]);
    const b2 = await core.processMarketTick(mkTick(2, "91", "91", "89", "89", false, 2000));
    expect(b2.map((t) => t.alertId)).toEqual(["rule-cross-below-90"]);
    expect(await core.processMarketTick(mkTick(2, "91", "91", "89", "91", false, 3000))).toEqual([]);
    expect(await core.processMarketTick(mkTick(2, "91", "91", "89", "91", false, 4000))).toEqual([]);

    // Closed bar (without prior intrabar cross) preserves OHLC range wick check
    const closedWick = await core.processMarketTick(
      mkTick(3, "95", "102", "94", "98", true, 900_000),
    );
    expect(closedWick.map((t) => t.alertId)).toEqual(["rule-cross-above-100"]);

    const stored = await core.listAlertTriggers(10);
    expect(stored).toHaveLength(3);
    expect(stored.every((s) => s.triggerBar !== undefined && s.prevClose !== undefined)).toBe(true);
    core.close();
  });

  it("recovers startRealtimeStream after a tick processing failure, cleans up old iterator, and processes subsequent ticks (P1-6)", async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const registry = new PluginRegistry({ pluginsDir: path.resolve(here, "../../../plugins") });
    await registry.reload();

    const baseDf = new FakeDataFoundation([makeBar(0, "95", "96", "94", "95")]);
    const ticks: MarketTickEvent[] = [
      {
        instrumentId: "binance_usdm:BTC/USDT:USDT",
        timeframe: "15m",
        tsEvent: 1_700_000_900_000,
        tsAvailable: 1_700_000_901_000,
        bar: makeBar(1, "95", "96", "94", "96", false),
        isBarClosed: false,
      },
      {
        instrumentId: "binance_usdm:BTC/USDT:USDT",
        timeframe: "15m",
        tsEvent: 1_700_000_900_000,
        tsAvailable: 1_700_000_902_000,
        bar: makeBar(1, "95", "105", "94", "105", false),
        isBarClosed: false,
      },
      {
        instrumentId: "binance_usdm:BTC/USDT:USDT",
        timeframe: "15m",
        tsEvent: 1_700_000_900_000,
        tsAvailable: 1_700_000_903_000,
        bar: makeBar(1, "95", "108", "94", "108", false),
        isBarClosed: false,
      },
    ];

    let subscribeCalls = 0;
    let returnCalls = 0;
    let remainingTicks = [...ticks];

    const df: DataFoundationPort = {
      instruments: baseDf.instruments,
      queryPit: baseDf.queryPit.bind(baseDf),
      freezeEvidenceSnapshot: baseDf.freezeEvidenceSnapshot.bind(baseDf),
      getEvidenceSnapshot: baseDf.getEvidenceSnapshot.bind(baseDf),
      subscribeRealtime(): AsyncIterable<MarketTickEvent> {
        subscribeCalls += 1;
        return {
          [Symbol.asyncIterator](): AsyncIterator<MarketTickEvent> {
            return {
              async next(): Promise<IteratorResult<MarketTickEvent>> {
                const nextTick = remainingTicks.shift();
                if (!nextTick) {
                  return { value: undefined, done: true };
                }
                return { value: nextTick, done: false };
              },
              async return(): Promise<IteratorResult<MarketTickEvent>> {
                returnCalls += 1;
                return { value: undefined, done: true };
              },
            };
          },
        };
      },
    };

    const core = new DeterministicCore({
      dataFoundation: df,
      registry,
      dbPath: ":memory:",
      defaultPluginEnabled: false,
      streamRetryBaseMs: 20,
      maxStreamRetries: 3,
      now: () => 1_700_005_000_000,
    });

    const events: CoreEvent[] = [];
    core.eventStream.subscribe((e) => events.push(e));

    await core.upsertAlertRule({
      alertId: "rule-recover-100",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      name: "Recover cross 100",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("100") },
      enabled: true,
      cooldownMs: 0,
      createdTs: 1_700_000_000_000,
      updatedTs: 1_700_000_000_000,
    });

    // Fail processing on the very first tick only
    const originalProcess = core.processMarketTick.bind(core);
    let failedOnce = false;
    core.processMarketTick = async (tick) => {
      if (!failedOnce) {
        failedOnce = true;
        throw new Error("Transient tick processing error");
      }
      return originalProcess(tick);
    };

    await core.setFocusedStreams([
      { instrumentId: "binance_usdm:BTC/USDT:USDT", timeframe: "15m" },
    ]);

    await new Promise((r) => setTimeout(r, 120));

    expect(subscribeCalls).toBeGreaterThanOrEqual(2);
    expect(returnCalls).toBeGreaterThanOrEqual(1);
    expect(
      events.some(
        (e) =>
          e.type === "feed.status" &&
          e.status.mode === "RECONNECTING" &&
          e.status.reconnectAttempt === 1,
      ),
    ).toBe(true);
    expect(
      events.some(
        (e) => e.type === "market.tick" && e.tick.bar.close === "108",
      ),
    ).toBe(true);
    expect(
      events.some(
        (e) => e.type === "alert.triggered" && e.trigger.alertId === "rule-recover-100",
      ),
    ).toBe(true);

    core.close();
  });

  it("isolates read-only computeChartState from trackedViews and plugin.evaluated broadcasts (P2-1)", async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const registry = new PluginRegistry({ pluginsDir: path.resolve(here, "../../../plugins") });
    await registry.reload();

    const bar0 = makeBar(0, "10", "12", "9", "10");
    const bar1 = makeBar(1, "10", "22", "10", "20");
    const bar2 = makeBar(2, "20", "32", "19", "30");
    const df = new FakeDataFoundation([bar0, bar1, bar2]);

    const core = new DeterministicCore({
      dataFoundation: df,
      registry,
      dbPath: ":memory:",
      defaultPluginEnabled: false,
      now: () => 1_700_005_000_000,
    });
    await core.setPluginConfig({
      pluginId: "indicator.orderflow-cvd",
      enabled: true,
      params: { resetWindowBars: 2 },
      updatedTs: 1_700_000_000_000,
    });

    const events: CoreEvent[] = [];
    core.eventStream.subscribe((e) => events.push(e));

    // Live bar-close tick establishes tracked view at bar2.tsAvailable
    await core.processMarketTick({
      instrumentId: bar2.instrumentId,
      timeframe: bar2.timeframe,
      tsEvent: bar2.tsEvent,
      tsAvailable: bar2.tsAvailable,
      bar: bar2,
      isBarClosed: true,
    });
    const liveEvalCount = events.filter((e) => e.type === "plugin.evaluated").length;
    expect(liveEvalCount).toBe(1);

    // Read-only historical query at bar0.tsAvailable must NOT emit plugin.evaluated or overwrite trackedViews
    const historical = await core.computeChartState(
      bar0.instrumentId,
      bar0.timeframe,
      bar0.tsAvailable,
    );
    expect(historical.cutoffTs).toBe(bar0.tsAvailable);
    expect(events.filter((e) => e.type === "plugin.evaluated")).toHaveLength(1);

    // Subsequent setPluginConfig recomputes tracked live view at bar2.tsAvailable (NOT historical bar0.tsAvailable)
    await core.setPluginConfig({
      pluginId: "indicator.orderflow-cvd",
      enabled: true,
      params: { resetWindowBars: 3 },
      updatedTs: 1_700_001_000_000,
    });
    const evalEvents = events.filter(
      (e): e is Extract<CoreEvent, { type: "plugin.evaluated" }> => e.type === "plugin.evaluated",
    );
    expect(evalEvents).toHaveLength(2);
    expect(evalEvents[1]?.cutoffTs).toBe(bar2.tsAvailable);

    core.close();
  });

  it("persists LATCHED_STOP mode across DeterministicCore restarts and requires HUMAN to release (P2-3)", async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "talaria-latch-core-"));
    const dbPath = path.join(tempDir, "core_state.sqlite");
    try {
      const df = new FakeDataFoundation([makeBar(0, "100", "105", "95", "102")]);

      const core1 = new DeterministicCore({
        dataFoundation: df,
        dbPath,
        defaultPluginEnabled: false,
        now: () => 1_700_000_000_000,
      });
      expect(core1.executionSeam.mode).toBe("ANALYSIS_ONLY");
      await core1.executionSeam.triggerLatchingStop("anomaly", "external-agent");
      expect(core1.executionSeam.mode).toBe("LATCHED_STOP");
      core1.close();

      const core2 = new DeterministicCore({
        dataFoundation: df,
        dbPath,
        defaultPluginEnabled: false,
        now: () => 1_700_000_100_000,
      });
      expect(core2.executionSeam.mode).toBe("LATCHED_STOP");
      await expect(
        core2.executionSeam.releaseLatchingStop("external-agent", "EXTERNAL_AGENT"),
      ).rejects.toThrow(/HUMAN/);
      expect(core2.executionSeam.mode).toBe("LATCHED_STOP");

      await core2.executionSeam.releaseLatchingStop("trader-1", "HUMAN");
      expect(core2.executionSeam.mode).toBe("ANALYSIS_ONLY");
      core2.close();

      const core3 = new DeterministicCore({
        dataFoundation: df,
        dbPath,
        defaultPluginEnabled: false,
        now: () => 1_700_000_200_000,
      });
      expect(core3.executionSeam.mode).toBe("ANALYSIS_ONLY");
      core3.close();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("deactivates non-SCRIPT overlays with overlay.updated broadcast and rejects SCRIPT overlays", async () => {
    const baseTs = 1_700_000_000_000;
    let clock = baseTs;
    const df = new FakeDataFoundation([makeBar(0, "100", "105", "95", "102")]);
    const core = new DeterministicCore({
      dataFoundation: df,
      dbPath: ":memory:",
      defaultPluginEnabled: false,
      now: () => {
        clock += 1000;
        return clock;
      },
    });

    const events: CoreEvent[] = [];
    const unsubscribe = core.eventStream.subscribe((evt) => events.push(evt));

    const mkOverlay = (
      overlayId: string,
      source: ChartOverlay["source"],
      pluginId?: string,
    ): ChartOverlay => ({
      overlayId,
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      kind: "key_level",
      source,
      title: overlayId,
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("101"),
        startTs: baseTs,
      },
      lineage: [],
      ...(pluginId ? { pluginId } : {}),
      createdTs: baseTs,
      updatedTs: baseTs,
      active: true,
    });

    await core.upsertOverlay(mkOverlay("ov-human", "HUMAN"));
    await core.upsertOverlay(mkOverlay("ov-ai-1", "AI"));
    await core.upsertOverlay(mkOverlay("ov-ai-2", "AI"));
    await core.upsertOverlay(mkOverlay("ov-script", "SCRIPT", "structure.swing"));
    events.length = 0;

    for (const id of ["ov-human", "ov-ai-1", "ov-ai-2"]) {
      const deactivated = await core.deactivateOverlay(id);
      expect(deactivated.active).toBe(false);
    }

    const updatedIds = events
      .filter((e): e is Extract<CoreEvent, { type: "overlay.updated" }> => e.type === "overlay.updated")
      .map((e) => ({ id: e.overlay.overlayId, active: e.overlay.active }));
    expect(updatedIds).toEqual([
      { id: "ov-human", active: false },
      { id: "ov-ai-1", active: false },
      { id: "ov-ai-2", active: false },
    ]);

    await expect(core.deactivateOverlay("ov-script")).rejects.toThrow(
      ScriptOverlayProtectedError,
    );
    await expect(core.deactivateOverlay("ov-missing")).rejects.toThrow(OverlayNotFoundError);
    expect(events).toHaveLength(3);

    expect((await core.listOverlays("binance_usdm:BTC/USDT:USDT", "15m")).map((o) => o.overlayId)).toEqual([
      "ov-script",
    ]);
    expect(
      await core.listOverlays("binance_usdm:BTC/USDT:USDT", "15m", { includeInactive: true }),
    ).toHaveLength(4);

    unsubscribe();
    core.close();
  });

  // Provenance: Ticket 01 (Part 3), spec.md §3.2 | Scale: medium | Kind: spec
  it("supplies extraTimeframeBars via resolveDataRequirements and manifest.dataRequirements without leaking unclosed HTF bars", async () => {
    const h4Start = 1_700_006_400_000;
    const h4SecondStart = h4Start + 14_400_000;
    const cutoffBeforeH4SecondClose = h4SecondStart + 900_000; // 15m bar closed, 4h #2 still open

    const m15ClosedBar: BarRecord = {
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      tsEvent: h4SecondStart,
      tsAvailable: cutoffBeforeH4SecondClose,
      open: assertDecimalStr("50000"),
      high: assertDecimalStr("50100"),
      low: assertDecimalStr("49950"),
      close: assertDecimalStr("50050"),
      volume: assertDecimalStr("25"),
      isClosed: true,
    };
    const h4ClosedBar: BarRecord = {
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "4h",
      tsEvent: h4Start,
      tsAvailable: h4SecondStart,
      open: assertDecimalStr("49000"),
      high: assertDecimalStr("50000"),
      low: assertDecimalStr("48900"),
      close: assertDecimalStr("49980"),
      volume: assertDecimalStr("300"),
      isClosed: true,
    };
    // Spoofed/in-progress 4h bar whose window hasn't closed at cutoffBeforeH4SecondClose
    const h4UnclosedWindowBar: BarRecord = {
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "4h",
      tsEvent: h4SecondStart,
      tsAvailable: cutoffBeforeH4SecondClose,
      open: assertDecimalStr("49980"),
      high: assertDecimalStr("51000"),
      low: assertDecimalStr("49900"),
      close: assertDecimalStr("50900"),
      volume: assertDecimalStr("400"),
      isClosed: true,
    };

    const df = new FakeDataFoundation([m15ClosedBar, h4ClosedBar, h4UnclosedWindowBar]);
    const registry = new PluginRegistry();
    registry.registerPlugin({
      manifest: {
        id: "indicator.mtf-dynamic",
        version: "0.1.0",
        kind: "indicator",
        displayName: "MTF Dynamic",
        paramsSchema: {
          htf: { type: "enum", label: "HTF", defaultValue: "4h", options: ["4h", "1d"] },
        },
        dataRequirements: { extraTimeframes: ["1d"] },
      },
      resolveDataRequirements(params) {
        return { extraTimeframes: [params.htf as Timeframe] };
      },
      compute(ctx) {
        const h4 = ctx.getTimeframeBars("4h");
        const lastH4 = h4[h4.length - 1];
        return {
          series: {
            h4Close: lastH4
              ? [{ tsEvent: ctx.bars[ctx.bars.length - 1]!.tsEvent, value: lastH4.close }]
              : [],
          },
        };
      },
    });

    const core = new DeterministicCore({
      dataFoundation: df,
      registry,
      now: () => cutoffBeforeH4SecondClose,
    });
    await core.setPluginConfig({
      pluginId: "indicator.mtf-dynamic",
      enabled: true,
      params: { htf: "4h" },
      updatedTs: cutoffBeforeH4SecondClose,
    });

    const state = await core.computeChartState(
      "binance_usdm:BTC/USDT:USDT",
      "15m",
      cutoffBeforeH4SecondClose,
    );
    expect(state.seriesByPlugin["indicator.mtf-dynamic"]).toEqual([
      { tsEvent: h4SecondStart, values: { h4Close: "49980" } },
    ]);

    // Also verify closed tick path (processMarketTick)
    const next15mCloseTs = h4SecondStart + 14_400_000;
    df.bars.push({
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      tsEvent: next15mCloseTs - 900_000,
      tsAvailable: next15mCloseTs,
      open: assertDecimalStr("50050"),
      high: assertDecimalStr("50950"),
      low: assertDecimalStr("50000"),
      close: assertDecimalStr("50900"),
      volume: assertDecimalStr("30"),
      isClosed: true,
    });
    const evaluatedEvents: Array<{ pluginId: string; series: readonly unknown[] }> = [];
    const unsub = core.eventStream.subscribe((ev) => {
      if (ev.type === "plugin.evaluated") {
        evaluatedEvents.push({ pluginId: ev.pluginId, series: ev.series });
      }
    });

    await core.processMarketTick({
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      tsEvent: next15mCloseTs - 900_000,
      tsAvailable: next15mCloseTs,
      isBarClosed: true,
      bar: df.bars[df.bars.length - 1]!,
    });
    expect(evaluatedEvents).toHaveLength(1);
    expect(evaluatedEvents[0]?.series).toEqual([
      { tsEvent: next15mCloseTs - 900_000, values: { h4Close: "50900" } },
    ]);

    unsub();
    core.close();
  });

  // Provenance: Ticket 01 (Part 3), spec.md §3.3 | Scale: medium | Kind: spec
  it("passes current pluginContext when freezing ALERT_TRIGGER EvidenceSnapshot", async () => {
    const b0 = makeBar(0, "100", "105", "99", "102");
    const df = new FakeDataFoundation([b0]);
    const registry = new PluginRegistry();
    registry.registerPlugin({
      manifest: {
        id: "indicator.alpha",
        version: "1.2.3",
        kind: "indicator",
        displayName: "Alpha",
        paramsSchema: {
          length: { type: "integer", label: "Length", defaultValue: 14, min: 1, max: 100 },
        },
      },
      compute: () => ({}),
    });
    registry.registerPlugin({
      manifest: {
        id: "structure.beta",
        version: "0.4.0",
        kind: "structure",
        displayName: "Beta",
        paramsSchema: {
          mode: { type: "enum", label: "Mode", defaultValue: "strict", options: ["strict", "loose"] },
        },
      },
      compute: () => ({}),
    });

    const core = new DeterministicCore({ dataFoundation: df, registry, now: () => b0.tsAvailable });
    await core.setPluginConfig({
      pluginId: "indicator.alpha",
      enabled: true,
      params: { length: 21 },
      updatedTs: b0.tsAvailable,
    });
    await core.setPluginConfig({
      pluginId: "structure.beta",
      enabled: false,
      params: { mode: "loose" },
      updatedTs: b0.tsAvailable,
    });

    await core.upsertAlertRule({
      alertId: "alert-plugin-ctx",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      name: "Price > 103",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("103") },
      enabled: true,
      cooldownMs: 0,
      createdTs: b0.tsAvailable,
      updatedTs: b0.tsAvailable,
    });

    const tick1Bar = makeBar(1, "102", "106", "101", "105");
    df.bars.push(tick1Bar);
    await core.processMarketTick({
      instrumentId: tick1Bar.instrumentId,
      timeframe: tick1Bar.timeframe,
      tsEvent: tick1Bar.tsEvent,
      tsAvailable: tick1Bar.tsAvailable,
      isBarClosed: true,
      bar: tick1Bar,
    });

    expect(df.frozenRequests).toHaveLength(1);
    expect(df.frozenRequests[0]?.reason).toBe("ALERT_TRIGGER");
    expect(df.frozenRequests[0]?.freezeOptions?.pluginContext).toEqual([
      {
        pluginId: "indicator.alpha",
        version: "1.2.3",
        enabled: true,
        params: { length: 21 },
      },
      {
        pluginId: "structure.beta",
        version: "0.4.0",
        enabled: false,
        params: { mode: "loose" },
      },
    ]);

    core.close();
  });

  // Provenance: Ticket 07 (Part 3), spec.md §5 D3, ADR-0007 | Scale: medium | Kind: spec
  it("replays snapshot with recorded pluginContext without side effects, supports extraTimeframes, and warns on version mismatch or missing plugin", async () => {
    const b0 = makeBar(0, "100", "105", "99", "102");
    const b1 = makeBar(1, "102", "108", "101", "106");
    const htfBar: BarRecord = {
      ...makeBar(0, "98", "110", "95", "104"),
      timeframe: "1h",
      tsEvent: b1.tsAvailable - 3_600_000,
      tsAvailable: b1.tsAvailable,
    };
    const futureHtfBar: BarRecord = {
      ...makeBar(4, "104", "130", "103", "128"),
      timeframe: "1h",
      tsEvent: b1.tsAvailable,
      tsAvailable: b1.tsAvailable + 3_600_000,
    };
    const df = new FakeDataFoundation([b0, b1, htfBar, futureHtfBar]);

    const registry = new PluginRegistry();
    registry.registerPlugin({
      manifest: {
        id: "indicator.alpha",
        version: "2.0.0",
        kind: "indicator",
        displayName: "Alpha",
        paramsSchema: {
          multiplier: { type: "integer", label: "Multiplier", defaultValue: 1, min: 1, max: 10 },
        },
        seriesSchema: {
          val: { label: "Val", pane: "price" },
        },
        dataRequirements: {
          extraTimeframes: ["1h"],
        },
      },
      compute: (ctx, params) => {
        const mult = Number((params as { multiplier: number }).multiplier);
        const htfBars = ctx.getTimeframeBars("1h");
        const lastBar = ctx.bars[ctx.bars.length - 1]!;
        return {
          series: {
            val: ctx.bars.map((b) => ({
              tsEvent: b.tsEvent,
              value: assertDecimalStr(String(Number(b.close) * mult + htfBars.length)),
            })),
          },
          overlays: [
            {
              key: `alpha-${mult}`,
              kind: "key_level",
              title: `Alpha x${mult} (htf=${htfBars.length})`,
              geometry: {
                kind: "key_level",
                price: lastBar.close,
                startTs: lastBar.tsEvent,
              },
            },
          ],
          signals: [
            {
              signalName: "alpha_trigger",
              tsEvent: lastBar.tsEvent,
              price: lastBar.close,
              direction: "bullish",
            },
          ],
        };
      },
    });

    const core = new DeterministicCore({ dataFoundation: df, registry, now: () => b1.tsAvailable });
    const events: CoreEvent[] = [];
    const unsub = core.eventStream.subscribe((ev) => events.push(ev));

    // Mutate current plugin config AFTER snapshot context was captured (disabled + different param)
    await core.setPluginConfig({
      pluginId: "indicator.alpha",
      enabled: false,
      params: { multiplier: 9 },
      updatedTs: b1.tsAvailable + 1000,
    });
    await core.upsertAlertRule({
      alertId: "alert-should-not-fire",
      instrumentId: b1.instrumentId,
      timeframe: b1.timeframe,
      name: "Should not fire during replay",
      condition: { kind: "plugin_signal", pluginId: "indicator.alpha", signalName: "alpha_trigger" },
      enabled: true,
      cooldownMs: 0,
      createdTs: b1.tsAvailable,
      updatedTs: b1.tsAvailable,
    });

    const snapshotView = await df.queryPit({
      instrumentId: b1.instrumentId,
      timeframe: b1.timeframe,
      cutoffTs: b1.tsAvailable,
      limitBars: 100,
      includeDerivatives: true,
    });
    events.length = 0;
    const snapshot: EvidenceSnapshot = {
      snapshotId: "snap-replay-1",
      instrumentId: b1.instrumentId,
      timeframe: b1.timeframe,
      cutoffTs: b1.tsAvailable,
      reason: "ALERT_TRIGGER",
      sha256: "a".repeat(64),
      createdTs: b1.tsAvailable,
      barCount: snapshotView.bars.length,
      derivativeCount: 0,
      pluginContext: [
        {
          pluginId: "indicator.alpha",
          version: "1.0.0", // differs from 2.0.0 in registry
          enabled: true,
          params: { multiplier: 3 },
        },
        {
          pluginId: "indicator.removed",
          version: "1.0.0",
          enabled: true,
          params: {},
        },
      ],
      view: snapshotView,
    };

    const replay = await core.computeSnapshotReplay(snapshot);

    expect(replay.parameterSource).toBe("SNAPSHOT_CONTEXT");
    expect(replay.bars).toHaveLength(2);
    // 106 * 3 + 1 (only 1 closed HTF bar visible at b1.tsAvailable, NOT futureHtfBar) = 319
    expect(replay.seriesByPlugin["indicator.alpha"]?.[1]?.values.val).toBe("319");
    expect(replay.seriesMetaByPlugin["indicator.alpha"]?.val?.label).toBe("Val");
    expect(replay.overlays).toHaveLength(1);
    expect(replay.overlays[0]?.title).toBe("Alpha x3 (htf=1)");
    expect(replay.signals).toHaveLength(1);
    expect(replay.signals[0]?.signal.signalName).toBe("alpha_trigger");
    expect(replay.pluginWarnings).toHaveLength(2);
    expect(replay.pluginWarnings?.join(" ")).toContain("1.0.0");
    expect(replay.pluginWarnings?.join(" ")).toContain("indicator.removed");

    // Strict read-only checks: no persisted overlays, no emitted events, no frozen snapshots, no alert triggers
    expect(await core.listOverlays(b1.instrumentId, b1.timeframe)).toHaveLength(0);
    expect(await core.listAlertTriggers()).toHaveLength(0);
    expect(events).toHaveLength(0);
    expect(df.frozenRequests).toHaveLength(0);

    // Tracked views check: changing config later must NOT emit plugin.evaluated for the replayed view
    await core.setPluginConfig({
      pluginId: "indicator.alpha",
      enabled: true,
      params: { multiplier: 2 },
      updatedTs: b1.tsAvailable + 2000,
    });
    expect(events.filter((e) => e.type === "plugin.evaluated")).toHaveLength(0);

    unsub();
    core.close();
  });

  // Provenance: Ticket 07 (Part 3), spec.md §5 D3 | Scale: medium | Kind: spec
  it("falls back to CURRENT_CONFIG_FALLBACK when snapshot has no pluginContext", async () => {
    const b0 = makeBar(0, "100", "105", "99", "102");
    const df = new FakeDataFoundation([b0]);
    const registry = new PluginRegistry();
    registry.registerPlugin({
      manifest: {
        id: "indicator.alpha",
        version: "1.0.0",
        kind: "indicator",
        displayName: "Alpha",
        paramsSchema: {
          offset: { type: "integer", label: "Offset", defaultValue: 5, min: 0, max: 100 },
        },
        seriesSchema: {
          val: { label: "Val", pane: "price" },
        },
      },
      compute: (ctx, params) => {
        const offset = Number((params as { offset: number }).offset);
        return {
          series: {
            val: ctx.bars.map((b) => ({
              tsEvent: b.tsEvent,
              value: assertDecimalStr(String(Number(b.close) + offset)),
            })),
          },
        };
      },
    });

    const core = new DeterministicCore({ dataFoundation: df, registry, now: () => b0.tsAvailable });
    await core.setPluginConfig({
      pluginId: "indicator.alpha",
      enabled: true,
      params: { offset: 15 },
      updatedTs: b0.tsAvailable,
    });

    const view = await df.queryPit({
      instrumentId: b0.instrumentId,
      timeframe: b0.timeframe,
      cutoffTs: b0.tsAvailable,
      limitBars: 50,
      includeDerivatives: true,
    });
    const legacySnapshot: EvidenceSnapshot = {
      snapshotId: "snap-legacy-1",
      instrumentId: b0.instrumentId,
      timeframe: b0.timeframe,
      cutoffTs: b0.tsAvailable,
      reason: "MANUAL_VIEW",
      sha256: "b".repeat(64),
      createdTs: b0.tsAvailable,
      barCount: 1,
      derivativeCount: 0,
      view,
    };

    const replay = await core.computeSnapshotReplay(legacySnapshot);
    expect(replay.parameterSource).toBe("CURRENT_CONFIG_FALLBACK");
    expect(replay.seriesByPlugin["indicator.alpha"]?.[0]?.values.val).toBe("117");
    expect(replay.pluginWarnings).toBeUndefined();

    core.close();
  });

  it("passes strictCutoff=true on all queryPit calls during processMarketTick for closed bars", async () => {
    const b0 = makeBar(0, "100", "105", "99", "102");
    const df = new FakeDataFoundation([b0]);
    const recordedCalls: PitQueryOptions[] = [];
    const origQueryPit = df.queryPit.bind(df);
    df.queryPit = async (options: PitQueryOptions) => {
      recordedCalls.push(options);
      return origQueryPit(options);
    };

    const registry = new PluginRegistry();
    registry.registerPlugin({
      manifest: {
        id: "indicator.mtf-probe",
        version: "1.0.0",
        kind: "indicator",
        displayName: "MTF Probe",
        paramsSchema: {},
        dataRequirements: { extraTimeframes: ["5m"] },
      },
      compute: () => ({ series: {} }),
    });

    const core = new DeterministicCore({ dataFoundation: df, registry, now: () => b0.tsAvailable });
    await core.setPluginConfig({
      pluginId: "indicator.mtf-probe",
      enabled: true,
      params: {},
      updatedTs: b0.tsAvailable,
    });
    await core.processMarketTick({
      instrumentId: b0.instrumentId,
      timeframe: b0.timeframe,
      tsEvent: b0.tsEvent,
      tsAvailable: b0.tsAvailable,
      bar: b0,
      isBarClosed: true,
    });

    expect(recordedCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of recordedCalls) {
      expect(call.strictCutoff).toBe(true);
    }

    core.close();
  });

  it("skips queryPit when 0 plugins are enabled and trims aux flags for pure-OHLCV plugins", async () => {
    const b0 = makeBar(0, "100", "105", "99", "102");
    const df = new FakeDataFoundation([b0]);
    const recordedCalls: PitQueryOptions[] = [];
    const origQueryPit = df.queryPit.bind(df);
    df.queryPit = async (options: PitQueryOptions) => {
      recordedCalls.push(options);
      return origQueryPit(options);
    };

    const registry = new PluginRegistry();
    registry.registerPlugin({
      manifest: {
        id: "structure.pure-ohlcv",
        version: "1.0.0",
        kind: "structure",
        displayName: "Pure OHLCV",
        paramsSchema: {},
        dataRequirements: {},
      },
      compute: () => ({ overlays: [] }),
    });

    const core = new DeterministicCore({
      dataFoundation: df,
      registry,
      defaultPluginEnabled: false,
      now: () => b0.tsAvailable,
    });

    const emptyState = await core.computeChartState(b0.instrumentId, b0.timeframe, b0.tsAvailable);
    expect(emptyState.seriesByPlugin).toEqual({});
    // H16: sunken climateSummary and marketDataSeries are computed even with 0 enabled plugins
    expect(emptyState.climateSummary).toBeDefined();
    expect(emptyState.marketDataSeries).toBeDefined();
    recordedCalls.length = 0;

    await core.setPluginConfig({
      pluginId: "structure.pure-ohlcv",
      enabled: true,
      params: {},
      updatedTs: b0.tsAvailable,
    });

    await core.computeChartState(b0.instrumentId, b0.timeframe, b0.tsAvailable);
    const primaryCalls = recordedCalls.filter((c) => !c.localOnly);
    expect(primaryCalls).toHaveLength(1);
    // H16: unfiltered computeChartState computes marketDataSeries on perpetuals, so derivatives are fetched even for pure-OHLCV plugins
    expect(primaryCalls[0]).toMatchObject({
      includeDerivatives: true,
    });
    const passiveClimateCalls = recordedCalls.filter((c) => c.localOnly);
    for (const call of passiveClimateCalls) {
      expect(call).toMatchObject({
        localOnly: true,
        strictCutoff: true,
        includeDerivatives: false,
      });
    }
    recordedCalls.length = 0;
    await core.computeChartState(b0.instrumentId, b0.timeframe, b0.tsAvailable, {
      pluginIds: ["structure.pure-ohlcv"],
    });
    expect(recordedCalls.filter((c) => !c.localOnly)[0]).toMatchObject({
      includeDerivatives: false,
    });

    core.close();
  });

  it("does not serialize read-only computeChartState behind persist/tick queueTail", async () => {
    const b0 = makeBar(0, "100", "105", "99", "102");
    const df = new FakeDataFoundation([b0]);
    let releaseReadQuery: () => void = () => {};
    const origQueryPit = df.queryPit.bind(df);
    df.queryPit = async (options: PitQueryOptions) => {
      if (!options.strictCutoff) {
        await new Promise<void>((resolve) => {
          releaseReadQuery = resolve;
        });
      }
      return origQueryPit(options);
    };

    const registry = new PluginRegistry();
    registry.registerPlugin({
      manifest: {
        id: "indicator.test",
        version: "1.0.0",
        kind: "indicator",
        displayName: "Test",
        paramsSchema: {},
        dataRequirements: {},
      },
      compute: () => ({ series: {} }),
    });

    const core = new DeterministicCore({
      dataFoundation: df,
      registry,
      now: () => b0.tsAvailable,
    });

    const slowReadPromise = core.computeChartState(b0.instrumentId, b0.timeframe, b0.tsAvailable);
    await new Promise((r) => setTimeout(r, 15));

    // processMarketTick (live stream) must finish even while slowReadPromise is blocked in queryPit
    const tickRes = await core.processMarketTick({
      instrumentId: b0.instrumentId,
      timeframe: b0.timeframe,
      tsEvent: b0.tsEvent,
      tsAvailable: b0.tsAvailable,
      bar: b0,
      isBarClosed: false,
    });
    expect(tickRes).toEqual([]);

    releaseReadQuery?.();
    await slowReadPromise;
    core.close();
  });

  // Provenance: Ticket 02 (Part 4), ADR-0009 | Scale: medium | Kind: spec
  it("prevents paused and soft-deactivated alerts from firing and emits alert.updated/watchlist.updated events", async () => {
    const b0 = makeBar(0, "99", "101", "98", "100");
    const df = new FakeDataFoundation([b0]);
    const core = new DeterministicCore({
      dataFoundation: df,
      now: () => b0.tsAvailable + 10_000,
    });

    const events: CoreEvent[] = [];
    const unsub = core.eventStream.subscribe((ev) => events.push(ev));

    await core.upsertAlertRule({
      alertId: "alert-lifecycle-1",
      instrumentId: b0.instrumentId,
      timeframe: b0.timeframe,
      name: "Break 105",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("105") },
      source: "AI",
      status: "active",
      enabled: true,
      cooldownMs: 0,
      createdTs: b0.tsAvailable,
      updatedTs: b0.tsAvailable,
    });

    // Pause rule -> tick crossing 105 must NOT fire
    const paused = await core.setAlertRuleStatus("alert-lifecycle-1", "paused", ["AI"]);
    expect(paused.status).toBe("paused");
    expect(paused.enabled).toBe(false);

    const crossTick = {
      instrumentId: b0.instrumentId,
      timeframe: b0.timeframe,
      tsEvent: b0.tsEvent + 60_000,
      tsAvailable: b0.tsAvailable + 60_000,
      bar: makeBar(60_000, "100", "108", "99", "107"),
      isBarClosed: true,
    };
    const triggersWhilePaused = await core.processMarketTick(crossTick);
    expect(triggersWhilePaused).toHaveLength(0);

    // Resume rule -> next crossing tick MUST fire
    const resumed = await core.setAlertRuleStatus("alert-lifecycle-1", "active", ["AI"]);
    expect(resumed.status).toBe("active");
    expect(resumed.enabled).toBe(true);

    const dropTick = {
      instrumentId: b0.instrumentId,
      timeframe: b0.timeframe,
      tsEvent: b0.tsEvent + 120_000,
      tsAvailable: b0.tsAvailable + 120_000,
      bar: makeBar(120_000, "107", "107", "101", "102"),
      isBarClosed: true,
    };
    expect(await core.processMarketTick(dropTick)).toHaveLength(0);

    const crossAgainTick = {
      instrumentId: b0.instrumentId,
      timeframe: b0.timeframe,
      tsEvent: b0.tsEvent + 180_000,
      tsAvailable: b0.tsAvailable + 180_000,
      bar: makeBar(180_000, "102", "109", "101", "108"),
      isBarClosed: true,
    };
    const triggersAfterResume = await core.processMarketTick(crossAgainTick);
    expect(triggersAfterResume).toHaveLength(1);

    // Soft-deactivate -> must NOT fire and stays preserved in audit listing
    const deactivated = await core.setAlertRuleStatus("alert-lifecycle-1", "deactivated", ["AI"]);
    expect(deactivated.status).toBe("deactivated");
    expect(await core.listAlertRules(b0.instrumentId)).toHaveLength(0);
    expect(
      await core.listAlertRules(b0.instrumentId, { includeDeactivated: true }),
    ).toHaveLength(1);

    await core.processMarketTick(dropTick);
    expect(await core.processMarketTick(crossAgainTick)).toHaveLength(0);

    await core.upsertWatchlist({
      watchlistId: "wl-core-1",
      name: "Core WL",
      source: "HUMAN",
      instrumentIds: [b0.instrumentId],
      createdTs: b0.tsAvailable,
      updatedTs: b0.tsAvailable,
      active: true,
    });

    expect(events.filter((e) => e.type === "alert.updated").length).toBeGreaterThanOrEqual(4);
    expect(events.some((e) => e.type === "watchlist.updated")).toBe(true);

    unsub();
    core.close();
  });

  it("evaluates plugin_signal alert rules on demand for disabled plugins without persisting overlays and records enabled=true in snapshot", async () => {
    const b0 = makeBar(0, "100", "105", "98", "102");
    const b1 = makeBar(1, "102", "112", "101", "110");
    const df = new FakeDataFoundation([b0, b1]);
    const registry = new PluginRegistry();
    registry.registerPlugin({
      manifest: {
        id: "signal.disabled-on-chart",
        version: "0.2.0",
        kind: "signal",
        displayName: "Disabled Chart Signal",
        paramsSchema: {},
        signalsSchema: {
          regime_shift: {
            label: "Regime Shift",
            direction: "bullish",
            description: "Fires on bar close",
          },
        },
      },
      compute(ctx) {
        const last = ctx.bars[ctx.bars.length - 1]!;
        return {
          overlays: [
            {
              key: `disabled-${last.tsEvent}`,
              kind: "key_level",
              title: "Should not persist",
              geometry: { kind: "key_level", price: last.close, startTs: last.tsEvent },
            },
          ],
          signals: [
            {
              signalName: "regime_shift",
              tsEvent: last.tsEvent,
              price: last.close,
              direction: "bullish",
            },
          ],
        };
      },
    });

    const core = new DeterministicCore({
      dataFoundation: df,
      registry,
      dbPath: ":memory:",
      now: () => b1.tsAvailable,
    });

    await core.setPluginConfig({
      pluginId: "signal.disabled-on-chart",
      enabled: false,
      params: {},
      updatedTs: b0.tsAvailable,
    });
    await core.upsertAlertRule({
      alertId: "alert-disabled-plugin-signal",
      instrumentId: b1.instrumentId,
      timeframe: b1.timeframe,
      name: "Regime Shift",
      condition: {
        kind: "plugin_signal",
        pluginId: "signal.disabled-on-chart",
        signalName: "regime_shift",
      },
      source: "AI",
      status: "active",
      enabled: true,
      cooldownMs: 0,
      createdTs: b0.tsAvailable,
      updatedTs: b0.tsAvailable,
    });

    const triggers = await core.processMarketTick({
      instrumentId: b1.instrumentId,
      timeframe: b1.timeframe,
      tsEvent: b1.tsEvent,
      tsAvailable: b1.tsAvailable,
      bar: b1,
      isBarClosed: true,
    });

    expect(triggers).toHaveLength(1);
    expect(triggers[0]?.alertId).toBe("alert-disabled-plugin-signal");
    expect(triggers[0]?.pluginId).toBe("signal.disabled-on-chart");

    // Disabled plugin overlays must NOT be persisted when evaluating alerts on demand
    expect(
      await core.listOverlays(b1.instrumentId, b1.timeframe, { includeInactive: true }),
    ).toHaveLength(0);

    // Frozen ALERT_TRIGGER snapshot must record the evaluated plugin as enabled: true
    expect(df.frozenRequests).toHaveLength(1);
    const frozenEntries = df.frozenRequests[0]?.freezeOptions?.pluginContext ?? [];
    const matchingEntries = frozenEntries.filter(
      (entry) => entry.pluginId === "signal.disabled-on-chart",
    );
    expect(matchingEntries).toHaveLength(1);
    expect(matchingEntries[0]?.enabled).toBe(true);

    core.close();
  });

  it("records wick extreme as triggerPrice and clear wick/close context in price_cross_above/below messages", async () => {
    const b0 = makeBar(0, "95", "96", "94", "95");
    const df = new FakeDataFoundation([b0]);
    const core = new DeterministicCore({
      dataFoundation: df,
      dbPath: ":memory:",
      defaultPluginEnabled: false,
      now: () => 1_700_005_000_000,
    });

    await core.upsertAlertRule({
      alertId: "rule-wick-above",
      instrumentId: b0.instrumentId,
      timeframe: "15m",
      name: "Above 100",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("100") },
      enabled: true,
      cooldownMs: 0,
      createdTs: b0.tsAvailable,
      updatedTs: b0.tsAvailable,
    });
    await core.upsertAlertRule({
      alertId: "rule-wick-below",
      instrumentId: b0.instrumentId,
      timeframe: "15m",
      name: "Below 90",
      condition: { kind: "price_cross_below", threshold: assertDecimalStr("90") },
      enabled: true,
      cooldownMs: 0,
      createdTs: b0.tsAvailable,
      updatedTs: b0.tsAvailable,
    });

    // Establish initial prevClose = 95
    expect(
      await core.processMarketTick({
        instrumentId: b0.instrumentId,
        timeframe: "15m",
        tsEvent: b0.tsEvent + 900_000,
        tsAvailable: b0.tsAvailable + 1000,
        bar: makeBar(1, "95", "96", "94", "95", false),
        isBarClosed: false,
      }),
    ).toEqual([]);

    // Wick-only cross above 100 (high=102, close=99)
    const aboveWick = await core.processMarketTick({
      instrumentId: b0.instrumentId,
      timeframe: "15m",
      tsEvent: b0.tsEvent + 900_000,
      tsAvailable: b0.tsAvailable + 2000,
      bar: makeBar(1, "95", "102", "94", "99", false),
      isBarClosed: false,
    });
    expect(aboveWick).toHaveLength(1);
    expect(aboveWick[0]?.triggerPrice).toBe("102");
    expect(aboveWick[0]?.message).toBe("Price crossed above 100 (high=102, close=99)");

    // Wick-only cross below 90 (low=88, close=92)
    const belowWick = await core.processMarketTick({
      instrumentId: b0.instrumentId,
      timeframe: "15m",
      tsEvent: b0.tsEvent + 1_800_000,
      tsAvailable: b0.tsAvailable + 902_000,
      bar: makeBar(2, "99", "99", "88", "92", false),
      isBarClosed: false,
    });
    expect(belowWick).toHaveLength(1);
    expect(belowWick[0]?.triggerPrice).toBe("88");
    expect(belowWick[0]?.message).toBe("Price crossed below 90 (low=88, close=92)");

    // Close-confirmed cross above 100 preserves close as triggerPrice and message
    const aboveClose = await core.processMarketTick({
      instrumentId: b0.instrumentId,
      timeframe: "15m",
      tsEvent: b0.tsEvent + 2_700_000,
      tsAvailable: b0.tsAvailable + 1_802_000,
      bar: makeBar(3, "92", "105", "92", "103", true),
      isBarClosed: true,
    });
    expect(aboveClose).toHaveLength(1);
    expect(aboveClose[0]?.triggerPrice).toBe("103");
    expect(aboveClose[0]?.message).toBe("Price crossed above 100 (close=103)");

    core.close();
  });

  it("defaults unconfigured non-classic plugins to disabled until explicitly enabled", async () => {
    const b0 = makeBar(0, "100", "105", "99", "102");
    const df = new FakeDataFoundation([b0]);
    const recordedCalls: PitQueryOptions[] = [];
    const origQueryPit = df.queryPit.bind(df);
    df.queryPit = async (options: PitQueryOptions) => {
      recordedCalls.push(options);
      return origQueryPit(options);
    };

    const registry = new PluginRegistry();
    registry.registerPlugin({
      manifest: {
        id: "structure.unconfigured-default",
        version: "1.0.0",
        kind: "structure",
        displayName: "Unconfigured Default",
        paramsSchema: {},
      },
      compute: (ctx) => ({
        overlays: [
          {
            key: "lvl-1",
            kind: "key_level",
            title: "Auto Level",
            geometry: {
              kind: "key_level",
              price: ctx.bars[0]!.close,
              startTs: ctx.bars[0]!.tsEvent,
            },
          },
        ],
      }),
    });

    const core = new DeterministicCore({
      dataFoundation: df,
      registry,
      dbPath: ":memory:",
      now: () => b0.tsAvailable,
    });

    const defaultState = await core.computeChartState(b0.instrumentId, b0.timeframe, b0.tsAvailable);
    expect(defaultState.seriesByPlugin).toEqual({});
    expect(defaultState.overlays).toEqual([]);
    // H16: sunken climateSummary and marketDataSeries are computed even with 0 enabled plugins
    expect(defaultState.climateSummary).toBeDefined();
    expect(defaultState.marketDataSeries).toBeDefined();
    recordedCalls.length = 0;
    expect(core.collectPluginContext()).toEqual([
      {
        pluginId: "structure.unconfigured-default",
        version: "1.0.0",
        enabled: false,
        params: {},
      },
    ]);

    await core.setPluginConfig({
      pluginId: "structure.unconfigured-default",
      enabled: true,
      params: {},
      updatedTs: b0.tsAvailable,
    });

    const enabledState = await core.computeChartState(b0.instrumentId, b0.timeframe, b0.tsAvailable);
    expect(enabledState.overlays).toHaveLength(1);
    expect(recordedCalls.filter((c) => !c.localOnly)).toHaveLength(1);
    expect(core.collectPluginContext()).toEqual([
      {
        pluginId: "structure.unconfigured-default",
        version: "1.0.0",
        enabled: true,
        params: {},
      },
    ]);

    core.close();
  });

  it("soft-deactivates stale persisted SCRIPT overlays on initialize() for unconfigured plugins and on disable across untracked timeframes while preserving HUMAN and AI overlays", async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "talaria-default-disabled-"));
    try {
      const dbPath = path.join(tempDir, "core_state.sqlite");
      const b15m = makeBar(0, "100", "105", "99", "102");
      const b1h: BarRecord = {
        ...b15m,
        timeframe: "1h",
        tsAvailable: b15m.tsEvent + 3_600_000,
      };
      const df = new FakeDataFoundation([b15m, b1h]);

      const makeRegistry = () => {
        const reg = new PluginRegistry();
        reg.registerPlugin({
          manifest: {
            id: "structure.auto-sample",
            version: "1.0.0",
            kind: "structure",
            displayName: "Auto Sample",
            paramsSchema: {},
          },
          compute: (ctx) => ({
            overlays: [
              {
                key: "auto-1",
                kind: "key_level",
                title: "Auto Level",
                geometry: {
                  kind: "key_level",
                  price: ctx.bars[0]!.close,
                  startTs: ctx.bars[0]!.tsEvent,
                },
              },
            ],
          }),
        });
        return reg;
      };

      const coreLegacy = new DeterministicCore({
        dataFoundation: df,
        registry: makeRegistry(),
        dbPath,
        defaultPluginEnabled: true,
        now: () => b1h.tsAvailable,
      });
      await coreLegacy.initialize();
      await coreLegacy.computeChartState(b15m.instrumentId, "15m", b1h.tsAvailable, {
        persistOverlays: true,
      });
      await coreLegacy.computeChartState(b1h.instrumentId, "1h", b1h.tsAvailable, {
        persistOverlays: true,
      });
      await coreLegacy.upsertOverlay({
        overlayId: "ov-human-keep",
        instrumentId: b1h.instrumentId,
        timeframe: "1h",
        kind: "key_level",
        source: "HUMAN",
        title: "Human Keep",
        geometry: { kind: "key_level", price: assertDecimalStr("101"), startTs: b1h.tsEvent },
        lineage: [],
        createdTs: b1h.tsAvailable,
        updatedTs: b1h.tsAvailable,
        active: true,
      });
      await coreLegacy.upsertOverlay({
        overlayId: "ov-ai-keep",
        instrumentId: b1h.instrumentId,
        timeframe: "1h",
        kind: "key_level",
        source: "AI",
        title: "AI Keep",
        geometry: { kind: "key_level", price: assertDecimalStr("103"), startTs: b1h.tsEvent },
        lineage: [],
        createdTs: b1h.tsAvailable,
        updatedTs: b1h.tsAvailable,
        active: true,
      });
      expect(await coreLegacy.listOverlays(b15m.instrumentId, "15m", { outputSources: ["SCRIPT"] })).toHaveLength(1);
      expect(await coreLegacy.listOverlays(b1h.instrumentId, "1h")).toHaveLength(3);
      coreLegacy.close();

      // Reopen with production default (defaultPluginEnabled=false): initialize() cleans up stale SCRIPT overlays
      const coreRestarted = new DeterministicCore({
        dataFoundation: df,
        registry: makeRegistry(),
        dbPath,
        now: () => b1h.tsAvailable + 1_000,
      });
      await coreRestarted.initialize();

      expect(await coreRestarted.listOverlays(b15m.instrumentId, "15m", { outputSources: ["SCRIPT"] })).toEqual([]);
      expect((await coreRestarted.listOverlays(b15m.instrumentId, "15m")).map((o) => o.overlayId).sort()).toEqual([
        "ov-ai-keep",
        "ov-human-keep",
      ]);
      const remaining1h = await coreRestarted.listOverlays(b1h.instrumentId, "1h");
      expect(remaining1h.map((o) => o.overlayId).sort()).toEqual(["ov-ai-keep", "ov-human-keep"]);
      const all15mScript = await coreRestarted.listOverlays(b15m.instrumentId, "15m", {
        includeInactive: true,
        outputSources: ["SCRIPT"],
      });
      expect(all15mScript).toHaveLength(1);
      expect(all15mScript[0]?.active).toBe(false);
      expect(all15mScript[0]?.source).toBe("SCRIPT");

      // Re-enable, persist overlays on both 15m and 1h (neither in trackedViews), then disable -> cleans both
      await coreRestarted.setPluginConfig({
        pluginId: "structure.auto-sample",
        enabled: true,
        params: {},
        updatedTs: b1h.tsAvailable + 2_000,
      });
      await coreRestarted.computeChartState(b15m.instrumentId, "15m", b1h.tsAvailable + 2_000, {
        persistOverlays: true,
      });
      await coreRestarted.computeChartState(b1h.instrumentId, "1h", b1h.tsAvailable + 2_000, {
        persistOverlays: true,
      });
      expect(await coreRestarted.listOverlays(b15m.instrumentId, "15m", { outputSources: ["SCRIPT"] })).toHaveLength(1);
      expect(await coreRestarted.listOverlays(b1h.instrumentId, "1h", { outputSources: ["SCRIPT"] })).toHaveLength(1);

      await coreRestarted.setPluginConfig({
        pluginId: "structure.auto-sample",
        enabled: false,
        params: {},
        updatedTs: b1h.tsAvailable + 3_000,
      });
      expect(await coreRestarted.listOverlays(b15m.instrumentId, "15m", { outputSources: ["SCRIPT"] })).toEqual([]);
      expect((await coreRestarted.listOverlays(b1h.instrumentId, "1h")).map((o) => o.overlayId).sort()).toEqual([
        "ov-ai-keep",
        "ov-human-keep",
      ]);

      coreRestarted.close();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
