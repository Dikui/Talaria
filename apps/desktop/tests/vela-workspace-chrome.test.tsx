// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  iconMarkup,
  legendActions,
  sidePanels,
  topbarActionOverride,
  widgetActions,
  widgetAttachments,
  type NativeIndicatorInfo,
  type WidgetContext,
} from "@talaria/vela/plugin";
import type { VelaWorkspaceOptions } from "@talaria/vela/workspace";
import {
  assertDecimalStr,
  type AlertTriggerEvent,
  type Instrument,
  type ProposalDraft,
  type SystemTradingMode,
  type VenueDescriptor,
} from "@talaria/types";
import {
  TALARIA_ACTION_IDS,
  TALARIA_SIDE_PANEL_IDS,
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

const SAMPLE_PLUGINS: readonly PluginDescriptor[] = [
  {
    manifest: {
      id: "indicator.perp-derivatives",
      version: "1.0.0",
      kind: "indicator",
      displayName: "Perpetual Derivatives & OI Signals",
      paramsSchema: {},
    },
    config: {
      pluginId: "indicator.perp-derivatives",
      enabled: true,
      params: {},
      updatedTs: 1_700_000_000_000,
    },
  },
  {
    manifest: {
      id: "indicator.orderflow-cvd",
      version: "1.0.0",
      kind: "indicator",
      displayName: "Orderflow Delta & CVD",
      paramsSchema: {},
    },
    config: {
      pluginId: "indicator.orderflow-cvd",
      enabled: false,
      params: {},
      updatedTs: 1_700_000_000_000,
    },
  },
  {
    manifest: {
      id: "structure.fvg",
      version: "1.0.0",
      kind: "structure",
      displayName: "Fair Value Gap (FVG)",
      paramsSchema: {
        lookbackBars: { type: "integer", label: "Lookback", defaultValue: 100 },
      },
    },
    config: {
      pluginId: "structure.fvg",
      enabled: true,
      params: { lookbackBars: 100 },
      updatedTs: 1_700_000_000_000,
    },
  },
  {
    manifest: {
      id: "signal.bos-pullback",
      version: "1.0.0",
      kind: "signal",
      displayName: "BOS Pullback With Ultra Long Descriptive Title For Overflow Verification",
      paramsSchema: {},
    },
    config: {
      pluginId: "signal.bos-pullback",
      enabled: false,
      params: {},
      updatedTs: 1_700_000_000_000,
    },
  },
];

const SAMPLE_DRAFTS: readonly ProposalDraft[] = [
  {
    draftId: "draft-1",
    instrumentId: "BINANCE:BTC-USDT-PERP",
    kind: "chart_overlay",
    source: "AI",
    principal: "EXTERNAL_AGENT",
    status: "PENDING_REVIEW",
    title: "AI Key Support @ 68000",
    rationale: "Confluence of daily OB and swing low.",
    payload: { kind: "key_level", price: "68000" },
    evidenceRefs: ["snap-1"],
    snapshotId: "snap-1",
    createdTs: 1_700_000_000_000,
  },
];

const SAMPLE_NATIVE_STUDIES: readonly NativeIndicatorInfo[] = [
  { type: "volume", title: "Volume", supported: true, present: false },
  { type: "ema", title: "Exponential Moving Average", supported: true, present: false, multiInstance: true },
  { type: "rsi", title: "Relative Strength Index", supported: true, present: false },
  { type: "vpvr", title: "Volume Profile Visible Range", supported: true, present: false },
  { type: "correlation-coefficient", title: "Correlation Coefficient", supported: true, present: false, multiInstance: true },
  { type: "correlation-log", title: "Correlation - Log", supported: true, present: false, multiInstance: true },
  { type: "pivot-points", title: "Pivot Points", supported: true, present: false },
  { type: "52-week-high-low", title: "52 Week High Low", supported: true, present: false },
  { type: "zigzag", title: "ZigZag", supported: true, present: false },
  { type: "williams-fractal", title: "Williams Fractal", supported: true, present: false },
  { type: "talaria.core.structure.fvg", title: "Internal Core FVG Projection", supported: true, present: true },
  { type: "talaria.market.oi", title: "Internal Raw OI Subpane", supported: true, present: false },
];

function makeFakeGatewayClient(): TalariaGatewayClient {
  return {
    getConnectionInfo: vi.fn(() => ({
      baseUrl: "http://127.0.0.1:41999",
      wsUrl: "ws://127.0.0.1:41999",
      humanToken: "test-token",
    })),
    listVenues: vi.fn(async () => VENUES),
    listInstruments: vi.fn(async () => INSTRUMENTS),
    queryBars: vi.fn(async (instrumentId, timeframe, cutoffTs = Date.now()) => ({
      instrument: INSTRUMENTS[0]!,
      timeframe,
      cutoffTs,
      bars: [],
      derivatives: [],
    })),
    computeChartState: vi.fn(async (instrumentId, timeframe, cutoffTs = Date.now()) => ({
      instrumentId,
      timeframe,
      cutoffTs,
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [],
      signals: [],
      activePlugins: [],
    })),
    listPlugins: vi.fn(async () => [...SAMPLE_PLUGINS]),
    setPluginConfig: vi.fn(),
    listOverlays: vi.fn(async () => []),
    setFocusedStreams: vi.fn(async (targets) => ({ targets })),
  } as unknown as TalariaGatewayClient;
}

function makeWorkbenchContextValue(
  overrides: Partial<WorkbenchContextValue> = {},
): WorkbenchContextValue {
  const locale = overrides.locale ?? "en";
  return {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    activeInstrument: INSTRUMENTS[0]!,
    activeVenue: "binance",
    timeframe: "1h",
    venues: VENUES,
    venueCapabilities: [],
    instruments: INSTRUMENTS,
    theme: "dark",
    locale,
    messages: getWorkbenchMessages(locale),
    wsStatus: "connected",
    systemMode: "ANALYSIS_ONLY",
    keepDaemonOnClose: false,
    loading: false,
    errorBanner: null,
    bars: [
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        tsEvent: 1_700_000_000_000,
        tsAvailable: 1_700_003_600_000,
        open: assertDecimalStr("69000"),
        high: assertDecimalStr("69500"),
        low: assertDecimalStr("68800"),
        close: assertDecimalStr("69200"),
        volume: assertDecimalStr("100"),
        isClosed: true,
      },
    ],
    seriesByPlugin: {},
    seriesMetaByPlugin: {},
    latestDerivatives: {
      mark_price: {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        kind: "mark_price",
        tsEvent: 1_700_000_000_000,
        tsAvailable: 1_700_000_000_000,
        value: assertDecimalStr("69200"),
      },
    },
    pinnedCollectors: [],
    feedStatuses: [],
    downloadJobs: [],
    localDatasets: [],
    viewingCacheStats: null,
    overlays: [],
    filteredOverlays: [],
    activeSources: ["HUMAN", "SCRIPT", "AI"],
    activeKindGroups: ["KEY_LEVEL", "MARKET_STRUCTURE", "TRENDLINE", "CHANNEL", "ANNOTATION", "DRAWING"],
    plugins: SAMPLE_PLUGINS,
    drafts: SAMPLE_DRAFTS,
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

function createChromeIntegratedWorkspace() {
  const sidebarBadges = new Map<string, string | number | null>();
  const setBadge = vi.fn((id: string, badge: string | number | null) => {
    sidebarBadges.set(id, badge);
  });
  const addNativeIndicator = vi.fn();
  const toast = vi.fn();
  const coverSpy = vi.fn();

  let currentCtx: WidgetContext | null = null;
  let capturedOptions: VelaWorkspaceOptions | null = null;

  const createWorkspace = vi.fn(
    (container: HTMLElement, options: VelaWorkspaceOptions): VelaWorkspaceLike => {
      capturedOptions = options;
      const root = document.createElement("div");
      root.className = "vela-workspace";
      const stripsHost = document.createElement("div");
      stripsHost.className = "vela-ws-strips";
      const panelsHost = document.createElement("div");
      panelsHost.className = "vela-ws-panels";
      const bottombarHost = document.createElement("div");
      bottombarHost.className = "vela-widget-bottombar";
      for (const rangeId of ["1D", "7D", "ALL"]) {
        const rb = document.createElement("button");
        rb.type = "button";
        rb.className = "vela-bb-range";
        rb.textContent = rangeId === "ALL" ? "全部" : rangeId;
        bottombarHost.appendChild(rb);
      }
      root.append(panelsHost, stripsHost, bottombarHost);
      container.appendChild(root);

      const chartStub = {
        on: vi.fn(() => () => {}),
        data: { registerProvider: vi.fn() },
        availableNativeIndicators: vi.fn(async () => [...SAMPLE_NATIVE_STUDIES]),
        bars: vi.fn(() => [{ close: 69200 }]),
      };

      const ctx: WidgetContext = {
        chart: chartStub as unknown as WidgetContext["chart"],
        symbol: "BINANCE:BTC-USDT-PERP",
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
          undock.cover = coverSpy;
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
        toast,
        addIndicator: vi.fn(),
        addNativeIndicator,
        stateChanged: vi.fn(),
        topbar: { isVisible: () => true, setVisible: vi.fn() },
        panels: {
          list: () => [],
          openId: () => null,
          isMaximized: () => false,
          onDidChange: () => () => {},
        },
        sidebar: {
          enabled: Boolean(options.sidebar),
          setBadge,
          refresh: vi.fn(),
          isVisible: () => true,
          setVisible: vi.fn(),
        },
        fullscreen: {
          isOn: () => false,
          set: vi.fn(),
          onDidChange: () => () => {},
        },
      };
      currentCtx = ctx;

      const panelDisposers: Array<() => void> = [];
      for (const panel of sidePanels()) {
        if (!panel.id.startsWith("talaria.")) continue;
        const body = document.createElement("div");
        body.dataset.panelId = panel.id;
        panelsHost.appendChild(body);
        const headerSlot = document.createElement("div");
        const handle = panel.mount(ctx, body, {
          slot: headerSlot,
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

      const cells = [
        {
          id: "c1",
          symbol: "BINANCE:BTC-USDT-PERP",
          timeframe: "60",
          chart: chartStub,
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
        active: { ...cells[0]!, setSymbol: vi.fn() } as unknown as VelaWorkspaceLike["active"],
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
    },
  );

  return {
    createWorkspace,
    getOptions: () => capturedOptions,
    getContext: () => currentCtx!,
    setBadge,
    getBadge: (id: string) => sidebarBadges.get(id),
    addNativeIndicator,
    toast,
    coverSpy,
  };
}

describe("vela-workspace-chrome & Ticket 04 UI integration", () => {
  it("never imports @luxalgo/vela/providers/* or @luxalgo/vela-pinets", () => {
    const chromeSrc = readFileSync(
      path.resolve(__dirname, "../src/chart/vela-workspace-chrome.ts"),
      "utf8",
    );
    const hostSrc = readFileSync(
      path.resolve(__dirname, "../src/renderer/components/VelaWorkbenchHost.tsx"),
      "utf8",
    );
    const appSrc = readFileSync(
      path.resolve(__dirname, "../src/renderer/App.tsx"),
      "utf8",
    );

    for (const src of [chromeSrc, hostSrc, appSrc]) {
      expect(src).not.toMatch(/@luxalgo\/vela\/providers\//);
      expect(src).not.toMatch(/@luxalgo\/vela-pinets/);
    }
  });

  it("mounts 3 Portal side panels sharing WorkbenchContext with unread badge and excludes 4th PluginsOverlaysPanel", () => {
    ensureTalariaWorkspaceChromeRegistered();
    const registeredPanels = sidePanels().filter((p) => p.id.startsWith("talaria."));
    expect(registeredPanels.map((p) => p.id)).toEqual([
      TALARIA_SIDE_PANEL_IDS.watchlist,
      TALARIA_SIDE_PANEL_IDS.drafts,
      TALARIA_SIDE_PANEL_IDS.research,
      TALARIA_SIDE_PANEL_IDS.microstructure,
      TALARIA_SIDE_PANEL_IDS.execution,
      TALARIA_SIDE_PANEL_IDS.collab,
    ]);
    for (const panel of registeredPanels) {
      expect(panel.resizable).toBe(true);
      expect(panel.overlay).toBe(panel.id !== TALARIA_SIDE_PANEL_IDS.collab);
      expect(panel.maximizable).toBe(true);
    }

    const reviewDraft = vi.fn(async () => {});
    const ctxVal = makeWorkbenchContextValue({ reviewDraft });
    const spy = createChromeIntegratedWorkspace();
    const client = makeFakeGatewayClient();

    const { rerender } = render(
      <WorkbenchContext.Provider value={ctxVal}>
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

    expect(spy.getOptions()?.sidebar).toBe(true);
    expect(spy.getBadge(TALARIA_SIDE_PANEL_IDS.drafts)).toBe(1);

    // Portal content shares live WorkbenchContext across all 3 panels
    expect(screen.getByTestId("panel-draft-inbox").textContent).toContain("AI Key Support @ 68000");
    expect(screen.getByTestId("panel-research")).toBeTruthy();
    expect(screen.getByTestId("panel-orderbook-inspector").textContent).toContain("69200");
    expect(screen.queryByTestId("panel-plugins-overlays")).toBeNull();

    // Reviewing draft updates unread badge to null when 0 pending drafts remain
    const updatedCtx = makeWorkbenchContextValue({ drafts: [] });
    rerender(
      <WorkbenchContext.Provider value={updatedCtx}>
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
    expect(spy.getBadge(TALARIA_SIDE_PANEL_IDS.drafts)).toBeNull();
  });

  it("docks AlertsAuditPanel in collapsible dockStrip (collapsed by default, highlights on new trigger)", () => {
    const spy = createChromeIntegratedWorkspace();
    const initialCtx = makeWorkbenchContextValue({ triggers: [] });
    const client = makeFakeGatewayClient();

    const { rerender } = render(
      <WorkbenchContext.Provider value={initialCtx}>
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

    const dockEl = screen.getByTestId("vela-alerts-dock");
    const toggleBtn = screen.getByTestId("vela-alerts-dock-toggle");
    const chevronEl = screen.getByTestId("vela-alerts-dock-chevron");
    const countsEl = screen.getByTestId("vela-alerts-dock-counts");
    const sectionsEl = screen.getByTestId("vela-alerts-dock-sections");
    const bodyEl = screen.getByTestId("vela-alerts-dock-body");

    expect(dockEl.getAttribute("data-open")).toBe("false");
    expect(dockEl.getAttribute("data-highlighted")).toBe("false");
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(chevronEl.textContent).toBe("▸");
    expect(countsEl.hidden).toBe(false);
    expect(sectionsEl.hidden).toBe(true);
    expect(screen.getByTestId("vela-alerts-dock-highlight-badge").hidden).toBe(true);
    expect(bodyEl.hidden).toBe(true);

    // New trigger arrives while collapsed -> highlights dockStrip
    const newTrigger: AlertTriggerEvent = {
      triggerId: "trig-new-1",
      alertId: "alert-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      tsTriggered: 1_700_003_600_000,
      triggerPrice: assertDecimalStr("70000"),
      message: "Crossed 70000",
      snapshotId: "snap-trig-1",
    };

    rerender(
      <WorkbenchContext.Provider value={makeWorkbenchContextValue({ triggers: [newTrigger] })}>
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

    expect(dockEl.getAttribute("data-highlighted")).toBe("true");
    const badge = screen.getByTestId("vela-alerts-dock-highlight-badge");
    expect(badge.hidden).toBe(false);
    expect(badge.textContent).toContain("1");

    // Expanding clears highlight and reveals AlertsAuditPanel
    fireEvent.click(toggleBtn);
    expect(dockEl.getAttribute("data-open")).toBe("true");
    expect(dockEl.getAttribute("data-highlighted")).toBe("false");
    expect(chevronEl.textContent).toBe("▾");
    expect(countsEl.hidden).toBe(true);
    expect(sectionsEl.hidden).toBe(false);
    expect(screen.getByTestId("vela-alerts-dock-sec-all").textContent).toBe("All");
    expect(screen.getByTestId("vela-alerts-dock-sec-triggers").textContent).toBe("Triggers 1");
    expect(screen.getByTestId("vela-alerts-dock-sec-alerts").textContent).toBe("Alerts 0");
    expect(bodyEl.hidden).toBe(false);
    expect(within(bodyEl).getByTestId("panel-alerts-audit").textContent).toContain("Crossed 70000");

    // Cover toggle delegates to DockedStrip.cover
    fireEvent.click(screen.getByTestId("vela-alerts-dock-cover"));
    expect(spy.coverSpy).toHaveBeenCalledWith(true);

    // Collapse again
    fireEvent.click(toggleBtn);
    expect(dockEl.getAttribute("data-open")).toBe("false");
    expect(chevronEl.textContent).toBe("▸");
    expect(countsEl.hidden).toBe(false);
    expect(sectionsEl.hidden).toBe(true);
    expect(spy.coverSpy).toHaveBeenCalledWith(false);
  });

  it("wires topbar actions (Downloads, Freeze Snapshot, Latching Stop) and context price alerts", async () => {
    const spy = createChromeIntegratedWorkspace();
    const onOpenDownloads = vi.fn();
    const freezeCurrentSnapshot = vi.fn(async () => ({
      snapshotId: "snap-frozen-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      cutoffTs: Date.now(),
      barCount: 200,
      derivativeCount: 0,
      reason: "MANUAL_VIEW",
      sha256: "abc",
      createdTs: Date.now(),
    }));
    const triggerLatchingStop = vi.fn(async () => ({ ok: true as const, mode: "LATCHED_STOP" as const }));
    const releaseLatchingStop = vi.fn(async () => ({ ok: true as const, mode: "ANALYSIS_ONLY" as const }));
    const createAlertRule = vi.fn(async () => {});

    const client = makeFakeGatewayClient();
    let systemMode: SystemTradingMode = "ANALYSIS_ONLY";
    const renderHost = () =>
      render(
        <WorkbenchContext.Provider
          value={makeWorkbenchContextValue({
            systemMode,
            freezeCurrentSnapshot: freezeCurrentSnapshot as WorkbenchContextValue["freezeCurrentSnapshot"],
            triggerLatchingStop,
            releaseLatchingStop,
            createAlertRule,
          })}
        >
          <VelaWorkbenchHost
            gatewayClient={client}
            venues={VENUES}
            instruments={INSTRUMENTS}
            theme="dark"
            locale="en"
            onOpenDownloads={onOpenDownloads}
            canMountWorkspace={() => true}
            createWorkspace={spy.createWorkspace}
          />
        </WorkbenchContext.Provider>,
      );

    const { rerender } = renderHost();
    const ctx = spy.getContext();
    const topbarList = widgetActions("topbar", ctx);

    // 1. Downloads
    const downloadsAct = topbarList.find((a) => a.id === TALARIA_ACTION_IDS.downloads)!;
    expect(downloadsAct).toBeDefined();
    downloadsAct.run(ctx);
    expect(onOpenDownloads).toHaveBeenCalledTimes(1);

    // 2. Freeze Evidence Snapshot
    const freezeAct = topbarList.find((a) => a.id === TALARIA_ACTION_IDS.freezeSnapshot)!;
    expect(freezeAct).toBeDefined();
    await act(async () => {
      freezeAct.run(ctx);
    });
    expect(freezeCurrentSnapshot).toHaveBeenCalledTimes(1);

    // 3. Latching Stop action removed from Vela topbar (single emergency stop lives in App header)
    expect(topbarList.find((a) => a.id === "talaria.latching-stop")).toBeUndefined();

    // 4. Right-click context:body quick price alert (pointer has price)
    const bodyCtx: WidgetContext = {
      ...ctx,
      pointer: { price: 70500, time: 1_700_000_000_000, paneKind: "price", paneId: "price" },
    };
    const bodyActions = widgetActions("context:body", bodyCtx);
    const bodyAlertAct = bodyActions.find((a) => a.id === TALARIA_ACTION_IDS.contextPriceAlertBody)!;
    expect(bodyAlertAct).toBeDefined();
    await act(async () => {
      bodyAlertAct.run(bodyCtx);
    });
    expect(createAlertRule).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "price_cross_above", value: "70500" }),
    );

    // Study pane pointer gates out body price alert
    const studyCtx: WidgetContext = {
      ...ctx,
      pointer: { price: 50, time: 1_700_000_000_000, paneKind: "study", paneId: "rsi" },
    };
    expect(
      widgetActions("context:body", studyCtx).some(
        (a) => a.id === TALARIA_ACTION_IDS.contextPriceAlertBody,
      ),
    ).toBe(false);

    // 5. Right-click context:price-axis when Vela passes pointer.price: null -> opens quick dialog
    const axisCtx: WidgetContext = {
      ...ctx,
      pointer: { price: null, time: 1_700_000_000_000, paneKind: null, paneId: null },
    };
    const axisAlertAct = widgetActions("context:price-axis", axisCtx).find(
      (a) => a.id === TALARIA_ACTION_IDS.contextPriceAlertAxis,
    )!;
    expect(axisAlertAct).toBeDefined();
    axisAlertAct.run(axisCtx);

    const priceInput = screen.getByTestId("vela-quick-alert-price") as HTMLInputElement;
    expect(priceInput.value).toBe("69200");
    fireEvent.change(priceInput, { target: { value: "67500" } });
    fireEvent.change(screen.getByTestId("vela-quick-alert-kind"), {
      target: { value: "price_cross_below" },
    });
    await act(async () => {
      fireEvent.submit(screen.getByTestId("vela-quick-alert-form"));
    });
    expect(createAlertRule).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "price_cross_below", value: "67500" }),
    );
  });

  it("overrides Vela `indicators` slot with unified 4-tab `/` dialog, zero capability-split badges, physical exception tags, origin badges, responsive 1440/390 & light/dark/zh-en", async () => {
    const spy = createChromeIntegratedWorkspace();
    const gw = makeFakeGatewayClient();
    const togglePlugin = vi.fn(async () => {});
    const removeUserPlugin = vi.fn(async () => {});
    const userPlugins: readonly PluginDescriptor[] = [
      ...SAMPLE_PLUGINS,
      {
        manifest: {
          id: "classic.ema",
          version: "0.1.0",
          kind: "indicator",
          displayName: "Exponential Moving Average",
          classic: true,
          paramsSchema: {
            length: { type: "integer", label: "Length", defaultValue: 9, min: 1, max: 5000 },
          },
          seriesSchema: {
            ema: { label: "EMA", pane: "price", style: "line" },
          },
        },
        classic: true,
        config: null,
        origin: "BUILTIN",
        removable: false,
      },
      {
        manifest: {
          id: "indicator.human-custom-ma",
          version: "0.1.0",
          kind: "indicator",
          displayName: "Human Custom Ultra Long Adaptive Moving Average For Narrow Viewport Testing",
          paramsSchema: {},
        },
        config: {
          pluginId: "indicator.human-custom-ma",
          enabled: true,
          params: {},
          updatedTs: 1_700_000_000_000,
        },
        origin: "HUMAN",
        removable: true,
      },
      {
        manifest: {
          id: "signal.ai-momentum",
          version: "0.1.0",
          kind: "signal",
          displayName: "AI Momentum Signal",
          paramsSchema: {},
        },
        config: {
          pluginId: "signal.ai-momentum",
          enabled: true,
          params: {},
          updatedTs: 1_700_000_000_000,
        },
        origin: "AI",
        removable: true,
      },
    ];

    const { rerender } = render(
      <WorkbenchContext.Provider
        value={makeWorkbenchContextValue({
          locale: "zh-CN",
          theme: "dark",
          plugins: userPlugins,
          togglePlugin,
          removeUserPlugin,
        })}
      >
        <VelaWorkbenchHost
          gatewayClient={gw}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={spy.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    const override = topbarActionOverride("indicators");
    expect(override).toBeDefined();
    expect(override!.id).toBe("indicators");

    const ctx = spy.getContext();
    await act(async () => {
      override!.run(ctx);
    });

    const dialog = screen.getByTestId("talaria-indicators-dialog");
    expect(dialog).toBeTruthy();

    // Verify 4 functional tabs in zh-CN with accurate counts
    const marketTab = within(dialog).getByTestId("talaria-indicator-tab-market-data");
    const techTab = within(dialog).getByTestId("talaria-indicator-tab-technical");
    const structTab = within(dialog).getByTestId("talaria-indicator-tab-structure");
    const sigTab = within(dialog).getByTestId("talaria-indicator-tab-signal");
    expect(marketTab.textContent).toContain("市场数据");
    expect(techTab.textContent).toContain("技术指标");
    expect(structTab.textContent).toContain("市场结构");
    expect(sigTab.textContent).toContain("交易信号");

    await waitFor(() => {
      // Market Data has 4 raw subpanes (oi, rates, ratio, cvd-usd) + 1 native volume = 5 (no duplicated talaria.market.* rows!)
      expect(within(dialog).getByTestId("talaria-native-row-volume")).toBeTruthy();
      expect(within(dialog).getByTestId("talaria-raw-subpane-row-oi")).toBeTruthy();
      expect(within(dialog).getByTestId("talaria-raw-subpane-row-rates")).toBeTruthy();
      expect(within(dialog).getByTestId("talaria-raw-subpane-row-ratio")).toBeTruthy();
      expect(within(dialog).getByTestId("talaria-raw-subpane-row-cvd-usd")).toBeTruthy();
    });
    expect(within(dialog).queryByTestId("talaria-market-native-row-talaria.market.oi")).toBeNull();
    expect(marketTab.textContent).toContain("5");
    const volumeRowZh = within(dialog).getByTestId("talaria-native-row-volume");
    expect(volumeRowZh.textContent).toContain("内置");
    expect(volumeRowZh.textContent).not.toContain("仅看盘");
    expect(volumeRowZh.textContent).not.toContain("核心");

    // Tab 2: Technical Indicators (5 natives + 3 non-classic Core/User plugins = 8; classic.ema is NOT duplicated)
    expect(techTab.textContent).toContain("8");
    fireEvent.click(techTab);
    expect(within(dialog).getByTestId("talaria-native-row-ema")).toBeTruthy();
    expect(within(dialog).queryByTestId("talaria-core-row-classic.ema")).toBeNull();
    expect(within(dialog).queryByTestId("talaria-native-row-volume")).toBeNull();
    expect(within(dialog).queryByTestId("talaria-native-row-talaria.core.structure.fvg")).toBeNull();
    expect(within(dialog).getByTestId("talaria-native-row-ema").textContent).not.toContain("仅看盘");
    expect(within(dialog).getByTestId("talaria-native-row-ema").textContent).toContain("内置");

    // Physical exception annotations in zh-CN
    const vpvrRowZh = within(dialog).getByTestId("talaria-native-row-vpvr");
    expect(vpvrRowZh.textContent).toContain("视口范围");
    expect(vpvrRowZh.querySelector('[data-exception="viewport"]')).toBeTruthy();
    const ccRowZh = within(dialog).getByTestId("talaria-native-row-correlation-coefficient");
    expect(ccRowZh.textContent).toContain("双标的");
    expect(ccRowZh.querySelector('[data-exception="multi-symbol"]')).toBeTruthy();
    const clRowZh = within(dialog).getByTestId("talaria-native-row-correlation-log");
    expect(clRowZh.textContent).toContain("双标的");

    // Clicking native study routes strictly to ctx.addNativeIndicator (not Gateway)
    fireEvent.click(within(dialog).getByTestId("talaria-add-native-ema"));
    expect(spy.addNativeIndicator).toHaveBeenCalledWith("ema");
    expect(togglePlugin).not.toHaveBeenCalled();

    // Core indicator plugin has `内置` origin badge and ZERO `核心 · 可预警` split badge
    const cvdRow = within(dialog).getByTestId("talaria-core-row-indicator.orderflow-cvd");
    expect(cvdRow.textContent).not.toContain("核心 · 可预警");
    expect(cvdRow.textContent).toContain("内置");
    expect(within(dialog).queryByTestId("talaria-remove-user-plugin-indicator.orderflow-cvd")).toBeNull();
    await act(async () => {
      fireEvent.click(within(dialog).getByTestId("talaria-toggle-core-indicator.orderflow-cvd"));
    });
    expect(togglePlugin).toHaveBeenCalledWith("indicator.orderflow-cvd", true, {});

    // HUMAN user plugin has `人工` origin badge, ellipsis truncation, and one-click Remove button
    const humanRow = within(dialog).getByTestId("talaria-core-row-indicator.human-custom-ma");
    expect(humanRow.textContent).not.toContain("核心 · 可预警");
    expect(humanRow.textContent).toContain("人工");
    const humanTitleEl = humanRow.querySelector<HTMLElement>(".talaria-indicator-title")!;
    expect(humanTitleEl.style.textOverflow).toBe("ellipsis");
    expect(humanTitleEl.style.overflow).toBe("hidden");
    expect(humanTitleEl.style.whiteSpace).toBe("nowrap");
    await act(async () => {
      fireEvent.click(within(dialog).getByTestId("talaria-remove-user-plugin-indicator.human-custom-ma"));
    });
    expect(removeUserPlugin).toHaveBeenCalledWith("indicator.human-custom-ma");

    // Tab 3: Market Structure (4 Vela structure studies + 1 Core structure plugin = 5)
    expect(structTab.textContent).toContain("5");
    fireEvent.click(structTab);
    for (const nativeStruct of ["pivot-points", "52-week-high-low", "zigzag", "williams-fractal"]) {
      expect(within(dialog).getByTestId(`talaria-native-row-${nativeStruct}`)).toBeTruthy();
    }
    expect(within(dialog).getByTestId("talaria-core-row-structure.fvg").textContent).not.toContain("核心 · 可预警");
    fireEvent.click(within(dialog).getByTestId("talaria-params-toggle-structure.fvg"));
    const updatedStructRow = within(dialog).getByTestId("talaria-core-row-structure.fvg");
    const lookbackInput = updatedStructRow.querySelector(
      'input[name="lookbackBars"]',
    ) as HTMLInputElement;
    fireEvent.change(lookbackInput, { target: { value: "150" } });
    await act(async () => {
      fireEvent.submit(lookbackInput.closest("form")!);
    });
    expect(togglePlugin).toHaveBeenCalledWith("structure.fvg", true, { lookbackBars: 150 });

    // Tab 4: Trading Signals (long name + AI origin badge + remove button)
    fireEvent.click(sigTab);
    expect(within(dialog).getByTestId("talaria-core-row-signal.bos-pullback").textContent).not.toContain("核心 · 可预警");
    expect(within(dialog).getByTestId("talaria-core-row-signal.ai-momentum").textContent).toContain("AI");
    expect(within(dialog).getByTestId("talaria-remove-user-plugin-signal.ai-momentum")).toBeTruthy();

    // Cross-tab search: while on Tab 4, searching "FVG" finds Structure plugin AND "Exponential" / "指数" finds Technical native study
    const searchInput = within(dialog).getByTestId("talaria-indicator-search") as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "FVG" } });
    expect(within(dialog).getByTestId("talaria-core-row-structure.fvg")).toBeTruthy();

    fireEvent.change(searchInput, { target: { value: "Exponential" } });
    expect(within(dialog).getByTestId("talaria-native-row-ema")).toBeTruthy();

    // Capability-split terms must NOT appear in search index either
    fireEvent.change(searchInput, { target: { value: "仅看盘" } });
    expect(within(dialog).getByTestId("talaria-indicators-empty")).toBeTruthy();
    fireEvent.change(searchInput, { target: { value: "View Only" } });
    expect(within(dialog).getByTestId("talaria-indicators-empty")).toBeTruthy();
    fireEvent.change(searchInput, { target: { value: "Core · Alertable" } });
    expect(within(dialog).getByTestId("talaria-indicators-empty")).toBeTruthy();

    // Empty search result handling
    fireEvent.change(searchInput, { target: { value: "nonexistent-indicator-xyz" } });
    expect(within(dialog).getByTestId("talaria-indicators-empty")).toBeTruthy();

    // Switch to English, Light theme, and 390px viewport + empty Trading Signals tab
    fireEvent.change(searchInput, { target: { value: "" } });
    Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });
    rerender(
      <WorkbenchContext.Provider
        value={makeWorkbenchContextValue({
          locale: "en",
          theme: "light",
          plugins: [],
          togglePlugin,
          removeUserPlugin,
        })}
      >
        <VelaWorkbenchHost
          gatewayClient={gw}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="light"
          locale="en"
          canMountWorkspace={() => true}
          createWorkspace={spy.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );
    const marketTabEn = within(dialog).getByTestId("talaria-indicator-tab-market-data");
    const techTabEn = within(dialog).getByTestId("talaria-indicator-tab-technical");
    const structTabEn = within(dialog).getByTestId("talaria-indicator-tab-structure");
    const sigTabEn = within(dialog).getByTestId("talaria-indicator-tab-signal");
    expect(marketTabEn.textContent).toContain("Market Data");
    expect(techTabEn.textContent).toContain("Technical Indicators");
    expect(structTabEn.textContent).toContain("Market Structure");
    expect(sigTabEn.textContent).toContain("Trading Signals");
    fireEvent.click(techTabEn);
    const emaRowEn = within(dialog).getByTestId("talaria-native-row-ema");
    expect(emaRowEn.textContent).not.toContain("View Only");
    expect(emaRowEn.textContent).toContain("Built-in");
    expect(within(dialog).getByTestId("talaria-native-row-vpvr").textContent).toContain("Viewport");
    expect(within(dialog).getByTestId("talaria-native-row-correlation-coefficient").textContent).toContain("Multi-Symbol");
    fireEvent.click(sigTabEn);
    expect(within(dialog).getByTestId("talaria-indicators-empty-signal")).toBeTruthy();

    // Restore 1440px
    Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true });
  });

  it("wires chart legend Create Alert action for classic & core indicators with frozen params snapshot and exempts volume, vpvr, and correlation-*", async () => {
    const spy = createChromeIntegratedWorkspace();
    const gw = makeFakeGatewayClient();
    const openIndicatorAlertComposer = vi.fn();

    let emaInputs: Record<string, unknown> = { length: 20, source: "close" };
    const fakeHandles = [
      {
        id: "ind-ema-20",
        title: "EMA",
        nativeType: "ema",
        visible: true,
        inputValues: () => ({ ...emaInputs }),
        setInputs: vi.fn(),
      },
      {
        id: "ind-cvd",
        title: "Orderflow Delta & CVD",
        nativeType: "talaria.core.indicator.orderflow-cvd",
        visible: true,
        inputValues: () => ({ resetWindowBars: 50 }),
        setInputs: vi.fn(),
      },
      {
        id: "ind-vol",
        title: "Volume",
        nativeType: "volume",
        visible: true,
        inputValues: () => ({}),
        setInputs: vi.fn(),
      },
      {
        id: "ind-vpvr",
        title: "VPVR",
        nativeType: "vpvr",
        visible: true,
        inputValues: () => ({}),
        setInputs: vi.fn(),
      },
      {
        id: "ind-corr-coeff",
        title: "Correlation Coefficient",
        nativeType: "correlation-coefficient",
        visible: true,
        inputValues: () => ({ symbol: "BINANCE:ETH-USDT-PERP", length: 20 }),
        setInputs: vi.fn(),
      },
      {
        id: "ind-corr-log",
        title: "Correlation - Log",
        nativeType: "correlation-log",
        visible: true,
        inputValues: () => ({}),
        setInputs: vi.fn(),
      },
      {
        id: "ind-pine-1",
        title: "Custom Pine Script",
        source: "plot(close)",
        language: "pine",
        visible: true,
        inputValues: () => ({}),
        setInputs: vi.fn(),
      },
    ];

    const classicAndCorePlugins: readonly PluginDescriptor[] = [
      ...SAMPLE_PLUGINS.filter((p) => p.manifest.id !== "indicator.orderflow-cvd"),
      {
        manifest: {
          id: "classic.ema",
          version: "0.1.0",
          kind: "indicator",
          displayName: "Exponential Moving Average",
          classic: true,
          paramsSchema: {
            length: { type: "integer", label: "Length", defaultValue: 9 },
            source: { type: "string", label: "Source", defaultValue: "close" },
          },
          seriesSchema: {
            ema: { label: "EMA", pane: "price", style: "line" },
          },
        },
        classic: true,
        config: null,
        origin: "BUILTIN",
      },
      {
        manifest: {
          id: "indicator.orderflow-cvd",
          version: "1.0.0",
          kind: "indicator",
          displayName: "Orderflow Delta & CVD",
          paramsSchema: {
            resetWindowBars: { type: "integer", label: "Reset Window", defaultValue: 0 },
          },
          seriesSchema: {
            delta: { label: "Volume Delta", pane: "subpane", style: "histogram" },
            cvd: { label: "CVD", pane: "subpane", style: "line" },
          },
        },
        config: {
          pluginId: "indicator.orderflow-cvd",
          enabled: true,
          params: { resetWindowBars: 50 },
          updatedTs: 1_700_000_000_000,
        },
      },
    ];

    const createWorkspaceWithHandles = (
      container: HTMLElement,
      options: VelaWorkspaceOptions,
    ): VelaWorkspaceLike => {
      const ws = spy.createWorkspace(container, options);
      (ws.active.chart as unknown as { indicators: () => unknown[] }).indicators = () => fakeHandles;
      (ws.cells()[0]!.chart as unknown as { indicators: () => unknown[] }).indicators = () => fakeHandles;
      return ws;
    };

    render(
      <WorkbenchContext.Provider
        value={makeWorkbenchContextValue({
          locale: "zh-CN",
          plugins: classicAndCorePlugins,
          openIndicatorAlertComposer,
        })}
      >
        <VelaWorkbenchHost
          gatewayClient={gw}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={createWorkspaceWithHandles}
        />
      </WorkbenchContext.Provider>,
    );

    const legendAct = legendActions().find((a) => a.id === TALARIA_ACTION_IDS.legendCreateAlert);
    expect(legendAct).toBeDefined();

    // Allowed for classic EMA & core CVD
    expect(legendAct!.when?.({ id: "ind-ema-20", title: "EMA" })).toBe(true);
    expect(legendAct!.when?.({ id: "ind-cvd", title: "Orderflow Delta & CVD" })).toBe(true);

    // Exempted cleanly for volume, vpvr, correlation-*, and Pine scripts
    expect(legendAct!.when?.({ id: "ind-vol", title: "Volume" })).toBe(false);
    expect(legendAct!.when?.({ id: "ind-vpvr", title: "VPVR" })).toBe(false);
    expect(legendAct!.when?.({ id: "ind-corr-coeff", title: "Correlation Coefficient" })).toBe(false);
    expect(legendAct!.when?.({ id: "ind-corr-log", title: "Correlation - Log" })).toBe(false);
    expect(
      legendAct!.when?.({
        id: "ind-pine-1",
        title: "Custom Pine Script",
        source: "plot(close)",
        language: "pine",
      }),
    ).toBe(false);

    // Clicking legend action on EMA(20) snapshots params and opens Alerts Dock
    const ctx = spy.getContext();
    await act(async () => {
      legendAct!.run(ctx, { id: "ind-ema-20", title: "EMA" });
    });

    expect(openIndicatorAlertComposer).toHaveBeenCalledTimes(1);
    const firstPrefill = openIndicatorAlertComposer.mock.calls[0]![0];
    expect(firstPrefill).toEqual(
      expect.objectContaining({
        pluginId: "classic.ema",
        seriesKey: "ema",
        params: { length: 20, source: "close" },
      }),
    );
    expect(screen.getByTestId("vela-alerts-dock").getAttribute("data-open")).toBe("true");

    // Mutating chart EMA inputs afterwards must NOT mutate the frozen prefill params
    emaInputs = { length: 50, source: "hl2" };
    expect(firstPrefill.params).toEqual({ length: 20, source: "close" });

    // Clicking legend action on Core CVD resolves core pluginId & primary seriesKey
    await act(async () => {
      legendAct!.run(ctx, { id: "ind-cvd", title: "Orderflow Delta & CVD" });
    });
    expect(openIndicatorAlertComposer).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        pluginId: "indicator.orderflow-cvd",
        seriesKey: "delta",
        params: { resetWindowBars: 50 },
      }),
    );
  });

  it("prepends 1H/4H/12H intraday range presets to bottombar, toggles active state exclusively, and blocks during Snapshot Replay", async () => {
    const spy = createChromeIntegratedWorkspace();
    const gatewayClient = makeFakeGatewayClient();
    (gatewayClient as unknown as Record<string, unknown>).replaySnapshot = vi.fn(async () => ({
      snapshot: {
        snapshotId: "snap-bb-1",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        cutoffTs: 1_700_000_000_000,
        reason: "MANUAL_VIEW",
        sha256: "a".repeat(64),
        createdTs: 1_700_000_000_000,
        barCount: 1,
        derivativeCount: 0,
      },
      parameterSource: "CURRENT_CONFIG_FALLBACK",
      bars: [
        {
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1h",
          tsEvent: 1_700_000_000_000,
          tsAvailable: 1_700_003_600_000,
          open: "69000",
          high: "69200",
          low: "68900",
          close: "69100",
          volume: "10",
          isClosed: true,
        },
      ],
      derivatives: [],
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [],
      signals: [],
    }));

    const { rerender } = render(
      <WorkbenchContext.Provider value={makeWorkbenchContextValue({ locale: "zh-CN" })}>
        <VelaWorkbenchHost
          gatewayClient={gatewayClient}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          snapshotReplay={null}
          canMountWorkspace={() => true}
          createWorkspace={spy.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    const rangeButtons = Array.from(document.querySelectorAll<HTMLButtonElement>(".vela-widget-bottombar .vela-bb-range"));
    expect(rangeButtons.map((b) => b.textContent)).toEqual(["1H", "4H", "12H", "1D", "7D", "全部"]);

    const btn1H = screen.getByTestId("vela-bb-range-1H");
    const btn4H = screen.getByTestId("vela-bb-range-4H");
    const btn12H = screen.getByTestId("vela-bb-range-12H");
    const builtIn1D = rangeButtons.find((b) => b.textContent === "1D")!;
    const builtIn7D = rangeButtons.find((b) => b.textContent === "7D")!;
    const builtInALL = rangeButtons.find((b) => b.textContent === "全部")!;

    expect(btn1H.getAttribute("aria-label")).toBe("近 1 小时（切换至 1m 周期）");
    expect(btn4H.getAttribute("aria-label")).toBe("近 4 小时（切换至 1m 周期）");
    expect(btn12H.getAttribute("aria-label")).toBe("近 12 小时（切换至 5m 周期）");
    expect(builtIn1D.getAttribute("aria-label")).toBe("近 1 天（切换至 1m 周期）");
    expect(builtIn7D.getAttribute("aria-label")).toBe("近 7 天（切换至 5m 周期）");
    expect(builtInALL.getAttribute("aria-label")).toBe("全部历史（切换至 1W 周期）");
    for (const btn of rangeButtons) {
      expect(btn.getAttribute("title")).toBeNull();
    }
    const tooltipContentsZh = Array.from(
      document.querySelectorAll<HTMLElement>(".vela-tooltip"),
    ).map((el) => el.textContent);
    expect(tooltipContentsZh).toEqual(
      expect.arrayContaining([
        "近 1 小时（切换至 1m 周期）",
        "近 1 天（切换至 1m 周期）",
        "全部历史（切换至 1W 周期）",
      ]),
    );

    await act(async () => {
      fireEvent.click(btn4H);
    });
    expect(btn4H.dataset.active).toBe("1");
    expect(btn1H.dataset.active).toBeUndefined();

    // Clicking a built-in range clears intraday active state
    await act(async () => {
      fireEvent.click(builtIn1D);
    });
    expect(btn4H.dataset.active).toBeUndefined();

    rerender(
      <WorkbenchContext.Provider value={makeWorkbenchContextValue({ locale: "en" })}>
        <VelaWorkbenchHost
          gatewayClient={gatewayClient}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="en"
          snapshotReplay={null}
          canMountWorkspace={() => true}
          createWorkspace={spy.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    expect(btn1H.getAttribute("aria-label")).toBe("Last 1 hour (1m)");
    expect(builtIn1D.getAttribute("aria-label")).toBe("Last 1 day (1m)");
    expect(builtInALL.getAttribute("aria-label")).toBe("All available history (1W)");
    const tooltipContentsEn = Array.from(
      document.querySelectorAll<HTMLElement>(".vela-tooltip"),
    ).map((el) => el.textContent);
    expect(tooltipContentsEn).toEqual(
      expect.arrayContaining([
        "Last 1 hour (1m)",
        "Last 1 day (1m)",
        "All available history (1W)",
      ]),
    );

    rerender(
      <WorkbenchContext.Provider value={makeWorkbenchContextValue({ locale: "zh-CN" })}>
        <VelaWorkbenchHost
          gatewayClient={gatewayClient}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          snapshotReplay={{ snapshotId: "snap-bb-1" }}
          canMountWorkspace={() => true}
          createWorkspace={spy.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("vela-snapshot-replay-banner")).toBeTruthy();
    });

    spy.toast.mockClear();
    fireEvent.click(screen.getByTestId("vela-bb-range-1H"));
    expect(screen.getByTestId("vela-bb-range-1H").dataset.active).toBeUndefined();
    expect(spy.toast).toHaveBeenCalledWith(expect.stringContaining("快照回放"), "info");
  });

  it("registers External AI Connect topbar action with live status sync and opens modal", async () => {
    const spy = createChromeIntegratedWorkspace();
    const gatewayClient = {
      ...makeFakeGatewayClient(),
      getExternalAgentActivity: vi.fn(async () => ({
        status: "online" as const,
        activeMcpClients: 1,
        activeWsClients: 0,
        activeClientCount: 1,
        latestActiveTs: 1_700_000_000_000,
        latestActor: "antigravity",
        clients: [],
      })),
      getExternalAgentConnectInfo: vi.fn(async () => ({
        daemonStatus: "running" as const,
        mode: "live" as const,
        tradingMode: "ANALYSIS_ONLY",
        host: "127.0.0.1" as const,
        port: 47821,
        baseUrl: "http://127.0.0.1:47821",
        wsUrl: "ws://127.0.0.1:47821/ws/events",
        mcpUrl: "http://127.0.0.1:47821/mcp",
        externalAgentToken: "tok-ext-1234567890abcdef",
        rotatedTs: 1_700_000_000_000,
        persistedCredential: true,
        activity: {
          status: "online" as const,
          activeMcpClients: 1,
          activeWsClients: 0,
          activeClientCount: 1,
          latestActiveTs: 1_700_000_000_000,
          latestActor: "antigravity",
          clients: [],
        },
      })),
    } as unknown as TalariaGatewayClient;

    render(
      <WorkbenchContext.Provider value={makeWorkbenchContextValue({ locale: "en" })}>
        <VelaWorkbenchHost
          gatewayClient={gatewayClient}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="en"
          canMountWorkspace={() => true}
          createWorkspace={spy.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    const ctx = spy.getContext();
    const topbarList = widgetActions("topbar", ctx);
    expect(topbarList.find((a) => a.id === "talaria.external-ai-connect")).toBeUndefined();
    expect(screen.queryByTestId("external-ai-connect-trigger")).toBeNull();
  });

  it("preserves dialog DOM nodes across live tick updates and disables a plugin on single click with pending feedback", async () => {
    const spy = createChromeIntegratedWorkspace();
    const gw = makeFakeGatewayClient();

    let resolveToggle!: () => void;
    const togglePlugin = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveToggle = resolve;
        }),
    );

    const baseCtx = makeWorkbenchContextValue({
      locale: "zh-CN",
      theme: "dark",
      plugins: SAMPLE_PLUGINS,
      togglePlugin,
    });

    const { rerender } = render(
      <WorkbenchContext.Provider value={baseCtx}>
        <VelaWorkbenchHost
          gatewayClient={gw}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={spy.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    const override = topbarActionOverride("indicators")!;
    const ctx = spy.getContext();
    await act(async () => {
      override.run(ctx);
    });

    const dialog = screen.getByTestId("talaria-indicators-dialog");
    await waitFor(() => {
      expect(within(dialog).getByTestId("talaria-native-row-volume")).toBeTruthy();
    });

    fireEvent.click(within(dialog).getByTestId("talaria-indicator-tab-technical"));
    const disableBtnBefore = within(dialog).getByTestId(
      "talaria-toggle-core-indicator.perp-derivatives",
    ) as HTMLButtonElement;
    expect(disableBtnBefore.textContent).toBe("停用");
    expect(disableBtnBefore.disabled).toBe(false);

    // Simulate a live WebSocket tick (new bar close, auditCount, triggerCount) while pointer is pressing the button
    rerender(
      <WorkbenchContext.Provider
        value={{
          ...baseCtx,
          bars: [
            {
              ...baseCtx.bars[0]!,
              close: assertDecimalStr("69350"),
            },
          ],
          triggers: [
            {
              triggerId: "trig-tick-1",
              alertId: "alert-1",
              instrumentId: "BINANCE:BTC-USDT-PERP",
              timeframe: "1h",
              tsTriggered: 1_700_003_600_000,
              snapshotId: "snap-tick-1",
              message: "tick",
              status: "NEW",
            } as unknown as AlertTriggerEvent,
          ],
          audits: [
            {
              requestId: "aud-1",
              tsUtc: 1_700_003_600_000,
              principal: "HUMAN",
              actorId: "human-1",
              action: "core.read",
              resource: "test",
              snapshotId: null,
              decision: "ALLOW",
              reason: "tick",
            },
          ],
        }}
      >
        <VelaWorkbenchHost
          gatewayClient={gw}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={spy.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    const disableBtnAfterTick = within(dialog).getByTestId(
      "talaria-toggle-core-indicator.perp-derivatives",
    ) as HTMLButtonElement;
    // Unrelated tick updates must NOT rebuild/detach the button DOM node
    expect(disableBtnAfterTick).toBe(disableBtnBefore);

    // Single click triggers disable immediately and enters pending state
    fireEvent.click(disableBtnAfterTick);
    expect(togglePlugin).toHaveBeenCalledTimes(1);
    expect(togglePlugin).toHaveBeenCalledWith("indicator.perp-derivatives", false, {});
    expect(disableBtnAfterTick.disabled).toBe(true);
    expect(disableBtnAfterTick.textContent).toBe("停用中…");

    // Duplicate click while in flight is ignored
    fireEvent.click(disableBtnAfterTick);
    expect(togglePlugin).toHaveBeenCalledTimes(1);

    // Update plugins snapshot to disabled and settle the toggle promise
    const updatedPlugins = SAMPLE_PLUGINS.map((p) =>
      p.manifest.id === "indicator.perp-derivatives"
        ? { ...p, config: { ...p.config!, enabled: false } }
        : p,
    );
    rerender(
      <WorkbenchContext.Provider
        value={{
          ...baseCtx,
          plugins: updatedPlugins,
          togglePlugin,
        }}
      >
        <VelaWorkbenchHost
          gatewayClient={gw}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={spy.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    // Still pending until promise settles, so button must stay disabled in "停用中…"
    const btnWhileSettling = within(dialog).getByTestId(
      "talaria-toggle-core-indicator.perp-derivatives",
    ) as HTMLButtonElement;
    expect(btnWhileSettling.disabled).toBe(true);
    expect(btnWhileSettling.textContent).toBe("停用中…");

    await act(async () => {
      resolveToggle();
    });

    const btnAfterSettle = within(dialog).getByTestId(
      "talaria-toggle-core-indicator.perp-derivatives",
    ) as HTMLButtonElement;
    expect(btnAfterSettle.disabled).toBe(false);
    expect(btnAfterSettle.textContent).toBe("启用");
  });

  it("allows removing added native studies from the dialog and syncs with chart indicator:added/removed events", async () => {
    const chartListeners = new Map<string, Set<(payload?: unknown) => void>>();
    const activeNativeHandles = new Map<string, { id: string; nativeType: string; remove: () => void }>();

    const spy = createChromeIntegratedWorkspace();
    const gw = makeFakeGatewayClient();
    const baseCtx = makeWorkbenchContextValue({
      locale: "zh-CN",
      theme: "dark",
      plugins: SAMPLE_PLUGINS,
    });

    const origCreate = spy.createWorkspace;
    const customCreateWorkspace = vi.fn((container: HTMLElement, options: Parameters<typeof origCreate>[1]) => {
      const ws = origCreate(container, options);
      const cell = ws.cells()[0]!;
      const chartAny = cell.chart as unknown as {
        on: (evt: string, fn: (payload?: unknown) => void) => () => void;
        availableNativeIndicators: () => Promise<NativeIndicatorInfo[]>;
        indicators: () => Array<{ id: string; nativeType: string; remove: () => void }>;
      };
      chartAny.on = (evt, fn) => {
        const set = chartListeners.get(evt) ?? new Set();
        set.add(fn);
        chartListeners.set(evt, set);
        return () => {
          set.delete(fn);
        };
      };
      chartAny.availableNativeIndicators = async () =>
        SAMPLE_NATIVE_STUDIES.map((s) => ({
          ...s,
          present: activeNativeHandles.has(s.type),
        }));
      chartAny.indicators = () => Array.from(activeNativeHandles.values());

      spy.addNativeIndicator.mockImplementation((type: string) => {
        const id = `h-${type}`;
        const removeSpy = vi.fn(() => {
          activeNativeHandles.delete(type);
          for (const fn of chartListeners.get("indicator:removed") ?? []) fn({ id });
        });
        activeNativeHandles.set(type, { id, nativeType: type, remove: () => removeSpy() });
      });
      return ws;
    });

    render(
      <WorkbenchContext.Provider value={baseCtx}>
        <VelaWorkbenchHost
          gatewayClient={gw}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={customCreateWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    const override = topbarActionOverride("indicators")!;
    const ctx = spy.getContext();
    await act(async () => {
      override.run(ctx);
    });

    const dialog = screen.getByTestId("talaria-indicators-dialog");
    await waitFor(() => {
      expect(within(dialog).getByTestId("talaria-native-row-volume")).toBeTruthy();
    });
    fireEvent.click(within(dialog).getByTestId("talaria-indicator-tab-technical"));

    // 1. Single-instance study (vpvr): initially shows 添加, no 移除
    expect(within(dialog).getByTestId("talaria-add-native-vpvr").textContent).toBe("添加");
    expect(within(dialog).queryByTestId("talaria-remove-native-vpvr")).toBeNull();

    // Add vpvr -> switches to 移除 button (and no 添加 button since single-instance)
    await act(async () => {
      fireEvent.click(within(dialog).getByTestId("talaria-add-native-vpvr"));
    });
    expect(within(dialog).queryByTestId("talaria-add-native-vpvr")).toBeNull();
    expect(within(dialog).getByTestId("talaria-remove-native-vpvr").textContent).toBe("移除");

    // Remove vpvr from the dialog -> removes handle and switches back to 添加
    await act(async () => {
      fireEvent.click(within(dialog).getByTestId("talaria-remove-native-vpvr"));
    });
    expect(activeNativeHandles.has("vpvr")).toBe(false);
    expect(within(dialog).getByTestId("talaria-add-native-vpvr").textContent).toBe("添加");
    expect(within(dialog).queryByTestId("talaria-remove-native-vpvr")).toBeNull();

    // 2. Multi-instance study (ema): when present, shows BOTH 移除 and 添加
    await act(async () => {
      fireEvent.click(within(dialog).getByTestId("talaria-add-native-ema"));
    });
    expect(within(dialog).getByTestId("talaria-remove-native-ema").textContent).toBe("移除");
    expect(within(dialog).getByTestId("talaria-add-native-ema").textContent).toBe("添加");

    // 3. External removal on chart (e.g. legend ×) emits indicator:removed -> dialog syncs automatically
    await act(async () => {
      activeNativeHandles.delete("ema");
      for (const fn of chartListeners.get("indicator:removed") ?? []) fn({ id: "h-ema" });
    });
    expect(within(dialog).queryByTestId("talaria-remove-native-ema")).toBeNull();
    expect(within(dialog).getByTestId("talaria-add-native-ema").textContent).toBe("添加");
  });

  it("supports Method 1 PA bundle idempotent enable, safe scoped disable, search hiding, and snapshot replay lock", async () => {
    const bundlePlugins: PluginDescriptor[] = [
      ...SAMPLE_PLUGINS,
      {
        manifest: {
          id: "structure.swing-key-level",
          version: "1.0.0",
          kind: "structure",
          displayName: "Swing Key Levels",
          paramsSchema: { confirmBars: { type: "integer", label: "Confirmation Bars", defaultValue: 3 } },
        },
        config: {
          pluginId: "structure.swing-key-level",
          enabled: true,
          params: { confirmBars: 5 },
          updatedTs: 1_700_000_000_000,
        },
      },
      {
        manifest: {
          id: "structure.bos-choch",
          version: "1.0.0",
          kind: "structure",
          displayName: "BOS / CHoCH",
          paramsSchema: {},
        },
        config: {
          pluginId: "structure.bos-choch",
          enabled: false,
          params: { confirmBars: 4 },
          updatedTs: 1_700_000_000_000,
        },
      },
      {
        manifest: {
          id: "structure.trading-range",
          version: "0.1.0",
          kind: "structure",
          displayName: "Trading Range (Double-Test Box)",
          paramsSchema: {},
        },
        config: {
          pluginId: "structure.trading-range",
          enabled: false,
          params: { maxRanges: 6 },
          updatedTs: 1_700_000_000_000,
        },
      },
      {
        manifest: {
          id: "signal.liquidity-sweep",
          version: "0.1.0",
          kind: "signal",
          displayName: "Liquidity Sweep Reclaim & CHoCH",
          paramsSchema: {},
        },
        config: {
          pluginId: "signal.liquidity-sweep",
          enabled: false,
          params: { maxReclaimBars: 2 },
          updatedTs: 1_700_000_000_000,
        },
      },
    ];

    const bundleNativeStudies: readonly NativeIndicatorInfo[] = [
      ...SAMPLE_NATIVE_STUDIES,
      { type: "bar-overlap-efficiency", title: "Bar Overlap & Push Efficiency", supported: true, present: false },
      { type: "average-true-range", title: "Average True Range", supported: true, present: true },
      { type: "disparity-index", title: "Disparity Index", supported: true, present: false },
    ];

    const activeNativeHandles = new Map<string, { id: string; nativeType: string; remove: () => void }>();
    const addHandle = (type: string) => {
      activeNativeHandles.set(type, {
        id: `h-${type}`,
        nativeType: type,
        remove: () => {
          activeNativeHandles.delete(type);
        },
      });
    };
    addHandle("average-true-range");
    addHandle("ema");

    let currentPlugins = bundlePlugins;
    let rerenderFn!: (ui: React.ReactElement) => void;
    const togglePlugin = vi.fn(async (pluginId: string, enabled: boolean, params: Record<string, unknown>) => {
      currentPlugins = currentPlugins.map((p) =>
        p.manifest.id === pluginId
          ? {
              ...p,
              config: {
                pluginId,
                enabled,
                params,
                updatedTs: 1_700_000_001_000,
              },
            }
          : p,
      );
      rerenderFn(buildUi(null));
    });

    const spy = createChromeIntegratedWorkspace();
    const gw = makeFakeGatewayClient();
    const origCreate = spy.createWorkspace;
    const customCreateWorkspace = vi.fn((container: HTMLElement, options: Parameters<typeof origCreate>[1]) => {
      const ws = origCreate(container, options);
      const cell = ws.cells()[0]!;
      const chartAny = cell.chart as unknown as {
        availableNativeIndicators: () => Promise<NativeIndicatorInfo[]>;
        indicators: () => Array<{ id: string; nativeType: string; remove: () => void }>;
      };
      chartAny.availableNativeIndicators = async () =>
        bundleNativeStudies.map((s) => ({
          ...s,
          present: activeNativeHandles.has(s.type),
        }));
      chartAny.indicators = () => Array.from(activeNativeHandles.values());
      spy.addNativeIndicator.mockImplementation((type: string) => {
        addHandle(type);
      });
      return ws;
    });

    const buildUi = (snapshotReplay: { snapshotId: string } | null) => (
      <WorkbenchContext.Provider
        value={makeWorkbenchContextValue({
          locale: "zh-CN",
          theme: "dark",
          plugins: currentPlugins,
          togglePlugin,
        })}
      >
        <VelaWorkbenchHost
          gatewayClient={gw}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          snapshotReplay={snapshotReplay}
          canMountWorkspace={() => true}
          createWorkspace={customCreateWorkspace}
        />
      </WorkbenchContext.Provider>
    );

    const { rerender } = render(buildUi(null));
    rerenderFn = rerender;

    const override = topbarActionOverride("indicators")!;
    const ctx = spy.getContext();
    await act(async () => {
      override.run(ctx);
    });

    const dialog = screen.getByTestId("talaria-indicators-dialog");
    await waitFor(() => {
      expect(within(dialog).getByTestId("talaria-bundle-count-pa-swing").textContent).toBe("2/6");
    });

    // Preserves 4 orthogonal tabs and renders both Method Bundles
    expect(within(dialog).getByTestId("talaria-bundle-card-pa-swing")).toBeTruthy();
    expect(within(dialog).getByTestId("talaria-bundle-card-nison-candlesticks")).toBeTruthy();
    expect(within(dialog).getByTestId("talaria-indicator-tab-market-data")).toBeTruthy();
    expect(within(dialog).getByTestId("talaria-indicator-tab-signal")).toBeTruthy();

    // Searching hides the preset bar and restoring search shows it again
    const searchInput = within(dialog).getByTestId("talaria-indicator-search") as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "EMA" } });
    expect((within(dialog).getByTestId("talaria-method-bundles") as HTMLElement).hidden).toBe(true);
    fireEvent.change(searchInput, { target: { value: "" } });
    expect((within(dialog).getByTestId("talaria-method-bundles") as HTMLElement).hidden).toBe(false);

    // Idempotent enable on pa-swing: skips already-present ATR and already-enabled swing-key-level
    await act(async () => {
      fireEvent.click(within(dialog).getByTestId("talaria-bundle-enable-pa-swing"));
    });
    expect(spy.addNativeIndicator).toHaveBeenCalledTimes(1);
    expect(spy.addNativeIndicator).toHaveBeenCalledWith("bar-overlap-efficiency");
    expect(togglePlugin.mock.calls).toEqual([
      ["structure.bos-choch", true, { confirmBars: 4 }],
      ["structure.trading-range", true, { maxRanges: 6 }],
      ["signal.liquidity-sweep", true, { maxReclaimBars: 2 }],
    ]);
    await waitFor(() => {
      expect(within(dialog).getByTestId("talaria-bundle-count-pa-swing").textContent).toBe("6/6");
    });

    // Safe scoped disable: removes ONLY pa-swing native studies (keeps unrelated `ema`) and plugins (keeps `structure.fvg`)
    togglePlugin.mockClear();
    spy.addNativeIndicator.mockClear();
    await act(async () => {
      fireEvent.click(within(dialog).getByTestId("talaria-bundle-disable-pa-swing"));
    });
    expect(activeNativeHandles.has("bar-overlap-efficiency")).toBe(false);
    expect(activeNativeHandles.has("average-true-range")).toBe(false);
    expect(activeNativeHandles.has("ema")).toBe(true);
    expect(togglePlugin.mock.calls).toEqual([
      ["structure.swing-key-level", false, { confirmBars: 5 }],
      ["structure.bos-choch", false, { confirmBars: 4 }],
      ["structure.trading-range", false, { maxRanges: 6 }],
      ["signal.liquidity-sweep", false, { maxReclaimBars: 2 }],
    ]);
    expect(currentPlugins.find((p) => p.manifest.id === "structure.fvg")?.config?.enabled).toBe(true);
    await waitFor(() => {
      expect(within(dialog).getByTestId("talaria-bundle-count-pa-swing").textContent).toBe("0/6");
    });

    // Snapshot Chart Replay locks bundle buttons
    togglePlugin.mockClear();
    spy.addNativeIndicator.mockClear();
    rerender(buildUi({ snapshotId: "snap-pa-1" }));
    await waitFor(() => {
      expect(within(dialog).getByTestId("talaria-method-bundles-replay-badge")).toBeTruthy();
    });
    const enableBtnReplay = within(dialog).getByTestId("talaria-bundle-enable-pa-swing") as HTMLButtonElement;
    const disableBtnReplay = within(dialog).getByTestId("talaria-bundle-disable-pa-swing") as HTMLButtonElement;
    expect(enableBtnReplay.disabled).toBe(true);
    expect(disableBtnReplay.disabled).toBe(true);
    fireEvent.click(enableBtnReplay);
    fireEvent.click(disableBtnReplay);
    expect(spy.addNativeIndicator).not.toHaveBeenCalled();
    expect(togglePlugin).not.toHaveBeenCalled();
  });

  it("batches core plugin toggles into one togglePluginsBatch call per Method Bundle click when supported", async () => {
    const togglePlugin = vi.fn(async () => {});
    const togglePluginsBatch = vi.fn(async () => {});
    const spy = createChromeIntegratedWorkspace();
    const gw = makeFakeGatewayClient();

    const bundlePlugins: PluginDescriptor[] = [
      {
        manifest: { id: "structure.swing-key-level", version: "1.0.0", kind: "structure", displayName: "Swing Key Levels", paramsSchema: {} },
        config: { pluginId: "structure.swing-key-level", enabled: true, params: { confirmBars: 3 }, updatedTs: 1_700_000_000_000 },
      },
      {
        manifest: { id: "structure.bos-choch", version: "1.0.0", kind: "structure", displayName: "BOS / CHoCH", paramsSchema: {} },
        config: { pluginId: "structure.bos-choch", enabled: false, params: { confirmBars: 3 }, updatedTs: 1_700_000_000_000 },
      },
      {
        manifest: { id: "structure.trading-range", version: "0.1.0", kind: "structure", displayName: "Trading Range", paramsSchema: {} },
        config: { pluginId: "structure.trading-range", enabled: false, params: { maxRanges: 4 }, updatedTs: 1_700_000_000_000 },
      },
      {
        manifest: { id: "signal.liquidity-sweep", version: "0.1.0", kind: "signal", displayName: "Liquidity Sweep", paramsSchema: {} },
        config: { pluginId: "signal.liquidity-sweep", enabled: false, params: { requireChochOnly: false }, updatedTs: 1_700_000_000_000 },
      },
    ];

    render(
      <WorkbenchContext.Provider
        value={makeWorkbenchContextValue({
          locale: "zh-CN",
          theme: "dark",
          plugins: bundlePlugins,
          togglePlugin,
          togglePluginsBatch,
        })}
      >
        <VelaWorkbenchHost
          gatewayClient={gw}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={spy.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    const override = topbarActionOverride("indicators")!;
    await act(async () => {
      override.run(spy.getContext());
    });

    const dialog = screen.getByTestId("talaria-indicators-dialog");
    await waitFor(() => {
      expect(within(dialog).getByTestId("talaria-bundle-count-pa-swing")).toBeTruthy();
    });

    await act(async () => {
      fireEvent.click(within(dialog).getByTestId("talaria-bundle-enable-pa-swing"));
    });

    expect(togglePlugin).not.toHaveBeenCalled();
    expect(togglePluginsBatch).toHaveBeenCalledTimes(1);
    expect(togglePluginsBatch).toHaveBeenCalledWith([
      { pluginId: "structure.bos-choch", enabled: true, params: { confirmBars: 3 } },
      { pluginId: "structure.trading-range", enabled: true, params: { maxRanges: 4 } },
      { pluginId: "signal.liquidity-sweep", enabled: true, params: { requireChochOnly: false } },
    ]);
  });

  it("renders adaptive-level-commander bundle and toggles indicator.market-regime cleanly", async () => {
    const spy = createChromeIntegratedWorkspace();
    const gw = makeFakeGatewayClient();

    let bundlePlugins: PluginDescriptor[] = [
      {
        manifest: { id: "indicator.market-regime", version: "0.1.0", kind: "indicator", displayName: "Market Regime & BFTR", paramsSchema: {} },
        config: { pluginId: "indicator.market-regime", enabled: false, params: {}, updatedTs: 1_700_000_000_000 },
      },
      {
        manifest: { id: "structure.swing-key-level", version: "1.0.0", kind: "structure", displayName: "Swing Key Levels", paramsSchema: {} },
        config: { pluginId: "structure.swing-key-level", enabled: false, params: {}, updatedTs: 1_700_000_000_000 },
      },
      {
        manifest: { id: "structure.bos-choch", version: "1.0.0", kind: "structure", displayName: "BOS / CHoCH", paramsSchema: {} },
        config: { pluginId: "structure.bos-choch", enabled: false, params: {}, updatedTs: 1_700_000_000_000 },
      },
      {
        manifest: { id: "structure.nison-zones", version: "0.1.0", kind: "structure", displayName: "Nison Zones", paramsSchema: {} },
        config: { pluginId: "structure.nison-zones", enabled: false, params: {}, updatedTs: 1_700_000_000_000 },
      },
      {
        manifest: { id: "structure.trading-range", version: "0.1.0", kind: "structure", displayName: "Trading Range", paramsSchema: {} },
        config: { pluginId: "structure.trading-range", enabled: false, params: {}, updatedTs: 1_700_000_000_000 },
      },
      {
        manifest: { id: "indicator.three-line-break", version: "0.1.0", kind: "indicator", displayName: "Three-Line Break", paramsSchema: {} },
        config: { pluginId: "indicator.three-line-break", enabled: false, params: {}, updatedTs: 1_700_000_000_000 },
      },
      {
        manifest: { id: "indicator.renko-state", version: "0.1.0", kind: "indicator", displayName: "Renko State", paramsSchema: {} },
        config: { pluginId: "indicator.renko-state", enabled: false, params: {}, updatedTs: 1_700_000_000_000 },
      },
      {
        manifest: { id: "indicator.kagi-state", version: "0.1.0", kind: "indicator", displayName: "Kagi State", paramsSchema: {} },
        config: { pluginId: "indicator.kagi-state", enabled: false, params: {}, updatedTs: 1_700_000_000_000 },
      },
    ];

    const nativeStudies: NativeIndicatorInfo[] = [
      { type: "bar-overlap-efficiency", title: "Bar Overlap", supported: true, present: false },
      { type: "choppiness-index", title: "CHOP", supported: true, present: false },
      { type: "average-true-range", title: "ATR", supported: true, present: false },
      { type: "disparity-index", title: "Disparity", supported: true, present: false },
    ];
    const activeNativeHandles = new Map<string, { id: string; nativeType: string; remove: () => void }>();

    const origCreate = spy.createWorkspace;
    const customCreateWorkspace = vi.fn((container: HTMLElement, options: Parameters<typeof origCreate>[1]) => {
      const ws = origCreate(container, options);
      const cell = ws.cells()[0]!;
      const chartAny = cell.chart as unknown as {
        availableNativeIndicators: () => Promise<NativeIndicatorInfo[]>;
        indicators: () => Array<{ id: string; nativeType: string; remove: () => void }>;
      };
      chartAny.availableNativeIndicators = async () =>
        nativeStudies.map((s) => ({
          ...s,
          present: activeNativeHandles.has(s.type),
        }));
      chartAny.indicators = () => Array.from(activeNativeHandles.values());
      spy.addNativeIndicator.mockImplementation((type: string) => {
        activeNativeHandles.set(type, {
          id: `h-${type}`,
          nativeType: type,
          remove: () => {
            activeNativeHandles.delete(type);
          },
        });
      });
      return ws;
    });

    const recordedUpdates: Array<readonly { pluginId: string; enabled: boolean; params: Record<string, unknown> }[]> = [];
    const togglePluginsBatch = vi.fn(
      async (updates: readonly { pluginId: string; enabled: boolean; params: Record<string, unknown> }[]) => {
        recordedUpdates.push(updates);
        bundlePlugins = bundlePlugins.map((p) => {
          const hit = updates.find((u) => u.pluginId === p.manifest.id);
          return hit
            ? { ...p, config: { pluginId: hit.pluginId, enabled: hit.enabled, params: hit.params, updatedTs: 1_700_000_001_000 } }
            : p;
        });
      },
    );

    const buildUi = () => (
      <WorkbenchContext.Provider
        value={makeWorkbenchContextValue({
          locale: "zh-CN",
          theme: "dark",
          plugins: bundlePlugins,
          togglePluginsBatch,
        })}
      >
        <VelaWorkbenchHost
          gatewayClient={gw}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={customCreateWorkspace}
        />
      </WorkbenchContext.Provider>
    );

    const { rerender } = render(buildUi());
    const override = topbarActionOverride("indicators")!;
    await act(async () => {
      override.run(spy.getContext());
    });

    const dialog = screen.getByTestId("talaria-indicators-dialog");
    await waitFor(() => {
      expect(within(dialog).getByTestId("talaria-bundle-card-adaptive-level-commander")).toBeTruthy();
      expect(within(dialog).getByTestId("talaria-bundle-count-adaptive-level-commander").textContent).toBe("0/12");
    });

    await act(async () => {
      fireEvent.click(within(dialog).getByTestId("talaria-bundle-enable-adaptive-level-commander"));
    });
    expect(togglePluginsBatch).toHaveBeenCalledTimes(1);
    expect(recordedUpdates[0]?.some((u) => u.pluginId === "indicator.market-regime" && u.enabled)).toBe(true);
    rerender(buildUi());
    await waitFor(() => {
      expect(within(dialog).getByTestId("talaria-bundle-count-adaptive-level-commander").textContent).toBe("12/12");
    });
  });

  it("registers topbar Watch button, syncs watched state + badge, and invokes toggleWatchInstrument", async () => {
    const spy = createChromeIntegratedWorkspace();
    const client = makeFakeGatewayClient();
    const toggleWatchInstrument = vi.fn(async () => {});

    const customCreateWorkspace = vi.fn((container: HTMLElement, options: VelaWorkspaceOptions) => {
      const ws = spy.createWorkspace(container, options);
      const watchBtn = document.createElement("button");
      watchBtn.type = "button";
      watchBtn.dataset.actionId = TALARIA_ACTION_IDS.toggleWatch;
      ws.root.appendChild(watchBtn);
      return ws;
    });

    const buildUi = (watched: boolean) => (
      <WorkbenchContext.Provider
        value={makeWorkbenchContextValue({
          instrumentId: "BINANCE:BTC-USDT-PERP",
          watchlists: watched
            ? [
                {
                  watchlistId: "wl-human-favorites",
                  name: "My Watchlist",
                  source: "HUMAN",
                  instrumentIds: ["BINANCE:BTC-USDT-PERP", "BINANCE:ETH-USDT-PERP"],
                  createdTs: 1_700_000_000_000,
                  updatedTs: 1_700_000_000_000,
                  active: true,
                },
              ]
            : [],
          toggleWatchInstrument,
        })}
      >
        <VelaWorkbenchHost
          gatewayClient={client}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="en"
          canMountWorkspace={() => true}
          createWorkspace={customCreateWorkspace}
        />
      </WorkbenchContext.Provider>
    );

    const { rerender, container } = render(buildUi(false));
    const ctx = spy.getContext();
    const watchAct = widgetActions("topbar", ctx).find((a) => a.id === TALARIA_ACTION_IDS.toggleWatch);
    expect(watchAct).toBeDefined();

    const btn = container.querySelector<HTMLButtonElement>(
      `[data-action-id="${TALARIA_ACTION_IDS.toggleWatch}"]`,
    )!;
    expect(btn.dataset.watched).toBe("false");
    expect(btn.classList.contains("is-watched")).toBe(false);
    expect(spy.getBadge(TALARIA_SIDE_PANEL_IDS.watchlist)).toBeNull();
    expect(screen.getByTestId("panel-watchlist")).toBeTruthy();

    await act(async () => {
      watchAct!.run(ctx);
    });
    expect(toggleWatchInstrument).toHaveBeenCalledWith("BINANCE:BTC-USDT-PERP");

    rerender(buildUi(true));
    await waitFor(() => {
      expect(btn.dataset.watched).toBe("true");
      expect(btn.getAttribute("aria-pressed")).toBe("true");
      expect(btn.classList.contains("is-watched")).toBe(true);
      expect(spy.getBadge(TALARIA_SIDE_PANEL_IDS.watchlist)).toBe(2);
    });
  });

  it("registers all Talaria chrome icons with explicit 1em dimensions via svg16", () => {
    ensureTalariaWorkspaceChromeRegistered();
    const iconIds = [
      "talaria-watchlist",
      "talaria-watch-star",
      "talaria-drafts",
      "talaria-research",
      "talaria-microstructure",
      "talaria-execution",
      "talaria-downloads",
      "talaria-connect",
      "talaria-snapshot",
      "talaria-bell",
    ];
    for (const id of iconIds) {
      const markup = iconMarkup(id);
      expect(markup).not.toBeNull();
      expect(markup).toContain('viewBox="0 0 16 16"');
      expect(markup).toContain('width="1em"');
      expect(markup).toContain('height="1em"');
    }
  });

  it("treats unconfigured non-classic plugins (config: null) as disabled in indicators dialog and bundle counts", async () => {
    const unconfiguredPlugins: PluginDescriptor[] = [
      {
        manifest: {
          id: "structure.swing-key-level",
          version: "1.0.0",
          kind: "structure",
          displayName: "Swing Key Levels",
          paramsSchema: {},
        },
        config: null,
        origin: "BUILTIN",
        removable: false,
      },
      {
        manifest: {
          id: "structure.auto-fibonacci",
          version: "0.1.0",
          kind: "structure",
          displayName: "Auto Fibonacci Retracement & Extensions",
          paramsSchema: {},
        },
        config: null,
        origin: "BUILTIN",
        removable: false,
      },
    ];
    const spy = createChromeIntegratedWorkspace();
    const client = makeFakeGatewayClient();
    const togglePlugin = vi.fn(async () => {});

    render(
      <WorkbenchContext.Provider
        value={makeWorkbenchContextValue({
          locale: "zh-CN",
          plugins: unconfiguredPlugins,
          togglePlugin,
        })}
      >
        <VelaWorkbenchHost
          gatewayClient={client}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={spy.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    const override = topbarActionOverride("indicators")!;
    await act(async () => {
      override.run(spy.getContext());
    });

    const dialog = screen.getByTestId("talaria-indicators-dialog");
    expect(within(dialog).getByTestId("talaria-bundle-count-pa-swing").textContent).toBe("0/6");

    fireEvent.click(within(dialog).getByTestId("talaria-indicator-tab-structure"));
    const swingRow = within(dialog).getByTestId("talaria-core-row-structure.swing-key-level");
    const autoFibRow = within(dialog).getByTestId("talaria-core-row-structure.auto-fibonacci");
    expect(swingRow.classList.contains("is-disabled")).toBe(true);
    expect(autoFibRow.classList.contains("is-disabled")).toBe(true);

    await act(async () => {
      fireEvent.click(within(dialog).getByTestId("talaria-toggle-core-structure.swing-key-level"));
    });
    expect(togglePlugin).toHaveBeenCalledWith("structure.swing-key-level", true, {});
  });

  // [medium][spec] Source: .scratch/trade-layout-v2/issues/06-bottom-dock.md §1, §2, §4
  it("mounts Alerts & Audit toggle inside bottombar, hides closed strip, distinguishes Chart Events, and enforces mutual exclusion with terminal dock", () => {
    const spy = createChromeIntegratedWorkspace();
    const origCreate = spy.createWorkspace.getMockImplementation()!;
    spy.createWorkspace.mockImplementation((container, options) => {
      const ws = origCreate(container, options);
      const topbar = document.createElement("div");
      topbar.className = "vela-widget-topbar";
      const chartAlertsBtn = document.createElement("button");
      chartAlertsBtn.type = "button";
      chartAlertsBtn.className = "vela-widget-tool vela-widget-alerts";
      chartAlertsBtn.setAttribute("aria-label", "Alerts");
      topbar.appendChild(chartAlertsBtn);
      ws.root.prepend(topbar);

      const bottombar = ws.root.querySelector<HTMLElement>(".vela-widget-bottombar")!;
      const tzBtn = document.createElement("button");
      tzBtn.type = "button";
      tzBtn.className = "vela-bb-tz";
      tzBtn.textContent = "UTC";
      const settingsBtn = document.createElement("button");
      settingsBtn.type = "button";
      settingsBtn.className = "vela-bb-settings";
      bottombar.append(tzBtn, settingsBtn);
      return ws;
    });

    const client = makeFakeGatewayClient();
    const initialCtx = makeWorkbenchContextValue({
      locale: "zh-CN",
      alerts: [
        {
          alertId: "a-1",
          name: "Above 70k",
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1h",
          condition: { kind: "price_cross_above", threshold: assertDecimalStr("70000") },
          enabled: true,
          cooldownMs: 60_000,
          source: "HUMAN",
          createdTs: 1_700_000_000_000,
          updatedTs: 1_700_000_000_000,
        },
      ],
      triggers: [],
      snapshots: [],
      audits: [],
    });

    const { rerender } = render(
      <WorkbenchContext.Provider value={initialCtx}>
        <VelaWorkbenchHost
          gatewayClient={client}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={spy.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    const bottombar = document.querySelector<HTMLElement>(".vela-widget-bottombar")!;
    const toggleBtn = screen.getByTestId("vela-alerts-dock-toggle");
    expect(bottombar.contains(toggleBtn)).toBe(true);

    // Closed dock strip must be completely hidden (0px height) when toggle lives in bottombar
    const dockEl = screen.getByTestId("vela-alerts-dock");
    expect(dockEl.hidden).toBe(true);
    expect(dockEl.getAttribute("data-open")).toBe("false");

    // Distinct radar icon (not bell) and distinct role/label from Vela topbar Chart Events bell
    const chartEventsBtn = document.querySelector<HTMLButtonElement>(".vela-widget-alerts")!;
    expect(chartEventsBtn.dataset.talariaRole).toBe("chart-events");
    expect(chartEventsBtn.getAttribute("aria-label")).toContain("图内事件");
    expect(toggleBtn.querySelector(".talaria-alerts-dock-icon svg")).not.toBeNull();
    expect(toggleBtn.getAttribute("title")).toContain("预警与审计");
    expect(toggleBtn.getAttribute("title")).toContain("图内事件");

    // Cumulative count shown separately from new trigger badge
    const countsEl = screen.getByTestId("vela-alerts-dock-counts");
    expect(countsEl.hidden).toBe(false);
    expect(countsEl.textContent).toContain("1");
    expect(screen.getByTestId("vela-alerts-dock-highlight-badge").hidden).toBe(true);

    // Incoming trigger increments new-trigger badge separately without auto-expanding
    const newTrigger: AlertTriggerEvent = {
      triggerId: "trig-bb-1",
      alertId: "a-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      tsTriggered: 1_700_003_600_000,
      triggerPrice: assertDecimalStr("70100"),
      message: "Crossed 70000",
      snapshotId: "snap-bb-1",
    };
    rerender(
      <WorkbenchContext.Provider
        value={makeWorkbenchContextValue({
          ...initialCtx,
          triggers: [newTrigger],
        })}
      >
        <VelaWorkbenchHost
          gatewayClient={client}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={spy.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );
    expect(dockEl.hidden).toBe(true);
    expect(screen.getByTestId("vela-alerts-dock-highlight-badge").hidden).toBe(false);
    expect(screen.getByTestId("vela-alerts-dock-highlight-badge").textContent).toContain("新 1");
    expect(countsEl.textContent).toContain("累计 2");

    // Mutual exclusion: expand terminal dock -> alerts stays closed
    const terminalDock = screen.getByTestId("execution-terminal-dock");
    fireEvent.click(screen.getByTestId("dock-tab-positions"));
    expect(terminalDock.getAttribute("data-collapsed")).toBe("false");
    expect(dockEl.getAttribute("data-open")).toBe("false");

    // Open alerts -> clears unread count AND automatically collapses terminal dock
    fireEvent.click(toggleBtn);
    expect(dockEl.hidden).toBe(false);
    expect(dockEl.getAttribute("data-open")).toBe("true");
    expect(screen.getByTestId("vela-alerts-dock-highlight-badge").hidden).toBe(true);
    expect(terminalDock.getAttribute("data-collapsed")).toBe("true");

    // Clicking a terminal tab collapses alerts AND expands terminal dock
    fireEvent.click(screen.getByTestId("dock-tab-drafts"));
    expect(terminalDock.getAttribute("data-collapsed")).toBe("false");
    expect(dockEl.hidden).toBe(true);
    expect(dockEl.getAttribute("data-open")).toBe("false");

    // Manual collapse keeps both closed
    fireEvent.click(screen.getByTestId("dock-toggle-btn"));
    expect(terminalDock.getAttribute("data-collapsed")).toBe("true");
    expect(dockEl.hidden).toBe(true);
  });
});
