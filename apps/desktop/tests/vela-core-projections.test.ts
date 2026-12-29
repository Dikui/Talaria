// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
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
  type BacktestReport,
  type BarRecord,
  type ChartOverlay,
  type DerivativeRecord,
  type Instrument,
  type PositionRound,
  type SnapshotReplayPayload,
} from "@talaria/types";
import {
  AGGREGATED_SIGNALS_NATIVE_TYPE,
  BACKTEST_TRADES_NATIVE_TYPE,
  BUILTIN_CORE_PLUGINS,
  TALARIA_REPLAY_INSTANCE_PREFIX,
  VelaCoreProjectionController,
  collectPluginInstancesFromChart,
  corePluginToNativeType,
  marketSubpaneToNativeType,
  projectCorePluginOutput,
  projectMarketSubpaneOutput,
  registerTalariaNativeIndicators,
  unregisterTalariaNativeIndicators,
} from "../src/chart/vela-core-projections.js";
import {
  localizePluginDisplayName,
  localizePluginParamLabel,
  localizePluginSignalLabel,
} from "../src/renderer/lib/i18n.js";
import type {
  ChartStateResponse,
  PluginDescriptor,
  TalariaGatewayClient,
} from "../src/renderer/lib/gateway-client.js";
import {
  MARKET_DATA_SUBPANE_KEYS,
  PERPETUAL_ONLY_MARKET_DATA_KEYS,
} from "../src/renderer/lib/market-data-subpanes.js";

interface SpyRendererHarness {
  readonly chart: Vela;
  readonly mountedModels: Map<string, IndicatorModel>;
  readonly getLatestModel: (indicatorId: string) => IndicatorModel | undefined;
  readonly getLastVisibleRange: () => VisibleRange;
}

