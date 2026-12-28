// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  Vela,
  sharedBarStore,
  type DrawingIntent,
  type IChartRenderer,
  type IDrawingsRendererPort,
  type IndicatorModel,
  type IndicatorRenderHandle,
  type MarketDataFeed,
  type OHLCV,
  type ScenePatch,
  type SerializedDrawing,
} from "@talaria/vela";
import {
  drawingActions,
  registerNativeIndicator,
  unregisterNativeIndicator,
  type WidgetContext,
} from "@talaria/vela/plugin";
import type { VelaWorkspaceOptions, WorkspaceEventMap } from "@talaria/vela/workspace";
import {
  TIMEFRAMES,
  assertDecimalStr,
  type AlertRule,
  type BacktestReport,
  type BarRecord,
  type ChartOverlay,
  type DerivativeRecord,
  type Instrument,
  type PluginInstanceDescriptor,
  type PointInTimeView,
  type ProposalDraft,
  type SnapshotReplayPayload,
  type Timeframe,
  type VenueDataCapability,
  type VenueDescriptor,
} from "@talaria/types";
import {
  TALARIA_CREATE_STRUCTURE_ALERT_ACTION_ID,
  type VelaWorkspaceCellLike,
} from "../src/chart/vela-cell-bridge.js";
import {
  BACKTEST_TRADES_NATIVE_TYPE,
  SNAPSHOT_REPLAY_NATIVE_TYPE,
  unregisterTalariaNativeIndicators,
} from "../src/chart/vela-core-projections.js";
import {
  TALARIA_ACTION_IDS,
  ensureTalariaWorkspaceChromeRegistered,
} from "../src/chart/vela-workspace-chrome.js";
import { mountFakeVelaTopbar } from "./helpers/fake-vela-topbar.js";
import { App } from "../src/renderer/App.js";
import {
  VelaWorkbenchHost,
  toVelaLocale,
  type VelaWorkspaceLike,
} from "../src/renderer/components/VelaWorkbenchHost.js";
import {
  WorkbenchContext,
  type WorkbenchContextValue,
} from "../src/renderer/context/WorkbenchContext.js";
import type { PluginDescriptor, TalariaGatewayClient } from "../src/renderer/lib/gateway-client.js";
import { getWorkbenchMessages } from "../src/renderer/lib/i18n.js";

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class ResizeObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    };
  }
});

afterEach(() => {
  cleanup();
  unregisterTalariaNativeIndicators();
  window.localStorage.clear();
});

const VENUES: readonly VenueDescriptor[] = [
  {
    venue: "binance",
    displayName: "Binance",
    shortName: "Binance",
    category: "crypto",
    supportedContractTypes: ["perpetual", "spot"],
    status: "ACTIVE",
  },
  {
    venue: "okx",
    displayName: "OKX",
    shortName: "OKX",
    category: "crypto",
    supportedContractTypes: ["perpetual", "spot"],
    status: "ACTIVE",
  },
  {
    venue: "bybit",
    displayName: "Bybit",
    shortName: "Bybit",
    category: "crypto",
    supportedContractTypes: ["perpetual"],
    status: "RESERVED",
  },
];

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
    instrumentId: "OKX:BTC-USDT-PERP",
    venue: "okx",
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
];

const VENUE_CAPS: readonly VenueDataCapability[] = [
  {
    venue: "binance",
    displayName: "Binance",
    status: "ACTIVE",
    supportedContractTypes: ["perpetual", "spot"],
    bars: {
      supportedTimeframes: [...TIMEFRAMES],
      supportsTakerBuyInBars: true,
      note: "Binance",
    },
    derivatives: [],
    summaryNote: "Binance",
  },
];

function makeSampleBars(instrumentId = "BINANCE:BTC-USDT-PERP"): BarRecord[] {
  const baseTs = 1_700_000_000_000;
  return [0, 1, 2, 3].map((i) => ({
    instrumentId,
    timeframe: "1h",
    tsEvent: baseTs + i * 3_600_000,
    tsAvailable: baseTs + (i + 1) * 3_600_000,
    open: assertDecimalStr(String(50000 + i * 20)),
    high: assertDecimalStr(String(50040 + i * 20)),
    low: assertDecimalStr(String(49980 + i * 20)),
    close: assertDecimalStr(String(50010 + i * 20)),
    volume: assertDecimalStr("25.0"),
    isClosed: true,
  }));
}

function makeFakeGatewayClient(instruments: readonly Instrument[] = INSTRUMENTS) {
  const sampleBars = makeSampleBars();
  const queryBars = vi.fn(
    async (
      instrumentId: string,
      timeframe: Timeframe,
      cutoffTs = Date.now(),
    ): Promise<PointInTimeView> => ({
      instrument:
        instruments.find((i) => i.instrumentId === instrumentId) ?? INSTRUMENTS[0]!,
      timeframe,
      cutoffTs,
      bars: sampleBars.map((b) => ({ ...b, instrumentId, timeframe })),
      derivatives: [],
    }),
  );

  const client = {
    getConnectionInfo: vi.fn(() => ({
      baseUrl: "http://127.0.0.1:41999",
      wsUrl: "ws://127.0.0.1:41999",
      humanToken: "test-token",
    })),
    listVenues: vi.fn(async () => VENUES),
    listVenueCapabilities: vi.fn(async () => VENUE_CAPS),
    discoverVenueInstruments: vi.fn(async (venue: string) =>
      instruments.filter((i) => i.venue === venue),
    ),
    selectVenueInstrument: vi.fn(
      async (_venue: string, instrumentId: string) =>
        instruments.find((i) => i.instrumentId === instrumentId) ?? INSTRUMENTS[0]!,
    ),
    listInstruments: vi.fn(async () => instruments),
    queryBars,
    computeChartState: vi.fn(async (instrumentId: string, timeframe: Timeframe, cutoffTs = Date.now()) => ({
      instrumentId,
      timeframe,
      cutoffTs,
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [],
      signals: [],
      activePlugins: [],
    })),
    listPlugins: vi.fn(async () => []),
    setPluginConfig: vi.fn(),
    listOverlays: vi.fn(async () => []),
    upsertOverlay: vi.fn(),
    editOverlayAsHuman: vi.fn(),
    listDrafts: vi.fn(async () => []),
    reviewDraft: vi.fn(),
    listAlertRules: vi.fn(async () => []),
    upsertAlertRule: vi.fn(),
    disableAlertRule: vi.fn(),
    listAlertTriggers: vi.fn(async () => []),
    listSnapshots: vi.fn(async () => []),
    getSnapshot: vi.fn(async () => null),
    listAuditRecords: vi.fn(async () => []),
    getSystemState: vi.fn(async () => ({ mode: "ANALYSIS_ONLY" as const, tsUtc: Date.now() })),
    triggerLatchingStop: vi.fn(),
    releaseLatchingStop: vi.fn(),
    getLatestDerivatives: vi.fn(async () => ({})),
    getFeedStatuses: vi.fn(async () => []),
    setFocusedStreams: vi.fn(async (targets) => ({ targets })),
    listDownloadJobs: vi.fn(async () => []),
    listLocalDatasets: vi.fn(async () => []),
    getViewingCacheStats: vi.fn(async () => ({
      instrumentIds: [],
      instrumentCount: 0,
      barCount: 0,
      derivativeCount: 0,
      totalRowCount: 0,
      bytesOnDisk: 0,
      maxRetentionDays: 30,
      maxBarsPerInstrument: 50_000,
    })),
    listPinnedCollectors: vi.fn(async () => ({ instrumentIds: [] })),
    subscribeEvents: vi.fn(() => () => {}),
  } as unknown as TalariaGatewayClient;

  return { client, queryBars };
}

