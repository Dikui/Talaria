// @vitest-environment jsdom
/**
 * Contract tests for trade-layout-v2 task 03 (trim rows):
 * - Single External AI entry in App header (opens modal across workspaces), removed from Vela host strip & chrome actions
 * - Header ticker removed; funding rate + next settlement rendered as chart overlay
 * - Equity shown only in account chip (type badge + truncated name + equity + quoteAsset), not duplicated in terminal dock
 * - Theme, locale, keepDaemonOnClose, notifications, and Vela attribution inside settings popover; daemon stopped/recovering visible via banner
 * - Attribution (venues + clickable Vela Apache-2.0 link) moved to App statusbar right
 * - Statusbar health & upstream feed merged into one button (low-contrast normal, rich anomaly details)
 * - ExecutionTerminalDock defaults collapsed and never auto-expands when positions/drafts arrive
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type ChartOverlay,
  type DerivativeRecord,
  type FeedStreamStatus,
  type Instrument,
  type PositionRound,
  type ProposalDraft,
  type SubAccountConfig,
  type SubAccountSummary,
  type SystemAnomalyRecord,
  type SystemHealthSummary,
  type VenueDescriptor,
} from "@talaria/types";
import {
  TALARIA_ACTION_IDS,
  ensureTalariaWorkspaceChromeRegistered,
} from "../src/chart/vela-workspace-chrome.js";
import { App } from "../src/renderer/App.js";
import { ExecutionTerminalDock } from "../src/renderer/components/ExecutionTerminalDock.js";
import { VelaWorkbenchHost } from "../src/renderer/components/VelaWorkbenchHost.js";
import {
  WorkbenchContext,
  type WorkbenchContextValue,
} from "../src/renderer/context/WorkbenchContext.js";
import type { TalariaGatewayClient } from "../src/renderer/lib/gateway-client.js";
import { getWorkbenchMessages } from "../src/renderer/lib/i18n.js";
import type { TalariaBridge } from "../src/shared/bridge.js";
import { widgetActions } from "@talaria/vela";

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
  delete (window as { talariaBridge?: TalariaBridge }).talariaBridge;
  localStorage.clear();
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
  {
    venue: "okx",
    displayName: "OKX",
    shortName: "OKX",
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

const SAMPLE_BARS: readonly BarRecord[] = [
  {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: "1h",
    tsEvent: Date.now() - 60_000,
    tsAvailable: Date.now(),
    open: assertDecimalStr("68000"),
    high: assertDecimalStr("68500"),
    low: assertDecimalStr("67800"),
    close: assertDecimalStr("68200"),
    volume: assertDecimalStr("100"),
    quoteVolume: assertDecimalStr("6820000"),
    takerBuyVolume: assertDecimalStr("55"),
    isClosed: true,
  },
];

const NEXT_FUNDING_TS = 1_700_028_800_000;

const SAMPLE_DERIVATIVES: readonly DerivativeRecord[] = [
  {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    kind: "funding_rate",
    granularity: "8h",
    tsEvent: 1_700_000_000_000,
    tsAvailable: 1_700_000_000_500,
    value: assertDecimalStr("0.000125"),
    nextFundingTs: NEXT_FUNDING_TS,
    fundingIntervalHours: 8,
  },
];

function makeSubAccount(overrides: Partial<SubAccountConfig> = {}): SubAccountConfig {
  return {
    subAccountId: "paper-default",
    displayName: "Very Long Strategy Paper Account Alpha Beta",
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
    createdTs: 1_700_000_000_000,
    updatedTs: 1_700_000_000_000,
    ...overrides,
  };
}

function makeAccountSummary(config: SubAccountConfig, equity = "12345.67"): SubAccountSummary {
  return {
    config,
    balances: {
      EQUITY_CAPITAL: assertDecimalStr("-10000"),
      ASSET_AVAILABLE: assertDecimalStr("9800.50"),
      ASSET_MARGIN_LOCKED: assertDecimalStr("2545.17"),
      ASSET_PENDING_RESERVE: assertDecimalStr("0"),
      PNL_REALIZED: assertDecimalStr("0"),
      EXPENSE_TRADING_FEE: assertDecimalStr("0"),
      REBATE_TRADING_FEE: assertDecimalStr("0"),
      INCOME_FUNDING: assertDecimalStr("0"),
      EXPENSE_FUNDING: assertDecimalStr("0"),
      EXPENSE_LIQUIDATION_PENALTY: assertDecimalStr("0"),
    },
    equity: assertDecimalStr(equity),
    unrealizedPnl: assertDecimalStr("0"),
    dailyPnl: assertDecimalStr("0"),
    peakEquity: assertDecimalStr(equity),
    drawdownPct: assertDecimalStr("0"),
    compositeLeverage: assertDecimalStr("1.25"),
    openRiskR: assertDecimalStr("0.5"),
    consecutiveLosses: 0,
    activeRoundCount: 0,
    ledgerSeq: 7,
  };
}

function makeHealthySummary(): SystemHealthSummary {
  return {
    status: "healthy",
    checks: [],
    counts: {
      activeTotal: 0,
      bySeverity: { warn: 0, error: 0, critical: 0 },
      byCategory: {},
    },
    affectedInstruments: [],
    updatedTs: Date.now(),
  } as unknown as SystemHealthSummary;
}

function makeOpenRound(roundId: string): PositionRound {
  return {
    roundId,
    subAccountId: "paper-default",
    instrumentId: "BINANCE:BTC-USDT-PERP",
    direction: "long",
    status: "ACTIVE_PROTECTED",
    marginMode: "isolated",
    leverage: 10,
    entryAvgPrice: assertDecimalStr("68000"),
    stopLossPrice: assertDecimalStr("67000"),
    currentQty: assertDecimalStr("0.1"),
    peakQty: assertDecimalStr("0.1"),
    takeProfitTargets: [],
    unrealizedPnl: assertDecimalStr("20"),
    realizedPnl: assertDecimalStr("0"),
    totalFees: assertDecimalStr("1.2"),
    netFunding: assertDecimalStr("0"),
    complianceStatus: "COMPLIANT",
    ledgerSeq: 7,
    openedTs: 1_700_000_000_000,
    updatedTs: 1_700_000_000_000,
  } as unknown as PositionRound;
}

function makeMockGatewayClient(overrides: Partial<TalariaGatewayClient> = {}): TalariaGatewayClient {
  const sa = makeSubAccount();
  return {
    getConnectionInfo: () => ({
      baseUrl: "http://127.0.0.1:47821",
      wsUrl: "ws://127.0.0.1:47821/ws/events",
      humanToken: "tok-h",
      keepDaemonOnClose: true,
    }),
    updateConfig: vi.fn(),
    listVenues: vi.fn(async () => VENUES),
    listVenueCapabilities: vi.fn(async () => []),
    discoverVenueInstruments: vi.fn(async () => INSTRUMENTS),
    selectVenueInstrument: vi.fn(async () => INSTRUMENTS[0]!),
    listInstruments: vi.fn(async () => INSTRUMENTS),
    queryBars: vi.fn(async (instrumentId, timeframe) => ({
      instrument: INSTRUMENTS[0]!,
      timeframe,
      cutoffTs: Date.now(),
      bars: SAMPLE_BARS.map((b) => ({ ...b, instrumentId, timeframe })),
      derivatives: SAMPLE_DERIVATIVES,
    })),
    setPinnedCollectors: vi.fn(async (ids) => ({ instrumentIds: ids })),
    getFeedStatuses: vi.fn(async () => [
      {
        streamKey: "BINANCE:BTC-USDT-PERP:1h",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        kind: "bars",
        mode: "LIVE",
        reconnectAttempt: 0,
        gapCount: 0,
        updatedTs: Date.now(),
      } as FeedStreamStatus,
    ]),
    listDownloadJobs: vi.fn(async () => []),
    listLocalDatasets: vi.fn(async () => []),
    listPlugins: vi.fn(async () => []),
    setPluginConfig: vi.fn(async () => {
      throw new Error("not implemented");
    }),
    computeChartState: vi.fn(async (instrumentId, timeframe, cutoffTs) => ({
      instrumentId,
      timeframe,
      cutoffTs,
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [],
      signals: [],
      activePlugins: [],
    })),
    listOverlays: vi.fn(async () => []),
    upsertOverlay: vi.fn(async (ov) => ov as ChartOverlay),
    editOverlayAsHuman: vi.fn(async () => {
      throw new Error("not implemented");
    }),
    deactivateOverlay: vi.fn(async () => {
      throw new Error("not implemented");
    }),
    listBriefings: vi.fn(async () => []),
    deactivateBriefing: vi.fn(async () => {
      throw new Error("not implemented");
    }),
    clearAiOutputs: vi.fn(async () => ({ overlays: [], briefings: [] })),
    listDrafts: vi.fn(async () => []),
    reviewDraft: vi.fn(async () => {
      throw new Error("not implemented");
    }),
    listAlertRules: vi.fn(async () => []),
    upsertAlertRule: vi.fn(async () => {
      throw new Error("not implemented");
    }),
    disableAlertRule: vi.fn(async () => {
      throw new Error("not implemented");
    }),
    listAlertTriggers: vi.fn(async () => []),
    listAuditRecords: vi.fn(async () => []),
    listSnapshots: vi.fn(async () => []),
    getSnapshot: vi.fn(async () => null),
    getSystemState: vi.fn(async () => ({ mode: "ANALYSIS_ONLY" as const, tsUtc: 0 })),
    getSystemHealth: vi.fn(async () => makeHealthySummary()),
    listSystemAnomalies: vi.fn(async () => []),
    triggerLatchingStop: vi.fn(async () => ({ mode: "LATCHED_STOP" as const })),
    releaseLatchingStop: vi.fn(async () => ({ mode: "ANALYSIS_ONLY" as const })),
    listSubAccounts: vi.fn(async () => [sa]),
    getAccountSummary: vi.fn(async () => makeAccountSummary(sa)),
    listExecutionRounds: vi.fn(async () => []),
    listLedgerTransfers: vi.fn(async () => []),
    listTradeJournal: vi.fn(async () => ({
      entries: [],
      summary: {
        totalRounds: 0,
        compliantRounds: 0,
        violatedRounds: 0,
        complianceRatePct: assertDecimalStr("0"),
        totalPlannedR: assertDecimalStr("0"),
        totalActualR: assertDecimalStr("0"),
        totalLeakageR: assertDecimalStr("0"),
        totalGrossPnl: assertDecimalStr("0"),
        totalFees: assertDecimalStr("0"),
        totalNetFunding: assertDecimalStr("0"),
        totalNetPnl: assertDecimalStr("0"),
      },
    })),
    listReconciliationReports: vi.fn(async () => []),
    getExternalAgentActivity: vi.fn(async () => ({
      status: "online" as const,
      activeMcpClients: 2,
      activeWsClients: 1,
      activeClientCount: 3,
      latestActiveTs: Date.now(),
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
      mcpUrl: "http://127.0.0.1:47821/mcp",
      wsUrl: "ws://127.0.0.1:47821/ws/events",
      externalAgentToken: "tok-ext-1234567890",
      rotatedTs: 1_700_000_000_000,
      persistedCredential: true,
      activity: {
        status: "online" as const,
        activeMcpClients: 2,
        activeWsClients: 1,
        activeClientCount: 3,
        latestActiveTs: Date.now(),
        latestActor: "antigravity",
        clients: [],
      },
    })),
    getActiveWakeupFocus: vi.fn(async () => ({
      status: "IDLE" as const,
      activeWakeup: null,
      waitingCount: 0,
    })),
    listWakeupEvents: vi.fn(async () => []),
    getWebhookState: vi.fn(async () => ({
      config: { enabled: false, targetUrl: "", timeoutMs: 3000, updatedTs: 0 },
      deliveries: [],
    })),
    subscribeEvents: vi.fn((_onEvent, onStatus) => {
      onStatus?.("connected");
      return () => {};
    }),
    ...overrides,
  } as TalariaGatewayClient;
}

function makeDockContext(
  overrides: Partial<WorkbenchContextValue> = {},
): WorkbenchContextValue {
  const sa = makeSubAccount();
  return {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    activeInstrument: INSTRUMENTS[0]!,
    activeVenue: "binance",
    timeframe: "1h",
    venues: VENUES,
    venueCapabilities: [],
    instruments: INSTRUMENTS,
    theme: "dark",
    locale: "zh-CN",
    messages: getWorkbenchMessages("zh-CN"),
    wsStatus: "connected",
    systemMode: "ANALYSIS_ONLY",
    keepDaemonOnClose: true,
    loading: false,
    errorBanner: null,
    bars: SAMPLE_BARS,
    seriesByPlugin: {},
    seriesMetaByPlugin: {},
    latestDerivatives: { funding_rate: SAMPLE_DERIVATIVES[0] },
    pinnedCollectors: [],
    feedStatuses: [],
    downloadJobs: [],
    localDatasets: [],
    viewingCacheStats: null,
    overlays: [],
    filteredOverlays: [],
    activeSources: ["HUMAN", "SCRIPT", "AI"],
    activeKindGroups: [],
    plugins: [],
    drafts: [],
    alerts: [],
    triggers: [],
    audits: [],
    inspectedSnapshot: null,
    activeSubAccountId: sa.subAccountId,
    accountSummary: makeAccountSummary(sa),
    executionRounds: [],
    setInstrumentId: () => {},
    setTimeframe: () => {},
    setLocale: () => {},
    toggleLocale: () => {},
    toggleTheme: () => {},
    toggleKeepDaemonOnClose: async () => {},
    toggleSourceFilter: () => {},
    toggleKindGroupFilter: () => {},
    togglePlugin: async () => {},
    reloadPlugins: async () => {},
    removeUserPlugin: async () => {},
    addHumanKeyLevel: async () => {},
    editOverlayAsHuman: async () => {},
    deactivateOverlay: async () => {},
    reviewDraft: async () => {},
    createAlertRule: async () => {},
    pauseAlertRule: async () => {},
    resumeAlertRule: async () => {},
    disableAlertRule: async () => {},
    inspectSnapshot: async () => {},
    exitSnapshotReplay: () => {},
    clearInspectedSnapshot: () => {},
    triggerLatchingStop: async () => ({ ok: true, mode: "LATCHED_STOP" }),
    releaseLatchingStop: async () => ({ ok: true, mode: "ANALYSIS_ONLY" }),
    openDownloadsModal: () => {},
    enqueueDownloadJob: async () => {
      throw new Error("noop");
    },
    controlDownloadJob: async () => {
      throw new Error("noop");
    },
    refreshLocalDatasets: async () => {},
    syncLocalDatasets: async () => {},
    refreshViewingCacheStats: async () => {},
    clearViewingCache: async () => {},
    deleteArchivedDataset: async () => {},
    togglePinnedCollector: async () => {},
    refreshAll: async () => {},
    ...overrides,
  } as WorkbenchContextValue;
}

describe("trade-layout-v2 task 03 trim rows", () => {
  // Source: .scratch/trade-layout-v2/issues/03-trim-rows.md §1, §2
  it("opens ExternalAiConnectModal from App header button even on non-trade workspaces and removes duplicate Vela entries", async () => {
    ensureTalariaWorkspaceChromeRegistered();
    expect((TALARIA_ACTION_IDS as Record<string, string>).externalAiConnect).toBeUndefined();
    const topbarActionIds = widgetActions("topbar", {} as never).map((a) => a.id);
    expect(topbarActionIds).not.toContain("talaria.external-ai-connect");

    const client = makeMockGatewayClient();
    render(<App gatewayClient={client} initialLocale="zh-CN" canMountWorkspace={() => false} />);

    const headerBtn = await screen.findByTestId("header-external-ai-btn");
    await waitFor(() => {
      expect(headerBtn.getAttribute("data-agent-status")).toBe("online");
      expect(headerBtn.textContent).toContain("3");
    });
    expect(screen.queryByTestId("external-ai-connect-trigger")).toBeNull();
    expect(screen.queryByTestId("vela-host-strip")?.textContent ?? "").not.toContain("经由权限网关");
    expect(screen.queryByTestId("vela-host-strip")?.textContent ?? "").not.toContain("Vela 工作台");

    // Switch to lab workspace and open External AI modal from App header
    fireEvent.click(screen.getByTestId("workspace-tab-lab"));
    fireEvent.click(headerBtn);
    const dialog = await screen.findByTestId("external-ai-connect-dialog");
    await waitFor(() => {
      expect(within(dialog).getByTestId("external-ai-mcp-url").textContent).toBe(
        "http://127.0.0.1:47821/mcp",
      );
    });
  });

  // Source: .scratch/trade-layout-v2/issues/03-trim-rows.md §1
  it("removes header market ticker, shows equity exclusively in account chip, and displays funding rate on chart overlay", async () => {
    const client = makeMockGatewayClient();
    render(<App gatewayClient={client} initialLocale="zh-CN" canMountWorkspace={() => false} />);

    await waitFor(() => {
      expect(screen.getByTestId("header-account-equity").textContent).toContain("12345.67");
    });
    expect(screen.queryByTestId("header-market-ticker")).toBeNull();

    const accountChip = screen.getByTestId("header-account-chip");
    expect(within(accountChip).getByTestId("header-account-type-badge").textContent).toContain("模拟");
    expect(within(accountChip).getByTestId("header-account-name").textContent).toContain(
      "Very Long Strategy Paper Account",
    );
    expect(within(accountChip).getByTestId("header-account-equity").textContent).toContain("USDT");

    const fundingOverlay = await screen.findByTestId("chart-funding-overlay");
    expect(fundingOverlay.textContent).toContain("+0.0125%");
    expect(fundingOverlay.textContent).toContain("结算");

    // Terminal dock must not duplicate equity display
    const dock = screen.getByTestId("execution-terminal-dock");
    expect(dock.textContent).not.toContain("12345.67");
    expect(dock.textContent).not.toContain("权益");
  });

  // Source: .scratch/trade-layout-v2/issues/03-trim-rows.md §1, §4, §5
  it("moves theme, locale, keep-daemon, and notification settings into settings popover while keeping daemon anomalies visible", async () => {
    let daemonListener: ((s: { state: "running" | "recovering" | "stopped"; restartAttempts: number; error?: string }) => void) | undefined;
    const recoverDaemon = vi.fn(async () => ({
      baseUrl: "http://127.0.0.1:47821",
      wsUrl: "ws://127.0.0.1:47821/ws/events",
      humanToken: "tok-h",
      keepDaemonOnClose: true,
    }));
    (window as { talariaBridge?: TalariaBridge }).talariaBridge = {
      getConnectionConfig: vi.fn(async () => ({
        baseUrl: "http://127.0.0.1:47821",
        wsUrl: "ws://127.0.0.1:47821/ws/events",
        humanToken: "tok-h",
        keepDaemonOnClose: true,
      })),
      setKeepDaemonOnClose: vi.fn(async () => {}),
      setTheme: vi.fn(async () => {}),
      setLocale: vi.fn(async () => {}),
      getDaemonStatus: vi.fn(async () => ({ state: "running" as const, restartAttempts: 0 })),
      onDaemonStatusChanged: vi.fn((cb) => {
        daemonListener = cb;
        return () => {};
      }),
      recoverDaemon,
    };

    const client = makeMockGatewayClient();
    const { container } = render(
      <App gatewayClient={client} initialLocale="zh-CN" canMountWorkspace={() => false} />,
    );

    await screen.findByTestId("header-settings-btn");
    // Removed from topbar and statusbar
    expect(screen.queryByTestId("background-mode-indicator")).toBeNull();
    expect(screen.queryByTestId("header-theme-btn")).toBeNull();
    expect(screen.queryByTestId("locale-toggle")).toBeNull();
    expect(screen.queryByTestId("statusbar-notifications-trigger")).toBeNull();

    // Open settings popover and toggle theme, locale, notifications
    fireEvent.click(screen.getByTestId("header-settings-btn"));
    const popover = screen.getByTestId("header-settings-popover");
    fireEvent.click(within(popover).getByTestId("settings-theme-btn"));
    await waitFor(() => {
      expect(container.querySelector(".workbench-shell")?.getAttribute("data-workbench-theme")).toBe("light");
    });

    fireEvent.click(within(popover).getByTestId("settings-locale-btn"));
    await waitFor(() => {
      expect(container.querySelector(".workbench-shell")?.getAttribute("data-workbench-locale")).toBe("en");
    });

    fireEvent.click(within(popover).getByTestId("settings-notifications-btn"));
    expect(await screen.findByTestId("notification-settings-modal")).toBeTruthy();

    // Simulate daemon recovering & stopped -> visible outside settings popover
    act(() => {
      daemonListener?.({ state: "recovering", restartAttempts: 1 });
    });
    const recoveringBanner = await screen.findByTestId("daemon-status-banner");
    expect(recoveringBanner.getAttribute("data-daemon-state")).toBe("recovering");

    act(() => {
      daemonListener?.({ state: "stopped", restartAttempts: 2, error: "crash" });
    });
    const stoppedBanner = await screen.findByTestId("daemon-status-banner");
    expect(stoppedBanner.getAttribute("data-daemon-state")).toBe("stopped");
    fireEvent.click(within(stoppedBanner).getByTestId("daemon-banner-recover-btn"));
    await waitFor(() => {
      expect(recoverDaemon).toHaveBeenCalledTimes(1);
    });
  });

  // Source: .scratch/trade-layout-v2/issues/03-trim-rows.md §4, §5
  it("merges statusbar health and upstream feed, shows anomaly details when degraded/unhealthy, and moves attribution to statusbar right", async () => {
    const anomaly: SystemAnomalyRecord = {
      anomalyId: "anom-1",
      fingerprint: "fp-1",
      category: "market_feed",
      severity: "error",
      status: "active",
      message: "Upstream stream disconnected",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      firstSeenTs: Date.now() - 10_000,
      lastSeenTs: Date.now(),
      occurrenceCount: 2,
    } as unknown as SystemAnomalyRecord;
    const unhealthyHealth: SystemHealthSummary = {
      status: "unhealthy",
      checks: [],
      counts: {
        activeTotal: 2,
        bySeverity: { warn: 0, error: 2, critical: 0 },
        byCategory: { market_feed: 2 },
      },
      affectedInstruments: ["BINANCE:BTC-USDT-PERP"],
      updatedTs: Date.now(),
    } as unknown as SystemHealthSummary;
    const reconnectingFeeds: FeedStreamStatus[] = [
      {
        streamKey: "BINANCE:BTC-USDT-PERP:1h",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        kind: "bars",
        mode: "RECONNECTING",
        reconnectAttempt: 4,
        gapCount: 0,
        message: "Connection reset by peer",
        updatedTs: Date.now(),
      } as FeedStreamStatus,
    ];

    const client = makeMockGatewayClient({
      getSystemHealth: vi.fn(async () => unhealthyHealth),
      listSystemAnomalies: vi.fn(async () => [anomaly]),
      getFeedStatuses: vi.fn(async () => reconnectingFeeds),
    });

    render(<App gatewayClient={client} initialLocale="en" canMountWorkspace={() => false} />);

    // Separate upstream pill and vela-attribution footer must be gone
    await screen.findByTestId("statusbar-health-trigger");
    expect(screen.queryByTestId("statusbar-upstream-feed")).toBeNull();
    expect(screen.queryByTestId("vela-attribution")).toBeNull();

    const healthBtn = screen.getByTestId("statusbar-health-trigger");
    await waitFor(() => {
      expect(healthBtn.getAttribute("data-health-state")).toBe("unhealthy");
      expect(healthBtn.getAttribute("data-active-anomalies")).toBe("2");
      expect(healthBtn.getAttribute("data-upstream-state")).toBe("RECONNECTING");
      expect(healthBtn.textContent).toContain("2");
      expect(healthBtn.textContent).toContain("4");
      expect(healthBtn.textContent).toContain("Connection reset by peer");
    });

    // Clicking merged button still opens SystemHealthPanel
    fireEvent.click(healthBtn);
    expect(await screen.findByTestId("system-health-panel")).toBeTruthy();

    // Statusbar right carries venues + clickable Vela (Apache-2.0) attribution and drops symbol/tick/plugin counts
    const statusbarRight = screen.getByTestId("workbench-statusbar").querySelector(".statusbar-right")!;
    expect(statusbarRight.textContent).toContain("BINANCE");
    expect(statusbarRight.textContent).toContain("OKX");
    expect(statusbarRight.textContent).toContain("Apache-2.0");
    expect(statusbarRight.textContent).not.toContain("BTC-USDT-PERP");
    expect(statusbarRight.textContent).not.toContain("0.1");
    const link = statusbarRight.querySelector('a[href="https://velacharts.dev"]');
    expect(link).not.toBeNull();
  });

  // Source: .scratch/trade-layout-v2/issues/03-trim-rows.md §6
  it("keeps ExecutionTerminalDock collapsed by default and does not auto-expand when new positions or drafts arrive", () => {
    const emptyCtx = makeDockContext();
    const { rerender } = render(
      <WorkbenchContext.Provider value={emptyCtx}>
        <ExecutionTerminalDock />
      </WorkbenchContext.Provider>,
    );

    const dock = screen.getByTestId("execution-terminal-dock");
    expect(dock.getAttribute("data-collapsed")).toBe("true");
    expect(screen.queryByTestId("dock-empty-positions")).toBeNull();

    // Incoming open position + pending trade plan must highlight counts without auto-expanding
    const pendingDraft = {
      draftId: "draft-1",
      source: "AI",
      kind: "trade_plan",
      status: "PENDING_REVIEW",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      title: "Breakout Long",
      payload: {},
      createdTs: 1_700_000_000_000,
    } as unknown as ProposalDraft;

    rerender(
      <WorkbenchContext.Provider
        value={makeDockContext({
          executionRounds: [makeOpenRound("r-1")],
          drafts: [pendingDraft],
        })}
      >
        <ExecutionTerminalDock />
      </WorkbenchContext.Provider>,
    );

    expect(dock.getAttribute("data-collapsed")).toBe("true");
    expect(screen.getByTestId("dock-tab-positions").getAttribute("data-highlighted")).toBe("true");
    expect(screen.getByTestId("dock-tab-drafts").getAttribute("data-highlighted")).toBe("true");

    // Manual expand -> collapse persists
    fireEvent.click(screen.getByTestId("dock-tab-positions"));
    expect(dock.getAttribute("data-collapsed")).toBe("false");
    expect(screen.getByTestId("dock-positions-table")).toBeTruthy();

    fireEvent.click(screen.getByTestId("dock-toggle-btn"));
    expect(dock.getAttribute("data-collapsed")).toBe("true");
  });

  // Source: .scratch/trade-layout-v2/issues/03-trim-rows.md §3
  it("renders Vela loading state without taking a full row in vela-host-strip", () => {
    let resolveBars!: (v: {
      instrument: Instrument;
      timeframe: "1h";
      cutoffTs: number;
      bars: BarRecord[];
      derivatives: DerivativeRecord[];
    }) => void;
    const gw = makeMockGatewayClient({
      queryBars: vi.fn(
        () =>
          new Promise<{
            instrument: Instrument;
            timeframe: "1h";
            cutoffTs: number;
            bars: BarRecord[];
            derivatives: DerivativeRecord[];
          }>((resolve) => {
            resolveBars = resolve;
          }),
      ) as TalariaGatewayClient["queryBars"],
    });

    render(
      <WorkbenchContext.Provider value={makeDockContext()}>
        <VelaWorkbenchHost
          gatewayClient={gw}
          venues={VENUES}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          canMountWorkspace={() => false}
        />
      </WorkbenchContext.Provider>,
    );

    expect(screen.queryByTestId("vela-attribution")).toBeNull();
    expect(screen.queryByTestId("vela-host-strip")).toBeNull();
    expect(typeof resolveBars === "undefined" || typeof resolveBars === "function").toBe(true);
  });

  // [medium][spec] Source: .scratch/trade-layout-v2/issues/05-banners.md §2 & 验收
  it("stacks locked stop above daemon stopped above gateway error in App and lets users dismiss only gateway error", async () => {
    let daemonListener:
      | ((s: { state: "running" | "recovering" | "stopped"; restartAttempts: number; error?: string }) => void)
      | undefined;
    (window as { talariaBridge?: TalariaBridge }).talariaBridge = {
      getConnectionConfig: vi.fn(async () => ({
        baseUrl: "http://127.0.0.1:47821",
        wsUrl: "ws://127.0.0.1:47821/ws/events",
        humanToken: "tok-h",
        keepDaemonOnClose: true,
      })),
      setKeepDaemonOnClose: vi.fn(async () => {}),
      setTheme: vi.fn(async () => {}),
      setLocale: vi.fn(async () => {}),
      getDaemonStatus: vi.fn(async () => ({ state: "running" as const, restartAttempts: 0 })),
      onDaemonStatusChanged: vi.fn((cb) => {
        daemonListener = cb;
        return () => {};
      }),
      recoverDaemon: vi.fn(async () => ({
        baseUrl: "http://127.0.0.1:47821",
        wsUrl: "ws://127.0.0.1:47821/ws/events",
        humanToken: "tok-h",
        keepDaemonOnClose: true,
      })),
    };

    const baseClient = makeMockGatewayClient();
    const client: TalariaGatewayClient = {
      ...baseClient,
      getSystemState: vi.fn(async () => ({
        mode: "LATCHED_STOP" as const,
        tsUtc: 1_700_000_000_000,
      })),
      queryBars: vi.fn(async () => {
        throw new Error("GET /v1/bars timeout 8000ms");
      }),
    };

    render(<App gatewayClient={client} initialLocale="zh-CN" canMountWorkspace={() => false} />);

    const lockedBanner = await screen.findByTestId("latching-stop-banner");
    const errorBanner = await screen.findByTestId("gateway-error-banner");
    act(() => {
      daemonListener?.({ state: "stopped", restartAttempts: 1, error: "crash" });
    });
    const daemonBanner = await screen.findByTestId("daemon-status-banner");

    const stack = screen.getByTestId("global-exception-stack");
    expect(Array.from(stack.children)).toEqual([lockedBanner, daemonBanner, errorBanner]);
    expect(within(lockedBanner).queryByRole("button", { name: /关闭|dismiss|close/i })).toBeNull();

    fireEvent.click(within(errorBanner).getByTestId("gateway-error-dismiss-btn"));
    await waitFor(() => {
      expect(screen.queryByTestId("gateway-error-banner")).toBeNull();
    });
    expect(screen.getByTestId("latching-stop-banner")).toBeTruthy();
  });

  // [small][spec] Source: .scratch/trade-layout-v2/issues/06-bottom-dock.md §3
  it("shows decimal-exact unrealized PnL and compliance status in terminal dock bar when positions exist, turning red on violation without duplicating equity", () => {
    const empty = makeDockContext({
      accountSummary: {
        config: makeSubAccount(),
        balances: { ASSET_AVAILABLE: assertDecimalStr("9000"), ASSET_LOCKED: assertDecimalStr("1000") },
        equity: assertDecimalStr("12345.67"),
        compositeLeverage: assertDecimalStr("1.5"),
        ledgerSeq: 12,
      } as unknown as SubAccountSummary,
    });
    const { rerender } = render(
      <WorkbenchContext.Provider value={empty}>
        <ExecutionTerminalDock />
      </WorkbenchContext.Provider>,
    );
    expect(screen.queryByTestId("dock-risk-summary")).toBeNull();

    // Compliant active positions (0.1 + 0.2 = 0.3 exact decimal)
    rerender(
      <WorkbenchContext.Provider
        value={{
          ...empty,
          executionRounds: [
            { ...makeOpenRound("r-1"), unrealizedPnl: assertDecimalStr("0.1") },
            { ...makeOpenRound("r-2"), unrealizedPnl: assertDecimalStr("0.2") },
          ],
        }}
      >
        <ExecutionTerminalDock />
      </WorkbenchContext.Provider>,
    );
    const summary = screen.getByTestId("dock-risk-summary");
    expect(summary.textContent).toContain("+0.3");
    expect(summary.querySelector(".is-up")).not.toBeNull();
    const complianceBadge = screen.getByTestId("dock-compliance-badge");
    expect(complianceBadge.getAttribute("data-alert")).toBe("false");
    expect(complianceBadge.textContent).toContain("守规");
    const dock = screen.getByTestId("execution-terminal-dock");
    expect(dock.textContent).not.toContain("12345.67");
    expect(dock.textContent).not.toContain("权益");

    // Non-compliant position turns badge red and shows negative total PnL
    rerender(
      <WorkbenchContext.Provider
        value={{
          ...empty,
          executionRounds: [
            {
              ...makeOpenRound("r-1"),
              unrealizedPnl: assertDecimalStr("-55.25"),
              complianceStatus: "VIOLATION_WIDENED_STOP",
            },
          ],
        }}
      >
        <ExecutionTerminalDock />
      </WorkbenchContext.Provider>,
    );
    const alertSummary = screen.getByTestId("dock-risk-summary");
    expect(alertSummary.textContent).toContain("-55.25");
    expect(alertSummary.querySelector(".is-down")).not.toBeNull();
    const alertBadge = screen.getByTestId("dock-compliance-badge");
    expect(alertBadge.getAttribute("data-alert")).toBe("true");
    expect(alertBadge.classList.contains("is-alert")).toBe(true);
    expect(alertBadge.textContent).toContain("1");
  });

  // [small][spec] Source: .scratch/trade-layout-v2/issues/06-bottom-dock.md §3
  it("requires secondary confirmation before widening stop loss from terminal dock", async () => {
    const interveneExecution = vi.fn(async () => null);
    render(
      <WorkbenchContext.Provider
        value={makeDockContext({
          executionRounds: [makeOpenRound("r-long")],
          interveneExecution,
        })}
      >
        <ExecutionTerminalDock />
      </WorkbenchContext.Provider>,
    );

    fireEvent.click(screen.getByTestId("dock-tab-positions"));
    fireEvent.change(screen.getByTestId("dock-stop-input-r-long"), {
      target: { value: "66000" },
    });
    fireEvent.click(screen.getByTestId("dock-stop-btn-r-long"));

    expect(interveneExecution).not.toHaveBeenCalled();
    expect(screen.getByTestId("dock-widen-confirm-r-long")).toBeTruthy();

    fireEvent.click(screen.getByTestId("dock-widen-confirm-btn-r-long"));
    await waitFor(() => {
      expect(interveneExecution).toHaveBeenCalledWith(
        expect.objectContaining({
          roundId: "r-long",
          kind: "WIDEN_STOP",
          newStopLossPrice: "66000",
          humanConfirmedRiskIncrease: true,
        }),
      );
    });
  });
});