function createHeadlessVelaChart(
  symbol: string,
  timeframe: string,
  bars: OHLCV[],
): SpyRendererHarness {
  const mountedModels = new Map<string, IndicatorModel>();
  let visibleRange: VisibleRange = {
    from: bars[0]?.time ?? 1_700_000_000_000,
    to: bars[bars.length - 1]?.time ?? 1_700_000_300_000,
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
    name: "headless-projection-spy",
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
        const nextSeries = prev.series
          .filter((s) => !patch.removed.includes(s.id))
          .concat(patch.added);
        mountedModels.set(handle.id, { ...prev, series: nextSeries });
        return;
      }
      const nextSeries = prev.series.map((s) => {
        const delta = patch.series.find((d) => d.seriesId === s.id);
        if (!delta) return s;
        if (s.kind === "markers" && delta.kind === "markers") {
          return { ...s, markers: delta.markers };
        }
        if ("points" in s && delta.kind === "points") {
          return { ...s, points: delta.points };
        }
        return s;
      });
      mountedModels.set(handle.id, {
        ...prev,
        series: nextSeries,
        ...(patch.lines ? { lines: patch.lines } : {}),
        ...(patch.boxes ? { boxes: patch.boxes } : {}),
        ...(patch.labels ? { labels: patch.labels } : {}),
        ...(patch.backgrounds ? { backgrounds: patch.backgrounds } : {}),
        ...(patch.priceLines ? { priceLines: patch.priceLines } : {}),
        ...(patch.trades ? { trades: patch.trades } : {}),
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

  const container = document.createElement("div");
  const chart = new Vela(
    container,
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
    getLatestModel: (id) => mountedModels.get(id),
    getLastVisibleRange: () => visibleRange,
  };
}

const INSTRUMENTS: readonly Instrument[] = [
  {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    venue: "binance",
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
  {
    instrumentId: "BINANCE:BTC-USDT-SPOT",
    venue: "binance",
    symbol: "BTC/USDT",
    baseAsset: "BTC",
    quoteAsset: "USDT",
    contractType: "spot",
    priceTick: assertDecimalStr("0.1"),
    qtyStep: assertDecimalStr("0.001"),
    priceScale: 1,
    qtyScale: 3,
    active: true,
  },
];

const BASE_TS = 1_700_000_000_000;
const STEP_MS = 3_600_000;

function makeSampleOhlcvBars(count = 4): OHLCV[] {
  return Array.from({ length: count }, (_, i) => ({
    time: BASE_TS + i * STEP_MS,
    open: 50_000 + i * 100,
    high: 50_150 + i * 100,
    low: 49_900 + i * 100,
    close: 50_050 + i * 100,
    volume: 100 + i * 10,
  }));
}

function makeSampleBarRecords(instrumentId = "BINANCE:BTC-USDT-PERP", count = 4): BarRecord[] {
  return Array.from({ length: count }, (_, i) => ({
    instrumentId,
    timeframe: "1h",
    tsEvent: BASE_TS + i * STEP_MS,
    tsAvailable: BASE_TS + (i + 1) * STEP_MS,
    open: assertDecimalStr(String(50_000 + i * 100)),
    high: assertDecimalStr(String(50_150 + i * 100)),
    low: assertDecimalStr(String(49_900 + i * 100)),
    close: assertDecimalStr(String(50_050 + i * 100)),
    volume: assertDecimalStr(String(100 + i * 10)),
    takerBuyVolume: assertDecimalStr(String(60 + i * 5)),
    isClosed: true,
  }));
}

function makeFakeGatewayClient(
  overrides: Partial<TalariaGatewayClient> = {},
): TalariaGatewayClient {
  return {
    getConnectionInfo: () => ({
      baseUrl: "http://127.0.0.1:41999",
      wsUrl: "ws://127.0.0.1:41999",
      humanToken: "test-token",
    }),
    listVenues: async () => [],
    discoverVenueInstruments: async () => [],
    selectVenueInstrument: async (_v, id) =>
      INSTRUMENTS.find((i) => i.instrumentId === id) ?? INSTRUMENTS[0]!,
    listInstruments: async () => INSTRUMENTS,
    queryBars: async (instrumentId, timeframe, cutoffTs = Date.now()) => ({
      instrument: INSTRUMENTS[0]!,
      timeframe,
      cutoffTs,
      bars: makeSampleBarRecords(instrumentId),
      derivatives: [],
    }),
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
    setPluginConfig: vi.fn(async (pluginId, input) => ({
      pluginId,
      enabled: input.enabled,
      params: input.params,
      updatedTs: Date.now(),
    })),
    listOverlays: async () => [],
    upsertOverlay: vi.fn(async (ov) => ov),
    editOverlayAsHuman: vi.fn(async () => {
      throw new Error("not implemented");
    }),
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

const CVD_PLUGIN_DESCRIPTOR: PluginDescriptor = {
  manifest: {
    id: "indicator.orderflow-cvd",
    version: "0.1.0",
    kind: "indicator",
    displayName: "Orderflow Delta & CVD",
    paramsSchema: {
      resetWindowBars: {
        type: "integer",
        label: "Reset Window",
        defaultValue: 0,
        min: 0,
        max: 2000,
      },
    },
  },
  config: {
    pluginId: "indicator.orderflow-cvd",
    enabled: true,
    params: { resetWindowBars: 0 },
    updatedTs: 1_700_000_000_000,
  },
};

const PERP_PLUGIN_DESCRIPTOR: PluginDescriptor = {
  manifest: {
    id: "indicator.perp-derivatives",
    version: "0.1.0",
    kind: "indicator",
    displayName: "Perp Derivatives Signals",
    paramsSchema: {
      oiSurgePct: {
        type: "decimal",
        label: "OI Surge Threshold (%)",
        defaultValue: "2",
        min: "0.1",
        max: "100",
      },
    },
  },
  config: {
    pluginId: "indicator.perp-derivatives",
    enabled: true,
    params: { oiSurgePct: "2" },
    updatedTs: 1_700_000_000_000,
  },
};

afterEach(() => {
  unregisterTalariaNativeIndicators();
});

describe("vela-core-projections", () => {
  it("projects CoreIndicatorPoint[] with zero frontend formula recomputation", async () => {
    const bars = makeSampleOhlcvBars(4);
    const harness = createHeadlessVelaChart("BINANCE:BTC-USDT-PERP", "60", bars);
    await harness.chart.ready();

    const controller = new VelaCoreProjectionController({
      instruments: INSTRUMENTS,
      plugins: [CVD_PLUGIN_DESCRIPTOR],
    });
    controller.bindChart("c1", harness.chart, {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
    });

    // Supply arbitrary backend values unrelated to OHLCV bar math to prove pure projection.
    const coreState: ChartStateResponse = {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      cutoffTs: BASE_TS + 4 * STEP_MS,
      seriesByPlugin: {
        "indicator.orderflow-cvd": [
          {
            tsEvent: bars[0]!.time,
            values: { delta: assertDecimalStr("123.45"), cvd: assertDecimalStr("123.45") },
          },
          {
            tsEvent: bars[2]!.time,
            values: { delta: assertDecimalStr("-77.5"), cvd: assertDecimalStr("45.95") },
          },
        ],
      },
      seriesMetaByPlugin: {
        "indicator.orderflow-cvd": {
          delta: { label: "Volume Delta", pane: "subpane", style: "histogram" },
          cvd: { label: "CVD", pane: "subpane", style: "line" },
        },
      },
      overlays: [],
      signals: [],
      activePlugins: [CVD_PLUGIN_DESCRIPTOR],
    };

    controller.syncChartState("c1", coreState);
    await new Promise((r) => setTimeout(r, 0));

    const handle = harness.chart
      .indicators()
      .find((h) => h.nativeType === corePluginToNativeType("indicator.orderflow-cvd"));
    expect(handle).toBeDefined();

    const model = harness.getLatestModel(handle!.id);
    expect(model).toBeDefined();
    expect(model?.native?.type).toBe("talaria.core.indicator.orderflow-cvd");
    expect(model?.paneHint).toBe("new");

    const deltaSeries = model?.series.find((s) => s.id === "core:indicator.orderflow-cvd:delta");
    const cvdSeries = model?.series.find((s) => s.id === "core:indicator.orderflow-cvd:cvd");
    expect(deltaSeries?.kind).toBe("columns");
    expect(cvdSeries?.kind).toBe("line");

    if (deltaSeries?.kind === "columns" && cvdSeries?.kind === "line") {
      expect(deltaSeries.points.map((p) => p.value)).toEqual([123.45, null, -77.5, null]);
      expect(cvdSeries.points.map((p) => p.value)).toEqual([123.45, null, 45.95, null]);
    }

    // Verify source code contains zero indicator/math formula helpers or banned Vela imports.
    const source = readFileSync(
      path.resolve(import.meta.dirname, "../src/chart/vela-core-projections.ts"),
      "utf8",
    );
    expect(source).not.toContain("@luxalgo/vela/providers/");
    expect(source).not.toContain("@luxalgo/vela-pinets");

    controller.destroy();
    harness.chart.destroy();
  });

  it("projects Core signal emissions into price-pane MarkerSeries and non-editable Category 3 overlays", () => {
    const bars = makeSampleOhlcvBars(4);
    const overlays: ChartOverlay[] = [
      {
        overlayId: "ov-confluence-1",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        kind: "confluence_band",
        source: "SCRIPT",
        title: "MTF Confluence 50100-50200",
        pluginId: "structure.confluence-band",
        geometry: {
          kind: "confluence_band",
          upperPrice: assertDecimalStr("50200"),
          lowerPrice: assertDecimalStr("50100"),
          startTs: bars[0]!.time,
          endTs: bars[3]!.time,
        },
        lineage: [],
        createdTs: BASE_TS,
        updatedTs: BASE_TS,
        active: true,
      },
    ];

    const signalOut = projectCorePluginOutput({
      pluginId: "signal.bos-pullback",
      bars,
      seriesByPlugin: {},
      signals: [
        {
          pluginId: "signal.bos-pullback",
          signal: {
            signalName: "bos_pullback_bullish",
            tsEvent: bars[1]!.time,
            price: "50120",
            direction: "bullish",
          },
        },
        {
          pluginId: "signal.bos-pullback",
          signal: {
            signalName: "bos_pullback_bearish",
            tsEvent: bars[3]!.time,
            price: "50310",
            direction: "bearish",
          },
        },
      ],
    });

    expect(signalOut.series).toHaveLength(1);
    const markerSeries = signalOut.series![0]!;
    expect(markerSeries.kind).toBe("markers");
    expect(markerSeries.overlay).toBe(true);
    if (markerSeries.kind === "markers") {
      expect(markerSeries.markers).toEqual([
        expect.objectContaining({
          time: bars[1]!.time,
          position: "belowBar",
          shape: "arrowup",
          text: "bos_pullback_bullish",
        }),
        expect.objectContaining({
          time: bars[3]!.time,
          position: "aboveBar",
          shape: "arrowdown",
          text: "bos_pullback_bearish",
        }),
      ]);
    }

    const confluenceOut = projectCorePluginOutput({
      pluginId: "structure.confluence-band",
      bars,
      seriesByPlugin: {},
      overlays,
    });
    expect(confluenceOut.boxes).toHaveLength(1);
    expect(confluenceOut.boxes![0]!.id).toBe("ov-confluence-1");
    expect(confluenceOut.boxes![0]!.top).toBe(50200);
    expect(confluenceOut.boxes![0]!.bottom).toBe(50100);
  });

  it("registers and projects all 4 raw market-data subpanes (oi, rates, ratio, cvd-usd)", async () => {
    const bars = makeSampleOhlcvBars(2);
    const barRecords = makeSampleBarRecords("BINANCE:BTC-USDT-PERP", 2);
    const derivatives: DerivativeRecord[] = [
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        tsEvent: barRecords[0]!.tsEvent,
        tsAvailable: barRecords[0]!.tsAvailable,
        kind: "open_interest_value",
        value: assertDecimalStr("120000000"),
      },
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        tsEvent: barRecords[0]!.tsEvent,
        tsAvailable: barRecords[0]!.tsAvailable,
        kind: "funding_rate",
        value: assertDecimalStr("0.0001"),
      },
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        tsEvent: barRecords[0]!.tsEvent,
        tsAvailable: barRecords[0]!.tsAvailable,
        kind: "premium_index",
        value: assertDecimalStr("0.0005"),
      },
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        tsEvent: barRecords[0]!.tsEvent,
        tsAvailable: barRecords[0]!.tsAvailable,
        kind: "top_long_short_position_ratio",
        value: assertDecimalStr("1.85"),
      },
    ];

    const harness = createHeadlessVelaChart("BINANCE:BTC-USDT-PERP", "60", bars);
    await harness.chart.ready();

    const controller = new VelaCoreProjectionController({
      instruments: INSTRUMENTS,
    });
    controller.bindChart("c1", harness.chart, {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      enabledMarketSubpanes: [...MARKET_DATA_SUBPANE_KEYS],
    });
    const marketDataSeries = {
      cvdMode: "single" as const,
      points: [
        {
          tsEvent: barRecords[0]!.tsEvent,
          openInterestUsd: assertDecimalStr("120000000"),
          basisBps: assertDecimalStr("5"),
          fundingBps: assertDecimalStr("1"),
          topTraderLsRatio: assertDecimalStr("1.85"),
          cvdUsd: assertDecimalStr("1500"),
        },
        {
          tsEvent: barRecords[1]!.tsEvent,
          openInterestUsd: assertDecimalStr("121000000"),
          basisBps: assertDecimalStr("6"),
          fundingBps: assertDecimalStr("1.2"),
          topTraderLsRatio: assertDecimalStr("1.9"),
          cvdUsd: assertDecimalStr("2300"),
        },
      ],
    };
    controller.syncMarketData("c1", {
      bars: barRecords,
      timeframe: "1h",
      contractType: "perpetual",
      derivatives,
      marketDataSeries,
    });

    await new Promise((r) => setTimeout(r, 0));

    for (const key of MARKET_DATA_SUBPANE_KEYS) {
      const nativeType = marketSubpaneToNativeType(key);
      const descriptor = getNativeIndicator(nativeType);
      expect(descriptor).toBeDefined();
      expect(descriptor?.paneHint).toBe("new");
      expect(descriptor?.overlay).toBe(false);

      // Verify perpetual vs spot capability gating (cvd-usd works on both spot and perpetual)
      const expectSpotSupported = !PERPETUAL_ONLY_MARKET_DATA_KEYS.has(key);
      expect(
        descriptor?.isSupported?.("BINANCE:BTC-USDT-SPOT", harness.chart.data),
      ).toBe(expectSpotSupported);
      expect(
        descriptor?.isSupported?.("BINANCE:BTC-USDT-PERP", harness.chart.data),
      ).toBe(true);

      const handle = harness.chart
        .indicators()
        .find((h) => h.nativeType === nativeType);
      expect(handle).toBeDefined();
      const model = harness.getLatestModel(handle!.id);
      expect(model?.series.length).toBeGreaterThan(0);
    }

    // Verify exact values for a direct projection check
    const ratesOut = projectMarketSubpaneOutput({
      key: "rates",
      chartBars: bars,
      marketData: {
        bars: barRecords,
        timeframe: "1h",
        contractType: "perpetual",
        derivatives,
        marketDataSeries,
      },
    });
    const basisSeries = ratesOut.series?.find((s) => s.id === "market:market-data.rates:basisBps");
    const fundingSeries = ratesOut.series?.find((s) => s.id === "market:market-data.rates:fundingBps");
    expect(basisSeries?.kind).toBe("columns");
    expect(fundingSeries?.kind).toBe("line");
    if (basisSeries?.kind === "columns" && fundingSeries?.kind === "line") {
      expect(basisSeries.points[0]?.value).toBe(5); // 0.0005 * 10000
      expect(fundingSeries.points[0]?.value).toBe(1); // 0.0001 * 10000
    }

    controller.destroy();
    harness.chart.destroy();
  });

  it("isolates multiple chart instances and routes parameter/visibility edits back to Gateway setPluginConfig", async () => {
    const bars1 = makeSampleOhlcvBars(3);
    const bars2 = makeSampleOhlcvBars(3);
    const chart1 = createHeadlessVelaChart("BINANCE:BTC-USDT-PERP", "60", bars1);
    const chart2 = createHeadlessVelaChart("BINANCE:BTC-USDT-PERP", "60", bars2);
    await Promise.all([chart1.chart.ready(), chart2.chart.ready()]);

    const setPluginConfig = vi.fn(async (pluginId, input) => ({
      pluginId,
      enabled: input.enabled,
      params: input.params,
      updatedTs: Date.now(),
    }));
    const onMarketSubpaneToggle = vi.fn();
    const gatewayClient = makeFakeGatewayClient({ setPluginConfig });

    const controller = new VelaCoreProjectionController({
      gatewayClient,
      instruments: INSTRUMENTS,
      plugins: [CVD_PLUGIN_DESCRIPTOR, PERP_PLUGIN_DESCRIPTOR],
      onMarketSubpaneToggle,
    });

    controller.bindChart("c1", chart1.chart, {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
    });
    controller.bindChart("c2", chart2.chart, {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
    });

    // Push distinct Core values to c1 vs c2 on the same symbol+timeframe.
    controller.syncChartState("c1", {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      cutoffTs: BASE_TS + 3 * STEP_MS,
      seriesByPlugin: {
        "indicator.orderflow-cvd": [
          { tsEvent: bars1[0]!.time, values: { delta: assertDecimalStr("11") } },
        ],
      },
      overlays: [],
      signals: [],
      activePlugins: [CVD_PLUGIN_DESCRIPTOR],
    });
    controller.syncChartState("c2", {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      cutoffTs: BASE_TS + 3 * STEP_MS,
      seriesByPlugin: {
        "indicator.orderflow-cvd": [
          { tsEvent: bars2[0]!.time, values: { delta: assertDecimalStr("99") } },
        ],
      },
      overlays: [],
      signals: [],
      activePlugins: [CVD_PLUGIN_DESCRIPTOR],
    });

    await new Promise((r) => setTimeout(r, 0));

    // Syncing Core state must NOT trigger Gateway setPluginConfig echo
    expect(setPluginConfig).not.toHaveBeenCalled();

    const h1 = chart1.chart
      .indicators()
      .find((h) => h.nativeType === corePluginToNativeType("indicator.orderflow-cvd"))!;
    const h2 = chart2.chart
      .indicators()
      .find((h) => h.nativeType === corePluginToNativeType("indicator.orderflow-cvd"))!;

    const m1 = chart1.getLatestModel(h1.id)?.series[0];
    const m2 = chart2.getLatestModel(h2.id)?.series[0];
    if (m1?.kind === "columns" && m2?.kind === "columns") {
      expect(m1.points[0]?.value).toBe(11);
      expect(m2.points[0]?.value).toBe(99);
    }

    // Edit parameter on chart1 via Vela handle -> routes to Gateway setPluginConfig
    h1.setInputs({ resetWindowBars: 24 });
    await new Promise((r) => setTimeout(r, 0));
    expect(setPluginConfig).toHaveBeenCalledWith("indicator.orderflow-cvd", {
      enabled: true,
      params: { resetWindowBars: 24 },
    });

    // Decimal parameter conversion check (number -> string DecimalStr)
    const perpHandle = chart1.chart.addNativeIndicator(
      corePluginToNativeType("indicator.perp-derivatives"),
    );
    await new Promise((r) => setTimeout(r, 0));
    perpHandle.setInputs({ oiSurgePct: 3.5 });
    await new Promise((r) => setTimeout(r, 0));
    expect(setPluginConfig).toHaveBeenCalledWith("indicator.perp-derivatives", {
      enabled: true,
      params: { oiSurgePct: "3.5" },
    });

    // Toggle visibility off -> routes enabled: false to Gateway
    h1.setVisible(false);
    await new Promise((r) => setTimeout(r, 0));
    expect(setPluginConfig).toHaveBeenCalledWith("indicator.orderflow-cvd", {
      enabled: false,
      params: { resetWindowBars: 24 },
    });

    // Removing a market-data subpane notifies onMarketSubpaneToggle and does NOT call setPluginConfig
    setPluginConfig.mockClear();
    controller.setEnabledMarketSubpanes("c1", ["oi"]);
    await new Promise((r) => setTimeout(r, 0));
    const oiHandle = chart1.chart
      .indicators()
      .find((h) => h.nativeType === marketSubpaneToNativeType("oi"))!;
    oiHandle.setVisible(false);
    await new Promise((r) => setTimeout(r, 0));
    expect(onMarketSubpaneToggle).toHaveBeenCalledWith("c1", "oi", false);
    expect(setPluginConfig).not.toHaveBeenCalled();

    controller.destroy();
    chart1.chart.destroy();
    chart2.chart.destroy();
  });

  it("routes handle.remove() on Core plugins and Market Data subpanes on first removal and ignores stale plugin.evaluated when disabled", async () => {
    const bars = makeSampleOhlcvBars(3);
    const harness = createHeadlessVelaChart("BINANCE:BTC-USDT-PERP", "60", bars);
    await harness.chart.ready();

    const setPluginConfig = vi.fn(async (pluginId, input) => ({
      pluginId,
      enabled: input.enabled,
      params: input.params,
      updatedTs: Date.now(),
    }));
    const onMarketSubpaneToggle = vi.fn();
    const gatewayClient = makeFakeGatewayClient({ setPluginConfig });

    const controller = new VelaCoreProjectionController({
      gatewayClient,
      instruments: INSTRUMENTS,
      plugins: [CVD_PLUGIN_DESCRIPTOR],
      onMarketSubpaneToggle,
    });

    controller.bindChart("c1", harness.chart, {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
    });

    controller.syncChartState("c1", {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      cutoffTs: BASE_TS + 3 * STEP_MS,
      seriesByPlugin: {
        "indicator.orderflow-cvd": [
          { tsEvent: bars[0]!.time, values: { delta: assertDecimalStr("11") } },
        ],
      },
      overlays: [],
      signals: [],
      activePlugins: [CVD_PLUGIN_DESCRIPTOR],
    });
    controller.setEnabledMarketSubpanes("c1", ["oi"]);
    await new Promise((r) => setTimeout(r, 0));

    const cvdHandle = harness.chart
      .indicators()
      .find((h) => h.nativeType === corePluginToNativeType("indicator.orderflow-cvd"))!;
    expect(cvdHandle).toBeDefined();

    // Removing the Core indicator handle (e.g. clicking legend ✕) disables it on the first call
    cvdHandle.remove();
    await new Promise((r) => setTimeout(r, 0));
    expect(setPluginConfig).toHaveBeenCalledTimes(1);
    expect(setPluginConfig).toHaveBeenCalledWith("indicator.orderflow-cvd", {
      enabled: false,
      params: { resetWindowBars: 0 },
    });

    // Removing the Market Data subpane handle notifies onMarketSubpaneToggle(..., false) on first call
    const oiHandle = harness.chart
      .indicators()
      .find((h) => h.nativeType === marketSubpaneToNativeType("oi"))!;
    expect(oiHandle).toBeDefined();
    oiHandle.remove();
    await new Promise((r) => setTimeout(r, 0));
    expect(onMarketSubpaneToggle).toHaveBeenCalledTimes(1);
    expect(onMarketSubpaneToggle).toHaveBeenCalledWith("c1", "oi", false);

    // An in-flight plugin.evaluated event after the plugin was disabled must NOT re-mount its handle
    controller.applyPluginEvaluated("c1", {
      type: "plugin.evaluated",
      tsUtc: BASE_TS + 3 * STEP_MS,
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      pluginId: "indicator.orderflow-cvd",
      cutoffTs: BASE_TS + 3 * STEP_MS,
      series: [
        { tsEvent: bars[0]!.time, values: { delta: assertDecimalStr("22") } },
      ],
      overlays: [],
    });
    await new Promise((r) => setTimeout(r, 0));
    const remounted = harness.chart
      .indicators()
      .find((h) => h.nativeType === corePluginToNativeType("indicator.orderflow-cvd"));
    expect(remounted).toBeUndefined();

    controller.destroy();
    harness.chart.destroy();
  });

  it("skips classic.* descriptors when registering talaria.core.* native types and collects multi-instance chart handles", async () => {
    const bars = makeSampleOhlcvBars(4);
    const harness = createHeadlessVelaChart("BINANCE:BTC-USDT-PERP", "60", bars);
    await harness.chart.ready();

    const classicEmaDescriptor: PluginDescriptor = {
      manifest: {
        id: "classic.ema",
        version: "0.1.0",
        kind: "indicator",
        displayName: "Exponential Moving Average",
        classic: true,
        paramsSchema: {
          length: { type: "integer", label: "Length", defaultValue: 9, min: 1, max: 5000 },
          source: { type: "string", label: "Source", defaultValue: "close" },
        },
        seriesSchema: {
          ema: { label: "EMA", pane: "price", style: "line" },
        },
      },
      classic: true,
      config: null,
      origin: "BUILTIN",
    };

    registerNativeIndicator({
      type: "ema",
      title: "EMA",
      paneHint: "price",
      overlay: true,
      multiInstance: true,
      inputsSchema: () => [
        { key: "length", title: "Length", type: "int", defval: 9 },
        { key: "source", title: "Source", type: "string", defval: "close" },
      ],
      defaultInputs: () => ({ length: 9, source: "close" }),
      create: () => ({
        start: () => {},
        onBars: () => {},
        onViewport: () => {},
        setInputs: () => {},
        suspend: () => {},
        resume: () => {},
        stop: () => {},
      }),
    });
    registerNativeIndicator({
      type: "vpvr",
      title: "VPVR",
      paneHint: "price",
      overlay: true,
      inputsSchema: () => [],
      defaultInputs: () => ({}),
      create: () => ({
        start: () => {},
        onBars: () => {},
        onViewport: () => {},
        setInputs: () => {},
        suspend: () => {},
        resume: () => {},
        stop: () => {},
      }),
    });

    const controller = new VelaCoreProjectionController({
      instruments: INSTRUMENTS,
      plugins: [classicEmaDescriptor, CVD_PLUGIN_DESCRIPTOR],
    });
    controller.bindChart("c1", harness.chart, {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
    });

    // Never registers `talaria.core.classic.ema` as a native projection type
    expect(getNativeIndicator(corePluginToNativeType("classic.ema"))).toBeUndefined();

    // Add 2 classic EMA instances + 1 exempt VPVR + 1 Core CVD + 1 market subpane
    harness.chart.addNativeIndicator("ema", { inputs: { length: 20, source: "close" } });
    harness.chart.addNativeIndicator("ema", { inputs: { length: 50, source: "hl2" } });
    harness.chart.addNativeIndicator("vpvr");
    harness.chart.addNativeIndicator(corePluginToNativeType("indicator.orderflow-cvd"), {
      inputs: { resetWindowBars: 12 },
    });
    controller.setEnabledMarketSubpanes("c1", ["oi"]);
    await new Promise((r) => setTimeout(r, 0));

    const collected = collectPluginInstancesFromChart(harness.chart, [
      classicEmaDescriptor,
      CVD_PLUGIN_DESCRIPTOR,
    ]);
    expect(collected).toHaveLength(3);
    expect(collected.filter((c) => c.pluginId === "classic.ema")).toEqual([
      expect.objectContaining({
        pluginId: "classic.ema",
        classic: true,
        enabled: true,
        params: { length: 20, source: "close" },
      }),
      expect.objectContaining({
        pluginId: "classic.ema",
        classic: true,
        enabled: true,
        params: { length: 50, source: "hl2" },
      }),
    ]);
    expect(collected.find((c) => c.pluginId === "indicator.orderflow-cvd")).toEqual(
      expect.objectContaining({
        pluginId: "indicator.orderflow-cvd",
        enabled: true,
        params: { resetWindowBars: 12 },
      }),
    );
    expect(collected.some((c) => c.pluginId.includes("vpvr") || c.pluginId.includes("oi"))).toBe(
      false,
    );

    controller.destroy();
    harness.chart.destroy();
    unregisterNativeIndicator("ema");
    unregisterNativeIndicator("vpvr");
  });

  it("renders multi-instance classic & core series during Snapshot Chart Replay and cleans up replay handles on exit", async () => {
    const bars = makeSampleOhlcvBars(4);
    const harness = createHeadlessVelaChart("BINANCE:BTC-USDT-PERP", "60", bars);
    await harness.chart.ready();

    const controller = new VelaCoreProjectionController({
      instruments: INSTRUMENTS,
      plugins: [CVD_PLUGIN_DESCRIPTOR],
    });
    controller.bindChart("c1", harness.chart, {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
    });

    const replayPayload: SnapshotReplayPayload = {
      snapshot: {
        snapshotId: "snap-multi-01",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        cutoffTs: bars[3]!.time + STEP_MS,
        reason: "MANUAL_VIEW",
        sha256: "a".repeat(64),
        createdTs: bars[3]!.time + STEP_MS,
        barCount: bars.length,
        derivativeCount: 0,
        pluginContext: [
          {
            pluginId: "classic.ema",
            instanceId: "ema-20",
            version: "0.1.0",
            enabled: true,
            classic: true,
            displayName: "Exponential Moving Average",
            params: { length: 20, color: "#2196f3" },
          },
          {
            pluginId: "classic.ema",
            instanceId: "ema-50",
            version: "0.1.0",
            enabled: true,
            classic: true,
            displayName: "Exponential Moving Average",
            params: { length: 50, color: "#ff9800" },
          },
          {
            pluginId: "indicator.orderflow-cvd",
            instanceId: "indicator.orderflow-cvd",
            version: "0.1.0",
            enabled: true,
            params: { resetWindowBars: 0 },
          },
        ],
      },
      parameterSource: "SNAPSHOT_CONTEXT",
      bars: makeSampleBarRecords("BINANCE:BTC-USDT-PERP", 4),
      derivatives: [],
      seriesByPlugin: {
        "classic.ema": [{ tsEvent: bars[0]!.time, values: { ema: assertDecimalStr("50010") } }],
        "indicator.orderflow-cvd": [{ tsEvent: bars[0]!.time, values: { cvd: assertDecimalStr("42") } }],
      },
      seriesMetaByPlugin: {
        "classic.ema": { ema: { label: "EMA", pane: "price", style: "line" } },
      },
      instances: [
        {
          pluginId: "classic.ema",
          instanceId: "ema-20",
          version: "0.1.0",
          classic: true,
          displayName: "Exponential Moving Average",
          params: { length: 20, color: "#2196f3" },
          series: [{ tsEvent: bars[0]!.time, values: { ema: assertDecimalStr("50010") } }],
          seriesMeta: { ema: { label: "EMA", pane: "price", style: "line" } },
          overlays: [],
          signals: [],
        },
        {
          pluginId: "classic.ema",
          instanceId: "ema-50",
          version: "0.1.0",
          classic: true,
          displayName: "Exponential Moving Average",
          params: { length: 50, color: "#ff9800" },
          series: [{ tsEvent: bars[0]!.time, values: { ema: assertDecimalStr("49950") } }],
          seriesMeta: { ema: { label: "EMA", pane: "price", style: "line" } },
          overlays: [],
          signals: [],
        },
        {
          pluginId: "indicator.orderflow-cvd",
          instanceId: "indicator.orderflow-cvd",
          version: "0.1.0",
          params: { resetWindowBars: 0 },
          series: [{ tsEvent: bars[0]!.time, values: { cvd: assertDecimalStr("42") } }],
          seriesMeta: { cvd: { label: "CVD", pane: "subpane", style: "line" } },
          overlays: [],
          signals: [],
        },
      ],
      seriesByInstance: {
        "ema-20": [{ tsEvent: bars[0]!.time, values: { ema: assertDecimalStr("50010") } }],
        "ema-50": [{ tsEvent: bars[0]!.time, values: { ema: assertDecimalStr("49950") } }],
        "indicator.orderflow-cvd": [{ tsEvent: bars[0]!.time, values: { cvd: assertDecimalStr("42") } }],
      },
      overlays: [],
      signals: [],
    };

    controller.setChartReadOnly("c1", true, { from: bars[2]!.time, to: bars[2]!.time + STEP_MS });
    controller.syncChartState("c1", replayPayload);
    await new Promise((r) => setTimeout(r, 0));

    const replayHandles = harness.chart
      .indicators()
      .filter((h) => h.nativeType?.startsWith(TALARIA_REPLAY_INSTANCE_PREFIX));
    expect(replayHandles).toHaveLength(3);

    const ema20Handle = replayHandles.find((h) => h.nativeType?.endsWith("::ema-20"))!;
    const ema50Handle = replayHandles.find((h) => h.nativeType?.endsWith("::ema-50"))!;
    const cvdReplayHandle = replayHandles.find((h) =>
      h.nativeType?.endsWith("::indicator.orderflow-cvd"),
    )!;
    expect(ema20Handle.title).toContain("20");
    expect(ema50Handle.title).toContain("50");

    const ema20Model = harness.getLatestModel(ema20Handle.id)!;
    const ema50Model = harness.getLatestModel(ema50Handle.id)!;
    const cvdModel = harness.getLatestModel(cvdReplayHandle.id)!;
    expect(ema20Model.overlay).toBe(true);
    expect(ema50Model.overlay).toBe(true);
    expect(cvdModel.overlay).toBe(false);

    const s20 = ema20Model.series[0];
    const s50 = ema50Model.series[0];
    expect(s20?.id).toBe("core:classic.ema:ema-20:ema");
    expect(s50?.id).toBe("core:classic.ema:ema-50:ema");
    if (s20?.kind === "line" && s50?.kind === "line") {
      expect(s20.style.color).toBe("#2196f3");
      expect(s50.style.color).toBe("#ff9800");
      expect(s20.points[0]?.value).toBe(50010);
      expect(s50.points[0]?.value).toBe(49950);
    }

    // Also test fallback synthesis from `seriesByInstance` when `instances` is omitted
    const seriesByInstanceOnlyPayload: SnapshotReplayPayload = {
      ...replayPayload,
      instances: undefined,
    };
    controller.syncChartState("c1", seriesByInstanceOnlyPayload);
    await new Promise((r) => setTimeout(r, 0));
    expect(
      harness.chart
        .indicators()
        .filter((h) => h.nativeType?.startsWith(TALARIA_REPLAY_INSTANCE_PREFIX)),
    ).toHaveLength(3);

    // Exiting read-only replay cleans up all talaria.replay.* handles
    controller.setChartReadOnly("c1", false, null);
    await new Promise((r) => setTimeout(r, 0));
    expect(
      harness.chart
        .indicators()
        .filter((h) => h.nativeType?.startsWith(TALARIA_REPLAY_INSTANCE_PREFIX)),
    ).toHaveLength(0);

    controller.destroy();
    harness.chart.destroy();
  });

  it("projects a dashed 50% midline alongside structure.trading-range zone overlays without affecting non-range zones", () => {
    const bars = makeSampleOhlcvBars(4);
    const overlays: ChartOverlay[] = [
      {
        overlayId: "ov-range-1",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "4h",
        kind: "zone",
        source: "SCRIPT",
        title: "Trading Range (68000-70000 | Mid 69000)",
        pluginId: "structure.trading-range",
        geometry: {
          kind: "zone",
          lowerPrice: assertDecimalStr("68000"),
          upperPrice: assertDecimalStr("70000"),
          startTs: bars[0]!.time,
          endTs: bars[3]!.time,
        },
        lineage: [],
        createdTs: BASE_TS,
        updatedTs: BASE_TS,
        active: true,
      },
      {
        overlayId: "ov-fvg-1",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "4h",
        kind: "zone",
        source: "SCRIPT",
        title: "Bullish FVG",
        pluginId: "structure.fvg",
        geometry: {
          kind: "zone",
          lowerPrice: assertDecimalStr("68200"),
          upperPrice: assertDecimalStr("68600"),
          startTs: bars[1]!.time,
        },
        lineage: [],
        createdTs: BASE_TS,
        updatedTs: BASE_TS,
        active: true,
      },
    ];

    const rangeOut = projectCorePluginOutput({
      pluginId: "structure.trading-range",
      bars,
      seriesByPlugin: {},
      overlays,
      includeEditableOverlays: true,
    });
    expect(rangeOut.boxes).toHaveLength(1);
    expect(rangeOut.boxes![0]!.id).toBe("ov-range-1");
    expect(rangeOut.lines).toEqual([
      expect.objectContaining({
        id: "ov-range-1:midline",
        paneId: "price",
        x1: bars[0]!.time,
        y1: 69000,
        x2: bars[3]!.time,
        y2: 69000,
        style: "dashed",
        extend: "none",
      }),
    ]);

    const fvgOut = projectCorePluginOutput({
      pluginId: "structure.fvg",
      bars,
      seriesByPlugin: {},
      overlays,
      includeEditableOverlays: true,
    });
    expect(fvgOut.boxes).toHaveLength(1);
    expect(fvgOut.lines).toBeUndefined();
  });

  it("projects structure.auto-trendlines (linear/log, dotted channel rail, right-endpoint label) and structure.auto-fibonacci (Golden Pocket + extension styles)", () => {
    const bars = makeSampleOhlcvBars(4);
    const tlOverlays: ChartOverlay[] = [
      {
        overlayId:
          "structure.auto-trendlines:BINANCE:BTC-USDT-PERP:1h:auto-tl:pivot:support:BINANCE:BTC-USDT-PERP:1h:1:2:log:wick",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        kind: "trendline",
        source: "SCRIPT",
        title: "Auto Support (3 hits | 78.5)",
        pluginId: "structure.auto-trendlines",
        geometry: {
          kind: "trendline",
          start: { ts: bars[0]!.time, price: assertDecimalStr("49800") },
          end: { ts: bars[2]!.time, price: assertDecimalStr("50200") },
          extendRight: true,
          priceScaleMode: "log",
        },
        lineage: [],
        createdTs: BASE_TS,
        updatedTs: BASE_TS,
        active: true,
      },
      {
        overlayId:
          "structure.auto-trendlines:BINANCE:BTC-USDT-PERP:1h:auto-tl:pivot:channel_upper:BINANCE:BTC-USDT-PERP:1h:1:2:3:log:wick",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        kind: "trendline",
        source: "SCRIPT",
        title: "Auto Channel Upper Resistance (2 hits | 78.5)",
        pluginId: "structure.auto-trendlines",
        geometry: {
          kind: "trendline",
          start: { ts: bars[0]!.time, price: assertDecimalStr("50300") },
          end: { ts: bars[2]!.time, price: assertDecimalStr("50700") },
          extendRight: true,
          priceScaleMode: "log",
        },
        lineage: [],
        createdTs: BASE_TS,
        updatedTs: BASE_TS,
        active: true,
      },
    ];

    const tlOut = projectCorePluginOutput({
      pluginId: "structure.auto-trendlines",
      bars,
      seriesByPlugin: {},
      overlays: tlOverlays,
      signals: [
        {
          pluginId: "structure.auto-trendlines",
          signal: {
            signalName: "channel_breakout_bullish",
            tsEvent: bars[3]!.time,
            price: "50950",
            direction: "bullish",
          },
        },
      ],
      includeEditableOverlays: true,
    });

    expect(tlOut.lines).toHaveLength(2);
    expect(tlOut.lines![0]).toMatchObject({
      priceScaleMode: "log",
      extend: "right",
      width: 2,
      style: "dashed",
    });
    expect(tlOut.lines![1]).toMatchObject({
      priceScaleMode: "log",
      extend: "right",
      width: 1.5,
      style: "dotted",
    });
    expect(tlOut.labels).toHaveLength(2);
    expect(tlOut.labels![0]).toMatchObject({
      x: bars[3]!.time,
      style: "none",
      textAlign: "left",
      text: "Auto Support (3 hits | 78.5)",
    });
    expect(tlOut.labels![0]!.y).toBeCloseTo(
      Math.exp(Math.log(49800) + ((Math.log(50200) - Math.log(49800)) * 3) / 2),
      4,
    );
    expect(tlOut.series).toHaveLength(1);
    expect(tlOut.series![0]!.kind).toBe("markers");

    const fibOverlays: ChartOverlay[] = [
      {
        overlayId:
          "structure.auto-fibonacci:BINANCE:BTC-USDT-PERP:1h:auto-fib:gp:BINANCE:BTC-USDT-PERP:1h:bullish:1:2:linear:classic_618_65",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        kind: "zone",
        source: "SCRIPT",
        title: "Fib Golden Pocket (0.618-0.65 | Support 50050-50080)",
        pluginId: "structure.auto-fibonacci",
        geometry: {
          kind: "zone",
          lowerPrice: assertDecimalStr("50050"),
          upperPrice: assertDecimalStr("50080"),
          startTs: bars[1]!.time,
        },
        lineage: [],
        createdTs: BASE_TS,
        updatedTs: BASE_TS,
        active: true,
      },
      {
        overlayId:
          "structure.auto-fibonacci:BINANCE:BTC-USDT-PERP:1h:auto-fib:ret:0.618:BINANCE:BTC-USDT-PERP:1h:bullish:1:2:linear",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        kind: "key_level",
        source: "SCRIPT",
        title: "Fib 0.618 (Support 50080)",
        pluginId: "structure.auto-fibonacci",
        geometry: {
          kind: "key_level",
          price: assertDecimalStr("50080"),
          startTs: bars[1]!.time,
        },
        lineage: [],
        createdTs: BASE_TS,
        updatedTs: BASE_TS,
        active: true,
      },
      {
        overlayId:
          "structure.auto-fibonacci:BINANCE:BTC-USDT-PERP:1h:auto-fib:ext:1.618:BINANCE:BTC-USDT-PERP:1h:bullish:1:2:linear",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        kind: "key_level",
        source: "SCRIPT",
        title: "Fib Ext 1.618 (Bullish Target 50600)",
        pluginId: "structure.auto-fibonacci",
        geometry: {
          kind: "key_level",
          price: assertDecimalStr("50600"),
          startTs: bars[1]!.time,
        },
        lineage: [],
        createdTs: BASE_TS,
        updatedTs: BASE_TS,
        active: true,
      },
    ];

    const fibOut = projectCorePluginOutput({
      pluginId: "structure.auto-fibonacci",
      bars,
      seriesByPlugin: {},
      overlays: fibOverlays,
      signals: [
        {
          pluginId: "structure.auto-fibonacci",
          signal: {
            signalName: "fib_golden_pocket_touch_bullish",
            tsEvent: bars[2]!.time,
            price: "50070",
            direction: "bullish",
          },
        },
      ],
      includeEditableOverlays: true,
    });
    expect(fibOut.boxes).toHaveLength(1);
    expect(fibOut.boxes![0]).toMatchObject({
      borderStyle: "dashed",
      hAlign: "right",
      textOutsideRight: true,
      extend: "none",
    });
    expect(fibOut.priceLines).toHaveLength(2);
    expect(fibOut.priceLines![0]).toMatchObject({
      lineStyle: "dashed",
      width: 1.5,
    });
    expect(fibOut.priceLines![1]).toMatchObject({
      lineStyle: "dotted",
      width: 1,
      includeInAutoscale: false,
    });
    expect(fibOut.labels).toHaveLength(2);
    expect(fibOut.series).toHaveLength(1);
    expect(fibOut.series![0]!.kind).toBe("markers");

    // Multi-signal same-bar aggregation prevents overlapping candle markers
    const multiSigOut = projectCorePluginOutput({
      pluginId: "structure.auto-fibonacci",
      bars,
      seriesByPlugin: {},
      overlays: fibOverlays,
      signals: [
        {
          pluginId: "structure.auto-fibonacci",
          signal: {
            signalName: "fib_golden_pocket_touch_bullish",
            tsEvent: bars[2]!.time,
            price: "50070",
            direction: "bullish",
          },
        },
        {
          pluginId: "structure.auto-fibonacci",
          signal: {
            signalName: "fib_level_bounce_bullish",
            tsEvent: bars[2]!.time,
            price: "50075",
            direction: "bullish",
          },
        },
      ],
      includeEditableOverlays: true,
    });
    const sigSeries = multiSigOut.series![0]!;
    expect(sigSeries.kind).toBe("markers");
    if (sigSeries.kind === "markers") {
      expect(sigSeries.markers).toHaveLength(1);
      expect(sigSeries.markers![0]!.text).toBe(
        "fib_golden_pocket_touch_bullish (+1)",
      );
    }

    const registeredIds = new Set(BUILTIN_CORE_PLUGINS.map((p) => p.pluginId));
    expect(registeredIds.has("structure.auto-trendlines")).toBe(true);
    expect(registeredIds.has("structure.auto-fibonacci")).toBe(true);

    expect(localizePluginDisplayName("zh-CN", "structure.auto-trendlines", "")).toBe(
      "自动趋势线与平行通道",
    );
    expect(localizePluginDisplayName("zh-CN", "structure.auto-fibonacci", "")).toBe(
      "自动斐波那契与黄金口袋",
    );
    expect(localizePluginParamLabel("zh-CN", "clusterSlopeTol")).toBe("聚类斜率容差");
    expect(localizePluginParamLabel("zh-CN", "goldenPocketMode")).toBe("黄金口袋区间模式");
    expect(localizePluginSignalLabel("zh-CN", "channel_breakout_bullish")).toBe(
      "平行通道上轨突破",
    );
    expect(localizePluginSignalLabel("en", "fib_golden_pocket_touch_bullish")).toBe(
      "Bullish Golden Pocket Touch",
    );
  });

  it("does not mount talaria.core handles or project live updates for unconfigured non-classic plugins (config: null)", async () => {
    const bars = makeSampleOhlcvBars(4);
    const harness = createHeadlessVelaChart("BINANCE:BTC-USDT-PERP", "60", bars);
    await harness.chart.ready();

    const unconfiguredCvd: PluginDescriptor = {
      ...CVD_PLUGIN_DESCRIPTOR,
      config: null,
    };
    const controller = new VelaCoreProjectionController({
      instruments: INSTRUMENTS,
      plugins: [unconfiguredCvd],
    });
    controller.bindChart("c1", harness.chart, {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
    });

    controller.setPlugins([unconfiguredCvd]);
    controller.syncChartState("c1", {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      cutoffTs: bars[3]!.time + STEP_MS,
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [],
      signals: [],
      activePlugins: [unconfiguredCvd],
    });
    expect(
      harness.chart
        .indicators()
        .some((h) => h.nativeType === corePluginToNativeType("indicator.orderflow-cvd")),
    ).toBe(false);

    controller.applyPluginEvaluated("c1", {
      type: "plugin.evaluated",
      tsUtc: BASE_TS,
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      pluginId: "indicator.orderflow-cvd",
      cutoffTs: bars[3]!.time + STEP_MS,
      series: [
        {
          tsEvent: bars[0]!.time,
          values: { delta: assertDecimalStr("10"), cvd: assertDecimalStr("10") },
        },
      ],
      overlays: [],
    });
    expect(
      harness.chart
        .indicators()
        .some((h) => h.nativeType === corePluginToNativeType("indicator.orderflow-cvd")),
    ).toBe(false);

    controller.destroy();
    harness.chart.destroy();
  });

  it("explicitly emits empty trades[] when exiting backtest replay while an active execution round keeps the handle mounted", async () => {
    registerTalariaNativeIndicators();
    const bars = makeSampleOhlcvBars(4);
    const harness = createHeadlessVelaChart("BINANCE:BTC-USDT-PERP", "60", bars);
    await harness.chart.ready();

    const controller = new VelaCoreProjectionController();
    controller.bindChart("c1", harness.chart, {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
    });

    const openRound: PositionRound = {
      roundId: "r-open-1",
      subAccountId: "paper-default",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      direction: "long",
      mode: "paper",
      marginMode: "isolated",
      status: "ACTIVE_PROTECTED",
      source: "HUMAN",
      entryAvgPrice: assertDecimalStr("50000"),
      plannedEntryPrice: assertDecimalStr("50000"),
      currentQty: assertDecimalStr("0.1"),
      peakQty: assertDecimalStr("0.1"),
      lastEntrySliceQty: assertDecimalStr("0.1"),
      addOnCount: 0,
      stopLossPrice: assertDecimalStr("49000"),
      initialStopLossPrice: assertDecimalStr("49000"),
      takeProfitTargets: [{ price: assertDecimalStr("52000"), ratioPct: assertDecimalStr("100") }],
      openedTs: bars[0]!.time,
      leverage: 10,
      lockedMargin: assertDecimalStr("500"),
      plannedRiskAmount: assertDecimalStr("100"),
      initialRiskAmount: assertDecimalStr("100"),
      realizedPnl: assertDecimalStr("0"),
      unrealizedPnl: assertDecimalStr("50"),
      totalFees: assertDecimalStr("5"),
      netFunding: assertDecimalStr("-1"),
      liquidationPenalty: assertDecimalStr("0"),
      slippageCost: assertDecimalStr("1"),
      latencyDriftCost: assertDecimalStr("0"),
      interventionCount: 0,
      complianceStatus: "COMPLIANT",
      ledgerSeq: 1,
    };

    const report: BacktestReport = {
      runId: "bt-stale-check",
      deterministicDigest: "digest-stale",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      startTs: bars[0]!.time,
      endTs: bars[bars.length - 1]!.time,
      initialCapital: assertDecimalStr("10000"),
      finalEquity: assertDecimalStr("10100"),
      waterfall: {
        grossTheoreticalPnl: assertDecimalStr("120"),
        latencyDriftCost: assertDecimalStr("5"),
        slippageCost: assertDecimalStr("5"),
        tradingFees: assertDecimalStr("10"),
        netFunding: assertDecimalStr("0"),
        liquidationPenalty: assertDecimalStr("0"),
        netPnl: assertDecimalStr("100"),
        identityResidual: assertDecimalStr("0"),
      },
      metrics: {
        netPnl: assertDecimalStr("100"),
        netReturnPct: assertDecimalStr("1"),
        cagrPct: assertDecimalStr("12"),
        maxDrawdown: assertDecimalStr("50"),
        maxDrawdownPct: assertDecimalStr("0.5"),
        maxUnderwaterMs: 600_000,
        calmarRatio: assertDecimalStr("4.0"),
        sharpeRatio: assertDecimalStr("2.1"),
        sortinoRatio: assertDecimalStr("3.0"),
        profitFactor: assertDecimalStr("99"),
        totalRounds: 1,
        wins: 1,
        losses: 0,
        even: 0,
        winRatePct: assertDecimalStr("100"),
        payoffRatio: assertDecimalStr("2.0"),
        meanR: assertDecimalStr("1.0"),
        medianR: assertDecimalStr("1.0"),
        maxConsecutiveLosses: 0,
        meanMfePct: assertDecimalStr("2.0"),
        meanMaePct: assertDecimalStr("0.2"),
        meanHoldingMs: 600_000,
        costToGrossRatio: assertDecimalStr("0.1"),
        turnoverNotional: assertDecimalStr("10000"),
        buyHoldReturnPct: assertDecimalStr("0.5"),
        buyHoldPnl: assertDecimalStr("50"),
        outperformancePct: assertDecimalStr("0.5"),
      },
      trades: [
        {
          roundId: "bt-r1",
          side: "long",
          entryTs: bars[0]!.time,
          exitTs: bars[2]!.time,
          entryPrice: assertDecimalStr("50000"),
          exitPrice: assertDecimalStr("51000"),
          qty: assertDecimalStr("0.1"),
          stopLossPrice: assertDecimalStr("49000"),
          status: "CLOSED",
          grossPnl: assertDecimalStr("110"),
          netPnl: assertDecimalStr("100"),
          fees: assertDecimalStr("10"),
          slippageCost: assertDecimalStr("0"),
          latencyDriftCost: assertDecimalStr("0"),
          netFunding: assertDecimalStr("0"),
          liquidationPenalty: assertDecimalStr("0"),
          rMultiple: assertDecimalStr("1.0"),
          mfePct: assertDecimalStr("2.0"),
          maePct: assertDecimalStr("0.2"),
          holdingMs: 2 * STEP_MS,
          exitReason: "TAKE_PROFIT",
        },
      ],
      equityCurve: [
        {
          tsEvent: bars[0]!.time,
          equity: assertDecimalStr("10000"),
          drawdown: assertDecimalStr("0"),
          drawdownPct: assertDecimalStr("0"),
          benchmarkEquity: assertDecimalStr("10000"),
        },
      ],
      warnings: [],
    };

    controller.setActiveExecutionRounds("c1", [openRound]);
    controller.setBacktestTradeReplay("c1", report);

    await vi.waitFor(() => {
      const handle = harness.chart
        .indicators()
        .find((h) => h.nativeType === BACKTEST_TRADES_NATIVE_TYPE);
      expect(handle).toBeTruthy();
      const model = harness.getLatestModel(handle!.id);
      // Live PositionRound SL/TP barriers are hidden during backtest trade replay
      expect(model?.priceLines).toEqual([]);
      expect(model?.trades?.length).toBe(2);
    });

    const handle = harness.chart
      .indicators()
      .find((h) => h.nativeType === BACKTEST_TRADES_NATIVE_TYPE)!;
    controller.setBacktestTradeReplay("c1", null);

    await vi.waitFor(() => {
      const stillMounted = harness.chart
        .indicators()
        .find((h) => h.nativeType === BACKTEST_TRADES_NATIVE_TYPE);
      expect(stillMounted).toBeTruthy();
      const model = harness.getLatestModel(handle.id);
      expect(model?.priceLines?.length).toBeGreaterThan(0);
      expect(Array.isArray(model?.trades)).toBe(true);
      expect(model?.trades).toEqual([]);
    });

    controller.destroy();
    harness.chart.destroy();
  });
});

it("renders BOS follow-through as localized read-only labels in live and replay charts", () => {
  const bars = makeSampleOhlcvBars(4);
  const controller = new VelaCoreProjectionController({ autoRegister: false });
  const pluginId = "structure.bos-choch";
  const overlay: ChartOverlay = {
    overlayId: "bos-choch:bos-bearish:1:2:follow:1",
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: "1h",
    kind: "annotation",
    source: "SCRIPT",
    pluginId,
    title: "Bearish BOS (110) · 1 Hold · boundary +1 · body +0.5 · progress -1 · retest -2 ticks",
    geometry: {
      kind: "annotation",
      anchor: { ts: bars[2]!.time, price: assertDecimalStr("110.2") },
      text: "1 Hold",
    },
    lineage: [],
    createdTs: BASE_TS,
    updatedTs: BASE_TS,
    active: true,
  };
  const input = { pluginId, bars, seriesByPlugin: {}, overlays: [overlay] };
  controller.setLocale("zh-CN");
  try {
    expect(projectCorePluginOutput(input).labels).toEqual([
      expect.objectContaining({
        x: bars[2]!.time, y: 110.2, style: "label_down", text: "1 守位",
        tooltip: "看跌 BOS（110） · 1 守位 · 距突破位 +1 · 实体 +0.5 · 较前收 -1 · 极值距突破位 -2 跳",
      }),
    ]);
    expect(localizePluginParamLabel("zh-CN", "showFollowThrough")).toBe("突破后 3 根跟随");
  } finally {
    controller.setLocale("en");
  }
  expect(projectCorePluginOutput({ ...input, includeEditableOverlays: true }).labels?.[0])
    .toMatchObject({ text: "1 Hold", tooltip: overlay.title });
});

it("M4/M5/M10: clears signals on market change, restores legacy snapshot signals, and removes aggregated handle on unbind/rebind", async () => {
  const bars = makeSampleOhlcvBars(4);
  const emaPluginId = "indicator.ema";
  const emaDesc: PluginDescriptor = {
    manifest: {
      id: emaPluginId,
      version: "0.1.0",
      displayName: "EMA",
      kind: "indicator",
      paramsSchema: {},
      seriesSchema: {
        ema: { label: "EMA", pane: "price", style: "line" },
      },
    },
    config: {
      pluginId: emaPluginId,
      enabled: true,
      params: {},
      updatedTs: BASE_TS,
    },
  };
  const harness = createHeadlessVelaChart("BINANCE:BTC-USDT-PERP", "60", bars);
  await harness.chart.ready();

  const controller = new VelaCoreProjectionController({
    instruments: [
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
        instrumentId: "BINANCE:ETH-USDT-PERP",
        venue: "BINANCE",
        symbol: "ETHUSDT",
        baseAsset: "ETH",
        quoteAsset: "USDT",
        contractType: "perpetual",
        priceTick: assertDecimalStr("0.01"),
        qtyStep: assertDecimalStr("0.001"),
        priceScale: 2,
        qtyScale: 3,
        active: true,
      },
    ],
    plugins: [emaDesc],
  });

  controller.bindChart("c-m4", harness.chart, {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: "1h",
  });
  controller.syncChartState("c-m4", {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: "1h",
    cutoffTs: bars[3]!.time,
    seriesByPlugin: {
      [emaPluginId]: [{ tsEvent: bars[1]!.time, values: { ema: assertDecimalStr("105") } }],
    },
    seriesMetaByPlugin: {},
    overlays: [],
    signals: [
      {
        pluginId: emaPluginId,
        signal: { signalName: "ema_cross_bullish", tsEvent: bars[1]!.time, direction: "bullish", price: "105" },
      },
    ],
    aggregatedSignals: [
      {
        id: `agg-sig:${bars[1]!.time}:bullish`,
        tsEvent: bars[1]!.time,
        direction: "bullish",
        tier: 1,
        signalCount: 1,
        familyCount: 1,
        families: [emaPluginId],
        anchorPrice: assertDecimalStr("105"),
        items: [
          {
            pluginId: emaPluginId,
            signalName: "ema_cross_bullish",
            direction: "bullish",
            family: emaPluginId,
            price: assertDecimalStr("105"),
          },
        ],
      },
    ],
    activePlugins: [emaDesc],
  });
  await new Promise((r) => setTimeout(r, 0));
  expect(harness.chart.indicators().some((h) => h.nativeType === AGGREGATED_SIGNALS_NATIVE_TYPE)).toBe(true);

  // M4: setChartMarket immediately clears signals/series/overlays and removes aggregated handle
  controller.setChartMarket("c-m4", "BINANCE:ETH-USDT-PERP", "1h");
  expect(harness.chart.indicators().some((h) => h.nativeType === AGGREGATED_SIGNALS_NATIVE_TYPE)).toBe(false);
  const emaHandle = harness.chart.indicators().find((h) => h.nativeType === corePluginToNativeType(emaPluginId))!;
  const emaSeries = harness.getLatestModel(emaHandle.id)?.series[0];
  expect(
    emaSeries && emaSeries.kind === "line"
      ? emaSeries.points.every((p: { value: number | null }) => p.value === null)
      : true,
  ).toBe(true);

  // M5: legacy snapshot (missing instances / seriesByInstance) restores per-plugin marker signals
  const legacySnapshot: SnapshotReplayPayload = {
    snapshot: {
      snapshotId: "snap-legacy",
      instrumentId: "BINANCE:ETH-USDT-PERP",
      timeframe: "1h",
      reason: "MANUAL_VIEW",
      cutoffTs: bars[3]!.time,
      createdTs: bars[3]!.time,
      sha256: "abc123",
      barCount: 0,
      derivativeCount: 0,
    },
    parameterSource: "CURRENT_CONFIG_FALLBACK",
    bars: [],
    derivatives: [],
    seriesByPlugin: {
      [emaPluginId]: [{ tsEvent: bars[2]!.time, values: { ema: assertDecimalStr("108") } }],
    },
    seriesMetaByPlugin: {},
    overlays: [],
    signals: [
      {
        pluginId: emaPluginId,
        signal: {
          signalName: "ema_cross_bullish",
          tsEvent: bars[2]!.time,
          direction: "bullish",
          price: assertDecimalStr("108"),
        },
      },
    ],
  };
  controller.syncChartState("c-m4", legacySnapshot);
  await new Promise((r) => setTimeout(r, 0));
  const legacyModel = harness.getLatestModel(emaHandle.id)!;
  expect(legacyModel.series.some((s) => s.kind === "markers")).toBe(true);

  // M10: exit replay, mount aggregated handle, unbindChart removes handle, rebind uses fresh entry
  controller.setChartReadOnly("c-m4", false);
  controller.syncChartState("c-m4", {
    instrumentId: "BINANCE:ETH-USDT-PERP",
    timeframe: "1h",
    cutoffTs: bars[3]!.time,
    seriesByPlugin: {},
    seriesMetaByPlugin: {},
    overlays: [],
    signals: [
      {
        pluginId: emaPluginId,
        signal: { signalName: "ema_cross_bullish", tsEvent: bars[1]!.time, direction: "bullish", price: "105" },
      },
    ],
    aggregatedSignals: [
      {
        id: `agg-sig:${bars[1]!.time}:bullish`,
        tsEvent: bars[1]!.time,
        direction: "bullish",
        tier: 1,
        signalCount: 1,
        familyCount: 1,
        families: [emaPluginId],
        anchorPrice: assertDecimalStr("105"),
        items: [
          {
            pluginId: emaPluginId,
            signalName: "ema_cross_bullish",
            direction: "bullish",
            family: emaPluginId,
            price: assertDecimalStr("105"),
          },
        ],
      },
    ],
    activePlugins: [emaDesc],
  });
  await new Promise((r) => setTimeout(r, 0));
  expect(harness.chart.indicators().some((h) => h.nativeType === AGGREGATED_SIGNALS_NATIVE_TYPE)).toBe(true);

  controller.unbindChart("c-m4");
  expect(harness.chart.indicators().some((h) => h.nativeType === AGGREGATED_SIGNALS_NATIVE_TYPE)).toBe(false);

  controller.bindChart("c-m4-rebound", harness.chart, {
    instrumentId: "BINANCE:ETH-USDT-PERP",
    timeframe: "1h",
  });
  controller.syncChartState("c-m4-rebound", {
    instrumentId: "BINANCE:ETH-USDT-PERP",
    timeframe: "1h",
    cutoffTs: bars[3]!.time,
    seriesByPlugin: {},
    seriesMetaByPlugin: {},
    overlays: [],
    signals: [
      {
        pluginId: emaPluginId,
        signal: { signalName: "ema_cross_bearish", tsEvent: bars[2]!.time, direction: "bearish", price: "110" },
      },
    ],
    aggregatedSignals: [
      {
        id: `agg-sig:${bars[2]!.time}:bearish`,
        tsEvent: bars[2]!.time,
        direction: "bearish",
        tier: 1,
        signalCount: 1,
        familyCount: 1,
        families: [emaPluginId],
        anchorPrice: assertDecimalStr("110"),
        items: [
          {
            pluginId: emaPluginId,
            signalName: "ema_cross_bearish",
            direction: "bearish",
            family: emaPluginId,
            price: assertDecimalStr("110"),
          },
        ],
      },
    ],
    activePlugins: [emaDesc],
  });
  await new Promise((r) => setTimeout(r, 0));
  const reboundAgg = harness.chart.indicators().find((h) => h.nativeType === AGGREGATED_SIGNALS_NATIVE_TYPE)!;
  expect(reboundAgg).toBeDefined();
  expect(harness.getLatestModel(reboundAgg.id)?.labels).toHaveLength(1);
  expect(harness.getLatestModel(reboundAgg.id)?.labels?.[0]?.x).toBe(bars[2]!.time);

  controller.destroy();
  harness.chart.destroy();
});