function createSpyWorkspace() {
  const replayListeners = new Map<string, Set<(payload?: unknown) => void>>();
  let replayActive = false;
  let replayPlaying = false;
  let replayCursor: number | null = null;
  let replayRemaining = 0;

  const emitReplay = (event: string, payload?: unknown) => {
    for (const cb of replayListeners.get(event) ?? []) {
      cb(payload);
    }
  };

  const setTheme = vi.fn();
  const setLocale = vi.fn();
  const setLayout = vi.fn();
  const destroy = vi.fn();
  const registerProvider = vi.fn();
  const getState = vi.fn(() => ({ version: 1 as const, layout: "1", charts: [] }));
  const applyState = vi.fn();

  const replay = {
    start: vi.fn(async ({ from }: { from: number }) => {
      replayActive = true;
      replayPlaying = false;
      replayCursor = from;
      replayRemaining = 3;
      emitReplay("replay:start", { cursorTime: from, remaining: 3 });
    }),
    step: vi.fn(() => {
      if (!replayActive || replayRemaining <= 0) return false;
      replayCursor = (replayCursor ?? 1_700_000_000_000) + 3_600_000;
      replayRemaining -= 1;
      emitReplay("replay:step", { cursorTime: replayCursor, remaining: replayRemaining });
      return true;
    }),
    stepUpdate: vi.fn(() => true),
    play: vi.fn(() => {
      replayPlaying = true;
      emitReplay("replay:play", { intervalMs: 1000 });
    }),
    pause: vi.fn(() => {
      replayPlaying = false;
      emitReplay("replay:pause");
    }),
    stop: vi.fn(() => {
      replayActive = false;
      replayPlaying = false;
      replayCursor = null;
      replayRemaining = 0;
      emitReplay("replay:end", { reason: "stopped" });
    }),
    get state() {
      return {
        active: replayActive,
        playing: replayPlaying,
        cursorTime: replayCursor,
        remaining: replayRemaining,
        nextTime: replayCursor ? replayCursor + 3_600_000 : null,
        intervalMs: 1000,
      };
    },
    get bounds() {
      return { first: 1_700_000_000_000, last: 1_700_010_800_000 };
    },
    on: vi.fn((event: string, cb: (payload?: unknown) => void) => {
      let set = replayListeners.get(event);
      if (!set) {
        set = new Set();
        replayListeners.set(event, set);
      }
      set.add(cb);
      return () => set.delete(cb);
    }),
  };

  let capturedOptions: VelaWorkspaceOptions | null = null;
  const createWorkspace = vi.fn(
    (container: HTMLElement, options: VelaWorkspaceOptions): VelaWorkspaceLike => {
      capturedOptions = options;
      const root = document.createElement("div");
      root.className = "vela-workspace";
      container.appendChild(root);

      const cells = [
        {
          id: "c1",
          symbol: options.cells?.c1?.symbol ?? "BINANCE:BTC-USDT-PERP",
          timeframe: options.cells?.c1?.timeframe ?? "60",
          chart: {
            on: vi.fn(() => () => {}),
            data: { registerProvider },
          },
        },
        {
          id: "c2",
          symbol: options.cells?.c2?.symbol ?? "OKX:BTC-USDT-PERP",
          timeframe: options.cells?.c2?.timeframe ?? "15",
          chart: {
            on: vi.fn(() => () => {}),
            data: { registerProvider },
          },
        },
      ];
      ensureTalariaWorkspaceChromeRegistered();
      const cleanupTopbar = mountFakeVelaTopbar(root, cells[0]!.chart);

      return {
        root,
        replay: replay as unknown as VelaWorkspaceLike["replay"],
        cells: () => cells as unknown as ReturnType<VelaWorkspaceLike["cells"]>,
        active: {
          ...cells[0]!,
          setSymbol: vi.fn(),
        } as unknown as VelaWorkspaceLike["active"],
        chart: cells[0]!.chart as unknown as VelaWorkspaceLike["chart"],
        setTheme,
        setLocale,
        setLayout,
        getState,
        applyState,
        on: vi.fn(() => () => {}),
        destroy: vi.fn(() => {
          cleanupTopbar();
          destroy();
        }),
      };
    },
  );

  return {
    createWorkspace,
    getOptions: () => capturedOptions,
    setTheme,
    setLocale,
    getState,
    applyState,
    replay,
    registerProvider,
    destroy,
  };
}

describe("VelaWorkbenchHost", () => {
  it("never imports @luxalgo/vela/providers/* or @luxalgo/vela-pinets", () => {
    const providerSrc = readFileSync(
      path.resolve(__dirname, "../src/chart/talaria-data-provider.ts"),
      "utf8",
    );
    const hostSrc = readFileSync(
      path.resolve(__dirname, "../src/renderer/components/VelaWorkbenchHost.tsx"),
      "utf8",
    );
    const projectionsSrc = readFileSync(
      path.resolve(__dirname, "../src/chart/vela-core-projections.ts"),
      "utf8",
    );
    const bridgeSrc = readFileSync(
      path.resolve(__dirname, "../src/chart/vela-cell-bridge.ts"),
      "utf8",
    );
    const chromeSrc = readFileSync(
      path.resolve(__dirname, "../src/chart/vela-workspace-chrome.ts"),
      "utf8",
    );

    for (const src of [providerSrc, hostSrc, projectionsSrc, bridgeSrc, chromeSrc]) {
      expect(src).not.toMatch(/@luxalgo\/vela\/providers\//);
      expect(src).not.toMatch(/@luxalgo\/vela-pinets/);
    }
  });

  it("mounts VelaWorkspace with gateway providers, default single-view layout, sync, theme, and zh-Hans/en locale", async () => {
    const { client, queryBars } = makeFakeGatewayClient();
    const spy = createSpyWorkspace();

    const { rerender } = render(
      <VelaWorkbenchHost
        gatewayClient={client}
        venues={VENUES}
        venueCapabilities={VENUE_CAPS}
        instruments={INSTRUMENTS}
        theme="dark"
        locale="en"
        canMountWorkspace={() => true}
        createWorkspace={spy.createWorkspace}
      />,
    );

    expect(spy.createWorkspace).toHaveBeenCalledTimes(1);
    const opts = spy.getOptions()!;
    expect(opts.timezone).toBe("Asia/Shanghai");
    expect(opts.layout).toBe("1");
    expect(opts.sidebar).toBe(true);
    expect(opts.drawingToolbar).toBe(true);
    expect(opts.sync).toEqual({ crosshair: true, drawings: true });
    expect(opts.theme).toBe("dark");
    expect(opts.locale).toBe("en");
    expect(Object.keys(opts.providers ?? {}).sort()).toEqual(["binance", "okx"]);

    // Verify provider returned by factory routes strictly through gatewayClient
    const binanceProvider = opts.providers!.binance!();
    const bars = await binanceProvider.getBars("BTC-USDT-PERP", "60", { limit: 4 });
    expect(bars.length).toBe(4);
    expect(queryBars).toHaveBeenCalledWith(
      "BINANCE:BTC-USDT-PERP",
      "1h",
      expect.any(Number),
      4,
      false,
      undefined,
      expect.any(AbortSignal),
      undefined,
      { awaitTailCatchup: true, includeForming: true },
    );

    // Theme & locale live sync
    rerender(
      <VelaWorkbenchHost
        gatewayClient={client}
        venues={VENUES}
        venueCapabilities={VENUE_CAPS}
        instruments={INSTRUMENTS}
        theme="light"
        locale="zh-CN"
        canMountWorkspace={() => true}
        createWorkspace={spy.createWorkspace}
      />,
    );

    expect(spy.createWorkspace).toHaveBeenCalledTimes(1);
    expect(spy.setTheme).toHaveBeenCalledWith("light");
    expect(spy.setLocale).toHaveBeenCalledWith("zh-Hans");
    expect(toVelaLocale("zh-CN")).toBe("zh-Hans");
    expect(toVelaLocale("en")).toBe("en");
    expect(screen.getByTestId("vela-workbench-host").getAttribute("data-theme")).toBe("light");
    expect(screen.getByTestId("vela-workbench-host").getAttribute("data-locale")).toBe("zh-Hans");

    // Vela attribution moved to App statusbar right (no standalone footer row inside VelaWorkbenchHost)
    expect(screen.queryByTestId("vela-attribution")).toBeNull();
    expect(spy.registerProvider).not.toHaveBeenCalled();
  });

  it("forwards explicit initialLayout prop to VelaWorkspace", () => {
    const { client } = makeFakeGatewayClient();
    const spy = createSpyWorkspace();

    render(
      <VelaWorkbenchHost
        gatewayClient={client}
        venues={VENUES}
        venueCapabilities={VENUE_CAPS}
        instruments={INSTRUMENTS}
        theme="dark"
        locale="en"
        initialLayout="4"
        canMountWorkspace={() => true}
        createWorkspace={spy.createWorkspace}
      />,
    );

    expect(spy.createWorkspace).toHaveBeenCalledTimes(1);
    expect(spy.getOptions()!.layout).toBe("4");
  });

  it("defers VelaWorkspace mount during initial bootstrap and registers loaded venues once without calling chart.data.registerProvider", () => {
    const { client } = makeFakeGatewayClient();
    const spy = createSpyWorkspace();
    const loadingCtx = { ...makeWorkbenchContextForHost(), loading: true };
    const readyCtx = { ...loadingCtx, loading: false };

    const { rerender } = render(
      <WorkbenchContext.Provider value={loadingCtx}>
        <VelaWorkbenchHost
          gatewayClient={client}
          venues={[]}
          instruments={[]}
          theme="dark"
          locale="en"
          canMountWorkspace={() => true}
          createWorkspace={spy.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    expect(spy.createWorkspace).not.toHaveBeenCalled();
    expect(spy.registerProvider).not.toHaveBeenCalled();

    rerender(
      <WorkbenchContext.Provider value={readyCtx}>
        <VelaWorkbenchHost
          gatewayClient={client}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="en"
          canMountWorkspace={() => true}
          createWorkspace={spy.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    expect(spy.createWorkspace).toHaveBeenCalledTimes(1);
    expect(Object.keys(spy.getOptions()?.providers ?? {}).sort()).toEqual(["binance", "okx"]);
    expect(spy.registerProvider).not.toHaveBeenCalled();
  });

  it("drives multi-chart workspace.replay controls", async () => {
    const { client } = makeFakeGatewayClient();
    const spy = createSpyWorkspace();

    render(
      <VelaWorkbenchHost
        gatewayClient={client}
        venues={VENUES}
        instruments={INSTRUMENTS}
        theme="dark"
        locale="en"
        canMountWorkspace={() => true}
        createWorkspace={spy.createWorkspace}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId(`vela-topbar-action-${TALARIA_ACTION_IDS.replay}`));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("vela-replay-toggle"));
    });
    expect(spy.replay.start).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("vela-bar-replay-banner")).toBeTruthy();
    expect(screen.getByTestId("vela-replay-play")).toBeTruthy();
    expect(screen.getByTestId("vela-replay-step")).toBeTruthy();

    fireEvent.click(screen.getByTestId("vela-replay-play"));
    expect(spy.replay.play).toHaveBeenCalledWith(1000);

    fireEvent.click(screen.getByTestId("vela-replay-step"));
    expect(spy.replay.step).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(screen.getByTestId("vela-bar-replay-exit"));
    });
    expect(spy.replay.stop).toHaveBeenCalledTimes(1);
  });

  it("renders empty-instruments state and headless fallback cleanly with attribution", () => {
    const { client } = makeFakeGatewayClient([]);
    const onOpenDownloads = vi.fn();

    render(
      <VelaWorkbenchHost
        gatewayClient={client}
        venues={VENUES}
        instruments={[]}
        theme="dark"
        locale="zh-CN"
        onOpenDownloads={onOpenDownloads}
        canMountWorkspace={() => false}
      />,
    );

    expect(screen.getByTestId("vela-empty-instruments")).toBeTruthy();
    expect(screen.getByTestId("vela-workspace-fallback")).toBeTruthy();
    expect(screen.getByTestId("vela-fallback-providers").textContent).toContain("数据源：binance、okx");
    expect(screen.queryByTestId("vela-attribution")).toBeNull();

    fireEvent.click(screen.getByText("历史数据下载"));
    expect(onOpenDownloads).toHaveBeenCalledTimes(1);
  });

  it("renders VelaWorkbenchHost as the sole Workbench in App.tsx without legacy dockview toggle and syncs locale/theme", async () => {
    const { client } = makeFakeGatewayClient();
    const spy = createSpyWorkspace();
    render(
      <App
        gatewayClient={client}
        initialLocale="en"
        canMountWorkspace={() => true}
        createWorkspace={spy.createWorkspace}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("vela-workbench-host")).toBeTruthy();
      expect(spy.createWorkspace).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByTestId("vela-workspace-toggle")).toBeNull();
    expect(screen.queryByTestId("instrument-picker-trigger")).toBeNull();
    expect(screen.queryByTestId("vela-attribution")).toBeNull();
    expect(screen.getByTestId("statusbar-attribution").textContent).toContain("Apache-2.0");
    expect(screen.getByTestId("vela-workbench-host").getAttribute("data-locale")).toBe("en");
    expect(screen.getByTestId("vela-workbench-host").getAttribute("data-theme")).toBe("dark");

    // Locale and theme toggles inside settings popover sync live into VelaWorkbenchHost
    fireEvent.click(screen.getByTestId("header-settings-btn"));
    fireEvent.click(screen.getByTestId("settings-locale-btn"));
    expect(screen.getByTestId("vela-workbench-host").getAttribute("data-locale")).toBe("zh-Hans");
    fireEvent.click(screen.getByTestId("settings-theme-btn"));
    expect(screen.getByTestId("vela-workbench-host").getAttribute("data-theme")).toBe("light");
  });

  it("invokes onWorkspaceLifecycle on mount and runs returned cleanup on unmount", () => {
    const { client } = makeFakeGatewayClient();
    const spy = createSpyWorkspace();
    const lifecycleCleanup = vi.fn();
    const onWorkspaceLifecycle = vi.fn(() => lifecycleCleanup);

    const { unmount } = render(
      <VelaWorkbenchHost
        gatewayClient={client}
        venues={VENUES}
        instruments={INSTRUMENTS}
        theme="dark"
        locale="en"
        onWorkspaceLifecycle={onWorkspaceLifecycle}
        canMountWorkspace={() => true}
        createWorkspace={spy.createWorkspace}
      />,
    );

    expect(onWorkspaceLifecycle).toHaveBeenCalledTimes(1);
    expect(lifecycleCleanup).not.toHaveBeenCalled();

    unmount();
    expect(lifecycleCleanup).toHaveBeenCalledTimes(1);
  });
});

