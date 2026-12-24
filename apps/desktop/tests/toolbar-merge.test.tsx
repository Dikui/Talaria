// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  registerIcon,
  iconMarkup,
  sidePanels,
  widgetActions,
  widgetAttachments,
  type WidgetContext,
} from "@talaria/vela/plugin";
import type { VelaWorkspaceOptions } from "@talaria/vela/workspace";
import {
  assertDecimalStr,
  type BarRecord,
  type ChartOverlay,
  type Instrument,
  type MarketBriefing,
  type PointInTimeView,
  type Timeframe,
  type VenueDescriptor,
  type WakeupEvent,
} from "@talaria/types";
import { ALL_OVERLAY_KIND_GROUPS } from "../src/chart/vela-cell-bridge.js";
import {
  TALARIA_ACTION_IDS,
  ensureTalariaWorkspaceChromeRegistered,
} from "../src/chart/vela-workspace-chrome.js";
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

// Ensure icons & chrome are registered in tests.
void registerIcon;

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class ResizeObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    };
  }
  ensureTalariaWorkspaceChromeRegistered();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

const BASE_TS = 1_700_000_000_000;
const HOUR_MS = 3_600_000;

const VENUES: readonly VenueDescriptor[] = [
  {
    venue: "binance",
    displayName: "Binance",
    shortName: "Binance",
    category: "crypto",
    supportedContractTypes: ["perpetual"],
    status: "ACTIVE",
  },
];

const INSTRUMENTS: readonly Instrument[] = [
  {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    venue: "binance",
    symbol: "BTCUSDT",
    baseAsset: "BTC",
    quoteAsset: "USDT",
    contractType: "perpetual",
    priceTick: assertDecimalStr("0.1"),
    qtyStep: assertDecimalStr("0.001"),
    active: true,
    contractValue: assertDecimalStr("1"),
    pricePrecision: 1,
    qtyPrecision: 3,
    minQty: assertDecimalStr("0.001"),
    minNotional: assertDecimalStr("5"),
    maxLeverage: 100,
    makerFeeRate: assertDecimalStr("0.0002"),
    takerFeeRate: assertDecimalStr("0.0005"),
    fundingIntervalHours: 8,
    settlementAsset: "USDT",
    status: "ACTIVE",
  } as unknown as Instrument,
];

function makeBars(): BarRecord[] {
  return [0, 1, 2, 3].map((i) => ({
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: "1h",
    tsEvent: BASE_TS + i * HOUR_MS,
    tsAvailable: BASE_TS + (i + 1) * HOUR_MS,
    open: assertDecimalStr(String(50000 + i * 10)),
    high: assertDecimalStr(String(50030 + i * 10)),
    low: assertDecimalStr(String(49980 + i * 10)),
    close: assertDecimalStr(String(50010 + i * 10)),
    volume: assertDecimalStr("10"),
    isClosed: true,
  }));
}