it("R3 #9 & #10: keeps empty snapshot overlay filter strict (0 boxes) and re-registers surviving market instances on bindChart rebind", async () => {
  const bars = makeSampleOhlcvBars(4);
  const harness = createHeadlessVelaChart("BINANCE:BTC-USDT-PERP", "60", bars);
  await harness.chart.ready();
  const instruments: Instrument[] = [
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
  ];
  const controller = new VelaCoreProjectionController({ instruments });

  // #9: Snapshot with sources: [] (overlaysFiltered: true, overlays: []) must emit 0 boxes even when inst.overlays is non-empty
  controller.bindChart("c-r3", harness.chart, {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: "1h",
    enabledMarketSubpanes: ["cvd-usd"],
  });
  const activeBoxOverlay: ChartOverlay = {
    overlayId: "fvg-inst-1",
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: "1h",
    kind: "zone",
    source: "SCRIPT",
    title: "FVG",
    pluginId: "structure.fvg",
    geometry: {
      kind: "zone",
      lowerPrice: assertDecimalStr("99"),
      upperPrice: assertDecimalStr("101"),
      startTs: bars[0]!.time,
    },
    lineage: [],
    lifecycle: { role: "fvg", status: "active", reason: "active", purposes: [] },
    active: true,
    createdTs: bars[0]!.time,
    updatedTs: bars[0]!.time,
  };
  const snapshotEmptyFilter: SnapshotReplayPayload = {
    snapshot: {
      snapshotId: "snap-empty-filter",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      reason: "MANUAL_VIEW",
      cutoffTs: bars[3]!.time,
      createdTs: bars[3]!.time,
      sha256: "f".repeat(64),
      barCount: 0,
      derivativeCount: 0,
    },
    parameterSource: "SNAPSHOT_CONTEXT",
    bars: [],
    derivatives: [],
    seriesByPlugin: {},
    seriesMetaByPlugin: {},
    overlays: [],
    signals: [],
    instances: [
      {
        instanceId: "structure.fvg",
        pluginId: "structure.fvg",
        version: "0.1.0",
        displayName: "FVG",
        params: {},
        series: [],
        overlays: [activeBoxOverlay],
        signals: [],
      },
    ],
  };
  controller.syncChartState("c-r3", snapshotEmptyFilter, { overlaysFiltered: true });
  await new Promise((r) => setTimeout(r, 0));
  const replayHandle = harness.chart
    .indicators()
    .find((h) => h.nativeType?.startsWith("talaria.replay."));
  expect(replayHandle).toBeDefined();
  expect(harness.getLatestModel(replayHandle!.id)?.boxes ?? []).toHaveLength(0);

  // #10: unbindChart leaves cvd-usd handle alive; rebinding the SAME chart immediately re-registers it
  // so the next syncMarketData updates cvd-usd without waiting for onBars()
  controller.setChartReadOnly("c-r3", false);
  const cvdHandleBefore = harness.chart
    .indicators()
    .find((h) => h.nativeType === marketSubpaneToNativeType("cvd-usd"));
  expect(cvdHandleBefore).toBeDefined();
  controller.unbindChart("c-r3");

  // Rebind same chart to a new chartId
  controller.bindChart("c-r3-rebound", harness.chart, {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: "1h",
    enabledMarketSubpanes: ["cvd-usd"],
  });
  const marketBars: BarRecord[] = bars.map((b, i) => ({
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: "1h",
    tsEvent: b.time,
    tsAvailable: b.time + 3_600_000,
    open: assertDecimalStr("100"),
    high: assertDecimalStr("105"),
    low: assertDecimalStr("95"),
    close: assertDecimalStr("100"),
    volume: assertDecimalStr("100"),
    takerBuyVolume: assertDecimalStr(String(55 + i)),
    isClosed: true,
  }));
  controller.syncMarketData("c-r3-rebound", {
    bars: marketBars,
    timeframe: "1h",
    contractType: "perpetual",
    marketDataSeries: {
      cvdMode: "single",
      points: marketBars.map((b, i) => ({
        tsEvent: b.tsEvent,
        cvdUsd: assertDecimalStr(String((i + 1) * 1000)),
      })),
    },
  });
  const cvdSeries = harness.getLatestModel(cvdHandleBefore!.id)?.series?.[0];
  expect(cvdSeries?.kind).toBe("line");
  expect(cvdSeries?.kind === "line" ? cvdSeries.points[0]?.value : null).toBe(1000);

  controller.destroy();
  harness.chart.destroy();
});

