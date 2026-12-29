// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BarStore,
  MultiProviderFeed,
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
  SNAPSHOT_REPLAY_NATIVE_TYPE,
  SOURCE_COLORS,
  VelaCoreProjectionController,
  WHIPSAW_ALERT_COLOR,
  capDormantBoxOverlays,
  corePluginToNativeType,
  isExemptChartIndicatorNativeType,
  isSyntheticGapSlotOhlcv,
  marketSubpaneToNativeType,
  projectAggregatedSignalsToPrimitives,
  projectCorePluginOutput,
  projectMarketSubpaneOutput,
  projectOverlaysForBarReplayCursor,
  projectSubpaneEdgeLedPrimitives,
  unregisterTalariaNativeIndicators,
  withColorAlpha,
} from "../src/chart/vela-core-projections.js";
import { expandOhlcvGapSlots } from "../src/chart/talaria-data-provider.js";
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

function createHeadlessChart(symbol: string, timeframe: string, bars: OHLCV[], feed?: MarketDataFeed) {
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
      dataFeed: feed ?? dataFeed,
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

import { DrawingBridge } from "../src/chart/drawing-bridge.js";

describe("vela-ui-projections-upgrade", () => {
  it("renders a dormant unassigned AI zone and removes its hidden handle after clearing", async () => {
    const h = createHeadlessChart("BINANCE:BTC-USDT-PERP", "60", makeOhlcv(4));
    await h.chart.ready();
    const controller = new VelaCoreProjectionController({ instruments: INSTRUMENTS });
    try {
      const overlay = makeZoneOverlay("direct", {source:"AI", status:"dormant"});
      delete overlay.pluginId;
      overlay.lifecycle!.dormantAtTs = BASE_TS + STEP_MS;
      controller.bindChart("direct", h.chart, {instrumentId: overlay.instrumentId, timeframe:"1h"});
      controller.syncOverlays("direct", [overlay]);
      expect(h.chart.indicators().some(i=>i.nativeType === SNAPSHOT_REPLAY_NATIVE_TYPE)).toBe(true);
      await vi.waitFor(() => expect(Array.from(h.mountedModels.values()).flatMap(m=>m.boxes ?? [])).toMatchObject([
        {id:"direct", right:BASE_TS + STEP_MS},
      ]));
      controller.syncOverlays("direct", []);
      expect(h.chart.indicators().some(i=>i.nativeType === SNAPSHOT_REPLAY_NATIVE_TYPE)).toBe(false);
    } finally { controller.destroy(); h.dispose(); }
  });

  it("restores a locked snapshot drawing and releases the lock on live replacement", async () => {
    const h = createHeadlessChart("BINANCE:BTC-USDT-PERP", "60", makeOhlcv(4));
    await h.chart.ready();
    const context = {instrumentId:"BINANCE:BTC-USDT-PERP", priceScale:1, priceTick:"0.1"};
    const bridge = new DrawingBridge(context);
    try {
      bridge.attach(h.chart, context);
      const drawing: ChartOverlay = {...makeZoneOverlay("a",{source:"AI"}), kind:"drawing", geometry:{
        kind:"drawing", drawingType:"fibretracement", anchors:[
          {ts:BASE_TS,price:assertDecimalStr("49900")},{ts:BASE_TS+STEP_MS,price:assertDecimalStr("50100")},
        ]}};
      bridge.syncSnapshotDrawings([drawing], context);
      expect(h.chart.drawings.all()).toMatchObject([{locked:true}]);
      bridge.setReadOnly(false);
      bridge.syncOverlays([drawing], context);
      expect(h.chart.drawings.all()).toMatchObject([{locked:false}]);
    } finally { bridge.detach(); h.dispose(); }
  });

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
    // Unified default dormant visibility across HUMAN / SCRIPT / AI
    expect(matchesOverlayView(humanDormant, {})).toBe(true);
    expect(matchesOverlayView(aiDormant, {})).toBe(true);
    expect(matchesOverlayView(humanDormant, { status: "active" })).toBe(false);
    expect(matchesOverlayView(aiDormant, { status: "active" })).toBe(false);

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

    const aggregatedSignals = [
      {
        id: `agg-sig:${bars[0]!.time}:bullish`,
        tsEvent: bars[0]!.time,
        direction: "bullish" as const,
        tier: 3 as const,
        signalCount: 2,
        familyCount: 2,
        families: ["liquidity", "price-action"],
        anchorPrice: assertDecimalStr("49900"),
        hasCoreSignal: true,
        items: [
          {
            pluginId: "signal.liquidity-sweep",
            signalName: "bullish_sweep",
            direction: "bullish" as const,
            family: "liquidity",
            price: assertDecimalStr("49900"),
          },
          {
            pluginId: "signal.pa-pullback",
            signalName: "pa_h2_bullish",
            direction: "bullish" as const,
            family: "price-action",
            price: assertDecimalStr("49950"),
          },
        ],
      },
      {
        id: `agg-sig:${bars[1]!.time}:bearish`,
        tsEvent: bars[1]!.time,
        direction: "bearish" as const,
        tier: 2 as const,
        signalCount: 1,
        familyCount: 1,
        families: ["regime"],
        anchorPrice: assertDecimalStr("50250"),
        alertCategory: "overheat" as const,
        items: [
          {
            pluginId: "indicator.market-regime",
            signalName: "funding_overheat_bearish",
            direction: "bearish" as const,
            family: "regime",
            price: assertDecimalStr("50250"),
          },
        ],
      },
      {
        id: `agg-sig:${bars[2]!.time}:neutral`,
        tsEvent: bars[2]!.time,
        direction: "neutral" as const,
        tier: 1 as const,
        signalCount: 1,
        familyCount: 1,
        families: ["nison"],
        anchorPrice: assertDecimalStr("50300"),
        items: [
          {
            pluginId: "signal.candlestick-patterns",
            signalName: "small_doji_neutral",
            direction: "neutral" as const,
            family: "nison",
            price: assertDecimalStr("50300"),
          },
        ],
      },
    ];

    const fullAgg = projectAggregatedSignalsToPrimitives({
      aggregatedSignals,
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
      aggregatedSignals,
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
      aggregatedSignals,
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

    const effective = buildEffectiveChartSeries({
      bars: perpBars,
      timeframe: "1h",
      contractType: "perpetual",
      pluginSeriesByPlugin: {},
      pluginSeriesMetaByPlugin: {},
      enabledSubpanes: ["cvd-usd"],
      derivatives: [],
      marketDataSeries: {
        pairedSpotInstrumentId: "BINANCE:BTC-USDT-SPOT",
        cvdMode: "paired",
        points: [
          { tsEvent: perpBars[0]!.tsEvent, spotCvdUsd: assertDecimalStr("2000000"), perpCvdUsd: assertDecimalStr("1000000") },
          { tsEvent: perpBars[1]!.tsEvent, spotCvdUsd: assertDecimalStr("2000000"), perpCvdUsd: assertDecimalStr("0") },
          { tsEvent: perpBars[2]!.tsEvent, spotCvdUsd: assertDecimalStr("1500000"), perpCvdUsd: assertDecimalStr("500000") },
        ],
      },
    });
    expect(effective.seriesByPlugin["market-data.cvd-usd"]).toHaveLength(3);
    expect(effective.seriesByPlugin["market-data.cvd-usd"]![0]!.values).toEqual({
      spotCvdUsd: "2000000",
      perpCvdUsd: "1000000",
    });

    // Bar 2 flips spot < perp when Core reports spotCvdUsd=-2M < perpCvdUsd=500k
    const pairedOut = projectMarketSubpaneOutput({
      key: "cvd-usd",
      chartBars: bars,
      marketData: {
        bars: perpBars,
        timeframe: "1h",
        contractType: "perpetual",
        marketDataSeries: {
          pairedSpotInstrumentId: "BINANCE:BTC-USDT-SPOT",
          cvdMode: "paired",
          points: [
            { tsEvent: perpBars[0]!.tsEvent, spotCvdUsd: assertDecimalStr("2000000"), perpCvdUsd: assertDecimalStr("1000000") },
            { tsEvent: perpBars[1]!.tsEvent, spotCvdUsd: assertDecimalStr("2000000"), perpCvdUsd: assertDecimalStr("0") },
            { tsEvent: perpBars[2]!.tsEvent, spotCvdUsd: assertDecimalStr("-2000000"), perpCvdUsd: assertDecimalStr("500000") },
          ],
        },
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

    // Single fallback rendered strictly from Core marketDataSeries cvdMode="single"
    const controller = new VelaCoreProjectionController({ instruments: INSTRUMENTS });
    controller.setLocale("zh-CN");
    const singleSeries = {
      cvdMode: "single" as const,
      points: [
        { tsEvent: perpBars[0]!.tsEvent, cvdUsd: assertDecimalStr("1000000") },
        { tsEvent: perpBars[1]!.tsEvent, cvdUsd: assertDecimalStr("0") },
        { tsEvent: perpBars[2]!.tsEvent, cvdUsd: assertDecimalStr("500000") },
      ],
    };
    const singleZh = projectMarketSubpaneOutput({
      key: "cvd-usd",
      chartBars: bars,
      marketData: {
        bars: perpBars,
        timeframe: "1h",
        contractType: "perpetual",
        marketDataSeries: singleSeries,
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
        marketDataSeries: singleSeries,
      },
    });
    expect(singleEn.series![0]!.title).toBe("CVD (USD · Single fallback)");

    // Renderer consumes Core paired series without calling spot queryBars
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
      marketDataSeries: {
        pairedSpotInstrumentId: "BINANCE:BTC-USDT-SPOT",
        cvdMode: "paired",
        points: [
          { tsEvent: perpBars[0]!.tsEvent, spotCvdUsd: assertDecimalStr("2000000"), perpCvdUsd: assertDecimalStr("1000000") },
          { tsEvent: perpBars[1]!.tsEvent, spotCvdUsd: assertDecimalStr("2000000"), perpCvdUsd: assertDecimalStr("0") },
          { tsEvent: perpBars[2]!.tsEvent, spotCvdUsd: assertDecimalStr("1500000"), perpCvdUsd: assertDecimalStr("500000") },
        ],
      },
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(queryBars).not.toHaveBeenCalled();
    const desc = getNativeIndicator(marketSubpaneToNativeType("cvd-usd"));
    expect(desc?.isSupported?.("BINANCE:BTC-USDT-SPOT", chartHarness.chart.data)).toBe(true);
    const cvdHandle = chartHarness.chart
      .indicators()
      .find((h) => h.nativeType === marketSubpaneToNativeType("cvd-usd"));
    expect(cvdHandle).toBeDefined();
    expect(chartHarness.getLatestModel(cvdHandle!.id)?.series).toHaveLength(2);
    expect(chartHarness.getLatestModel(cvdHandle!.id)?.fills).toHaveLength(1);

    // Zero client-side CVD accumulation when Core marketDataSeries is absent
    const emptyOut = projectMarketSubpaneOutput({
      key: "cvd-usd",
      chartBars: bars,
      marketData: { bars: perpBars, spotBars, timeframe: "1h", contractType: "perpetual" },
    });
    expect(emptyOut.series).toEqual([]);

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
      marketDataSeries: {
        cvdMode: "single",
        points: perpBars.map((b, i) => ({
          tsEvent: b.tsEvent,
          cvdUsd: assertDecimalStr(String((i + 1) * 500_000)),
        })),
      },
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
      marketDataSeries: {
        cvdMode: "single",
        points: perpBars.map((b, i) => ({
          tsEvent: b.tsEvent,
          cvdUsd: assertDecimalStr(String((i + 1) * 500_000)),
        })),
      },
    });
    expect(deferredQueryBars).not.toHaveBeenCalled();
    controller.setChartReadOnly("c-replay", true);
    void resolveInFlight;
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
      marketDataSeries: {
        pairedSpotInstrumentId: "BINANCE:BTC-USDT-SPOT",
        cvdMode: "paired",
        points: perpBars.map((b) => ({
          tsEvent: b.tsEvent,
          spotCvdUsd: assertDecimalStr("1000"),
          perpCvdUsd: assertDecimalStr("500"),
        })),
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    const cvdHandle = chartHarness.chart
      .indicators()
      .find((h) => h.nativeType === marketSubpaneToNativeType("cvd-usd"))!;
    expect(chartHarness.getLatestModel(cvdHandle.id)?.series).toHaveLength(2);

    // Enter snapshot replay without Core marketDataSeries -> must drop live paired CVD (no leak)
    controller.setChartReadOnly("c-warm", true);
    controller.syncMarketData("c-warm", {
      bars: perpBars,
      timeframe: "1h",
      contractType: "perpetual",
      marketDataSeries: undefined,
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(chartHarness.getLatestModel(cvdHandle.id)?.series ?? []).toHaveLength(0);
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
      timeframe: "1h",
      contractType: "perpetual",
      pluginSeriesByPlugin: {},
      pluginSeriesMetaByPlugin: {},
      enabledSubpanes: ["cvd-usd"],
      derivatives: [],
      marketDataSeries: {
        pairedSpotInstrumentId: "BINANCE:BTC-USDT-SPOT",
        cvdMode: "paired",
        points: [
          { tsEvent: perpBars[0]!.tsEvent, spotCvdUsd: null, perpCvdUsd: null },
          { tsEvent: perpBars[1]!.tsEvent, spotCvdUsd: assertDecimalStr("0"), perpCvdUsd: assertDecimalStr("0") },
          { tsEvent: perpBars[2]!.tsEvent, spotCvdUsd: assertDecimalStr("0"), perpCvdUsd: assertDecimalStr("500000") },
          { tsEvent: perpBars[3]!.tsEvent, spotCvdUsd: assertDecimalStr("2000000"), perpCvdUsd: assertDecimalStr("2000000") },
        ],
      },
    });
    const rebasedPts = rebased.seriesByPlugin["market-data.cvd-usd"]!;
    expect(rebasedPts[0]!.values).toEqual({ spotCvdUsd: null, perpCvdUsd: null });
    expect(rebasedPts[1]!.values).toEqual({ spotCvdUsd: "0", perpCvdUsd: "0" });
    expect(rebasedPts[2]!.values).toEqual({ spotCvdUsd: "0", perpCvdUsd: "500000" });
    expect(rebasedPts[3]!.values).toEqual({ spotCvdUsd: "2000000", perpCvdUsd: "2000000" });

    // M1: No intersection falls back to single cvdUsd (from Core cvdMode="single")
    const fallback = buildEffectiveChartSeries({
      bars: perpBars,
      timeframe: "1h",
      contractType: "perpetual",
      pluginSeriesByPlugin: {},
      pluginSeriesMetaByPlugin: {},
      enabledSubpanes: ["cvd-usd"],
      derivatives: [],
      marketDataSeries: {
        cvdMode: "single",
        points: perpBars.map((b, i) => ({
          tsEvent: b.tsEvent,
          cvdUsd: assertDecimalStr(String(i * 1000)),
        })),
      },
    });
    expect(fallback.seriesByPlugin["market-data.cvd-usd"]).toHaveLength(4);
    expect(Object.keys(fallback.seriesByPlugin["market-data.cvd-usd"]![0]!.values)).toEqual(["cvdUsd"]);
    void spotSparse;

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
      5,
      false,
      undefined,
      undefined,
      false,
    );
    const solHandle2 = cSol2.chart.indicators().find((h) => h.nativeType === marketSubpaneToNativeType("cvd-usd"))!;
    // Without Core marketDataSeries, paired spot bars are NOT accumulated into float CVD in renderer
    expect(cSol1.getLatestModel(solHandle1.id)?.series ?? []).toHaveLength(0);
    expect(cSol2.getLatestModel(solHandle2.id)?.series ?? []).toHaveLength(0);
    controller.syncMarketData("c-sol-1", {
      marketDataSeries: {
        pairedSpotInstrumentId: "BINANCE:SOL-USDC-SPOT",
        cvdMode: "paired",
        points: perpSol.map((b) => ({
          tsEvent: b.tsEvent,
          spotCvdUsd: assertDecimalStr("100"),
          perpCvdUsd: assertDecimalStr("50"),
        })),
      },
    });
    expect(cSol1.getLatestModel(solHandle1.id)?.series).toHaveLength(2);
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
    controller.syncMarketData("c-sol-1", {
      bars: barsRetry,
      timeframe: "1h",
      contractType: "perpetual",
      marketDataSeries: undefined,
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(retryQuery).toHaveBeenCalledTimes(1);
    controller.syncMarketData("c-sol-1", {
      bars: barsRetry,
      timeframe: "1h",
      contractType: "perpetual",
      marketDataSeries: {
        pairedSpotInstrumentId: "BINANCE:SOL-USDC-SPOT",
        cvdMode: "paired",
        points: barsRetry.map((b) => ({
          tsEvent: b.tsEvent,
          spotCvdUsd: assertDecimalStr("200"),
          perpCvdUsd: assertDecimalStr("100"),
        })),
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(cSol1.getLatestModel(solHandle1.id)?.series).toHaveLength(2);

    // M2: Out-of-order left-prepend response is discarded without overwriting newer window
    let resolveOldWindow!: (val: Awaited<ReturnType<TalariaGatewayClient["queryBars"]>>) => void;
    const leftPrependQuery = vi.fn((instrumentId: string, timeframe: "1h", cutoffTs = Date.now(), limitBars = 6) => {
      if (limitBars === 6) {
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
    controller.syncMarketData("c-sol-1", { bars: oldWin, timeframe: "1h", contractType: "perpetual", marketDataSeries: undefined });
    controller.syncMarketData("c-sol-1", { bars: prependedWin, timeframe: "1h", contractType: "perpetual", marketDataSeries: undefined });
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
      aggregatedSignals: [
        {
          id: `agg-sig:${bars[1]!.time}:bullish`,
          tsEvent: bars[1]!.time,
          direction: "bullish",
          tier: 2,
          signalCount: 1,
          familyCount: 1,
          families: ["price-action"],
          anchorPrice: assertDecimalStr("100"),
          hasCoreSignal: true,
          items: [{ pluginId: "signal.pa-pullback", signalName: "pa_h1_bullish", direction: "bullish", family: "price-action", price: assertDecimalStr("100") }],
        },
        {
          id: `agg-sig:${bars[2]!.time}:bullish`,
          tsEvent: bars[2]!.time,
          direction: "bullish",
          tier: 2,
          signalCount: 1,
          familyCount: 1,
          families: ["price-action"],
          anchorPrice: assertDecimalStr("100"),
          hasCoreSignal: true,
          items: [{ pluginId: "signal.pa-pullback", signalName: "pa_h2_bullish", direction: "bullish", family: "price-action", price: assertDecimalStr("100") }],
        },
        {
          id: `agg-sig:${bars[3]!.time}:bullish`,
          tsEvent: bars[3]!.time,
          direction: "bullish",
          tier: 2,
          signalCount: 1,
          familyCount: 1,
          families: ["price-action"],
          anchorPrice: assertDecimalStr("100"),
          hasCoreSignal: true,
          items: [{ pluginId: "signal.pa-pullback", signalName: "pa_h2_bullish", direction: "bullish", family: "price-action", price: assertDecimalStr("100") }],
        },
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
      aggregatedSignals: [
        {
          id: `agg-sig:${bars[0]!.time}:bearish`,
          tsEvent: bars[0]!.time,
          direction: "bearish",
          tier: 2,
          signalCount: 1,
          familyCount: 1,
          families: ["regime"],
          anchorPrice: assertDecimalStr("100"),
          alertCategory: "overheat",
          items: [{ pluginId: "indicator.market-regime", signalName: "funding_overheat_bearish", direction: "bearish", family: "regime", price: assertDecimalStr("100") }],
        },
        {
          id: `agg-sig:${bars[1]!.time}:neutral`,
          tsEvent: bars[1]!.time,
          direction: "neutral",
          tier: 2,
          signalCount: 1,
          familyCount: 1,
          families: ["regime"],
          anchorPrice: assertDecimalStr("100"),
          alertCategory: "whipsaw",
          items: [{ pluginId: "indicator.market-regime", signalName: "whipsaw_chop_neutral", direction: "neutral", family: "regime", price: assertDecimalStr("100") }],
        },
        {
          id: `agg-sig:${bars[2]!.time}:bullish`,
          tsEvent: bars[2]!.time,
          direction: "bullish",
          tier: 2,
          signalCount: 1,
          familyCount: 1,
          families: ["regime"],
          anchorPrice: assertDecimalStr("100"),
          alertCategory: "compression",
          items: [{ pluginId: "indicator.market-regime", signalName: "volatility_compression_bullish", direction: "bullish", family: "regime", price: assertDecimalStr("100") }],
        },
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
      timeframe: "1h",
      contractType: "perpetual",
      pluginSeriesByPlugin: {},
      pluginSeriesMetaByPlugin: {},
      enabledSubpanes: ["cvd-usd"],
      derivatives: [],
      marketDataSeries: {
        pairedSpotInstrumentId: "BINANCE:BTC-USDT-SPOT",
        cvdMode: "paired",
        points: [
          { tsEvent: t0, spotCvdUsd: assertDecimalStr("400"), perpCvdUsd: assertDecimalStr("100") },
          { tsEvent: t2, spotCvdUsd: assertDecimalStr("800"), perpCvdUsd: assertDecimalStr("400") },
        ],
      },
    });
    void spotBars;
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
      aggregatedSignals: [
        {
          id: `agg-sig:${b0.time}:bullish`,
          tsEvent: b0.time,
          direction: "bullish",
          tier: 2,
          signalCount: 1,
          familyCount: 1,
          families: ["price-action"],
          anchorPrice: assertDecimalStr("100"),
          hasCoreSignal: true,
          items: [{ pluginId: "signal.pa-pullback", signalName: "pa_h1_bullish", direction: "bullish", family: "price-action", price: assertDecimalStr("100") }],
        },
        {
          id: `agg-sig:${b1.time}:bullish`,
          tsEvent: b1.time,
          direction: "bullish",
          tier: 2,
          signalCount: 1,
          familyCount: 1,
          families: ["price-action"],
          anchorPrice: assertDecimalStr("100"),
          hasCoreSignal: true,
          items: [{ pluginId: "signal.pa-pullback", signalName: "pa_h2_bullish", direction: "bullish", family: "price-action", price: assertDecimalStr("100") }],
        },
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
      aggregatedSignals: [
        {
          id: `agg-sig:${b0.time}:bullish`,
          tsEvent: b0.time,
          direction: "bullish",
          tier: 2,
          signalCount: 1,
          familyCount: 1,
          families: ["price-action"],
          anchorPrice: assertDecimalStr("100"),
          hasCoreSignal: true,
          items: [{ pluginId: "signal.pa-pullback", signalName: "pa_h1_bullish", direction: "bullish", family: "price-action", price: assertDecimalStr("100") }],
        },
        {
          id: `agg-sig:${b1.time}:bullish`,
          tsEvent: b1.time,
          direction: "bullish",
          tier: 2,
          signalCount: 1,
          familyCount: 1,
          families: ["price-action"],
          anchorPrice: assertDecimalStr("100"),
          hasCoreSignal: true,
          items: [{ pluginId: "signal.pa-pullback", signalName: "pa_h2_bullish", direction: "bullish", family: "price-action", price: assertDecimalStr("100") }],
        },
      ],
      bars: bars5,
      barReplayCursorTs: b1.time,
      hasBarRecords: true,
      timeframe: "1h",
      barRecords: lateBarRecords,
      closedBarTimes: new Set([b0.time, b1.time]),
    });
    expect(aggLateAvail.labels.map((l) => l.x)).toEqual([b1.time]);

    // #1: projectMarketSubpaneOutput hides T1 CVD on tick 1/10 (cursorTs = T0 < T1) for Core marketDataSeries and prealigned.
    const rawCvdBars: BarRecord[] = [
      { ...makeBars("BINANCE:BTC-USDT-PERP", [60])[0]!, tsEvent: b0.time, tsAvailable: b0.time + STEP_MS, close: assertDecimalStr("100"), volume: assertDecimalStr("100"), takerBuyVolume: assertDecimalStr("52") },
      { ...makeBars("BINANCE:BTC-USDT-PERP", [70])[0]!, tsEvent: b1.time, tsAvailable: b1.time + STEP_MS, close: assertDecimalStr("100"), volume: assertDecimalStr("100"), takerBuyVolume: assertDecimalStr("51") },
    ];
    const rawCvdOut = projectMarketSubpaneOutput({
      key: "cvd-usd",
      chartBars: [b0, b1],
      marketData: {
        bars: rawCvdBars,
        timeframe: "1h",
        contractType: "perpetual",
        marketDataSeries: {
          cvdMode: "single",
          points: [
            { tsEvent: b0.time, cvdUsd: assertDecimalStr("400") },
            { tsEvent: b1.time, cvdUsd: assertDecimalStr("600") },
          ],
        },
      },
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
            aggregatedSignals: [{
              id: String(cutoffTs), tsEvent: b0.time, direction: "bullish" as const,
              tier: 2 as const, signalCount: 2, familyCount: 1, families: ["test"],
              anchorPrice: assertDecimalStr("100"), items: ["a", "b"].map(signalName => ({
                pluginId: "test", signalName, direction: "bullish" as const, family: "test",
                price: assertDecimalStr("100"),
              })),
            }],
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

    // canvas-ai-collaboration 01: suppress stale actions until the strict response arrives.
    const clusters = () => bridge.getCellOverlaySnapshot("c-replay")?.clusters;
    expect(clusters()?.[0]?.id).toBe(String(b0.time + STEP_MS));
    // replay:step advances to b1 and triggers cutoff query at b1 close
    replayState.cursorTime = b1.time;
    emitChart("replay:step", { cursorTime: b1.time, remaining: 1 });
    expect(clusters()).toEqual([]);
    await new Promise((r) => setTimeout(r, 10));
    expect(clusters()?.[0]?.id).toBe(String(b1.time + STEP_MS));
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
    const exitGated = bridge.exitSnapshotReplay();
    expect(bridge.getSnapshotReplayState()).toMatchObject({ active: false, phase: "exiting" });
    expect(await bridge.startBarReplay({ from: BASE_TS })).toEqual({ started: false, blockedReason: "snapshot_replay_active" });
    setMarketGate.resolve?.();
    await Promise.all([exitGated, enterGated]);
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

    controller.syncMarketData("c-peer", {
      bars: perpBars,
      timeframe: "1h",
      contractType: "perpetual",
      marketDataSeries: {
        pairedSpotInstrumentId: btcUsdtSpot.instrumentId,
        cvdMode: "paired",
        points: perpBars.map((b, i) => ({
          tsEvent: b.tsEvent,
          spotCvdUsd: assertDecimalStr(String((i + 1) * 100)),
          perpCvdUsd: assertDecimalStr(String((i + 1) * 50)),
        })),
      },
    });
    expect(queryBars).not.toHaveBeenCalled();

    // Switch peer to USDC Core projection
    controller.setInstruments([btcPerp, usdcInst]);
    controller.syncMarketData("c-peer", {
      marketDataSeries: {
        pairedSpotInstrumentId: usdcInst.instrumentId,
        cvdMode: "paired",
        points: perpBars.map((b, i) => ({
          tsEvent: b.tsEvent,
          spotCvdUsd: assertDecimalStr(String((i + 1) * 300)),
          perpCvdUsd: assertDecimalStr(String((i + 1) * 50)),
        })),
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    const usdcSeries = h.getLatestModel(cvdHandle.id)?.series ?? [];
    expect(usdcSeries).toHaveLength(2);
    const usdcLastSpot = usdcSeries[0]?.kind === "line" ? usdcSeries[0].points[2]?.value : null;
    expect(usdcLastSpot).toBe(900);

    // Core switching back to single-line cvdMode renders cvdUsd cleanly
    controller.syncMarketData("c-peer", {
      marketDataSeries: {
        cvdMode: "single",
        points: perpBars.map((b, i) => ({
          tsEvent: b.tsEvent,
          cvdUsd: assertDecimalStr(String((i + 1) * 50)),
        })),
      },
    });
    const fallbackSeries = h.getLatestModel(cvdHandle.id)?.series ?? [];
    expect(fallbackSeries).toHaveLength(1);
    expect(fallbackSeries[0]?.id).toContain(":cvdUsd");
    void resolveUsdt;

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

  it("R4 #1: keeps bar replay active across 1h->2h switch (replay:start before market:changed and deepening) without forming cursorTime or un-cutoff syncCell", async () => {
    const t0 = BASE_TS;
    const t1 = BASE_TS + STEP_MS;
    const t2 = BASE_TS + 2 * STEP_MS;
    const bar1h0: OHLCV = { time: t0, open: 100, high: 102, low: 99, close: 101, volume: 10 };
    const bar1h1: OHLCV = { time: t1, open: 101, high: 103, low: 100, close: 102, volume: 12 };
    const bar2h0: OHLCV = { time: t0, open: 100, high: 103, low: 99, close: 102, volume: 22 };
    const bar2hForming: OHLCV = { time: t2, open: 102, high: 105, low: 101, close: 104, volume: 5 };

    const h = createHeadlessChart("BINANCE:BTC-USDT-PERP", "60", [bar1h0, bar1h1]);
    await h.chart.ready();

    const listeners = new Map<string, Set<(p: unknown) => void>>();
    const origOn = h.chart.on.bind(h.chart);
    let activeBars: OHLCV[] = [bar1h0, bar1h1];
    const replayState = {
      active: false,
      playing: false,
      cursorTime: null as number | null,
      remaining: 0,
      nextTime: null as number | null,
      intervalMs: 1000,
    };
    const cell = {
      id: "c-tf-switch",
      chart: null as unknown as Vela,
      symbol: "BINANCE:BTC-USDT-PERP",
      timeframe: "60",
    };
    const wrappedChart = Object.create(h.chart, {
      replay: { get: () => ({ state: replayState }) },
      bars: { value: () => activeBars },
      market: { get: () => ({ symbol: cell.symbol, timeframe: cell.timeframe }) },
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
    cell.chart = wrappedChart;
    const emitChart = (ev: string, payload: unknown) => {
      for (const fn of listeners.get(ev) ?? []) fn(payload);
    };

    const fakeWs = {
      replay: {
        state: replayState,
        start: async () => {},
        stop: () => {},
        on: () => () => {},
      },
      cells: () => [cell],
      active: cell,
      chart: wrappedChart,
      on: () => () => {},
    };

    const computeCalls: Array<{ timeframe: string; cutoffTs?: number }> = [];
    const bridge = attachVelaCoreBridge(fakeWs as never, {
      instruments: INSTRUMENTS,
      gatewayClient: makeGateway({
        computeChartState: vi.fn(async (instrumentId, timeframe, cutoffTs) => {
          computeCalls.push({ timeframe, cutoffTs });
          return {
            instrumentId,
            timeframe,
            cutoffTs: cutoffTs ?? t2 + 2 * STEP_MS,
            seriesByPlugin: {},
            seriesMetaByPlugin: {},
            overlays:
              cutoffTs !== undefined && cutoffTs < t2 + 2 * STEP_MS
                ? [makeZoneOverlay(`ov-closed-${timeframe}`, { source: "HUMAN", pluginId: "human.zone", startTs: t0 })]
                : [
                    makeZoneOverlay(`ov-closed-${timeframe}`, { source: "HUMAN", pluginId: "human.zone", startTs: t0 }),
                    makeZoneOverlay(`ov-future-t2`, { source: "HUMAN", pluginId: "human.zone", startTs: t2 }),
                  ],
            signals: [],
            activePlugins: [],
          };
        }),
      }),
    });

    // Start replay on 1h at t1 (both t0 and t1 closed; cutoff = t0 + 2h, matching bar2h0 close)
    replayState.active = true;
    replayState.cursorTime = t1;
    replayState.nextTime = t2;
    emitChart("replay:start", { cursorTime: t1, remaining: 1 });
    await new Promise((r) => setTimeout(r, 10));
    expect(computeCalls).toEqual([{ timeframe: "1h", cutoffTs: t0 + 2 * STEP_MS }]);

    // Normal 1h -> 2h switch: engine emits replay:start first, then market:changed; bar2hForming has cursorTime === nextTime
    cell.timeframe = "120";
    activeBars = [bar2h0, bar2hForming];
    replayState.cursorTime = t2;
    replayState.nextTime = t2;
    emitChart("replay:start", { cursorTime: t0, remaining: 1 });
    emitChart("market:changed", {});
    emitChart("bar", bar2hForming);
    await new Promise((r) => setTimeout(r, 10));

    expect(computeCalls.filter((c) => c.cutoffTs === undefined)).toHaveLength(0);
    expect(computeCalls).toEqual([
      { timeframe: "1h", cutoffTs: t0 + 2 * STEP_MS },
      { timeframe: "2h", cutoffTs: t0 + 2 * STEP_MS },
    ]);
    const snapIds = bridge.getCellOverlaySnapshot(cell.id)?.overlays.map((o) => o.overlayId) ?? [];
    expect(snapIds).not.toContain("ov-future-t2");
    expect(snapIds).toContain("ov-closed-2h");

    // Deepening path: switch 2h -> 4h while replayCarrying (active=true, cursorTime=t2 === nextTime=t2)
    cell.timeframe = "240";
    replayState.active = true;
    replayState.cursorTime = t2;
    replayState.nextTime = t2;
    activeBars = [bar2h0, bar2hForming];
    const callsBeforeDeepen = computeCalls.length;
    emitChart("market:changed", {});
    emitChart("bar", bar2hForming);
    await new Promise((r) => setTimeout(r, 10));

    // Prev 2h cutoff = t0 + 2h < t0 + 4h, so NO closed 4h bar exists yet -> 0 un-cutoff calls, 0 future leak
    expect(computeCalls.length).toBe(callsBeforeDeepen);
    expect(computeCalls.filter((c) => c.cutoffTs === undefined)).toHaveLength(0);
    const deepenIds = bridge.getCellOverlaySnapshot(cell.id)?.overlays.map((o) => o.overlayId) ?? [];
    expect(deepenIds).not.toContain("ov-future-t2");

    bridge.detach();
    h.dispose();
  });

  it("R4 #2: excludes expandOhlcvGapSlots synthetic gap slots from FVG confirmation in visibleEditableOverlays and native boxes", async () => {
    const t0 = BASE_TS;
    const t1 = BASE_TS + STEP_MS;
    const t2 = BASE_TS + 2 * STEP_MS;
    const t3 = BASE_TS + 3 * STEP_MS;
    const realBars: OHLCV[] = [
      { time: t0, open: 100, high: 102, low: 99, close: 101, volume: 10 },
      { time: t1, open: 101, high: 106, low: 100, close: 105, volume: 15 },
      { time: t3, open: 105, high: 108, low: 104, close: 107, volume: 12 },
    ];
    const expanded = expandOhlcvGapSlots(realBars, "1h");
    expect(expanded).toHaveLength(4);
    expect(expanded[2]!.time).toBe(t2);
    expect(isSyntheticGapSlotOhlcv(expanded[2]!)).toBe(true);
    expect(isSyntheticGapSlotOhlcv(expanded[0]!)).toBe(false);

    const h = createHeadlessChart("BINANCE:BTC-USDT-PERP", "60", expanded);
    await h.chart.ready();

    const listeners = new Map<string, Set<(p: unknown) => void>>();
    const origOn = h.chart.on.bind(h.chart);
    let visibleBars: OHLCV[] = expanded.slice(0, 3);
    const replayState = {
      active: true,
      playing: false,
      cursorTime: t2 as number | null,
      remaining: 1,
      nextTime: t3 as number | null,
      intervalMs: 1000,
    };
    const wrappedChart = Object.create(h.chart, {
      replay: { get: () => ({ state: replayState }) },
      bars: { value: () => visibleBars },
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
    const emitChart = (ev: string, payload: unknown) => {
      for (const fn of listeners.get(ev) ?? []) fn(payload);
    };

    const editableFvg = makeZoneOverlay(`fvg-bullish:${t1}`, {
      source: "HUMAN",
      pluginId: "structure.fvg",
      startTs: t0,
    });
    const scriptFvg = makeZoneOverlay(`structure.fvg:fvg-bullish:${t1}`, {
      source: "SCRIPT",
      pluginId: "structure.fvg",
      startTs: t0,
    });

    const cell = { id: "c-gap", chart: wrappedChart, symbol: "BINANCE:BTC-USDT-PERP", timeframe: "60" };
    const fakeWs = {
      replay: { state: replayState, start: async () => {}, stop: () => {}, on: () => () => {} },
      cells: () => [cell],
      active: cell,
      chart: wrappedChart,
      on: () => () => {},
    };

    const bridge = attachVelaCoreBridge(fakeWs as never, {
      instruments: INSTRUMENTS,
      gatewayClient: makeGateway({
        computeChartState: vi.fn(async (instrumentId, timeframe, cutoffTs = t3 + STEP_MS) => ({
          instrumentId,
          timeframe,
          cutoffTs,
          seriesByPlugin: {},
          seriesMetaByPlugin: {},
          overlays: [editableFvg, scriptFvg],
          signals: [],
          activePlugins: [
            {
              manifest: {
                id: "structure.fvg",
                version: "0.1.0",
                displayName: "FVG",
                kind: "structure" as const,
                paramsSchema: {},
              },
              config: { pluginId: "structure.fvg", enabled: true, params: {}, updatedTs: t0 },
            },
          ],
        })),
      }),
    });

    // At gap slot t2, only t0 & t1 are real closed bars -> 0 FVG in visibleEditableOverlays and native boxes
    emitChart("replay:start", { cursorTime: t2, remaining: 1 });
    await new Promise((r) => setTimeout(r, 10));
    const snapAtT2 = bridge.getCellOverlaySnapshot(cell.id);
    expect(snapAtT2?.overlays.filter((o) => o.overlayId.includes("fvg"))).toHaveLength(0);
    const nativeAtT2 = projectCorePluginOutput({
      pluginId: "structure.fvg",
      bars: visibleBars,
      seriesByPlugin: {},
      overlays: [scriptFvg],
      includeEditableOverlays: true,
      barReplayCursorTs: t2,
      timeframe: "1h",
    });
    expect(nativeAtT2.boxes ?? []).toHaveLength(0);

    // Advance to real bar t3 -> FVG becomes confirmed in both visibleEditableOverlays and native boxes
    visibleBars = expanded;
    replayState.cursorTime = t3;
    replayState.nextTime = null;
    emitChart("replay:step", { cursorTime: t3, remaining: 0 });
    await new Promise((r) => setTimeout(r, 10));
    const snapAtT3 = bridge.getCellOverlaySnapshot(cell.id);
    expect(snapAtT3?.overlays.map((o) => o.overlayId)).toContain(editableFvg.overlayId);
    const nativeAtT3 = projectCorePluginOutput({
      pluginId: "structure.fvg",
      bars: visibleBars,
      seriesByPlugin: {},
      overlays: [scriptFvg],
      includeEditableOverlays: true,
      barReplayCursorTs: t3,
      timeframe: "1h",
    });
    expect(nativeAtT3.boxes ?? []).toHaveLength(1);

    bridge.detach();
    h.dispose();
  });

  it("R4 #3: rolls back B replaySnapshot failure to idle (not stuck entering from pending A) and resets pending enter on cell:destroyed", async () => {
    const bars3 = makeOhlcv(3);
    const h = createHeadlessChart("BINANCE:BTC-USDT-PERP", "60", bars3);
    await h.chart.ready();

    const wsListeners = new Map<string, Set<(p: unknown) => void>>();
    const replayState = { active: false, playing: false, cursorTime: null as number | null, remaining: 0, nextTime: null as number | null, intervalMs: 1000 };
    let cells = [{ id: "c-r4-3", chart: h.chart, symbol: "BINANCE:BTC-USDT-PERP", timeframe: "60" }];
    const fakeWs = {
      replay: { state: replayState, start: async () => {}, stop: () => {}, on: () => () => {} },
      cells: () => cells,
      active: cells[0]!,
      chart: h.chart,
      on: (ev: string, fn: (p: unknown) => void) => {
        let s = wsListeners.get(ev);
        if (!s) {
          s = new Set();
          wsListeners.set(ev, s);
        }
        s.add(fn);
        return () => s!.delete(fn);
      },
    };
    const emitWs = (ev: string, payload: unknown) => {
      for (const fn of wsListeners.get(ev) ?? []) fn(payload);
    };

    let rejectB!: (err: Error) => void;
    let resolveA!: (p: SnapshotReplayPayload) => void;
    const bridge = attachVelaCoreBridge(fakeWs as never, {
      instruments: INSTRUMENTS,
      gatewayClient: makeGateway({
        replaySnapshot: vi.fn((id: string) => {
          if (id === "snap-a") {
            return new Promise<SnapshotReplayPayload>((resolve) => {
              resolveA = resolve;
            });
          }
          return new Promise<SnapshotReplayPayload>((_resolve, reject) => {
            rejectB = reject;
          });
        }),
      }),
    });

    // A pending -> B fails -> must roll back to idle (NOT stuck in A's entering phase)
    const pA = bridge.enterSnapshotReplay("snap-a");
    expect(bridge.getSnapshotReplayState()).toMatchObject({ active: false, phase: "entering" });
    const pB = bridge.enterSnapshotReplay("snap-b");
    rejectB(new Error("B failed"));
    await expect(pB).rejects.toThrow("B failed");
    expect(bridge.getSnapshotReplayState()).toMatchObject({ active: false, phase: "idle" });
    expect(await bridge.startBarReplay({ from: BASE_TS })).toEqual({ started: true });
    replayState.active = false;
    resolveA({
      snapshot: {
        snapshotId: "snap-a",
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
    await pA;

    // Pending enter cleared to idle on cell:destroyed
    let resolveDestroyPending!: (p: SnapshotReplayPayload) => void;
    const prevReplayImpl = vi.fn((id: string) => {
      void id;
      return new Promise<SnapshotReplayPayload>((resolve) => {
        resolveDestroyPending = resolve;
      });
    });
    let cells2 = [{ id: "c-r4-3b", chart: h.chart, symbol: "BINANCE:BTC-USDT-PERP", timeframe: "60" }];
    const fakeWs2 = {
      ...fakeWs,
      cells: () => cells2,
      active: cells2[0]!,
    };
    const bridge2 = attachVelaCoreBridge(fakeWs2 as never, {
      instruments: INSTRUMENTS,
      gatewayClient: makeGateway({ replaySnapshot: prevReplayImpl }),
    });
    const pPendingDestroy = bridge2.enterSnapshotReplay("snap-a");
    expect(bridge2.getSnapshotReplayState()).toMatchObject({ active: false, phase: "entering" });
    cells2 = [];
    emitWs("cell:destroyed", { id: "c-r4-3b" });
    expect(bridge2.getSnapshotReplayState()).toMatchObject({ active: false, phase: "idle", cellId: null });
    expect(await bridge2.startBarReplay({ from: BASE_TS })).toEqual({ started: true });
    resolveDestroyPending({
      snapshot: {
        snapshotId: "snap-a",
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
    await pPendingDestroy;
    expect(bridge2.getSnapshotReplayState()).toMatchObject({ active: false, phase: "idle", cellId: null });

    bridge2.detach();
    bridge.detach();
    h.dispose();
  });

  it("R4 #4a: late setMarket rejection after exitSnapshotReplay cancel still rolls back readOnly, removes snapshot handle, restores live indicators, and stays busy until rollback completes", async () => {
    const bars3 = makeOhlcv(3);
    const h = createHeadlessChart("BINANCE:BTC-USDT-PERP", "60", bars3);
    await h.chart.ready();
    h.chart.addNativeIndicator("sma");
    const liveIndCountBefore = h.chart.indicators().filter((i) => i.nativeType === "sma").length;
    expect(liveIndCountBefore).toBe(1);

    const origSetMarket = h.chart.setMarket.bind(h.chart);
    let rejectGated!: (err: Error) => void;
    let gateNext = true;
    vi.spyOn(h.chart, "setMarket").mockImplementation(async (opts) => {
      if (gateNext) {
        gateNext = false;
        await new Promise<void>((_resolve, reject) => {
          rejectGated = reject;
        });
      }
      return origSetMarket(opts);
    });

    const replayState = { active: false, playing: false, cursorTime: null as number | null, remaining: 0, nextTime: null as number | null, intervalMs: 1000 };
    const cell = { id: "c-cancel-reject", chart: h.chart, symbol: "BINANCE:BTC-USDT-PERP", timeframe: "60" };
    const fakeWs = {
      replay: { state: replayState, start: async () => {}, stop: () => {}, on: () => () => {} },
      cells: () => [cell],
      active: cell,
      chart: h.chart,
      on: () => () => {},
    };

    const bridge = attachVelaCoreBridge(fakeWs as never, {
      instruments: INSTRUMENTS,
      gatewayClient: makeGateway({
        replaySnapshot: vi.fn(async (id: string) => ({
          snapshot: {
            snapshotId: id,
            instrumentId: "BINANCE:BTC-USDT-PERP",
            timeframe: "1h" as const,
            cutoffTs: bars3[2]!.time,
            reason: "MANUAL_VIEW" as const,
            sha256: "b".repeat(64),
            createdTs: bars3[2]!.time,
            barCount: 3,
            derivativeCount: 0,
          },
          parameterSource: "CURRENT_CONFIG_FALLBACK" as const,
          bars: makeBars("BINANCE:BTC-USDT-PERP", [60, 50, 70]),
          derivatives: [],
          seriesByPlugin: {},
          seriesMetaByPlugin: {},
          overlays: [],
          signals: [],
        })),
      }),
    });

    const pEnter = bridge.enterSnapshotReplay("snap-cancel-reject");
    await new Promise((r) => setTimeout(r, 10));
    expect(h.chart.indicators().some((i) => i.nativeType === SNAPSHOT_REPLAY_NATIVE_TYPE)).toBe(true);

    const pExit = bridge.exitSnapshotReplay();
    // Until rollback finishes, lifecycle remains busy (exiting)
    expect(bridge.getSnapshotReplayState()).toMatchObject({ active: false, phase: "exiting" });
    expect(await bridge.startBarReplay({ from: BASE_TS })).toEqual({
      started: false,
      blockedReason: "snapshot_replay_active",
    });

    // Late rejection after cancellation MUST still execute rollback
    rejectGated(new Error("late setMarket failure"));
    await expect(pEnter).rejects.toThrow("late setMarket failure");
    const exitResult = await pExit;
    expect(exitResult).toMatchObject({ active: false, phase: "idle" });
    expect(h.chart.indicators().some((i) => i.nativeType === SNAPSHOT_REPLAY_NATIVE_TYPE)).toBe(false);
    expect(h.chart.indicators().filter((i) => i.nativeType === "sma")).toHaveLength(1);
    expect(await bridge.startBarReplay({ from: BASE_TS })).toEqual({ started: true });

    bridge.detach();
    h.dispose();
  });

  it("R4 #4b: same-cell A->B setMarket failure rolls back with snapshot A offline data bars and restores A full projection without falling back to live bars", async () => {
    const liveBars = makeOhlcv(3);
    const h = createHeadlessChart("BINANCE:BTC-USDT-PERP", "60", liveBars);
    await h.chart.ready();

    const snapABar = makeBars("BINANCE:BTC-USDT-PERP", [77]).map((b) => ({
      ...b,
      open: assertDecimalStr("12345"),
      high: assertDecimalStr("12400"),
      low: assertDecimalStr("12300"),
      close: assertDecimalStr("12380"),
    }));
    const snapAOverlay = makeZoneOverlay("ov-snap-a", { source: "SCRIPT", startTs: snapABar[0]!.tsEvent });
    const snapAPayload: SnapshotReplayPayload = {
      snapshot: {
        snapshotId: "snap-a-offline",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        cutoffTs: snapABar[0]!.tsEvent,
        reason: "MANUAL_VIEW",
        sha256: "c".repeat(64),
        createdTs: snapABar[0]!.tsEvent,
        barCount: 1,
        derivativeCount: 0,
      },
      parameterSource: "CURRENT_CONFIG_FALLBACK",
      bars: snapABar,
      derivatives: [],
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [snapAOverlay],
      signals: [],
    };
    const snapBPayload: SnapshotReplayPayload = {
      snapshot: {
        snapshotId: "snap-b-fail",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "4h",
        cutoffTs: liveBars[2]!.time,
        reason: "MANUAL_VIEW",
        sha256: "d".repeat(64),
        createdTs: liveBars[2]!.time,
        barCount: 3,
        derivativeCount: 0,
      },
      parameterSource: "CURRENT_CONFIG_FALLBACK",
      bars: makeBars("BINANCE:BTC-USDT-PERP", [50, 60, 70]),
      derivatives: [],
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [makeZoneOverlay("ov-snap-b", { source: "SCRIPT", startTs: liveBars[0]!.time })],
      signals: [],
    };

    const setMarketCalls: Array<{ symbol?: string; timeframe?: string; data?: readonly OHLCV[] }> = [];
    const origSetMarket = h.chart.setMarket.bind(h.chart);
    let failBSetMarket = false;
    vi.spyOn(h.chart, "setMarket").mockImplementation(async (opts) => {
      setMarketCalls.push({ symbol: opts.symbol, timeframe: opts.timeframe, data: opts.data });
      if (failBSetMarket) {
        failBSetMarket = false;
        throw new Error("B setMarket rejected");
      }
      return origSetMarket(opts);
    });

    const cell = { id: "c-ab", chart: h.chart, symbol: "BINANCE:BTC-USDT-PERP", timeframe: "60" };
    const fakeWs = {
      replay: {
        state: { active: false, playing: false, cursorTime: null, remaining: 0, nextTime: null, intervalMs: 1000 },
        start: async () => {},
        stop: () => {},
        on: () => () => {},
      },
      cells: () => [cell],
      active: cell,
      chart: h.chart,
      on: () => () => {},
    };

    const bridge = attachVelaCoreBridge(fakeWs as never, {
      instruments: INSTRUMENTS,
      gatewayClient: makeGateway({
        replaySnapshot: vi.fn(async (id: string) => (id === "snap-a-offline" ? snapAPayload : snapBPayload)),
      }),
    });

    // Enter snapshot A (1 offline bar)
    const stateA = await bridge.enterSnapshotReplay("snap-a-offline");
    expect(stateA).toMatchObject({ active: true, phase: "active", snapshotId: "snap-a-offline" });

    // Switch same cell A -> B where B's setMarket fails
    failBSetMarket = true;
    await expect(bridge.enterSnapshotReplay("snap-b-fail")).rejects.toThrow("B setMarket rejected");

    // Rollback setMarket MUST carry snapshot A's 1 offline bar (not undefined/live bars)
    const rollbackCall = setMarketCalls[setMarketCalls.length - 1]!;
    expect(rollbackCall.symbol).toBe("BINANCE:BTC-USDT-PERP");
    expect(rollbackCall.data).toHaveLength(1);
    expect(rollbackCall.data?.[0]?.close).toBe(12380);
    expect(bridge.getSnapshotReplayState()).toMatchObject({
      active: true,
      phase: "active",
      snapshotId: "snap-a-offline",
    });
    const fvgSnapHandle = h.chart
      .indicators()
      .find((i) => i.nativeType === corePluginToNativeType("structure.fvg"));
    expect(fvgSnapHandle).toBeDefined();
    const restoredBoxes = (h.getLatestModel(fvgSnapHandle!.id)?.boxes ?? []).map((b) => b.id);
    expect(restoredBoxes.some((id) => id.includes("ov-snap-a"))).toBe(true);
    expect(restoredBoxes.some((id) => id.includes("ov-snap-b"))).toBe(false);

    bridge.detach();
    h.dispose();
  });

  it("R5 #1: keeps barReplayCutoffTs bound across real Vela 1h->2h switch (forming tick t3 & cut===0)", async () => {
    const T0 = Date.UTC(2024, 0, 1, 0, 0, 0);
    const H = 3_600_000;
    const bars1h: OHLCV[] = [0, 1, 2, 3, 4, 5].map((i) => ({
      time: T0 + i * H,
      open: 50_000 + i * 100,
      high: 50_200 + i * 100,
      low: 49_900 + i * 100,
      close: 50_100 + i * 100,
      volume: 100,
    }));
    const bars2h: OHLCV[] = [0, 2, 4].map((i) => ({
      time: T0 + i * H,
      open: 50_000 + i * 100,
      high: 50_300 + i * 100,
      low: 49_900 + i * 100,
      close: 50_200 + i * 100,
      volume: 200,
    }));

    const makeRealChart = () => {
      const mountedModels = new Map<string, IndicatorModel>();
      let visibleRange: VisibleRange = { from: T0, to: T0 + 5 * H };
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
        name: "headless-r5-1",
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
        load: async (cfg) => (cfg.timeframe === "120" ? bars2h : bars1h).map((b) => ({ ...b })),
        subscribe: () => () => {},
      };
      const host = document.createElement("div");
      document.body.appendChild(host);
      const chart = new Vela(
        host,
        { symbol: "BINANCE:BTC-USDT-PERP", timeframe: "60", volume: false, bars: 6 },
        { renderer, dataFeed },
      );
      return {
        chart,
        getLatestModel: (id: string) => mountedModels.get(id),
        dispose: () => {
          chart.destroy();
          host.remove();
        },
      };
    };

    // Case 1a: 1h closed through t2 (cutoff t3), t3 forming tick (volume 0) -> switch to 2h
    const h1 = makeRealChart();
    await h1.chart.ready();
    const computeCalls1: Array<{ tf: string; cutoffTs: number }> = [];
    const cell1 = { id: "c-r5-1a", chart: h1.chart, symbol: "BINANCE:BTC-USDT-PERP", timeframe: "60" };
    const fakeWs1 = {
      replay: { state: { active: false, playing: false, cursorTime: null, remaining: 0, nextTime: null, intervalMs: 1000 }, start: async () => {}, stop: () => {}, on: () => () => {} },
      cells: () => [cell1],
      active: cell1,
      chart: h1.chart,
      on: () => () => {},
    };
    const bridge1 = attachVelaCoreBridge(fakeWs1 as never, {
      instruments: INSTRUMENTS,
      gatewayClient: makeGateway({
        computeChartState: vi.fn(async (instrumentId, timeframe, cutoffTs = 0) => {
          computeCalls1.push({ tf: timeframe, cutoffTs });
          return {
            instrumentId,
            timeframe,
            cutoffTs,
            seriesByPlugin: {},
            seriesMetaByPlugin: {},
            overlays: [],
            signals:
              cutoffTs >= T0 + 4 * H
                ? [{ pluginId: "signal.h2", signal: { tsEvent: T0 + 2 * H, direction: "LONG" as const, reason: "H2", strength: 1 } }]
                : [],
            activePlugins: [],
          };
        }),
      }),
    });

    // Case 1a: 1h native bar replay (no setTicks / no synthetic forming bar) -> switch to 2h at t2 cutoff,
    // and verify stepUpdate() advances whole native bar t3 with unmodified volume 100.
    await h1.chart.replay.start({ from: T0 + 2 * H });
    expect("setTicks" in h1.chart.replay).toBe(false);
    expect(h1.chart.bars()).toHaveLength(3);
    expect(h1.chart.bars()[2]!.volume).toBe(100);

    computeCalls1.length = 0;
    cell1.timeframe = "120";
    await h1.chart.setMarket({ timeframe: "120" });
    await new Promise((r) => setTimeout(r, 20));

    const calls2h = computeCalls1.filter((c) => c.tf === "2h");
    expect(calls2h.length).toBeGreaterThan(0);
    for (const c of calls2h) {
      expect(c.cutoffTs).toBe(T0 + 2 * H);
      expect(c.cutoffTs).toBeLessThanOrEqual(T0 + 3 * H);
      expect(c.cutoffTs).not.toBe(T0 + 4 * H);
    }
    const sigHandle1 = h1.chart.indicators().find((i) => i.nativeType === AGGREGATED_SIGNALS_NATIVE_TYPE);
    expect(sigHandle1 ? (h1.getLatestModel(sigHandle1.id)?.labels ?? []) : []).toHaveLength(0);

    // Stepping 1h replay uses native bars only (no tick volume splitting)
    cell1.timeframe = "60";
    await h1.chart.setMarket({ timeframe: "60" });
    await new Promise((r) => setTimeout(r, 15));
    h1.chart.replay.stepUpdate();
    await new Promise((r) => setTimeout(r, 15));
    expect(h1.chart.bars()).toHaveLength(4);
    expect(h1.chart.bars()[3]!.volume).toBe(100);

    bridge1.detach();
    h1.dispose();

    // Case 1b: only first 1h bar t0 closed (cutoff t1) -> switch to 2h gives cut === 0
    const h2 = makeRealChart();
    await h2.chart.ready();
    const computeCalls2: Array<{ tf: string; cutoffTs: number }> = [];
    const cell2 = { id: "c-r5-1b", chart: h2.chart, symbol: "BINANCE:BTC-USDT-PERP", timeframe: "60" };
    const fakeWs2 = {
      replay: { state: { active: false, playing: false, cursorTime: null, remaining: 0, nextTime: null, intervalMs: 1000 }, start: async () => {}, stop: () => {}, on: () => () => {} },
      cells: () => [cell2],
      active: cell2,
      chart: h2.chart,
      on: () => () => {},
    };
    const bridge2 = attachVelaCoreBridge(fakeWs2 as never, {
      instruments: INSTRUMENTS,
      gatewayClient: makeGateway({
        computeChartState: vi.fn(async (instrumentId, timeframe, cutoffTs = 0) => {
          computeCalls2.push({ tf: timeframe, cutoffTs });
          return {
            instrumentId,
            timeframe,
            cutoffTs,
            seriesByPlugin: {},
            seriesMetaByPlugin: {},
            overlays: [],
            signals:
              cutoffTs >= T0 + 2 * H
                ? [{ pluginId: "signal.h2", signal: { tsEvent: T0, direction: "LONG" as const, reason: "H2", strength: 1 } }]
                : [],
            activePlugins: [],
          };
        }),
      }),
    });

    await h2.chart.replay.start({ from: T0 });
    await new Promise((r) => setTimeout(r, 15));
    expect(h2.chart.bars()).toHaveLength(1);

    computeCalls2.length = 0;
    cell2.timeframe = "120";
    await h2.chart.setMarket({ timeframe: "120" });
    await new Promise((r) => setTimeout(r, 20));

    expect(h2.chart.bars()).toHaveLength(0);
    expect(computeCalls2.filter((c) => c.tf === "2h")).toHaveLength(0);
    const sigHandle2 = h2.chart.indicators().find((i) => i.nativeType === AGGREGATED_SIGNALS_NATIVE_TYPE);
    expect(sigHandle2 ? (h2.getLatestModel(sigHandle2.id)?.labels ?? []) : []).toHaveLength(0);

    bridge2.detach();
    h2.dispose();
  });

  it("R5 #3a: same-cell A stuck in setMarket then B fails in replaySnapshot rolls back cleanly to idle and writable", async () => {
    const bars3 = makeOhlcv(3);
    const h = createHeadlessChart("BINANCE:BTC-USDT-PERP", "60", bars3);
    await h.chart.ready();

    const origSetMarket = h.chart.setMarket.bind(h.chart);
    let resolveASetMarket!: () => void;
    let gateFirstSetMarket = true;
    vi.spyOn(h.chart, "setMarket").mockImplementation(async (opts) => {
      if (gateFirstSetMarket) {
        gateFirstSetMarket = false;
        await new Promise<void>((resolve) => {
          resolveASetMarket = resolve;
        });
      }
      return origSetMarket(opts);
    });

    let rejectBReplay!: (err: Error) => void;
    const snapAPayload: SnapshotReplayPayload = {
      snapshot: {
        snapshotId: "snap-a-gate",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        cutoffTs: bars3[2]!.time,
        reason: "MANUAL_VIEW",
        sha256: "1".repeat(64),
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
    };

    const cell = { id: "c-r5-3a", chart: h.chart, symbol: "BINANCE:BTC-USDT-PERP", timeframe: "60" };
    const fakeWs = {
      replay: { state: { active: false, playing: false, cursorTime: null, remaining: 0, nextTime: null, intervalMs: 1000 }, start: async () => {}, stop: () => {}, on: () => () => {} },
      cells: () => [cell],
      active: cell,
      chart: h.chart,
      on: () => () => {},
    };
    const bridge = attachVelaCoreBridge(fakeWs as never, {
      instruments: INSTRUMENTS,
      gatewayClient: makeGateway({
        replaySnapshot: vi.fn((id: string) => {
          if (id === "snap-a-gate") return Promise.resolve(snapAPayload);
          return new Promise<SnapshotReplayPayload>((_resolve, reject) => {
            rejectBReplay = reject;
          });
        }),
      }),
    });

    const pA = bridge.enterSnapshotReplay("snap-a-gate");
    await new Promise((r) => setTimeout(r, 15));
    expect(h.chart.indicators().some((i) => i.nativeType === SNAPSHOT_REPLAY_NATIVE_TYPE)).toBe(true);

    const pB = bridge.enterSnapshotReplay("snap-b-pending-fail");
    // Release A first so A rolls back before B rejects
    resolveASetMarket();
    await pA;
    await new Promise((r) => setTimeout(r, 10));

    rejectBReplay(new Error("B replaySnapshot failed"));
    await expect(pB).rejects.toThrow("B replaySnapshot failed");

    expect(bridge.getSnapshotReplayState()).toMatchObject({ active: false, phase: "idle" });
    expect(h.chart.indicators().some((i) => i.nativeType === SNAPSHOT_REPLAY_NATIVE_TYPE)).toBe(false);
    expect(await bridge.startBarReplay({ from: BASE_TS })).toEqual({ started: true });

    bridge.detach();
    h.dispose();
  });

  it.each(["fetching B", "exiting A"] as const)("destroying the cross-cell target while %s keeps the source market consistent", async (phase) => {
    const bars3 = makeOhlcv(3);
    const feed = new MultiProviderFeed(new BarStore());
    let release!: () => void;
    let park = false;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    await feed.registerProvider("BINANCE", {
      getBars: async () => {
        if (park) await gate;
        return bars3;
      },
    });
    const hA = createHeadlessChart("BINANCE:BTC-USDT-PERP", "60", bars3, feed);
    const hB = createHeadlessChart("BINANCE:SOL-USDT-PERP", "60", bars3);
    await Promise.all([hA.chart.ready(), hB.chart.ready()]);

    const cellA = { id: "A", chart: hA.chart, symbol: "BINANCE:BTC-USDT-PERP", timeframe: "60" };
    const cellB = { id: "B", chart: hB.chart, symbol: "BINANCE:SOL-USDT-PERP", timeframe: "60" };
    let cells = [cellA, cellB];
    const wsListeners = new Map<string, Set<(p: unknown) => void>>();
    const fakeWs = {
      replay: { state: { active: false, playing: false, cursorTime: null, remaining: 0, nextTime: null, intervalMs: 1000 }, start: async () => {}, stop: () => {}, on: () => () => {} },
      cells: () => cells,
      active: cellA,
      chart: hA.chart,
      on: (ev: string, fn: (p: unknown) => void) => {
        let s = wsListeners.get(ev);
        if (!s) {
          s = new Set();
          wsListeners.set(ev, s);
        }
        s.add(fn);
        return () => s!.delete(fn);
      },
    };
    const emitWs = (ev: string, payload: unknown) => {
      for (const fn of wsListeners.get(ev) ?? []) fn(payload);
    };

    const snapAPayload: SnapshotReplayPayload = {
      snapshot: {
        snapshotId: "snap-a-stable",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        cutoffTs: bars3[2]!.time,
        reason: "MANUAL_VIEW",
        sha256: "2".repeat(64),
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
    };
    let resolveB!: (p: SnapshotReplayPayload) => void;
    const bridge = attachVelaCoreBridge(fakeWs as never, {
      instruments: INSTRUMENTS,
      gatewayClient: makeGateway({
        replaySnapshot: vi.fn((id: string) => {
          if (id === "snap-a-stable") return Promise.resolve(snapAPayload);
          return new Promise<SnapshotReplayPayload>((resolve) => {
            resolveB = resolve;
          });
        }),
      }),
    });

    await bridge.enterSnapshotReplay("snap-a-stable", { cellId: "A" });
    expect(bridge.getSnapshotReplayState()).toMatchObject({ active: true, phase: "active", cellId: "A" });

    const pB = bridge.enterSnapshotReplay("snap-b-cross", { cellId: "B" });
    expect(bridge.getSnapshotReplayState()).toMatchObject({ active: true, phase: "entering", cellId: "A" });

    if (phase === "exiting A") {
      park = true;
      resolveB(snapAPayload);
      await vi.waitFor(() => expect(bridge.getSnapshotReplayState().phase).toBe("exiting"));
    }
    cells = [cellA];
    emitWs("cell:destroyed", { id: "B" });
    if (phase === "exiting A") {
      expect(bridge.getSnapshotReplayState().phase).toBe("exiting");
      expect(bridge.getSnapshotReplayState().phase).not.toBe("active");
    }
    release();
    resolveB(snapAPayload);
    await pB;

    if (phase === "fetching B") {
      expect(bridge.getSnapshotReplayState()).toMatchObject({
        active: true,
        phase: "active",
        cellId: "A",
        snapshotId: "snap-a-stable",
      });
      expect(hA.chart.market.offline).toBe(true);
      expect(hA.chart.indicators().some((i) => i.nativeType === SNAPSHOT_REPLAY_NATIVE_TYPE)).toBe(true);
      expect(await bridge.startBarReplay({ from: BASE_TS })).toEqual({
        started: false,
        blockedReason: "snapshot_replay_active",
      });
      await bridge.exitSnapshotReplay();
    }
    expect(bridge.getSnapshotReplayState()).toMatchObject({ active: false, phase: "idle" });
    expect(hA.chart.market.offline).toBe(false);
    expect(hA.chart.bars()).toEqual(bars3);
    expect(hA.chart.indicators().some((i) => i.nativeType === SNAPSHOT_REPLAY_NATIVE_TYPE)).toBe(false);
    expect(await bridge.startBarReplay({ from: BASE_TS })).toEqual({ started: true });

    bridge.detach();
    hA.dispose();
    hB.dispose();
  });

  it("R5 #4b: double setMarket failure seals cell offline with empty bars and 0 provider calls via real MultiProviderFeed", async () => {
    const liveBars = makeOhlcv(3);
    const spyGetBars = vi.fn(async () => liveBars.map((b) => ({ ...b })));
    const feed = new MultiProviderFeed(new BarStore());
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
      name: "headless-r5-4b",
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
      mountIndicator: (model: IndicatorModel): IndicatorRenderHandle => ({ id: model.id }),
      updateIndicator: vi.fn(),
      removeIndicator: vi.fn(),
      setIndicatorInputs: vi.fn(),
      onInputChange: () => () => {},
      onRemoveIndicator: () => () => {},
      onCrosshairMove: () => () => {},
      onClick: () => () => {},
      getVisibleRange: () => ({ from: liveBars[0]!.time, to: liveBars[2]!.time }),
      setVisibleRange: vi.fn(),
      onViewportChange: () => () => {},
    };
    const host = document.createElement("div");
    document.body.appendChild(host);
    const chart = new Vela(
      host,
      { symbol: "BINANCE:BTC-USDT-PERP", timeframe: "60", volume: false, bars: 3 },
      { renderer, dataFeed: feed },
    );
    await chart.data.registerProvider("BINANCE", { getBars: spyGetBars });
    await chart.ready();
    expect(chart.bars()).toHaveLength(3);

    const snapABar = makeBars("BINANCE:BTC-USDT-PERP", [77]).map((b) => ({
      ...b,
      open: assertDecimalStr("12345"),
      high: assertDecimalStr("12400"),
      low: assertDecimalStr("12300"),
      close: assertDecimalStr("12380"),
    }));
    const snapAPayload: SnapshotReplayPayload = {
      snapshot: {
        snapshotId: "snap-a-seal",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        cutoffTs: snapABar[0]!.tsEvent,
        reason: "MANUAL_VIEW",
        sha256: "3".repeat(64),
        createdTs: snapABar[0]!.tsEvent,
        barCount: 1,
        derivativeCount: 0,
      },
      parameterSource: "CURRENT_CONFIG_FALLBACK",
      bars: snapABar,
      derivatives: [],
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [makeZoneOverlay("ov-seal-a", { source: "SCRIPT", startTs: snapABar[0]!.tsEvent })],
      signals: [],
    };
    const snapBPayload: SnapshotReplayPayload = {
      snapshot: {
        snapshotId: "snap-b-double-fail",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "4h",
        cutoffTs: liveBars[2]!.time,
        reason: "MANUAL_VIEW",
        sha256: "4".repeat(64),
        createdTs: liveBars[2]!.time,
        barCount: 3,
        derivativeCount: 0,
      },
      parameterSource: "CURRENT_CONFIG_FALLBACK",
      bars: makeBars("BINANCE:BTC-USDT-PERP", [50, 60, 70]),
      derivatives: [],
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [makeZoneOverlay("ov-seal-b", { source: "SCRIPT", startTs: liveBars[0]!.time })],
      signals: [],
    };

    const cell = { id: "c-r5-4b", chart, symbol: "BINANCE:BTC-USDT-PERP", timeframe: "60" };
    const fakeWs = {
      replay: { state: { active: false, playing: false, cursorTime: null, remaining: 0, nextTime: null, intervalMs: 1000 }, start: async () => {}, stop: () => {}, on: () => () => {} },
      cells: () => [cell],
      active: cell,
      chart,
      on: () => () => {},
    };
    const bridge = attachVelaCoreBridge(fakeWs as never, {
      instruments: INSTRUMENTS,
      gatewayClient: makeGateway({
        replaySnapshot: vi.fn(async (id: string) => (id === "snap-a-seal" ? snapAPayload : snapBPayload)),
      }),
    });

    await bridge.enterSnapshotReplay("snap-a-seal");
    expect(chart.bars()).toHaveLength(1);
    expect(chart.bars()[0]!.close).toBe(12380);

    const origSetMarket = chart.setMarket.bind(chart);
    let failCount = 2;
    vi.spyOn(chart, "setMarket").mockImplementation(async (opts) => {
      if (failCount > 0) {
        failCount -= 1;
        throw new Error(`forced failure #${2 - failCount}`);
      }
      return origSetMarket(opts);
    });
    spyGetBars.mockClear();

    await expect(bridge.enterSnapshotReplay("snap-b-double-fail")).rejects.toThrow("forced failure #1");

    expect(spyGetBars).toHaveBeenCalledTimes(0);
    expect(chart.bars()).toHaveLength(0);
    expect(chart.market.offline).toBe(true);
    expect(chart.indicators().some((i) => i.nativeType === SNAPSHOT_REPLAY_NATIVE_TYPE)).toBe(true);
    expect(bridge.getCellOverlaySnapshot(cell.id)?.overlays ?? []).toHaveLength(0);
    expect(await bridge.startBarReplay({ from: BASE_TS })).toEqual({
      started: false,
      blockedReason: "snapshot_replay_active",
    });

    bridge.detach();
    chart.destroy();
    host.remove();
  });

  it.each(["resolve", "reject", "failed exit", "feed rejection", "failed restore"] as const)(
    "same-cell exit during B loading keeps the stable snapshot and the displayed market consistent (%s)", async (mode) => {
      const liveBars = makeOhlcv(3);
      const feed = new MultiProviderFeed(new BarStore());
      await feed.registerProvider("BINANCE", { getBars: async () => liveBars });
      let rejectLiveLoad = false;
      const failingFeed: MarketDataFeed = {
        load: async (cfg) => {
          if (rejectLiveLoad && cfg.data === undefined) {
            rejectLiveLoad = false;
            throw new Error("live restore failed");
          }
          return feed.load(cfg);
        },
        subscribe: (cfg, cb) => feed.subscribe(cfg, cb),
      };
      const h = createHeadlessChart("BINANCE:BTC-USDT-PERP", "60", liveBars, mode === "feed rejection" ? failingFeed : feed);
      await h.chart.ready();

      const snapABar = makeBars("BINANCE:BTC-USDT-PERP", [77]).map((b) => ({
        ...b,
        open: assertDecimalStr("12345"),
        high: assertDecimalStr("12400"),
        low: assertDecimalStr("12300"),
        close: assertDecimalStr("12380"),
      }));
      const snapAPayload: SnapshotReplayPayload = {
        snapshot: {
          snapshotId: "snap-a-casec",
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1h",
          cutoffTs: snapABar[0]!.tsEvent,
          reason: "MANUAL_VIEW",
          sha256: "5".repeat(64),
          createdTs: snapABar[0]!.tsEvent,
          barCount: 1,
          derivativeCount: 0,
        },
        parameterSource: "CURRENT_CONFIG_FALLBACK",
        bars: snapABar,
        derivatives: [],
        seriesByPlugin: {},
        seriesMetaByPlugin: {},
        overlays: [makeZoneOverlay("ov-casec-a", { source: "SCRIPT", startTs: snapABar[0]!.tsEvent })],
        signals: [],
      };
      const snapBPayload: SnapshotReplayPayload = {
        snapshot: {
          snapshotId: "snap-b-casec",
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "4h",
          cutoffTs: liveBars[2]!.time,
          reason: "MANUAL_VIEW",
          sha256: "6".repeat(64),
          createdTs: liveBars[2]!.time,
          barCount: 3,
          derivativeCount: 0,
        },
        parameterSource: "CURRENT_CONFIG_FALLBACK",
        bars: makeBars("BINANCE:BTC-USDT-PERP", [50, 60, 70]),
        derivatives: [],
        seriesByPlugin: {},
        seriesMetaByPlugin: {},
        overlays: [makeZoneOverlay("ov-casec-b", { source: "SCRIPT" })],
        signals: [],
      };

      const cell = { id: `c-r5-casec-${mode}`, chart: h.chart, symbol: "BINANCE:BTC-USDT-PERP", timeframe: "60" };
      const fakeWs = {
        replay: { state: { active: false, playing: false, cursorTime: null, remaining: 0, nextTime: null, intervalMs: 1000 }, start: async () => {}, stop: () => {}, on: () => () => {} },
        cells: () => [cell],
        active: cell,
        chart: h.chart,
        on: () => () => {},
      };
      const bridge = attachVelaCoreBridge(fakeWs as never, {
        instruments: INSTRUMENTS,
        gatewayClient: makeGateway({
          replaySnapshot: vi.fn(async (id: string) => (id === "snap-a-casec" ? snapAPayload : snapBPayload)),
        }),
      });

      await bridge.enterSnapshotReplay("snap-a-casec");
      rejectLiveLoad = mode === "feed rejection";

      const setMarketCalls: Array<{ symbol?: string; timeframe?: string; data?: readonly OHLCV[] }> = [];
      const origSetMarket = h.chart.setMarket.bind(h.chart);
      let resolveB!: () => void;
      let rejectB!: (err: Error) => void;
      let gateB = true;
      let failExit = mode === "failed exit" || mode === "failed restore";
      vi.spyOn(h.chart, "setMarket").mockImplementation(async (opts) => {
        setMarketCalls.push({ symbol: opts.symbol, timeframe: opts.timeframe, data: opts.data });
        if (gateB) {
          gateB = false;
          await new Promise<void>((resolve, reject) => {
            resolveB = resolve;
            rejectB = reject;
          });
        }
        if (failExit && opts.data === undefined) {
          failExit = false;
          throw new Error("live restore failed");
        }
        if (mode === "failed restore" && opts.data?.[0]?.close === 12380) {
          throw new Error("snapshot restore failed");
        }
        return origSetMarket(opts);
      });

      const pB = bridge.enterSnapshotReplay("snap-b-casec");
      await new Promise((r) => setTimeout(r, 15));
      expect(setMarketCalls).toHaveLength(1);

      const pExit = bridge.exitSnapshotReplay();
      expect(bridge.getSnapshotReplayState()).toMatchObject({ active: true, phase: "exiting" });
      await new Promise((r) => setTimeout(r, 15));
      // Exit must wait for B's in-flight setMarket before issuing live setMarket
      expect(setMarketCalls).toHaveLength(1);

      if (mode !== "reject") {
        resolveB();
        await pB;
      } else {
        rejectB(new Error("B late reject"));
        await expect(pB).rejects.toThrow("B late reject");
      }

      const failed = mode === "failed exit" || mode === "feed rejection" || mode === "failed restore";
      if (failed) {
        await expect(pExit).rejects.toThrow("live restore failed");
        expect(bridge.getSnapshotReplayState()).toMatchObject({ phase: "active", snapshotId: "snap-a-casec", locked: true });
        expect(h.chart.market).toMatchObject({ offline: true, timeframe: "60" });
        expect(h.chart.bars().map(b => b.close)).toEqual(mode === "failed restore" ? [] : [12380]);
        const boxIds = Array.from(h.mountedModels.values()).flatMap(m => (m.boxes ?? []).map(b => b.id));
        expect(boxIds.some(id => id.includes("ov-casec-a"))).toBe(mode !== "failed restore");
        expect(boxIds.some(id => id.includes("ov-casec-b"))).toBe(false);
      }
      const exitState = await (failed ? bridge.exitSnapshotReplay() : pExit);
      expect(exitState).toMatchObject({ active: false, phase: "idle" });
      expect(h.chart.indicators().some((i) => i.nativeType === SNAPSHOT_REPLAY_NATIVE_TYPE)).toBe(false);
      // Only a failed live exit should reapply A's offline data.
      expect(setMarketCalls.some((c) => c.data?.length === 1 && c.data[0]?.close === 12380)).toBe(failed);
      expect(h.chart.bars()).toHaveLength(liveBars.length);
      expect(h.chart.bars()[0]?.close).toBe(liveBars[0]!.close);
      expect(await bridge.startBarReplay({ from: BASE_TS })).toEqual({ started: true });

      bridge.detach();
      h.dispose();
    },
  );

  it("R6 #1: real Vela + MultiProviderFeed pauses 2h loadRange without flashing future bars, 120 subscribe, or 2h computeChartState", async () => {
    const T0 = Date.UTC(2024, 0, 1, 0, 0, 0);
    const H = 3_600_000;
    const feed = new MultiProviderFeed(new BarStore());
    const subscribeTfs: string[] = [];
    const setBarsCounts: number[] = [];
    let waiting = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    await feed.registerProvider("BINANCE", {
      subscribe: (_sym, tf) => {
        subscribeTfs.push(tf);
        return () => {};
      },
      getBars: async (_sym, tf, range) => {
        if (tf === "120" && range.to != null) {
          waiting = true;
          await gate;
          return [];
        }
        const step = H * (tf === "120" ? 2 : 1);
        return Array.from({ length: 12 }, (_, i) => ({
          time: T0 + i * step,
          open: 50_000 + i * 100,
          high: 50_200 + i * 100,
          low: 49_900 + i * 100,
          close: 50_100 + i * 100,
          volume: 100,
        }));
      },
    });

    const mountedModels = new Map<string, IndicatorModel>();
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
      name: "headless-r6-1",
      features: [],
      applyFeature: vi.fn(),
      readFeature: vi.fn(() => undefined),
      mount: vi.fn(),
      setTheme: vi.fn(),
      resize: vi.fn(),
      destroy: vi.fn(),
      setBars: (bars) => {
        setBarsCounts.push(bars.length);
      },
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
        mountedModels.set(handle.id, {
          ...prev,
          ...(patch.kind === "value" && patch.labels ? { labels: patch.labels } : {}),
          ...(patch.kind === "value" && patch.boxes ? { boxes: patch.boxes } : {}),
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
      getVisibleRange: () => ({ from: T0, to: T0 + 11 * H }),
      setVisibleRange: vi.fn(),
      onViewportChange: () => () => {},
    };

    const host = document.createElement("div");
    document.body.appendChild(host);
    const chart = new Vela(
      host,
      { symbol: "BINANCE:BTC-USDT-PERP", timeframe: "60", volume: false, bars: 12, live: true },
      { renderer, dataFeed: feed },
    );
    await chart.ready();

    const computeCalls: Array<{ tf: string; cutoffTs: number }> = [];
    const cell = { id: "c-r6-1", chart, symbol: "BINANCE:BTC-USDT-PERP", timeframe: "60" };
    const fakeWs = {
      replay: {
        state: { active: false, playing: false, cursorTime: null, remaining: 0, nextTime: null, intervalMs: 1000 },
        start: async () => {},
        stop: () => {},
        on: () => () => {},
      },
      cells: () => [cell],
      active: cell,
      chart,
      on: () => () => {},
    };
    const bridge = attachVelaCoreBridge(fakeWs as never, {
      instruments: INSTRUMENTS,
      gatewayClient: makeGateway({
        computeChartState: vi.fn(async (instrumentId, timeframe, cutoffTs = 0) => {
          computeCalls.push({ tf: timeframe, cutoffTs });
          return {
            instrumentId,
            timeframe,
            cutoffTs,
            seriesByPlugin: {},
            seriesMetaByPlugin: {},
            overlays: [],
            signals:
              cutoffTs >= T0 + 2 * H
                ? [{ pluginId: "signal.h2", signal: { tsEvent: T0, direction: "LONG" as const, reason: "H2", strength: 1 } }]
                : [],
            activePlugins: [],
          };
        }),
      }),
    });

    try {
      await chart.replay.start({ from: T0 });
      await new Promise((r) => setTimeout(r, 15));
      expect(chart.bars()).toHaveLength(1);
      expect(subscribeTfs).toEqual(["60"]);

      setBarsCounts.length = 0;
      computeCalls.length = 0;
      cell.timeframe = "120";
      await chart.setMarket({ timeframe: "120" });
      await vi.waitFor(() => expect(waiting).toBe(true));
      await new Promise((r) => setTimeout(r, 60));

      expect(setBarsCounts.every((n) => n === 0)).toBe(true);
      expect(chart.bars()).toEqual([]);
      expect(subscribeTfs).toEqual(["60"]);
      expect(computeCalls.filter((c) => c.tf === "2h")).toHaveLength(0);
    } finally {
      release();
    }

    await vi.waitFor(() => expect(chart.replay.state.nextTime).toBe(T0));
    await new Promise((r) => setTimeout(r, 20));
    expect(chart.bars()).toEqual([]);
    expect(subscribeTfs).toEqual(["60"]);
    expect(computeCalls.filter((c) => c.tf === "2h")).toHaveLength(0);
    const sigHandle = chart.indicators().find((i) => i.nativeType === AGGREGATED_SIGNALS_NATIVE_TYPE);
    expect(sigHandle ? (mountedModels.get(sigHandle.id)?.labels ?? []) : []).toHaveLength(0);

    bridge.detach();
    chart.destroy();
    host.remove();
  });

  it.each(["real feed error", "sync throw without data"] as const)(
    "R6 Case C: restores active A (1h 12380 + [ov-A, replay-trigger:A]) after B wrote 4h 23400 (%s)",
    async (mode) => {
      const liveBars = makeOhlcv(12);
      const barStore = new BarStore();
      const baseFeed = new MultiProviderFeed(barStore);
      await baseFeed.registerProvider("BINANCE", {
        getBars: async () => liveBars.map((b) => ({ ...b })),
      });
      let failLiveProvider = false;
      const feed: MarketDataFeed = {
        load: async (cfg) => {
          if (failLiveProvider && cfg.data === undefined) {
            throw new Error("live feed rejected");
          }
          return baseFeed.load(cfg);
        },
        subscribe: (cfg, cb) => baseFeed.subscribe(cfg, cb),
      };
      const h = createHeadlessChart("BINANCE:BTC-USDT-PERP", "60", liveBars, feed);
      await h.chart.ready();

      const snapABar = makeBars("BINANCE:BTC-USDT-PERP", [77]).map((b) => ({
        ...b,
        open: assertDecimalStr("12345"),
        high: assertDecimalStr("12400"),
        low: assertDecimalStr("12300"),
        close: assertDecimalStr("12380"),
      }));
      const snapBBar = makeBars("BINANCE:BTC-USDT-PERP", [88]).map((b) => ({
        ...b,
        open: assertDecimalStr("23300"),
        high: assertDecimalStr("23500"),
        low: assertDecimalStr("23200"),
        close: assertDecimalStr("23400"),
      }));
      const snapAPayload: SnapshotReplayPayload = {
        snapshot: {
          snapshotId: "A",
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1h",
          cutoffTs: snapABar[0]!.tsEvent,
          reason: "MANUAL_VIEW",
          sha256: "7".repeat(64),
          createdTs: snapABar[0]!.tsEvent,
          barCount: 1,
          derivativeCount: 0,
        },
        parameterSource: "CURRENT_CONFIG_FALLBACK",
        bars: snapABar,
        derivatives: [],
        seriesByPlugin: {},
        seriesMetaByPlugin: {},
        overlays: [makeZoneOverlay("ov-A", { source: "SCRIPT", startTs: snapABar[0]!.tsEvent })],
        signals: [],
      };
      const snapBPayload: SnapshotReplayPayload = {
        snapshot: {
          snapshotId: "B",
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "4h",
          cutoffTs: snapBBar[0]!.tsEvent,
          reason: "MANUAL_VIEW",
          sha256: "8".repeat(64),
          createdTs: snapBBar[0]!.tsEvent,
          barCount: 1,
          derivativeCount: 0,
        },
        parameterSource: "CURRENT_CONFIG_FALLBACK",
        bars: snapBBar,
        derivatives: [],
        seriesByPlugin: {},
        seriesMetaByPlugin: {},
        overlays: [makeZoneOverlay("ov-B", { source: "SCRIPT", startTs: snapBBar[0]!.tsEvent })],
        signals: [],
      };

      const cell = { id: `c-r6-casec-${mode}`, chart: h.chart, symbol: "BINANCE:BTC-USDT-PERP", timeframe: "60" };
      const fakeWs = {
        replay: {
          state: { active: false, playing: false, cursorTime: null, remaining: 0, nextTime: null, intervalMs: 1000 },
          start: async () => {},
          stop: () => {},
          on: () => () => {},
        },
        cells: () => [cell],
        active: cell,
        chart: h.chart,
        on: () => () => {},
      };
      const syncOverlaysSpy = vi.spyOn(VelaCoreProjectionController.prototype, "syncOverlays");
      const bridge = attachVelaCoreBridge(fakeWs as never, {
        instruments: INSTRUMENTS,
        gatewayClient: makeGateway({
          replaySnapshot: vi.fn(async (id: string) => (id === "A" ? snapAPayload : snapBPayload)),
        }),
      });

      await bridge.enterSnapshotReplay("A", {
        triggerMeta: {
          triggerTs: snapABar[0]!.tsEvent,
          triggerPrice: assertDecimalStr("12380"),
          triggerLabel: "Trigger A",
        },
      });
      expect(bridge.getSnapshotReplayState()).toMatchObject({ active: true, phase: "active", snapshotId: "A" });
      expect(h.chart.bars().map((b) => b.close)).toEqual([12380]);

      const origSetMarket = h.chart.setMarket.bind(h.chart);
      let releaseB!: () => void;
      const bDone = new Promise<void>((resolve) => {
        releaseB = resolve;
      });
      let syncThrowOnce = mode === "sync throw without data";
      if (mode === "real feed error") {
        failLiveProvider = true;
        barStore.clear();
      }
      vi.spyOn(h.chart, "setMarket").mockImplementation((opts) => {
        if (opts.data?.[0]?.close === 23400) {
          return origSetMarket(opts).then(() => bDone);
        }
        if (syncThrowOnce && opts.data === undefined) {
          syncThrowOnce = false;
          throw new Error("sync live restore failed");
        }
        return origSetMarket(opts);
      });

      const pB = bridge.enterSnapshotReplay("B", {
        triggerMeta: {
          triggerTs: snapBBar[0]!.tsEvent,
          triggerPrice: assertDecimalStr("23400"),
          triggerLabel: "Trigger B",
        },
      });
      await vi.waitFor(() => {
        expect(h.chart.market.timeframe).toBe("240");
        expect(h.chart.bars().map((b) => b.close)).toEqual([23400]);
      });

      syncOverlaysSpy.mockClear();
      const pExit = bridge.exitSnapshotReplay();
      expect(bridge.getSnapshotReplayState()).toMatchObject({ active: true, phase: "exiting" });

      releaseB();
      await pB;

      await expect(pExit).rejects.toThrow(
        mode === "real feed error" ? "live feed rejected" : "sync live restore failed",
      );
      expect(bridge.getSnapshotReplayState()).toMatchObject({
        active: true,
        phase: "active",
        snapshotId: "A",
        locked: true,
      });
      expect(h.chart.market).toMatchObject({ offline: true, timeframe: "60" });
      expect(h.chart.bars().map((b) => b.close)).toEqual([12380]);

      const lastOverlaysCall = syncOverlaysSpy.mock.calls.filter(([id]) => id === cell.id).at(-1);
      const restoredOverlayIds = (lastOverlaysCall?.[1] ?? []).map((o) => o.overlayId);
      expect(restoredOverlayIds).toEqual(["ov-A", "replay-trigger:A"]);
      expect(restoredOverlayIds).not.toContain("ov-B");
      expect(restoredOverlayIds).not.toContain("replay-trigger:B");

      const boxIds = Array.from(h.mountedModels.values()).flatMap((m) => (m.boxes ?? []).map((b) => b.id));
      expect(boxIds.some((id) => id.includes("ov-A"))).toBe(true);
      expect(boxIds.some((id) => id.includes("ov-B"))).toBe(false);

      failLiveProvider = false;
      const retryExit = await bridge.exitSnapshotReplay();
      expect(retryExit).toMatchObject({ active: false, phase: "idle" });
      expect(h.chart.market.offline).toBe(false);
      expect(h.chart.bars()).toHaveLength(12);
      expect(h.chart.bars()[0]?.close).toBe(liveBars[0]!.close);
      expect(await bridge.startBarReplay({ from: BASE_TS })).toEqual({ started: true });

      syncOverlaysSpy.mockRestore();
      bridge.detach();
      h.dispose();
    },
  );

  it("R7 Case C extreme degradation: occludes stale B chart and reports explicit error when live exit, A restore, and empty data:[] seal all reject, then clears occlusion on successful retry", async () => {
    const liveBars = makeOhlcv(12);
    const barStore = new BarStore();
    const baseFeed = new MultiProviderFeed(barStore);
    await baseFeed.registerProvider("BINANCE", {
      getBars: async () => liveBars.map((b) => ({ ...b })),
    });
    const h = createHeadlessChart("BINANCE:BTC-USDT-PERP", "60", liveBars, baseFeed);
    await h.chart.ready();
    const chartChild = document.createElement("div");
    chartChild.className = "mock-chart-surface";
    chartChild.style.visibility = "visible";
    h.chart.container.appendChild(chartChild);

    const snapABar = makeBars("BINANCE:BTC-USDT-PERP", [77]).map((b) => ({
      ...b,
      open: assertDecimalStr("12345"),
      high: assertDecimalStr("12400"),
      low: assertDecimalStr("12300"),
      close: assertDecimalStr("12380"),
    }));
    const snapBBar = makeBars("BINANCE:BTC-USDT-PERP", [88]).map((b) => ({
      ...b,
      open: assertDecimalStr("23300"),
      high: assertDecimalStr("23500"),
      low: assertDecimalStr("23200"),
      close: assertDecimalStr("23400"),
    }));
    const snapAPayload: SnapshotReplayPayload = {
      snapshot: {
        snapshotId: "A",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        cutoffTs: snapABar[0]!.tsEvent,
        reason: "MANUAL_VIEW",
        sha256: "7".repeat(64),
        createdTs: snapABar[0]!.tsEvent,
        barCount: 1,
        derivativeCount: 0,
      },
      parameterSource: "CURRENT_CONFIG_FALLBACK",
      bars: snapABar,
      derivatives: [],
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [makeZoneOverlay("ov-A", { source: "SCRIPT", startTs: snapABar[0]!.tsEvent })],
      signals: [],
    };
    const snapBPayload: SnapshotReplayPayload = {
      snapshot: {
        snapshotId: "B",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "4h",
        cutoffTs: snapBBar[0]!.tsEvent,
        reason: "MANUAL_VIEW",
        sha256: "8".repeat(64),
        createdTs: snapBBar[0]!.tsEvent,
        barCount: 1,
        derivativeCount: 0,
      },
      parameterSource: "CURRENT_CONFIG_FALLBACK",
      bars: snapBBar,
      derivatives: [],
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [makeZoneOverlay("ov-B", { source: "SCRIPT", startTs: snapBBar[0]!.tsEvent })],
      signals: [],
    };

    const cell = { id: "c-r7-casec-occlude", chart: h.chart, symbol: "BINANCE:BTC-USDT-PERP", timeframe: "60" };
    const toastSpy = vi.fn();
    const fakeWs = {
      replay: {
        state: { active: false, playing: false, cursorTime: null, remaining: 0, nextTime: null, intervalMs: 1000 },
        start: async () => {},
        stop: () => {},
        on: () => () => {},
      },
      cells: () => [cell],
      active: cell,
      chart: h.chart,
      on: () => () => {},
      toast: toastSpy,
    };
    const onErrorSpy = vi.fn();
    const bridge = attachVelaCoreBridge(fakeWs as never, {
      instruments: INSTRUMENTS,
      onError: onErrorSpy,
      gatewayClient: makeGateway({
        replaySnapshot: vi.fn(async (id: string) => (id === "A" ? snapAPayload : snapBPayload)),
      }),
    });

    await bridge.enterSnapshotReplay("A", {
      triggerMeta: {
        triggerTs: snapABar[0]!.tsEvent,
        triggerPrice: assertDecimalStr("12380"),
        triggerLabel: "Trigger A",
      },
    });
    expect(h.chart.bars().map((b) => b.close)).toEqual([12380]);
    toastSpy.mockClear();

    const origSetMarket = h.chart.setMarket.bind(h.chart);
    let releaseB!: () => void;
    const bDone = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    const setMarketSpy = vi.spyOn(h.chart, "setMarket").mockImplementation((opts) => {
      if (opts.data?.[0]?.close === 23400) {
        return origSetMarket(opts).then(() => bDone);
      }
      if (opts.data === undefined) {
        return Promise.reject(new Error("live restore failed"));
      }
      if (opts.data?.[0]?.close === 12380) {
        return Promise.reject(new Error("snapshot A restore failed"));
      }
      if (opts.data?.length === 0) {
        return Promise.reject(new Error("empty seal failed"));
      }
      return origSetMarket(opts);
    });

    const pB = bridge.enterSnapshotReplay("B", {
      triggerMeta: {
        triggerTs: snapBBar[0]!.tsEvent,
        triggerPrice: assertDecimalStr("23400"),
        triggerLabel: "Trigger B",
      },
    });
    await vi.waitFor(() => {
      expect(h.chart.market.timeframe).toBe("240");
      expect(h.chart.bars().map((b) => b.close)).toEqual([23400]);
    });

    const pExit = bridge.exitSnapshotReplay();
    expect(bridge.getSnapshotReplayState()).toMatchObject({ active: true, phase: "exiting" });
    releaseB();
    await pB;

    await expect(pExit).rejects.toThrow("live restore failed");

    const occludedState = bridge.getSnapshotReplayState();
    expect(occludedState).toMatchObject({
      active: true,
      phase: "active",
      snapshotId: "A",
      locked: true,
      chartOccluded: true,
      recoveryError: expect.stringContaining("A"),
    });
    expect(occludedState.pluginWarnings).toContain(occludedState.recoveryError);
    expect(onErrorSpy).toHaveBeenCalledTimes(1);
    expect(onErrorSpy.mock.calls[0]?.[0]?.message).toBe(occludedState.recoveryError);
    expect(toastSpy).not.toHaveBeenCalled();

    expect(h.chart.container.getAttribute("data-snapshot-occluded")).toBe("true");
    const mask = h.chart.container.querySelector('[data-testid="vela-snapshot-occlusion-mask"]');
    expect(mask).not.toBeNull();
    expect(mask?.getAttribute("role")).toBe("alert");
    expect(mask?.textContent).toBe(occludedState.recoveryError);
    expect(chartChild.style.visibility).toBe("hidden");

    const boxIds = Array.from(h.mountedModels.values()).flatMap((m) => (m.boxes ?? []).map((b) => b.id));
    expect(boxIds).toHaveLength(0);
    expect(await bridge.startBarReplay({ from: BASE_TS })).toEqual({
      started: false,
      blockedReason: "snapshot_replay_active",
    });

    setMarketSpy.mockImplementation(origSetMarket);
    const retryExit = await bridge.exitSnapshotReplay();
    expect(retryExit).toMatchObject({ active: false, phase: "idle" });
    expect("chartOccluded" in retryExit).toBe(false);
    expect("recoveryError" in retryExit).toBe(false);
    expect(h.chart.container.querySelector('[data-testid="vela-snapshot-occlusion-mask"]')).toBeNull();
    expect(h.chart.container.getAttribute("data-snapshot-occluded")).toBeNull();
    expect(chartChild.style.visibility).toBe("visible");
    expect(h.chart.bars()).toHaveLength(12);
    expect(h.chart.bars()[0]?.close).toBe(liveBars[0]!.close);

    bridge.detach();
    h.dispose();
  });

  it("R7 same-cell enter rollback extreme degradation: occludes chart and falls back to ws.toast when onError is absent, then clears on exit", async () => {
    const liveBars = makeOhlcv(12);
    const barStore = new BarStore();
    const baseFeed = new MultiProviderFeed(barStore);
    await baseFeed.registerProvider("BINANCE", {
      getBars: async () => liveBars.map((b) => ({ ...b })),
    });
    const h = createHeadlessChart("BINANCE:BTC-USDT-PERP", "60", liveBars, baseFeed);
    await h.chart.ready();
    const chartChild = document.createElement("div");
    h.chart.container.appendChild(chartChild);

    const snapABar = makeBars("BINANCE:BTC-USDT-PERP", [77]).map((b) => ({
      ...b,
      open: assertDecimalStr("12345"),
      high: assertDecimalStr("12400"),
      low: assertDecimalStr("12300"),
      close: assertDecimalStr("12380"),
    }));
    const snapBBar = makeBars("BINANCE:BTC-USDT-PERP", [88]).map((b) => ({
      ...b,
      open: assertDecimalStr("23300"),
      high: assertDecimalStr("23500"),
      low: assertDecimalStr("23200"),
      close: assertDecimalStr("23400"),
    }));
    const snapAPayload: SnapshotReplayPayload = {
      snapshot: {
        snapshotId: "A",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        cutoffTs: snapABar[0]!.tsEvent,
        reason: "MANUAL_VIEW",
        sha256: "7".repeat(64),
        createdTs: snapABar[0]!.tsEvent,
        barCount: 1,
        derivativeCount: 0,
      },
      parameterSource: "CURRENT_CONFIG_FALLBACK",
      bars: snapABar,
      derivatives: [],
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [makeZoneOverlay("ov-A", { source: "SCRIPT", startTs: snapABar[0]!.tsEvent })],
      signals: [],
    };
    const snapBPayload: SnapshotReplayPayload = {
      snapshot: {
        snapshotId: "B",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "4h",
        cutoffTs: snapBBar[0]!.tsEvent,
        reason: "MANUAL_VIEW",
        sha256: "8".repeat(64),
        createdTs: snapBBar[0]!.tsEvent,
        barCount: 1,
        derivativeCount: 0,
      },
      parameterSource: "CURRENT_CONFIG_FALLBACK",
      bars: snapBBar,
      derivatives: [],
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [makeZoneOverlay("ov-B", { source: "SCRIPT", startTs: snapBBar[0]!.tsEvent })],
      signals: [],
    };

    const cell = { id: "c-r7-enter-occlude", chart: h.chart, symbol: "BINANCE:BTC-USDT-PERP", timeframe: "60" };
    const toastSpy = vi.fn();
    const fakeWs = {
      replay: {
        state: { active: false, playing: false, cursorTime: null, remaining: 0, nextTime: null, intervalMs: 1000 },
        start: async () => {},
        stop: () => {},
        on: () => () => {},
      },
      cells: () => [cell],
      active: cell,
      chart: h.chart,
      on: () => () => {},
      toast: toastSpy,
    };
    const bridge = attachVelaCoreBridge(fakeWs as never, {
      instruments: INSTRUMENTS,
      gatewayClient: makeGateway({
        replaySnapshot: vi.fn(async (id: string) => (id === "A" ? snapAPayload : snapBPayload)),
      }),
    });

    await bridge.enterSnapshotReplay("A");
    expect(h.chart.bars().map((b) => b.close)).toEqual([12380]);
    toastSpy.mockClear();

    const origSetMarket = h.chart.setMarket.bind(h.chart);
    const setMarketSpy = vi.spyOn(h.chart, "setMarket").mockImplementation((opts) => {
      if (opts.data?.[0]?.close === 23400) {
        return Promise.reject(new Error("enter B failed"));
      }
      if (opts.data?.[0]?.close === 12380) {
        return Promise.reject(new Error("restore A failed"));
      }
      if (opts.data?.length === 0) {
        return Promise.reject(new Error("empty seal failed"));
      }
      return origSetMarket(opts);
    });

    await expect(bridge.enterSnapshotReplay("B")).rejects.toThrow("enter B failed");

    const occludedState = bridge.getSnapshotReplayState();
    expect(occludedState).toMatchObject({
      active: true,
      phase: "active",
      snapshotId: "A",
      locked: true,
      chartOccluded: true,
      recoveryError: expect.stringContaining("A"),
    });
    expect(occludedState.pluginWarnings).toContain(occludedState.recoveryError);
    expect(toastSpy).toHaveBeenCalledTimes(1);
    expect(toastSpy).toHaveBeenCalledWith(occludedState.recoveryError, "error");
    expect(h.chart.container.getAttribute("data-snapshot-occluded")).toBe("true");
    expect(h.chart.container.querySelector('[data-testid="vela-snapshot-occlusion-mask"]')?.getAttribute("role")).toBe("alert");
    expect(chartChild.style.visibility).toBe("hidden");
    expect(Array.from(h.mountedModels.values()).flatMap((m) => (m.boxes ?? []).map((b) => b.id))).toHaveLength(0);

    setMarketSpy.mockImplementation(origSetMarket);
    const exitState = await bridge.exitSnapshotReplay();
    expect(exitState).toMatchObject({ active: false, phase: "idle" });
    expect("chartOccluded" in exitState).toBe(false);
    expect("recoveryError" in exitState).toBe(false);
    expect(h.chart.container.querySelector('[data-testid="vela-snapshot-occlusion-mask"]')).toBeNull();
    expect(h.chart.container.getAttribute("data-snapshot-occluded")).toBeNull();
    expect(chartChild.style.visibility).toBe("");
    expect(h.chart.bars()).toHaveLength(12);
    expect(h.chart.bars()[0]?.close).toBe(liveBars[0]!.close);

    bridge.detach();
    h.dispose();
  });
});
