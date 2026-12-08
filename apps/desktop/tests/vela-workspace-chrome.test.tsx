// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  sidePanels,
  topbarActionOverride,
  widgetActions,
  widgetAttachments,
  type NativeIndicatorInfo,
  type WidgetContext,
} from "@luxalgo/vela/plugin";
import type { VelaWorkspaceOptions } from "@luxalgo/vela/workspace";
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
    source: "AGENT",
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
  { type: "ema", title: "Exponential Moving Average", supported: true, present: false, multiInstance: true },
  { type: "rsi", title: "Relative Strength Index", supported: true, present: false },
  { type: "talaria.core.structure.fvg", title: "Internal Core FVG Projection", supported: true, present: true },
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
    latestDerivatives: {},
    latestOrderBook: {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      tsEvent: 1_700_000_000_000,
      tsAvailable: 1_700_000_000_000,
      bestBid: assertDecimalStr("69199"),
      bestAsk: assertDecimalStr("69201"),
      spreadBps: assertDecimalStr("0.29"),
      bidDepth05Pct: assertDecimalStr("500000"),
      askDepth05Pct: assertDecimalStr("480000"),
      obi05Pct: assertDecimalStr("12.4"),
      bidDepth20Pct: assertDecimalStr("2000000"),
      askDepth20Pct: assertDecimalStr("1900000"),
      obi20Pct: assertDecimalStr("8.1"),
      wallBandPct: assertDecimalStr("2"),
      bidWallPrice: assertDecimalStr("68500"),
      bidWallNotional: assertDecimalStr("1500000"),
      askWallPrice: assertDecimalStr("70000"),
      askWallNotional: assertDecimalStr("1800000"),
    },
    recentLiquidations: [],
    microstructureCoverage: null,
    pinnedCollectors: [],
    feedStatuses: [],
    downloadJobs: [],
    localDatasets: [],
    viewingCacheStats: null,
    overlays: [],
    filteredOverlays: [],
    activeSources: ["HUMAN", "DETERMINISTIC", "AGENT", "CO_PILOT"],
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
    triggerLatchingStop: vi.fn(async () => {}),
    releaseLatchingStop: vi.fn(async () => {}),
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
      TALARIA_SIDE_PANEL_IDS.drafts,
      TALARIA_SIDE_PANEL_IDS.research,
      TALARIA_SIDE_PANEL_IDS.microstructure,
    ]);
    for (const panel of registeredPanels) {
      expect(panel.resizable).toBe(true);
      expect(panel.overlay).toBe(true);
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
    expect(screen.getByTestId("panel-orderbook-inspector").textContent).toContain("69199 / 69201");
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
    const triggerLatchingStop = vi.fn(async () => {});
    const releaseLatchingStop = vi.fn(async () => {});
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

    // 3. Latching Stop toggle (trigger -> release)
    const stopAct = topbarList.find((a) => a.id === TALARIA_ACTION_IDS.latchingStop)!;
    expect(stopAct).toBeDefined();
    await act(async () => {
      stopAct.run(ctx);
    });
    expect(triggerLatchingStop).toHaveBeenCalledTimes(1);

    systemMode = "LATCHED_STOP";
    rerender(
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

    await act(async () => {
      stopAct.run(ctx);
    });
    expect(releaseLatchingStop).toHaveBeenCalledTimes(1);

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

  it("overrides Vela `indicators` slot with unified 4-tab `/` dialog, cross-tab search, bilingual labels, and strict native vs Gateway routing", async () => {
    const spy = createChromeIntegratedWorkspace();
    const togglePlugin = vi.fn(async () => {});

    render(
      <WorkbenchContext.Provider
        value={makeWorkbenchContextValue({
          locale: "zh-CN",
          togglePlugin,
        })}
      >
        <VelaWorkbenchHost
          gatewayClient={makeFakeGatewayClient()}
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

    // Tab 1: Classic Studies (badge `看盘`, excludes talaria.core.*)
    await waitFor(() => {
      expect(within(dialog).getByTestId("talaria-classic-row-ema")).toBeTruthy();
    });
    expect(within(dialog).queryByTestId("talaria-classic-row-talaria.core.structure.fvg")).toBeNull();
    expect(within(dialog).getByTestId("talaria-classic-row-ema").textContent).toContain("看盘");

    // Clicking Classic Study routes strictly to ctx.addNativeIndicator (not Gateway)
    fireEvent.click(within(dialog).getByTestId("talaria-add-native-ema"));
    expect(spy.addNativeIndicator).toHaveBeenCalledWith("ema");
    expect(togglePlugin).not.toHaveBeenCalled();

    // Tab 2: Perp Microstructure (badge `Core`, routes to Gateway)
    fireEvent.click(within(dialog).getByTestId("talaria-indicator-tab-microstructure"));
    const microRow = within(dialog).getByTestId("talaria-core-row-indicator.orderflow-cvd");
    expect(microRow.textContent).toContain("Core");
    await act(async () => {
      fireEvent.click(within(dialog).getByTestId("talaria-toggle-core-indicator.orderflow-cvd"));
    });
    expect(togglePlugin).toHaveBeenCalledWith("indicator.orderflow-cvd", true, {});

    // Tab 3: Market Structure (badge `Core`, routes to Gateway + param edit)
    fireEvent.click(within(dialog).getByTestId("talaria-indicator-tab-structure"));
    expect(within(dialog).getByTestId("talaria-core-row-structure.fvg").textContent).toContain("Core");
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

    // Tab 4: Trading Signals (long name + Core badge)
    fireEvent.click(within(dialog).getByTestId("talaria-indicator-tab-signal"));
    const sigRow = within(dialog).getByTestId("talaria-core-row-signal.bos-pullback");
    expect(sigRow.textContent).toContain("Core");

    // Cross-tab search: while on Tab 4, searching "EMA" finds Tab 1's Classic study AND searching "FVG" finds Tab 3's Structure plugin
    const searchInput = within(dialog).getByTestId("talaria-indicator-search") as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "FVG" } });
    expect(within(dialog).getByTestId("talaria-core-row-structure.fvg")).toBeTruthy();

    fireEvent.change(searchInput, { target: { value: "Exponential" } });
    expect(within(dialog).getByTestId("talaria-classic-row-ema")).toBeTruthy();

    // Empty search result handling
    fireEvent.change(searchInput, { target: { value: "nonexistent-indicator-xyz" } });
    expect(within(dialog).getByTestId("talaria-indicators-empty")).toBeTruthy();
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
      liquidations: [],
      orderBookSummaries: [],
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
    const connectAct = topbarList.find((a) => a.id === TALARIA_ACTION_IDS.externalAiConnect);
    expect(connectAct).toBeDefined();

    const trigger = screen.getByTestId("external-ai-connect-trigger");
    await waitFor(() => {
      expect(trigger.getAttribute("data-agent-status")).toBe("online");
    });

    await act(async () => {
      connectAct!.run(ctx);
    });
    await waitFor(() => {
      expect(screen.getByTestId("external-ai-connect-dialog")).toBeTruthy();
      expect(screen.getByTestId("external-ai-mcp-url").textContent).toBe(
        "http://127.0.0.1:47821/mcp",
      );
    });
  });
});