// Fake VelaWorkspace shell simulating topbar action buttons, attachments, side panels & screenshot.
function createTopbarTestWorkspace(opts: {
  readonly layout?: "desktop" | "mobile";
  readonly locale?: "en" | "zh-CN";
} = {}) {
  let latestCtx: WidgetContext | null = null;
  let replayActive = false;
  let replayPlaying = false;
  let replayCursor: number | null = null;
  let replayRemaining = 0;
  const replayListeners = new Map<string, Set<(payload?: unknown) => void>>();
  const wsListeners = new Map<string, Set<(payload?: unknown) => void>>();
  const hiddenTopbarItems = new Set<string>();
  const toggledPanels: string[] = [];
  const openSettings = vi.fn();
  const downloadScreenshot = vi.fn();
  const setTimezone = vi.fn();

  const emitReplay = (event: string, payload?: unknown) => {
    for (const cb of replayListeners.get(event) ?? []) cb(payload);
  };

  const chart = {
    on: vi.fn(() => () => {}),
    off: vi.fn(),
    bars: vi.fn(() => []),
    indicators: vi.fn(() => []),
    drawings: {
      supported: true,
      getTool: vi.fn(() => null),
      getMode: vi.fn(() => "normal"),
      getSnapMode: vi.fn(() => "none"),
      getStayMode: vi.fn(() => false),
      setStayMode: vi.fn(),
      getAll: vi.fn(() => []),
      all: vi.fn(() => []),
      list: vi.fn(() => []),
      sync: vi.fn(),
      add: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      select: vi.fn(),
      setSelection: vi.fn(),
      isFavorite: vi.fn(() => false),
      setTool: vi.fn(),
      setMode: vi.fn(),
      setSnapMode: vi.fn(),
      canUndo: vi.fn(() => false),
      canRedo: vi.fn(() => false),
      undo: vi.fn(),
      redo: vi.fn(),
      fromJSON: vi.fn(),
      toJSON: vi.fn(() => ({ version: 1, drawings: [] })),
      on: vi.fn(() => () => {}),
    },
    marks: {
      setGroups: vi.fn(),
      setMarks: vi.fn(),
      setGroupVisible: vi.fn(),
      canUndo: vi.fn(() => false),
      canRedo: vi.fn(() => false),
      on: vi.fn(() => () => {}),
    },
    addNativeIndicator: vi.fn(() => ({
      id: "ind-1",
      nativeType: "talaria.core",
      title: "Core",
      remove: vi.fn(),
      setVisible: vi.fn(),
      inputValues: () => ({}),
    })),
    getVisibleRange: vi.fn(() => ({ from: BASE_TS, to: BASE_TS + 3 * HOUR_MS })),
    setVisibleRange: vi.fn(),
    renderer: {
      features: ["marks"],
      capabilities: { timelineMarks: true },
      setTimelineMarks: vi.fn(),
      set: vi.fn(),
      openSettings,
    },
  };

  const cell = {
    id: "c1",
    symbol: "BINANCE:BTC-USDT-PERP",
    timeframe: "60",
    chart,
    setSymbol: vi.fn(),
    setTimeframe: vi.fn(),
  };

  const createWorkspace = vi.fn(
    (container: HTMLElement, wsOptions: VelaWorkspaceOptions): VelaWorkspaceLike => {
      void wsOptions;
      const root = document.createElement("div");
      root.className = "vela-workspace";
      root.dataset.layout = opts.layout ?? "desktop";

      const topbar = document.createElement("div");
      topbar.className = "vela-widget-topbar";
      const leftActionsHost = document.createElement("span");
      leftActionsHost.className = "vela-widget-actions-left";
      const rightActionsHost = document.createElement("span");
      rightActionsHost.className = "vela-widget-actions";
      topbar.append(leftActionsHost, rightActionsHost);

      const wsMain = document.createElement("div");
      wsMain.className = "vela-ws-main";
      const cellHost = document.createElement("div");
      cellHost.className = "vela-cell-host";
      wsMain.appendChild(cellHost);

      const bottombar = document.createElement("div");
      bottombar.className = "vela-widget-bottombar";
      const stripsHost = document.createElement("div");
      stripsHost.className = "vela-ws-strips";
      const panelsHost = document.createElement("div");
      panelsHost.className = "vela-panels-host";

      root.append(topbar, wsMain, stripsHost, bottombar, panelsHost);
      container.appendChild(root);

      const ctx: WidgetContext = {
        chart: chart as unknown as WidgetContext["chart"],
        symbol: cell.symbol,
        timeframe: cell.timeframe,
        priceStyle: "candles",
        setSymbol: vi.fn(),
        setTimeframe: vi.fn(),
        setPriceStyle: vi.fn(),
        openSymbolSearch: vi.fn(),
        togglePanel: vi.fn((id: string) => {
          toggledPanels.push(id);
        }),
        dockStrip: (el: HTMLElement) => {
          stripsHost.appendChild(el);
          const undock = (() => el.remove()) as ReturnType<WidgetContext["dockStrip"]>;
          undock.cover = vi.fn();
          return undock;
        },
        dockEdge: () => () => {},
        host: root,
        i18n: {
          locale: opts.locale ?? "zh-CN",
          direction: "ltr",
          t: (m) => (typeof m === "string" ? m : m.defaultMessage),
          format: {} as WidgetContext["i18n"]["format"],
        } as WidgetContext["i18n"],
        toast: vi.fn(),
        addIndicator: vi.fn(),
        addNativeIndicator: vi.fn(),
        stateChanged: vi.fn(),
        topbar: {
          isVisible: (id) => !hiddenTopbarItems.has(id),
          setVisible: (id, visible) => {
            if (visible) hiddenTopbarItems.delete(id);
            else hiddenTopbarItems.add(id);
          },
        },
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
      latestCtx = ctx;

      for (const action of widgetActions("topbar", ctx)) {
        if (action.target !== "topbar") continue;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.dataset.actionId = action.id;
        btn.className = action.align === "left" ? "vela-widget-action-left" : "vela-widget-action";
        btn.textContent = typeof action.label === "string" ? action.label : action.label.defaultMessage;
        btn.addEventListener("click", () => action.run(ctx));
        (action.align === "left" ? leftActionsHost : rightActionsHost).appendChild(btn);
      }

      const disposers: Array<() => void> = [];
      for (const panel of sidePanels()) {
        if (!panel.id.startsWith("talaria.")) continue;
        const body = document.createElement("div");
        panelsHost.appendChild(body);
        const h = panel.mount(ctx, body, {
          slot: document.createElement("div"),
          setTitle: vi.fn(),
          maximized: false,
          setMaximized: vi.fn(),
          close: vi.fn(),
        });
        if (h?.destroy) disposers.push(() => h.destroy?.());
      }
      for (const att of widgetAttachments()) {
        if (!att.id.startsWith("talaria.")) continue;
        disposers.push(att.mount(ctx));
      }

      return {
        root,
        replay: {
          start: vi.fn(async ({ from }: { from: number }) => {
            replayActive = true;
            replayPlaying = false;
            replayCursor = from;
            replayRemaining = 2;
            emitReplay("replay:start", { cursorTime: from, remaining: 2 });
          }),
          step: vi.fn(() => true),
          play: vi.fn(() => {
            replayPlaying = true;
            emitReplay("replay:play");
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
            emitReplay("replay:end");
          }),
          get state() {
            return {
              active: replayActive,
              playing: replayPlaying,
              cursorTime: replayCursor,
              remaining: replayRemaining,
              nextTime: replayCursor ? replayCursor + HOUR_MS : null,
              intervalMs: 1000,
            };
          },
          get bounds() {
            return { first: BASE_TS, last: BASE_TS + 3 * HOUR_MS };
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
        } as unknown as VelaWorkspaceLike["replay"],
        cells: () => [cell] as unknown as ReturnType<VelaWorkspaceLike["cells"]>,
        active: cell as unknown as VelaWorkspaceLike["active"],
        chart: chart as unknown as VelaWorkspaceLike["chart"],
        setTheme: vi.fn(),
        setLocale: vi.fn(),
        setLayout: vi.fn(),
        downloadScreenshot,
        setTimezone,
        on: vi.fn((event: string, cb: (payload?: unknown) => void) => {
          let set = wsListeners.get(event);
          if (!set) {
            set = new Set();
            wsListeners.set(event, set);
          }
          set.add(cb);
          return () => set.delete(cb);
        }) as unknown as VelaWorkspaceLike["on"],
        toast: vi.fn(),
        destroy: vi.fn(() => {
          for (const d of disposers) d();
        }),
      };
    },
  );

  return {
    createWorkspace,
    hiddenTopbarItems,
    toggledPanels,
    openSettings,
    downloadScreenshot,
    setTimezone,
    getCtx: () => latestCtx,
  };
}

function makeGatewayMock(overrides: Partial<TalariaGatewayClient> = {}): TalariaGatewayClient {
  const sampleBars = makeBars();
  return {
    getConnectionInfo: vi.fn(() => ({
      baseUrl: "http://127.0.0.1:41999",
      wsUrl: "ws://127.0.0.1:41999",
      humanToken: "tok",
    })),
    listVenues: vi.fn(async () => VENUES),
    listVenueCapabilities: vi.fn(async () => []),
    listInstruments: vi.fn(async () => INSTRUMENTS),
    queryBars: vi.fn(
      async (instrumentId: string, timeframe: Timeframe, cutoffTs = Date.now()): Promise<PointInTimeView> => ({
        instrument: INSTRUMENTS[0]!,
        timeframe,
        cutoffTs,
        bars: sampleBars.map((b) => ({ ...b, instrumentId, timeframe })),
        derivatives: [],
      }),
    ),
    computeChartState: vi.fn(async () => ({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h" as const,
      cutoffTs: Date.now(),
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [],
      signals: [],
      activePlugins: [],
    })),
    listPlugins: vi.fn(async () => []),
    listOverlays: vi.fn(async () => []),
    listBriefings: vi.fn(async () => []),
    listDrafts: vi.fn(async () => []),
    listAlertRules: vi.fn(async () => []),
    listAlertTriggers: vi.fn(async () => []),
    listSnapshots: vi.fn(async () => []),
    getSnapshot: vi.fn(async () => null),
    listAuditRecords: vi.fn(async () => []),
    getSystemState: vi.fn(async () => ({ mode: "ANALYSIS_ONLY" as const, tsUtc: BASE_TS })),
    getLatestDerivatives: vi.fn(async () => ({})),
    getFeedStatuses: vi.fn(async () => []),
    listDownloadJobs: vi.fn(async () => []),
    listLocalDatasets: vi.fn(async () => []),
    listPinnedCollectors: vi.fn(async () => ({ instrumentIds: [] })),
    subscribeEvents: vi.fn(() => () => {}),
    ...overrides,
  } as unknown as TalariaGatewayClient;
}

function makeCtxValue(overrides: Partial<WorkbenchContextValue> = {}): WorkbenchContextValue {
  const locale = overrides.locale ?? "zh-CN";
  return {
    locale,
    messages: getWorkbenchMessages(locale),
    theme: "dark",
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: "1h",
    instruments: INSTRUMENTS,
    activeInstrument: INSTRUMENTS[0]!,
    bars: makeBars(),
    overlays: [],
    filteredOverlays: [],
    activeSources: ["HUMAN", "SCRIPT", "AI"],
    activeKindGroups: [...ALL_OVERLAY_KIND_GROUPS],
    drafts: [],
    alerts: [],
    triggers: [],
    snapshots: [],
    audits: [],
    plugins: [],
    latestDerivatives: {},
    derivatives: [],
    localDatasets: [],
    scanJobs: [],
    backtestJobs: [],
    watchlists: [],
    venues: VENUES,
    venueCapabilities: [],
    executionRounds: [],
    subAccounts: [],
    accountSummary: null,
    activeSubAccountId: "paper-default",
    feedStatuses: [],
    downloadJobs: [],
    briefings: [],
    conclusions: [],
    systemModeIntervals: [],
    tradeJournal: [],
    activeOverlaysAndAlerts: null,
    systemMode: "ANALYSIS_ONLY",
    loading: false,
    toggleSourceFilter: vi.fn(),
    clearAiOutputs: vi.fn(async () => {}),
    ...overrides,
  } as unknown as WorkbenchContextValue;
}

describe("Ticket 04: Toolbar merge & Manage AI outputs", () => {
  // [medium][spec] Source: issues/04-toolbar-merge.md & spec.md §5.2
  it("removes vela-host-strip, hides built-in screenshot button, preserves Mod+Alt+S, and uses a distinct shield-camera snapshot icon", async () => {
    const ws = createTopbarTestWorkspace({ locale: "zh-CN" });
    const gw = makeGatewayMock();

    render(
      <WorkbenchContext.Provider value={makeCtxValue()}>
        <VelaWorkbenchHost
          gatewayClient={gw}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={ws.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    expect(screen.queryByTestId("vela-host-strip")).toBeNull();
    expect(screen.queryByTestId("clear-ai-outputs-btn")).toBeNull();
    expect(ws.hiddenTopbarItems.has("screenshot")).toBe(true);

    // Distinct shield+camera path for talaria-snapshot (not a plain camera)
    const snapIconSvg = iconMarkup("talaria-snapshot") ?? "";
    expect(snapIconSvg).toContain("3.6v4.1");

    // Mod+Alt+S still triggers PNG export
    fireEvent.keyDown(window, { key: "s", code: "KeyS", metaKey: true, altKey: true });
    expect(ws.downloadScreenshot).toHaveBeenCalledTimes(1);
  });

  // [medium][spec] Source: issues/04-toolbar-merge.md §1
  it("mounts Layers dropdown in topbar with display-only toggles and shows 2/3 fraction when a source is hidden", async () => {
    const ws = createTopbarTestWorkspace({ locale: "zh-CN" });
    const gw = makeGatewayMock();
    const toggleSourceFilter = vi.fn();
    const setOverlayView = vi.fn();
    const retired: ChartOverlay = {
      instrumentId: "BINANCE:BTC-USDT-PERP", overlayId: "retired", source: "AI",
      kind: "key_level", geometry: { kind: "key_level", price: assertDecimalStr("12"), startTs: BASE_TS },
      title: "旧支撑", active: false, createdTs: BASE_TS, updatedTs: BASE_TS, lineage: [],
      lifecycle: { level: "1d", status: "invalid", reason: "回踩失败", purposes: [] },
    };
    vi.mocked(gw.listOverlays).mockImplementation(async (_, __, filter) => filter?.includeInactive ? [retired] : []);

    const { rerender } = render(
      <WorkbenchContext.Provider value={makeCtxValue({ activeSources: ["HUMAN", "SCRIPT", "AI"], toggleSourceFilter, setOverlayView })}>
        <VelaWorkbenchHost
          gatewayClient={gw}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={ws.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    const layersBtn = document.querySelector(`[data-action-id="${TALARIA_ACTION_IDS.layers}"]`) as HTMLButtonElement;
    expect(layersBtn).not.toBeNull();
    expect(layersBtn.textContent).not.toContain("2/3");

    fireEvent.click(layersBtn);
    const popover = await screen.findByTestId("topbar-layers-popover");
    expect(within(popover).queryByTestId("clear-ai-outputs-btn")).toBeNull();
    expect(within(popover).getAllByRole("menuitemcheckbox")).toHaveLength(3);
    expect(popover.querySelectorAll("button")).toHaveLength(3);
    expect(popover.textContent).not.toContain("清理 AI");
    fireEvent.change(within(popover).getByRole("combobox", { name: "结构级别" }), { target: { value: "1d" } });
    expect(setOverlayView).toHaveBeenCalledWith({ level: "1d" });
    fireEvent.change(within(popover).getByRole("combobox", { name: "用途" }), { target: { value: "structure" } });
    expect(setOverlayView).toHaveBeenCalledWith({ purpose: "structure" });
    fireEvent.change(within(popover).getByRole("combobox", { name: "状态" }), { target: { value: "dormant" } });
    expect(setOverlayView).toHaveBeenCalledWith({ status: "dormant" });
    fireEvent.click(within(popover).getByText("标记详情与历史"));
    fireEvent.click(within(popover).getByLabelText("查看失效记录"));
    const retiredRow = await within(popover).findByText(/旧支撑/);
    fireEvent.click(retiredRow);
    expect(within(popover).getByText(/回踩失败/)).toBeTruthy();
    fireEvent.click(within(popover).getByTestId("source-toggle-AI"));
    expect(toggleSourceFilter).toHaveBeenCalledWith("AI");

    rerender(
      <WorkbenchContext.Provider value={makeCtxValue({ activeSources: ["HUMAN", "SCRIPT"], toggleSourceFilter })}>
        <VelaWorkbenchHost
          gatewayClient={gw}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={ws.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    expect(layersBtn.textContent).toContain("2/3");

    // Esc closes popover and restores focus
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("topbar-layers-popover")).toBeNull();
    });
    expect(document.activeElement).toBe(layersBtn);
  });

  // [medium][spec] Source: issues/04-toolbar-merge.md §1 & spec.md §6.4
  it("mounts AI Trajectory controls in topbar and Replay dropdown starts K 线推演 or opens Snapshots", async () => {
    const ws = createTopbarTestWorkspace({ locale: "zh-CN" });
    const gw = makeGatewayMock();

    render(
      <WorkbenchContext.Provider value={makeCtxValue()}>
        <VelaWorkbenchHost
          gatewayClient={gw}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={ws.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    const topbar = document.querySelector(".vela-widget-topbar")!;
    expect(within(topbar as HTMLElement).getByTestId("agent-trajectory-controls")).toBeTruthy();
    expect(within(topbar as HTMLElement).getByTestId("agent-traj-step-prev")).toBeTruthy();
    expect(within(topbar as HTMLElement).getByTestId("agent-traj-step-next")).toBeTruthy();
    expect(within(topbar as HTMLElement).getByTestId("wakeup-composer-trigger")).toBeTruthy();
    expect(within(topbar as HTMLElement).getByTestId("wakeup-summary-toggle")).toBeTruthy();

    const replayBtn = document.querySelector(`[data-action-id="${TALARIA_ACTION_IDS.replay}"]`) as HTMLButtonElement;
    fireEvent.click(replayBtn);
    const replayMenu = await screen.findByTestId("topbar-replay-popover");
    const toggleBtn = within(replayMenu).getByTestId("vela-replay-toggle");
    expect(toggleBtn.textContent).toContain("K 线推演");

    await act(async () => {
      fireEvent.click(toggleBtn);
    });
    expect(await screen.findByTestId("vela-bar-replay-banner")).toBeTruthy();
    expect(screen.getByTestId("vela-replay-play")).toBeTruthy();
    expect(screen.getByTestId("vela-replay-step")).toBeTruthy();
  });

  // [medium][spec] Source: issues/04-toolbar-merge.md §1 & §4 & spec.md §6.6
  it("opens Manage AI Outputs confirmation dialog with all-timeframe real counts from More menu and requires confirmation", async () => {
    const ws = createTopbarTestWorkspace({ locale: "zh-CN" });
    const allTfOverlays: ChartOverlay[] = [
      {
        overlayId: "ov-1h",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        kind: "key_level",
        source: "AI",
        title: "AI 1h",
        geometry: { kind: "key_level", price: assertDecimalStr("50000"), startTs: BASE_TS },
        lineage: [],
        createdTs: BASE_TS,
        updatedTs: BASE_TS,
        active: true,
      },
      {
        overlayId: "ov-4h",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "4h",
        kind: "key_level",
        source: "AI",
        title: "AI 4h",
        geometry: { kind: "key_level", price: assertDecimalStr("51000"), startTs: BASE_TS },
        lineage: [],
        createdTs: BASE_TS,
        updatedTs: BASE_TS,
        active: true,
      },
    ];
    const allTfBriefings: MarketBriefing[] = [
      {
        briefingId: "br-1d",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1d",
        source: "AI",
        title: "AI Daily",
        summary: "Summary",
        keyFindings: [],
        snapshotId: "snap-1d",
        evidenceRefs: [],
        createdTs: BASE_TS,
        updatedTs: BASE_TS,
        active: true,
      },
    ];
    const listOverlays = vi.fn(async (_id: string, tf?: Timeframe) =>
      tf ? allTfOverlays.filter((o) => o.timeframe === tf) : allTfOverlays,
    );
    const listBriefings = vi.fn(async (filter?: { timeframe?: Timeframe }) =>
      filter?.timeframe ? allTfBriefings.filter((b) => b.timeframe === filter.timeframe) : allTfBriefings,
    );
    const clearAiOutputs = vi.fn(async () => {});
    const gw = makeGatewayMock({ listOverlays, listBriefings } as unknown as Partial<TalariaGatewayClient>);

    render(
      <WorkbenchContext.Provider value={makeCtxValue({ clearAiOutputs })}>
        <VelaWorkbenchHost
          gatewayClient={gw}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={ws.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    const moreBtn = document.querySelector(`[data-action-id="${TALARIA_ACTION_IDS.more}"]`) as HTMLButtonElement;
    fireEvent.click(moreBtn);
    const moreMenu = await screen.findByTestId("topbar-more-popover");

    // Export PNG works from More menu
    fireEvent.click(within(moreMenu).getByTestId("more-export-png-btn"));
    expect(ws.downloadScreenshot).toHaveBeenCalledTimes(1);

    // Re-open More menu -> Manage AI Outputs…
    fireEvent.click(moreBtn);
    const moreMenu2 = await screen.findByTestId("topbar-more-popover");
    fireEvent.click(within(moreMenu2).getByTestId("more-manage-ai-outputs-btn"));

    const dialog = await screen.findByTestId("manage-ai-outputs-dialog");
    expect(dialog.getAttribute("role")).toBe("alertdialog");
    expect(clearAiOutputs).not.toHaveBeenCalled();

    await waitFor(() => {
      // Must query WITHOUT timeframe to get all-timeframe totals (2 overlays + 1 briefing)
      expect(listOverlays).toHaveBeenCalledWith("BINANCE:BTC-USDT-PERP", undefined, {
        outputSources: ["AI"],
      });
      expect(dialog.textContent).toContain("所有周期");
      expect(dialog.textContent).toContain("软停用");
      expect(dialog.textContent).toContain("2");
      expect(dialog.textContent).toContain("1");
    });

    // Cancel closes dialog without calling clearAiOutputs
    fireEvent.click(within(dialog).getByTestId("manage-ai-cancel-btn"));
    expect(clearAiOutputs).not.toHaveBeenCalled();
    expect(screen.queryByTestId("manage-ai-outputs-dialog")).toBeNull();
    expect(document.activeElement).toBe(moreBtn);

    // Re-open and confirm -> calls clearAiOutputs
    fireEvent.click(moreBtn);
    fireEvent.click(within(await screen.findByTestId("topbar-more-popover")).getByTestId("more-manage-ai-outputs-btn"));
    const dialog2 = await screen.findByTestId("manage-ai-outputs-dialog");
    await waitFor(() => {
      expect((within(dialog2).getByTestId("manage-ai-confirm-btn") as HTMLButtonElement).disabled).toBe(false);
    });
    await act(async () => {
      fireEvent.click(within(dialog2).getByTestId("manage-ai-confirm-btn"));
    });
    expect(clearAiOutputs).toHaveBeenCalledTimes(1);
  });

  // [medium][spec] Source: issues/04-toolbar-merge.md §4 & spec.md §6.6
  it("disables Manage AI Outputs entry during read-only snapshot replay and exposes recent wakeup summary via split caret", async () => {
    const ws = createTopbarTestWorkspace({ locale: "zh-CN" });
    const recentWakeups: WakeupEvent[] = [
      {
        wakeupId: "wk-1",
        source: "HUMAN",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        analysisMode: "LIVE",
        anchor: { kind: "single_bar", startTs: BASE_TS, endTs: BASE_TS, label: "Key Bar" },
        cutoffTs: BASE_TS,
        snapshotId: "snap-1",
        status: "WAITING_AGENT",
        createdTs: BASE_TS,
        updatedTs: BASE_TS,
      },
    ];
    const gw = makeGatewayMock();

    const { rerender } = render(
      <WorkbenchContext.Provider value={makeCtxValue({ recentWakeups })}>
        <VelaWorkbenchHost
          gatewayClient={gw}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={ws.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    // Split caret opens recent wakeups & Webhook summary
    fireEvent.click(screen.getByTestId("wakeup-summary-toggle"));
    const summaryPop = await screen.findByTestId("wakeup-summary-popover");
    expect(summaryPop.textContent).toContain("Key Bar");
    expect(within(summaryPop).getByTestId("wakeup-summary-webhook-status")).toBeTruthy();
    expect(within(summaryPop).getByTestId("wakeup-summary-open-collab")).toBeTruthy();

    // Enter snapshot replay -> Manage AI Outputs disabled
    rerender(
      <WorkbenchContext.Provider
        value={makeCtxValue({
          recentWakeups,
          focusedReplay: { snapshotId: "snap-1" } as unknown as WorkbenchContextValue["focusedReplay"],
        })}
      >
        <VelaWorkbenchHost
          gatewayClient={gw}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          snapshotReplay={{ snapshotId: "snap-1" }}
          canMountWorkspace={() => true}
          createWorkspace={ws.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    const moreBtn = document.querySelector(`[data-action-id="${TALARIA_ACTION_IDS.more}"]`) as HTMLButtonElement;
    fireEvent.click(moreBtn);
    const manageBtn = within(await screen.findByTestId("topbar-more-popover")).getByTestId(
      "more-manage-ai-outputs-btn",
    ) as HTMLButtonElement;
    expect(manageBtn.disabled).toBe(true);
  });
});