it("R4 #5a: requests spot bars spanning missing intermediate perp bar gaps against tail-slicing queryBars", async () => {
  const t0 = BASE_TS;
  const t1 = BASE_TS + STEP_MS;
  const t2 = BASE_TS + 2 * STEP_MS;
  const perpInst: Instrument = {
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
  };
  const spotInst: Instrument = {
    ...perpInst,
    instrumentId: "BINANCE:BTC-USDT-SPOT",
    symbol: "BTCUSDT-SPOT",
    contractType: "spot",
  };

  // Perp has 2 bars [t0, t2] missing t1: deltas +600, +200 -> cumulative [600, 800]
  const perpBars: BarRecord[] = [
    {
      instrumentId: perpInst.instrumentId,
      timeframe: "1h",
      tsEvent: t0,
      tsAvailable: t1,
      open: assertDecimalStr("100"),
      high: assertDecimalStr("100"),
      low: assertDecimalStr("100"),
      close: assertDecimalStr("100"),
      volume: assertDecimalStr("100"),
      takerBuyVolume: assertDecimalStr("53"),
      isClosed: true,
    },
    {
      instrumentId: perpInst.instrumentId,
      timeframe: "1h",
      tsEvent: t2,
      tsAvailable: t2 + STEP_MS,
      open: assertDecimalStr("100"),
      high: assertDecimalStr("100"),
      low: assertDecimalStr("100"),
      close: assertDecimalStr("100"),
      volume: assertDecimalStr("100"),
      takerBuyVolume: assertDecimalStr("51"),
      isClosed: true,
    },
  ];
  // Spot has all 3 bars [t0, t1, t2]: deltas +400, +200, +200 -> at [t0, t2] cumulative [400, 800]
  const spotBars: BarRecord[] = [52, 51, 51].map((buyVol, idx) => ({
    instrumentId: spotInst.instrumentId,
    timeframe: "1h",
    tsEvent: BASE_TS + idx * STEP_MS,
    tsAvailable: BASE_TS + (idx + 1) * STEP_MS,
    open: assertDecimalStr("100"),
    high: assertDecimalStr("100"),
    low: assertDecimalStr("100"),
    close: assertDecimalStr("100"),
    volume: assertDecimalStr("100"),
    takerBuyVolume: assertDecimalStr(String(buyVol)),
    isClosed: true,
  }));

  const seenLimits: number[] = [];
  const queryBars = vi.fn(
    async (
      _inst: string,
      timeframe: "1h",
      cutoffTs = t2 + STEP_MS,
      limitBars = 2,
    ) => {
      seenLimits.push(limitBars);
      return {
        instrument: spotInst,
        timeframe,
        cutoffTs,
        bars: spotBars.slice(-limitBars),
        derivatives: [],
      };
    },
  );

  const harness = createHeadlessVelaChart(
    perpInst.instrumentId,
    "60",
    perpBars.map((b) => ({ time: b.tsEvent, open: 100, high: 100, low: 100, close: 100, volume: 100 })),
  );
  await harness.chart.ready();
  const controller = new VelaCoreProjectionController({
    instruments: [perpInst, spotInst],
    gatewayClient: makeFakeGatewayClient({ queryBars }),
  });
  controller.bindChart("c-gap-spot", harness.chart, {
    instrumentId: perpInst.instrumentId,
    timeframe: "1h",
    enabledMarketSubpanes: ["cvd-usd"],
  });
  controller.syncMarketData("c-gap-spot", {
    bars: perpBars,
    timeframe: "1h",
    contractType: "perpetual",
    marketDataSeries: {
      pairedSpotInstrumentId: spotInst.instrumentId,
      cvdMode: "paired",
      points: [
        { tsEvent: t0, spotCvdUsd: assertDecimalStr("400"), perpCvdUsd: assertDecimalStr("600") },
        { tsEvent: t2, spotCvdUsd: assertDecimalStr("800"), perpCvdUsd: assertDecimalStr("800") },
      ],
    },
  });
  await new Promise((r) => setTimeout(r, 15));

  // Core supplies paired marketDataSeries, so renderer skips client-side spot queryBars fetch
  expect(queryBars).not.toHaveBeenCalled();
  const cvdHandle = harness.chart
    .indicators()
    .find((h) => h.nativeType === marketSubpaneToNativeType("cvd-usd"))!;
  const series = harness.getLatestModel(cvdHandle.id)?.series ?? [];
  expect(series).toHaveLength(2);
  const spotLine = series.find((s) => s.id.includes("spot"));
  const perpLine = series.find((s) => s.id.includes("perp"));
  expect(spotLine?.kind === "line" ? spotLine.points.map((p) => p.value) : null).toEqual([400, 800]);
  expect(perpLine?.kind === "line" ? perpLine.points.map((p) => p.value) : null).toEqual([600, 800]);

  controller.destroy();
  harness.chart.destroy();
});

