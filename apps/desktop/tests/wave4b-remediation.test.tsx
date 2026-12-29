// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  drawingActions,
  sidePanels,
  widgetAttachments,
  type NativeIndicatorInfo,
  type WidgetContext,
} from "@talaria/vela/plugin";
import {
  Vela,
  type IChartRenderer,
  type IndicatorModel,
  type IndicatorRenderHandle,
  type MarketDataFeed,
  type OHLCV,
  type SerializedDrawing,
  type VisibleRange,
} from "@talaria/vela";
import {
  assertDecimalStr,
  type AgentReplaySessionRecord,
  type AnalysisConclusion,
  type BacktestJobRecord,
  type BacktestReport,
  type ChartOverlay,
  type CoreEvent,
  type EvidenceSnapshot,
  type Instrument,
  type SnapshotReplayPayload,
} from "@talaria/types";
import {
  buildGhostSetupDrawing,
  buildGhostSetupPriceLines,
  countConclusionsByTrajectoryGroup,
  filterTrajectoryConclusionsForInstrument,
  mapConclusionsToTimelineMarks,
} from "../src/chart/agent-trajectory.js";
import { DrawingBridge } from "../src/chart/drawing-bridge.js";
import {
  TALARIA_CREATE_TRADE_PLAN_ACTION_ID,
  attachVelaCoreBridge,
} from "../src/chart/vela-cell-bridge.js";
import {
  projectOverlaysForBarReplayCursor,
  unregisterTalariaNativeIndicators,
} from "../src/chart/vela-core-projections.js";
import { App } from "../src/renderer/App.js";
import { AgentReplayLabView } from "../src/renderer/components/AgentReplayLabView.js";
import { clearMultiTfClimateHudCache } from "../src/renderer/components/MultiTfClimateHudOverlay.js";
import { ResearchPanel } from "../src/renderer/components/ResearchPanel.js";
import { type VelaWorkspaceOptions } from "@talaria/vela/workspace";
import {
  VelaWorkbenchHost,
  type VelaWorkspaceLike,
} from "../src/renderer/components/VelaWorkbenchHost.js";
import {
  WorkbenchContext,
  type WorkbenchContextValue,
} from "../src/renderer/context/WorkbenchContext.js";
import type { TalariaGatewayClient } from "../src/renderer/lib/gateway-client.js";
import { getWorkbenchMessages } from "../src/renderer/lib/i18n.js";

const T1 = 1_700_000_000_000;
const H = 3_600_000;
const T2 = T1 + 2 * H;
const T3 = T1 + 4 * H;

