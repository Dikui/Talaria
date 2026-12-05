/**
 * Contract tests for DeterministicCore online plugin calculation, real-time tick/bar-close
 * evaluation, AlertRule triggering with EvidenceSnapshot freezing, and CoreEventStream.
 * Provenance: Ticket 03, docs/architecture.md §4.2, ADR-0004, ADR-0005.
 * Scale: medium | Kind: spec
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type ChartOverlay,
  type CoreEvent,
  type DataFoundationPort,
  type DeterministicCorePort,
  type EvidenceSnapshot,
  type Instrument,
  type LiquidationRecord,
  type MarketTickEvent,
  type OrderBookSummaryRecord,
  type PitQueryOptions,
  type PointInTimeView,
  type SnapshotReason,
  type Timeframe,
} from "@talaria/types";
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
  readonly liquidations: LiquidationRecord[] = [];
  readonly orderBookSummaries: OrderBookSummaryRecord[] = [];
  readonly frozenRequests: Array<{ options: PitQueryOptions; reason: SnapshotReason }> = [];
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
      .filter((b) => b.tsAvailable <= options.cutoffTs)
      .slice(-options.limitBars);
    return {
      instrument: this.inst,
      timeframe: options.timeframe,
      cutoffTs: options.cutoffTs,
      bars: visible,
      derivatives: [],
      liquidations: this.liquidations.filter((l) => l.tsAvailable <= options.cutoffTs),
      orderBookSummaries: this.orderBookSummaries.filter((o) => o.tsAvailable <= options.cutoffTs),
    };
  }

  async freezeEvidenceSnapshot(
    options: PitQueryOptions,
    reason: SnapshotReason,
  ): Promise<EvidenceSnapshot> {
    this.frozenRequests.push({ options, reason });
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
      liquidationCount: view.liquidations?.length ?? 0,
      orderBookSummaryCount: view.orderBookSummaries?.length ?? 0,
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
}

describe("DeterministicCore", () => {
  it("computes active plugin series and overlays via computeChartState and allows runtime param updates", async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const registry = new PluginRegistry({ pluginsDir: path.resolve(here, "../../../plugins") });
    await registry.reload();

    const dataFoundation = new FakeDataFoundation([
      makeBar(0, "10", "12", "9", "10"),
      makeBar(1, "10", "15", "10", "20"),
      makeBar(2, "20", "32", "19", "30"),
      makeBar(3, "30", "52", "29", "50"),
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
      pluginId: "indicator.ema",
      enabled: true,
      params: { period: 3 },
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
    expect(state.seriesByPlugin["indicator.ema"]?.map((p) => p.values.ema)).toEqual([
      null,
      null,
      "20",
      "35",
    ]);

    // Update EMA period at runtime to 2 -> immediately reflected without core code changes
    await core.setPluginConfig({
      pluginId: "indicator.ema",
      enabled: true,
      params: { period: 2 },
      updatedTs: 1_700_004_000_000,
    });
    const updatedState = await core.computeChartState(
      "binance_usdm:BTC/USDT:USDT",
      "15m",
      1_700_003_600_000,
    );
    // SMA(10, 20) = 15; alpha = 2/3; idx 2: (2/3)*30 + (1/3)*15 = 25; idx 3: (2/3)*50 + (1/3)*25 = 41.666...
    expect(updatedState.seriesByPlugin["indicator.ema"]?.[2]?.values.ema).toBe("25");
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
      pluginId: "indicator.ema",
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
    expect(activeAfter).toHaveLength(1);
    expect(activeAfter[0]?.overlayId).toBe(humanVersion.overlayId);
    expect(activeAfter[0]?.source).toBe("HUMAN");

    const evaluatedEvt = eventsAfterHuman.find(
      (e) => e.type === "plugin.evaluated" && e.pluginId === "structure.swing-key-level",
    );
    expect(evaluatedEvt?.type === "plugin.evaluated" && evaluatedEvt.overlays).toEqual([]);

    // Disabling the plugin triggers recompute of tracked view and clears stale deterministic overlays
    await core.setPluginConfig({
      pluginId: "structure.swing-key-level",
      enabled: false,
      params: {},
      updatedTs: 1_700_004_000_000,
    });
    expect(await core.listOverlays("binance_usdm:BTC/USDT:USDT", "15m")).toHaveLength(1);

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

  it("evaluates alerts bound to indicator.liquidation-flow and indicator.orderbook-liquidity with EvidenceSnapshot freezing", async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const registry = new PluginRegistry({ pluginsDir: path.resolve(here, "../../../plugins") });
    await registry.reload();

    const t0 = 1_760_000_040_000;
    const make1mBar = (idx: number, low: string, high: string, close: string): BarRecord => ({
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "1m",
      tsEvent: t0 + idx * 60_000,
      tsAvailable: t0 + (idx + 1) * 60_000,
      open: assertDecimalStr(close),
      high: assertDecimalStr(high),
      low: assertDecimalStr(low),
      close: assertDecimalStr(close),
      volume: assertDecimalStr("100"),
      isClosed: true,
    });

    const b0 = make1mBar(0, "49950", "50050", "50000");
    const b1 = make1mBar(1, "49950", "50050", "50000");
    const b2 = make1mBar(2, "49780", "50050", "49850");
    const df = new FakeDataFoundation([b0, b1]);
    for (let i = 0; i < 3; i += 1) {
      df.orderBookSummaries.push({
        instrumentId: "binance_usdm:BTC/USDT:USDT",
        tsEvent: t0 + i * 60_000 + 20_000,
        tsAvailable: t0 + i * 60_000 + 20_100,
        bestBid: assertDecimalStr("49990"),
        bestAsk: assertDecimalStr("50010"),
        spreadBps: assertDecimalStr(i === 2 ? "15" : "2"),
        bidDepth05Pct: assertDecimalStr("400000"),
        askDepth05Pct: assertDecimalStr("350000"),
        obi05Pct: assertDecimalStr("0.0667"),
        bidDepth20Pct: assertDecimalStr("1200000"),
        askDepth20Pct: assertDecimalStr("1100000"),
        obi20Pct: assertDecimalStr("0.0435"),
        wallBandPct: assertDecimalStr("0.05"),
        bidWallPrice: assertDecimalStr("49800"),
        bidWallNotional: assertDecimalStr("900000"),
        askWallPrice: assertDecimalStr("50300"),
        askWallNotional: assertDecimalStr("400000"),
      });
    }
    df.liquidations.push({
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      tsEvent: b2.tsEvent + 15_000,
      tsAvailable: b2.tsEvent + 15_100,
      side: "long",
      price: assertDecimalStr("49820"),
      qty: assertDecimalStr("12"),
      notional: assertDecimalStr("600000"),
      source: "ws",
      eventId: "liq-cascade-1",
    });

    const core = new DeterministicCore({
      dataFoundation: df,
      registry,
      dbPath: ":memory:",
      defaultPluginEnabled: false,
    });
    await core.initialize();
    await core.setPluginConfig({
      pluginId: "indicator.liquidation-flow",
      enabled: true,
      params: {},
      updatedTs: t0,
    });
    await core.setPluginConfig({
      pluginId: "indicator.orderbook-liquidity",
      enabled: true,
      params: { minPersistenceMinutes: 3, spreadAlertBps: "10" },
      updatedTs: t0,
    });

    await core.upsertAlertRule({
      alertId: "rule-liq-cascade",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "1m",
      name: "Long Liquidation Cascade",
      condition: {
        kind: "plugin_signal",
        pluginId: "indicator.liquidation-flow",
        signalName: "long_liquidation_cascade",
      },
      enabled: true,
      cooldownMs: 60_000,
      createdTs: t0,
      updatedTs: t0,
    });
    await core.upsertAlertRule({
      alertId: "rule-ob-wall-support",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "1m",
      name: "Bid Wall Support",
      condition: {
        kind: "plugin_signal",
        pluginId: "indicator.orderbook-liquidity",
        signalName: "bid_wall_support",
      },
      enabled: true,
      cooldownMs: 60_000,
      createdTs: t0,
      updatedTs: t0,
    });

    df.bars.push(b2);
    const triggers = await core.processMarketTick({
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "1m",
      tsEvent: b2.tsEvent,
      tsAvailable: b2.tsAvailable,
      bar: b2,
      isBarClosed: true,
    });

    expect(triggers.map((t) => t.alertId).sort()).toEqual([
      "rule-liq-cascade",
      "rule-ob-wall-support",
    ]);
    expect(df.frozenRequests).toHaveLength(2);
    expect(df.frozenRequests[0]?.options.includeLiquidations).toBe(true);
    expect(df.frozenRequests[0]?.options.includeOrderBookSummaries).toBe(true);
    const snap = await df.getEvidenceSnapshot(triggers[0]!.snapshotId);
    expect(snap?.liquidationCount).toBe(1);
    expect(snap?.orderBookSummaryCount).toBe(3);

    // Subsequent quiet bar (after cooldown) must NOT re-trigger historical cascade/wall signals from b2
    const b4 = make1mBar(4, "50100", "50200", "50150");
    df.bars.push(b4);
    const quietTriggers = await core.processMarketTick({
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "1m",
      tsEvent: b4.tsEvent,
      tsAvailable: b4.tsAvailable,
      bar: b4,
      isBarClosed: true,
    });
    expect(quietTriggers).toEqual([]);

    core.close();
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
});