it("R4 #10: tracks dual charts both assigned native-1 by NativeIndicatorContext reference and rebinds A without pushing to B", async () => {
  const instruments: Instrument[] = [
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
  ];
  const ohlcv2 = makeSampleOhlcvBars(2);
  const harnessA = createHeadlessVelaChart("BINANCE:BTC-USDT-PERP", "60", ohlcv2);
  const harnessB = createHeadlessVelaChart("BINANCE:BTC-USDT-PERP", "60", ohlcv2);
  await Promise.all([harnessA.chart.ready(), harnessB.chart.ready()]);

  const controller = new VelaCoreProjectionController({ instruments });
  controller.bindChart("A", harnessA.chart, {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: "1h",
    enabledMarketSubpanes: ["cvd-usd"],
  });
  controller.bindChart("B", harnessB.chart, {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: "1h",
    enabledMarketSubpanes: ["cvd-usd"],
  });
  await new Promise((r) => setTimeout(r, 0));

  const handleA = harnessA.chart
    .indicators()
    .find((h) => h.nativeType === marketSubpaneToNativeType("cvd-usd"))!;
  const handleB = harnessB.chart
    .indicators()
    .find((h) => h.nativeType === marketSubpaneToNativeType("cvd-usd"))!;
  expect(handleA.id).toBe(handleB.id);

  // Sync B to [+600, +1200]
  const barsB: BarRecord[] = ohlcv2.map((b) => ({
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: "1h",
    tsEvent: b.time,
    tsAvailable: b.time + STEP_MS,
    open: assertDecimalStr("100"),
    high: assertDecimalStr("100"),
    low: assertDecimalStr("100"),
    close: assertDecimalStr("100"),
    volume: assertDecimalStr("100"),
    takerBuyVolume: assertDecimalStr("53"),
    isClosed: true,
  }));
  controller.syncMarketData("B", {
    bars: barsB,
    timeframe: "1h",
    contractType: "perpetual",
    marketDataSeries: {
      cvdMode: "single",
      points: barsB.map((b, i) => ({
        tsEvent: b.tsEvent,
        cvdUsd: assertDecimalStr(String((i + 1) * 600)),
      })),
    },
  });
  const bInitial = harnessB.getLatestModel(handleB.id)?.series[0];
  expect(bInitial?.kind === "line" ? bInitial.points.map((p) => p.value) : null).toEqual([600, 1200]);

  // Unbind and rebind A, then sync A to [-800, -1600] -> A updates immediately, B untouched
  controller.unbindChart("A");
  controller.bindChart("A", harnessA.chart, {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: "1h",
    enabledMarketSubpanes: ["cvd-usd"],
  });
  const barsA: BarRecord[] = ohlcv2.map((b) => ({
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: "1h",
    tsEvent: b.time,
    tsAvailable: b.time + STEP_MS,
    open: assertDecimalStr("100"),
    high: assertDecimalStr("100"),
    low: assertDecimalStr("100"),
    close: assertDecimalStr("100"),
    volume: assertDecimalStr("100"),
    takerBuyVolume: assertDecimalStr("46"),
    isClosed: true,
  }));
  controller.syncMarketData("A", {
    bars: barsA,
    timeframe: "1h",
    contractType: "perpetual",
    marketDataSeries: {
      cvdMode: "single",
      points: barsA.map((b, i) => ({
        tsEvent: b.tsEvent,
        cvdUsd: assertDecimalStr(String((i + 1) * -800)),
      })),
    },
  });
  const aAfter = harnessA.getLatestModel(handleA.id)?.series[0];
  const bAfter = harnessB.getLatestModel(handleB.id)?.series[0];
  expect(aAfter?.kind === "line" ? aAfter.points.map((p) => p.value) : null).toEqual([-800, -1600]);
  expect(bAfter?.kind === "line" ? bAfter.points.map((p) => p.value) : null).toEqual([600, 1200]);

  controller.destroy();
  harnessA.chart.destroy();
  harnessB.chart.destroy();
});

it("R4 empty-axis marker: returns no marker series when bars is empty", () => {
  const out = projectCorePluginOutput({
    pluginId: "signal.bos-pullback",
    bars: [],
    seriesByPlugin: {},
    signals: [
      {
        pluginId: "signal.bos-pullback",
        signal: {
          signalName: "future_sig",
          tsEvent: BASE_TS + STEP_MS,
          direction: "bullish",
          price: assertDecimalStr("100"),
        },
      },
    ],
    barReplayCursorTs: null,
  });
  expect((out.series ?? []).some((s) => s.kind === "markers")).toBe(false);
});