const BTC_PERP: Instrument = {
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

function makeBacktestReport(overrides: Partial<BacktestReport> = {}): BacktestReport {
  return {
    runId: "bt-run-1",
    deterministicDigest: "digest-1",
    instrumentId: BTC_PERP.instrumentId,
    timeframe: "1h",
    startTs: T1,
    endTs: T2,
    initialCapital: assertDecimalStr("10000"),
    finalEquity: assertDecimalStr("10500"),
    waterfall: {
      grossPnl: assertDecimalStr("600"),
      fees: assertDecimalStr("-50"),
      funding: assertDecimalStr("0"),
      slippage: assertDecimalStr("-50"),
      liquidationLoss: assertDecimalStr("0"),
      financing: assertDecimalStr("0"),
      netPnl: assertDecimalStr("500"),
      residual: assertDecimalStr("0"),
    },
    metrics: {
      netPnl: assertDecimalStr("500"),
      netReturnPct: assertDecimalStr("5"),
      cagrPct: assertDecimalStr("10"),
      maxDrawdownPct: assertDecimalStr("2"),
      sharpeRatio: assertDecimalStr("1.5"),
      sortinoRatio: assertDecimalStr("2.0"),
      calmarRatio: assertDecimalStr("5.0"),
      profitFactor: assertDecimalStr("2.1"),
      winRatePct: assertDecimalStr("60"),
      tradeCount: 2,
      meanR: assertDecimalStr("0.8"),
      buyAndHoldReturnPct: assertDecimalStr("3"),
    },
    trades: [],
    equityCurve: [
      { ts: T1, equity: assertDecimalStr("10000"), buyAndHoldEquity: assertDecimalStr("10000"), drawdownPct: assertDecimalStr("0") },
      { ts: T2, equity: assertDecimalStr("10500"), buyAndHoldEquity: assertDecimalStr("10300"), drawdownPct: assertDecimalStr("0") },
    ],
    warnings: [],
    availabilityMode: "strict_pit",
    availabilityAssumption: "Strict recorded arrival clock (first arrival <= 60s grace).",
    ...overrides,
  } as BacktestReport;
}

function makeBars(count = 5): OHLCV[] {
  return Array.from({ length: count }, (_, i) => ({
    time: T1 + i * H,
    open: 50_000 + i * 100,
    high: 50_100 + i * 100,
    low: 49_900 + i * 100,
    close: 50_050 + i * 100,
    volume: 100,
  }));
}

function makeSnapshotPayload(snapshotId: string, cutoffTs = T2): SnapshotReplayPayload {
  const bars = makeBars(3);
  return {
    snapshot: {
      snapshotId,
      instrumentId: BTC_PERP.instrumentId,
      timeframe: "1h",
      cutoffTs,
      reason: "MANUAL_VIEW",
      sha256: "a".repeat(64),
      createdTs: cutoffTs,
      barCount: bars.length,
      derivativeCount: 0,
    },
    parameterSource: "CURRENT_CONFIG_FALLBACK",
    bars: bars.map((b) => ({
      instrumentId: BTC_PERP.instrumentId,
      timeframe: "1h" as const,
      tsEvent: b.time,
      tsAvailable: b.time + H,
      open: assertDecimalStr(String(b.open)),
      high: assertDecimalStr(String(b.high)),
      low: assertDecimalStr(String(b.low)),
      close: assertDecimalStr(String(b.close)),
      volume: assertDecimalStr(String(b.volume)),
      isClosed: true,
    })),
    derivatives: [],
    seriesByPlugin: {},
    seriesMetaByPlugin: {},
    overlays: [],
    signals: [],
  };
}

function makeDeferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeHeadlessChart(symbol: string, timeframe: string, bars: OHLCV[]) {
  const mountedModels = new Map<string, IndicatorModel>();
  const drawingsList: SerializedDrawing[] = [];
  const rendererReadOnlySpy = vi.fn();
  const visibleRange: VisibleRange = {
    from: bars[0]?.time ?? T1,
    to: bars[bars.length - 1]?.time ?? T3,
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
    name: "headless-wave4b",
    features: ["drawingsInteractive"],
    supports: (k: string) => k === "drawingsInteractive" || k === "crosshairOverride",
    set: (k: string, v: unknown) => {
      if (k === "drawingsInteractive") rendererReadOnlySpy(v);
    },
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
    updateIndicator: (handle: IndicatorRenderHandle, patch: { kind: string; removed?: string[]; added?: IndicatorModel["series"]; fills?: IndicatorModel["fills"]; backgrounds?: IndicatorModel["backgrounds"]; labels?: IndicatorModel["labels"]; boxes?: IndicatorModel["boxes"] }) => {
      const prev = mountedModels.get(handle.id);
      if (!prev) return;
      if (patch.kind === "schema") {
        mountedModels.set(handle.id, {
          ...prev,
          series: prev.series
            .filter((s) => !(patch.removed ?? []).includes(s.id))
            .concat(patch.added ?? []),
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
    setVisibleRange: () => {},
    onViewportChange: () => () => {},
    listDrawings: () => [...drawingsList],
    addDrawing: (d: SerializedDrawing) => {
      drawingsList.push(d);
    },
    updateDrawing: (d: SerializedDrawing) => {
      const idx = drawingsList.findIndex((x) => x.id === d.id);
      if (idx >= 0) drawingsList[idx] = d;
    },
    removeDrawing: (id: string) => {
      const idx = drawingsList.findIndex((x) => x.id === id);
      if (idx >= 0) drawingsList.splice(idx, 1);
    },
    onDrawingsChange: () => () => {},
  } as unknown as IChartRenderer;

  const dataFeed: MarketDataFeed = {
    load: async () => bars.map((b) => ({ ...b })),
    subscribe: () => () => {},
  };
  const host = document.createElement("div");
  document.body.appendChild(host);
  const chart = new Vela(host, { symbol, timeframe, volume: false, bars: bars.length }, { renderer, dataFeed });
  return {
    chart,
    host,
    rendererReadOnlySpy,
    dispose: () => {
      chart.destroy();
      host.remove();
    },
  };
}

function makeGateway(overrides: Partial<TalariaGatewayClient> = {}): TalariaGatewayClient {
  return {
    listVenues: async () => [],
    listInstruments: async () => [BTC_PERP],
    queryBars: async (instrumentId, timeframe, cutoffTs = T2) => ({
      instrument: BTC_PERP,
      timeframe,
      cutoffTs,
      bars: [],
      derivatives: [],
    }),
    computeChartState: async (instrumentId, timeframe, cutoffTs = T2) => ({
      instrumentId,
      timeframe,
      cutoffTs,
      seriesByPlugin: {},
      overlays: [],
      signals: [],
      activePlugins: [],
    }),
    listPlugins: async () => [],
    setPluginConfig: async (pluginId, input) => ({
      pluginId,
      enabled: input.enabled,
      params: input.params,
      updatedTs: T1,
    }),
    listOverlays: async () => [],
    upsertOverlay: async (ov) => ov,
    editOverlayAsHuman: async () => {
      throw new Error("not implemented");
    },
    listDrafts: async () => [],
    reviewDraft: async () => {
      throw new Error("not implemented");
    },
    listAlertRules: async () => [],
    upsertAlertRule: async (r) => r,
    deleteAlertRule: async () => {},
    listAlertTriggers: async () => [],
    getSnapshot: async () => {
      throw new Error("not found");
    },
    listAuditRecords: async () => [],
    getSystemState: async () => ({ mode: "ANALYSIS_ONLY" }),
    triggerLatchingStop: async () => ({ mode: "LATCHED_STOP" }),
    releaseLatchingStop: async () => ({ mode: "ANALYSIS_ONLY" }),
    subscribeEvents: () => () => {},
    ...overrides,
  } as TalariaGatewayClient;
}

function createFakeWorkspaceHarness() {
  const replayListeners = new Map<string, Set<() => void>>();
  let replayActive = false;
  let capturedCtx: WidgetContext | null = null;
  let capturedChartStub: Record<string, unknown> | null = null;

  const createWorkspace = (container: HTMLElement, options: VelaWorkspaceOptions): VelaWorkspaceLike => {
    const root = document.createElement("div");
    root.className = "vela-workspace";
    const panelsHost = document.createElement("div");
    panelsHost.className = "vela-ws-panels";
    const stripsHost = document.createElement("div");
    stripsHost.className = "vela-ws-strips";
    root.append(panelsHost, stripsHost);
    container.appendChild(root);

    const chartStub = {
      on: vi.fn(() => () => {}),
      data: { registerProvider: vi.fn() },
      availableNativeIndicators: vi.fn(async (): Promise<readonly NativeIndicatorInfo[]> => []),
      bars: vi.fn(() => makeBars(3)),
      renderer: {
        getPricePaneMetrics: () => ({
          top: 0,
          right: 0,
          width: 800,
          height: 400,
          rightAxisWidth: 68,
          priceToY: () => 100,
        }),
      },
    };
    capturedChartStub = chartStub;

    const ctx: WidgetContext = {
      chart: chartStub as unknown as WidgetContext["chart"],
      symbol: BTC_PERP.instrumentId,
      timeframe: "60",
      priceStyle: "candles",
      setSymbol: vi.fn(),
      setTimeframe: vi.fn(),
      setPriceStyle: vi.fn(),
      openSymbolSearch: vi.fn(),
      togglePanel: vi.fn(),
      dockStrip: (el) => {
        stripsHost.appendChild(el);
        const undock = (() => {
          el.remove();
        }) as ReturnType<WidgetContext["dockStrip"]>;
        undock.cover = vi.fn();
        return undock;
      },
      dockEdge: () => () => {},
      host: root,
      i18n: {
        locale: options.locale ?? "en",
        direction: "ltr",
        t: (m) => (typeof m === "string" ? m : m.defaultMessage),
        format: {} as WidgetContext["i18n"]["format"],
      } as WidgetContext["i18n"],
      toast: vi.fn(),
      addIndicator: vi.fn(),
      addNativeIndicator: vi.fn(),
      stateChanged: vi.fn(),
      topbar: { isVisible: () => true, setVisible: vi.fn() },
      panels: { list: () => [], openId: () => null, isMaximized: () => false, onDidChange: () => () => {} },
      sidebar: { enabled: true, setBadge: vi.fn(), refresh: vi.fn(), isVisible: () => true, setVisible: vi.fn() },
      fullscreen: { isOn: () => false, set: vi.fn(), onDidChange: () => () => {} },
    };
    capturedCtx = ctx;

    const panelDisposers: Array<() => void> = [];
    for (const panel of sidePanels()) {
      if (!panel.id.startsWith("talaria.")) continue;
      const body = document.createElement("div");
      body.dataset.panelId = panel.id;
      panelsHost.appendChild(body);
      const handle = panel.mount(ctx, body, {
        slot: document.createElement("div"),
        setTitle: vi.fn(),
        maximized: false,
        setMaximized: vi.fn(),
        close: vi.fn(),
      });
      if (handle?.destroy) panelDisposers.push(() => handle.destroy?.());
    }
    const attDisposers: Array<() => void> = [];
    for (const att of widgetAttachments()) {
      if (!att.id.startsWith("talaria.")) continue;
      attDisposers.push(att.mount(ctx));
    }
    const cell = { id: "c1", host: root, symbol: BTC_PERP.instrumentId, timeframe: "60", chart: chartStub };
    return {
      root,
      replay: {
        get state() {
          return {
            active: replayActive,
            playing: false,
            cursorTime: replayActive ? T2 : null,
            remaining: replayActive ? 1 : 0,
            nextTime: null,
            intervalMs: 1000,
          };
        },
        bounds: { first: T1, last: T3 },
        start: vi.fn(async () => {
          replayActive = true;
          for (const fn of replayListeners.get("replay:start") ?? []) fn();
        }),
        stop: vi.fn(() => {
          replayActive = false;
          for (const fn of replayListeners.get("replay:end") ?? []) fn();
        }),
        on: (evt: string, fn: () => void) => {
          let set = replayListeners.get(evt);
          if (!set) {
            set = new Set();
            replayListeners.set(evt, set);
          }
          set.add(fn);
          return () => set?.delete(fn);
        },
      } as unknown as VelaWorkspaceLike["replay"],
      cells: () => [cell] as unknown as ReturnType<VelaWorkspaceLike["cells"]>,
      active: { ...cell, setSymbol: vi.fn() } as unknown as VelaWorkspaceLike["active"],
      chart: chartStub as unknown as VelaWorkspaceLike["chart"],
      setTheme: vi.fn(),
      setLocale: vi.fn(),
      setLayout: vi.fn(),
      on: vi.fn(() => () => {}),
      destroy: vi.fn(() => {
        for (const d of attDisposers) d();
        for (const d of panelDisposers) d();
      }),
    };
  };

  return {
    createWorkspace,
    getCtx: () => capturedCtx,
    getChartStub: () => capturedChartStub,
  };
}

function makeWorkbenchValue(overrides: Partial<WorkbenchContextValue> = {}): WorkbenchContextValue {
  const noop = async () => {};
  return {
    locale: "en",
    messages: getWorkbenchMessages("en"),
    theme: "dark",
    instrumentId: BTC_PERP.instrumentId,
    timeframe: "1h",
    instruments: [BTC_PERP],
    venues: [],
    venueCapabilities: [],
    wsStatus: "open",
    systemMode: "ANALYSIS_ONLY",
    keepDaemonOnClose: true,
    daemonStatus: { status: "running", pid: 1, port: 47821, managed: false } as unknown as WorkbenchContextValue["daemonStatus"],
    loading: false,
    loadingMoreHistory: false,
    hasMoreHistory: false,
    loadedMarket: { instrumentId: BTC_PERP.instrumentId, timeframe: "1h" },
    errorBanner: null,
    bars: [],
    seriesByPlugin: {},
    seriesMetaByPlugin: {},
    latestDerivatives: {},
    derivatives: [],
    feedStatuses: [],
    downloadJobs: [],
    localDatasets: [],
    viewingCacheStats: null,
    overlays: [],
    filteredOverlays: [],
    activeSources: ["HUMAN", "SCRIPT", "AI"],
    activeKindGroups: ["KEY_LEVEL", "MARKET_STRUCTURE", "TRENDLINE", "CHANNEL", "ANNOTATION", "DRAWING"],
    plugins: [],
    drafts: [],
    alerts: [],
    triggers: [],
    audits: [],
    inspectedSnapshot: null,
    setInstrumentId: () => {},
    setTimeframe: () => {},
    discoverVenueInstruments: async () => [],
    selectInstrumentFromVenue: async () => {},
    setLocale: () => {},
    toggleLocale: () => {},
    toggleTheme: () => {},
    toggleKeepDaemonOnClose: noop,
    toggleSourceFilter: () => {},
    toggleKindGroupFilter: () => {},
    togglePlugin: noop,
    addHumanKeyLevel: noop,
    editOverlayAsHuman: noop,
    reviewDraft: noop,
    createAlertRule: noop,
    deleteAlertRule: noop,
    inspectSnapshot: noop,
    clearInspectedSnapshot: () => {},
    triggerLatchingStop: async () => ({ ok: true, mode: "LATCHED_STOP" }),
    releaseLatchingStop: async () => ({ ok: true, mode: "ANALYSIS_ONLY" }),
    ...overrides,
  } as WorkbenchContextValue;
}

afterEach(() => {
  cleanup();
  clearMultiTfClimateHudCache();
  unregisterTalariaNativeIndicators();
});

describe("Wave 4B Remediation (H14, H15, M15, M16, M18)", () => {
  it("H14: clearAiOutputs surfaces impactedAlertRules warning banner in App", async () => {
    const clearAiOutputs = vi.fn(async () => ({
      overlays: [],
      briefings: [],
      impactedAlertRules: [
        { alertId: "al-batch-1", name: "BTC AI Support Touch", source: "HUMAN" as const },
      ],
    }));
    const ws = createFakeWorkspaceHarness();
    const gw = makeGateway({
      listOverlays: vi.fn(async () => [
        {
          overlayId: "ov-ai-1",
          instrumentId: BTC_PERP.instrumentId,
          kind: "key_level" as const,
          source: "AI" as const,
          title: "AI Level",
          geometry: { kind: "key_level" as const, price: assertDecimalStr("50000"), startTs: T1 },
          lineage: [],
          createdTs: T1,
          updatedTs: T1,
          active: true,
        },
      ]),
      clearAiOutputs,
    });

    render(
      <App
        gatewayClient={gw}
        initialLocale="en"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    const clearBtn = await screen.findByTestId("panel-clear-ai-btn");
    await waitFor(() => {
      expect((clearBtn as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(clearBtn);

    await waitFor(() => {
      expect(clearAiOutputs).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      const banner = screen.getByTestId("gateway-error-banner");
      expect(banner.textContent).toContain("BTC AI Support Touch");
      expect(banner.textContent).toContain("1 active alert(s)");
    });
  });

  it("H15: snapshot replay on pane A locks drawings on BOTH pane A and pane B, and keeps both locked if exit fails", async () => {
    const bars = makeBars(4);
    const hA = makeHeadlessChart(BTC_PERP.instrumentId, "60", bars);
    const hB = makeHeadlessChart(BTC_PERP.instrumentId, "60", bars);
    await Promise.all([hA.chart.ready(), hB.chart.ready()]);

    const cellA = { id: "cA", chart: hA.chart, symbol: BTC_PERP.instrumentId, timeframe: "60" };
    const cellB = { id: "cB", chart: hB.chart, symbol: BTC_PERP.instrumentId, timeframe: "60" };
    const ws = {
      replay: {
        state: { active: false, playing: false, cursorTime: null, remaining: 0, nextTime: null, intervalMs: 1000 },
        start: async () => {},
        stop: () => {},
        on: () => () => {},
      },
      cells: () => [cellA, cellB],
      active: cellA,
      chart: hA.chart,
      on: () => () => {},
    };
    const gw = makeGateway({
      replaySnapshot: vi.fn(async (id: string) => makeSnapshotPayload(id, T2)),
    });
    const setReadOnlySpy = vi.spyOn(DrawingBridge.prototype, "setReadOnly");
    const bridge = attachVelaCoreBridge(ws as never, { instruments: [BTC_PERP], gatewayClient: gw });

    setReadOnlySpy.mockClear();
    await bridge.enterSnapshotReplay("snap-multi", { cellId: "cA" });
    const lockedInstances = new Set<unknown>();
    setReadOnlySpy.mock.calls.forEach(([val], idx) => {
      if (val === true) lockedInstances.add(setReadOnlySpy.mock.contexts[idx]);
    });
    expect(lockedInstances.size).toBe(2);

    // Force exit failure on setMarket -> both panes remain write-locked
    const origSetMarket = hA.chart.setMarket.bind(hA.chart);
    let failOnce = true;
    vi.spyOn(hA.chart, "setMarket").mockImplementation(async (opts) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("exit boom");
      }
      return origSetMarket(opts);
    });
    setReadOnlySpy.mockClear();
    await expect(bridge.exitSnapshotReplay()).rejects.toThrow("exit boom");
    expect(setReadOnlySpy.mock.calls.some(([val]) => val === false)).toBe(false);
    setReadOnlySpy.mockRestore();

    bridge.detach();
    hA.dispose();
    hB.dispose();
  });

  it("H15: PositionTool trade plan flow cancels submitDraft when replay starts while freezeSnapshot is pending", async () => {
    const bars = makeBars(4);
    const h = makeHeadlessChart(BTC_PERP.instrumentId, "60", bars);
    await h.chart.ready();

    const freezeDef = makeDeferred<EvidenceSnapshot>();
    const submitDraft = vi.fn(async () => {
      throw new Error("submitDraft must not be called after replay transition");
    });
    const cell = { id: "cPlan", chart: h.chart, symbol: BTC_PERP.instrumentId, timeframe: "60" };
    const ws = {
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
    const gw = makeGateway({
      freezeSnapshot: vi.fn(() => freezeDef.promise),
      submitDraft,
    });
    const bridge = attachVelaCoreBridge(ws as never, { instruments: [BTC_PERP], gatewayClient: gw });

    const action = drawingActions().find((a) => a.id === TALARIA_CREATE_TRADE_PLAN_ACTION_ID);
    expect(action).toBeDefined();

    const positionDrawing: SerializedDrawing = {
      id: "pos-1",
      type: "position",
      paneId: "price",
      visible: true,
      zIndex: 1,
      createdAt: T1,
      locked: false,
      anchors: [
        { time: T1, price: 50_000 },
        { time: T2, price: 49_000 },
        { time: T2, price: 52_000 },
      ],
      style: { lineColor: "#10b981", lineWidth: 1, lineStyle: "solid", fillOpacity: 0.1 },
    };

    action!.run({ chart: h.chart } as WidgetContext, positionDrawing);
    await waitFor(() => {
      expect(gw.freezeSnapshot).toHaveBeenCalledTimes(1);
    });

    // Enter backtest replay while freezeSnapshot is in flight
    bridge.enterBacktestTradeReplay(makeBacktestReport(), "cPlan");

    freezeDef.resolve({
      snapshotId: "snap-late-plan",
      instrumentId: BTC_PERP.instrumentId,
      timeframe: "1h",
      cutoffTs: T2,
      reason: "MANUAL_VIEW",
      sha256: "c".repeat(64),
      createdTs: T2,
      barCount: 3,
      derivativeCount: 0,
    });
    await new Promise((r) => setTimeout(r, 25));

    expect(submitDraft).not.toHaveBeenCalled();

    bridge.detach();
    h.dispose();
  });

  it("M15: cross-mode late inspectSnapshot is ignored after entering backtest replay, and replay exit failure keeps lock", async () => {
    const snapDef = makeDeferred<SnapshotReplayPayload>();
    const report = makeBacktestReport({ runId: "bt-cross-1", endTs: T2 });
    const completedJob: BacktestJobRecord = {
      jobId: "bt-job-cross",
      instrumentId: BTC_PERP.instrumentId,
      timeframe: "1h",
      startTs: T1,
      endTs: T2,
      status: "completed",
      progress: { totalSets: 1, completedSets: 1, percent: 100 },
      createdTs: T1,
      completedTs: T2,
      request: {
        instrumentId: BTC_PERP.instrumentId,
        timeframe: "1h",
        startTs: T1,
        endTs: T2,
        warmupBars: 10,
        slippageModel: { mode: "fixed_bps", fixedBps: assertDecimalStr("5") },
        strategy: {
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("2"),
          takeProfitRR: assertDecimalStr("2"),
        },
      },
      sets: [
        {
          label: "default",
          strategy: {
            entryType: "MARKET",
            rUnitPct: assertDecimalStr("1"),
            fixedStopLossPct: assertDecimalStr("2"),
            takeProfitRR: assertDecimalStr("2"),
          },
          report,
        },
      ],
    } as BacktestJobRecord;

    const gw = makeGateway({
      replaySnapshot: vi.fn(() => snapDef.promise),
      listDrafts: vi.fn(async () => [
        {
          draftId: "d-slow",
          instrumentId: BTC_PERP.instrumentId,
          snapshotId: "snap-slow",
          kind: "market_brief" as const,
          title: "Slow Snapshot Draft",
          rationale: "test",
          evidenceRefs: ["snap-slow#bar"],
          payload: { summary: "test" },
          source: "AI" as const,
          principal: "EXTERNAL_AGENT" as const,
          status: "PENDING_REVIEW" as const,
          createdTs: T1,
        },
      ]),
      listBacktestJobs: vi.fn(async () => [
        {
          jobId: completedJob.jobId,
          instrumentId: completedJob.instrumentId,
          timeframe: completedJob.timeframe,
          startTs: completedJob.startTs,
          endTs: completedJob.endTs,
          status: completedJob.status,
          progress: completedJob.progress,
          createdTs: completedJob.createdTs,
          completedTs: completedJob.completedTs,
        },
      ]),
      getBacktestJob: vi.fn(async () => completedJob),
    });
    const ws = createFakeWorkspaceHarness();

    render(
      <App
        gatewayClient={gw}
        initialLocale="en"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    const snapBtn = await screen.findByText(getWorkbenchMessages("en").snapshotBtn("snap-slow"));
    fireEvent.click(snapBtn);
    await waitFor(() => {
      expect(gw.replaySnapshot).toHaveBeenCalledWith("snap-slow");
    });

    // While replaySnapshot("snap-slow") is still pending (focusedReplay === null), enter backtest replay
    fireEvent.click(screen.getByTestId("workspace-tab-lab"));
    fireEvent.click(await screen.findByTestId("research-tab-backtest"));
    fireEvent.click(await screen.findByTestId("backtest-chart-replay-btn"));

    await waitFor(() => {
      expect(screen.getByTestId("vela-backtest-replay-banner")).toBeTruthy();
    });

    // Now resolve the stale inspectSnapshot("snap-slow") response -> must be discarded!
    snapDef.resolve(makeSnapshotPayload("snap-slow", T2));
    await new Promise((r) => setTimeout(r, 30));

    expect(screen.queryByTestId("vela-snapshot-replay-banner")).toBeNull();
    expect(screen.getByTestId("vela-backtest-replay-banner")).toBeTruthy();

    // Verify replay exit failure keeps write lock enabled and surfaces error banner
    cleanup();
    clearMultiTfClimateHudCache();

    const failWs = createFakeWorkspaceHarness();
    let failStop = true;
    const origCreate = failWs.createWorkspace;
    const gwFail = makeGateway({
      listDrafts: vi.fn(async () => [
        {
          draftId: "d-fail",
          instrumentId: BTC_PERP.instrumentId,
          snapshotId: "snap-after-fail",
          kind: "market_brief" as const,
          title: "Fail Exit Draft",
          rationale: "test",
          evidenceRefs: ["snap-after-fail#bar"],
          payload: { summary: "test" },
          source: "AI" as const,
          principal: "EXTERNAL_AGENT" as const,
          status: "PENDING_REVIEW" as const,
          createdTs: T1,
        },
      ]),
    });

    render(
      <App
        gatewayClient={gwFail}
        initialLocale="en"
        canMountWorkspace={() => true}
        createWorkspace={(container, options) => {
          const built = origCreate(container, options);
          const origReplay = built.replay;
          const patchedReplay = {
            ...origReplay,
            get state() {
              return { ...origReplay.state, active: true, cursorTime: T2 };
            },
            stop: vi.fn(() => {
              if (failStop) {
                throw new Error("bar replay exit exploded");
              }
            }),
          };
          return {
            ...built,
            replay: patchedReplay as unknown as VelaWorkspaceLike["replay"],
          };
        }}
      />,
    );

    const failSnapBtn = await screen.findByText(getWorkbenchMessages("en").snapshotBtn("snap-after-fail"));
    fireEvent.click(failSnapBtn);

    await waitFor(() => {
      const banner = screen.getByTestId("gateway-error-banner");
      expect(banner.textContent).toContain("bar replay exit exploded");
    });
    expect((screen.getByTestId("panel-clear-ai-btn") as HTMLButtonElement).disabled).toBe(true);
    failStop = false;
  });

  it("M16: hides T1-created/T3-updated HUMAN & AI overlays at T2 while preserving SCRIPT dormant zone replay", () => {
    const overlays: ChartOverlay[] = [
      {
        overlayId: "h-edited-late",
        instrumentId: BTC_PERP.instrumentId,
        kind: "key_level",
        source: "HUMAN",
        title: "Edited late",
        geometry: { kind: "key_level", price: assertDecimalStr("50500"), startTs: T1 },
        lineage: [],
        createdTs: T1,
        updatedTs: T3,
        active: true,
      },
      {
        overlayId: "ai-edited-late",
        instrumentId: BTC_PERP.instrumentId,
        kind: "key_level",
        source: "AI",
        title: "AI Edited late",
        geometry: { kind: "key_level", price: assertDecimalStr("50600"), startTs: T1 },
        lineage: [],
        createdTs: T1,
        updatedTs: T3,
        active: true,
      },
      {
        overlayId: "h-stable",
        instrumentId: BTC_PERP.instrumentId,
        kind: "key_level",
        source: "HUMAN",
        title: "Stable",
        geometry: { kind: "key_level", price: assertDecimalStr("50100"), startTs: T1 },
        lineage: [],
        createdTs: T1,
        updatedTs: T1,
        active: true,
      },
      {
        overlayId: "script-dormant-zone",
        instrumentId: BTC_PERP.instrumentId,
        kind: "zone",
        source: "SCRIPT",
        title: "OB",
        geometry: {
          kind: "zone",
          lowerPrice: assertDecimalStr("49000"),
          upperPrice: assertDecimalStr("49500"),
          startTs: T1,
          endTs: T3,
        },
        lineage: [],
        lifecycle: { level: "1h", status: "dormant", reason: "broken later", purposes: [] },
        createdTs: T1,
        updatedTs: T3,
        active: true,
      },
    ];

    const projected = projectOverlaysForBarReplayCursor(overlays, T2, { timeframe: "1h" });
    expect(projected.map((o) => o.overlayId)).toEqual(["h-stable", "script-dormant-zone"]);
    const zone = projected.find((o) => o.overlayId === "script-dormant-zone")!;
    expect(zone.lifecycle?.status).toBe("active");
  });

  it("M16: hides conclusion created at T3 referencing T1 across all agent-trajectory helpers at T2", () => {
    const lateConclusion = {
      conclusionId: "c-t3-ref-t1",
      source: "AI",
      instrumentIds: [BTC_PERP.instrumentId],
      timeframes: ["1h"],
      title: "Hindsight",
      summary: "Recorded at T3 about T1",
      verdict: "bullish",
      confidence: "0.9",
      evidenceRefs: [],
      snapshotIds: [],
      cutoffTs: T1,
      createdTs: T3,
      decisionTrace: {
        actionTag: "ENTER_LONG",
        gates: [],
        consideredSetup: {
          direction: "long",
          entryPrice: assertDecimalStr("50000"),
          stopLossPrice: assertDecimalStr("49000"),
          targetPrice: assertDecimalStr("52000"),
        },
      },
    } as unknown as AnalysisConclusion;

    expect(filterTrajectoryConclusionsForInstrument([lateConclusion], BTC_PERP.instrumentId, T2)).toEqual([]);
    expect(countConclusionsByTrajectoryGroup([lateConclusion], BTC_PERP.instrumentId, T2).trade).toBe(0);
    expect(mapConclusionsToTimelineMarks([lateConclusion], { cutoffTs: T2 })).toEqual([]);
    expect(buildGhostSetupDrawing(lateConclusion, { cutoffTs: T2 })).toBeNull();
    expect(buildGhostSetupPriceLines(lateConclusion, "en", { cutoffTs: T2 })).toEqual([]);
  });

  it("M16: VelaWorkbenchHost passes backtest endTs + strictCutoff to MultiTfClimateHudOverlay during backtest replay", async () => {
    const computeCalls: Array<{ cutoffTs: number | undefined; opts: unknown }> = [];
    const gw = makeGateway({
      computeChartState: vi.fn(async (instrumentId, timeframe, cutoffTs, _limit, _opts, reqOpts) => {
        computeCalls.push({ cutoffTs, opts: reqOpts });
        return {
          instrumentId,
          timeframe,
          cutoffTs: cutoffTs ?? T3,
          seriesByPlugin: {},
          overlays: [],
          signals: [],
          activePlugins: [],
        };
      }),
    });
    const ws = createFakeWorkspaceHarness();
    const report = makeBacktestReport({ endTs: T2 });
    const ctx = makeWorkbenchValue({ activeBacktestReplay: report });

    render(
      <WorkbenchContext.Provider value={ctx}>
        <VelaWorkbenchHost
          gatewayClient={gw}
          venues={[]}
          instruments={[BTC_PERP]}
          theme="dark"
          locale="en"
          initialSymbol={BTC_PERP.instrumentId}
          initialTimeframe="1h"
          canMountWorkspace={() => true}
          createWorkspace={ws.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    await waitFor(() => {
      expect(
        computeCalls.some(
          (c) =>
            c.cutoffTs === T2 &&
            typeof c.opts === "object" &&
            c.opts !== null &&
            (c.opts as { includeClimate?: boolean; strictCutoff?: boolean }).includeClimate === true &&
            (c.opts as { includeClimate?: boolean; strictCutoff?: boolean }).strictCutoff === true,
        ),
      ).toBe(true);
    });
    const liveClimateCalls = computeCalls.filter(
      (c) =>
        c.cutoffTs === undefined &&
        typeof c.opts === "object" &&
        c.opts !== null &&
        (c.opts as { includeClimate?: boolean }).includeClimate === true,
    );
    expect(liveClimateCalls).toEqual([]);
  });

  it("M16: VelaCellBridgeCoordinator blocks live WS overlay.updated during backtest replay and filters late-edited overlays", async () => {
    const bars = makeBars(4);
    const h = makeHeadlessChart(BTC_PERP.instrumentId, "60", bars);
    await h.chart.ready();

    let emitEvent!: (evt: CoreEvent) => void;
    const lateEdited: ChartOverlay = {
      overlayId: "ov-late-ws",
      instrumentId: BTC_PERP.instrumentId,
      kind: "key_level",
      source: "HUMAN",
      title: "Late WS",
      geometry: { kind: "key_level", price: assertDecimalStr("51000"), startTs: T1 },
      lineage: [],
      createdTs: T1,
      updatedTs: T3,
      active: true,
    };
    const cell = { id: "cBt", chart: h.chart, symbol: BTC_PERP.instrumentId, timeframe: "60" };
    const ws = {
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
    const gw = makeGateway({
      listOverlays: async () => [lateEdited],
      subscribeEvents: (cb) => {
        emitEvent = cb;
        return () => {};
      },
    });
    const bridge = attachVelaCoreBridge(ws as never, { instruments: [BTC_PERP], gatewayClient: gw });
    await bridge.refreshAll();
    expect(bridge.getCellOverlaySnapshot("cBt")?.overlays.map((o) => o.overlayId)).toContain("ov-late-ws");

    bridge.enterBacktestTradeReplay(makeBacktestReport({ endTs: T2 }), "cBt");
    expect(bridge.getCellOverlaySnapshot("cBt")?.overlays.map((o) => o.overlayId)).not.toContain("ov-late-ws");

    act(() => {
      emitEvent({
        type: "overlay.updated",
        overlay: {
          ...lateEdited,
          overlayId: "ov-ws-injected-during-bt",
          updatedTs: T1,
        },
      } as CoreEvent);
    });
    expect(bridge.getCellOverlaySnapshot("cBt")?.overlays.map((o) => o.overlayId)).not.toContain(
      "ov-ws-injected-during-bt",
    );

    bridge.detach();
    h.dispose();
  });

  it("M18: ResearchPanel backtest submits availabilityMode and displays mode + assumption on report", async () => {
    const completedJob: BacktestJobRecord = {
      jobId: "bt-job-1",
      instrumentId: BTC_PERP.instrumentId,
      timeframe: "1h",
      startTs: T1,
      endTs: T2,
      status: "completed",
      progress: { totalSets: 1, completedSets: 1, percent: 100 },
      createdTs: T1,
      completedTs: T2,
      request: {
        instrumentId: BTC_PERP.instrumentId,
        timeframe: "1h",
        startTs: T1,
        endTs: T2,
        warmupBars: 10,
        availabilityMode: "strict_pit",
        slippageModel: { mode: "fixed_bps", fixedBps: assertDecimalStr("5") },
        strategy: {
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("2"),
          takeProfitRR: assertDecimalStr("2"),
        },
      },
      sets: [
        {
          label: "default",
          strategy: {
            entryType: "MARKET",
            rUnitPct: assertDecimalStr("1"),
            fixedStopLossPct: assertDecimalStr("2"),
            takeProfitRR: assertDecimalStr("2"),
          },
          report: makeBacktestReport({
            availabilityMode: "strict_pit",
            availabilityAssumption: "Strict recorded arrival <= 60s grace",
          }),
        },
      ],
    } as BacktestJobRecord;

    const submitBacktestJob = vi.fn(async () => completedJob);
    const ctx = makeWorkbenchValue({ submitBacktestJob });

    render(
      <WorkbenchContext.Provider value={ctx}>
        <ResearchPanel />
      </WorkbenchContext.Provider>,
    );

    fireEvent.click(screen.getByTestId("research-tab-backtest"));
    const modeSelect = screen.getByTestId("backtest-availability-mode-select") as HTMLSelectElement;
    fireEvent.change(modeSelect, { target: { value: "strict_pit" } });
    fireEvent.click(screen.getByTestId("backtest-submit-btn"));

    await waitFor(() => {
      expect(submitBacktestJob).toHaveBeenCalledWith(
        expect.objectContaining({ availabilityMode: "strict_pit" }),
      );
    });
    const info = await screen.findByTestId("backtest-availability-info");
    expect(within(info).getByText(/strict_pit/i)).toBeTruthy();
    expect(info.textContent).toContain("Strict recorded arrival <= 60s grace");
  });

  it("M18: AgentReplayLabView submits availabilityMode and displays mode + assumption on session", async () => {
    const completedSession: AgentReplaySessionRecord = {
      sessionId: "ar-sess-1",
      instrumentId: BTC_PERP.instrumentId,
      timeframe: "1h",
      startTs: T1,
      endTs: T2,
      driverMode: "built_in_stochastic",
      status: "completed",
      progress: {
        currentRunIndex: 0,
        totalRuns: 1,
        wakeupsProcessed: 1,
        barsProcessed: 3,
        totalBars: 3,
        percent: 100,
      },
      createdTs: T1,
      completedTs: T2,
      anonymized: false,
      plannedRuns: 1,
      completedRuns: 1,
      availabilityMode: "strict_pit",
      availabilityAssumption: "Strict PIT arrival visibility enforced",
      request: {
        instrumentId: BTC_PERP.instrumentId,
        timeframe: "1h",
        startTs: T1,
        endTs: T2,
        warmupBars: 10,
        availabilityMode: "strict_pit",
        driverMode: "built_in_stochastic",
        triggerMode: "hybrid",
        decisionStrideBars: 4,
        thinkingLatencyMs: 5000,
        runs: 1,
        temperature: assertDecimalStr("0.7"),
        anonymize: { enabled: false },
        compareWithDeterministicBaseline: false,
        slippageModel: { mode: "fixed_bps", fixedBps: assertDecimalStr("5") },
        strategy: {
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("2"),
          takeProfitRR: assertDecimalStr("2"),
        },
      },
      pendingWakeup: null,
      runs: [
        {
          runIndex: 0,
          seed: 42,
          report: makeBacktestReport({
            availabilityMode: "strict_pit",
            availabilityAssumption: "Strict PIT arrival visibility enforced",
          }),
          traces: [],
          wakeupCount: 1,
          actionCounts: {
            HOLD: 1,
            OPEN_PLAN: 0,
            TIGHTEN_STOP: 0,
            REDUCE_POSITION: 0,
            CLOSE_POSITION: 0,
          },
          meanThinkingLatencyMs: 0,
        },
      ],
      activeRunTraces: [],
    } as unknown as AgentReplaySessionRecord;

    const createAgentReplaySession = vi.fn(async () => completedSession);
    const ctx = makeWorkbenchValue({ createAgentReplaySession });

    render(
      <WorkbenchContext.Provider value={ctx}>
        <AgentReplayLabView />
      </WorkbenchContext.Provider>,
    );

    const modeSelect = screen.getByTestId("agent-availability-mode-select") as HTMLSelectElement;
    fireEvent.change(modeSelect, { target: { value: "strict_pit" } });
    fireEvent.click(screen.getByTestId("agent-replay-submit-btn"));

    await waitFor(() => {
      expect(createAgentReplaySession).toHaveBeenCalledWith(
        expect.objectContaining({ availabilityMode: "strict_pit" }),
      );
    });
    const info = await screen.findByTestId("agent-availability-info");
    expect(within(info).getByText(/strict_pit/i)).toBeTruthy();
    expect(info.textContent).toContain("Strict PIT arrival visibility enforced");
  });
});
