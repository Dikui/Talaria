// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Vela,
  type IChartRenderer,
  type IndicatorModel,
  type IndicatorRenderHandle,
  type MarketDataFeed,
  type OHLCV,
  type ScenePatch,
  type VisibleRange,
} from "@talaria/vela";
import { getNativeIndicator, registerNativeIndicator, unregisterNativeIndicator } from "@talaria/vela/plugin";
import {
  assertDecimalStr,
  type BarRecord,
  type ChartOverlay,
  type Instrument,
  type SnapshotReplayPayload,
} from "@talaria/types";
import { matchesOverlayView } from "../src/chart/overlay-lifecycle.js";
import { getOverlayDrawingStyle, isEditableDrawingOverlay } from "../src/chart/overlay-drawing-codec.js";
import {
  AGGREGATED_SIGNALS_NATIVE_TYPE,
  ICE_COMPRESSION_COLOR,
  OVERHEAT_ALERT_COLOR,
  RESONANCE_GOLD_COLOR,
  RESONANCE_GOLD_TEXT_COLOR,
  SOURCE_COLORS,
  VelaCoreProjectionController,
  WHIPSAW_ALERT_COLOR,
  capDormantBoxOverlays,
  isExemptChartIndicatorNativeType,
  marketSubpaneToNativeType,
  projectAggregatedSignalsToPrimitives,
  projectCorePluginOutput,
  projectMarketSubpaneOutput,
  projectOverlaysForBarReplayCursor,
  projectSubpaneEdgeLedPrimitives,
  unregisterTalariaNativeIndicators,
  withColorAlpha,
} from "../src/chart/vela-core-projections.js";
import { attachVelaCoreBridge, type SnapshotReplayPhase, type SnapshotReplayState } from "../src/chart/vela-cell-bridge.js";
import type {
  ChartStateResponse,
  PluginDescriptor,
  TalariaGatewayClient,
} from "../src/renderer/lib/gateway-client.js";
import {
  MARKET_DATA_SUBPANE_KEYS,
  PERPETUAL_ONLY_MARKET_DATA_KEYS,
  buildEffectiveChartSeries,
  isMarketDataSubpaneAvailable,
} from "../src/renderer/lib/market-data-subpanes.js";

const BASE_TS = 1_700_000_000_000;
const STEP_MS = 3_600_000;

const INSTRUMENTS: readonly Instrument[] = [
  {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    venue: "BINANCE",
    symbol: "BTCUSDT",
    baseAsset: "BTC",
    quoteAsset: "USDT",
    contractType: "perpetual",
    priceTick: assertDecimalStr("0.1"),
    qtyStep: assertDecimalStr("0.001"),
    priceScale: 1,
    qtyScale: 3,
    active: true,
  },
  {
    instrumentId: "BINANCE:BTC-USDT-SPOT",
    venue: "BINANCE",
    symbol: "BTCUSDT-SPOT",
    baseAsset: "BTC",
    quoteAsset: "USDT",
    contractType: "spot",
    priceTick: assertDecimalStr("0.01"),
    qtyStep: assertDecimalStr("0.00001"),
    priceScale: 2,
    qtyScale: 5,
    active: true,
  },
  {
    instrumentId: "BINANCE:SOL-USDT-PERP",
    venue: "BINANCE",
    symbol: "SOLUSDT",
    baseAsset: "SOL",
    quoteAsset: "USDT",
    contractType: "perpetual",
    priceTick: assertDecimalStr("0.01"),
    qtyStep: assertDecimalStr("0.1"),
    priceScale: 2,
    qtyScale: 1,
    active: true,
  },
];

function makeOhlcv(count = 6): OHLCV[] {
  return Array.from({ length: count }, (_, i) => ({
    time: BASE_TS + i * STEP_MS,
    open: 50_000 + i * 100,
    high: 50_200 + i * 100,
    low: 49_900 + i * 100,
    close: 50_100 + i * 100,
    volume: 100,
  }));
}

function makeBars(
  instrumentId: string,
  takerBuyVolumes: readonly number[],
  closePrices?: readonly number[],
): BarRecord[] {
  return takerBuyVolumes.map((buyVol, i) => ({
    instrumentId,
    timeframe: "1h",
    tsEvent: BASE_TS + i * STEP_MS,
    tsAvailable: BASE_TS + (i + 1) * STEP_MS,
    open: assertDecimalStr("50000"),
    high: assertDecimalStr("50200"),
    low: assertDecimalStr("49900"),
    close: assertDecimalStr(String(closePrices?.[i] ?? 50_000)),
    volume: assertDecimalStr("100"),
    takerBuyVolume: assertDecimalStr(String(buyVol)),
    isClosed: true,
  }));
}

function createHeadlessChart(symbol: string, timeframe: string, bars: OHLCV[]) {
  const mountedModels = new Map<string, IndicatorModel>();
  let visibleRange: VisibleRange = {
    from: bars[0]?.time ?? BASE_TS,
    to: bars[bars.length - 1]?.time ?? BASE_TS + STEP_MS,
  };
  const renderer: IChartRenderer = {
    capabilities: {
      panes: true,
      paneManagement: true,
      fills: "native",
      bgcolor: "native",
      hline: "native",
      markers: true,
      barcolor: "native",
      perPointColor: true,
      drawings: true,
      userDrawings: true,
      tables: false,
      inputsUI: false,
    },
    name: "headless-upgrade-spy",
    features: [],
    applyFeature: vi.fn(),
    readFeature: vi.fn(() => undefined),
    mount: vi.fn(),
    setTheme: vi.fn(),
    resize: vi.fn(),
    destroy: vi.fn(),
    setBars: vi.fn(),
    updateBar: vi.fn(),
    ensurePane: vi.fn(),
    removePane: vi.fn(),
    mountIndicator: (model: IndicatorModel): IndicatorRenderHandle => {
      mountedModels.set(model.id, model);
      return { id: model.id };
    },
    updateIndicator: (handle: IndicatorRenderHandle, patch: ScenePatch) => {
      const prev = mountedModels.get(handle.id);
      if (!prev) return;
      if (patch.kind === "schema") {
        mountedModels.set(handle.id, {
          ...prev,
          series: prev.series.filter((s) => !patch.removed.includes(s.id)).concat(patch.added),
        });
        return;
      }
      mountedModels.set(handle.id, {
        ...prev,
        ...(patch.fills ? { fills: patch.fills } : {}),
        ...(patch.backgrounds ? { backgrounds: patch.backgrounds } : {}),
        ...(patch.labels ? { labels: patch.labels } : {}),
        ...(patch.boxes ? { boxes: patch.boxes } : {}),
      });
    },
    removeIndicator: (handle: IndicatorRenderHandle) => {
      mountedModels.delete(handle.id);
    },
    setIndicatorInputs: vi.fn(),
    onInputChange: () => () => {},
    onRemoveIndicator: () => () => {},
    onCrosshairMove: () => () => {},
    onClick: () => () => {},
    getVisibleRange: () => visibleRange,
    setVisibleRange: (r: VisibleRange) => {
      visibleRange = { ...r };
    },
    onViewportChange: () => () => {},
  };
  const dataFeed: MarketDataFeed = {
    load: async () => bars.map((b) => ({ ...b })),
    subscribe: () => () => {},
  };
  const host = document.createElement("div");
  document.body.appendChild(host);
  const chart = new Vela(
    host,
    {
      symbol,
      timeframe,
      volume: false,
      bars: bars.length,
    },
    {
      renderer,
      dataFeed,
    },
  );
  return {
    chart,
    mountedModels,
    getLatestModel: (id: string) => mountedModels.get(id),
    dispose: () => {
      chart.destroy();
      host.remove();
    },
  };
}

function makeGateway(overrides: Partial<TalariaGatewayClient> = {}): TalariaGatewayClient {
  return {
    getConnectionInfo: () => ({
      baseUrl: "http://127.0.0.1:41999",
      wsUrl: "ws://127.0.0.1:41999",
      humanToken: "",
    }),
    listVenues: async () => [],
    discoverVenueInstruments: async () => [],
    selectVenueInstrument: async (_v, id) =>
      INSTRUMENTS.find((i) => i.instrumentId === id) ?? INSTRUMENTS[0]!,
    listInstruments: async () => INSTRUMENTS,
    queryBars: vi.fn(async (instrumentId, timeframe, cutoffTs = Date.now()) => ({
      instrument: INSTRUMENTS.find((i) => i.instrumentId === instrumentId) ?? INSTRUMENTS[0]!,
      timeframe,
      cutoffTs,
      bars: makeBars(instrumentId, [70, 80, 60]),
      derivatives: [],
    })),
    computeChartState: async (instrumentId, timeframe, cutoffTs = Date.now()) => ({
      instrumentId,
      timeframe,
      cutoffTs,
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [],
      signals: [],
      activePlugins: [],
    }),
    listPlugins: async () => [],
    setPluginConfig: vi.fn(),
    listOverlays: async () => [],
    upsertOverlay: vi.fn(async (ov) => ov),
    editOverlayAsHuman: vi.fn(),
    listDrafts: async () => [],
    reviewDraft: vi.fn(),
    listAlertRules: async () => [],
    upsertAlertRule: vi.fn(async (r) => r),
    disableAlertRule: vi.fn(),
    listAlertTriggers: async () => [],
    getSnapshot: async () => null,
    listAuditRecords: async () => [],
    getSystemState: async () => ({ mode: "ANALYSIS_ONLY", tsUtc: Date.now() }),
    triggerLatchingStop: vi.fn(),
    releaseLatchingStop: vi.fn(),
    subscribeEvents: () => () => {},
    ...overrides,
  };
}

function makePluginDescriptor(id: string, enabled = true): PluginDescriptor {
  return {
    manifest: {
      id,
      version: "0.1.0",
      kind: id.startsWith("structure.") ? "structure" : id.startsWith("signal.") ? "signal" : "indicator",
      displayName: id,
      paramsSchema: {},
    },
    config: {
      pluginId: id,
      enabled,
      params: {},
      updatedTs: BASE_TS,
    },
  };
}

function makeZoneOverlay(
  overlayId: string,
  opts: {
    pluginId?: string;
    source?: "HUMAN" | "SCRIPT" | "AI";
    status?: "active" | "dormant";
    reason?: string;
    startTs?: number;
    endTs?: number;
    updatedTs?: number;
  } = {},
): ChartOverlay {
  const status = opts.status ?? "active";
  const startTs = opts.startTs ?? BASE_TS;
  return {
    overlayId,
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: "1h",
    kind: "zone",
    source: opts.source ?? "SCRIPT",
    title: `Zone ${overlayId}`,
    pluginId: opts.pluginId ?? "structure.fvg",
    geometry: {
      kind: "zone",
      lowerPrice: assertDecimalStr("49900"),
      upperPrice: assertDecimalStr("50100"),
      startTs,
      ...(opts.endTs !== undefined ? { endTs: opts.endTs } : {}),
    },
    lineage: [],
    lifecycle: {
      status,
      reason: opts.reason ?? (status === "dormant" ? "mitigated" : "open"),
      purposes: [{ kind: "structure", description: "zone" }],
    },
    createdTs: startTs,
    updatedTs: opts.updatedTs ?? startTs,
    active: true,
  };
}

