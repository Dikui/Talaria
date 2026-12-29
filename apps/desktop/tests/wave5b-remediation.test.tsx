// @vitest-environment jsdom
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  sidePanels,
  widgetAttachments,
  type NativeIndicatorInfo,
  type WidgetContext,
} from "@talaria/vela/plugin";
import {
  Vela,
  type DrawingIntent,
  type IChartRenderer,
  type IDrawingsRendererPort,
  type IndicatorModel,
  type IndicatorRenderHandle,
  type MarketDataFeed,
  type OHLCV,
  type SerializedDrawing,
  type VisibleRange,
} from "@talaria/vela";
import {
  assertDecimalStr,
  type BacktestJobRecord,
  type BacktestReport,
  type ChartOverlay,
  type Instrument,
  type SnapshotReplayPayload,
} from "@talaria/types";
import { DrawingBridge } from "../src/chart/drawing-bridge.js";
import {
  VelaCellBridgeCoordinator,
  attachVelaCoreBridge,
  type SnapshotReplayState,
} from "../src/chart/vela-cell-bridge.js";
import {
  projectOverlaysForBarReplayCursor,
  unregisterTalariaNativeIndicators,
} from "../src/chart/vela-core-projections.js";
import { App } from "../src/renderer/App.js";
import { clearMultiTfClimateHudCache } from "../src/renderer/components/MultiTfClimateHudOverlay.js";
import {
  VelaWorkbenchHost,
  type VelaWorkbenchHostHandle,
  type VelaWorkspaceLike,
} from "../src/renderer/components/VelaWorkbenchHost.js";
import type { TalariaGatewayClient } from "../src/renderer/lib/gateway-client.js";
import { getWorkbenchMessages } from "../src/renderer/lib/i18n.js";
import type { VelaWorkspaceOptions } from "@talaria/vela/workspace";

const T1 = 1_700_000_000_000;
const H = 3_600_000;
const M = 60_000;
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
    runId: "bt-run-w5b",
    deterministicDigest: "digest-w5b",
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
      {
        ts: T1,
        equity: assertDecimalStr("10000"),
        buyAndHoldEquity: assertDecimalStr("10000"),
        drawdownPct: assertDecimalStr("0"),
      },
      {
        ts: T2,
        equity: assertDecimalStr("10500"),
        buyAndHoldEquity: assertDecimalStr("10300"),
        drawdownPct: assertDecimalStr("0"),
      },
    ],
    warnings: [],
    availabilityMode: "strict_pit",
    availabilityAssumption: "Strict recorded arrival clock (first arrival <= 60s grace).",
    ...overrides,
  } as BacktestReport;
}

