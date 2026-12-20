// @vitest-environment jsdom
/**
 * Tests for Ticket 04: Workbench Chart Selection Trigger, Wake AI,
 * LIVE vs BACKTEST snapshot cutoff, clipboard anchor, offline fallback guidance,
 * Webhook config/toggle, and 1440px/390px, light/dark, zh-CN/en, long notes, empty focus.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { sidePanels } from "@talaria/vela/plugin";
import { widgetActions } from "@talaria/vela/plugin";
import { ensureTalariaWorkspaceChromeRegistered } from "../src/chart/vela-workspace-chrome.js";
import { mountFakeVelaTopbar } from "./helpers/fake-vela-topbar.js";
import type { VelaWorkspaceOptions } from "@talaria/vela/workspace";
import {
  assertDecimalStr,
  type BarRecord,
  type ChartOverlay,
  type EvidenceSnapshot,
  type Instrument,
  type SetWebhookConfigInput,
  type SubAccountConfig,
  type TriggerWakeupInput,
  type VenueDescriptor,
  type WakeupEvent,
  type WakeupFocusState,
  type WebhookState,
} from "@talaria/types";
import { TALARIA_ACTION_IDS } from "../src/chart/vela-workspace-chrome.js";
import { VelaWorkbenchHost, type VelaWorkspaceLike } from "../src/renderer/components/VelaWorkbenchHost.js";
import { ExternalAiConnectModal } from "../src/renderer/components/ExternalAiConnectModal.js";
import {
  ActiveWakeupBanner,
  buildWakeupClipboardPacket,
} from "../src/renderer/components/WakeupComposer.js";
import { WorkbenchContext, type WorkbenchContextValue } from "../src/renderer/context/WorkbenchContext.js";
import { formatLocalMinuteLabel } from "../src/renderer/lib/format.js";
import type { TalariaGatewayClient } from "../src/renderer/lib/gateway-client.js";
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

const BASE_TS = 1_700_000_000_000;
const STEP_MS = 3_600_000;
const SAMPLE_BARS: readonly BarRecord[] = [0, 1, 2, 3, 4].map((i) => ({
  instrumentId: "BINANCE:BTC-USDT-PERP",
  timeframe: "1h",
  tsEvent: BASE_TS + i * STEP_MS,
  tsAvailable: BASE_TS + (i + 1) * STEP_MS,
  open: assertDecimalStr(String(95000 + i * 100)),
  high: assertDecimalStr(String(95080 + i * 100)),
  low: assertDecimalStr(String(94920 + i * 100)),
  close: assertDecimalStr(String(95050 + i * 100)),
  volume: assertDecimalStr("20.0"),
  isClosed: true,
}));

function makeChartInteractiveWorkspace(overlays: readonly ChartOverlay[]) {
  const chartClickListeners = new Set<(e: { time: number | null; paneKind?: string | null }) => void>();
  const chartCrosshairListeners = new Set<(e: { time: number | null }) => void>();
  const chartEventListeners = new Map<string, Set<(payload?: unknown) => void>>();
  const rendererSet = vi.fn();
  const drawingSelectionListeners = new Set<(payload: { ids: string[] }) => void>();
  let activeCellRef: { symbol: string; timeframe: string; id: string } | null = null;
  const wsListeners = new Map<string, Set<(payload?: unknown) => void>>();

  const serializedDrawings = overlays.map((ov, idx) => ({
    id: `draw-${idx + 1}`,
    type: "hline",
    paneId: "price",
    anchors: [{ time: BASE_TS, price: 95200 }],
    style: {},
    text: { value: ov.title },
  }));

  const createWorkspace = vi.fn(
    (container: HTMLElement, options: VelaWorkspaceOptions): VelaWorkspaceLike => {
      const root = document.createElement("div");
      root.className = "vela-workspace";
      const cellHost = document.createElement("div");
      cellHost.className = "vela-cell-host";
      Object.defineProperty(cellHost, "getBoundingClientRect", {
        value: () => ({ left: 0, top: 0, width: 500, height: 300, right: 500, bottom: 300 }),
      });
      root.appendChild(cellHost);
      container.appendChild(root);

      const chart = {
        on: vi.fn((event: string, cb: (payload?: unknown) => void) => {
          if (event === "drawing:selected") {
            drawingSelectionListeners.add(cb as (payload: { ids: string[] }) => void);
          }
          let set = chartEventListeners.get(event);
          if (!set) {
            set = new Set();
            chartEventListeners.set(event, set);
          }
          set.add(cb);
          return () => {
            set.delete(cb);
            if (event === "drawing:selected") {
              drawingSelectionListeners.delete(cb as (payload: { ids: string[] }) => void);
            }
          };
        }),
        bars: () =>
          SAMPLE_BARS.map((b) => ({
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
          set: rendererSet,
          getVisibleRange: () => ({ from: BASE_TS, to: BASE_TS + 4 * STEP_MS }),
          onClick: (cb: (e: { time: number | null; paneKind?: string | null }) => void) => {
            chartClickListeners.add(cb);
            return () => chartClickListeners.delete(cb);
          },
          onCrosshairMove: (cb: (e: { time: number | null }) => void) => {
            chartCrosshairListeners.add(cb);
            return () => chartCrosshairListeners.delete(cb);
          },
        },
        drawings: {
          supported: true,
          all: () => serializedDrawings,
          add: vi.fn((_type: string, _opts: unknown) => serializedDrawings[0] ?? null),
          update: vi.fn(),
          remove: vi.fn(),
          select: vi.fn(),
          setSelection: vi.fn(),
          getTool: () => null,
          setTool: vi.fn(),
          getMode: () => null,
          setMode: vi.fn(),
          getSnapMode: () => "off",
          setSnapMode: vi.fn(),
          getStayMode: () => false,
          setStayMode: vi.fn(),
          canUndo: () => false,
          canRedo: () => false,
          undo: vi.fn(),
          redo: vi.fn(),
          fromJSON: vi.fn(),
          toJSON: () => ({ version: 1, drawings: serializedDrawings }),
        },
      };

      const cell = {
        id: "c1",
        symbol: options.cells?.c1?.symbol ?? "BINANCE:BTC-USDT-PERP",
        timeframe: options.cells?.c1?.timeframe ?? "60",
        host: cellHost,
        chart,
      };
      activeCellRef = cell;
      ensureTalariaWorkspaceChromeRegistered();
      const panelsHost = document.createElement("div");
      panelsHost.className = "vela-panels-host";
      root.appendChild(panelsHost);
      const cleanupTopbar = mountFakeVelaTopbar(root, chart);
      const panelDisposers: Array<() => void> = [];
      for (const panel of sidePanels()) {
        if (!panel.id.startsWith("talaria.")) continue;
        const body = document.createElement("div");
        body.dataset.panelId = panel.id;
        panelsHost.appendChild(body);
        const handle = panel.mount(
          {
            host: root,
            chart: chart as never,
            togglePanel: vi.fn(),
            toast: vi.fn(),
            openMenu: vi.fn(),
            refreshActions: vi.fn(),
            stateChanged: vi.fn(),
            topbar: { isVisible: () => true, setVisible: vi.fn() },
            panels: { list: () => [], openId: () => null, isMaximized: () => false, onDidChange: () => () => {} },
            sidebar: { enabled: true, setBadge: vi.fn(), refresh: vi.fn(), isVisible: () => true, setVisible: vi.fn() },
            fullscreen: { isOn: () => false, set: vi.fn(), onDidChange: () => () => {} },
          } as never,
          body,
          {
            slot: document.createElement("div"),
            setTitle: vi.fn(),
            maximized: false,
            setMaximized: vi.fn(),
            close: vi.fn(),
          },
        );
        if (handle?.destroy) panelDisposers.push(() => handle.destroy?.());
      }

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
        on: vi.fn((event: string, cb: (payload?: unknown) => void) => {
          let set = wsListeners.get(event);
          if (!set) {
            set = new Set();
            wsListeners.set(event, set);
          }
          set.add(cb);
          return () => set.delete(cb);
        }) as unknown as VelaWorkspaceLike["on"],
        getState: vi.fn(() => ({ version: 1 as const, layout: "1", charts: [] })),
        applyState: vi.fn(),
        toast: vi.fn(),
        destroy: vi.fn(() => {
          for (const d of panelDisposers) d();
          cleanupTopbar();
        }),
      };
    },
  );

  return {
    createWorkspace,
    rendererSet,
    emitBarClick: (time: number) => {
      for (const cb of chartClickListeners) {
        cb({ time, paneKind: "price" });
      }
    },
    emitDrawingSelected: (drawingId: string) => {
      for (const cb of drawingSelectionListeners) {
        cb({ ids: [drawingId] });
      }
    },
    setActiveMarket: (symbol: string, timeframe: string) => {
      if (!activeCellRef) return;
      activeCellRef.id = "c2";
      activeCellRef.symbol = symbol;
      activeCellRef.timeframe = timeframe;
      for (const cb of wsListeners.get("cell:active") ?? []) {
        cb({ id: "c2" });
      }
    },
  };
}

const PAPER_SUB_ACCOUNT: SubAccountConfig = {
  subAccountId: "sa-paper-1",
  displayName: "Paper Default",
  mode: "paper",
  venue: "binance",
  marginMode: "isolated",
  positionMode: "one_way",
  initialBalance: assertDecimalStr("10000"),
  quoteAsset: "USDT",
  maxLeverage: 10,
  maxCompositeLeverage: assertDecimalStr("3"),
  defaultRUnitPct: assertDecimalStr("1"),
  maxSingleRPct: assertDecimalStr("2"),
  maxOpenRiskR: assertDecimalStr("3"),
  maxClusterRiskR: assertDecimalStr("2"),
  minNetRR: assertDecimalStr("1.5"),
  liqSafetyBufferPct: assertDecimalStr("1"),
  dailyLossLimitPct: assertDecimalStr("5"),
  peakDrawdownSoftPct: assertDecimalStr("10"),
  peakDrawdownHardPct: assertDecimalStr("20"),
  maxConsecutiveLosses: 3,
  highVolPercentileThreshold: assertDecimalStr("80"),
  highVolRiskScale: assertDecimalStr("0.5"),
  minProfitRForBreakeven: assertDecimalStr("1"),
  active: true,
  createdTs: BASE_TS,
  updatedTs: BASE_TS,
};

function makeGatewayClientAndContext(options: {
  readonly locale?: "zh-CN" | "en";
  readonly theme?: "dark" | "light";
  readonly overlays?: readonly ChartOverlay[];
  readonly online?: boolean;
  readonly initialWakeups?: readonly WakeupEvent[];
  readonly initialFocus?: WakeupFocusState;
  readonly initialWebhook?: WebhookState;
  readonly subAccounts?: readonly SubAccountConfig[];
  readonly activeSubAccountId?: string;
  readonly instrumentId?: string;
  readonly timeframe?: "1h" | "4h";
  readonly triggerWakeupImpl?: (input: TriggerWakeupInput) => Promise<{
    wakeup: WakeupEvent;
    snapshotId: string;
    webhookQueued: boolean;
  }>;
  readonly clearActiveWakeupFocus?: () => Promise<WakeupFocusState>;
  readonly updateWakeupStatus?: (
    wakeupId: string,
    input: { status: "READ_BY_AGENT" | "COMPLETED"; closeWithoutConclusion?: boolean },
  ) => Promise<WakeupEvent>;
  readonly inspectSnapshot?: (snapshotId: string) => Promise<void>;
  readonly snapshot?: EvidenceSnapshot | null;
} = {}) {
  const locale = options.locale ?? "zh-CN";
  const theme = options.theme ?? "dark";
  const overlays = options.overlays ?? [
    {
      overlayId: "ov-human-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      kind: "key_level",
      source: "HUMAN",
      title: "Human Resistance",
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("95200.0"),
        startTs: BASE_TS,
      },
      lineage: [],
      createdTs: BASE_TS,
      updatedTs: BASE_TS,
      active: true,
    },
  ];

  const triggeredWakeups: TriggerWakeupInput[] = [];
  const savedWebhooks: SetWebhookConfigInput[] = [];
  let webhookState: WebhookState = options.initialWebhook ?? {
    config: { enabled: false, targetUrl: "", timeoutMs: 5000, updatedTs: 0 },
    deliveries: [],
  };
  let wakeupFocus: WakeupFocusState = options.initialFocus ?? {
    status: "IDLE",
    activeWakeup: null,
    waitingCount: 0,
  };
  let recentWakeups: WakeupEvent[] = [...(options.initialWakeups ?? [])];

  const triggerWakeup = vi.fn(async (input: TriggerWakeupInput) => {
    if (options.triggerWakeupImpl) {
      return options.triggerWakeupImpl(input);
    }
    triggeredWakeups.push(input);
    const created: WakeupEvent = {
      wakeupId: `wk-${triggeredWakeups.length}`,
      seq: triggeredWakeups.length,
      source: "HUMAN",
      instrumentId: input.instrumentId,
      timeframe: input.timeframe,
      snapshotId: `snap-${triggeredWakeups.length}`,
      cutoffTs: input.cutoffTs ?? input.anchor.endTs,
      analysisMode: input.analysisMode,
      anchor: input.anchor,
      ...(input.note ? { note: input.note } : {}),
      status: "WAITING_AGENT",
      createdTs: BASE_TS + 5 * STEP_MS,
      updatedTs: BASE_TS + 5 * STEP_MS,
    };
    recentWakeups = [created, ...recentWakeups];
    wakeupFocus = {
      status: "WAITING_AGENT",
      activeWakeup: created,
      waitingCount: recentWakeups.filter((w) => w.status === "WAITING_AGENT").length,
    };
    return {
      wakeup: created,
      snapshotId: created.snapshotId,
      webhookQueued: webhookState.config.enabled,
    };
  });

  const setWebhookConfig = vi.fn(async (input: SetWebhookConfigInput) => {
    savedWebhooks.push(input);
    webhookState = {
      config: {
        enabled: input.enabled,
        targetUrl: input.targetUrl,
        timeoutMs: input.timeoutMs ?? 5000,
        updatedTs: BASE_TS + 6 * STEP_MS,
      },
      deliveries: webhookState.deliveries,
    };
    return webhookState;
  });

  const gatewayClient: TalariaGatewayClient = {
    getConnectionInfo: () => ({
      baseUrl: "http://127.0.0.1:47821",
      wsUrl: "ws://127.0.0.1:47821/ws/events",
      humanToken: "human-token",
    }),
    listVenues: async () => VENUES,
    discoverVenueInstruments: async () => INSTRUMENTS,
    selectVenueInstrument: async () => INSTRUMENTS[0]!,
    listInstruments: async () => INSTRUMENTS,
    queryBars: async (instrumentId, timeframe, cutoffTs = Date.now()) => ({
      instrument: INSTRUMENTS[0]!,
      timeframe,
      cutoffTs,
      bars: SAMPLE_BARS.map((b) => ({ ...b, instrumentId, timeframe })),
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
    setPluginConfig: async (pluginId, input) => ({
      pluginId,
      enabled: input.enabled,
      params: input.params,
      updatedTs: Date.now(),
    }),
    listOverlays: async () => overlays,
    upsertOverlay: async (ov) => ov,
    editOverlayAsHuman: async () => overlays[0]!,
    listDrafts: async () => [],
    reviewDraft: async () => {
      throw new Error("unused");
    },
    listAlertRules: async () => [],
    upsertAlertRule: async (r) => r,
    disableAlertRule: async (alertId) => {
      throw new Error(`unused ${alertId}`);
    },
    listAlertTriggers: async () => [],
    getSnapshot: async () => options.snapshot ?? null,
    listAuditRecords: async () => [],
    getSystemState: async () => ({ mode: "ANALYSIS_ONLY", tsUtc: Date.now() }),
    triggerLatchingStop: async () => ({ mode: "LATCHED_STOP" }),
    releaseLatchingStop: async () => ({ mode: "ANALYSIS_ONLY" }),
    getExternalAgentActivity: async () =>
      options.online
        ? {
            status: "online",
            activeMcpClients: 1,
            activeWsClients: 0,
            activeClientCount: 1,
            latestActiveTs: BASE_TS,
            latestActor: "Antigravity",
            clients: [],
          }
        : {
            status: "idle",
            activeMcpClients: 0,
            activeWsClients: 0,
            activeClientCount: 0,
            latestActiveTs: null,
            latestActor: null,
            clients: [],
          },
    getExternalAgentConnectInfo: async () => ({
      daemonStatus: "running",
      mode: "live",
      tradingMode: "ANALYSIS_ONLY",
      host: "127.0.0.1",
      port: 47821,
      baseUrl: "http://127.0.0.1:47821",
      wsUrl: "ws://127.0.0.1:47821/ws/events",
      mcpUrl: "http://127.0.0.1:47821/mcp",
      externalAgentToken: "token-1234567890abcdef",
      rotatedTs: BASE_TS,
      persistedCredential: true,
      activity: {
        status: options.online ? "online" : "idle",
        activeMcpClients: options.online ? 1 : 0,
        activeWsClients: 0,
        activeClientCount: options.online ? 1 : 0,
        latestActiveTs: null,
        latestActor: null,
        clients: [],
      },
    }),
    triggerWakeup,
    getActiveWakeupFocus: async () => wakeupFocus,
    listWakeupEvents: async () => recentWakeups,
    getWebhookState: async () => webhookState,
    setWebhookConfig,
    subscribeEvents: () => () => {},
  };

  const ctx: WorkbenchContextValue = {
    instrumentId: options.instrumentId ?? "BINANCE:BTC-USDT-PERP",
    activeInstrument: INSTRUMENTS[0]!,
    activeVenue: "binance",
    timeframe: options.timeframe ?? "1h",
    venues: VENUES,
    venueCapabilities: [],
    instruments: INSTRUMENTS,
    theme,
    locale,
    messages: getWorkbenchMessages(locale),
    wsStatus: "connected",
    systemMode: "ANALYSIS_ONLY",
    keepDaemonOnClose: true,
    loading: false,
    errorBanner: null,
    bars: SAMPLE_BARS,
    seriesByPlugin: {},
    seriesMetaByPlugin: {},
    latestDerivatives: {},
    pinnedCollectors: [],
    feedStatuses: [],
    downloadJobs: [],
    localDatasets: [],
    viewingCacheStats: null,
    overlays,
    filteredOverlays: overlays,
    activeSources: ["HUMAN", "SCRIPT", "AI"],
    activeKindGroups: ["KEY_LEVEL", "MARKET_STRUCTURE", "TRENDLINE", "CHANNEL", "ANNOTATION", "DRAWING"],
    plugins: [],
    drafts: [],
    alerts: [],
    triggers: [],
    audits: [],
    inspectedSnapshot: null,
    wakeupFocus,
    recentWakeups,
    webhookState,
    subAccounts: options.subAccounts ?? [PAPER_SUB_ACCOUNT],
    activeSubAccountId: options.activeSubAccountId ?? PAPER_SUB_ACCOUNT.subAccountId,
    setInstrumentId: vi.fn(),
    setTimeframe: vi.fn(),
    discoverVenueInstruments: async () => INSTRUMENTS,
    selectInstrumentFromVenue: async () => {},
    setLocale: vi.fn(),
    toggleLocale: vi.fn(),
    toggleTheme: vi.fn(),
    toggleKeepDaemonOnClose: async () => {},
    toggleSourceFilter: vi.fn(),
    toggleKindGroupFilter: vi.fn(),
    togglePlugin: async () => {},
    addHumanKeyLevel: async () => {},
    editOverlayAsHuman: async () => {},
    reviewDraft: async () => {},
    createAlertRule: async () => {},
    disableAlertRule: async () => {},
    inspectSnapshot: options.inspectSnapshot ?? (async () => {}),
    clearInspectedSnapshot: vi.fn(),
    triggerLatchingStop: async () => ({ ok: true as const, mode: "LATCHED_STOP" as const }),
    releaseLatchingStop: async () => ({ ok: true as const, mode: "ANALYSIS_ONLY" as const }),
    openDownloadsModal: vi.fn(),
    enqueueDownloadJob: async () => {
      throw new Error("unused");
    },
    controlDownloadJob: async () => {},
    refreshLocalDatasets: async () => {},
    syncLocalDatasets: async () => ({ enqueuedJobs: [], skippedUpToDate: [] }),
    togglePinnedCollector: async () => {},
    refreshAll: async () => {},
    triggerWakeup,
    clearActiveWakeupFocus: options.clearActiveWakeupFocus
      ? async () => {
          await options.clearActiveWakeupFocus!();
        }
      : undefined,
    updateWakeupStatus: options.updateWakeupStatus,
    setWebhookConfig,
  };

  return {
    gatewayClient,
    ctx,
    overlays,
    triggeredWakeups,
    savedWebhooks,
  };
}

describe("Ticket 04: Chart Selection Trigger, Wake AI, Offline Guidance, and Webhook UI", () => {
  it("replaces persistent WakeupCollabBar with composer popover, pick banner, and active banner while supporting full anchor & cutoff flow", async () => {
    const clipboardSpy = vi.fn<(text: string) => Promise<void>>(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: clipboardSpy },
      configurable: true,
    });

    const { gatewayClient, ctx, overlays, triggeredWakeups } = makeGatewayClientAndContext({
      locale: "en",
      theme: "dark",
      online: false,
    });
    const wsMock = makeChartInteractiveWorkspace(overlays);

    render(
      <WorkbenchContext.Provider value={ctx}>
        <VelaWorkbenchHost
          gatewayClient={gatewayClient}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="en"
          canMountWorkspace={() => true}
          createWorkspace={wsMock.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    // 0. Idle state has NO persistent WakeupCollabBar
    expect(screen.queryByTestId("wakeup-collab-bar")).toBeNull();
    expect(screen.queryByTestId("wakeup-composer-popover")).toBeNull();
    expect(screen.queryByTestId("wakeup-pick-banner")).toBeNull();
    expect(screen.queryByTestId("wakeup-active-banner")).toBeNull();

    // Open composer popover -> send is disabled without anchor, account mode is separate from scope
    const triggerBtn = screen.getByTestId("wakeup-composer-trigger");
    fireEvent.click(triggerBtn);
    const popover = screen.getByTestId("wakeup-composer-popover");
    expect(popover.getAttribute("aria-modal")).toBe("false");
    expect((screen.getByTestId("wakeup-trigger-btn") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("wakeup-account-mode-note").textContent).toContain("Paper");
    expect(screen.getByTestId("wakeup-mode-selector").textContent).not.toContain("Paper");

    // Plain bar click while not picking does not select anything
    act(() => {
      wsMock.emitBarClick(BASE_TS + STEP_MS);
    });
    expect(screen.queryByTestId("wakeup-selection-pill")).toBeNull();

    // 1. Click "Pick on chart…" -> composer collapses, single-row pick banner opens with Shift+drag bar range hint
    fireEvent.click(screen.getByTestId("wakeup-pick-start-btn"));
    expect(screen.queryByTestId("wakeup-composer-popover")).toBeNull();
    const pickBanner = screen.getByTestId("wakeup-pick-banner");
    expect(pickBanner.textContent).toContain("Shift+drag");
    const cellHost = document.querySelector(".vela-cell-host") as HTMLElement;
    expect(cellHost.classList.contains("is-wakeup-picking")).toBe(true);
    expect(wsMock.rendererSet).toHaveBeenCalledWith("drawingsInteractive", false);
    expect(wsMock.rendererSet).toHaveBeenCalledWith(
      "crosshairOverride",
      expect.objectContaining({ vertical: true, horizontal: false }),
    );

    // Esc cancels pick banner and returns focus to trigger button
    act(() => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(screen.queryByTestId("wakeup-pick-banner")).toBeNull();
    expect(cellHost.classList.contains("is-wakeup-picking")).toBe(false);
    expect(wsMock.rendererSet).toHaveBeenCalledWith("drawingsInteractive", true);
    expect(wsMock.rendererSet).toHaveBeenCalledWith("crosshairOverride", null);
    expect(document.activeElement).toBe(triggerBtn);

    // Re-open composer -> Pick on chart -> click bar -> banner stays visible showing selection -> Done reopens composer with anchor filled
    fireEvent.click(triggerBtn);
    fireEvent.click(screen.getByTestId("wakeup-pick-start-btn"));
    act(() => {
      wsMock.emitBarClick(BASE_TS + STEP_MS);
    });
    expect(cellHost.classList.contains("is-wakeup-picking")).toBe(false);
    expect(wsMock.rendererSet).toHaveBeenCalledWith("drawingsInteractive", true);
    expect(wsMock.rendererSet).toHaveBeenCalledWith("crosshairOverride", null);
    expect(screen.getByTestId("wakeup-pick-banner")).toBeTruthy();
    expect(screen.getByTestId("wakeup-selection-pill").textContent).toContain("Single Bar");
    expect(wsMock.rendererSet).toHaveBeenCalledWith(
      "highlights",
      expect.arrayContaining([
        expect.objectContaining({
          from: BASE_TS + STEP_MS,
          to: BASE_TS + 2 * STEP_MS,
        }),
      ]),
    );

    fireEvent.click(screen.getByTestId("wakeup-pick-done-btn"));
    expect(screen.queryByTestId("wakeup-pick-banner")).toBeNull();
    expect(screen.getByTestId("wakeup-composer-popover")).toBeTruthy();
    expect(screen.getByTestId("wakeup-selection-pill").textContent).toContain("Single Bar");
    expect((screen.getByTestId("wakeup-trigger-btn") as HTMLButtonElement).disabled).toBe(false);

    // Switch to BACKTEST and add note, then trigger Wake AI
    fireEvent.click(screen.getByTestId("wakeup-mode-backtest"));
    fireEvent.change(screen.getByTestId("wakeup-note-input"), {
      target: { value: "Check fake breakdown on bar 1" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("wakeup-trigger-btn"));
    });

    expect(triggeredWakeups).toHaveLength(1);
    expect(triggeredWakeups[0]!.analysisMode).toBe("BACKTEST");
    expect(triggeredWakeups[0]!.cutoffTs).toBe(BASE_TS + STEP_MS);
    expect(triggeredWakeups[0]!.anchor.kind).toBe("single_bar");
    expect(triggeredWakeups[0]!.note).toBe("Check fake breakdown on bar 1");
    expect(clipboardSpy).toHaveBeenCalledTimes(1);
    expect(clipboardSpy.mock.calls[0]![0]).toContain("BACKTEST");
    expect(clipboardSpy.mock.calls[0]![0]).toContain("snap-1");

    // Offline guidance shown because no external AI client is online; draft preserved!
    expect(screen.getByTestId("wakeup-offline-guidance")).toBeTruthy();
    expect(screen.getByTestId("wakeup-open-connect-btn")).toBeTruthy();
    expect((screen.getByTestId("wakeup-note-input") as HTMLTextAreaElement).value).toBe(
      "Check fake breakdown on bar 1",
    );

    // 2. Shift+drag range selection across bars 0..3 while composer open; Shift+click without drag does not pick single bar
    act(() => {
      fireEvent.pointerDown(cellHost, { button: 0, clientX: 0, shiftKey: true });
      fireEvent.pointerMove(document, { clientX: 375 });
      fireEvent.pointerUp(document, { button: 0, clientX: 375 });
    });
    expect(screen.getByTestId("wakeup-selection-pill").textContent).toContain("4 Bars");

    act(() => {
      fireEvent.pointerDown(cellHost, { button: 0, clientX: 120, shiftKey: true });
      fireEvent.pointerUp(document, { button: 0, clientX: 120 });
    });
    expect(screen.getByTestId("wakeup-selection-pill").textContent).toContain("4 Bars");
    expect(screen.getByTestId("wakeup-selection-pill").textContent).not.toContain("Single Bar");

    // Trigger in LIVE mode -> cutoffTs is latest bar timestamp (BASE_TS + 4 * STEP_MS)
    fireEvent.click(screen.getByTestId("wakeup-mode-live"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("wakeup-trigger-btn"));
    });
    expect(triggeredWakeups).toHaveLength(2);
    expect(triggeredWakeups[1]!.analysisMode).toBe("LIVE");
    expect(triggeredWakeups[1]!.cutoffTs).toBe(BASE_TS + 4 * STEP_MS);
    expect(triggeredWakeups[1]!.anchor.kind).toBe("bar_range");

    // 3. Re-pick -> Range mode + two bar clicks -> Done
    fireEvent.click(screen.getByTestId("wakeup-repick-btn"));
    fireEvent.click(screen.getByTestId("wakeup-range-mode-btn"));
    act(() => {
      wsMock.emitBarClick(BASE_TS + STEP_MS);
      wsMock.emitBarClick(BASE_TS + 2 * STEP_MS);
    });
    expect(screen.getByTestId("wakeup-selection-pill").textContent).toContain("2 Bars");
    fireEvent.click(screen.getByTestId("wakeup-pick-done-btn"));

    // 4. Overlay selection via DrawingBridge selection event
    await waitFor(() => {
      act(() => {
        wsMock.emitDrawingSelected("draw-1");
      });
      expect(screen.getByTestId("wakeup-selection-pill").textContent).toContain("Human Resistance");
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId("wakeup-trigger-btn"));
    });
    expect(triggeredWakeups[2]!.anchor.kind).toBe("overlay");
  });

  it("configures & toggles Webhook inside composer popover and ExternalAiConnectModal and validates URL", async () => {
    const { gatewayClient, ctx, savedWebhooks } = makeGatewayClientAndContext({
      locale: "zh-CN",
      theme: "light",
      online: true,
    });
    const wsMock = makeChartInteractiveWorkspace(ctx.overlays);

    render(
      <WorkbenchContext.Provider value={ctx}>
        <VelaWorkbenchHost
          gatewayClient={gatewayClient}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="light"
          locale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={wsMock.createWorkspace}
        />
        <ExternalAiConnectModal
          open
          onClose={() => {}}
          locale="zh-CN"
          theme="light"
          gatewayClient={gatewayClient}
        />
      </WorkbenchContext.Provider>,
    );

    // Open composer popover and jump to Webhook tab inside collab side panel
    fireEvent.click(screen.getByTestId("wakeup-composer-trigger"));
    fireEvent.click(screen.getByTestId("wakeup-webhook-btn"));
    expect(screen.getByTestId("collab-tab-webhook").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("collab-webhook-section")).toBeTruthy();

    // Enabling without URL shows validation error
    const toggles = screen.getAllByTestId("webhook-enabled-toggle");
    const inputs = screen.getAllByTestId("webhook-url-input");
    const saveBtns = screen.getAllByTestId("webhook-save-btn");

    fireEvent.click(toggles[0]!);
    fireEvent.click(saveBtns[0]!);
    expect(screen.getByTestId("webhook-error")).toBeTruthy();

    // Enter valid URL and save
    fireEvent.change(inputs[0]!, { target: { value: "http://127.0.0.1:8787/hook" } });
    await act(async () => {
      fireEvent.click(saveBtns[0]!);
    });
    expect(savedWebhooks).toEqual([
      { enabled: true, targetUrl: "http://127.0.0.1:8787/hook" },
    ]);
    expect(screen.getByTestId("webhook-saved-notice")).toBeTruthy();
  });

  it("renders cleanly across 1440px/390px, light/dark, zh-CN/en, long notes, and empty focus states", () => {
    const longNote = "A".repeat(260) + " 观察前高假突破与流动性回补结构";
    const sampleWakeup: WakeupEvent = {
      wakeupId: "wk-long-1",
      seq: 1,
      source: "SCRIPT",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      snapshotId: "snap-script-1",
      cutoffTs: BASE_TS,
      analysisMode: "LIVE",
      anchor: {
        kind: "single_bar",
        startTs: BASE_TS,
        endTs: BASE_TS,
        barCount: 1,
        price: assertDecimalStr("95100.0"),
        label: "Alert: BOS Bullish @ 95100.0",
      },
      note: longNote,
      status: "WAITING_AGENT",
      alertId: "alert-1",
      triggerId: "trig-1",
      createdTs: BASE_TS,
      updatedTs: BASE_TS,
    };

    const packet = buildWakeupClipboardPacket(sampleWakeup, "en");
    expect(packet).toContain("wk-long-1");
    expect(packet).toContain("snap-script-1");
    expect(packet).toContain(longNote);

    const combinations: Array<{
      readonly width: number;
      readonly locale: "zh-CN" | "en";
      readonly theme: "dark" | "light";
      readonly empty: boolean;
    }> = [
      { width: 1440, locale: "zh-CN", theme: "dark", empty: true },
      { width: 390, locale: "en", theme: "light", empty: false },
    ];

    for (const combo of combinations) {
      cleanup();
      Object.defineProperty(window, "innerWidth", {
        value: combo.width,
        writable: true,
        configurable: true,
      });

      const { gatewayClient, ctx } = makeGatewayClientAndContext({
        locale: combo.locale,
        theme: combo.theme,
        initialWakeups: combo.empty ? [] : [sampleWakeup],
        initialFocus: combo.empty
          ? { status: "IDLE", activeWakeup: null, waitingCount: 0 }
          : { status: "WAITING_AGENT", activeWakeup: sampleWakeup, waitingCount: 1 },
      });

      const wsMock = makeChartInteractiveWorkspace([]);
      render(
        <WorkbenchContext.Provider value={ctx}>
          <VelaWorkbenchHost
            gatewayClient={gatewayClient}
            venues={VENUES}
            instruments={INSTRUMENTS}
            theme={combo.theme}
            locale={combo.locale}
            canMountWorkspace={() => true}
            createWorkspace={wsMock.createWorkspace}
          />
        </WorkbenchContext.Provider>,
      );

      expect(screen.queryByTestId("wakeup-collab-bar")).toBeNull();
      if (combo.empty) {
        expect(screen.queryByTestId("wakeup-active-banner")).toBeNull();
      } else {
        const banner = screen.getByTestId("wakeup-active-banner");
        expect(banner.getAttribute("data-status")).toBe("WAITING_AGENT");
        expect(screen.getByTestId("wakeup-focus-note").textContent).toContain(longNote);
      }

      fireEvent.click(screen.getByTestId("wakeup-composer-trigger"));
      const popover = screen.getByTestId("wakeup-composer-popover");
      expect(popover.getAttribute("data-theme")).toBe(combo.theme);
      expect(popover.getAttribute("data-locale")).toBe(combo.locale);

      fireEvent.click(screen.getByTestId("wakeup-open-collab-btn"));
      expect(screen.getByTestId("collab-tab-wakeups").getAttribute("aria-selected")).toBe("true");
      if (combo.empty) {
        expect(screen.getByTestId("wakeup-empty-list")).toBeTruthy();
      } else {
        expect(screen.getByTestId("wakeup-item-wk-long-1")).toBeTruthy();
      }
    }

    // Verify responsive CSS rules exist for 390px mobile breakpoint and long-text wrapping
    const css = readFileSync(
      path.resolve(__dirname, "../src/renderer/styles.css"),
      "utf8",
    );
    expect(css).toContain(".wakeup-composer-popover");
    expect(css).toContain(".wakeup-task-banner");
    expect(css).toContain("overflow-wrap: anywhere");
    expect(css).toContain("@media (max-width: 640px)");
  });

  // [medium][spec] Source: issues/02-wakeup-composer.md & spec.md §6.2
  it("opens the same composer popover on canvas right-click wake action, returns focus on Escape, prevents double-submit, and preserves draft on failure", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn(async () => {}) },
      configurable: true,
    });

    let rejectFirst: ((err: Error) => void) | null = null;
    let callCount = 0;
    const triggerWakeupImpl = vi.fn(
      (input: TriggerWakeupInput) =>
        new Promise<{ wakeup: WakeupEvent; snapshotId: string; webhookQueued: boolean }>(
          (resolve, reject) => {
            callCount += 1;
            if (callCount === 1) {
              rejectFirst = reject;
              return;
            }
            const created: WakeupEvent = {
              wakeupId: `wk-retry-${callCount}`,
              source: "HUMAN",
              instrumentId: input.instrumentId,
              timeframe: input.timeframe,
              snapshotId: `snap-retry-${callCount}`,
              cutoffTs: input.cutoffTs ?? input.anchor.endTs,
              analysisMode: input.analysisMode,
              anchor: input.anchor,
              ...(input.note ? { note: input.note } : {}),
              status: "WAITING_AGENT",
              createdTs: BASE_TS,
              updatedTs: BASE_TS,
            };
            resolve({ wakeup: created, snapshotId: created.snapshotId, webhookQueued: false });
          },
        ),
    );

    const { gatewayClient, ctx, overlays } = makeGatewayClientAndContext({
      locale: "zh-CN",
      theme: "dark",
      online: true,
      triggerWakeupImpl,
    });
    const wsMock = makeChartInteractiveWorkspace(overlays);

    render(
      <WorkbenchContext.Provider value={ctx}>
        <VelaWorkbenchHost
          gatewayClient={gatewayClient}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={wsMock.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    const triggerBtn = screen.getByTestId("wakeup-composer-trigger");
    const wsRoot = document.querySelector(".vela-workspace") as HTMLElement;
    const actionCtx = {
      host: wsRoot,
      pointer: { paneKind: "price", time: BASE_TS + STEP_MS, price: 95150 },
      toast: vi.fn(),
    };
    const wakeAct = widgetActions("context:body", actionCtx as never).find(
      (a) => a.id === TALARIA_ACTION_IDS.contextWakeAiBody,
    );
    expect(wakeAct).toBeTruthy();
    expect(wakeAct!.when?.(actionCtx as never)).toBe(true);

    // Right-click "Wake AI from Here" selects bar AND opens composer directly
    act(() => {
      wakeAct!.run(actionCtx as never);
    });
    expect(screen.getByTestId("wakeup-composer-popover")).toBeTruthy();
    expect(screen.getByTestId("wakeup-selection-pill").textContent).toContain("单根 K 线");

    // Draft survives Escape close and focus returns to trigger button
    fireEvent.change(screen.getByTestId("wakeup-note-input"), {
      target: { value: "保留草稿测试" },
    });
    act(() => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(screen.queryByTestId("wakeup-composer-popover")).toBeNull();
    expect(document.activeElement).toBe(triggerBtn);

    fireEvent.click(triggerBtn);
    expect((screen.getByTestId("wakeup-note-input") as HTMLTextAreaElement).value).toBe(
      "保留草稿测试",
    );

    // Rapid double-click during in-flight request only triggers once
    const sendBtn = screen.getByTestId("wakeup-trigger-btn");
    fireEvent.click(sendBtn);
    fireEvent.click(sendBtn);
    expect(triggerWakeupImpl).toHaveBeenCalledTimes(1);

    // Failure shows alert and preserves draft
    await act(async () => {
      rejectFirst?.(new Error("网关离线"));
    });
    expect(screen.getByTestId("wakeup-feedback-banner").getAttribute("role")).toBe("alert");
    expect(screen.getByTestId("wakeup-feedback-banner").textContent).toContain("网关离线");
    expect((screen.getByTestId("wakeup-note-input") as HTMLTextAreaElement).value).toBe(
      "保留草稿测试",
    );
    expect(screen.getByTestId("wakeup-selection-pill").textContent).toContain("单根 K 线");

    // Dismissing feedback notice does NOT clear anchor/draft or close composer
    fireEvent.click(screen.getByTestId("wakeup-feedback-dismiss-btn"));
    expect(screen.queryByTestId("wakeup-feedback-banner")).toBeNull();
    expect((screen.getByTestId("wakeup-note-input") as HTMLTextAreaElement).value).toBe(
      "保留草稿测试",
    );

    // Retry succeeds -> composer closes (online + clipboard ok) and active dot appears on trigger
    await act(async () => {
      fireEvent.click(screen.getByTestId("wakeup-trigger-btn"));
    });
    expect(triggerWakeupImpl).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId("wakeup-composer-popover")).toBeNull();
  });

  // [medium][spec] Source: issues/02-wakeup-composer.md §3 & spec.md §5.3
  it("disables wakeup trigger, blocks context wake action, and hides wakeup banners during read-only snapshot replay", async () => {
    const snap: EvidenceSnapshot = {
      snapshotId: "snap-ro-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      cutoffTs: BASE_TS + 2 * STEP_MS,
      reason: "MANUAL_VIEW",
      sha256: "a".repeat(64),
      createdTs: BASE_TS + 2 * STEP_MS,
      barCount: 5,
      derivativeCount: 0,
    };
    const activeWakeup: WakeupEvent = {
      wakeupId: "wk-active-ro",
      source: "HUMAN",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      snapshotId: "snap-ro-1",
      cutoffTs: BASE_TS + STEP_MS,
      analysisMode: "LIVE",
      anchor: {
        kind: "single_bar",
        startTs: BASE_TS + STEP_MS,
        endTs: BASE_TS + STEP_MS,
        barCount: 1,
        label: "Bar 1",
      },
      status: "WAITING_AGENT",
      createdTs: BASE_TS,
      updatedTs: BASE_TS,
    };
    const { gatewayClient, ctx, overlays } = makeGatewayClientAndContext({
      locale: "zh-CN",
      theme: "dark",
      snapshot: snap,
      initialFocus: { status: "WAITING_AGENT", activeWakeup, waitingCount: 1 },
      initialWakeups: [activeWakeup],
    });
    const wsMock = makeChartInteractiveWorkspace(overlays);

    render(
      <WorkbenchContext.Provider
        value={{
          ...ctx,
          focusedReplay: {
            snapshot: snap,
            parameterSource: "SNAPSHOT_CONTEXT",
            markerTs: BASE_TS + STEP_MS,
            previousInstrumentId: "BINANCE:BTC-USDT-PERP",
            previousTimeframe: "1h",
          },
        }}
      >
        <VelaWorkbenchHost
          gatewayClient={gatewayClient}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={wsMock.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    const triggerBtn = screen.getByTestId("wakeup-composer-trigger") as HTMLButtonElement;
    expect(triggerBtn.disabled).toBe(true);
    expect(triggerBtn.getAttribute("data-tooltip") || triggerBtn.getAttribute("title")).toContain(
      "快照回放",
    );
    expect(screen.queryByTestId("wakeup-active-banner")).toBeNull();
    expect(screen.queryByTestId("wakeup-pick-banner")).toBeNull();
    expect(screen.queryByTestId("wakeup-composer-popover")).toBeNull();

    const wsRoot = document.querySelector(".vela-workspace") as HTMLElement;
    const actionCtx = {
      host: wsRoot,
      pointer: { paneKind: "price", time: BASE_TS + STEP_MS, price: 95150 },
      toast: vi.fn(),
    };
    const wakeAct = widgetActions("context:body", actionCtx as never).find(
      (a) => a.id === TALARIA_ACTION_IDS.contextWakeAiBody,
    );
    expect(wakeAct).toBeUndefined();
  });

  // [medium][spec] Source: issues/02-wakeup-composer.md & spec.md §6.2-5/6
  it("warns on chart mismatch when anchor belongs to original chart and separates clear-focus from completion", async () => {
    const clearFocusSpy = vi.fn(async () => ({
      status: "IDLE" as const,
      activeWakeup: null,
      waitingCount: 0,
    }));
    const inspectSnapshotSpy = vi.fn(async () => {});
    const updateWakeupStatusSpy = vi.fn(async (wakeupId: string) => ({
      ...activeWakeup,
      wakeupId,
      status: "COMPLETED" as const,
      closedWithoutConclusion: true,
    }));
    const activeWakeup: WakeupEvent = {
      wakeupId: "wk-life-1",
      source: "HUMAN",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      snapshotId: "snap-life-1",
      cutoffTs: BASE_TS,
      analysisMode: "LIVE",
      anchor: {
        kind: "single_bar",
        startTs: BASE_TS,
        endTs: BASE_TS,
        barCount: 1,
        label: "Bar 0",
      },
      note: "Check retest",
      status: "WAITING_AGENT",
      createdTs: BASE_TS,
      updatedTs: BASE_TS,
    };

    const { gatewayClient, ctx, overlays, triggeredWakeups } = makeGatewayClientAndContext({
      locale: "zh-CN",
      theme: "dark",
      online: true,
      initialWakeups: [activeWakeup],
      initialFocus: { status: "WAITING_AGENT", activeWakeup, waitingCount: 1 },
      clearActiveWakeupFocus: clearFocusSpy,
      inspectSnapshot: inspectSnapshotSpy,
      updateWakeupStatus: updateWakeupStatusSpy,
    });
    const wsMock = makeChartInteractiveWorkspace(overlays);

    const { rerender } = render(
      <WorkbenchContext.Provider value={ctx}>
        <VelaWorkbenchHost
          gatewayClient={gatewayClient}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={wsMock.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    // Active banner renders and supports inspect snapshot + clear focus (without marking completed)
    expect(screen.getByTestId("wakeup-active-banner")).toBeTruthy();
    expect(screen.getByTestId("wakeup-trigger-active-dot")).toBeTruthy();
    fireEvent.click(screen.getByTestId("wakeup-active-inspect-snapshot-btn"));
    expect(inspectSnapshotSpy).toHaveBeenCalledWith("snap-life-1");
    await act(async () => {
      fireEvent.click(screen.getByTestId("wakeup-active-clear-focus-btn"));
    });
    expect(clearFocusSpy).toHaveBeenCalledTimes(1);
    expect(updateWakeupStatusSpy).not.toHaveBeenCalled();

    // Pick anchor on BTC 1h, then switch context to ETH 4h -> mismatch warning blocks send until confirmed
    fireEvent.click(screen.getByTestId("wakeup-composer-trigger"));
    fireEvent.click(screen.getByTestId("wakeup-pick-start-btn"));
    act(() => {
      wsMock.emitBarClick(BASE_TS + STEP_MS);
    });
    fireEvent.click(screen.getByTestId("wakeup-pick-done-btn"));

    act(() => {
      wsMock.setActiveMarket("BINANCE:ETH-USDT-PERP", "240");
    });

    rerender(
      <WorkbenchContext.Provider
        value={{
          ...ctx,
          instrumentId: "BINANCE:ETH-USDT-PERP",
          timeframe: "4h",
          wakeupFocus: { status: "IDLE", activeWakeup: null, waitingCount: 0 },
        }}
      >
        <VelaWorkbenchHost
          gatewayClient={gatewayClient}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={wsMock.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    expect(screen.getByTestId("wakeup-mismatch-banner").textContent).toContain("锚点属于原图");
    expect((screen.getByTestId("wakeup-trigger-btn") as HTMLButtonElement).disabled).toBe(true);

    // Confirm keep original chart -> enables send and posts original chart's instrumentId/timeframe
    fireEvent.click(screen.getByTestId("wakeup-keep-original-btn"));
    expect((screen.getByTestId("wakeup-trigger-btn") as HTMLButtonElement).disabled).toBe(false);
    await act(async () => {
      fireEvent.click(screen.getByTestId("wakeup-trigger-btn"));
    });
    expect(triggeredWakeups[0]!.instrumentId).toBe("BINANCE:BTC-USDT-PERP");
    expect(triggeredWakeups[0]!.timeframe).toBe("1h");

    // Completed wakeup collapses ActiveWakeupBanner while staying visible in history
    const { container } = render(
      <ActiveWakeupBanner
        locale="zh-CN"
        activeWakeup={{ ...activeWakeup, status: "COMPLETED" }}
        onClearFocus={() => {}}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("handles realistic canvas crosshair-driven range selection, two-click mode, pass-through guards, cancel/Escape, and gap slot filtering", () => {
    function makeRealisticCanvasWorkspace(
      customBars: ReadonlyArray<{
        readonly time: number;
        readonly open: number;
        readonly high: number;
        readonly low: number;
        readonly close: number;
        readonly volume?: number;
      }>,
    ) {
      const crosshairListeners = new Set<
        (e: { time: number | null; paneKind?: string | null }) => void
      >();
      const rendererSet = vi.fn();
      let canvasEl!: HTMLCanvasElement;
      let cellHostEl!: HTMLElement;
      let legendEl!: HTMLElement;

      const emitCrosshair = (e: { time: number | null; paneKind?: string | null }) => {
        for (const cb of crosshairListeners) {
          cb(e);
        }
      };

      const createWorkspace = vi.fn(
        (container: HTMLElement, options: VelaWorkspaceOptions): VelaWorkspaceLike => {
          const root = document.createElement("div");
          root.className = "vela-workspace";
          cellHostEl = document.createElement("div");
          cellHostEl.className = "vela-cell";
          Object.defineProperty(cellHostEl, "getBoundingClientRect", {
            value: () => ({ left: 0, top: 0, width: 1000, height: 300, right: 1000, bottom: 300 }),
          });

          canvasEl = document.createElement("canvas");
          Object.defineProperty(canvasEl, "getBoundingClientRect", {
            value: () => ({ left: 0, top: 0, width: 800, height: 300, right: 800, bottom: 300 }),
          });
          // Simulate Vela InputController.onMove firing on canvas in target/bubble phase
          canvasEl.addEventListener("pointermove", (e) => {
            const x = e.clientX;
            if (x > 800) {
              emitCrosshair({ time: null, paneKind: null });
              return;
            }
            if (x > 550) {
              emitCrosshair({ time: null, paneKind: "price" });
              return;
            }
            const idx = Math.max(0, Math.min(4, Math.round((x - 100) / 100)));
            const bar = customBars[idx];
            emitCrosshair({ time: bar ? bar.time : null, paneKind: "price" });
          });

          legendEl = document.createElement("div");
          legendEl.className = "vela-legend";
          legendEl.textContent = "BTCUSDT";

          cellHostEl.appendChild(canvasEl);
          cellHostEl.appendChild(legendEl);
          root.appendChild(cellHostEl);
          container.appendChild(root);
          ensureTalariaWorkspaceChromeRegistered();
          mountFakeVelaTopbar(root, {});

          const realBars = customBars.filter(
            (b) =>
              !(
                b.volume === undefined &&
                b.open === b.high &&
                b.high === b.low &&
                b.low === b.close
              ),
          );
          const visibleFrom = realBars[0]?.time ?? BASE_TS;
          const visibleTo = realBars[realBars.length - 1]?.time ?? BASE_TS;

          const chart = {
            on: vi.fn(() => () => {}),
            bars: () => customBars,
            setMarket: vi.fn(async () => {}),
            setVisibleRange: vi.fn(),
            ready: vi.fn(async () => {}),
            data: { registerProvider: vi.fn() },
            renderer: {
              supports: vi.fn(() => true),
              set: rendererSet,
              getVisibleRange: () => ({ from: visibleFrom, to: visibleTo }),
              onClick: vi.fn(() => () => {}),
              onCrosshairMove: (
                cb: (e: { time: number | null; paneKind?: string | null }) => void,
              ) => {
                crosshairListeners.add(cb);
                return () => crosshairListeners.delete(cb);
              },
              onViewportChange: vi.fn(() => () => {}),
            },
            drawings: {
              supported: true,
              all: () => [],
              add: vi.fn(),
              update: vi.fn(),
              remove: vi.fn(),
              select: vi.fn(),
              setSelection: vi.fn(),
              getTool: () => null,
              setTool: vi.fn(),
              getMode: () => null,
              setMode: vi.fn(),
              getSnapMode: () => "off",
              setSnapMode: vi.fn(),
              getStayMode: () => false,
              setStayMode: vi.fn(),
              canUndo: () => false,
              canRedo: () => false,
              undo: vi.fn(),
              redo: vi.fn(),
              fromJSON: vi.fn(),
              toJSON: () => ({ version: 1, drawings: [] }),
            },
          };

          const cell = {
            id: "c1",
            symbol: options.cells?.c1?.symbol ?? "BINANCE:BTC-USDT-PERP",
            timeframe: options.cells?.c1?.timeframe ?? "60",
            host: cellHostEl,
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
              state: {
                active: false,
                playing: false,
                cursorTime: null,
                remaining: 0,
                nextTime: null,
                intervalMs: 1000,
              },
              bounds: null,
              on: vi.fn(() => () => {}),
            } as unknown as VelaWorkspaceLike["replay"],
            cells: () => [cell as unknown as ReturnType<VelaWorkspaceLike["cells"]>[number]],
            active: cell as unknown as VelaWorkspaceLike["active"],
            chart: chart as unknown as VelaWorkspaceLike["chart"],
            setTheme: vi.fn(),
            setLocale: vi.fn(),
            setLayout: vi.fn(),
            on: vi.fn(() => () => {}),
            getState: vi.fn(() => ({ version: 1 as const, layout: "1", charts: [] })),
            applyState: vi.fn(),
            toast: vi.fn(),
            destroy: vi.fn(),
          };
        },
      );

      return {
        createWorkspace,
        rendererSet,
        emitCrosshair,
        getCanvas: () => canvasEl,
        getHost: () => cellHostEl,
        getLegend: () => legendEl,
      };
    }

    // Standard 5 bars mapped at x = 100, 200, 300, 400, 500 (right whitespace 550..800, price axis 800..1000)
    const ohlcvBars = SAMPLE_BARS.map((b) => ({
      time: b.tsEvent,
      open: Number(b.open),
      high: Number(b.high),
      low: Number(b.low),
      close: Number(b.close),
      volume: Number(b.volume),
    }));

    const { gatewayClient, ctx } = makeGatewayClientAndContext({
      locale: "en",
      theme: "dark",
      online: false,
    });
    const ws = makeRealisticCanvasWorkspace(ohlcvBars);

    render(
      <WorkbenchContext.Provider value={ctx}>
        <VelaWorkbenchHost
          gatewayClient={gatewayClient}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="en"
          canMountWorkspace={() => true}
          createWorkspace={ws.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    const canvas = ws.getCanvas();
    const cellHost = ws.getHost();
    const legend = ws.getLegend();
    fireEvent.click(screen.getByTestId("wakeup-composer-trigger"));
    fireEvent.click(screen.getByTestId("wakeup-pick-start-btn"));
    const rangeBtn = screen.getByTestId("wakeup-range-mode-btn");

    // 1. Two-click mode with movedPx === 0 (at x=400 where hostRect linear ratio would disagree with crosshair)
    fireEvent.click(rangeBtn);
    expect(rangeBtn.getAttribute("aria-pressed")).toBe("true");
    expect(cellHost.classList.contains("is-range-picking")).toBe(true);
    expect(ws.rendererSet).toHaveBeenCalledWith(
      "crosshairOverride",
      expect.objectContaining({ vertical: true, horizontal: false }),
    );

    act(() => {
      fireEvent.pointerMove(canvas, { clientX: 400 });
      fireEvent.pointerDown(canvas, { button: 0, clientX: 400, pointerType: "mouse" });
      fireEvent.pointerUp(document, { button: 0, clientX: 400, pointerType: "mouse" });
    });
    // Must stay in rangePickMode after 1st click and select bar 3
    expect(rangeBtn.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("wakeup-selection-pill").textContent).toContain("Single Bar");

    // Hover to x=100 (bar 0) -> live preview highlight spans bar 0..bar 3
    ws.rendererSet.mockClear();
    act(() => {
      fireEvent.pointerMove(canvas, { clientX: 100 });
    });
    expect(ws.rendererSet).toHaveBeenCalledWith(
      "highlights",
      [expect.objectContaining({ from: BASE_TS, to: BASE_TS + 4 * STEP_MS })],
    );

    // 2nd click at x=100 -> completes 4 Bars (0..3) and exits rangePickMode
    act(() => {
      fireEvent.pointerDown(canvas, { button: 0, clientX: 100, pointerType: "mouse" });
      fireEvent.pointerUp(document, { button: 0, clientX: 100, pointerType: "mouse" });
    });
    expect(rangeBtn.getAttribute("aria-pressed")).toBe("false");
    expect(cellHost.classList.contains("is-range-picking")).toBe(false);
    expect(ws.rendererSet).toHaveBeenCalledWith("crosshairOverride", null);
    expect(screen.getByTestId("wakeup-selection-pill").textContent).toContain("4 Bars");

    // 2. Range-Pick drag across calibrated canvas into right whitespace (x=200 bar 1 -> x=700 whitespace)
    fireEvent.click(rangeBtn);
    act(() => {
      fireEvent.pointerMove(canvas, { clientX: 200 });
      fireEvent.pointerDown(canvas, { button: 0, clientX: 200, pointerType: "mouse" });
      fireEvent.pointerMove(canvas, { clientX: 400 });
      fireEvent.pointerMove(canvas, { clientX: 700 });
      fireEvent.pointerUp(document, { button: 0, clientX: 700, pointerType: "mouse" });
    });
    expect(rangeBtn.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByTestId("wakeup-selection-pill").textContent).toContain("4 Bars");
    expect(ws.rendererSet).toHaveBeenCalledWith(
      "highlights",
      [expect.objectContaining({ from: BASE_TS + STEP_MS, to: BASE_TS + 5 * STEP_MS })],
    );

    // 3. Guards: non-canvas legend click & price-axis click do not trigger selection; Escape & pointercancel cancel cleanly
    fireEvent.click(rangeBtn);
    fireEvent.click(screen.getByTestId("wakeup-clear-selection-btn"));
    act(() => {
      fireEvent.pointerDown(legend, { button: 0, clientX: 200, pointerType: "mouse" });
      fireEvent.pointerUp(document, { button: 0, clientX: 200, pointerType: "mouse" });
    });
    expect(rangeBtn.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("wakeup-selection-pill").textContent).not.toContain("Single Bar");

    act(() => {
      fireEvent.pointerMove(canvas, { clientX: 900 });
      fireEvent.pointerDown(canvas, { button: 0, clientX: 900, pointerType: "mouse" });
      fireEvent.pointerUp(document, { button: 0, clientX: 900, pointerType: "mouse" });
    });
    expect(rangeBtn.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("wakeup-selection-pill").textContent).not.toContain("Single Bar");

    // Start drag then fire pointercancel -> subsequent pointerMove must not mutate highlights
    act(() => {
      fireEvent.pointerMove(canvas, { clientX: 100 });
      fireEvent.pointerDown(canvas, { button: 0, clientX: 100, pointerType: "mouse" });
      fireEvent.pointerCancel(document);
    });
    ws.rendererSet.mockClear();
    act(() => {
      fireEvent.pointerMove(canvas, { clientX: 400 });
    });
    expect(ws.rendererSet).not.toHaveBeenCalledWith("highlights", expect.anything());

    // Escape exits rangePickMode and closes pick banner
    act(() => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(screen.queryByTestId("wakeup-pick-banner")).toBeNull();
    expect(cellHost.classList.contains("is-range-picking")).toBe(false);

    // 4. Invisible gap slots inside chart.bars() are ignored when computing barCount
    cleanup();
    const barsWithGapSlots = [
      ohlcvBars[0]!,
      { time: BASE_TS + STEP_MS, open: 95050, high: 95050, low: 95050, close: 95050 },
      { time: BASE_TS + 2 * STEP_MS, open: 95050, high: 95050, low: 95050, close: 95050 },
      { ...ohlcvBars[3]!, time: BASE_TS + 3 * STEP_MS },
      { ...ohlcvBars[4]!, time: BASE_TS + 4 * STEP_MS },
    ];
    const wsGap = makeRealisticCanvasWorkspace(barsWithGapSlots);
    const gapSetup = makeGatewayClientAndContext({ locale: "en", theme: "dark", online: false });
    render(
      <WorkbenchContext.Provider value={gapSetup.ctx}>
        <VelaWorkbenchHost
          gatewayClient={gapSetup.gatewayClient}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="en"
          canMountWorkspace={() => true}
          createWorkspace={wsGap.createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );
    const gapCanvas = wsGap.getCanvas();
    act(() => {
      fireEvent.pointerMove(gapCanvas, { clientX: 100 });
      fireEvent.pointerDown(gapCanvas, { button: 0, clientX: 100, shiftKey: true, pointerType: "mouse" });
      fireEvent.pointerMove(gapCanvas, { clientX: 500 });
      fireEvent.pointerUp(document, { button: 0, clientX: 500, pointerType: "mouse" });
    });
    // Direct Shift+drag populates the selection without interrupting normal viewing
    fireEvent.click(screen.getByTestId("wakeup-composer-trigger"));
    expect(screen.getByTestId("wakeup-selection-pill").textContent).toContain("3 Bars");
  });

  // [medium][regression] Source: user report "我的鼠标移到无K线区域，框图会反向"
  // Fake workspace replaces browser WebGL/2D canvas while modeling real Vela + RendererControl
  // surface (`chart.getVisibleRange()`, `chart.on("viewport:changed")`, right-offset whitespace).
  it("clamps range selection box to the boundary bar without reversing when pointer moves into barless whitespace", async () => {
    const DAY_MS = 86_400_000;
    const T0 = Date.UTC(2026, 9, 11); // 2026-10-11 .. 2026-12-09 (60 daily bars)
    const sixtyBars = Array.from({ length: 60 }, (_, i) => ({
      time: T0 + i * DAY_MS,
      open: 50_000 + i * 10,
      high: 50_100 + i * 10,
      low: 49_900 + i * 10,
      close: 50_050 + i * 10,
      volume: 100 + i,
    }));

    const crosshairListeners = new Set<
      (e: { time: number | null; paneKind?: string | null; logical?: number | null }) => void
    >();
    const chartEventListeners = new Map<string, Set<(payload?: unknown) => void>>();
    const rendererSet = vi.fn();
    let canvasEl!: HTMLCanvasElement;
    // Mutable viewport: logical index at x = 0 (`leftLogical`), 10px per bar, plot width 800, price axis 800..900
    let leftLogical = -20; // initially bars 0..59 sit at x = 200..790
    const pxPerBar = 10;
    const plotWidth = 800;

    const xToLogical = (x: number) => leftLogical + x / pxPerBar;

    const createWorkspace = vi.fn(
      (container: HTMLElement, options: VelaWorkspaceOptions): VelaWorkspaceLike => {
        const root = document.createElement("div");
        const cellHostEl = document.createElement("div");
        Object.defineProperty(cellHostEl, "getBoundingClientRect", {
          value: () => ({ left: 0, top: 0, width: 900, height: 300, right: 900, bottom: 300 }),
        });

        canvasEl = document.createElement("canvas");
        Object.defineProperty(canvasEl, "getBoundingClientRect", {
          value: () => ({ left: 0, top: 0, width: 900, height: 300, right: 900, bottom: 300 }),
        });
        canvasEl.addEventListener("pointermove", (e) => {
          const x = e.clientX;
          if (x > plotWidth) {
            for (const cb of crosshairListeners) cb({ time: null, paneKind: null, logical: null });
            return;
          }
          const logical = Math.round(xToLogical(x));
          const onBar = logical >= 0 && logical < sixtyBars.length;
          const time = onBar ? sixtyBars[logical]!.time : null;
          for (const cb of crosshairListeners) {
            cb({ time, paneKind: "price", logical });
          }
        });

        cellHostEl.appendChild(canvasEl);
        root.appendChild(cellHostEl);
        container.appendChild(root);
        ensureTalariaWorkspaceChromeRegistered();
        mountFakeVelaTopbar(root, {});

        const chart = {
          on: vi.fn((event: string, cb: (payload?: unknown) => void) => {
            if (!chartEventListeners.has(event)) chartEventListeners.set(event, new Set());
            chartEventListeners.get(event)!.add(cb);
            return () => chartEventListeners.get(event)?.delete(cb);
          }),
          bars: () => sixtyBars,
          getVisibleRange: () => {
            const fromIdx = Math.max(0, Math.ceil(xToLogical(0)));
            const toIdx = Math.min(sixtyBars.length - 1, Math.floor(xToLogical(plotWidth)));
            return toIdx >= fromIdx
              ? { from: sixtyBars[fromIdx]!.time, to: sixtyBars[toIdx]!.time }
              : null;
          },
          setMarket: vi.fn(async () => {}),
          setVisibleRange: vi.fn(),
          ready: vi.fn(async () => {}),
          data: { registerProvider: vi.fn() },
          // Mirrors real RendererControl (no getVisibleRange / onViewportChange on renderer itself)
          renderer: {
            supports: vi.fn(() => true),
            set: rendererSet,
            clientXToLogical: (clientX: number) => xToLogical(clientX),
            onClick: vi.fn(() => () => {}),
            onCrosshairMove: (
              cb: (e: {
                time: number | null;
                paneKind?: string | null;
                logical?: number | null;
              }) => void,
            ) => {
              crosshairListeners.add(cb);
              return () => crosshairListeners.delete(cb);
            },
          },
          drawings: {
            supported: true,
            all: () => [],
            add: vi.fn(),
            update: vi.fn(),
            remove: vi.fn(),
            select: vi.fn(),
            setSelection: vi.fn(),
            getTool: () => null,
            setTool: vi.fn(),
            getMode: () => null,
            setMode: vi.fn(),
            getSnapMode: () => "off",
            setSnapMode: vi.fn(),
            getStayMode: () => false,
            setStayMode: vi.fn(),
            canUndo: () => false,
            canRedo: () => false,
            undo: vi.fn(),
            redo: vi.fn(),
            fromJSON: vi.fn(),
            toJSON: () => ({ version: 1, drawings: [] }),
          },
        };

        const cell = {
          id: "c1",
          symbol: options.cells?.c1?.symbol ?? "BINANCE:BTC-USDT-PERP",
          timeframe: "1D",
          host: cellHostEl,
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
            state: {
              active: false,
              playing: false,
              cursorTime: null,
              remaining: 0,
              nextTime: null,
              intervalMs: 1000,
            },
            bounds: null,
            on: vi.fn(() => () => {}),
          } as unknown as VelaWorkspaceLike["replay"],
          cells: () => [cell as unknown as ReturnType<VelaWorkspaceLike["cells"]>[number]],
          active: cell as unknown as VelaWorkspaceLike["active"],
          chart: chart as unknown as VelaWorkspaceLike["chart"],
          setTheme: vi.fn(),
          setLocale: vi.fn(),
          setLayout: vi.fn(),
          on: vi.fn(() => () => {}),
          getState: vi.fn(() => ({ version: 1 as const, layout: "1", charts: [] })),
          applyState: vi.fn(),
          toast: vi.fn(),
          destroy: vi.fn(),
        };
      },
    );

    const { gatewayClient, ctx } = makeGatewayClientAndContext({
      locale: "en",
      theme: "dark",
      online: false,
    });

    render(
      <WorkbenchContext.Provider value={ctx}>
        <VelaWorkbenchHost
          gatewayClient={gatewayClient}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="en"
          canMountWorkspace={() => true}
          createWorkspace={createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    // Pre-pan hover at x = 620 when bar 42 (11-22) is at x = 620 (seeds calibration before pan)
    act(() => {
      fireEvent.pointerMove(canvasEl, { clientX: 620 });
    });

    // User pans chart left so bars 20..59 occupy x = 0..390 and x = 400..800 is empty future whitespace!
    leftLogical = 20;
    for (const cb of chartEventListeners.get("viewport:changed") ?? []) {
      cb({ from: sixtyBars[20]!.time, to: sixtyBars[59]!.time });
    }

    // 1. Two-click range pick: 1st click on bar 42 (11-22 at x = 220), then move & click into empty whitespace (12-25 at x = 550)
    fireEvent.click(screen.getByTestId("wakeup-composer-trigger"));
    fireEvent.click(screen.getByTestId("wakeup-pick-start-btn"));
    const rangeBtn = screen.getByTestId("wakeup-range-mode-btn");
    fireEvent.click(rangeBtn);
    act(() => {
      fireEvent.pointerMove(canvasEl, { clientX: 220 });
      fireEvent.pointerDown(canvasEl, { button: 0, clientX: 220, pointerType: "mouse" });
      fireEvent.pointerUp(document, { button: 0, clientX: 220, pointerType: "mouse" });
    });

    rendererSet.mockClear();
    // Fast move straight from bar 42 (x = 220) into empty future whitespace (x = 550 -> logical 75 >= 60)
    act(() => {
      fireEvent.pointerMove(canvasEl, { clientX: 550 });
    });
    expect(rendererSet).toHaveBeenCalledWith("highlights", [
      expect.objectContaining({
        from: sixtyBars[42]!.time,
        to: sixtyBars[59]!.time + DAY_MS,
      }),
    ]);

    // 2nd click inside empty future whitespace (x = 550) must commit [bar 42 .. bar 59] (18 Bars), NEVER reversing left of bar 42
    act(() => {
      fireEvent.pointerDown(canvasEl, { button: 0, clientX: 550, pointerType: "mouse" });
      fireEvent.pointerUp(document, { button: 0, clientX: 550, pointerType: "mouse" });
    });
    expect(screen.getByTestId("wakeup-selection-pill").textContent).toContain("18 Bars");
    expect(screen.getByTestId("wakeup-selection-pill").textContent).toContain(
      `${formatLocalMinuteLabel(sixtyBars[42]!.time)} ~ ${formatLocalMinuteLabel(sixtyBars[59]!.time)}`,
    );

    // 2. Shift-drag from bar 42 (x = 220) into right whitespace (x = 550) and past plot onto price axis (x = 860)
    rendererSet.mockClear();
    act(() => {
      fireEvent.pointerMove(canvasEl, { clientX: 220 });
      fireEvent.pointerDown(canvasEl, { button: 0, clientX: 220, shiftKey: true, pointerType: "mouse" });
      fireEvent.pointerMove(canvasEl, { clientX: 550 });
      fireEvent.pointerMove(canvasEl, { clientX: 860 });
      fireEvent.pointerUp(document, { button: 0, clientX: 860, pointerType: "mouse" });
    });
    expect(screen.getByTestId("wakeup-selection-pill").textContent).toContain("18 Bars");
    expect(screen.getByTestId("wakeup-selection-pill").textContent).toContain(
      `${formatLocalMinuteLabel(sixtyBars[42]!.time)} ~ ${formatLocalMinuteLabel(sixtyBars[59]!.time)}`,
    );

    // 3. Pan right so left pre-history whitespace occupies x = 0..250 (`leftLogical = -25`), drag left into pre-history whitespace
    leftLogical = -25;
    for (const cb of chartEventListeners.get("viewport:changed") ?? []) {
      cb({ from: sixtyBars[0]!.time, to: sixtyBars[54]!.time });
    }
    act(() => {
      // Bar 5 is at x = 300; drag left into pre-history whitespace x = 80 (logical = -17 < 0)
      fireEvent.pointerMove(canvasEl, { clientX: 300 });
      fireEvent.pointerDown(canvasEl, { button: 0, clientX: 300, shiftKey: true, pointerType: "mouse" });
      fireEvent.pointerMove(canvasEl, { clientX: 80 });
      fireEvent.pointerUp(document, { button: 0, clientX: 80, pointerType: "mouse" });
    });
    expect(screen.getByTestId("wakeup-selection-pill").textContent).toContain("6 Bars");
    expect(screen.getByTestId("wakeup-selection-pill").textContent).toContain(
      `${formatLocalMinuteLabel(sixtyBars[0]!.time)} ~ ${formatLocalMinuteLabel(sixtyBars[5]!.time)}`,
    );
  });

  // [medium][regression] Source: user report "我的鼠标移到无K线区域，框图会反向"
  // Fake minimal renderer omits `clientXToLogical` and `CrosshairEvent.logical` to verify
  // viewport-pan calibration invalidation and single-anchor whitespace directional clamping.
  it("preserves range direction in barless whitespace after a viewport pan even on renderers without logical coordinate hooks", () => {
    const DAY_MS = 86_400_000;
    const T0 = Date.UTC(2026, 9, 11); // 60 daily bars: 10-11 .. 12-09
    const sixtyBars = Array.from({ length: 60 }, (_, i) => ({
      time: T0 + i * DAY_MS,
      open: 50_000 + i * 10,
      high: 50_100 + i * 10,
      low: 49_900 + i * 10,
      close: 50_050 + i * 10,
      volume: 100 + i,
    }));

    const crosshairListeners = new Set<
      (e: { time: number | null; paneKind?: string | null }) => void
    >();
    const chartEventListeners = new Map<string, Set<(payload?: unknown) => void>>();
    const rendererSet = vi.fn();
    let canvasEl!: HTMLCanvasElement;
    let leftLogical = -15; // before pan: bar 22 (11-02) is at x = 370, bar 42 (11-22) is at x = 570
    const pxPerBar = 10;
    const plotWidth = 800;
    const xToLogical = (x: number) => leftLogical + x / pxPerBar;

    const createWorkspace = vi.fn(
      (container: HTMLElement, options: VelaWorkspaceOptions): VelaWorkspaceLike => {
        const root = document.createElement("div");
        const cellHostEl = document.createElement("div");
        Object.defineProperty(cellHostEl, "getBoundingClientRect", {
          value: () => ({ left: 0, top: 0, width: 950, height: 300, right: 950, bottom: 300 }),
        });

        canvasEl = document.createElement("canvas");
        Object.defineProperty(canvasEl, "getBoundingClientRect", {
          value: () => ({ left: 0, top: 0, width: 950, height: 300, right: 950, bottom: 300 }),
        });
        canvasEl.addEventListener("pointermove", (e) => {
          const x = e.clientX;
          if (x > plotWidth) {
            for (const cb of crosshairListeners) cb({ time: null, paneKind: null });
            return;
          }
          const logical = Math.round(xToLogical(x));
          const onBar = logical >= 0 && logical < sixtyBars.length;
          const time = onBar ? sixtyBars[logical]!.time : null;
          for (const cb of crosshairListeners) cb({ time, paneKind: "price" });
        });

        cellHostEl.appendChild(canvasEl);
        root.appendChild(cellHostEl);
        container.appendChild(root);
        ensureTalariaWorkspaceChromeRegistered();
        mountFakeVelaTopbar(root, {});

        const chart = {
          on: vi.fn((event: string, cb: (payload?: unknown) => void) => {
            if (!chartEventListeners.has(event)) chartEventListeners.set(event, new Set());
            chartEventListeners.get(event)!.add(cb);
            return () => chartEventListeners.get(event)?.delete(cb);
          }),
          bars: () => sixtyBars,
          getVisibleRange: () => {
            const fromIdx = Math.max(0, Math.ceil(xToLogical(0)));
            const toIdx = Math.min(sixtyBars.length - 1, Math.floor(xToLogical(plotWidth)));
            return toIdx >= fromIdx
              ? { from: sixtyBars[fromIdx]!.time, to: sixtyBars[toIdx]!.time }
              : null;
          },
          setMarket: vi.fn(async () => {}),
          setVisibleRange: vi.fn(),
          ready: vi.fn(async () => {}),
          data: { registerProvider: vi.fn() },
          renderer: {
            supports: vi.fn(() => true),
            set: rendererSet,
            onClick: vi.fn(() => () => {}),
            onCrosshairMove: (
              cb: (e: { time: number | null; paneKind?: string | null }) => void,
            ) => {
              crosshairListeners.add(cb);
              return () => crosshairListeners.delete(cb);
            },
          },
          drawings: {
            supported: true,
            all: () => [],
            add: vi.fn(),
            update: vi.fn(),
            remove: vi.fn(),
            select: vi.fn(),
            setSelection: vi.fn(),
            getTool: () => null,
            setTool: vi.fn(),
            getMode: () => null,
            setMode: vi.fn(),
            getSnapMode: () => "off",
            setSnapMode: vi.fn(),
            getStayMode: () => false,
            setStayMode: vi.fn(),
            canUndo: () => false,
            canRedo: () => false,
            undo: vi.fn(),
            redo: vi.fn(),
            fromJSON: vi.fn(),
            toJSON: () => ({ version: 1, drawings: [] }),
          },
        };

        const cell = {
          id: "c1",
          symbol: options.cells?.c1?.symbol ?? "BINANCE:BTC-USDT-PERP",
          timeframe: "1D",
          host: cellHostEl,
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
            state: {
              active: false,
              playing: false,
              cursorTime: null,
              remaining: 0,
              nextTime: null,
              intervalMs: 1000,
            },
            bounds: null,
            on: vi.fn(() => () => {}),
          } as unknown as VelaWorkspaceLike["replay"],
          cells: () => [cell as unknown as ReturnType<VelaWorkspaceLike["cells"]>[number]],
          active: cell as unknown as VelaWorkspaceLike["active"],
          chart: chart as unknown as VelaWorkspaceLike["chart"],
          setTheme: vi.fn(),
          setLocale: vi.fn(),
          setLayout: vi.fn(),
          on: vi.fn(() => () => {}),
          getState: vi.fn(() => ({ version: 1 as const, layout: "1", charts: [] })),
          applyState: vi.fn(),
          toast: vi.fn(),
          destroy: vi.fn(),
        };
      },
    );

    const { gatewayClient, ctx } = makeGatewayClientAndContext({
      locale: "en",
      theme: "dark",
      online: false,
    });

    render(
      <WorkbenchContext.Provider value={ctx}>
        <VelaWorkbenchHost
          gatewayClient={gatewayClient}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="en"
          canMountWorkspace={() => true}
          createWorkspace={createWorkspace}
        />
      </WorkbenchContext.Provider>,
    );

    // Seed pre-pan calibration at x = 370 (bar 22 = 11-02) and x = 670 (bar 52 = 12-02)
    act(() => {
      fireEvent.pointerMove(canvasEl, { clientX: 370 });
      fireEvent.pointerMove(canvasEl, { clientX: 670 });
    });

    // Pan chart left so bars 0..59 sit at x = 0..590 and x = 600..800 is barless future whitespace
    leftLogical = 0;
    for (const cb of chartEventListeners.get("viewport:changed") ?? []) {
      cb({ from: sixtyBars[0]!.time, to: sixtyBars[59]!.time });
    }

    // Enter rangePickMode, touch ONLY bar 42 (11-22 at x = 420), then move directly into future whitespace (x = 700)
    fireEvent.click(screen.getByTestId("wakeup-composer-trigger"));
    fireEvent.click(screen.getByTestId("wakeup-pick-start-btn"));
    const rangeBtn = screen.getByTestId("wakeup-range-mode-btn");
    fireEvent.click(rangeBtn);
    act(() => {
      fireEvent.pointerMove(canvasEl, { clientX: 420 });
      fireEvent.pointerDown(canvasEl, { button: 0, clientX: 420, pointerType: "mouse" });
      fireEvent.pointerUp(document, { button: 0, clientX: 420, pointerType: "mouse" });
    });

    rendererSet.mockClear();
    act(() => {
      fireEvent.pointerMove(canvasEl, { clientX: 700 });
    });
    expect(rendererSet).toHaveBeenCalledWith("highlights", [
      expect.objectContaining({
        from: sixtyBars[42]!.time,
        to: sixtyBars[59]!.time + DAY_MS,
      }),
    ]);

    act(() => {
      fireEvent.pointerDown(canvasEl, { button: 0, clientX: 700, pointerType: "mouse" });
      fireEvent.pointerUp(document, { button: 0, clientX: 700, pointerType: "mouse" });
    });
    expect(screen.getByTestId("wakeup-selection-pill").textContent).toContain("18 Bars");
    expect(screen.getByTestId("wakeup-selection-pill").textContent).toContain(
      `${formatLocalMinuteLabel(sixtyBars[42]!.time)} ~ ${formatLocalMinuteLabel(sixtyBars[59]!.time)}`,
    );
  });
});