describe("vela-ui-projections-upgrade", () => {
  afterEach(() => {
    unregisterTalariaNativeIndicators();
    document.body.innerHTML = "";
  });

  it("applies Plan A hue-separated colors and safe withColorAlpha (no 10-char hex)", () => {
    expect(SOURCE_COLORS).toEqual({
      HUMAN: "#c87a3b",
      SCRIPT: "#06b6d4",
      AI: "#a855f7",
    });
    expect(getOverlayDrawingStyle("HUMAN").lineColor).toBe("#c87a3b");
    expect(getOverlayDrawingStyle("SCRIPT").lineColor).toBe("#06b6d4");
    expect(getOverlayDrawingStyle("AI").lineColor).toBe("#a855f7");
    expect(RESONANCE_GOLD_COLOR).toBe("#fde047");
    expect(RESONANCE_GOLD_TEXT_COLOR).toBe("#111318");
    expect(OVERHEAT_ALERT_COLOR).toBe("#ff2e63");
    expect(ICE_COMPRESSION_COLOR).toBe("#2dd4bf");

    expect(withColorAlpha("#06b6d4", 0.1)).toBe("rgba(6, 182, 212, 0.1)");
    expect(withColorAlpha("#06b6d480", 0.15)).toBe("rgba(6, 182, 212, 0.15)");
    expect(withColorAlpha("#0f8", 0.5)).toBe("rgba(0, 255, 136, 0.5)");
    expect(withColorAlpha("rgb(200, 122, 59)", 0.25)).toBe("rgba(200, 122, 59, 0.25)");
    expect(withColorAlpha("rgba(168, 85, 247, 0.9)", 0.2)).toBe("rgba(168, 85, 247, 0.2)");
    // L2 boundary cases: transparent, percentage rgb(), mixed/invalid fallback
    expect(withColorAlpha("transparent", 0.4)).toBe("transparent");
    expect(withColorAlpha("  TRANSPARENT ", 0.4)).toBe("transparent");
    expect(withColorAlpha("rgb(100%, 50%, 0%)", 0.25)).toBe("rgba(255, 128, 0, 0.25)");
    expect(withColorAlpha("rgb(100% 50% 0% / 50%)", 0.5)).toBe("rgba(255, 128, 0, 0.5)");
    expect(withColorAlpha("rgb(100%, 128, 0)", 0.3)).toBe("rgba(148, 163, 184, 0.3)");
    expect(withColorAlpha("not-a-color", 0.3)).toBe("rgba(148, 163, 184, 0.3)");
    expect(withColorAlpha("#12345", 0.2)).toBe("rgba(148, 163, 184, 0.2)");

    const bars = makeOhlcv(4);
    const out = projectCorePluginOutput({
      pluginId: "structure.fvg",
      bars,
      seriesByPlugin: {},
      overlays: [
        makeZoneOverlay("active-1", { status: "active" }),
        makeZoneOverlay("dormant-1", { status: "dormant", reason: "mitigated", endTs: bars[2]!.time }),
      ],
      includeEditableOverlays: true,
    });
    expect(out.boxes).toHaveLength(2);
    for (const box of out.boxes ?? []) {
      expect(box.bgColor ?? "").not.toMatch(/^#[0-9a-f]{9,}$/i);
      expect(box.borderColor ?? "").not.toMatch(/^#[0-9a-f]{9,}$/i);
    }
    const activeBox = out.boxes!.find((b) => b.id === "active-1")!;
    expect(activeBox.bgColor).toBe("rgba(6, 182, 212, 0.1)");
    expect(activeBox.borderColor).toBe("rgba(6, 182, 212, 0.52)");
  });

  it("handles dormant default visibility, truncation, localized suffix, 5-box cap, and po3 exemption", () => {
    expect(isExemptChartIndicatorNativeType("po3")).toBe(true);
    expect(isExemptChartIndicatorNativeType("vpvr")).toBe(true);
    expect(isExemptChartIndicatorNativeType(AGGREGATED_SIGNALS_NATIVE_TYPE)).toBe(true);

    const scriptDormant = makeZoneOverlay("s-d", { source: "SCRIPT", status: "dormant" });
    const humanDormant = makeZoneOverlay("h-d", { source: "HUMAN", status: "dormant" });
    const aiDormant = makeZoneOverlay("a-d", { source: "AI", status: "dormant" });

    expect(matchesOverlayView(scriptDormant, {})).toBe(true);
    expect(matchesOverlayView(scriptDormant, { status: "active" })).toBe(false);
    expect(matchesOverlayView(humanDormant, {})).toBe(false);
    expect(matchesOverlayView(aiDormant, {})).toBe(false);

    const bars = makeOhlcv(8);
    const controller = new VelaCoreProjectionController({ autoRegister: false });
    controller.setLocale("zh-CN");

    const overlays: ChartOverlay[] = Array.from({ length: 7 }, (_, i) =>
      makeZoneOverlay(`d-${i}`, {
        status: "dormant",
        reason: i % 2 === 0 ? "mitigated" : "broken",
        endTs: bars[Math.min(i, bars.length - 1)]!.time,
        updatedTs: BASE_TS + i * 1000,
      }),
    );

    const zhOut = projectCorePluginOutput({
      pluginId: "structure.fvg",
      bars,
      seriesByPlugin: {},
      overlays,
      includeEditableOverlays: true,
    });
    expect(zhOut.boxes).toHaveLength(5);
    const newest = zhOut.boxes!.find((b) => b.id === "d-6")!;
    expect(newest.extend).toBe("none");
    expect(newest.right).toBe(bars[6]!.time);
    expect(newest.borderStyle).toBe("dashed");
    expect(newest.borderColor).toBe("rgba(148, 163, 184, 0.36)");
    expect(newest.bgColor).toBe("rgba(148, 163, 184, 0.045)");
    expect(newest.textColor).toBe("#7c8494");
    expect(newest.text).toContain("· ✕ 已回补");

    const brokenBox = zhOut.boxes!.find((b) => b.id === "d-5")!;
    expect(brokenBox.text).toContain("· ✕ 已破位");

    controller.setLocale("en");
    const enOut = projectCorePluginOutput({
      pluginId: "structure.fvg",
      bars,
      seriesByPlugin: {},
      overlays,
      includeEditableOverlays: true,
    });
    expect(enOut.boxes!.find((b) => b.id === "d-6")!.text).toContain("· ✕ Mitigated");
    expect(enOut.boxes!.find((b) => b.id === "d-5")!.text).toContain("· ✕ Broken");
    controller.destroy();
  });

  it("aggregates cross-plugin signals into 3 tiers, emits once per chart, and toggles cleanSignalMode", async () => {
    const bars = makeOhlcv(5);
    const signals = [
      // Bar 0: Tier-3 resonance (2 distinct families: liquidity + price-action)
      {
        pluginId: "signal.liquidity-sweep",
        signal: { signalName: "liquidity_sweep_bullish", tsEvent: bars[0]!.time, direction: "bullish", price: "49950" },
      },
      {
        pluginId: "signal.pa-pullback",
        signal: { signalName: "pa_h2_bullish", tsEvent: bars[0]!.time, direction: "bullish", price: "49950" },
      },
      // Bar 1: Tier-2 overheat alert
      {
        pluginId: "indicator.market-regime",
        signal: { signalName: "funding_overheat_bearish", tsEvent: bars[1]!.time, direction: "bearish", price: "50250" },
      },
      // Bar 2: Tier-1 ordinary single-factor signal
      {
        pluginId: "signal.candlestick-patterns",
        signal: { signalName: "small_doji_neutral", tsEvent: bars[2]!.time, direction: "neutral", price: "50300" },
      },
    ];

    const fullAgg = projectAggregatedSignalsToPrimitives({
      signals,
      bars,
      cleanSignalMode: false,
      locale: "zh-CN",
    });
    expect(fullAgg.countByTier).toEqual({ tier1: 1, tier2: 1, tier3: 1 });
    expect(fullAgg.labels).toHaveLength(3);
    expect(fullAgg.backgrounds).toHaveLength(2);

    const tier3 = fullAgg.labels.find((l) => l.id === `agg-sig:${bars[0]!.time}:bullish`)!;
    expect(tier3.text).toMatch(/^★A\+ /);
    expect(tier3.text).toContain("Sweep");
    expect(tier3.text).toContain("H2");
    expect(tier3.color).toBe("#fde047");
    expect(tier3.textColor).toBe("#111318");
    expect(tier3.bold).toBe(true);
    expect(tier3.tooltip).toContain("\n");
    expect(fullAgg.backgrounds.find((b) => b.id === `agg-sig-bg:${bars[0]!.time}:bullish`)?.color).toBe(
      "rgba(253, 224, 71, 0.09)",
    );

    const tier2 = fullAgg.labels.find((l) => l.id === `agg-sig:${bars[1]!.time}:bearish`)!;
    expect(tier2.color).toBe("#ff2e63");
    expect(tier2.tooltip).toContain("\n");
    expect(fullAgg.backgrounds.find((b) => b.id === `agg-sig-bg:${bars[1]!.time}:bearish`)?.color).toBe(
      "rgba(255, 46, 99, 0.09)",
    );

    const tier1 = fullAgg.labels.find((l) => l.id === `agg-sig:${bars[2]!.time}:neutral`)!;
    expect(tier1.style).toBe("circle");
    expect(tier1.size).toBe("tiny");
    expect(tier1.color).toBe("rgba(148, 163, 184, 0.48)");

    const cleanAgg = projectAggregatedSignalsToPrimitives({
      signals,
      bars,
      cleanSignalMode: true,
      locale: "zh-CN",
    });
    expect(cleanAgg.labels).toHaveLength(2);
    expect(cleanAgg.labels.some((l) => l.id === `agg-sig:${bars[2]!.time}:neutral`)).toBe(false);

    // Controller + Bridge contract: default false, emitted once via singleton handle
    const chartHarness = createHeadlessChart("BINANCE:BTC-USDT-PERP", "60", bars);
    await chartHarness.chart.ready();
    const cell = {
      id: "cell-1",
      chart: chartHarness.chart,
      symbol: "BINANCE:BTC-USDT-PERP",
      timeframe: "60",
    };
    const ws = {
      replay: {
        active: false,
        start: vi.fn(),
        stop: vi.fn(),
        pause: vi.fn(),
        resume: vi.fn(),
        step: vi.fn(),
        on: () => () => {},
      } as unknown as Parameters<typeof attachVelaCoreBridge>[0]["replay"],
      cells: () => [cell],
      active: cell,
      chart: chartHarness.chart,
      on: () => () => {},
    };
    const bridge = attachVelaCoreBridge(ws, {
      gatewayClient: makeGateway(),
      instruments: INSTRUMENTS,
      autoSubscribeGatewayEvents: false,
      autoRegisterDrawingAction: false,
    });
    expect(bridge.getCleanSignalMode()).toBe(false);
    expect(bridge.projectionController.getCleanSignalMode()).toBe(false);

    const chartState: ChartStateResponse = {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      cutoffTs: bars[bars.length - 1]!.time,
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [],
      signals,
      activePlugins: [
        makePluginDescriptor("signal.liquidity-sweep", true),
        makePluginDescriptor("signal.pa-pullback", true),
        makePluginDescriptor("indicator.market-regime", true),
        makePluginDescriptor("signal.candlestick-patterns", true),
      ],
    };
    bridge.projectionController.syncChartState("cell-1", chartState);
    await new Promise((r) => setTimeout(r, 0));

    const aggHandles = chartHarness.chart
      .indicators()
      .filter((h) => h.nativeType === AGGREGATED_SIGNALS_NATIVE_TYPE);
    expect(aggHandles).toHaveLength(1);
    const pluginHandles = chartHarness.chart
      .indicators()
      .filter((h) => h.nativeType?.startsWith("talaria.core.") && h.nativeType !== AGGREGATED_SIGNALS_NATIVE_TYPE);
    for (const h of pluginHandles) {
      const model = chartHarness.getLatestModel(h.id);
      expect(model?.series.some((s) => s.kind === "markers") ?? false).toBe(false);
      expect(model?.labels ?? []).toHaveLength(0);
    }
    expect(chartHarness.getLatestModel(aggHandles[0]!.id)?.labels).toHaveLength(3);

    bridge.setCleanSignalMode(true);
    expect(bridge.getCleanSignalMode()).toBe(true);
    expect(chartHarness.getLatestModel(aggHandles[0]!.id)?.labels).toHaveLength(2);

    bridge.detach();
    chartHarness.dispose();
  });

  it("emits zero-autoscale edge LEDs for generic helper and indicator.market-regime", () => {
    const bars = makeOhlcv(4);
    const generic = projectSubpaneEdgeLedPrimitives({
      idPrefix: "test.led",
      barStepMs: STEP_MS,
      points: [
        {
          time: bars[1]!.time,
          edge: "top",
          color: "#ff2e63",
          glowColor: "rgba(255, 46, 99, 0.08)",
          tooltip: "Top alert",
        },
      ],
    });
    expect(generic.labels[0]).toMatchObject({
      yloc: "top",
      style: "square",
      size: "tiny",
      color: "#ff2e63",
      tooltip: "Top alert",
    });
    expect(generic.backgrounds[0]).toMatchObject({
      from: bars[1]!.time,
      to: bars[1]!.time + STEP_MS,
      color: "rgba(255, 46, 99, 0.08)",
    });

    const controller = new VelaCoreProjectionController({ autoRegister: false });
    controller.setLocale("zh-CN");
    const regimeOut = projectCorePluginOutput({
      pluginId: "indicator.market-regime",
      bars,
      seriesByPlugin: {
        "indicator.market-regime": [
          { tsEvent: bars[0]!.time, values: { regimeCode: assertDecimalStr("1") } },
          { tsEvent: bars[1]!.time, values: { regimeCode: assertDecimalStr("-2") } },
          { tsEvent: bars[2]!.time, values: { regimeCode: assertDecimalStr("-1") } },
          { tsEvent: bars[3]!.time, values: { regimeCode: assertDecimalStr("0") } },
        ],
      },
    });
    expect(regimeOut.labels).toHaveLength(2);
    expect(regimeOut.backgrounds).toHaveLength(2);
    const whipsawLed = regimeOut.labels!.find((l) => l.x === bars[1]!.time)!;
    const compressLed = regimeOut.labels!.find((l) => l.x === bars[2]!.time)!;
    expect(whipsawLed).toMatchObject({ yloc: "top", style: "square", size: "tiny", color: "#ff2e63" });
    expect(compressLed).toMatchObject({ yloc: "bottom", style: "square", size: "tiny", color: "#2dd4bf" });
    expect(whipsawLed.tooltip).toContain("-2");
    expect(compressLed.tooltip).toContain("-1");
    controller.destroy();
  });

  it("supports cvd-usd subpane (paired Spot vs Perp with divergence fill, single fallback, and gateway spot fetch)", async () => {
    expect(MARKET_DATA_SUBPANE_KEYS).toEqual(["oi", "rates", "ratio", "cvd-usd"]);
    expect(PERPETUAL_ONLY_MARKET_DATA_KEYS.has("cvd-usd")).toBe(false);
    expect(isMarketDataSubpaneAvailable("cvd-usd", "spot")).toBe(true);
    expect(isMarketDataSubpaneAvailable("cvd-usd", "perpetual")).toBe(true);

    const bars = makeOhlcv(3);
    const perpBars = makeBars("BINANCE:BTC-USDT-PERP", [60, 40, 55], [50_000, 50_000, 50_000]);
    const spotBars = makeBars("BINANCE:BTC-USDT-SPOT", [70, 50, 45], [50_000, 50_000, 50_000]);

    // Check math: delta = (2*buy - total) * close
    // Bar 0: perp=(2*60-100)*50000=+1_000_000; spot=(2*70-100)*50000=+2_000_000 (spot >= perp)
    // Bar 1: perp=1M+(-1M)=0; spot=2M+0=2M (spot >= perp)
    // Bar 2: perp=0+500k=500k; spot=2M-500k=1.5M (spot >= perp)
    const effective = buildEffectiveChartSeries({
      bars: perpBars,
      spotBars,
      timeframe: "1h",
      contractType: "perpetual",
      pluginSeriesByPlugin: {},
      pluginSeriesMetaByPlugin: {},
      enabledSubpanes: ["cvd-usd"],
      derivatives: [],
    });
    expect(effective.seriesByPlugin["market-data.cvd-usd"]).toHaveLength(3);
    expect(effective.seriesByPlugin["market-data.cvd-usd"]![0]!.values).toEqual({
      spotCvdUsd: "2000000",
      perpCvdUsd: "1000000",
    });

    // Bar 2 flips spot < perp when spot buy=10 -> delta=-4M -> cum=-2M
    const spotBarsFlip = makeBars("BINANCE:BTC-USDT-SPOT", [70, 50, 10], [50_000, 50_000, 50_000]);
    const pairedOut = projectMarketSubpaneOutput({
      key: "cvd-usd",
      chartBars: bars,
      marketData: {
        bars: perpBars,
        spotBars: spotBarsFlip,
        timeframe: "1h",
        contractType: "perpetual",
      },
    });
    expect(pairedOut.series).toHaveLength(2);
    expect(pairedOut.series![0]).toMatchObject({
      id: "market:market-data.cvd-usd:spotCvdUsd",
      style: { color: "#2dd4bf", lineStyle: "solid" },
    });
    expect(pairedOut.series![1]).toMatchObject({
      id: "market:market-data.cvd-usd:perpCvdUsd",
      style: { color: "#ff5c85", lineStyle: "dashed" },
    });
    expect(pairedOut.fills).toHaveLength(1);
    expect(pairedOut.fills![0]!.colors).toEqual([
      "rgba(45, 212, 191, 0.22)",
      "rgba(45, 212, 191, 0.22)",
      "rgba(255, 46, 99, 0.24)",
    ]);

    // Single fallback without spotBars
    const controller = new VelaCoreProjectionController({ instruments: INSTRUMENTS });
    controller.setLocale("zh-CN");
    const singleZh = projectMarketSubpaneOutput({
      key: "cvd-usd",
      chartBars: bars,
      marketData: {
        bars: perpBars,
        timeframe: "1h",
        contractType: "perpetual",
      },
    });
    expect(singleZh.series).toHaveLength(1);
    expect(singleZh.series![0]!.title).toBe("CVD (USD·单标的降级)");
    expect(singleZh.fills).toBeUndefined();

    controller.setLocale("en");
    const singleEn = projectMarketSubpaneOutput({
      key: "cvd-usd",
      chartBars: bars,
      marketData: {
        bars: perpBars,
        timeframe: "1h",
        contractType: "perpetual",
      },
    });
    expect(singleEn.series![0]!.title).toBe("CVD (USD · Single fallback)");

    // Gateway auto-fetch of matching spot pair (no direct exchange access)
    const queryBars = vi.fn(async (instrumentId: string, timeframe: "1h", cutoffTs = Date.now()) => ({
      instrument: INSTRUMENTS.find((i) => i.instrumentId === instrumentId) ?? INSTRUMENTS[1]!,
      timeframe,
      cutoffTs,
      bars: spotBars,
      derivatives: [],
    }));
    const gw = makeGateway({ queryBars });
    controller.setGatewayClient(gw);
    const chartHarness = createHeadlessChart("BINANCE:BTC-USDT-PERP", "60", bars);
    await chartHarness.chart.ready();
    controller.bindChart("c-cvd", chartHarness.chart, {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      enabledMarketSubpanes: ["cvd-usd"],
    });
    controller.syncMarketData("c-cvd", {
      bars: perpBars,
      timeframe: "1h",
      contractType: "perpetual",
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(queryBars).toHaveBeenCalledWith(
      "BINANCE:BTC-USDT-SPOT",
      "1h",
      perpBars[2]!.tsEvent + STEP_MS,
      3,
      false,
      undefined,
      undefined,
      false,
    );
    const desc = getNativeIndicator(marketSubpaneToNativeType("cvd-usd"));
    expect(desc?.isSupported?.("BINANCE:BTC-USDT-SPOT", chartHarness.chart.data)).toBe(true);
    const cvdHandle = chartHarness.chart
      .indicators()
      .find((h) => h.nativeType === marketSubpaneToNativeType("cvd-usd"));
    expect(cvdHandle).toBeDefined();
    expect(chartHarness.getLatestModel(cvdHandle!.id)?.series).toHaveLength(2);
    expect(chartHarness.getLatestModel(cvdHandle!.id)?.fills).toHaveLength(1);

    controller.destroy();
    chartHarness.dispose();
  });

  it("skips paired spot queryBars fetch and drops in-flight spot results when readOnly (snapshot replay)", async () => {
    const bars = makeOhlcv(3);
    const perpBars = makeBars("BINANCE:BTC-USDT-PERP", [60, 40, 55], [50_000, 50_000, 50_000]);
    const spotBars = makeBars("BINANCE:BTC-USDT-SPOT", [70, 50, 45], [50_000, 50_000, 50_000]);

    const queryBars = vi.fn(async (instrumentId: string, timeframe: "1h", cutoffTs = Date.now()) => ({
      instrument: INSTRUMENTS.find((i) => i.instrumentId === instrumentId) ?? INSTRUMENTS[1]!,
      timeframe,
      cutoffTs,
      bars: spotBars,
      derivatives: [],
    }));
    const controller = new VelaCoreProjectionController({
      instruments: INSTRUMENTS,
      gatewayClient: makeGateway({ queryBars }),
    });
    const chartHarness = createHeadlessChart("BINANCE:BTC-USDT-PERP", "60", bars);
    await chartHarness.chart.ready();

    controller.bindChart("c-replay", chartHarness.chart, {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      enabledMarketSubpanes: ["cvd-usd"],
    });
    controller.setChartReadOnly("c-replay", true);
    controller.syncMarketData("c-replay", {
      bars: perpBars,
      timeframe: "1h",
      contractType: "perpetual",
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(queryBars).not.toHaveBeenCalled();

    const cvdHandle = chartHarness.chart
      .indicators()
      .find((h) => h.nativeType === marketSubpaneToNativeType("cvd-usd"));
    expect(cvdHandle).toBeDefined();
    expect(chartHarness.getLatestModel(cvdHandle!.id)?.series).toHaveLength(1);
    expect(chartHarness.getLatestModel(cvdHandle!.id)?.fills ?? []).toHaveLength(0);

    // Also verify an in-flight response is ignored if the chart enters readOnly before it resolves
    let resolveInFlight!: (value: Awaited<ReturnType<TalariaGatewayClient["queryBars"]>>) => void;
    const deferredQueryBars = vi.fn(
      () =>
        new Promise<Awaited<ReturnType<TalariaGatewayClient["queryBars"]>>>((resolve) => {
          resolveInFlight = resolve;
        }),
    );
    controller.setGatewayClient(makeGateway({ queryBars: deferredQueryBars }));
    controller.setChartReadOnly("c-replay", false);
    controller.syncMarketData("c-replay", {
      bars: perpBars,
      timeframe: "1h",
      contractType: "perpetual",
    });
    expect(deferredQueryBars).toHaveBeenCalledTimes(1);

    controller.setChartReadOnly("c-replay", true);
    resolveInFlight({
      instrument: INSTRUMENTS[1]!,
      timeframe: "1h",
      cutoffTs: Date.now(),
      bars: spotBars,
      derivatives: [],
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(chartHarness.getLatestModel(cvdHandle!.id)?.series).toHaveLength(1);
    expect(chartHarness.getLatestModel(cvdHandle!.id)?.fills ?? []).toHaveLength(0);

    controller.destroy();
    chartHarness.dispose();
  });

  it("H1/H6/H7: snapshot replay makes zero setPluginConfig writes, guards epoch/cancel, and uniquely restores/blocks PO3", async () => {
    const bars = makeOhlcv(4);
    const barRecords = makeBars("BINANCE:BTC-USDT-PERP", [60, 55, 50, 45]);
    const setPluginConfig = vi.fn(async (pluginId: string, input: { enabled: boolean; params: Record<string, unknown> }) => ({
      pluginId,
      enabled: input.enabled,
      params: input.params,
      updatedTs: Date.now(),
    }));

    // Register a lightweight mock `po3` native indicator for headless Vela
    registerNativeIndicator({
      type: "po3",
      title: "PO3",
      paneHint: "price",
      overlay: true,
      inputsSchema: () => [],
      defaultInputs: () => ({}),
      create: () => ({
        start(ctx) {
          ctx.setStatus("live");
          ctx.emit({ series: [] });
        },
        onBars() {},
        onViewport() {},
        setInputs() {},
        suspend() {},
        resume() {},
        stop() {},
      }),
    });

    const makeSnap = (snapshotId: string, instrumentId = "BINANCE:BTC-USDT-PERP"): SnapshotReplayPayload => ({
      snapshot: {
        snapshotId,
        instrumentId,
        timeframe: "1h",
        reason: "MANUAL_VIEW",
        cutoffTs: barRecords[3]!.tsEvent,
        createdTs: barRecords[3]!.tsEvent,
        sha256: "deadbeef",
        barCount: barRecords.length,
        derivativeCount: 0,
      },
      parameterSource: "SNAPSHOT_CONTEXT",
      bars: barRecords,
      derivatives: [],
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [],
      signals: [],
    });

    let resolveSnapA!: (val: SnapshotReplayPayload) => void;
    let resolveSnapB!: (val: SnapshotReplayPayload) => void;
    const replaySnapshot = vi.fn((snapshotId: string) => {
      if (snapshotId === "snap-A") {
        return new Promise<SnapshotReplayPayload>((resolve) => {
          resolveSnapA = resolve;
        });
      }
      if (snapshotId === "snap-B") {
        return new Promise<SnapshotReplayPayload>((resolve) => {
          resolveSnapB = resolve;
        });
      }
      return Promise.resolve(makeSnap(snapshotId));
    });

    const chartHarness = createHeadlessChart("BINANCE:BTC-USDT-PERP", "60", bars);
    await chartHarness.chart.ready();
    const cell = {
      id: "cell-snap",
      chart: chartHarness.chart,
      symbol: "BINANCE:BTC-USDT-PERP",
      timeframe: "60",
    };
    const ws = {
      replay: {
        state: { active: false },
        start: vi.fn(),
        stop: vi.fn(),
        pause: vi.fn(),
        resume: vi.fn(),
        step: vi.fn(),
        on: () => () => {},
      } as unknown as Parameters<typeof attachVelaCoreBridge>[0]["replay"],
      cells: () => [cell],
      active: cell,
      chart: chartHarness.chart,
      on: () => () => {},
    };
    const bridge = attachVelaCoreBridge(ws, {
      gatewayClient: makeGateway({ setPluginConfig, replaySnapshot }),
      instruments: INSTRUMENTS,
      plugins: [makePluginDescriptor("indicator.ema", true)],
      autoSubscribeGatewayEvents: false,
      autoRegisterDrawingAction: false,
    });

    // Mount live EMA and visible PO3 handle (note initial handle ID)
    chartHarness.chart.addNativeIndicator("talaria.core.indicator.ema");
    const po3Before = chartHarness.chart.addNativeIndicator("po3");
    const po3OriginalId = po3Before.id;
    expect(po3Before.visible).toBe(true);

    // H1 + H7: Enter & exit snapshot replay -> zero setPluginConfig writes & PO3 restored under new handle ID
    await bridge.enterSnapshotReplay("snap-sync", { cellId: "cell-snap" });
    expect(setPluginConfig).not.toHaveBeenCalled();
    expect(chartHarness.chart.indicators().filter((h) => h.nativeType === "po3")).toHaveLength(0);

    // H7: Attempt to mount PO3 during read-only snapshot -> intercepted/removed
    chartHarness.chart.addNativeIndicator("po3");
    expect(chartHarness.chart.indicators().filter((h) => h.nativeType === "po3")).toHaveLength(0);

    await bridge.exitSnapshotReplay();
    expect(setPluginConfig).not.toHaveBeenCalled();
    const po3After = chartHarness.chart.indicators().filter((h) => h.nativeType === "po3");
    expect(po3After).toHaveLength(1);
    expect(po3After[0]!.id).not.toBe(po3OriginalId);
    expect(po3After[0]!.visible).toBe(true);

    // H7: Multiple PO3 handles on same cell (one visible, one already hidden) preserve individual visibility
    const po3VisSet = vi.fn();
    const po3HidSet = vi.fn();
    const po3Vis = {
      id: "po3-vis",
      nativeType: "po3",
      visible: true,
      setVisible(v: boolean) {
        po3VisSet(v);
        this.visible = v;
      },
      remove: vi.fn(),
      inputValues: () => ({}),
    };
    const po3Hid = {
      id: "po3-hid",
      nativeType: "po3",
      visible: false,
      setVisible(v: boolean) {
        po3HidSet(v);
        this.visible = v;
      },
      remove: vi.fn(),
      inputValues: () => ({}),
    };
    const multiPo3Chart = {
      data: {},
      market: { symbol: "BINANCE:BTC-USDT-PERP", timeframe: "60" },
      indicators: () => [po3Vis, po3Hid],
      setMarket: vi.fn(async () => {}),
      on: () => () => {},
      bars: () => bars,
    };
    const multiCell = {
      id: "cell-multi-po3",
      chart: multiPo3Chart as unknown as Vela,
      symbol: "BINANCE:BTC-USDT-PERP",
      timeframe: "60",
    };
    const multiWs = {
      replay: {
        state: { active: false },
        start: vi.fn(),
        stop: vi.fn(),
        pause: vi.fn(),
        resume: vi.fn(),
        step: vi.fn(),
        on: () => () => {},
      } as unknown as Parameters<typeof attachVelaCoreBridge>[0]["replay"],
      cells: () => [multiCell],
      active: multiCell,
      chart: multiCell.chart,
      on: () => () => {},
    };
    const multiBridge = attachVelaCoreBridge(multiWs, {
      gatewayClient: makeGateway({ setPluginConfig, replaySnapshot }),
      instruments: INSTRUMENTS,
      autoSubscribeGatewayEvents: false,
      autoRegisterDrawingAction: false,
    });
    await multiBridge.enterSnapshotReplay("snap-multi", { cellId: "cell-multi-po3" });
    expect(po3Vis.visible).toBe(false);
    expect(po3Hid.visible).toBe(false);
    expect(po3HidSet).not.toHaveBeenCalled();
    await multiBridge.exitSnapshotReplay();
    expect(po3Vis.visible).toBe(true);
    expect(po3Hid.visible).toBe(false);
    expect(po3HidSet).not.toHaveBeenCalledWith(true);
    multiBridge.detach();

    // H6: Out-of-order A -> B responses never let A overwrite B
    const pA = bridge.enterSnapshotReplay("snap-A", { cellId: "cell-snap" });
    const pB = bridge.enterSnapshotReplay("snap-B", { cellId: "cell-snap" });
    resolveSnapB(makeSnap("snap-B"));
    await pB;
    resolveSnapA(makeSnap("snap-A"));
    await pA;
    expect(bridge.getSnapshotReplayState().active).toBe(true);
    expect(bridge.getSnapshotReplayState().snapshotId).toBe("snap-B");

    // H6: Cancelling while loading prevents late response from re-entering read-only
    await bridge.exitSnapshotReplay();
    const pCancel = bridge.enterSnapshotReplay("snap-A", { cellId: "cell-snap" });
    await bridge.exitSnapshotReplay();
    resolveSnapA(makeSnap("snap-A"));
    await pCancel;
    expect(bridge.getSnapshotReplayState().active).toBe(false);

    // H1 rollback: setMarket failure rolls back readOnly/PO3 with zero setPluginConfig writes
    const origSetMarket = chartHarness.chart.setMarket.bind(chartHarness.chart);
    chartHarness.chart.setMarket = vi.fn(async () => {
      throw new Error("setMarket boom");
    });
    await expect(bridge.enterSnapshotReplay("snap-fail", { cellId: "cell-snap" })).rejects.toThrow("setMarket boom");
    expect(bridge.getSnapshotReplayState().active).toBe(false);
    expect(setPluginConfig).not.toHaveBeenCalled();
    const po3AfterFail = chartHarness.chart.indicators().filter((h) => h.nativeType === "po3");
    expect(po3AfterFail).toHaveLength(1);
    expect(po3AfterFail[0]!.visible).toBe(true);
    chartHarness.chart.setMarket = origSetMarket;

    bridge.detach();
    unregisterNativeIndicator("po3");
    chartHarness.dispose();
  });

  it("H2: warm live spotBarsCache does not leak into snapshot CVD and in-flight readOnly responses do not pollute cache", async () => {
    const bars = makeOhlcv(3);
    const perpBars = makeBars("BINANCE:BTC-USDT-PERP", [60, 40, 55], [50_000, 50_000, 50_000]);
    const spotBars = makeBars("BINANCE:BTC-USDT-SPOT", [70, 50, 45], [50_000, 50_000, 50_000]);
    const queryBars = vi.fn(async (instrumentId: string, timeframe: "1h", cutoffTs = Date.now()) => ({
      instrument: INSTRUMENTS.find((i) => i.instrumentId === instrumentId) ?? INSTRUMENTS[1]!,
      timeframe,
      cutoffTs,
      bars: spotBars,
      derivatives: [],
    }));
    const controller = new VelaCoreProjectionController({
      instruments: INSTRUMENTS,
      gatewayClient: makeGateway({ queryBars }),
    });
    const chartHarness = createHeadlessChart("BINANCE:BTC-USDT-PERP", "60", bars);
    await chartHarness.chart.ready();

    controller.bindChart("c-warm", chartHarness.chart, {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      enabledMarketSubpanes: ["cvd-usd"],
    });
    controller.syncMarketData("c-warm", {
      bars: perpBars,
      timeframe: "1h",
      contractType: "perpetual",
    });
    await new Promise((r) => setTimeout(r, 10));
    const cvdHandle = chartHarness.chart
      .indicators()
      .find((h) => h.nativeType === marketSubpaneToNativeType("cvd-usd"))!;
    expect(chartHarness.getLatestModel(cvdHandle.id)?.series).toHaveLength(2);

    // Enter snapshot replay with warm cache -> must drop live spotBars and fall back to single line
    controller.setChartReadOnly("c-warm", true);
    controller.syncMarketData("c-warm", {
      bars: perpBars,
      timeframe: "1h",
      contractType: "perpetual",
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(chartHarness.getLatestModel(cvdHandle.id)?.series).toHaveLength(1);
    expect(chartHarness.getLatestModel(cvdHandle.id)?.fills ?? []).toHaveLength(0);

    // Verify in-flight response entering readOnly does NOT pollute shared spotBarsCache
    const freshPerpBars = makeBars("BINANCE:BTC-USDT-PERP", [52, 48, 60], [51_000, 51_000, 51_000]);
    let resolveDeferred!: (val: Awaited<ReturnType<TalariaGatewayClient["queryBars"]>>) => void;
    let callCount = 0;
    const deferredGw = vi.fn(() => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<Awaited<ReturnType<TalariaGatewayClient["queryBars"]>>>((resolve) => {
          resolveDeferred = resolve;
        });
      }
      return Promise.resolve({
        instrument: INSTRUMENTS[1]!,
        timeframe: "1h" as const,
        cutoffTs: Date.now(),
        bars: spotBars,
        derivatives: [],
      });
    });
    controller.setGatewayClient(makeGateway({ queryBars: deferredGw }));
    controller.setChartReadOnly("c-warm", false);
    controller.syncMarketData("c-warm", { bars: freshPerpBars, timeframe: "1h", contractType: "perpetual" });
    controller.setChartReadOnly("c-warm", true);
    resolveDeferred({
      instrument: INSTRUMENTS[1]!,
      timeframe: "1h",
      cutoffTs: Date.now(),
      bars: spotBars,
      derivatives: [],
    });
    await new Promise((r) => setTimeout(r, 10));
    // Re-enter live mode: cache must NOT have been polluted, so queryBars is invoked a 2nd time
    controller.setChartReadOnly("c-warm", false);
    controller.syncMarketData("c-warm", { bars: freshPerpBars, timeframe: "1h", contractType: "perpetual" });
    await new Promise((r) => setTimeout(r, 10));
    expect(deferredGw).toHaveBeenCalledTimes(2);

    controller.destroy();
    chartHarness.dispose();
  });

  it("M1/A2/M2/M3: CVD common t0 rebase, carry-forward, zero string, no-intersection fallback, quote/venue pairing, shared single-flight, retry, LRU, and structural remount", async () => {
    // M1: Spot starts later at bar 1 (t0) and skips bar 2 -> bar 0 null, bar 1 rebased from 0, bar 2 carry-forward, "0" preserved
    const perpBars = makeBars("BINANCE:BTC-USDT-PERP", [60, 50, 55, 65], [50_000, 50_000, 50_000, 50_000]);
    const spotSparse = [
      // Earlier unaligned bar that MUST NOT contaminate spot baseline
      {
        ...makeBars("BINANCE:BTC-USDT-SPOT", [99], [50_000])[0]!,
        tsEvent: BASE_TS - STEP_MS,
        tsAvailable: BASE_TS,
      },
      // Common t0 = bar 1, takerBuy=50 -> delta=0 -> "0"
      { ...perpBars[1]!, instrumentId: "BINANCE:BTC-USDT-SPOT", takerBuyVolume: assertDecimalStr("50") },
      // Bar 2 intentionally omitted on spot -> carry forward "0"
      // Bar 3 present, takerBuy=70 -> delta=+2M
      { ...perpBars[3]!, instrumentId: "BINANCE:BTC-USDT-SPOT", takerBuyVolume: assertDecimalStr("70") },
    ];
    const rebased = buildEffectiveChartSeries({
      bars: perpBars,
      spotBars: spotSparse,
      timeframe: "1h",
      contractType: "perpetual",
      pluginSeriesByPlugin: {},
      pluginSeriesMetaByPlugin: {},
      enabledSubpanes: ["cvd-usd"],
      derivatives: [],
    });
    const rebasedPts = rebased.seriesByPlugin["market-data.cvd-usd"]!;
    expect(rebasedPts[0]!.values).toEqual({ spotCvdUsd: null, perpCvdUsd: null });
    expect(rebasedPts[1]!.values).toEqual({ spotCvdUsd: "0", perpCvdUsd: "0" });
    expect(rebasedPts[2]!.values).toEqual({ spotCvdUsd: "0", perpCvdUsd: "500000" });
    expect(rebasedPts[3]!.values).toEqual({ spotCvdUsd: "2000000", perpCvdUsd: "2000000" });

    // M1: No intersection falls back to single cvdUsd (never empty array)
    const disjointSpot = [
      { ...perpBars[0]!, instrumentId: "BINANCE:BTC-USDT-SPOT", tsEvent: BASE_TS - 10 * STEP_MS, tsAvailable: BASE_TS - 9 * STEP_MS },
    ];
    const fallback = buildEffectiveChartSeries({
      bars: perpBars,
      spotBars: disjointSpot,
      timeframe: "1h",
      contractType: "perpetual",
      pluginSeriesByPlugin: {},
      pluginSeriesMetaByPlugin: {},
      enabledSubpanes: ["cvd-usd"],
      derivatives: [],
    });
    expect(fallback.seriesByPlugin["market-data.cvd-usd"]).toHaveLength(4);
    expect(Object.keys(fallback.seriesByPlugin["market-data.cvd-usd"]![0]!.values)).toEqual(["cvdUsd"]);

    // A2: Pairing requires same venue, same base, and same quote or both USD stablecoins
    const mixedInstruments: Instrument[] = [
      ...INSTRUMENTS,
      {
        instrumentId: "BINANCE:BTC-EUR-PERP",
        venue: "BINANCE",
        symbol: "BTCEUR",
        baseAsset: "BTC",
        quoteAsset: "EUR",
        contractType: "perpetual",
        priceTick: assertDecimalStr("0.1"),
        qtyStep: assertDecimalStr("0.001"),
        priceScale: 1,
        qtyScale: 3,
        active: true,
      },
      {
        instrumentId: "OKX:SOL-USDC-SPOT",
        venue: "OKX",
        symbol: "SOLUSDC-SPOT",
        baseAsset: "SOL",
        quoteAsset: "USDC",
        contractType: "spot",
        priceTick: assertDecimalStr("0.01"),
        qtyStep: assertDecimalStr("0.1"),
        priceScale: 2,
        qtyScale: 1,
        active: true,
      },
      {
        instrumentId: "BINANCE:SOL-USDC-SPOT",
        venue: "BINANCE",
        symbol: "SOLUSDC-SPOT",
        baseAsset: "SOL",
        quoteAsset: "USDC",
        contractType: "spot",
        priceTick: assertDecimalStr("0.01"),
        qtyStep: assertDecimalStr("0.1"),
        priceScale: 2,
        qtyScale: 1,
        active: true,
      },
    ];
    const bars3 = makeOhlcv(3);
    const perpSol = makeBars("BINANCE:SOL-USDT-PERP", [60, 55, 65]);
    const perpEur = makeBars("BINANCE:BTC-EUR-PERP", [60, 55, 65]);
    const spotSolUsdc = makeBars("BINANCE:SOL-USDC-SPOT", [65, 50, 70]);
    const pairQuery = vi.fn(async (instrumentId: string, timeframe: "1h", cutoffTs = Date.now()) => ({
      instrument: mixedInstruments.find((i) => i.instrumentId === instrumentId) ?? mixedInstruments[0]!,
      timeframe,
      cutoffTs,
      bars: spotSolUsdc,
      derivatives: [],
    }));
    const controller = new VelaCoreProjectionController({
      instruments: mixedInstruments,
      gatewayClient: makeGateway({ queryBars: pairQuery }),
    });
    const cEur = createHeadlessChart("BINANCE:BTC-EUR-PERP", "60", bars3);
    const cSol1 = createHeadlessChart("BINANCE:SOL-USDT-PERP", "60", bars3);
    const cSol2 = createHeadlessChart("BINANCE:SOL-USDT-PERP", "60", bars3);
    await Promise.all([cEur.chart.ready(), cSol1.chart.ready(), cSol2.chart.ready()]);

    controller.bindChart("c-eur", cEur.chart, {
      instrumentId: "BINANCE:BTC-EUR-PERP",
      timeframe: "1h",
      enabledMarketSubpanes: ["cvd-usd"],
    });
    controller.syncMarketData("c-eur", { bars: perpEur, timeframe: "1h", contractType: "perpetual" });
    await new Promise((r) => setTimeout(r, 10));
    expect(pairQuery).not.toHaveBeenCalled();

    // M2: Dual charts share ONE in-flight promise and both commit paired series independently
    controller.bindChart("c-sol-1", cSol1.chart, {
      instrumentId: "BINANCE:SOL-USDT-PERP",
      timeframe: "1h",
      enabledMarketSubpanes: ["cvd-usd"],
    });
    controller.bindChart("c-sol-2", cSol2.chart, {
      instrumentId: "BINANCE:SOL-USDT-PERP",
      timeframe: "1h",
      enabledMarketSubpanes: ["cvd-usd"],
    });
    const solHandle1 = cSol1.chart.indicators().find((h) => h.nativeType === marketSubpaneToNativeType("cvd-usd"))!;
    const setInputsSpy = vi.spyOn(solHandle1, "setInputs");
    controller.syncMarketData("c-sol-1", { bars: perpSol, timeframe: "1h", contractType: "perpetual" });
    controller.syncMarketData("c-sol-2", { bars: perpSol, timeframe: "1h", contractType: "perpetual" });
    await new Promise((r) => setTimeout(r, 10));
    expect(pairQuery).toHaveBeenCalledTimes(1);
    expect(pairQuery).toHaveBeenCalledWith(
      "BINANCE:SOL-USDC-SPOT",
      "1h",
      perpSol[2]!.tsEvent + STEP_MS,
      3,
      false,
      undefined,
      undefined,
      false,
    );
    const solHandle2 = cSol2.chart.indicators().find((h) => h.nativeType === marketSubpaneToNativeType("cvd-usd"))!;
    expect(cSol1.getLatestModel(solHandle1.id)?.series).toHaveLength(2);
    expect(cSol2.getLatestModel(solHandle2.id)?.series).toHaveLength(2);
    // M3: empty -> paired triggers handle.setInputs({}) structural remount
    expect(setInputsSpy).toHaveBeenCalledWith({});

    // M2: Failure clears attemptedKey so subsequent sync retries
    const barsRetry = makeBars("BINANCE:SOL-USDT-PERP", [60, 55, 65, 70]);
    let failOnce = true;
    const retryQuery = vi.fn(async (instrumentId: string, timeframe: "1h", cutoffTs = Date.now()) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("transient failure");
      }
      return {
        instrument: mixedInstruments.find((i) => i.instrumentId === instrumentId)!,
        timeframe,
        cutoffTs,
        bars: makeBars("BINANCE:SOL-USDC-SPOT", [65, 50, 70, 80]),
        derivatives: [],
      };
    });
    controller.setGatewayClient(makeGateway({ queryBars: retryQuery }));
    controller.syncMarketData("c-sol-1", { bars: barsRetry, timeframe: "1h", contractType: "perpetual" });
    await new Promise((r) => setTimeout(r, 10));
    expect(retryQuery).toHaveBeenCalledTimes(1);
    controller.syncMarketData("c-sol-1", { bars: barsRetry, timeframe: "1h", contractType: "perpetual" });
    await new Promise((r) => setTimeout(r, 10));
    expect(retryQuery).toHaveBeenCalledTimes(2);
    expect(cSol1.getLatestModel(solHandle1.id)?.series).toHaveLength(2);

    // M2: Out-of-order left-prepend response is discarded without overwriting newer window
    let resolveOldWindow!: (val: Awaited<ReturnType<TalariaGatewayClient["queryBars"]>>) => void;
    const leftPrependQuery = vi.fn((instrumentId: string, timeframe: "1h", cutoffTs = Date.now(), limitBars = 4) => {
      if (limitBars === 4) {
        return new Promise<Awaited<ReturnType<TalariaGatewayClient["queryBars"]>>>((resolve) => {
          resolveOldWindow = resolve;
        });
      }
      return Promise.resolve({
        instrument: mixedInstruments.find((i) => i.instrumentId === instrumentId)!,
        timeframe,
        cutoffTs,
        bars: makeBars("BINANCE:SOL-USDC-SPOT", [50, 50, 50, 50, 50]),
        derivatives: [],
      });
    });
    controller.setGatewayClient(makeGateway({ queryBars: leftPrependQuery }));
    const oldWin = makeBars("BINANCE:SOL-USDT-PERP", [60, 55, 65, 71]);
    const prependedWin = [
      { ...oldWin[0]!, tsEvent: BASE_TS - STEP_MS, tsAvailable: BASE_TS },
      ...oldWin,
    ];
    controller.syncMarketData("c-sol-1", { bars: oldWin, timeframe: "1h", contractType: "perpetual" });
    controller.syncMarketData("c-sol-1", { bars: prependedWin, timeframe: "1h", contractType: "perpetual" });
    await new Promise((r) => setTimeout(r, 10));
    resolveOldWindow({
      instrument: mixedInstruments.find((i) => i.instrumentId === "BINANCE:SOL-USDC-SPOT")!,
      timeframe: "1h",
      cutoffTs: Date.now(),
      bars: makeBars("BINANCE:SOL-USDC-SPOT", [99, 99, 99, 99]),
      derivatives: [],
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(leftPrependQuery).toHaveBeenCalledTimes(2);

    // M2: Bounded LRU cache evicts oldest beyond 32 entries
    const lruQuery = vi.fn(async (instrumentId: string, timeframe: "1h", cutoffTs = Date.now(), limitBars = 3) => ({
      instrument: mixedInstruments.find((i) => i.instrumentId === instrumentId)!,
      timeframe,
      cutoffTs,
      bars: makeBars("BINANCE:SOL-USDC-SPOT", Array.from({ length: limitBars }, () => 60)),
      derivatives: [],
    }));
    controller.setGatewayClient(makeGateway({ queryBars: lruQuery }));
    const makeWindow = (idx: number) =>
      makeBars("BINANCE:SOL-USDT-PERP", [60, 50, 70 + idx]);
    for (let i = 0; i < 33; i += 1) {
      controller.syncMarketData("c-sol-1", { bars: makeWindow(i), timeframe: "1h", contractType: "perpetual" });
    }
    await new Promise((r) => setTimeout(r, 15));
    expect(lruQuery).toHaveBeenCalledTimes(33);
    // Window 0 was evicted after 32 newer inserts -> re-requesting it hits queryBars again
    controller.syncMarketData("c-sol-1", { bars: makeWindow(0), timeframe: "1h", contractType: "perpetual" });
    await new Promise((r) => setTimeout(r, 10));
    expect(lruQuery).toHaveBeenCalledTimes(34);

    controller.destroy();
    cEur.dispose();
    cSol1.dispose();
    cSol2.dispose();
  });

  it("H5/A1: bar replay cursor filters unclosed/future signals, dynamically revives future dormant SCRIPT zones, and restores on exit", () => {
    const bars = makeOhlcv(5);
    const cursorTs = bars[2]!.time;
    const overlays: ChartOverlay[] = [
      makeZoneOverlay("future-start", { status: "active", startTs: bars[3]!.time }),
      makeZoneOverlay("dormant-future-end", {
        source: "SCRIPT",
        status: "dormant",
        reason: "mitigated",
        startTs: bars[0]!.time,
        endTs: bars[4]!.time,
      }),
      makeZoneOverlay("dormant-past-end", {
        source: "SCRIPT",
        status: "dormant",
        reason: "broken",
        startTs: bars[0]!.time,
        endTs: bars[1]!.time,
      }),
    ];

    const adjusted = projectOverlaysForBarReplayCursor(overlays, cursorTs);
    expect(adjusted.map((o) => o.overlayId)).toEqual(["dormant-future-end", "dormant-past-end"]);
    const revived = adjusted.find((o) => o.overlayId === "dormant-future-end")!;
    expect(revived.lifecycle?.status).toBe("active");
    expect(revived.geometry.kind === "zone" ? revived.geometry.endTs : undefined).toBeUndefined();

    const replayOut = projectCorePluginOutput({
      pluginId: "structure.fvg",
      bars,
      seriesByPlugin: {},
      overlays,
      includeEditableOverlays: true,
      barReplayCursorTs: cursorTs,
    });
    const revivedBox = replayOut.boxes!.find((b) => b.id === "dormant-future-end")!;
    expect(revivedBox.right).toBe(cursorTs);
    expect(revivedBox.text).not.toContain("✕");
    expect(revivedBox.borderColor).not.toBe("rgba(148, 163, 184, 0.36)");
    const pastDormantBox = replayOut.boxes!.find((b) => b.id === "dormant-past-end")!;
    expect(pastDormantBox.text).toContain("✕");

    // Exit replay (null cursor) restores original dormant overlay without mutating input
    const restoredOut = projectCorePluginOutput({
      pluginId: "structure.fvg",
      bars,
      seriesByPlugin: {},
      overlays,
      includeEditableOverlays: true,
      barReplayCursorTs: null,
    });
    expect(restoredOut.boxes!.find((b) => b.id === "dormant-future-end")!.text).toContain("✕");
    expect(restoredOut.boxes!.find((b) => b.id === "dormant-future-end")!.right).toBe(bars[4]!.time);

    // Signals filtered to closed bars <= cursorTs
    const sigAgg = projectAggregatedSignalsToPrimitives({
      signals: [
        { pluginId: "signal.pa-pullback", signal: { signalName: "pa_h1_bullish", tsEvent: bars[1]!.time, direction: "bullish" } },
        { pluginId: "signal.pa-pullback", signal: { signalName: "pa_h2_bullish", tsEvent: bars[2]!.time, direction: "bullish" } },
        { pluginId: "signal.pa-pullback", signal: { signalName: "pa_h2_bullish", tsEvent: bars[3]!.time, direction: "bullish" } },
      ],
      bars,
      barReplayCursorTs: cursorTs,
      hasBarRecords: true,
      closedBarTimes: new Set([bars[0]!.time, bars[1]!.time]),
    });
    expect(sigAgg.labels.map((l) => l.x)).toEqual([bars[1]!.time]);
  });

  it("M8 & M9: unifies SCRIPT dormant cap across live/snapshot split and splits overheat/whipsaw/compression alert semantics", () => {
    const scriptDormant = makeZoneOverlay("s-dormant", { source: "SCRIPT", status: "dormant" });
    const scriptActive = makeZoneOverlay("s-active", { source: "SCRIPT", status: "active" });
    expect(isEditableDrawingOverlay(scriptDormant)).toBe(false);
    expect(isEditableDrawingOverlay(scriptActive)).toBe(true);

    const manyDormant: ChartOverlay[] = Array.from({ length: 8 }, (_, i) =>
      makeZoneOverlay(`cap-${i}`, {
        source: "SCRIPT",
        status: "dormant",
        pluginId: "structure.fvg",
        endTs: BASE_TS + i * STEP_MS,
        updatedTs: BASE_TS + i * 1000,
      }),
    );
    const capped = capDormantBoxOverlays(manyDormant, 5);
    expect(capped).toHaveLength(5);
    expect(capped.map((o) => o.overlayId)).toEqual(["cap-3", "cap-4", "cap-5", "cap-6", "cap-7"]);

    const bars = makeOhlcv(4);
    const agg = projectAggregatedSignalsToPrimitives({
      signals: [
        { pluginId: "indicator.market-regime", signal: { signalName: "funding_overheat_bearish", tsEvent: bars[0]!.time, direction: "bearish" } },
        { pluginId: "indicator.market-regime", signal: { signalName: "whipsaw_chop_neutral", tsEvent: bars[1]!.time, direction: "neutral" } },
        { pluginId: "indicator.market-regime", signal: { signalName: "volatility_compression_bullish", tsEvent: bars[2]!.time, direction: "bullish" } },
      ],
      bars,
      locale: "zh-CN",
    });
    const overheat = agg.labels.find((l) => l.x === bars[0]!.time)!;
    const whipsaw = agg.labels.find((l) => l.x === bars[1]!.time)!;
    const compress = agg.labels.find((l) => l.x === bars[2]!.time)!;
    expect(overheat.color).toBe(OVERHEAT_ALERT_COLOR);
    expect(overheat.tooltip).toContain("过热预警");
    expect(whipsaw.color).toBe(WHIPSAW_ALERT_COLOR);
    expect(whipsaw.tooltip).toContain("洗盘警示");
    expect(compress.color).toBe(ICE_COMPRESSION_COLOR);
    expect(compress.tooltip).toContain("压缩/超卖提示");
  });

  it("R3 #5a: accumulates paired CVD across union timeline when perp skips an intermediate bar", () => {
    const t0 = BASE_TS;
    const t1 = BASE_TS + STEP_MS;
    const t2 = BASE_TS + 2 * STEP_MS;
    const makeDeltaBar = (instrumentId: string, tsEvent: number, deltaUsd: number): BarRecord => {
      // With volume=100, close=100 => delta = (2*buy - 100)*100 => buy = 50 + deltaUsd/200
      const buyVol = 50 + deltaUsd / 200;
      return {
        instrumentId,
        timeframe: "1h",
        tsEvent,
        tsAvailable: tsEvent + STEP_MS,
        open: assertDecimalStr("100"),
        high: assertDecimalStr("105"),
        low: assertDecimalStr("95"),
        close: assertDecimalStr("100"),
        volume: assertDecimalStr("100"),
        takerBuyVolume: assertDecimalStr(String(buyVol)),
        isClosed: true,
      };
    };

    const perpBars = [
      makeDeltaBar("BINANCE:BTC-USDT-PERP", t0, 100),
      // t1 intentionally missing on perp
      makeDeltaBar("BINANCE:BTC-USDT-PERP", t2, 300),
    ];
    const spotBars = [
      makeDeltaBar("BINANCE:BTC-USDT-SPOT", t0, 400),
      makeDeltaBar("BINANCE:BTC-USDT-SPOT", t1, 200),
      makeDeltaBar("BINANCE:BTC-USDT-SPOT", t2, 200),
    ];

    const result = buildEffectiveChartSeries({
      bars: perpBars,
      spotBars,
      timeframe: "1h",
      contractType: "perpetual",
      pluginSeriesByPlugin: {},
      pluginSeriesMetaByPlugin: {},
      enabledSubpanes: ["cvd-usd"],
      derivatives: [],
    });
    const pts = result.seriesByPlugin["market-data.cvd-usd"]!;
    expect(pts).toHaveLength(2);
    expect(pts[0]).toEqual({ tsEvent: t0, values: { spotCvdUsd: "400", perpCvdUsd: "100" } });
    expect(pts[1]).toEqual({ tsEvent: t2, values: { spotCvdUsd: "800", perpCvdUsd: "400" } });
  });

  it("R3 #1 & #2: keeps strict closed-bar cursor during intrabar ticks, filters future signals/CVD/derivatives, and enforces FVG/Nison/geometry confirmation", async () => {
    const bars5 = makeOhlcv(5);
    const [b0, b1, b2, b3, b4] = bars5 as [OHLCV, OHLCV, OHLCV, OHLCV, OHLCV];

    // #1: projectAggregatedSignalsToPrimitives drops tsEvent > cursorTs even when hasBarRecords is false,
    // and enforces tsAvailable <= expectedBarCloseTs(cursorTs, timeframe) when hasBarRecords is true.
    const aggNoRecords = projectAggregatedSignalsToPrimitives({
      signals: [
        { pluginId: "signal.pa-pullback", signal: { signalName: "pa_h1_bullish", tsEvent: b0.time, direction: "bullish" } },
        { pluginId: "signal.pa-pullback", signal: { signalName: "pa_h2_bullish", tsEvent: b1.time, direction: "bullish" } },
      ],
      bars: bars5,
      barReplayCursorTs: b0.time,
      hasBarRecords: false,
    });
    expect(aggNoRecords.labels.map((l) => l.x)).toEqual([b0.time]);

    const lateBarRecords: BarRecord[] = makeBars("BINANCE:BTC-USDT-PERP", [60, 70, 80]).map((b, i) => ({
      ...b,
      isClosed: true,
      // For cursorTs = b1.time, pitCutoffTs = b1.time + STEP_MS = b0.time + 2*STEP_MS.
      // Give b0 a late revision arriving strictly after pitCutoffTs.
      tsAvailable: i === 0 ? b.tsEvent + 3 * STEP_MS : b.tsEvent + STEP_MS,
    }));
    const aggLateAvail = projectAggregatedSignalsToPrimitives({
      signals: [
        { pluginId: "signal.pa-pullback", signal: { signalName: "pa_h1_bullish", tsEvent: b0.time, direction: "bullish" } },
        { pluginId: "signal.pa-pullback", signal: { signalName: "pa_h2_bullish", tsEvent: b1.time, direction: "bullish" } },
      ],
      bars: bars5,
      barReplayCursorTs: b1.time,
      hasBarRecords: true,
      timeframe: "1h",
      barRecords: lateBarRecords,
      closedBarTimes: new Set([b0.time, b1.time]),
    });
    expect(aggLateAvail.labels.map((l) => l.x)).toEqual([b1.time]);

    // #1: projectMarketSubpaneOutput hides T1 CVD on tick 1/10 (cursorTs = T0 < T1) for raw and prealigned.
    const rawCvdBars: BarRecord[] = [
      { ...makeBars("BINANCE:BTC-USDT-PERP", [60])[0]!, tsEvent: b0.time, tsAvailable: b0.time + STEP_MS, close: assertDecimalStr("100"), volume: assertDecimalStr("100"), takerBuyVolume: assertDecimalStr("52") },
      { ...makeBars("BINANCE:BTC-USDT-PERP", [70])[0]!, tsEvent: b1.time, tsAvailable: b1.time + STEP_MS, close: assertDecimalStr("100"), volume: assertDecimalStr("100"), takerBuyVolume: assertDecimalStr("51") },
    ];
    const rawCvdOut = projectMarketSubpaneOutput({
      key: "cvd-usd",
      chartBars: [b0, b1],
      marketData: { bars: rawCvdBars, timeframe: "1h", contractType: "perpetual" },
      barReplayCursorTs: b0.time,
    });
    const rawSeries = rawCvdOut.series![0]!;
    expect(rawSeries.kind === "line" ? rawSeries.points : []).toEqual([
      { time: b0.time, value: 400 },
      { time: b1.time, value: null },
    ]);

    const prealignedCvdOut = projectMarketSubpaneOutput({
      key: "cvd-usd",
      chartBars: [b0, b1],
      marketData: {
        timeframe: "1h",
        contractType: "perpetual",
        prealignedSeriesByPlugin: {
          "market-data.cvd-usd": [
            { tsEvent: b0.time, values: { cvdUsd: assertDecimalStr("400") } },
            { tsEvent: b1.time, values: { cvdUsd: assertDecimalStr("600") } },
          ],
        },
      },
      barReplayCursorTs: b0.time,
    });
    const preSeries = prealignedCvdOut.series![0]!;
    expect(preSeries.kind === "line" ? preSeries.points : []).toEqual([
      { time: b0.time, value: 400 },
      { time: b1.time, value: null },
    ]);

    // #1: Bridge never advances barReplayCursorTs on forming bar ticks and calls computeChartState(cutoff).
    const h = createHeadlessChart("BINANCE:BTC-USDT-PERP", "60", [b0, b1, b2]);
    await h.chart.ready();
    const chartStateCalls: Array<{ cutoffTs?: number }> = [];
    const gwEvents = new Set<(ev: unknown) => void>();
    const replayState = { active: false, playing: false, cursorTime: null as number | null, remaining: 0, nextTime: null as number | null, intervalMs: 1000 };
    const cellListeners = new Map<string, Set<(payload: unknown) => void>>();
    const origOn = h.chart.on.bind(h.chart);
    const wrappedChart = Object.create(h.chart, {
      replay: { get: () => ({ state: replayState }) },
      on: {
        value: (ev: string, fn: (p: unknown) => void) => {
          let s = cellListeners.get(ev);
          if (!s) {
            s = new Set();
            cellListeners.set(ev, s);
          }
          s.add(fn);
          const off = origOn(ev as never, fn as never);
          return () => {
            s!.delete(fn);
            off();
          };
        },
      },
    }) as Vela;
    const emitChart = (ev: string, payload: unknown) => {
      for (const fn of cellListeners.get(ev) ?? []) fn(payload);
    };
    const fakeWs = {
      replay: {
        state: replayState,
        start: vi.fn(async () => {}),
        stop: vi.fn(() => { replayState.active = false; }),
        on: () => () => {},
      },
      cells: () => [{ id: "c-replay", chart: wrappedChart, symbol: "BINANCE:BTC-USDT-PERP", timeframe: "60" }],
      active: { id: "c-replay", chart: wrappedChart, symbol: "BINANCE:BTC-USDT-PERP", timeframe: "60" },
      chart: wrappedChart,
      on: () => () => {},
    };
    const bridge = attachVelaCoreBridge(fakeWs as never, {
      instruments: INSTRUMENTS,
      enabledMarketSubpanes: ["cvd-usd"],
      gatewayClient: makeGateway({
        computeChartState: vi.fn(async (instrumentId, timeframe, cutoffTs) => {
          chartStateCalls.push({ cutoffTs });
          return {
            instrumentId,
            timeframe,
            cutoffTs: cutoffTs ?? Date.now(),
            seriesByPlugin: {},
            seriesMetaByPlugin: {},
            overlays: [],
            signals: [],
            activePlugins: [],
          };
        }),
        subscribeEvents: (cb) => {
          gwEvents.add(cb as (ev: unknown) => void);
          return () => gwEvents.delete(cb as (ev: unknown) => void);
        },
      }),
    });

    bridge.syncMarketData("BINANCE:BTC-USDT-PERP", "1h", {
      bars: rawCvdBars,
      timeframe: "1h",
      contractType: "perpetual",
    });
    const cvdHandle = wrappedChart.indicators().find((ind) => ind.nativeType === marketSubpaneToNativeType("cvd-usd"))!;

    replayState.active = true;
    replayState.cursorTime = b0.time;
    emitChart("replay:start", { cursorTime: b0.time, remaining: 2 });
    await new Promise((r) => setTimeout(r, 10));
    expect(chartStateCalls).toEqual([{ cutoffTs: b0.time + STEP_MS }]);

    // Forming tick 1/10 of bar T1 arrives while replay.state.cursorTime stays T0
    emitChart("bar", { ...b1, close: b1.close + 1 });
    // Live pushes during bar replay must be ignored
    for (const cb of gwEvents) {
      cb({
        type: "plugin.evaluated",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        pluginId: "indicator.ema",
        series: [{ tsEvent: b1.time, values: { ema: assertDecimalStr("99999") } }],
        overlays: [],
        signals: [],
        tsEvaluated: b1.time,
      });
    }
    bridge.syncMarketData("BINANCE:BTC-USDT-PERP", "1h", {
      bars: [
        rawCvdBars[0]!,
        { ...rawCvdBars[1]!, takerBuyVolume: assertDecimalStr("99") },
      ],
      timeframe: "1h",
      contractType: "perpetual",
    });
    const modelAfterTick = h.getLatestModel(cvdHandle.id)?.series[0];
    const b1Point = modelAfterTick && modelAfterTick.kind === "line"
      ? modelAfterTick.points.find((p: { time: number }) => p.time === b1.time)
      : undefined;
    expect(b1Point?.value ?? null).toBeNull();

    // replay:step advances to b1 and triggers cutoff query at b1 close
    replayState.cursorTime = b1.time;
    emitChart("replay:step", { cursorTime: b1.time, remaining: 1 });
    await new Promise((r) => setTimeout(r, 10));
    expect(chartStateCalls).toEqual([
      { cutoffTs: b0.time + STEP_MS },
      { cutoffTs: b1.time + STEP_MS },
    ]);

    // replay:end clears bar replay and triggers live sync (cutoffTs undefined)
    replayState.active = false;
    replayState.cursorTime = null;
    emitChart("replay:end", {});
    await new Promise((r) => setTimeout(r, 10));
    expect(chartStateCalls[chartStateCalls.length - 1]).toEqual({ cutoffTs: undefined });

    // #2: FVG hidden at b0 and b1, confirmed at b2; Nison window confirmed at b2; trendline/channel/drawing at max endpoint
    const fvg = makeZoneOverlay(`structure.fvg:fvg-bullish:${b1.time}`, {
      pluginId: "structure.fvg",
      startTs: b0.time,
    });
    const nisonWin: ChartOverlay = {
      ...makeZoneOverlay(`structure.candlestick:nison-rising-window:abc:${b2.time}`, {
        pluginId: "structure.candlestick",
        startTs: b1.time,
      }),
    };
    const trendline: ChartOverlay = {
      overlayId: "tl-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      kind: "trendline",
      source: "SCRIPT",
      title: "TL",
      pluginId: "structure.auto-trendlines",
      geometry: {
        kind: "trendline",
        start: { ts: b0.time, price: assertDecimalStr("100") },
        end: { ts: b3.time, price: assertDecimalStr("110") },
        extendRight: false,
      },
      lineage: [],
      lifecycle: { role: "trendline", status: "active", reason: "active", purposes: [] },
      active: true,
      createdTs: b3.time,
      updatedTs: b3.time,
    };
    const channel: ChartOverlay = {
      overlayId: "ch-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      kind: "channel",
      source: "SCRIPT",
      title: "CH",
      pluginId: "structure.auto-trendlines",
      geometry: {
        kind: "channel",
        upperStart: { ts: b0.time, price: assertDecimalStr("110") },
        upperEnd: { ts: b4.time, price: assertDecimalStr("120") },
        lowerStart: { ts: b0.time, price: assertDecimalStr("90") },
        lowerEnd: { ts: b2.time, price: assertDecimalStr("95") },
        extendRight: false,
      },
      lineage: [],
      lifecycle: { role: "channel", status: "active", reason: "active", purposes: [] },
      active: true,
      createdTs: b4.time,
      updatedTs: b4.time,
    };
    const drawing: ChartOverlay = {
      overlayId: "dr-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      kind: "drawing",
      source: "HUMAN",
      title: "DR",
      geometry: {
        kind: "drawing",
        drawingType: "trend_line",
        anchors: [
          { ts: b0.time, price: assertDecimalStr("100") },
          { ts: b3.time, price: assertDecimalStr("105") },
        ],
      },
      lineage: [],
      active: true,
      createdTs: b3.time,
      updatedTs: b3.time,
    };
    const all = [fvg, nisonWin, trendline, channel, drawing];
    expect(projectOverlaysForBarReplayCursor(all, b0.time, { timeframe: "1h", closedBarTimes: [b0.time] })).toEqual([]);
    expect(projectOverlaysForBarReplayCursor(all, b1.time, { timeframe: "1h", closedBarTimes: [b0.time, b1.time] })).toEqual([]);
    expect(
      projectOverlaysForBarReplayCursor(all, b2.time, { timeframe: "1h", closedBarTimes: [b0.time, b1.time, b2.time] }).map((o) => o.overlayId),
    ).toEqual([fvg.overlayId, nisonWin.overlayId]);
    // Without closedBarTimes, falls back to expectedBarCloseTs
    expect(projectOverlaysForBarReplayCursor([fvg], b1.time, { timeframe: "1h" })).toEqual([]);
    expect(projectOverlaysForBarReplayCursor([fvg], b2.time, { timeframe: "1h" }).map((o) => o.overlayId)).toEqual([fvg.overlayId]);
    // When b0 is outside closedBarTimes, falls back to b1Ts in key
    expect(projectOverlaysForBarReplayCursor([fvg], b2.time, { timeframe: "1h", closedBarTimes: [b1.time, b2.time] }).map((o) => o.overlayId)).toEqual([fvg.overlayId]);
    expect(
      projectOverlaysForBarReplayCursor(all, b3.time, { timeframe: "1h", closedBarTimes: [b0.time, b1.time, b2.time, b3.time] }).map((o) => o.overlayId),
    ).toEqual([fvg.overlayId, nisonWin.overlayId, "tl-1", "dr-1"]);
    expect(
      projectOverlaysForBarReplayCursor(all, b4.time, { timeframe: "1h", closedBarTimes: [b0.time, b1.time, b2.time, b3.time, b4.time] }).map((o) => o.overlayId),
    ).toEqual([fvg.overlayId, nisonWin.overlayId, "tl-1", "ch-1", "dr-1"]);

    bridge.detach();
    h.dispose();
  });

  it("R3 #3 & #4: blocks bar replay during pending enter, rolls back cancelled enter, shares double-click exit promise, keeps active/readOnly on failed exit", async () => {
    const bars3 = makeOhlcv(3);
    const h = createHeadlessChart("BINANCE:BTC-USDT-PERP", "60", bars3);
    await h.chart.ready();
    const phases: Array<{ active: boolean; phase: SnapshotReplayPhase | undefined }> = [];
    let rejectNextSetMarket = false;
    const setMarketGate: { resolve?: () => void } = {};
    let gateSetMarket = false;
    const origSetMarket = h.chart.setMarket.bind(h.chart);
    const setMarketSpy = vi.spyOn(h.chart, "setMarket").mockImplementation(async (opts) => {
      if (rejectNextSetMarket) {
        rejectNextSetMarket = false;
        throw new Error("setMarket boom");
      }
      if (gateSetMarket) {
        gateSetMarket = false;
        await new Promise<void>((resolve) => {
          setMarketGate.resolve = resolve;
        });
      }
      return origSetMarket(opts);
    });

    const replayState = { active: false, playing: false, cursorTime: null as number | null, remaining: 0, nextTime: null as number | null, intervalMs: 1000 };
    const wsStartRaw = vi.fn(async () => { replayState.active = true; });
    const fakeWs = {
      replay: {
        state: replayState,
        start: wsStartRaw,
        stop: vi.fn(() => { replayState.active = false; }),
        on: () => () => {},
      },
      cells: () => [{ id: "c-life", chart: h.chart, symbol: "BINANCE:BTC-USDT-PERP", timeframe: "60" }],
      active: { id: "c-life", chart: h.chart, symbol: "BINANCE:BTC-USDT-PERP", timeframe: "60" },
      chart: h.chart,
      on: () => () => {},
    };

    let resolveSnapPayload!: (p: SnapshotReplayPayload) => void;
    const makePayload = (id: string): SnapshotReplayPayload => ({
      snapshot: {
        snapshotId: id,
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        cutoffTs: bars3[2]!.time,
        reason: "MANUAL_VIEW",
        sha256: "a".repeat(64),
        createdTs: bars3[2]!.time,
        barCount: 3,
        derivativeCount: 0,
      },
      parameterSource: "CURRENT_CONFIG_FALLBACK",
      bars: makeBars("BINANCE:BTC-USDT-PERP", [60, 50, 70]),
      derivatives: [],
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [],
      signals: [],
    });

    const bridge = attachVelaCoreBridge(fakeWs as never, {
      instruments: INSTRUMENTS,
      gatewayClient: makeGateway({
        replaySnapshot: vi.fn((id: string) => new Promise<SnapshotReplayPayload>((resolve) => {
          resolveSnapPayload = resolve;
          void id;
        })),
      }),
    });
    const unsub = bridge.subscribeSnapshotReplay((s) => {
      phases.push({ active: s.active, phase: s.phase });
    });

    // 1. Pending replaySnapshot blocks both startBarReplay and direct ws.replay.start
    const pendingEnter = bridge.enterSnapshotReplay("snap-pending");
    expect(bridge.getSnapshotReplayState()).toMatchObject({ active: false, phase: "entering" });
    expect(await bridge.startBarReplay({ from: BASE_TS })).toEqual({ started: false, blockedReason: "snapshot_replay_active" });
    await fakeWs.replay.start();
    expect(wsStartRaw).not.toHaveBeenCalled();

    // Cancel pending enter before replaySnapshot resolves -> idle
    const cancelled = await bridge.exitSnapshotReplay();
    expect(cancelled).toMatchObject({ active: false, phase: "idle" });
    resolveSnapPayload(makePayload("snap-pending"));
    await pendingEnter;
    expect(bridge.getSnapshotReplayState()).toMatchObject({ active: false, phase: "idle" });

    // 2. Cancel during setMarket does not publish active=true and rolls back readOnly
    gateSetMarket = true;
    const enterGated = bridge.enterSnapshotReplay("snap-gated");
    resolveSnapPayload(makePayload("snap-gated"));
    await new Promise((r) => setTimeout(r, 10));
    expect(bridge.getSnapshotReplayState()).toMatchObject({ active: false, phase: "entering" });
    await bridge.exitSnapshotReplay();
    expect(bridge.getSnapshotReplayState()).toMatchObject({ active: false, phase: "idle" });
    setMarketGate.resolve?.();
    await enterGated;
    expect(bridge.getSnapshotReplayState()).toMatchObject({ active: false, phase: "idle" });
    // After rollback, bar replay is unblocked again
    expect(await bridge.startBarReplay({ from: BASE_TS })).toEqual({ started: true });
    replayState.active = false;

    // 3. Normal enter -> phase: entering -> active
    const enterOk = bridge.enterSnapshotReplay("snap-ok");
    resolveSnapPayload(makePayload("snap-ok"));
    const entered = await enterOk;
    expect(entered).toMatchObject({ active: true, phase: "active" });

    // 4. Failed exit restores active=true/phase="active" so retry succeeds
    rejectNextSetMarket = true;
    await expect(bridge.exitSnapshotReplay()).rejects.toThrow("setMarket boom");
    expect(bridge.getSnapshotReplayState()).toMatchObject({ active: true, phase: "active", locked: true });

    // 5. Double-click exit shares exact same Promise and transitions exiting -> idle
    gateSetMarket = true;
    const p1 = bridge.exitSnapshotReplay();
    const p2 = bridge.exitSnapshotReplay();
    expect(p1).toBe(p2);
    expect(bridge.getSnapshotReplayState()).toMatchObject({ active: true, phase: "exiting" });
    setMarketGate.resolve?.();
    const exited = await p1;
    expect(exited).toMatchObject({ active: false, phase: "idle", locked: false });
    expect(setMarketSpy).toHaveBeenCalled();

    // Check phase transitions recorded
    expect(phases.some((p) => p.phase === "entering" && !p.active)).toBe(true);
    expect(phases.some((p) => p.phase === "exiting" && p.active)).toBe(true);
    expect(phases[phases.length - 1]).toEqual({ active: false, phase: "idle" });

    unsub();
    bridge.detach();
    h.dispose();
  });

  it("R3 #6: switching USDT->USDC paired spot discards stale USDT response and removing spot immediately falls back to single cvdUsd", async () => {
    const usdcInst: Instrument = {
      instrumentId: "BINANCE:BTC-USDC-SPOT",
      venue: "BINANCE",
      symbol: "BTCUSDC-SPOT",
      baseAsset: "BTC",
      quoteAsset: "USDC",
      contractType: "spot",
      priceTick: assertDecimalStr("0.01"),
      qtyStep: assertDecimalStr("0.00001"),
      priceScale: 2,
      qtyScale: 5,
      active: true,
    };
    const btcPerp = INSTRUMENTS[0]!;
    const btcUsdtSpot = INSTRUMENTS[1]!;
    const bars3 = makeOhlcv(3);
    const perpBars = makeBars(btcPerp.instrumentId, [60, 50, 70]);

    let resolveUsdt!: (val: Awaited<ReturnType<TalariaGatewayClient["queryBars"]>>) => void;
    const queryBars = vi.fn((instrumentId: string, timeframe: "1h", cutoffTs = Date.now()) => {
      if (instrumentId === btcUsdtSpot.instrumentId) {
        return new Promise<Awaited<ReturnType<TalariaGatewayClient["queryBars"]>>>((resolve) => {
          resolveUsdt = resolve;
        });
      }
      return Promise.resolve({
        instrument: usdcInst,
        timeframe,
        cutoffTs,
        bars: makeBars(usdcInst.instrumentId, [80, 90, 95]),
        derivatives: [],
      });
    });

    const controller = new VelaCoreProjectionController({
      instruments: [btcPerp, btcUsdtSpot],
      gatewayClient: makeGateway({ queryBars }),
    });
    const h = createHeadlessChart(btcPerp.instrumentId, "60", bars3);
    await h.chart.ready();
    controller.bindChart("c-peer", h.chart, {
      instrumentId: btcPerp.instrumentId,
      timeframe: "1h",
      enabledMarketSubpanes: ["cvd-usd"],
    });
    const cvdHandle = h.chart.indicators().find((ind) => ind.nativeType === marketSubpaneToNativeType("cvd-usd"))!;

    controller.syncMarketData("c-peer", { bars: perpBars, timeframe: "1h", contractType: "perpetual" });
    expect(queryBars).toHaveBeenCalledTimes(1);

    // Switch peer from USDT spot to USDC spot before USDT responds
    controller.setInstruments([btcPerp, usdcInst]);
    await new Promise((r) => setTimeout(r, 10));
    expect(queryBars).toHaveBeenCalledTimes(2);
    const usdcSeries = h.getLatestModel(cvdHandle.id)?.series ?? [];
    expect(usdcSeries).toHaveLength(2);
    const usdcLastSpot = usdcSeries[0]?.kind === "line" ? usdcSeries[0].points[2]?.value : null;

    // Late USDT response must be discarded without overwriting USDC series
    resolveUsdt({
      instrument: btcUsdtSpot,
      timeframe: "1h",
      cutoffTs: Date.now(),
      bars: makeBars(btcUsdtSpot.instrumentId, [10, 10, 10]),
      derivatives: [],
    });
    await new Promise((r) => setTimeout(r, 10));
    const afterLate = h.getLatestModel(cvdHandle.id)?.series ?? [];
    expect(afterLate[0]?.kind === "line" ? afterLate[0].points[2]?.value : null).toBe(usdcLastSpot);

    // Removing spot instrument immediately falls back to single cvdUsd line
    controller.setInstruments([btcPerp]);
    const fallbackSeries = h.getLatestModel(cvdHandle.id)?.series ?? [];
    expect(fallbackSeries).toHaveLength(1);
    expect(fallbackSeries[0]?.id).toContain(":cvdUsd");

    controller.destroy();
    h.dispose();
  });

  it("R3 #7: syncCell runs single-flight with one coalesced trailing refresh (no starvation on 4 slow refreshes) and dedupes intrabar bar events", async () => {
    const bars3 = makeOhlcv(3);
    const h = createHeadlessChart("BINANCE:BTC-USDT-PERP", "60", bars3);
    await h.chart.ready();
    vi.useFakeTimers();
    try {
      const listeners = new Map<string, Set<(p: unknown) => void>>();
      const origOn = h.chart.on.bind(h.chart);
      const wrappedChart = Object.create(h.chart, {
        on: {
          value: (ev: string, fn: (p: unknown) => void) => {
            let s = listeners.get(ev);
            if (!s) {
              s = new Set();
              listeners.set(ev, s);
            }
            s.add(fn);
            const off = origOn(ev as never, fn as never);
            return () => {
              s!.delete(fn);
              off();
            };
          },
        },
      }) as Vela;
      const emitBar = (bar: OHLCV) => {
        for (const fn of listeners.get("bar") ?? []) fn(bar);
      };

      const fakeWs = {
        replay: { state: { active: false, playing: false, cursorTime: null, remaining: 0, nextTime: null, intervalMs: 1000 }, start: async () => {}, stop: () => {}, on: () => () => {} },
        cells: () => [{ id: "c-sf", chart: wrappedChart, symbol: "BINANCE:BTC-USDT-PERP", timeframe: "60" }],
        active: { id: "c-sf", chart: wrappedChart, symbol: "BINANCE:BTC-USDT-PERP", timeframe: "60" },
        chart: wrappedChart,
        on: () => () => {},
      };

      let computeCalls = 0;
      const committedOverIds: string[][] = [];
      const bridge = attachVelaCoreBridge(fakeWs as never, {
        instruments: INSTRUMENTS,
        gatewayClient: makeGateway({
          computeChartState: vi.fn((instrumentId, timeframe, cutoffTs = Date.now()) => {
            const callNo = ++computeCalls;
            return new Promise<ChartStateResponse>((resolve) => {
              setTimeout(() => {
                resolve({
                  instrumentId,
                  timeframe,
                  cutoffTs,
                  seriesByPlugin: {},
                  seriesMetaByPlugin: {},
                  overlays: [makeZoneOverlay(`ov-call-${callNo}`)],
                  signals: [],
                  activePlugins: [],
                });
              }, 500);
            });
          }),
        }),
      });
      bridge.subscribeCellOverlays((cellId) => {
        const snap = bridge.getCellOverlaySnapshot(cellId);
        if (snap) {
          committedOverIds.push(snap.overlays.map((o) => o.overlayId));
        }
      });

      // 4 syncCell calls spaced 145ms apart against 500ms slow request
      const p1 = bridge.syncCell("c-sf");
      await vi.advanceTimersByTimeAsync(145);
      const p2 = bridge.syncCell("c-sf");
      await vi.advanceTimersByTimeAsync(145);
      const p3 = bridge.syncCell("c-sf");
      await vi.advanceTimersByTimeAsync(145);
      const p4 = bridge.syncCell("c-sf");
      expect(p2).toBe(p3);
      expect(p3).toBe(p4);
      expect(computeCalls).toBe(1);

      // Finish call #1 at t=500ms -> commits immediately and triggers exactly 1 coalesced trailing call #2
      await vi.advanceTimersByTimeAsync(65);
      expect(committedOverIds.some((ids) => ids.includes("ov-call-1"))).toBe(true);
      expect(computeCalls).toBe(2);

      // Finish trailing call #2 at t=1000ms
      await vi.advanceTimersByTimeAsync(500);
      await Promise.all([p1, p2, p3, p4]);
      expect(computeCalls).toBe(2);
      expect(committedOverIds.some((ids) => ids.includes("ov-call-2"))).toBe(true);

      // Repeated intrabar ticks with same bar.time only trigger one live sync (120ms debounce + 500ms fetch)
      emitBar({ ...bars3[2]!, close: 50_301 });
      await vi.advanceTimersByTimeAsync(700);
      expect(computeCalls).toBe(3);
      emitBar({ ...bars3[2]!, close: 50_302 });
      emitBar({ ...bars3[2]!, close: 50_303 });
      await vi.advanceTimersByTimeAsync(700);
      expect(computeCalls).toBe(3);

      bridge.detach();
      h.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