interface FullCellHarness {
  readonly cell: VelaWorkspaceCellLike;
  readonly emitIntent: (intent: DrawingIntent) => void;
  readonly getSyncedDrawings: () => SerializedDrawing[];
  readonly getMountedModels: () => Map<string, IndicatorModel>;
  readonly setSymbolCalls: string[];
  readonly setTimeframeCalls: string[];
}

function createHeadlessVelaCell(
  id: string,
  initialSymbol: string,
  initialTimeframe: string,
  bars: OHLCV[],
): FullCellHarness {
  let intentCb: ((intent: DrawingIntent) => void) | null = null;
  let syncedDrawings: SerializedDrawing[] = [];
  const mountedModels = new Map<string, IndicatorModel>();
  const setSymbolCalls: string[] = [];
  const setTimeframeCalls: string[] = [];
  let visibleRange = {
    from: bars[0]?.time ?? 1_700_000_000_000,
    to: bars[bars.length - 1]?.time ?? 1_700_010_800_000,
  };

  const port: IDrawingsRendererPort = {
    setToolbar: vi.fn(),
    showToolbar: vi.fn(),
    setActiveTool: vi.fn(),
    syncDrawings: (docs) => {
      syncedDrawings = docs.map((d) => ({ ...d, anchors: d.anchors.map((a) => ({ ...a })) }));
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
      timelineMarks: true,
      tables: false,
      inputsUI: false,
    },
    name: `host-cell-${id}`,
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
    setVisibleRange: (r) => {
      visibleRange = { ...r };
    },
    onViewportChange: () => () => {},
    setTimelineMarks: vi.fn(),
    userDrawingsPort: port,
  };

  const dataFeed: MarketDataFeed = {
    load: async () => bars.map((b) => ({ ...b })),
    subscribe: () => () => {},
  };

  const chart = new Vela(
    document.createElement("div"),
    {
      symbol: initialSymbol,
      timeframe: initialTimeframe,
      volume: false,
      bars: bars.length,
    },
    { renderer, dataFeed },
  );

  const cell: VelaWorkspaceCellLike = {
    id,
    chart,
    get symbol() {
      return chart.market.symbol ?? initialSymbol;
    },
    get timeframe() {
      return chart.market.timeframe ?? initialTimeframe;
    },
    setSymbol(sym: string) {
      setSymbolCalls.push(sym);
      void chart.setMarket({ symbol: sym });
    },
    setTimeframe(tf: string) {
      setTimeframeCalls.push(tf);
      void chart.setMarket({ timeframe: tf });
    },
  };

  return {
    cell,
    emitIntent: (intent) => intentCb?.(intent),
    getSyncedDrawings: () => syncedDrawings,
    getMountedModels: () => mountedModels,
    setSymbolCalls,
    setTimeframeCalls,
  };
}

function createFullBridgeSpyWorkspace(initialCells: FullCellHarness[]) {
  const cells = new Map<string, FullCellHarness>(initialCells.map((h) => [h.cell.id, h]));
  let activeId = initialCells[0]?.cell.id ?? "";
  const wsListeners = new Map<keyof WorkspaceEventMap, Set<(payload: unknown) => void>>();
  const replayListeners = new Map<string, Set<(payload?: unknown) => void>>();
  const toasts: Array<{ readonly message: string; readonly kind?: string }> = [];

  let replayActive = false;
  let replayPlaying = false;
  let replayCursor: number | null = null;
  let replayRemaining = 0;

  const emitWs = <K extends keyof WorkspaceEventMap>(event: K, payload: WorkspaceEventMap[K]) => {
    for (const cb of wsListeners.get(event) ?? []) {
      cb(payload);
    }
  };
  const emitReplay = (event: string, payload?: unknown) => {
    for (const cb of replayListeners.get(event) ?? []) {
      cb(payload);
    }
  };

  const replayStartSpy = vi.fn(async ({ from }: { from: number }) => {
    replayActive = true;
    replayPlaying = false;
    replayCursor = from;
    replayRemaining = 3;
    emitReplay("replay:start", { cursorTime: from, remaining: 3 });
  });
  const replayStopSpy = vi.fn(() => {
    replayActive = false;
    replayPlaying = false;
    replayCursor = null;
    replayRemaining = 0;
    emitReplay("replay:end", { reason: "stopped" });
  });

  const replay = {
    start: replayStartSpy,
    step: vi.fn(() => true),
    stepUpdate: vi.fn(() => true),
    play: vi.fn(),
    pause: vi.fn(),
    stop: replayStopSpy,
    get state() {
      return {
        active: replayActive,
        playing: replayPlaying,
        cursorTime: replayCursor,
        remaining: replayRemaining,
        nextTime: replayCursor ? replayCursor + 3_600_000 : null,
        intervalMs: 1000,
      };
    },
    get bounds() {
      return { first: 1_700_000_000_000, last: 1_700_010_800_000 };
    },
    on: vi.fn((event: string, cb: (payload?: unknown) => void) => {
      let set = replayListeners.get(event);
      if (!set) {
        set = new Set();
        replayListeners.set(event, set);
      }
      set.add(cb);
      return () => set.delete(cb);
    }),
  };

  const createWorkspace = vi.fn(
    (container: HTMLElement, _options: VelaWorkspaceOptions): VelaWorkspaceLike => {
      const root = document.createElement("div");
      root.className = "vela-workspace";
      container.appendChild(root);
      ensureTalariaWorkspaceChromeRegistered();
      mountFakeVelaTopbar(root, Array.from(cells.values())[0]?.cell.chart);

      const wsProxy: VelaWorkspaceLike = {
        root,
        replay: replay as unknown as VelaWorkspaceLike["replay"],
        cells: () =>
          Array.from(cells.values(), (h) => h.cell) as unknown as ReturnType<
            VelaWorkspaceLike["cells"]
          >,
        get active() {
          return (cells.get(activeId) ?? Array.from(cells.values())[0])!
            .cell as unknown as VelaWorkspaceLike["active"];
        },
        get chart() {
          return (cells.get(activeId) ?? Array.from(cells.values())[0])!.cell
            .chart as unknown as VelaWorkspaceLike["chart"];
        },
        setTheme: vi.fn(),
        setLocale: vi.fn(),
        setLayout: vi.fn(),
        on: ((event: keyof WorkspaceEventMap, handler: (payload: unknown) => void) => {
          let set = wsListeners.get(event);
          if (!set) {
            set = new Set();
            wsListeners.set(event, set);
          }
          set.add(handler);
          return () => set.delete(handler);
        }) as unknown as VelaWorkspaceLike["on"],
        toast: (message, kind) => {
          toasts.push({ message, kind });
        },
        destroy: vi.fn(() => {
          for (const h of cells.values()) {
            h.cell.chart.destroy();
          }
        }),
      };
      return wsProxy;
    },
  );

  return {
    createWorkspace,
    replayStartSpy,
    replayStopSpy,
    toasts,
    addCell: (harness: FullCellHarness) => {
      cells.set(harness.cell.id, harness);
      emitWs("cell:created", {
        id: harness.cell.id,
        chart: harness.cell.chart,
      } as WorkspaceEventMap["cell:created"]);
    },
    destroyCell: (id: string) => {
      const h = cells.get(id);
      cells.delete(id);
      emitWs("cell:destroyed", { id });
      h?.cell.chart.destroy();
    },
  };
}