function makeBars(count = 5, startTs = T1, stepMs = H): OHLCV[] {
  return Array.from({ length: count }, (_, i) => ({
    time: startTs + i * stepMs,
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
  let intentCb: ((intent: DrawingIntent) => void) | null = null;
  const rendererReadOnlySpy = vi.fn();
  const visibleRange: VisibleRange = {
    from: bars[0]?.time ?? T1,
    to: bars[bars.length - 1]?.time ?? T3,
  };
  const port: IDrawingsRendererPort = {
    setToolbar: vi.fn(),
    showToolbar: vi.fn(),
    setActiveTool: vi.fn(),
    syncDrawings: (docs) => {
      drawingsList.length = 0;
      for (const d of docs) {
        drawingsList.push({ ...d, anchors: d.anchors.map((a) => ({ ...a })) });
      }
    },
    setSelection: vi.fn(),
    openSettings: vi.fn(),
    onDrawingIntent: (cb) => {
      intentCb = cb;
      return () => {
        intentCb = null;
      };
    },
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
    name: "headless-wave5b",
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
    updateIndicator: (
      handle: IndicatorRenderHandle,
      patch: {
        kind: string;
        removed?: string[];
        added?: IndicatorModel["series"];
        fills?: IndicatorModel["fills"];
        backgrounds?: IndicatorModel["backgrounds"];
        labels?: IndicatorModel["labels"];
        boxes?: IndicatorModel["boxes"];
      },
    ) => {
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
    userDrawingsPort: port,
  } as unknown as IChartRenderer;

  const dataFeed: MarketDataFeed = {
    load: async () => bars.map((b) => ({ ...b })),
    subscribe: () => () => {},
  };
  const host = document.createElement("div");
  document.body.appendChild(host);
  const chart = new Vela(
    host,
    { symbol, timeframe, volume: false, bars: bars.length },
    { renderer, dataFeed },
  );
  return {
    chart,
    host,
    rendererReadOnlySpy,
    emitUserDrawing: (drawing: SerializedDrawing) => {
      intentCb?.({ kind: "create", doc: drawing });
    },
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

function createRealChartWorkspaceHarness(bars: OHLCV[] = makeBars(4)) {
  const replayListeners = new Map<string, Set<() => void>>();
  let replayActive = false;
  let headlessChart!: ReturnType<typeof makeHeadlessChart>;
  let replayStartMock = vi.fn(async () => {
    replayActive = true;
    for (const fn of replayListeners.get("replay:start") ?? []) fn();
  });

  const createWorkspace = (
    container: HTMLElement,
    options: VelaWorkspaceOptions,
  ): VelaWorkspaceLike => {
    const root = document.createElement("div");
    root.className = "vela-workspace";
    const panelsHost = document.createElement("div");
    panelsHost.className = "vela-ws-panels";
    const stripsHost = document.createElement("div");
    stripsHost.className = "vela-ws-strips";
    root.append(panelsHost, stripsHost);
    container.appendChild(root);

    headlessChart = makeHeadlessChart(BTC_PERP.instrumentId, "60", bars);
    const chartAsWidget = headlessChart.chart as unknown as WidgetContext["chart"];

    const ctx: WidgetContext = {
      chart: chartAsWidget,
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
      panels: {
        list: () => [],
        openId: () => null,
        isMaximized: () => false,
        onDidChange: () => () => {},
      },
      sidebar: {
        enabled: true,
        setBadge: vi.fn(),
        refresh: vi.fn(),
        isVisible: () => true,
        setVisible: vi.fn(),
      },
      fullscreen: { isOn: () => false, set: vi.fn(), onDidChange: () => () => {} },
    };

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
    const cell = {
      id: "c1",
      host: root,
      symbol: BTC_PERP.instrumentId,
      timeframe: "60",
      chart: headlessChart.chart,
    };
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
        start: replayStartMock,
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
          return () => {
            set?.delete(fn);
          };
        },
      } as unknown as VelaWorkspaceLike["replay"],
      cells: () => [cell] as unknown as ReturnType<VelaWorkspaceLike["cells"]>,
      active: cell as unknown as VelaWorkspaceLike["active"],
      chart: headlessChart.chart,
      setTheme: vi.fn(),
      setLocale: vi.fn(),
      setLayout: vi.fn(),
      on: vi.fn(() => () => {}),
      toast: vi.fn(),
      destroy: () => {
        for (const d of attDisposers) d();
        for (const d of panelDisposers) d();
        headlessChart.dispose();
        root.remove();
      },
    };
  };

  return {
    createWorkspace,
    getChart: () => headlessChart,
    getReplayStartMock: () => replayStartMock,
  };
}

function makeHorizontalDrawing(id: string, price = 50_200): SerializedDrawing {
  return {
    id,
    type: "hline",
    paneId: "price",
    visible: true,
    zIndex: 1,
    createdAt: T1,
    locked: false,
    anchors: [{ time: T1, price }],
    style: { lineColor: "#3b82f6", lineWidth: 1, lineStyle: "solid", fillOpacity: 0 },
  };
}

function makeBacktestJob(report: BacktestReport): BacktestJobRecord {
  return {
    jobId: "bt-job-w5b",
    instrumentId: report.instrumentId,
    timeframe: report.timeframe,
    startTs: report.startTs,
    endTs: report.endTs,
    status: "completed",
    progress: { totalSets: 1, completedSets: 1, percent: 100 },
    createdTs: T1,
    completedTs: T2,
    request: {
      instrumentId: report.instrumentId,
      timeframe: report.timeframe,
      startTs: report.startTs,
      endTs: report.endTs,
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
        report,
      },
    ],
  } as BacktestJobRecord;
}

afterEach(() => {
  cleanup();
  clearMultiTfClimateHudCache();
  unregisterTalariaNativeIndicators();
  vi.restoreAllMocks();
});

describe("Wave 5B Remediation (H15, M15, M16)", () => {
  it("H15: pre-await external lock blocks VelaCellBridge upsertOverlay while replaySnapshot HTTP hangs, and releases after failure", async () => {
    const snapDef = makeDeferred<SnapshotReplayPayload>();
    const upsertOverlay = vi.fn(async (ov: ChartOverlay) => ov);
    const ws = createRealChartWorkspaceHarness();
    const gw = makeGateway({
      replaySnapshot: vi.fn(() => snapDef.promise),
      upsertOverlay,
      listDrafts: vi.fn(async () => [
        {
          draftId: "d-h15",
          instrumentId: BTC_PERP.instrumentId,
          snapshotId: "snap-hang",
          kind: "market_brief" as const,
          title: "Hanging Snapshot Draft",
          rationale: "test",
          evidenceRefs: ["snap-hang#bar"],
          payload: { summary: "test" },
          source: "AI" as const,
          principal: "EXTERNAL_AGENT" as const,
          status: "PENDING_REVIEW" as const,
          createdTs: T1,
        },
      ]),
    });

    const setReadOnlySpy = vi.spyOn(DrawingBridge.prototype, "setReadOnly");
    let capturedBridge: VelaCellBridgeCoordinator | null = null;
    const origSetExternalLock = VelaCellBridgeCoordinator.prototype.setExternalReplayLocked;
    vi.spyOn(VelaCellBridgeCoordinator.prototype, "setExternalReplayLocked").mockImplementation(
      function (this: VelaCellBridgeCoordinator, locked: boolean) {
        capturedBridge = this;
        return origSetExternalLock.call(this, locked);
      },
    );

    render(
      <App
        gatewayClient={gw}
        initialLocale="en"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    const snapBtn = await screen.findByText(getWorkbenchMessages("en").snapshotBtn("snap-hang"));
    await ws.getChart().chart.ready();
    await waitFor(() => {
      expect(capturedBridge).not.toBeNull();
    });

    // Positive control: live drawing persists via DrawingBridge -> VelaCellBridge -> upsertOverlay.
    act(() => {
      ws.getChart().emitUserDrawing(makeHorizontalDrawing("draw-live-ok", 50_100));
    });
    await waitFor(() => {
      expect(upsertOverlay).toHaveBeenCalledTimes(1);
    });
    setReadOnlySpy.mockClear();

    fireEvent.click(snapBtn);

    // Synchronously BEFORE the very first await (even while replayExiterRef / replaySnapshot is pending),
    // VelaCellBridge MUST already be write-locked and reject canvas drawing persistence.
    expect(setReadOnlySpy).toHaveBeenCalledWith(true);

    act(() => {
      ws.getChart().emitUserDrawing(makeHorizontalDrawing("draw-before-http", 50_150));
    });
    await waitFor(() => {
      expect(gw.replaySnapshot).toHaveBeenCalledWith("snap-hang");
    });

    // And while replaySnapshot HTTP promise continues hanging (focusedReplay is still null),
    // VelaCellBridge remains locked and rejects both DrawingIntent AND direct handleCreateOverlay.
    act(() => {
      ws.getChart().emitUserDrawing(makeHorizontalDrawing("draw-during-hang", 50_250));
    });
    const bridgeInternal = capturedBridge as unknown as {
      cellBindings: Map<string, unknown>;
      handleCreateOverlay(record: unknown, input: unknown): Promise<ChartOverlay | null>;
    };
    const firstBinding = bridgeInternal.cellBindings.values().next().value;
    const directRes = await bridgeInternal.handleCreateOverlay(firstBinding, {
      overlayId: "ov-direct-during-hang",
      kind: "key_level",
      title: "Direct",
      geometry: { kind: "key_level", price: assertDecimalStr("50250"), startTs: T1 },
    });
    expect(directRes).toBeNull();
    await new Promise((r) => setTimeout(r, 25));
    expect(upsertOverlay).toHaveBeenCalledTimes(1);

    // Reject pending replaySnapshot -> external lock releases cleanly and live drawing persists again.
    snapDef.reject(new Error("snapshot timeout"));
    await waitFor(() => {
      expect(screen.getByTestId("gateway-error-banner").textContent).toContain("snapshot timeout");
    });

    act(() => {
      ws.getChart().emitUserDrawing(makeHorizontalDrawing("draw-after-reject", 50_300));
    });
    await waitFor(() => {
      expect(upsertOverlay).toHaveBeenCalledTimes(2);
    });
  });

  it("H15: VelaWorkbenchHost propagates lock via both isReplayLocked prop and imperative ref handle", async () => {
    const upsertOverlay = vi.fn(async (ov: ChartOverlay) => ov);
    const ws = createRealChartWorkspaceHarness();
    const gw = makeGateway({ upsertOverlay });
    const hostRef = createRef<VelaWorkbenchHostHandle>();

    const { rerender } = render(
      <VelaWorkbenchHost
        ref={hostRef}
        gatewayClient={gw}
        venues={[]}
        instruments={[BTC_PERP]}
        theme="dark"
        locale="en"
        initialSymbol={BTC_PERP.instrumentId}
        initialTimeframe="1h"
        isReplayLocked={false}
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    await ws.getChart().chart.ready();

    // Positive control while unlocked
    act(() => {
      ws.getChart().emitUserDrawing(makeHorizontalDrawing("draw-initially-unlocked", 50_100));
    });
    await waitFor(() => {
      expect(upsertOverlay).toHaveBeenCalledTimes(1);
    });

    // Imperative handle locks immediately
    hostRef.current?.setExternalReplayLocked(true);
    act(() => {
      ws.getChart().emitUserDrawing(makeHorizontalDrawing("draw-ref-locked", 50_150));
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(upsertOverlay).toHaveBeenCalledTimes(1);

    // Unlock via imperative handle, then lock via React prop
    hostRef.current?.setExternalReplayLocked(false);
    act(() => {
      ws.getChart().emitUserDrawing(makeHorizontalDrawing("draw-ref-unlocked", 50_200));
    });
    await waitFor(() => {
      expect(upsertOverlay).toHaveBeenCalledTimes(2);
    });

    const setReadOnlySpy = vi.spyOn(DrawingBridge.prototype, "setReadOnly");
    rerender(
      <VelaWorkbenchHost
        ref={hostRef}
        gatewayClient={gw}
        venues={[]}
        instruments={[BTC_PERP]}
        theme="dark"
        locale="en"
        initialSymbol={BTC_PERP.instrumentId}
        initialTimeframe="1h"
        isReplayLocked={true}
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );
    await waitFor(() => {
      expect(setReadOnlySpy).toHaveBeenLastCalledWith(true);
    });
    act(() => {
      ws.getChart().emitUserDrawing(makeHorizontalDrawing("draw-prop-locked", 50_250));
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(upsertOverlay).toHaveBeenCalledTimes(2);
  });

  it("M15: switching from active snapshot replay into matching backtest replay succeeds when bridge emits exiting -> idle", async () => {
    const report = makeBacktestReport({ runId: "bt-m15", endTs: T2 });
    const completedJob = makeBacktestJob(report);
    const observedPhases: string[] = [];
    const origSetReadOnly = DrawingBridge.prototype.setReadOnly;
    const readOnlyCallsDuringSwitch: boolean[] = [];
    let recordingSwitch = false;
    vi.spyOn(DrawingBridge.prototype, "setReadOnly").mockImplementation(function (
      this: DrawingBridge,
      readOnly: boolean,
    ) {
      if (recordingSwitch) readOnlyCallsDuringSwitch.push(readOnly);
      return origSetReadOnly.call(this, readOnly);
    });

    const ws = createRealChartWorkspaceHarness();
    const gw = makeGateway({
      replaySnapshot: vi.fn(async (id: string) => makeSnapshotPayload(id, T2)),
      listDrafts: vi.fn(async () => [
        {
          draftId: "d-m15",
          instrumentId: BTC_PERP.instrumentId,
          snapshotId: "snap-m15",
          kind: "market_brief" as const,
          title: "Snapshot Before Backtest",
          rationale: "test",
          evidenceRefs: ["snap-m15#bar"],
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

    const origCreate = ws.createWorkspace;
    const createWorkspaceWithAsyncSetMarket = (
      container: HTMLElement,
      options: VelaWorkspaceOptions,
    ): VelaWorkspaceLike => {
      const built = origCreate(container, options);
      const chart = built.chart as unknown as Vela;
      const origSetMarket = chart.setMarket.bind(chart);
      vi.spyOn(chart, "setMarket").mockImplementation(async (opts) => {
        await Promise.resolve();
        return origSetMarket(opts);
      });
      return built;
    };

    const origProtoExit = (
      await import("../src/chart/vela-cell-bridge.js")
    ).VelaCellBridgeCoordinator.prototype;
    const origUpdateState = (
      origProtoExit as unknown as {
        updateSnapshotReplayState(next: SnapshotReplayState): void;
      }
    ).updateSnapshotReplayState;
    const stateSpy = vi
      .spyOn(
        origProtoExit as unknown as {
          updateSnapshotReplayState(next: SnapshotReplayState): void;
        },
        "updateSnapshotReplayState",
      )
      .mockImplementation(function (this: unknown, next: SnapshotReplayState) {
        if (recordingSwitch && next.phase) {
          observedPhases.push(next.phase);
        }
        return origUpdateState.call(this, next);
      });

    render(
      <App
        gatewayClient={gw}
        initialLocale="en"
        canMountWorkspace={() => true}
        createWorkspace={createWorkspaceWithAsyncSetMarket}
      />,
    );

    const snapBtn = await screen.findByText(getWorkbenchMessages("en").snapshotBtn("snap-m15"));
    fireEvent.click(snapBtn);

    await waitFor(() => {
      expect(screen.getByTestId("vela-snapshot-replay-banner")).toBeTruthy();
    });

    // Switch into Lab -> Backtest and trigger matching backtest chart replay
    fireEvent.click(screen.getByTestId("workspace-tab-lab"));
    fireEvent.click(await screen.findByTestId("research-tab-backtest"));
    const btBtn = await screen.findByTestId("backtest-chart-replay-btn");

    recordingSwitch = true;
    fireEvent.click(btBtn);

    await waitFor(() => {
      expect(screen.getByTestId("vela-backtest-replay-banner")).toBeTruthy();
    });
    expect(screen.queryByTestId("vela-snapshot-replay-banner")).toBeNull();
    // Confirm the real bridge actually fired exiting -> idle during the switch
    expect(observedPhases).toContain("exiting");
    expect(observedPhases).toContain("idle");
    // Confirm drawings stayed locked (never unlocked to false) throughout the exiting -> idle -> backtest handoff
    expect(readOnlyCallsDuringSwitch).not.toContain(false);

    stateSpy.mockRestore();
  });

  it("M16: projectOverlaysForBarReplayCursor enforces exact endTs cutoff when cursorIsAbsoluteCutoff is true", () => {
    const endTs = 120_000;
    const overlays: ChartOverlay[] = [
      {
        overlayId: "human-exact",
        instrumentId: BTC_PERP.instrumentId,
        kind: "key_level",
        source: "HUMAN",
        title: "At endTs",
        geometry: { kind: "key_level", price: assertDecimalStr("50000"), startTs: 0 },
        lineage: [],
        createdTs: 50_000,
        updatedTs: 120_000,
        active: true,
      },
      {
        overlayId: "human-plus-1ms",
        instrumentId: BTC_PERP.instrumentId,
        kind: "key_level",
        source: "HUMAN",
        title: "At endTs + 1",
        geometry: { kind: "key_level", price: assertDecimalStr("50100"), startTs: 0 },
        lineage: [],
        createdTs: 50_000,
        updatedTs: 120_001,
        active: true,
      },
      {
        overlayId: "human-r2-counterexample",
        instrumentId: BTC_PERP.instrumentId,
        kind: "key_level",
        source: "HUMAN",
        title: "Edited at 135s",
        geometry: { kind: "key_level", price: assertDecimalStr("50200"), startTs: 0 },
        lineage: [],
        createdTs: 50_000,
        updatedTs: 135_000,
        active: true,
      },
      {
        overlayId: "ai-exact",
        instrumentId: BTC_PERP.instrumentId,
        kind: "key_level",
        source: "AI",
        title: "AI at endTs",
        geometry: { kind: "key_level", price: assertDecimalStr("50300"), startTs: 0 },
        lineage: [],
        createdTs: 50_000,
        updatedTs: 120_000,
        active: true,
      },
      {
        overlayId: "ai-plus-1ms",
        instrumentId: BTC_PERP.instrumentId,
        kind: "key_level",
        source: "AI",
        title: "AI at endTs + 1",
        geometry: { kind: "key_level", price: assertDecimalStr("50400"), startTs: 0 },
        lineage: [],
        createdTs: 50_000,
        updatedTs: 120_001,
        active: true,
      },
    ];

    // Absolute cutoff (backtest endTs / snapshot cutoffTs): NO +1 timeframeMs shift
    const absoluteProjected = projectOverlaysForBarReplayCursor(overlays, endTs, {
      timeframe: "1m",
      cursorIsAbsoluteCutoff: true,
    });
    expect(absoluteProjected.map((o) => o.overlayId)).toEqual(["human-exact", "ai-exact"]);

    // Bar-by-bar replay bar-open cursor (default): converts 120_000 (1m) -> 180_000 close
    const barOpenProjected = projectOverlaysForBarReplayCursor(overlays, endTs, {
      timeframe: "1m",
    });
    expect(barOpenProjected.map((o) => o.overlayId)).toContain("human-r2-counterexample");
  });

  it("M16: multi-pane 1m + 1h backtest replay enforces exact endTs=120000 without timeframe shift on either pane", async () => {
    const bars1m = makeBars(5, 0, M);
    const bars1h = makeBars(3, 0, H);
    const h1m = makeHeadlessChart(BTC_PERP.instrumentId, "1", bars1m);
    const h1h = makeHeadlessChart(BTC_PERP.instrumentId, "60", bars1h);
    await Promise.all([h1m.chart.ready(), h1h.chart.ready()]);

    const overlays: ChartOverlay[] = [
      {
        overlayId: "ov-at-end",
        instrumentId: BTC_PERP.instrumentId,
        kind: "key_level",
        source: "HUMAN",
        title: "At 120000",
        geometry: { kind: "key_level", price: assertDecimalStr("50000"), startTs: 0 },
        lineage: [],
        createdTs: 50_000,
        updatedTs: 120_000,
        active: true,
      },
      {
        overlayId: "ov-end-plus-1",
        instrumentId: BTC_PERP.instrumentId,
        kind: "key_level",
        source: "HUMAN",
        title: "At 120001",
        geometry: { kind: "key_level", price: assertDecimalStr("50100"), startTs: 0 },
        lineage: [],
        createdTs: 50_000,
        updatedTs: 120_001,
        active: true,
      },
      {
        overlayId: "ov-edited-135s",
        instrumentId: BTC_PERP.instrumentId,
        kind: "key_level",
        source: "HUMAN",
        title: "Edited 135000",
        geometry: { kind: "key_level", price: assertDecimalStr("50200"), startTs: 0 },
        lineage: [],
        createdTs: 50_000,
        updatedTs: 135_000,
        active: true,
      },
    ];

    const cell1m = { id: "c1m", chart: h1m.chart, symbol: BTC_PERP.instrumentId, timeframe: "1" };
    const cell1h = { id: "c1h", chart: h1h.chart, symbol: BTC_PERP.instrumentId, timeframe: "60" };
    const ws = {
      replay: {
        state: {
          active: false,
          playing: false,
          cursorTime: null,
          remaining: 0,
          nextTime: null,
          intervalMs: 1000,
        },
        start: async () => {},
        stop: () => {},
        on: () => () => {},
      },
      cells: () => [cell1m, cell1h],
      active: cell1m,
      chart: h1m.chart,
      on: () => () => {},
    };
    const gw = makeGateway({
      listOverlays: async () => overlays,
    });
    const bridge = attachVelaCoreBridge(ws as never, {
      instruments: [BTC_PERP],
      gatewayClient: gw,
    });
    await bridge.refreshAll();

    // All three overlays visible in live mode
    expect(bridge.getCellOverlaySnapshot("c1m")?.overlays.map((o) => o.overlayId)).toEqual([
      "ov-at-end",
      "ov-end-plus-1",
      "ov-edited-135s",
    ]);
    expect(bridge.getCellOverlaySnapshot("c1h")?.overlays.map((o) => o.overlayId)).toEqual([
      "ov-at-end",
      "ov-end-plus-1",
      "ov-edited-135s",
    ]);

    bridge.enterBacktestTradeReplay(
      makeBacktestReport({ timeframe: "1m", startTs: 0, endTs: 120_000 }),
      "c1m",
    );

    // Exact cutoff on BOTH 1m and 1h panes: 120_000 visible, 120_001 and 135_000 hidden!
    expect(bridge.getCellOverlaySnapshot("c1m")?.overlays.map((o) => o.overlayId)).toEqual([
      "ov-at-end",
    ]);
    expect(bridge.getCellOverlaySnapshot("c1h")?.overlays.map((o) => o.overlayId)).toEqual([
      "ov-at-end",
    ]);

    bridge.detach();
    h1m.dispose();
    h1h.dispose();
  });
});
