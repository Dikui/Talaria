// @vitest-environment jsdom
/**
 * Tests for Ticket 08: Responsive tiers + fullscreen/narrow floating mini bar.
 * Sources: issues/08-responsive.md, spec.md §6.1-7, §7, §9 P1-6.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { widgetAttachments, type WidgetContext } from "@talaria/vela/plugin";
import type { VelaWorkspaceOptions } from "@talaria/vela/workspace";
import {
  assertDecimalStr,
  NOOP_HEALTH_READER,
  type BarRecord,
  type Instrument,
  type PositionRound,
  type ProposalDraft,
  type SubAccountConfig,
  type SubAccountSummary,
  type SystemTradingMode,
  type VenueDescriptor,
} from "@talaria/types";
import {
  TALARIA_ACTION_IDS,
  TALARIA_ATTACHMENT_IDS,
  bindTalariaWorkspaceChrome,
  ensureTalariaWorkspaceChromeRegistered,
  notifyTalariaAlertTrigger,
  setTalariaChartFullscreen,
  updateTalariaWorkspaceChrome,
} from "../src/chart/vela-workspace-chrome.js";
import { App } from "../src/renderer/App.js";
import { MoreMenuPopover } from "../src/renderer/components/ToolbarPopovers.js";
import type { VelaWorkspaceLike } from "../src/renderer/components/VelaWorkbenchHost.js";
import type { TalariaGatewayClient } from "../src/renderer/lib/gateway-client.js";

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

const SAMPLE_BARS: readonly BarRecord[] = [0, 1, 2, 3].map((i) => ({
  instrumentId: "BINANCE:BTC-USDT-PERP",
  timeframe: "1h",
  tsEvent: BASE_TS + i * HOUR_MS,
  tsAvailable: BASE_TS + (i + 1) * HOUR_MS,
  open: assertDecimalStr(String(68000 + i * 10)),
  high: assertDecimalStr(String(68050 + i * 10)),
  low: assertDecimalStr(String(67980 + i * 10)),
  close: assertDecimalStr(String(68020 + i * 10)),
  volume: assertDecimalStr("10"),
  isClosed: true,
}));

function makeSubAccount(): SubAccountConfig {
  return {
    subAccountId: "paper-default",
    displayName: "Paper Default",
    mode: "paper",
    venue: "binance",
    marginMode: "isolated",
    positionMode: "one_way",
    initialBalance: assertDecimalStr("10000"),
    quoteAsset: "USDT",
    maxLeverage: 20,
    maxCompositeLeverage: assertDecimalStr("10"),
    defaultRUnitPct: assertDecimalStr("1"),
    maxSingleRPct: assertDecimalStr("2"),
    maxOpenRiskR: assertDecimalStr("5"),
    maxClusterRiskR: assertDecimalStr("3"),
    minNetRR: assertDecimalStr("1"),
    liqSafetyBufferPct: assertDecimalStr("1"),
    dailyLossLimitPct: assertDecimalStr("5"),
    peakDrawdownSoftPct: assertDecimalStr("8"),
    peakDrawdownHardPct: assertDecimalStr("15"),
    maxConsecutiveLosses: 4,
    highVolPercentileThreshold: assertDecimalStr("85"),
    highVolRiskScale: assertDecimalStr("0.5"),
    minProfitRForBreakeven: assertDecimalStr("0.5"),
    active: true,
    createdTs: BASE_TS,
    updatedTs: BASE_TS,
  };
}

function makeAccountSummary(config: SubAccountConfig): SubAccountSummary {
  return {
    config,
    balances: {
      EQUITY_CAPITAL: assertDecimalStr("-10000"),
      ASSET_AVAILABLE: assertDecimalStr("9500"),
      ASSET_PENDING_RESERVE: assertDecimalStr("0"),
      ASSET_MARGIN_LOCKED: assertDecimalStr("500"),
      PNL_REALIZED: assertDecimalStr("0"),
      EXPENSE_TRADING_FEE: assertDecimalStr("0"),
      REBATE_TRADING_FEE: assertDecimalStr("0"),
      INCOME_FUNDING: assertDecimalStr("0"),
      EXPENSE_FUNDING: assertDecimalStr("0"),
      EXPENSE_LIQUIDATION_PENALTY: assertDecimalStr("0"),
    },
    equity: assertDecimalStr("10000"),
    unrealizedPnl: assertDecimalStr("0"),
    compositeLeverage: assertDecimalStr("0.5"),
    openRiskR: assertDecimalStr("1"),
    dailyPnl: assertDecimalStr("0"),
    peakEquity: assertDecimalStr("10000"),
    drawdownPct: assertDecimalStr("0"),
    consecutiveLosses: 0,
    activeRoundCount: 1,
    ledgerSeq: 2,
  };
}

// Fake matchMedia controller simulating viewport width changes in jsdom.
function installMatchMediaStub(initialNarrow: boolean) {
  let narrow = initialNarrow;
  const listeners = new Set<(e: { matches: boolean; media: string }) => void>();
  const orig = window.matchMedia;
  const stub = vi.fn((query: string) => ({
    matches: query.includes("639px") ? narrow : false,
    media: query,
    onchange: null,
    addEventListener: (_type: string, cb: (e: { matches: boolean; media: string }) => void) => {
      listeners.add(cb);
    },
    removeEventListener: (_type: string, cb: (e: { matches: boolean; media: string }) => void) => {
      listeners.delete(cb);
    },
    addListener: (cb: (e: { matches: boolean; media: string }) => void) => {
      listeners.add(cb);
    },
    removeListener: (cb: (e: { matches: boolean; media: string }) => void) => {
      listeners.delete(cb);
    },
    dispatchEvent: () => true,
  }));
  Object.defineProperty(window, "matchMedia", {
    value: stub,
    configurable: true,
    writable: true,
  });
  return {
    setNarrow(next: boolean) {
      narrow = next;
      for (const cb of [...listeners]) {
        cb({ matches: next, media: "(max-width: 639px)" });
      }
    },
    restore() {
      Object.defineProperty(window, "matchMedia", {
        value: orig,
        configurable: true,
        writable: true,
      });
    },
  };
}

// Fake VelaWorkspace shell supporting ctx.fullscreen control & alerts dock state.
function createFullscreenWorkspaceMock(locale: "zh-CN" | "en" = "zh-CN") {
  let fullscreenOn = false;
  const fullscreenListeners = new Set<(on: boolean) => void>();
  const fullscreenSetCalls: boolean[] = [];

  const setFullscreen = (on: boolean) => {
    fullscreenSetCalls.push(on);
    if (fullscreenOn === on) return;
    fullscreenOn = on;
    for (const cb of [...fullscreenListeners]) cb(on);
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
    getVisibleRange: vi.fn(() => ({ from: BASE_TS, to: BASE_TS + 3 * HOUR_MS })),
    setVisibleRange: vi.fn(),
    renderer: {
      features: ["marks"],
      capabilities: { timelineMarks: true },
      setTimelineMarks: vi.fn(),
      set: vi.fn(),
      openSettings: vi.fn(),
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
    (container: HTMLElement, _opts: VelaWorkspaceOptions): VelaWorkspaceLike => {
      const root = document.createElement("div");
      root.className = "vela-workspace";
      root.dataset.layout = "desktop";

      const topbar = document.createElement("div");
      topbar.className = "vela-widget-topbar";
      const leftActionsHost = document.createElement("span");
      leftActionsHost.className = "vela-widget-actions-left";
      const layersBtn = document.createElement("button");
      layersBtn.dataset.actionId = TALARIA_ACTION_IDS.layers;
      leftActionsHost.appendChild(layersBtn);
      const rightActionsHost = document.createElement("span");
      rightActionsHost.className = "vela-widget-actions";
      const moreBtn = document.createElement("button");
      moreBtn.dataset.actionId = TALARIA_ACTION_IDS.more;
      rightActionsHost.appendChild(moreBtn);
      topbar.append(leftActionsHost, rightActionsHost);

      const wsMain = document.createElement("div");
      wsMain.className = "vela-ws-main";
      const bottombar = document.createElement("div");
      bottombar.className = "vela-widget-bottombar";
      const stripsHost = document.createElement("div");
      stripsHost.className = "vela-ws-strips";
      root.append(topbar, wsMain, stripsHost, bottombar);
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
        togglePanel: vi.fn(),
        dockStrip: (el: HTMLElement) => {
          stripsHost.appendChild(el);
          const undock = (() => el.remove()) as ReturnType<WidgetContext["dockStrip"]>;
          undock.cover = vi.fn();
          return undock;
        },
        dockEdge: () => () => {},
        host: root,
        i18n: {
          locale,
          direction: "ltr",
          t: (m) => (typeof m === "string" ? m : m.defaultMessage),
          format: {} as WidgetContext["i18n"]["format"],
        } as WidgetContext["i18n"],
        toast: vi.fn(),
        addIndicator: vi.fn(),
        addNativeIndicator: vi.fn(),
        stateChanged: vi.fn(),
        topbar: {
          isVisible: () => true,
          setVisible: () => {},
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
        fullscreen: {
          isOn: () => fullscreenOn,
          set: setFullscreen,
          onDidChange: (cb) => {
            fullscreenListeners.add(cb);
            return () => fullscreenListeners.delete(cb);
          },
        },
      };

      const disposers = widgetAttachments().map((att) => att.mount(ctx)).filter(Boolean);

      return {
        root,
        replay: {
          state: { active: false, playing: false, cursorTime: null, remaining: 0 },
          bounds: { first: BASE_TS, last: BASE_TS + 3 * HOUR_MS },
          on: vi.fn(() => () => {}),
          start: vi.fn(),
          stop: vi.fn(),
          play: vi.fn(),
          pause: vi.fn(),
          step: vi.fn(),
        } as unknown as VelaWorkspaceLike["replay"],
        cells: () => [cell] as unknown as ReturnType<VelaWorkspaceLike["cells"]>,
        active: cell as unknown as VelaWorkspaceLike["active"],
        chart: chart as unknown as VelaWorkspaceLike["chart"],
        setTheme: vi.fn(),
        setLocale: vi.fn(),
        setLayout: vi.fn(),
        on: vi.fn(() => () => {}),
        toast: vi.fn(),
        downloadScreenshot: vi.fn(),
        destroy: () => {
          for (const d of disposers) {
            if (typeof d === "function") d();
          }
          root.remove();
        },
      };
    },
  );

  return {
    createWorkspace,
    setFullscreen,
    fullscreenSetCalls,
    getFullscreen: () => fullscreenOn,
    getListenerCount: () => fullscreenListeners.size,
  };
}

function makeGatewayStub(overrides: Partial<TalariaGatewayClient> = {}): TalariaGatewayClient {
  const sa = makeSubAccount();
  const round: PositionRound = {
    roundId: "r-resp-1",
    subAccountId: sa.subAccountId,
    instrumentId: "BINANCE:BTC-USDT-PERP",
    direction: "LONG",
    status: "OPEN",
    entryAvgPrice: assertDecimalStr("68000"),
    currentQty: assertDecimalStr("0.1"),
    stopLossPrice: assertDecimalStr("67000"),
    riskR: assertDecimalStr("1"),
    unrealizedPnl: assertDecimalStr("20"),
    realizedPnl: assertDecimalStr("0"),
    marginUsed: assertDecimalStr("500"),
    leverage: 10,
    takeProfitTargets: [],
    openedTs: BASE_TS,
    updatedTs: BASE_TS,
  } as unknown as PositionRound;
  const draft: ProposalDraft = {
    draftId: "d-resp-1",
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: "1h",
    kind: "overlay",
    source: "AI",
    status: "PENDING_REVIEW",
    title: "Test Proposal",
    rationale: "test",
    payload: {},
    createdTs: BASE_TS,
    updatedTs: BASE_TS,
  } as unknown as ProposalDraft;

  return {
    getConnectionInfo: () => ({
      baseUrl: "http://127.0.0.1:47821",
      wsUrl: "ws://127.0.0.1:47821/ws",
      token: "tok",
    }),
    listVenues: async () => VENUES,
    discoverVenueInstruments: async () => [],
    selectVenueInstrument: async () => INSTRUMENTS[0]!,
    listInstruments: async () => INSTRUMENTS,
    listWatchlists: async () => [],
    listFeedStatuses: async () => [],
    listDownloadJobs: async () => [],
    listLocalDatasets: async () => [],
    listPlugins: async () => [],
    listOverlays: async () => [],
    listBriefings: async () => [],
    listConclusions: async () => ({ items: [], totalCount: 0, nextCursor: null }),
    listDrafts: async () => [draft],
    listAlerts: async () => [],
    listAlertRules: async () => [],
    listAlertTriggers: async () => [],
    listSnapshots: async () => [],
    listAudits: async () => [],
    listAuditRecords: async () => [],
    listWakeupEvents: async () => [],
    getWakeupFocus: async () => ({ status: "IDLE", activeWakeup: null, waitingCount: 0 }),
    getWebhookState: async () => null,
    getSystemMode: async () => "ACTIVE" as SystemTradingMode,
    getSystemHealth: async () => NOOP_HEALTH_READER.getSummary(),
    listSystemAnomalies: async () => [],
    getSystemModeHistory: async () => [],
    getViewingCacheStats: async () => ({ totalBytes: 0, barCount: 0, seriesCount: 0, fileCount: 0 }),
    listPinnedCollectors: async () => [],
    listVenueCapabilities: async () => [],
    listSubAccounts: async () => [sa],
    getAccountSummary: async () => makeAccountSummary(sa),
    getSystemState: async () => ({ mode: "ACTIVE" as SystemTradingMode, lastUpdatedTs: BASE_TS }),
    listExecutionRounds: async () => [round],
    listLedgerTransfers: async () => [],
    listTradeJournal: async () => [],
    getTradeJournalSummary: async () => null,
    listReconciliationReports: async () => [],
    listBacktestJobs: async () => [],
    listAgentReplaySessions: async () => [],
    queryBars: async () => ({ bars: SAMPLE_BARS, nextBeforeTs: null, hasMore: false }),
    computeChartState: async () => ({ seriesByPlugin: {}, seriesMetaByPlugin: {}, overlays: [] }),
    queryDerivatives: async () => [],
    subscribeWs: () => () => {},
    subscribeWsStatus: (cb: (status: "connected" | "connecting" | "disconnected") => void) => {
      cb("connected");
      return () => {};
    },
    subscribeEvents: () => () => {},
    triggerLatchingStop: vi.fn(async () => ({ mode: "LATCHED_STOP" as SystemTradingMode })),
    ...overrides,
  } as unknown as TalariaGatewayClient;
}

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

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Responsive tiers and floating mini bar (Ticket 08)", () => {
  // [small][spec] Source: issues/08-responsive.md & spec.md §6.1-7
  it("subscribes to Vela fullscreen changes, leaves via helper, and resets to false on unmount", () => {
    const root = document.createElement("div");
    const topbar = document.createElement("div");
    topbar.className = "vela-widget-topbar";
    root.appendChild(topbar);
    document.body.appendChild(root);

    let on = true;
    const listeners = new Set<(val: boolean) => void>();
    const setMock = vi.fn((next: boolean) => {
      on = next;
      for (const cb of [...listeners]) cb(next);
    });
    const onFullscreenChange = vi.fn();

    const unbind = bindTalariaWorkspaceChrome(
      root,
      {
        locale: "zh-CN",
        theme: "dark",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        activeInstrument: null,
        systemMode: "ACTIVE",
        pendingDraftCount: 0,
        activeAlertCount: 0,
        triggerCount: 0,
        snapshotCount: 0,
        auditCount: 0,
        plugins: [],
        marketDataSubpanes: [],
        latestPrice: null,
        inSnapshotReplay: false,
        freezingSnapshot: false,
      },
      { onFullscreenChange },
    );

    const chromeAtt = widgetAttachments().find((a) => a.id === TALARIA_ATTACHMENT_IDS.chrome)!;
    const unmountAtt = chromeAtt.mount({
      host: root,
      dockStrip: () => {
        const u = (() => {}) as ReturnType<WidgetContext["dockStrip"]>;
        u.cover = () => {};
        return u;
      },
      dockEdge: () => () => {},
      topbar: { isVisible: () => true, setVisible: () => {} },
      sidebar: { enabled: true, setBadge: () => {}, refresh: () => {}, isVisible: () => true, setVisible: () => {} },
      fullscreen: {
        isOn: () => on,
        set: setMock,
        onDidChange: (cb: (val: boolean) => void) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
      },
      i18n: {
        locale: "zh-Hans",
        direction: "ltr",
        t: (m: string | { defaultMessage: string }) =>
          typeof m === "string" ? m : m.defaultMessage,
        format: {},
      },
    } as unknown as WidgetContext);

    expect(onFullscreenChange).toHaveBeenCalledWith(true);

    expect(setTalariaChartFullscreen(root, false)).toBe(true);
    expect(setMock).toHaveBeenCalledWith(false);
    expect(onFullscreenChange).toHaveBeenLastCalledWith(false);

    act(() => {
      setMock(true);
    });
    expect(onFullscreenChange).toHaveBeenLastCalledWith(true);

    if (typeof unmountAtt === "function") unmountAtt();
    expect(listeners.size).toBe(0);
    expect(onFullscreenChange).toHaveBeenLastCalledWith(false);

    unbind();
    root.remove();
  });

  // [small][spec] Source: spec.md §7 (1024-1279 keep 2/3 ratio when layers filtered)
  it("splits layers button label into text and count spans when sources are filtered", () => {
    const root = document.createElement("div");
    const topbar = document.createElement("div");
    topbar.className = "vela-widget-topbar";
    const layersBtn = document.createElement("button");
    layersBtn.dataset.actionId = TALARIA_ACTION_IDS.layers;
    topbar.appendChild(layersBtn);
    root.appendChild(topbar);

    const unbind = bindTalariaWorkspaceChrome(
      root,
      {
        locale: "zh-CN",
        theme: "dark",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        activeInstrument: null,
        systemMode: "ACTIVE",
        pendingDraftCount: 0,
        activeAlertCount: 0,
        triggerCount: 0,
        snapshotCount: 0,
        auditCount: 0,
        plugins: [],
        marketDataSubpanes: [],
        latestPrice: null,
        inSnapshotReplay: false,
        freezingSnapshot: false,
        activeSourceCount: 2,
        totalSourceCount: 3,
      },
      {},
    );

    expect(layersBtn.classList.contains("is-filtered")).toBe(true);
    expect(layersBtn.querySelector(".talaria-layers-text")?.textContent).toBe("图层");
    expect(layersBtn.querySelector(".talaria-layers-count")?.textContent).toBe("2/3");

    updateTalariaWorkspaceChrome(root, {
      locale: "en",
      theme: "dark",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      activeInstrument: null,
      systemMode: "ACTIVE",
      pendingDraftCount: 0,
      activeAlertCount: 0,
      triggerCount: 0,
      snapshotCount: 0,
      auditCount: 0,
      plugins: [],
      marketDataSubpanes: [],
      latestPrice: null,
      inSnapshotReplay: false,
      freezingSnapshot: false,
      activeSourceCount: 3,
      totalSourceCount: 3,
    });
    expect(layersBtn.classList.contains("is-filtered")).toBe(false);
    expect(layersBtn.querySelector(".talaria-layers-text")?.textContent).toBe("Layers");
    expect(layersBtn.querySelector(".talaria-layers-count")).toBeNull();
    unbind();
  });

  // [medium][spec] Source: issues/08-responsive.md & spec.md §6.1-7
  it("shows 5-item floating mini bar in Vela fullscreen and shares the header stop state machine", async () => {
    const mm = installMatchMediaStub(false);
    let rejectFirstStop = true;
    const triggerLatchingStop = vi.fn(async () => {
      if (rejectFirstStop) {
        rejectFirstStop = false;
        throw new Error("network down");
      }
      return { mode: "LATCHED_STOP" as SystemTradingMode };
    });
    const gw = makeGatewayStub({ triggerLatchingStop });
    const ws = createFullscreenWorkspaceMock("zh-CN");

    try {
      render(
        <App
          gatewayClient={gw}
          initialLocale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={ws.createWorkspace}
        />,
      );

      await waitFor(() => {
        expect(screen.getByTestId("header-stop-btn")).toBeTruthy();
        expect(document.querySelector(".vela-workspace")).toBeTruthy();
      });

      expect(screen.queryByTestId("floating-mini-bar")).toBeNull();

      act(() => {
        ws.setFullscreen(true);
      });

      const miniBar = await screen.findByTestId("floating-mini-bar");
      expect(miniBar.getAttribute("data-mode")).toBe("fullscreen");
      expect(within(miniBar).getByTestId("floating-mini-mode")).toBeTruthy();
      const miniStop = within(miniBar).getByTestId("floating-mini-stop-btn") as HTMLButtonElement;
      const miniWakeup = within(miniBar).getByTestId("floating-mini-wakeup-btn") as HTMLButtonElement;
      const miniAlerts = within(miniBar).getByTestId("floating-mini-alerts-btn") as HTMLButtonElement;
      const miniExit = within(miniBar).getByTestId("floating-mini-exit-fullscreen-btn") as HTMLButtonElement;
      expect(miniStop.textContent).toBe("紧急停机");
      expect(miniWakeup).toBeTruthy();
      expect(miniAlerts).toBeTruthy();
      expect(miniExit).toBeTruthy();

      // Failure -> BOTH header & mini bar enter unconfirmed retry state
      await act(async () => {
        fireEvent.click(miniStop);
      });
      await waitFor(() => {
        expect(miniStop.textContent).toContain("停机未确认");
        expect(screen.getByTestId("header-stop-btn").textContent).toContain("停机未确认");
      });

      // Retry -> BOTH lock/disable and global unlock banner stays reachable
      await act(async () => {
        fireEvent.click(miniStop);
      });
      await waitFor(() => {
        expect(miniStop.disabled).toBe(true);
        expect(miniStop.textContent).toBe("已锁定");
        expect((screen.getByTestId("header-stop-btn") as HTMLButtonElement).disabled).toBe(true);
        expect(screen.getByTestId("latching-stop-banner")).toBeTruthy();
      });

      // Opening Wakeup composer from fullscreen renders outside hidden topbar
      fireEvent.click(miniWakeup);
      const composer = await screen.findByTestId("wakeup-composer-popover");
      expect(composer.closest(".vela-widget-topbar")).toBeNull();

      // Exit fullscreen hides mini bar and calls ctx.fullscreen.set(false)
      fireEvent.click(miniExit);
      await waitFor(() => {
        expect(ws.getFullscreen()).toBe(false);
        expect(screen.queryByTestId("floating-mini-bar")).toBeNull();
      });

      // Trigger unread alert while collapsed, re-enter fullscreen, click alerts -> exits fullscreen & clears badge
      const wsRoot = document.querySelector(".vela-workspace") as HTMLElement;
      act(() => {
        notifyTalariaAlertTrigger(wsRoot, 2);
        ws.setFullscreen(true);
      });
      await waitFor(() => {
        expect(screen.getByTestId("floating-mini-alerts-count").textContent).toBe("2");
      });
      fireEvent.click(screen.getByTestId("floating-mini-alerts-btn"));
      await waitFor(() => {
        expect(ws.getFullscreen()).toBe(false);
        expect(screen.queryByTestId("floating-mini-bar")).toBeNull();
      });
    } finally {
      mm.restore();
    }
  });

  // [small][spec] Source: spec.md §7 (More menu compact overflow entries)
  it("wires compact overflow entries in MoreMenuPopover for downloads, fullscreen, layers, replay, watch, and snapshot", () => {
    const onOpenDownloads = vi.fn();
    const onToggleFullscreen = vi.fn();
    const onOpenLayers = vi.fn();
    const onOpenReplay = vi.fn();
    const onToggleWatch = vi.fn();
    const onFreezeSnapshot = vi.fn();
    const onClose = vi.fn();

    render(
      <MoreMenuPopover
        open
        locale="en"
        theme="dark"
        anchorEl={null}
        hostEl={null}
        inSnapshotReplay={false}
        hasTimezoneTrigger={false}
        canExportPng
        canManageAi
        activeSourceCount={2}
        totalSourceCount={3}
        onOpenObjectTree={() => {}}
        onOpenDataWindow={() => {}}
        onOpenChartSettings={() => {}}
        onOpenTimezone={() => {}}
        onExportPng={() => {}}
        onOpenManageAi={() => {}}
        onOpenDownloads={onOpenDownloads}
        onToggleFullscreen={onToggleFullscreen}
        onOpenLayers={onOpenLayers}
        onOpenReplay={onOpenReplay}
        onToggleWatch={onToggleWatch}
        onFreezeSnapshot={onFreezeSnapshot}
        onClose={onClose}
      />,
    );

    expect(screen.getByTestId("more-layers-btn").textContent).toContain("2/3");
    fireEvent.click(screen.getByTestId("more-downloads-btn"));
    fireEvent.click(screen.getByTestId("more-fullscreen-btn"));
    fireEvent.click(screen.getByTestId("more-layers-btn"));
    fireEvent.click(screen.getByTestId("more-replay-btn"));
    fireEvent.click(screen.getByTestId("more-watch-btn"));
    fireEvent.click(screen.getByTestId("more-freeze-snapshot-btn"));
    expect(onOpenDownloads).toHaveBeenCalledTimes(1);
    expect(onToggleFullscreen).toHaveBeenCalledTimes(1);
    expect(onOpenLayers).toHaveBeenCalledTimes(1);
    expect(onOpenReplay).toHaveBeenCalledTimes(1);
    expect(onToggleWatch).toHaveBeenCalledTimes(1);
    expect(onFreezeSnapshot).toHaveBeenCalledTimes(1);
  });

  // [medium][spec] Source: issues/08-responsive.md & spec.md §7 (<640 no duplicate stop button)
  it("renders only wakeup and alerts in the <640px floating mini bar with no duplicate stop button", async () => {
    const mm = installMatchMediaStub(true);
    const gw = makeGatewayStub();
    const ws = createFullscreenWorkspaceMock("zh-CN");

    try {
      render(
        <App
          gatewayClient={gw}
          initialLocale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={ws.createWorkspace}
        />,
      );

      const miniBar = await screen.findByTestId("floating-mini-bar");
      expect(miniBar.getAttribute("data-mode")).toBe("narrow");
      expect(within(miniBar).getByTestId("floating-mini-wakeup-btn")).toBeTruthy();
      expect(within(miniBar).getByTestId("floating-mini-alerts-btn")).toBeTruthy();
      expect(within(miniBar).queryByTestId("floating-mini-stop-btn")).toBeNull();
      expect(within(miniBar).queryByTestId("floating-mini-exit-fullscreen-btn")).toBeNull();
      expect(screen.getByTestId("header-stop-btn")).toBeTruthy();

      // Switching back >=640 hides narrow mini bar
      act(() => {
        mm.setNarrow(false);
      });
      await waitFor(() => {
        expect(screen.queryByTestId("floating-mini-bar")).toBeNull();
      });
    } finally {
      mm.restore();
    }
  });

  // [medium][spec] Source: spec.md §7 (640-1023 workspace dropdown with badges)
  it("switches workspaces via the compact dropdown select preserving badge counts", async () => {
    const mm = installMatchMediaStub(false);
    const gw = makeGatewayStub();
    const ws = createFullscreenWorkspaceMock("zh-CN");

    try {
      render(
        <App
          gatewayClient={gw}
          initialLocale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={ws.createWorkspace}
        />,
      );

      const select = (await screen.findByTestId("workspace-mode-select")) as HTMLSelectElement;
      await waitFor(() => {
        const tradeOpt = Array.from(select.options).find((o) => o.value === "trade");
        const auditOpt = Array.from(select.options).find((o) => o.value === "audit");
        expect(tradeOpt?.textContent).toContain("(1)");
        expect(auditOpt?.textContent).toContain("(1)");
      });

      fireEvent.change(select, { target: { value: "lab" } });
      expect(screen.getByTestId("workspace-pane-trade").classList.contains("is-hidden")).toBe(true);

      fireEvent.change(select, { target: { value: "trade" } });
      expect(screen.getByTestId("workspace-pane-trade").classList.contains("is-active")).toBe(true);
    } finally {
      mm.restore();
    }
  });

  // [small][spec] Source: spec.md §7 (responsive CSS breakpoints contract)
  it("defines 1279, 1023, and 639 responsive breakpoint rules covering toolbar, panels, dock, and overflow", () => {
    const css = readFileSync(
      path.resolve(__dirname, "../src/renderer/styles.css"),
      "utf8",
    );
    expect(css).toContain("@media (max-width: 1279px)");
    expect(css).toContain('[data-action-id="talaria.downloads"]');
    expect(css).toContain(".vela-widget-fullscreen");
    expect(css).toContain(".talaria-layers-count");
    expect(css).toContain("@media (max-width: 1023px)");
    expect(css).toContain(".workspace-mode-select-wrap");
    expect(css).toContain(".vela-workspace[data-vela-regions] > .vela-ws-column");
    expect(css).toContain("@media (max-width: 639px)");
    expect(css).toContain(".floating-mini-bar");
  });
});