function makeWorkbenchContextForHost(
  overrides: Partial<WorkbenchContextValue> = {},
): WorkbenchContextValue {
  const locale = overrides.locale ?? "en";
  return {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    activeInstrument: INSTRUMENTS[0]!,
    activeVenue: "binance",
    timeframe: "1h",
    venues: VENUES,
    venueCapabilities: VENUE_CAPS,
    instruments: INSTRUMENTS,
    theme: "dark",
    locale,
    messages: getWorkbenchMessages(locale),
    wsStatus: "connected",
    systemMode: "ANALYSIS_ONLY",
    keepDaemonOnClose: false,
    loading: false,
    errorBanner: null,
    bars: makeSampleBars(),
    seriesByPlugin: {},
    seriesMetaByPlugin: {},
    latestDerivatives: {},
    derivatives: [],
    pinnedCollectors: [],
    feedStatuses: [],
    downloadJobs: [],
    localDatasets: [],
    viewingCacheStats: null,
    overlays: [],
    filteredOverlays: [],
    activeSources: ["HUMAN", "SCRIPT", "AI"],
    activeKindGroups: [
      "KEY_LEVEL",
      "MARKET_STRUCTURE",
      "TRENDLINE",
      "CHANNEL",
      "ANNOTATION",
      "DRAWING",
    ],
    plugins: [],
    drafts: [],
    alerts: [],
    triggers: [],
    snapshots: [],
    audits: [],
    inspectedSnapshot: null,
    setInstrumentId: vi.fn(),
    setTimeframe: vi.fn(),
    discoverVenueInstruments: vi.fn(async () => []),
    selectInstrumentFromVenue: vi.fn(async () => {}),
    setLocale: vi.fn(),
    toggleLocale: vi.fn(),
    toggleTheme: vi.fn(),
    toggleKeepDaemonOnClose: vi.fn(async () => {}),
    toggleSourceFilter: vi.fn(),
    toggleKindGroupFilter: vi.fn(),
    togglePlugin: vi.fn(async () => {}),
    addHumanKeyLevel: vi.fn(async () => {}),
    editOverlayAsHuman: vi.fn(async () => {}),
    reviewDraft: vi.fn(async () => {}),
    createAlertRule: vi.fn(async () => {}),
    disableAlertRule: vi.fn(async () => {}),
    freezeCurrentSnapshot: vi.fn(async () => null),
    inspectSnapshot: vi.fn(async () => {}),
    exitSnapshotReplay: vi.fn(),
    clearInspectedSnapshot: vi.fn(),
    triggerLatchingStop: vi.fn(async () => ({ ok: true as const, mode: "LATCHED_STOP" as const })),
    releaseLatchingStop: vi.fn(async () => ({ ok: true as const, mode: "ANALYSIS_ONLY" as const })),
    openDownloadsModal: vi.fn(),
    enqueueDownloadJob: vi.fn(),
    controlDownloadJob: vi.fn(async () => {}),
    refreshLocalDatasets: vi.fn(async () => {}),
    syncLocalDatasets: vi.fn(async () => ({ enqueuedCount: 0, upToDateIds: [] }) as never),
    togglePinnedCollector: vi.fn(async () => {}),
    refreshAll: vi.fn(async () => {}),
    ...overrides,
  };
}

