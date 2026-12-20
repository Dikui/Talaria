// @vitest-environment jsdom
/**
 * Tests for Ticket 07: Collaboration right-hand side panel (on-demand).
 * Covers:
 * - Panel registration (TALARIA_SIDE_PANEL_IDS.collab, order 70, width 340, minWidth 280, overlay false)
 * - Bilingual titles & sidebar badge syncing
 * - Three tabs: Wakeups, External AI, Webhook
 * - Wakeup record actions (view conclusion, inspect snapshot, archive/complete)
 * - External AI MCP/WS counts & connect modal trigger
 * - Webhook config validation, save, and error feedback
 * - No alerts, audit log, or HUMAN/SCRIPT/AI source filter inside panel
 * - Composer / summary popovers link to collab panel without inline history/webhook drawers
 * - Sending a wakeup only updates sidebar badge and does NOT auto-open collab panel
 * - Switching side panels preserves unsent wakeup draft
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { sidePanels, widgetAttachments, type WidgetContext } from "@talaria/vela/plugin";
import type { VelaWorkspaceOptions } from "@talaria/vela/workspace";
import {
  assertDecimalStr,
  type AnalysisConclusion,
  type BarRecord,
  type Instrument,
  type SetWebhookConfigInput,
  type TriggerWakeupInput,
  type VenueDescriptor,
  type WakeupEvent,
  type WakeupFocusState,
  type WebhookState,
} from "@talaria/types";
import {
  TALARIA_SIDE_PANEL_IDS,
  ensureTalariaWorkspaceChromeRegistered,
  getTalariaSidePanelTitle,
  openTalariaSidePanel,
} from "../src/chart/vela-workspace-chrome.js";
import {
  CollabSidePanel,
  type CollabPanelTab,
} from "../src/renderer/components/CollabSidePanel.js";
import {
  VelaWorkbenchHost,
  type VelaWorkspaceLike,
} from "../src/renderer/components/VelaWorkbenchHost.js";
import {
  WorkbenchContext,
  type WorkbenchContextValue,
} from "../src/renderer/context/WorkbenchContext.js";
import type {
  ExternalAgentActivitySummary,
  TalariaGatewayClient,
} from "../src/renderer/lib/gateway-client.js";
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
  vi.restoreAllMocks();
});

const BASE_TS = 1_700_000_000_000;

function makeWakeup(overrides: Partial<WakeupEvent> = {}): WakeupEvent {
  return {
    wakeupId: "wk-1",
    seq: 1,
    source: "HUMAN",
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: "1h",
    snapshotId: "snap-wk-1",
    cutoffTs: BASE_TS,
    analysisMode: "BACKTEST",
    anchor: {
      kind: "single_bar",
      startTs: BASE_TS,
      endTs: BASE_TS,
      barCount: 1,
      price: assertDecimalStr("95100.0"),
      label: "Bar @ 95100.0",
    },
    note: "确认假跌破收回",
    status: "WAITING_AGENT",
    createdTs: BASE_TS,
    updatedTs: BASE_TS,
    ...overrides,
  };
}

function makeGatewayStub(overrides: Partial<TalariaGatewayClient> = {}): TalariaGatewayClient {
  return {
    getConnectionInfo: () => ({ baseUrl: "http://127.0.0.1:47821", wsUrl: "ws://127.0.0.1:47821/ws", token: "tok" }),
    listVenues: async () => [],
    discoverVenueInstruments: async () => [],
    selectVenueInstrument: async () => {
      throw new Error("not implemented");
    },
    listInstruments: async () => [],
    queryBars: async () => ({ bars: [], nextBeforeTs: null, hasMore: false }),
    ...overrides,
  } as unknown as TalariaGatewayClient;
}

describe("Collaboration side panel (Ticket 07)", () => {
  // Slice 1: Side panel registration contract
  it("registers talaria.panel.collab with order 70, width 340, minWidth 280, overlay false, and bilingual titles", () => {
    ensureTalariaWorkspaceChromeRegistered();
    const collabId = (TALARIA_SIDE_PANEL_IDS as Record<string, string>).collab;
    expect(collabId).toBe("talaria.panel.collab");

    const collabPanel = sidePanels().find((p) => p.id === "talaria.panel.collab");
    expect(collabPanel).toBeDefined();
    expect(collabPanel?.order).toBe(70);
    expect(collabPanel?.width).toBe(340);
    expect(collabPanel?.minWidth).toBe(280);
    expect(collabPanel?.overlay).toBe(false);
    expect(collabPanel?.resizable).toBe(true);
    expect(collabPanel?.maximizable).toBe(true);

    expect(getTalariaSidePanelTitle("talaria.panel.collab", "zh-CN")).toBe("协同");
    expect(getTalariaSidePanelTitle("talaria.panel.collab", "en")).toBe("Collaboration");
  });

  // Slice 2: CollabSidePanel three tabs, actions, external AI MCP/WS, webhook save, no excluded controls
  it("switches across wakeups, external-ai, and webhook tabs and excludes alerts, audit, and source filters", () => {
    const activity: ExternalAgentActivitySummary = {
      status: "online",
      activeMcpClients: 5,
      activeWsClients: 2,
      activeClientCount: 7,
      latestActiveTs: BASE_TS + 60_000,
      latestActor: "Antigravity",
      clients: [],
    };
    const onOpenConnectModal = vi.fn();
    const onViewConclusion = vi.fn();
    const onInspectSnapshot = vi.fn(async () => {});
    const onMarkCompleted = vi.fn(async () => {});

    const wakeups: WakeupEvent[] = [
      makeWakeup({
        wakeupId: "wk-open",
        source: "HUMAN",
        status: "WAITING_AGENT",
        note: "核查假跌破收回",
      }),
      makeWakeup({
        wakeupId: "wk-done",
        source: "SCRIPT",
        status: "COMPLETED",
        snapshotId: "snap-wk-done",
        conclusionId: "conc-42",
        resultSummary: undefined,
        anchor: {
          kind: "single_bar",
          startTs: BASE_TS,
          endTs: BASE_TS,
          label: "Alert: BOS Bullish",
        },
        note: "突破确认",
      }),
    ];
    const conclusions: AnalysisConclusion[] = [
      {
        conclusionId: "conc-42",
        analysisId: "ana-42",
        source: "AI",
        principal: "EXTERNAL_AGENT",
        actorId: "external_agent",
        reportedActor: "Antigravity",
        scopeKind: "single_instrument",
        verdict: "bullish",
        analysisMode: "LIVE",
        instrumentIds: ["BINANCE:BTC-USDT-PERP"],
        timeframes: ["1h"],
        title: "回踩确认",
        summary: "回踩支撑有效，维持多头观察",
        keyFindings: ["支撑位企稳"],
        rationale: "量价背离收敛",
        evidenceRefs: ["snap-wk-done"],
        snapshotIds: ["snap-wk-done"],
        wakeupId: "wk-done",
        createdTs: BASE_TS + 120_000,
      },
    ];

    function StatefulCollab() {
      const [tab, setTab] = useState<CollabPanelTab>("wakeups");
      return (
        <CollabSidePanel
          locale="zh-CN"
          activeTab={tab}
          onTabChange={setTab}
          gatewayClient={makeGatewayStub()}
          wakeups={wakeups}
          activeWakeup={wakeups[0] ?? null}
          conclusions={conclusions}
          externalAgentActivity={activity}
          onOpenConnectModal={onOpenConnectModal}
          onViewConclusion={onViewConclusion}
          onInspectSnapshot={onInspectSnapshot}
          onMarkCompleted={onMarkCompleted}
        />
      );
    }

    render(<StatefulCollab />);

    const panel = screen.getByTestId("collab-side-panel");
    // Only 3 tabs: wakeups, external-ai, webhook
    const tabs = within(panel).getAllByRole("tab");
    expect(tabs).toHaveLength(3);
    expect(tabs.map((el) => el.getAttribute("data-testid"))).toEqual([
      "collab-tab-wakeups",
      "collab-tab-external-ai",
      "collab-tab-webhook",
    ]);

    // Excludes alerts, audit, and source filter controls
    expect(within(panel).queryByTestId("collab-tab-alerts")).toBeNull();
    expect(within(panel).queryByTestId("collab-tab-audit")).toBeNull();
    expect(within(panel).queryByTestId("source-filter-bar")).toBeNull();
    expect(within(panel).queryByTestId("alerts-audit-panel")).toBeNull();
    expect(panel.textContent).not.toContain("来源筛选");

    // Wakeups tab displays lifecycle, source, anchor, intent, conclusion summary, and actions
    const openItem = within(panel).getByTestId("wakeup-item-wk-open");
    expect(openItem.textContent).toContain("等待 AI 读取");
    expect(openItem.textContent).toContain("人工");
    expect(openItem.textContent).toContain("Bar @ 95100.0");
    expect(openItem.textContent).toContain("核查假跌破收回");

    const doneItem = within(panel).getByTestId("wakeup-item-wk-done");
    expect(doneItem.textContent).toContain("已完成");
    expect(doneItem.textContent).toContain("脚本");
    expect(doneItem.textContent).toContain("回踩支撑有效，维持多头观察");

    fireEvent.click(within(doneItem).getByTestId("wakeup-view-conclusion-btn-wk-done"));
    expect(onViewConclusion).toHaveBeenCalledWith("conc-42");

    fireEvent.click(within(doneItem).getByRole("button", { name: "查快照" }));
    expect(onInspectSnapshot).toHaveBeenCalledWith("snap-wk-done");

    fireEvent.click(within(openItem).getByTestId("wakeup-complete-btn-wk-open"));
    expect(onMarkCompleted).toHaveBeenCalledWith("wk-open");

    // Switch to External AI tab -> separate MCP & WS counts + connect modal entry
    fireEvent.click(within(panel).getByTestId("collab-tab-external-ai"));
    expect(within(panel).getByTestId("collab-external-ai-status").getAttribute("data-status")).toBe("online");
    expect(within(panel).getByTestId("collab-external-ai-total-count").textContent).toBe("7");
    expect(within(panel).getByTestId("collab-external-ai-mcp-count").textContent).toBe("5");
    expect(within(panel).getByTestId("collab-external-ai-ws-count").textContent).toBe("2");
    fireEvent.click(within(panel).getByTestId("collab-open-external-ai-modal-btn"));
    expect(onOpenConnectModal).toHaveBeenCalledTimes(1);

    // Switch to Webhook tab
    fireEvent.click(within(panel).getByTestId("collab-tab-webhook"));
    expect(within(panel).getByTestId("webhook-config-section")).toBeTruthy();
  });

  it("saves Webhook config and surfaces validation and save error feedback inside the collab panel", async () => {
    const saved: SetWebhookConfigInput[] = [];
    let shouldFail = false;
    const onSaveWebhookConfig = vi.fn(async (input: SetWebhookConfigInput): Promise<WebhookState> => {
      if (shouldFail) {
        throw new Error("Webhook endpoint rejected");
      }
      saved.push(input);
      return {
        config: {
          enabled: input.enabled,
          targetUrl: input.targetUrl,
          updatedTs: BASE_TS,
        },
        deliveries: [],
      };
    });

    render(
      <CollabSidePanel
        locale="en"
        activeTab="webhook"
        onTabChange={() => {}}
        gatewayClient={makeGatewayStub()}
        wakeups={[]}
        activeWakeup={null}
        webhookState={{
          config: { enabled: false, targetUrl: "", updatedTs: BASE_TS },
          deliveries: [],
        }}
        onSaveWebhookConfig={onSaveWebhookConfig}
      />,
    );

    // Empty URL validation error
    fireEvent.click(screen.getByTestId("webhook-enabled-toggle"));
    fireEvent.click(screen.getByTestId("webhook-save-btn"));
    expect(screen.getByTestId("webhook-error")).toBeTruthy();

    // Valid URL saves
    fireEvent.change(screen.getByTestId("webhook-url-input"), {
      target: { value: "http://127.0.0.1:8787/hook" },
    });
    fireEvent.click(screen.getByTestId("webhook-save-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("webhook-saved-notice")).toBeTruthy();
    });
    expect(saved).toEqual([{ enabled: true, targetUrl: "http://127.0.0.1:8787/hook" }]);

    // Save error feedback surfaced
    shouldFail = true;
    fireEvent.change(screen.getByTestId("webhook-url-input"), {
      target: { value: "http://127.0.0.1:8787/fail" },
    });
    fireEvent.click(screen.getByTestId("webhook-save-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("webhook-error").textContent).toContain("Webhook endpoint rejected");
    });
  });

  // Slice 3: VelaWorkbenchHost integration (open/close/exclusive, popover links, badge without auto-open, draft preserved)
  it("opens and closes collab panel exclusively, navigates from composer/summary popovers, badges on send without auto-open, and preserves unsent draft", async () => {
    const venues: VenueDescriptor[] = [
      {
        venue: "binance",
        displayName: "Binance",
        shortName: "Binance",
        category: "crypto",
        supportedContractTypes: ["perpetual"],
        status: "ACTIVE",
      },
    ];
    const instruments: Instrument[] = [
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
    const bars: BarRecord[] = [0, 1, 2].map((i) => ({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      tsEvent: BASE_TS + i * 3_600_000,
      tsAvailable: BASE_TS + (i + 1) * 3_600_000,
      open: assertDecimalStr("95000"),
      high: assertDecimalStr("95200"),
      low: assertDecimalStr("94800"),
      close: assertDecimalStr("95100"),
      volume: assertDecimalStr("10"),
      isClosed: true,
    }));

    const badges = new Map<string, string | number | null>();
    let openPanelId: string | null = null;
    const togglePanelCalls: Array<{ id: string; open?: boolean }> = [];
    const clickListeners = new Set<(e: { time: number | null; paneKind?: string | null }) => void>();
    let latestRoot: HTMLElement | null = null;

    const createWorkspace = (container: HTMLElement, options: VelaWorkspaceOptions): VelaWorkspaceLike => {
      ensureTalariaWorkspaceChromeRegistered();
      const root = document.createElement("div");
      root.className = "vela-workspace";
      latestRoot = root;
      const cellHost = document.createElement("div");
      cellHost.className = "vela-cell-host";
      root.appendChild(cellHost);
      const panelsHost = document.createElement("div");
      panelsHost.className = "vela-panels-host";
      root.appendChild(panelsHost);
      container.appendChild(root);

      const chart = {
        on: vi.fn(() => () => {}),
        bars: () =>
          bars.map((b) => ({
            time: b.tsEvent,
            open: Number(b.open),
            high: Number(b.high),
            low: Number(b.low),
            close: Number(b.close),
            volume: Number(b.volume),
          })),
        setMarket: vi.fn(async () => {}),
        setVisibleRange: vi.fn(),
        ready: vi.fn(async () => {}),
        data: { registerProvider: vi.fn() },
        renderer: {
          supports: vi.fn(() => true),
          set: vi.fn(),
          getVisibleRange: () => ({ from: BASE_TS, to: BASE_TS + 2 * 3_600_000 }),
          onClick: (cb: (e: { time: number | null; paneKind?: string | null }) => void) => {
            clickListeners.add(cb);
            return () => clickListeners.delete(cb);
          },
          onCrosshairMove: () => () => {},
        },
      };

      const ctx: WidgetContext = {
        host: root,
        chart: chart as unknown as WidgetContext["chart"],
        symbol: "BINANCE:BTC-USDT-PERP",
        timeframe: "60",
        priceStyle: "candles",
        setSymbol: vi.fn(),
        setTimeframe: vi.fn(),
        setPriceStyle: vi.fn(),
        openSymbolSearch: vi.fn(),
        addIndicator: vi.fn(),
        addNativeIndicator: vi.fn(),
        toast: vi.fn(),
        dockStrip: (el) => {
          root.appendChild(el);
          const undock = (() => {
            el.remove();
          }) as ReturnType<WidgetContext["dockStrip"]>;
          undock.cover = vi.fn();
          return undock;
        },
        dockEdge: () => () => {},
        i18n: {
          locale: options.locale ?? "zh-Hans",
          direction: "ltr",
          t: (m) => (typeof m === "string" ? m : m.defaultMessage),
          format: {} as WidgetContext["i18n"]["format"],
        } as WidgetContext["i18n"],
        togglePanel: (id: string, open?: boolean) => {
          togglePanelCalls.push({ id, open });
          const shouldOpen = open === undefined ? openPanelId !== id : open;
          openPanelId = shouldOpen ? id : openPanelId === id ? null : openPanelId;
        },
        stateChanged: vi.fn(),
        topbar: { isVisible: () => true, setVisible: vi.fn() },
        panels: {
          list: () => [],
          openId: () => openPanelId,
          isMaximized: () => false,
          onDidChange: () => () => {},
        },
        sidebar: {
          enabled: Boolean(options.sidebar),
          setBadge: (id, badge) => {
            badges.set(id, badge);
          },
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
          close: vi.fn(() => ctx.togglePanel(panel.id, false)),
        });
        if (handle?.destroy) panelDisposers.push(() => handle.destroy?.());
      }

      const topbar = document.createElement("div");
      topbar.className = "vela-widget-topbar";
      const leftHost = document.createElement("span");
      leftHost.className = "vela-widget-actions-left";
      const rightHost = document.createElement("span");
      rightHost.className = "vela-widget-actions";
      topbar.append(leftHost, rightHost);
      root.prepend(topbar);

      const attDisposers: Array<() => void> = [];
      for (const att of widgetAttachments()) {
        if (!att.id.startsWith("talaria.")) continue;
        attDisposers.push(att.mount(ctx));
      }

      const cell = {
        id: "c1",
        symbol: "BINANCE:BTC-USDT-PERP",
        timeframe: "60",
        host: cellHost,
        chart,
      };
      return {
        root,
        replay: {
          start: vi.fn(async () => {}),
          step: vi.fn(() => false),
          stepUpdate: vi.fn(() => false),
          play: vi.fn(),
          pause: vi.fn(),
          stop: vi.fn(),
          state: { active: false, playing: false, cursorTime: null, remaining: 0, nextTime: null, intervalMs: 1000 },
          bounds: null,
          on: vi.fn(() => () => {}),
        } as unknown as VelaWorkspaceLike["replay"],
        cells: () => [cell as unknown as ReturnType<VelaWorkspaceLike["cells"]>[number]],
        active: cell as unknown as VelaWorkspaceLike["active"],
        chart: chart as unknown as VelaWorkspaceLike["chart"],
        setTheme: vi.fn(),
        setLocale: vi.fn(),
        setLayout: vi.fn(),
        on: vi.fn(() => () => {}) as unknown as VelaWorkspaceLike["on"],
        getState: vi.fn(() => ({ version: 1 as const, layout: "1", charts: [] })),
        applyState: vi.fn(),
        toast: vi.fn(),
        destroy: vi.fn(() => {
          for (const d of attDisposers) d();
          for (const d of panelDisposers) d();
          topbar.remove();
        }),
      };
    };

    const gatewayClient = makeGatewayStub({
      queryBars: async (instrumentId, timeframe, cutoffTs = BASE_TS) => ({
        instrument: instruments[0] ?? {
          instrumentId,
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
        timeframe,
        cutoffTs,
        bars,
        derivatives: [],
      }),
    });

    function StatefulHost() {
      const [wakeups, setWakeups] = useState<WakeupEvent[]>([]);
      const [focus, setFocus] = useState<WakeupFocusState>({
        status: "IDLE",
        activeWakeup: null,
        waitingCount: 0,
      });

      const ctxValue = {
        locale: "zh-CN",
        theme: "dark",
        messages: getWorkbenchMessages("zh-CN"),
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        venues,
        instruments,
        bars,
        plugins: [],
        overlays: [],
        filteredOverlays: [],
        briefings: [],
        drafts: [],
        alerts: [],
        triggers: [],
        snapshots: [],
        audits: [],
        seriesByPlugin: {},
        seriesMetaByPlugin: {},
        latestDerivatives: {},
        pinnedCollectors: [],
        feedStatuses: [],
        downloadJobs: [],
        localDatasets: [],
        viewingCacheStats: null,
        inspectedSnapshot: null,
        activeSources: ["HUMAN", "SCRIPT", "AI"],
        activeKindGroups: ["KEY_LEVEL", "MARKET_STRUCTURE", "TRENDLINE", "CHANNEL", "ANNOTATION", "DRAWING"],
        systemMode: "ANALYSIS_ONLY",
        loading: false,
        wsStatus: "connected",
        externalAgentActivity: {
          status: "online",
          activeMcpClients: 2,
          activeWsClients: 1,
          activeClientCount: 3,
          latestActiveTs: BASE_TS,
          latestActor: "Antigravity",
          clients: [],
        },
        wakeupFocus: focus,
        recentWakeups: wakeups,
        webhookState: {
          config: { enabled: false, targetUrl: "", updatedTs: BASE_TS },
          deliveries: [],
        },
        triggerWakeup: async (input: TriggerWakeupInput) => {
          const created = makeWakeup({
            wakeupId: "wk-sent-1",
            instrumentId: input.instrumentId,
            timeframe: input.timeframe,
            analysisMode: input.analysisMode,
            note: input.note,
            anchor: input.anchor,
          });
          setWakeups((prev) => [created, ...prev]);
          setFocus({ status: "WAITING_AGENT", activeWakeup: created, waitingCount: 1 });
          return { wakeup: created, webhookQueued: false };
        },
        clearActiveWakeupFocus: async () => {
          setFocus({ status: "IDLE", activeWakeup: null, waitingCount: 0 });
        },
        toggleSourceFilter: vi.fn(),
        inspectSnapshot: vi.fn(async () => {}),
      } as unknown as WorkbenchContextValue;

      return (
        <WorkbenchContext.Provider value={ctxValue}>
          <VelaWorkbenchHost
            gatewayClient={gatewayClient}
            venues={venues}
            instruments={instruments}
            theme="dark"
            locale="zh-CN"
            canMountWorkspace={() => true}
            createWorkspace={createWorkspace}
          />
        </WorkbenchContext.Provider>
      );
    }

    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn(async () => {}) },
      configurable: true,
    });

    render(<StatefulHost />);

    // Open composer -> verify inline history drawer & webhook form are gone, links exist
    fireEvent.click(screen.getByTestId("wakeup-composer-trigger"));
    expect(screen.queryByTestId("wakeup-history-panel")).toBeTruthy(); // NOTE: mounted inside collab portal
    const composer = screen.getByTestId("wakeup-composer-popover");
    expect(within(composer).queryByTestId("wakeup-history-panel")).toBeNull();
    expect(within(composer).queryByTestId("webhook-config-section")).toBeNull();
    expect(within(composer).getByTestId("wakeup-webhook-btn")).toBeTruthy();
    expect(within(composer).getByTestId("wakeup-open-collab-btn")).toBeTruthy();

    // Clicking Webhook link inside composer opens collab panel on Webhook tab and keeps panel open
    fireEvent.click(within(composer).getByTestId("wakeup-webhook-btn"));
    expect(openPanelId).toBe(TALARIA_SIDE_PANEL_IDS.collab);
    expect(screen.getByTestId("collab-tab-webhook").getAttribute("aria-selected")).toBe("true");

    // Close collab panel and verify mutually exclusive switch
    expect(openTalariaSidePanel(latestRoot!, TALARIA_SIDE_PANEL_IDS.collab, false)).toBe(true);
    expect(openPanelId).toBeNull();

    // Toolbar summary popover links to collab panel (wakeups tab)
    fireEvent.click(screen.getByTestId("wakeup-summary-toggle"));
    const summaryPop = await screen.findByTestId("wakeup-summary-popover");
    fireEvent.click(within(summaryPop).getByTestId("wakeup-summary-open-collab"));
    expect(openPanelId).toBe(TALARIA_SIDE_PANEL_IDS.collab);
    expect(screen.getByTestId("collab-tab-wakeups").getAttribute("aria-selected")).toBe("true");

    // Close collab panel, type unsent draft, pick bar, switch side panels -> draft is preserved
    openTalariaSidePanel(latestRoot!, TALARIA_SIDE_PANEL_IDS.collab, false);
    fireEvent.click(screen.getByTestId("wakeup-composer-trigger"));
    fireEvent.click(screen.getByTestId("wakeup-pick-start-btn"));
    act(() => {
      for (const cb of clickListeners) cb({ time: BASE_TS, paneKind: "price" });
    });
    fireEvent.click(screen.getByTestId("wakeup-pick-done-btn"));
    fireEvent.click(screen.getByTestId("wakeup-mode-backtest"));
    fireEvent.change(screen.getByTestId("wakeup-note-input"), {
      target: { value: "保留的未发送草稿" },
    });

    // Switch to drafts panel, then back to collab panel -> draft remains intact
    openTalariaSidePanel(latestRoot!, TALARIA_SIDE_PANEL_IDS.drafts, true);
    expect(openPanelId).toBe(TALARIA_SIDE_PANEL_IDS.drafts);
    openTalariaSidePanel(latestRoot!, TALARIA_SIDE_PANEL_IDS.collab, true);
    expect(openPanelId).toBe(TALARIA_SIDE_PANEL_IDS.collab);
    expect((screen.getByTestId("wakeup-note-input") as HTMLTextAreaElement).value).toBe("保留的未发送草稿");
    expect(screen.getByTestId("wakeup-mode-backtest").getAttribute("aria-pressed")).toBe("true");

    // Close collab panel, then send wakeup -> collab panel does NOT auto-open, badge updates to 1
    openTalariaSidePanel(latestRoot!, TALARIA_SIDE_PANEL_IDS.collab, false);
    expect(openPanelId).toBeNull();
    togglePanelCalls.length = 0;

    await act(async () => {
      fireEvent.click(screen.getByTestId("wakeup-trigger-btn"));
    });

    expect(openPanelId).toBeNull();
    expect(togglePanelCalls.some((c) => c.id === TALARIA_SIDE_PANEL_IDS.collab && c.open !== false)).toBe(false);
    expect(badges.get(TALARIA_SIDE_PANEL_IDS.collab)).toBe(1);
  });
});