describe("VelaWorkbenchHost Ticket 05 Core, DrawingBridge, and Snapshot Replay integration", () => {
  it("projects Core plugins, all 5 raw market-data subpanes, pending drafts, and Output Source × kind filters", async () => {
    const sampleBars = makeSampleBars();
    const ohlcv = sampleBars.map((b) => ({
      time: b.tsEvent,
      open: Number(b.open),
      high: Number(b.high),
      low: Number(b.low),
      close: Number(b.close),
      volume: Number(b.volume),
    }));
    const c1 = createHeadlessVelaCell("c1", "BINANCE:BTC-USDT-PERP", "60", ohlcv);
    await c1.cell.chart.ready();
    const wsHarness = createFullBridgeSpyWorkspace([c1]);

    const corePlugins: PluginDescriptor[] = [
      {
        manifest: {
          id: "indicator.orderflow-cvd",
          displayName: "Orderflow CVD",
          kind: "indicator",
          version: "1.0.0",
          paramsSchema: {},
        },
        config: { pluginId: "indicator.orderflow-cvd", enabled: true, params: {}, updatedTs: 0 },
      },
      {
        manifest: {
          id: "structure.fvg",
          displayName: "Fair Value Gap",
          kind: "structure",
          version: "1.0.0",
          paramsSchema: {},
        },
        config: { pluginId: "structure.fvg", enabled: true, params: {}, updatedTs: 0 },
      },
    ];

    const humanOverlay: ChartOverlay = {
      overlayId: "ov-human-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      kind: "key_level",
      source: "HUMAN",
      title: "Human Support",
      geometry: { kind: "key_level", price: assertDecimalStr("50000"), startTs: sampleBars[0]!.tsEvent },
      lineage: [],
      createdTs: sampleBars[0]!.tsEvent,
      updatedTs: sampleBars[0]!.tsEvent,
      active: true,
    };

    const detZoneOverlay: ChartOverlay = {
      overlayId: "ov-det-fvg-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      kind: "zone",
      source: "SCRIPT",
      pluginId: "structure.fvg",
      title: "Bullish FVG",
      geometry: {
        kind: "zone",
        startTs: sampleBars[0]!.tsEvent,
        endTs: sampleBars[2]!.tsEvent,
        upperPrice: assertDecimalStr("50050"),
        lowerPrice: assertDecimalStr("49990"),
      },
      lineage: [],
      createdTs: sampleBars[0]!.tsEvent,
      updatedTs: sampleBars[0]!.tsEvent,
      active: true,
    };

    const pendingDraft: ProposalDraft = {
      draftId: "draft-agent-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      kind: "chart_overlay",
      source: "AI",
      principal: "EXTERNAL_AGENT",
      status: "PENDING_REVIEW",
      title: "Agent Resistance",
      rationale: "Key swing resistance",
      payload: {
        kind: "key_level",
        price: assertDecimalStr("50250"),
        startTs: sampleBars[0]!.tsEvent,
      },
      evidenceRefs: ["snap-1"],
      snapshotId: "snap-1",
      createdTs: sampleBars[0]!.tsEvent,
    };

    const derivatives: DerivativeRecord[] = [
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        kind: "open_interest_value",
        tsEvent: sampleBars[0]!.tsEvent,
        tsAvailable: sampleBars[0]!.tsAvailable,
        value: assertDecimalStr("120000000"),
      },
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        kind: "funding_rate",
        tsEvent: sampleBars[0]!.tsEvent,
        tsAvailable: sampleBars[0]!.tsAvailable,
        value: assertDecimalStr("0.0001"),
      },
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        kind: "top_long_short_position_ratio",
        tsEvent: sampleBars[0]!.tsEvent,
        tsAvailable: sampleBars[0]!.tsAvailable,
        value: assertDecimalStr("1.35"),
      },
    ];

    const { client } = makeFakeGatewayClient();
    vi.mocked(client.computeChartState).mockResolvedValue({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      cutoffTs: Date.now(),
      seriesByPlugin: {
        "indicator.orderflow-cvd": [
          { tsEvent: sampleBars[0]!.tsEvent, values: { delta: assertDecimalStr("12"), cvd: assertDecimalStr("12") } },
        ],
      },
      seriesMetaByPlugin: {},
      overlays: [detZoneOverlay],
      signals: [],
      activePlugins: corePlugins,
    });
    vi.mocked(client.listOverlays).mockResolvedValue([humanOverlay]);
    vi.mocked(client.listDrafts).mockResolvedValue([pendingDraft]);

    const ctxValue = makeWorkbenchContextForHost({
      plugins: corePlugins,
      drafts: [pendingDraft],
      bars: sampleBars,
      derivatives,
    });

    const { rerender } = render(
      <WorkbenchContext.Provider value={ctxValue}>
        <VelaWorkbenchHost
          gatewayClient={client}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="en"
          marketDataSubpanes={["oi", "rates", "ratio"]}
          canMountWorkspace={() => true}
          createWorkspace={wsHarness.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    await waitFor(() => {
      const models = Array.from(c1.getMountedModels().values());
      expect(models.some((m) => m.title.includes("Orderflow"))).toBe(true);
      expect(models.some((m) => m.title.includes("Fair Value Gap"))).toBe(true);
      expect(c1.getSyncedDrawings().length).toBe(3);
    });

    // All 3 raw market-data subpanes should be mounted via talaria.market.* native indicators
    const mountedTitles = Array.from(c1.getMountedModels().values()).map((m) => m.title);
    expect(mountedTitles.some((t) => /Open Interest/i.test(t))).toBe(true);
    expect(mountedTitles.some((t) => /Funding|Basis/i.test(t))).toBe(true);
    expect(mountedTitles.some((t) => /L\/S Ratio/i.test(t))).toBe(true);

    // Output Source × kind filter updates DrawingBridge immediately (hide AI and MARKET_STRUCTURE)
    rerender(
      <WorkbenchContext.Provider
        value={makeWorkbenchContextForHost({
          plugins: corePlugins,
          drafts: [pendingDraft],
          bars: sampleBars,
          derivatives,
          activeSources: ["HUMAN", "SCRIPT"],
          activeKindGroups: ["KEY_LEVEL"],
        })}
      >
        <VelaWorkbenchHost
          gatewayClient={client}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="en"
          marketDataSubpanes={["oi", "rates", "ratio"]}
          canMountWorkspace={() => true}
          createWorkspace={wsHarness.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    await waitFor(() => {
      expect(c1.getSyncedDrawings().length).toBe(1);
      expect(c1.getSyncedDrawings()[0]?.type).toBe("hline");
      expect(c1.getSyncedDrawings()[0]?.anchors[0]?.price).toBe(50000);
    });
  });

  it("handles cell:created/cell:destroyed DrawingBridge persistence and registerDrawingAction alerts", async () => {
    const sampleBars = makeSampleBars();
    const ohlcv = sampleBars.map((b) => ({
      time: b.tsEvent,
      open: Number(b.open),
      high: Number(b.high),
      low: Number(b.low),
      close: Number(b.close),
      volume: Number(b.volume),
    }));
    const c1 = createHeadlessVelaCell("c1", "BINANCE:BTC-USDT-PERP", "60", ohlcv);
    await c1.cell.chart.ready();
    const wsHarness = createFullBridgeSpyWorkspace([c1]);

    const { client } = makeFakeGatewayClient();
    vi.mocked(client.upsertOverlay).mockImplementation(async (ov) => ov);
    vi.mocked(client.upsertAlertRule).mockImplementation(async (rule) => rule);
    const onAlertCreated = vi.fn<(rule: AlertRule) => void>();

    render(
      <VelaWorkbenchHost
        gatewayClient={client}
        venues={VENUES}
        instruments={INSTRUMENTS}
        theme="dark"
        locale="en"
        onAlertCreated={onAlertCreated}
        canMountWorkspace={() => true}
        createWorkspace={wsHarness.createWorkspace}
      />,
    );

    // Dynamically create cell c3 via cell:created
    const c3 = createHeadlessVelaCell("c3", "BINANCE:BTC-USDT-PERP", "15", ohlcv);
    await c3.cell.chart.ready();
    await act(async () => {
      wsHarness.addCell(c3);
    });

    // User draws a horizontal line in c3 -> persisted as HUMAN overlay via DrawingBridge
    c3.emitIntent({
      kind: "create",
      doc: {
        id: "tmp-c3-1",
        type: "hline",
        paneId: "price",
        anchors: [{ time: sampleBars[0]!.tsEvent, price: 50123 }],
        style: { lineColor: "#f59e0b", lineWidth: 2, lineStyle: "solid" },
        locked: false,
        visible: true,
        zIndex: 0,
        createdAt: sampleBars[0]!.tsEvent,
      },
    });

    await waitFor(() => {
      expect(client.upsertOverlay).toHaveBeenCalledWith(
        expect.objectContaining({
          instrumentId: "BINANCE:BTC-USDT-PERP",
          source: "HUMAN",
          kind: "key_level",
        }),
      );
    });

    // Trigger registerDrawingAction structure alert on the created drawing
    const createdDoc = c3.cell.chart.drawings.all()[0]!;
    const action = drawingActions().find(
      (item) => item.id === TALARIA_CREATE_STRUCTURE_ALERT_ACTION_ID,
    );
    expect(action).toBeDefined();
    const widgetCtx = {
      chart: c3.cell.chart,
      timeframe: "15",
      toast: vi.fn(),
    } as unknown as WidgetContext;
    expect(action!.when?.(createdDoc)).toBe(true);
    action!.run(widgetCtx, createdDoc);

    await waitFor(() => {
      expect(client.upsertAlertRule).toHaveBeenCalledTimes(1);
      expect(onAlertCreated).toHaveBeenCalledTimes(1);
    });

    // Destroy c3 -> detaches cleanly without affecting c1
    await act(async () => {
      wsHarness.destroyCell("c3");
    });
    expect(c1.cell.chart.market.symbol).toBe("BINANCE:BTC-USDT-PERP");
  });

  it("renders read-only Snapshot Chart Replay lock banner, enforces workspace.replay mutual exclusion, and restores live context on exit", async () => {
    const sampleBars = makeSampleBars();
    const ohlcv = sampleBars.map((b) => ({
      time: b.tsEvent,
      open: Number(b.open),
      high: Number(b.high),
      low: Number(b.low),
      close: Number(b.close),
      volume: Number(b.volume),
    }));
    const c1 = createHeadlessVelaCell("c1", "BINANCE:BTC-USDT-PERP", "60", ohlcv);
    await c1.cell.chart.ready();
    const wsHarness = createFullBridgeSpyWorkspace([c1]);

    const snapshotPayload: SnapshotReplayPayload = {
      snapshot: {
        snapshotId: "snap-replay-001",
        instrumentId: "OKX:BTC-USDT-PERP",
        timeframe: "15m",
        cutoffTs: sampleBars[2]!.tsEvent,
        reason: "ALERT_TRIGGER",
        sha256: "a".repeat(64),
        createdTs: sampleBars[2]!.tsEvent,
        barCount: sampleBars.length,
        derivativeCount: 0,
        pluginContext: [
          { pluginId: "structure.fvg", version: "1.0.0", enabled: true, params: { minGapBps: 5 } },
        ],
      },
      parameterSource: "SNAPSHOT_CONTEXT",
      pluginWarnings: ["Partial derivative coverage"],
      bars: makeSampleBars("OKX:BTC-USDT-PERP"),
      derivatives: [],
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [],
      signals: [],
    };

    const { client } = makeFakeGatewayClient();
    (client as unknown as Record<string, unknown>).replaySnapshot = vi.fn(
      async () => snapshotPayload,
    );

    const onExitSnapshotReplay = vi.fn();

    const { rerender } = render(
      <VelaWorkbenchHost
        gatewayClient={client}
        venues={VENUES}
        instruments={INSTRUMENTS}
        theme="dark"
        locale="en"
        snapshotReplay={null}
        onExitSnapshotReplay={onExitSnapshotReplay}
        canMountWorkspace={() => true}
        createWorkspace={wsHarness.createWorkspace}
      />,
    );

    // 1. Start Vela Bar Replay first via Replay menu
    fireEvent.click(screen.getByTestId(`vela-topbar-action-${TALARIA_ACTION_IDS.replay}`));
    await act(async () => {
      fireEvent.click(screen.getByTestId("vela-replay-toggle"));
    });
    expect(wsHarness.replayStartSpy).toHaveBeenCalledTimes(1);

    // 2. Enter Snapshot Chart Replay -> must auto-stop workspace.replay and lock UI
    rerender(
      <VelaWorkbenchHost
        gatewayClient={client}
        venues={VENUES}
        instruments={INSTRUMENTS}
        theme="dark"
        locale="en"
        snapshotReplay={{
          snapshotId: "snap-replay-001",
          triggerMeta: {
            triggerTs: sampleBars[2]!.tsEvent,
            triggerPrice: assertDecimalStr("50050"),
            triggerLabel: "Alert Trigger",
          },
        }}
        onExitSnapshotReplay={onExitSnapshotReplay}
        canMountWorkspace={() => true}
        createWorkspace={wsHarness.createWorkspace}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("vela-snapshot-replay-banner")).toBeTruthy();
    });

    expect(wsHarness.replayStopSpy).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId(`vela-topbar-action-${TALARIA_ACTION_IDS.replay}`));
    expect(
      (screen.getByTestId("vela-replay-toggle") as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByTestId("vela-snapshot-replay-id").textContent).toBe("snap-replay-001");
    expect(screen.getByTestId("vela-snapshot-replay-param-source").textContent).toContain(
      "Snapshot Plugin Context (1)",
    );
    expect(screen.getByTestId("vela-snapshot-replay-trigger").textContent).toContain(
      "Alert Trigger",
    );
    expect(screen.getByTestId("vela-snapshot-replay-warnings")).toBeTruthy();
    expect(
      c1.cell.chart.indicators().some((h) => h.nativeType === SNAPSHOT_REPLAY_NATIVE_TYPE),
    ).toBe(true);

    // Locked cell navigation must block symbol/timeframe changes
    c1.cell.setSymbol?.("BINANCE:BTC-USDT-PERP");
    c1.cell.setTimeframe?.("240");
    expect(c1.cell.symbol).toBe("OKX:BTC-USDT-PERP");
    expect(c1.cell.timeframe).toBe("15");

    // Direct ws.replay.start must be blocked while snapshot replay is active
    await c1.cell.chart.ready();
    await wsHarness.createWorkspace.mock.results[0]!.value.replay.start({
      from: sampleBars[0]!.tsEvent,
    });
    expect(wsHarness.replayStartSpy).toHaveBeenCalledTimes(1);

    // 3. Exit Snapshot Replay -> banner clears, bar replay re-enables, live context restores
    await act(async () => {
      fireEvent.click(screen.getByTestId("vela-snapshot-replay-exit-btn"));
    });
    expect(onExitSnapshotReplay).toHaveBeenCalledTimes(1);

    rerender(
      <VelaWorkbenchHost
        gatewayClient={client}
        venues={VENUES}
        instruments={INSTRUMENTS}
        theme="dark"
        locale="en"
        snapshotReplay={null}
        onExitSnapshotReplay={onExitSnapshotReplay}
        canMountWorkspace={() => true}
        createWorkspace={wsHarness.createWorkspace}
      />,
    );

    await waitFor(() => {
      expect(screen.queryByTestId("vela-snapshot-replay-banner")).toBeNull();
    });
    fireEvent.click(screen.getByTestId(`vela-topbar-action-${TALARIA_ACTION_IDS.replay}`));
    expect(
      (screen.getByTestId("vela-replay-toggle") as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(c1.cell.symbol).toBe("BINANCE:BTC-USDT-PERP");
    expect(c1.cell.timeframe).toBe("60");
  });

  it("seeds default topbar favorite timeframe chips via applyState when timeframeFavorites is empty", () => {
    const { client } = makeFakeGatewayClient();
    const spy = createSpyWorkspace();

    render(
      <VelaWorkbenchHost
        gatewayClient={client}
        venues={VENUES}
        instruments={INSTRUMENTS}
        theme="dark"
        locale="en"
        canMountWorkspace={() => true}
        createWorkspace={spy.createWorkspace}
      />,
    );

    expect(spy.getState).toHaveBeenCalledTimes(1);
    expect(spy.applyState).toHaveBeenCalledWith(
      expect.objectContaining({
        timeframeFavorites: ["1", "5", "15", "30", "60", "240", "D", "W"],
      }),
    );
  });

  it("auto-reloads matching cell, invalidates only matching series in sharedBarStore, and preserves historical visibleRange on market.bars_backfilled gap heal", async () => {
    vi.useFakeTimers();
    try {
      const eventListeners = new Set<(event: unknown) => void>();
      const { client } = makeFakeGatewayClient();
      (client as unknown as { subscribeEvents: (cb: (e: unknown) => void) => () => void }).subscribeEvents =
        vi.fn((cb) => {
          eventListeners.add(cb);
          return () => {
            eventListeners.delete(cb);
          };
        });

      const baseTs = 1_700_000_000_000;
      const hMs = 3_600_000;
      const historicalView = { from: baseTs, to: baseTs + 2 * hMs };
      const c1Bars = Array.from({ length: 10 }, (_, i) => ({
        time: baseTs + i * hMs,
        open: 50_000,
        high: 50_010,
        low: 49_990,
        close: 50_005,
        volume: 10,
      }));
      const c1SetMarket = vi.fn(async () => {});
      const c1SetVisibleRange = vi.fn();
      const c1ResetCooldown = vi.fn();
      const c2SetMarket = vi.fn(async () => {});
      let capturedOptions: VelaWorkspaceOptions | null = null;
      const clearStoreSpy = vi.spyOn(sharedBarStore, "clear");
      const invalidateSpy = vi.spyOn(sharedBarStore, "invalidateSeries");

      const createReloadWorkspace = vi.fn(
        (container: HTMLElement, options: VelaWorkspaceOptions): VelaWorkspaceLike => {
          capturedOptions = options;
          const root = document.createElement("div");
          container.appendChild(root);
          const cells = [
            {
              id: "c1",
              symbol: "BINANCE:BTC-USDT-PERP",
              timeframe: "60",
              chart: {
                market: { symbol: "BINANCE:BTC-USDT-PERP", timeframe: "60", bars: 1000 },
                bars: () => c1Bars,
                getVisibleRange: () => historicalView,
                setVisibleRange: c1SetVisibleRange,
                resetPanBackfillCooldown: c1ResetCooldown,
                historyComplete: vi.fn(async () => {}),
                setMarket: c1SetMarket,
                on: vi.fn(() => () => {}),
                data: { registerProvider: vi.fn() },
              },
            },
            {
              id: "c2",
              symbol: "OKX:BTC-USDT-PERP",
              timeframe: "15",
              chart: {
                market: { symbol: "OKX:BTC-USDT-PERP", timeframe: "15", bars: 500 },
                bars: () => c1Bars,
                getVisibleRange: () => historicalView,
                setVisibleRange: vi.fn(),
                historyComplete: vi.fn(async () => {}),
                setMarket: c2SetMarket,
                on: vi.fn(() => () => {}),
                data: { registerProvider: vi.fn() },
              },
            },
          ];
          return {
            root,
            replay: {
              state: { active: false, playing: false, cursorTime: null, remaining: 0, nextTime: null, intervalMs: 1000 },
              bounds: null,
              on: vi.fn(() => () => {}),
            } as unknown as VelaWorkspaceLike["replay"],
            cells: () => cells as unknown as ReturnType<VelaWorkspaceLike["cells"]>,
            active: cells[0] as unknown as VelaWorkspaceLike["active"],
            chart: cells[0]!.chart as unknown as VelaWorkspaceLike["chart"],
            setTheme: vi.fn(),
            setLocale: vi.fn(),
            setLayout: vi.fn(),
            getState: vi.fn(() => ({ version: 1 as const, layout: "1", charts: [] })),
            applyState: vi.fn(),
            on: vi.fn(() => () => {}),
            destroy: vi.fn(),
          };
        },
      );

      render(
        <VelaWorkbenchHost
          gatewayClient={client}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="en"
          canMountWorkspace={() => true}
          createWorkspace={createReloadWorkspace}
        />,
      );

      const binanceProvider = capturedOptions!.providers!.binance!();
      await binanceProvider.getBars("BTC-USDT-PERP", "60", {});
      const unsub = binanceProvider.subscribe!("BTC-USDT-PERP", "60", () => {});

      // Emit a backfilled older bar (gap_heal) for BINANCE:BTC-USDT-PERP 1h
      await act(async () => {
        for (const cb of eventListeners) {
          cb({
            type: "market.bars_backfilled",
            tsUtc: baseTs + 4 * hMs,
            instrumentId: "BINANCE:BTC-USDT-PERP",
            timeframe: "1h",
            reason: "gap_heal",
            bars: [
              {
                instrumentId: "BINANCE:BTC-USDT-PERP",
                timeframe: "1h",
                tsEvent: baseTs + hMs,
                tsAvailable: baseTs + 4 * hMs,
                open: assertDecimalStr("50000"),
                high: assertDecimalStr("50020"),
                low: assertDecimalStr("49980"),
                close: assertDecimalStr("50010"),
                volume: assertDecimalStr("12"),
                isClosed: true,
              },
            ],
          });
        }
        await vi.advanceTimersByTimeAsync(450);
      });

      expect(clearStoreSpy).not.toHaveBeenCalled();
      expect(invalidateSpy).toHaveBeenCalledWith("BINANCE:BTC-USDT-PERP", "60");
      expect(c1SetMarket).toHaveBeenCalledWith({ force: true, bars: 1000 });
      expect(c1SetVisibleRange).toHaveBeenCalledWith(historicalView);
      expect(c1ResetCooldown).toHaveBeenCalled();
      expect(c2SetMarket).not.toHaveBeenCalled();

      unsub();
      clearStoreSpy.mockRestore();
      invalidateSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("auto-reloads only matching (instrumentId, timeframe) cells on download.updated COMPLETED while preserving viewport, and ignores partial-range 0-bar empty banner", async () => {
    vi.useFakeTimers();
    try {
      const eventListeners = new Set<(event: unknown) => void>();
      const { client } = makeFakeGatewayClient();
      (client as unknown as {
        queryBars: TalariaGatewayClient["queryBars"];
      }).queryBars = vi.fn(
        async (instrumentId, timeframe, cutoffTs = Date.now(), _limit, _inc, _before, range) => {
          if (range?.from !== undefined) {
            return {
              instrument: INSTRUMENTS[0]!,
              timeframe,
              cutoffTs,
              bars: [],
              derivatives: [],
            };
          }
          return {
            instrument: INSTRUMENTS[0]!,
            timeframe,
            cutoffTs,
            bars: [
              {
                instrumentId,
                timeframe,
                tsEvent: 1_700_000_000_000,
                tsAvailable: 1_700_003_600_000,
                open: assertDecimalStr("50000"),
                high: assertDecimalStr("50010"),
                low: assertDecimalStr("49990"),
                close: assertDecimalStr("50005"),
                volume: assertDecimalStr("10"),
                isClosed: true,
              },
            ],
            derivatives: [],
          };
        },
      );
      (client as unknown as { subscribeEvents: (cb: (e: unknown) => void) => () => void }).subscribeEvents =
        vi.fn((cb) => {
          eventListeners.add(cb);
          return () => {
            eventListeners.delete(cb);
          };
        });

      const baseTs = 1_700_000_000_000;
      const hMs = 3_600_000;
      const historicalView = { from: baseTs, to: baseTs + hMs };
      const c1Bars = Array.from({ length: 8 }, (_, i) => ({
        time: baseTs + i * hMs,
        open: 50_000,
        high: 50_010,
        low: 49_990,
        close: 50_005,
        volume: 10,
      }));
      const c1SetMarket = vi.fn(async () => {});
      const c1SetVisibleRange = vi.fn();
      const c1ResetCooldown = vi.fn();
      const c2SetMarket = vi.fn(async () => {});
      let capturedOptions: VelaWorkspaceOptions | null = null;
      const invalidateSpy = vi.spyOn(sharedBarStore, "invalidateSeries");

      const createTestWorkspace = vi.fn(
        (container: HTMLElement, options: VelaWorkspaceOptions): VelaWorkspaceLike => {
          capturedOptions = options;
          const root = document.createElement("div");
          container.appendChild(root);
          const cells = [
            {
              id: "c1",
              symbol: "BINANCE:BTC-USDT-PERP",
              timeframe: "60",
              chart: {
                market: { symbol: "BINANCE:BTC-USDT-PERP", timeframe: "60", bars: 1000 },
                bars: () => c1Bars,
                getVisibleRange: () => historicalView,
                setVisibleRange: c1SetVisibleRange,
                resetPanBackfillCooldown: c1ResetCooldown,
                historyComplete: vi.fn(async () => {}),
                setMarket: c1SetMarket,
                on: vi.fn(() => () => {}),
                data: { registerProvider: vi.fn() },
              },
            },
            {
              id: "c2",
              symbol: "BINANCE:BTC-USDT-PERP",
              timeframe: "15",
              chart: {
                market: { symbol: "BINANCE:BTC-USDT-PERP", timeframe: "15", bars: 500 },
                bars: () => c1Bars,
                getVisibleRange: () => historicalView,
                setVisibleRange: vi.fn(),
                historyComplete: vi.fn(async () => {}),
                setMarket: c2SetMarket,
                on: vi.fn(() => () => {}),
                data: { registerProvider: vi.fn() },
              },
            },
          ];
          return {
            root,
            replay: {
              state: { active: false, playing: false, cursorTime: null, remaining: 0, nextTime: null, intervalMs: 1000 },
              bounds: null,
              on: vi.fn(() => () => {}),
            } as unknown as VelaWorkspaceLike["replay"],
            cells: () => cells as unknown as ReturnType<VelaWorkspaceLike["cells"]>,
            active: cells[0] as unknown as VelaWorkspaceLike["active"],
            chart: cells[0]!.chart as unknown as VelaWorkspaceLike["chart"],
            setTheme: vi.fn(),
            setLocale: vi.fn(),
            setLayout: vi.fn(),
            getState: vi.fn(() => ({ version: 1 as const, layout: "1", charts: [] })),
            applyState: vi.fn(),
            on: vi.fn(() => () => {}),
            destroy: vi.fn(),
          };
        },
      );

      render(
        <VelaWorkbenchHost
          gatewayClient={client}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="en"
          canMountWorkspace={() => true}
          createWorkspace={createTestWorkspace}
        />,
      );

      const binanceProvider = capturedOptions!.providers!.binance!();
      await act(async () => {
        // Initial load populates bars
        await binanceProvider.getBars("BTC-USDT-PERP", "60", {});
        // Tail query with `from` returns 0 bars -> must NOT trigger false empty-bars banner
        await binanceProvider.getBars("BTC-USDT-PERP", "60", { from: baseTs + 7 * hMs });
      });
      expect(screen.queryByTestId("vela-empty-bars")).toBeNull();

      // Completed download for 1h reloads c1 ONLY (same instrument + same timeframe), not c2 (15m)
      await act(async () => {
        for (const cb of eventListeners) {
          cb({
            type: "download.updated",
            job: {
              jobId: "dl-1",
              instrumentId: "BINANCE:BTC-USDT-PERP",
              timeframes: ["1h"],
              startTs: baseTs - 24 * hMs,
              endTs: baseTs,
              includeDerivatives: false,
              state: "COMPLETED",
              progressPct: 100,
              completedChunks: 1,
              totalChunks: 1,
              barsInserted: 24,
              derivativesInserted: 0,
              createdAtTs: baseTs,
              updatedAtTs: baseTs,
              source: "HUMAN",
            },
          });
        }
        await vi.advanceTimersByTimeAsync(50);
      });

      expect(invalidateSpy).toHaveBeenCalledWith("BINANCE:BTC-USDT-PERP", "60");
      expect(c1SetMarket).toHaveBeenCalledWith({ force: true, bars: 1000 });
      expect(c1SetVisibleRange).toHaveBeenCalledWith(historicalView);
      expect(c1ResetCooldown).toHaveBeenCalled();
      expect(c2SetMarket).not.toHaveBeenCalled();

      invalidateSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("registers chart indicator instances getter with WorkbenchContext so manual EvidenceSnapshot freeze collects active multi-instance classic & core indicators", async () => {
    const sampleBars = makeSampleBars();
    const ohlcv = sampleBars.map((b) => ({
      time: b.tsEvent,
      open: Number(b.open),
      high: Number(b.high),
      low: Number(b.low),
      close: Number(b.close),
      volume: Number(b.volume),
    }));
    const c1 = createHeadlessVelaCell("c1", "BINANCE:BTC-USDT-PERP", "60", ohlcv);
    await c1.cell.chart.ready();

    registerNativeIndicator({
      type: "ema",
      title: "EMA",
      paneHint: "price",
      overlay: true,
      multiInstance: true,
      inputsSchema: () => [{ key: "length", title: "Length", type: "int", defval: 9 }],
      defaultInputs: () => ({ length: 9 }),
      create: () => ({
        start: (ctx) => ctx.emit({ series: [] }),
        onBars: () => {},
        onViewport: () => {},
        setInputs: () => {},
        suspend: () => {},
        resume: () => {},
        stop: () => {},
      }),
    });

    c1.cell.chart.addNativeIndicator("ema", { inputs: { length: 20 } });
    c1.cell.chart.addNativeIndicator("ema", { inputs: { length: 50 } });
    await new Promise((r) => setTimeout(r, 0));

    let registeredGetter: (() => readonly PluginInstanceDescriptor[]) | null = null;
    const registerChartIndicatorInstancesGetter = vi.fn(
      (getter: () => readonly PluginInstanceDescriptor[]) => {
        registeredGetter = getter;
        return () => {
          if (registeredGetter === getter) {
            registeredGetter = null;
          }
        };
      },
    );

    const wsHarness = createFullBridgeSpyWorkspace([c1]);
    const { client } = makeFakeGatewayClient();

    const { unmount } = render(
      <WorkbenchContext.Provider
        value={makeWorkbenchContextForHost({
          registerChartIndicatorInstancesGetter,
        })}
      >
        <VelaWorkbenchHost
          gatewayClient={client}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="en"
          canMountWorkspace={() => true}
          createWorkspace={wsHarness.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    expect(registerChartIndicatorInstancesGetter).toHaveBeenCalledTimes(1);
    expect(registeredGetter).not.toBeNull();

    const instances = registeredGetter!();
    expect(instances).toHaveLength(2);
    expect(instances).toEqual([
      expect.objectContaining({
        pluginId: "classic.ema",
        classic: true,
        enabled: true,
        params: { length: 20 },
      }),
      expect.objectContaining({
        pluginId: "classic.ema",
        classic: true,
        enabled: true,
        params: { length: 50 },
      }),
    ]);

    unmount();
    expect(registeredGetter).toBeNull();
    c1.cell.chart.destroy();
    unregisterNativeIndicator("ema");
  });

  it("renders Backtest Replay banner on VelaWorkbenchHost, blocks bar replay, opens lab, and exits cleanly", async () => {
    const sampleBars = makeSampleBars();
    const ohlcv = sampleBars.map((b) => ({
      time: b.tsEvent,
      open: Number(b.open),
      high: Number(b.high),
      low: Number(b.low),
      close: Number(b.close),
      volume: Number(b.volume),
    }));
    const c1 = createHeadlessVelaCell("c1", "BINANCE:BTC-USDT-PERP", "60", ohlcv);
    await c1.cell.chart.ready();
    const wsHarness = createFullBridgeSpyWorkspace([c1]);
    const { client } = makeFakeGatewayClient();

    const makeTrade = (roundId: string, entryTs: number, exitTs: number) => ({
      roundId,
      side: "long" as const,
      entryTs,
      exitTs,
      entryPrice: assertDecimalStr("50000"),
      exitPrice: assertDecimalStr("51000"),
      qty: assertDecimalStr("0.1"),
      stopLossPrice: assertDecimalStr("49000"),
      status: "CLOSED" as const,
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
      holdingMs: Math.max(0, exitTs - entryTs),
      exitReason: "TAKE_PROFIT" as const,
    });

    const report: BacktestReport = {
      runId: "bt-run-001",
      deterministicDigest: "digest-001",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      startTs: sampleBars[0]!.tsEvent,
      endTs: sampleBars[sampleBars.length - 1]!.tsEvent,
      initialCapital: assertDecimalStr("10000"),
      finalEquity: assertDecimalStr("10235"),
      waterfall: {
        grossTheoreticalPnl: assertDecimalStr("250"),
        latencyDriftCost: assertDecimalStr("5"),
        slippageCost: assertDecimalStr("5"),
        tradingFees: assertDecimalStr("5"),
        netFunding: assertDecimalStr("0"),
        liquidationPenalty: assertDecimalStr("0"),
        netPnl: assertDecimalStr("235"),
        identityResidual: assertDecimalStr("0"),
      },
      metrics: {
        netPnl: assertDecimalStr("235"),
        netReturnPct: assertDecimalStr("2.35"),
        cagrPct: assertDecimalStr("12"),
        maxDrawdown: assertDecimalStr("50"),
        maxDrawdownPct: assertDecimalStr("0.5"),
        maxUnderwaterMs: 600_000,
        calmarRatio: assertDecimalStr("4.0"),
        sharpeRatio: assertDecimalStr("2.1"),
        sortinoRatio: assertDecimalStr("3.0"),
        profitFactor: assertDecimalStr("99"),
        totalRounds: 2,
        wins: 2,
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
        costToGrossRatio: assertDecimalStr("0.06"),
        turnoverNotional: assertDecimalStr("20000"),
        buyHoldReturnPct: assertDecimalStr("0.5"),
        buyHoldPnl: assertDecimalStr("50"),
        outperformancePct: assertDecimalStr("1.85"),
      },
      trades: [
        makeTrade("bt-r1", sampleBars[0]!.tsEvent, sampleBars[1]!.tsEvent),
        makeTrade("bt-r2", sampleBars[2]!.tsEvent, sampleBars[3]!.tsEvent),
      ],
      equityCurve: [
        {
          tsEvent: sampleBars[0]!.tsEvent,
          equity: assertDecimalStr("10000"),
          drawdown: assertDecimalStr("0"),
          drawdownPct: assertDecimalStr("0"),
          benchmarkEquity: assertDecimalStr("10000"),
        },
      ],
      warnings: [],
    };

    const setActiveWorkspaceMode = vi.fn();
    const exitBacktestTradeReplay = vi.fn();

    const { rerender, unmount } = render(
      <WorkbenchContext.Provider
        value={makeWorkbenchContextForHost({
          locale: "zh-CN",
          messages: getWorkbenchMessages("zh-CN"),
          activeBacktestReplay: report,
          setActiveWorkspaceMode,
          exitBacktestTradeReplay,
        })}
      >
        <VelaWorkbenchHost
          gatewayClient={client}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={wsHarness.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("vela-backtest-replay-banner")).toBeTruthy();
    });
    expect(screen.getByTestId("vela-backtest-replay-badge").textContent).toBe("回测复盘");
    expect(screen.getByTestId("vela-backtest-replay-market").textContent).toBe(
      "BINANCE:BTC-USDT-PERP · 1h",
    );
    expect(screen.getByTestId("vela-backtest-replay-trades").textContent).toBe("2 笔成交");
    expect(screen.getByTestId("vela-backtest-replay-return").textContent).toBe("净收益 +2.35%");
    expect(screen.getByTestId("vela-backtest-replay-run-id").textContent).toBe("bt-run-001");
    expect(screen.getByTestId("vela-backtest-replay-open-lab-btn").textContent).toBe("返回回测报告");
    expect(screen.getByTestId("vela-backtest-replay-exit-btn").textContent).toBe("退出回测复盘");

    fireEvent.click(screen.getByTestId(`vela-topbar-action-${TALARIA_ACTION_IDS.replay}`));
    const replayToggle = screen.getByTestId("vela-replay-toggle") as HTMLButtonElement;
    expect(replayToggle.disabled).toBe(true);
    expect(replayToggle.getAttribute("data-tooltip")).toContain("回测复盘");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(
      c1.cell.chart.indicators().some((h) => h.nativeType === BACKTEST_TRADES_NATIVE_TYPE),
    ).toBe(true);

    fireEvent.click(screen.getByTestId("vela-backtest-replay-open-lab-btn"));
    expect(setActiveWorkspaceMode).toHaveBeenCalledWith("lab");

    await act(async () => {
      fireEvent.click(screen.getByTestId("vela-backtest-replay-exit-btn"));
    });
    expect(exitBacktestTradeReplay).toHaveBeenCalledTimes(1);
    expect(
      c1.cell.chart.indicators().some((h) => h.nativeType === BACKTEST_TRADES_NATIVE_TYPE),
    ).toBe(false);

    rerender(
      <WorkbenchContext.Provider
        value={makeWorkbenchContextForHost({
          locale: "zh-CN",
          messages: getWorkbenchMessages("zh-CN"),
          activeBacktestReplay: null,
          setActiveWorkspaceMode,
          exitBacktestTradeReplay,
        })}
      >
        <VelaWorkbenchHost
          gatewayClient={client}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={wsHarness.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    await waitFor(() => {
      expect(screen.queryByTestId("vela-backtest-replay-banner")).toBeNull();
    });
    fireEvent.click(screen.getByTestId(`vela-topbar-action-${TALARIA_ACTION_IDS.replay}`));
    expect((screen.getByTestId("vela-replay-toggle") as HTMLButtonElement).disabled).toBe(false);

    unmount();
    c1.cell.chart.destroy();
  });

  // [medium][spec] Source: .scratch/trade-layout-v2/issues/05-banners.md §1 & 验收
  it("shows snapshot replay above an existing active wakeup with overflow switcher while keeping wakeup disabled", async () => {
    const sampleBars = makeSampleBars();
    const ohlcv = sampleBars.map((b) => ({
      time: b.tsEvent,
      open: Number(b.open),
      high: Number(b.high),
      low: Number(b.low),
      close: Number(b.close),
      volume: Number(b.volume),
    }));
    const c1 = createHeadlessVelaCell("c1", "BINANCE:BTC-USDT-PERP", "60", ohlcv);
    await c1.cell.chart.ready();
    const wsHarness = createFullBridgeSpyWorkspace([c1]);

    const snapshotPayload: SnapshotReplayPayload = {
      snapshot: {
        snapshotId: "snap-overlap-001",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        cutoffTs: sampleBars[2]!.tsEvent,
        reason: "ALERT_TRIGGER",
        sha256: "b".repeat(64),
        createdTs: sampleBars[2]!.tsEvent,
        barCount: sampleBars.length,
        derivativeCount: 0,
        pluginContext: [],
      },
      parameterSource: "CURRENT_CONFIG_FALLBACK",
      pluginWarnings: ["Missing plugin context"],
      bars: sampleBars,
      derivatives: [],
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [],
      signals: [],
    };
    const { client } = makeFakeGatewayClient();
    (client as unknown as Record<string, unknown>).replaySnapshot = vi.fn(
      async () => snapshotPayload,
    );

    const activeWakeup = {
      wakeupId: "wk-overlap-1",
      source: "HUMAN" as const,
      status: "WAITING_AGENT" as const,
      analysisMode: "LIVE" as const,
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h" as const,
      cutoffTs: sampleBars[2]!.tsEvent,
      snapshotId: "snap-wk-1",
      anchor: {
        kind: "single_bar" as const,
        startTs: sampleBars[2]!.tsEvent,
        endTs: sampleBars[2]!.tsEvent,
        label: "Bar 3 focus",
      },
      note: "Check breakout",
      createdTs: sampleBars[2]!.tsEvent,
      updatedTs: sampleBars[2]!.tsEvent,
    };

    const ctxValue = makeWorkbenchContextForHost({
      locale: "zh-CN",
      messages: getWorkbenchMessages("zh-CN"),
      wakeupFocus: { status: "WAITING_AGENT", activeWakeup, waitingCount: 1 },
      recentWakeups: [activeWakeup],
    });

    const { rerender, unmount } = render(
      <WorkbenchContext.Provider value={ctxValue}>
        <VelaWorkbenchHost
          gatewayClient={client}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          snapshotReplay={{ snapshotId: "snap-overlap-001" }}
          canMountWorkspace={() => true}
          createWorkspace={wsHarness.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("vela-snapshot-replay-banner")).toBeTruthy();
    });
    expect(screen.queryByTestId("wakeup-active-banner")).toBeNull();
    expect(screen.getByTestId("task-banner-more-btn").textContent).toBe("另有 1 项");
    expect((screen.getByTestId("wakeup-composer-trigger") as HTMLButtonElement).disabled).toBe(true);

    // Switching to peek at the background wakeup banner must NOT re-enable wakeup trigger.
    fireEvent.click(screen.getByTestId("task-banner-more-btn"));
    fireEvent.click(screen.getByTestId("task-banner-switch-wakeup"));
    expect(screen.getByTestId("wakeup-active-banner")).toBeTruthy();
    expect((screen.getByTestId("wakeup-composer-trigger") as HTMLButtonElement).disabled).toBe(true);

    // Exiting snapshot replay reveals wakeup banner alone and re-enables wakeup trigger.
    rerender(
      <WorkbenchContext.Provider value={ctxValue}>
        <VelaWorkbenchHost
          gatewayClient={client}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          snapshotReplay={null}
          canMountWorkspace={() => true}
          createWorkspace={wsHarness.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );
    await waitFor(() => {
      expect(screen.getByTestId("wakeup-active-banner")).toBeTruthy();
    });
    expect(screen.queryByTestId("task-banner-more-btn")).toBeNull();
    expect((screen.getByTestId("wakeup-composer-trigger") as HTMLButtonElement).disabled).toBe(false);

    unmount();
    c1.cell.chart.destroy();
  });
});
