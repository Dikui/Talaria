// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { render, within } from "@testing-library/react";
import {
  assertDecimalStr,
  NOOP_HEALTH_READER,
  type BacktestJobRecord,
  type BacktestReport,
  type PositionRound,
  type ProposalDraft,
  type SubAccountConfig,
  type SubAccountSummary,
  type SystemAnomalyRecord,
  type WakeupEvent,
  type WakeupFocusState,
} from "@talaria/types";
import { buildApplicationMenuTemplate } from "../src/electron/main.js";
import { DataDownloadsModal } from "../src/renderer/components/DataDownloadsModal.js";
import { ExecutionAccountPanel } from "../src/renderer/components/ExecutionAccountPanel.js";
import { ExecutionTerminalDock } from "../src/renderer/components/ExecutionTerminalDock.js";
import { ProposalDraftInboxPanel } from "../src/renderer/components/ProposalDraftInboxPanel.js";
import { StrategyLabWorkspace } from "../src/renderer/components/StrategyLabWorkspace.js";
import { SystemHealthPanel } from "../src/renderer/components/SystemHealthPanel.js";
import { WakeupCollabBar } from "../src/renderer/components/WakeupCollabBar.js";
import { WatchlistPanel } from "../src/renderer/components/WatchlistPanel.js";
import {
  WorkbenchContext,
  type WorkbenchContextValue,
} from "../src/renderer/context/WorkbenchContext.js";
import type { TalariaGatewayClient } from "../src/renderer/lib/gateway-client.js";
import {
  formatSubAccountOptionLabel,
  getWorkbenchMessages,
  localizeAlertTriggerMessage,
  localizePluginDisplayName,
  localizeWakeupMessage,
  type WorkbenchLocale,
} from "../src/renderer/lib/i18n.js";
import {
  buildDesktopNotificationPayload,
  createNotificationDedupState,
} from "../src/shared/notification-payload.js";

const BANNED_ZH_LEAKS = [
  "Instrument",
  "Side / Margin",
  "HARD_STOP",
  "Permission Gateway",
  "Paper Default",
  "Indicator condition triggered",
  "Snapshot Plugin Context",
  "Win Rate / MaxDD",
];

const CJK_RE = /[\u4e00-\u9fff]/;

function makeSubAccount(overrides: Partial<SubAccountConfig> = {}): SubAccountConfig {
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
    createdTs: 1_700_000_000_000,
    updatedTs: 1_700_000_000_000,
    ...overrides,
  };
}

function makeSummary(config: SubAccountConfig): SubAccountSummary {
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
    ledgerSeq: 4,
  };
}

function makeRound(): PositionRound {
  return {
    roundId: "r-i18n-1",
    subAccountId: "paper-default",
    instrumentId: "BINANCE:BTC-USDT-PERP",
    direction: "long",
    mode: "paper",
    marginMode: "isolated",
    status: "ACTIVE_PROTECTED",
    source: "HUMAN",
    entryAvgPrice: assertDecimalStr("50000"),
    plannedEntryPrice: assertDecimalStr("50000"),
    currentQty: assertDecimalStr("0.1"),
    peakQty: assertDecimalStr("0.1"),
    lastEntrySliceQty: assertDecimalStr("0.1"),
    addOnCount: 0,
    stopLossPrice: assertDecimalStr("49000"),
    initialStopLossPrice: assertDecimalStr("49000"),
    takeProfitTargets: [{ price: assertDecimalStr("52000"), ratioPct: assertDecimalStr("100") }],
    openedTs: 1_700_000_000_000,
    leverage: 10,
    lockedMargin: assertDecimalStr("500"),
    plannedRiskAmount: assertDecimalStr("100"),
    initialRiskAmount: assertDecimalStr("100"),
    realizedPnl: assertDecimalStr("0"),
    unrealizedPnl: assertDecimalStr("20"),
    totalFees: assertDecimalStr("5"),
    netFunding: assertDecimalStr("0"),
    liquidationPenalty: assertDecimalStr("0"),
    slippageCost: assertDecimalStr("1"),
    latencyDriftCost: assertDecimalStr("0"),
    interventionCount: 0,
    complianceStatus: "COMPLIANT",
    ledgerSeq: 4,
  };
}

function makeDraft(): ProposalDraft {
  return {
    draftId: "draft-i18n-1",
    source: "AI",
    principal: "EXTERNAL_AGENT",
    instrumentId: "BINANCE:BTC-USDT-PERP",
    snapshotId: "snap-1",
    kind: "trade_plan",
    title: "Momentum Entry Plan",
    rationale: "Breakout confirmation",
    evidenceRefs: ["snap-1#bar"],
    payload: {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      direction: "long",
      entryType: "MARKET",
      entryPrice: "50000",
      stopLossPrice: "49000",
      takeProfitTargets: [{ price: "53000", ratioPct: "100" }],
      sizingMode: "r_unit",
      rUnitPct: "1",
      leverage: 10,
      marginMode: "isolated",
      validUntilTs: 1_800_000_000_000,
    },
    status: "PENDING_REVIEW",
    version: 1,
    contentHash: "a".repeat(64),
    createdTs: 1_700_000_000_000,
  };
}

function makeBacktestReport(): BacktestReport {
  return {
    runId: "bt-i18n-1",
    deterministicDigest: "digest-i18n",
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: "1h",
    startTs: 1_700_000_000_000,
    endTs: 1_700_086_400_000,
    initialCapital: assertDecimalStr("10000"),
    finalEquity: assertDecimalStr("10120"),
    waterfall: {
      grossTheoreticalPnl: assertDecimalStr("150"),
      latencyDriftCost: assertDecimalStr("0"),
      slippageCost: assertDecimalStr("15"),
      tradingFees: assertDecimalStr("10"),
      netFunding: assertDecimalStr("-5"),
      liquidationPenalty: assertDecimalStr("0"),
      netPnl: assertDecimalStr("120"),
      identityResidual: assertDecimalStr("0"),
    },
    metrics: {
      netPnl: assertDecimalStr("120"),
      netReturnPct: assertDecimalStr("1.2"),
      cagrPct: assertDecimalStr("12"),
      maxDrawdown: assertDecimalStr("40"),
      maxDrawdownPct: assertDecimalStr("0.4"),
      maxUnderwaterMs: 300_000,
      calmarRatio: assertDecimalStr("3.0"),
      sharpeRatio: assertDecimalStr("1.4"),
      sortinoRatio: assertDecimalStr("2.1"),
      profitFactor: assertDecimalStr("1.8"),
      totalRounds: 2,
      wins: 1,
      losses: 1,
      even: 0,
      winRatePct: assertDecimalStr("50"),
      payoffRatio: assertDecimalStr("1.8"),
      meanR: assertDecimalStr("0.4"),
      medianR: assertDecimalStr("0.4"),
      maxConsecutiveLosses: 1,
      meanMfePct: assertDecimalStr("2"),
      meanMaePct: assertDecimalStr("0.5"),
      meanHoldingMs: 300_000,
      costToGrossRatio: assertDecimalStr("0.2"),
      turnoverNotional: assertDecimalStr("10000"),
      buyHoldReturnPct: assertDecimalStr("0.5"),
      buyHoldPnl: assertDecimalStr("50"),
      outperformancePct: assertDecimalStr("0.7"),
    },
    trades: [],
    equityCurve: [
      { ts: 1_700_000_000_000, equity: assertDecimalStr("10000"), drawdownPct: assertDecimalStr("0") },
      { ts: 1_700_086_400_000, equity: assertDecimalStr("10120"), drawdownPct: assertDecimalStr("0") },
    ],
    warnings: [],
  } as unknown as BacktestReport;
}

function makeBacktestJob(): BacktestJobRecord {
  const report = makeBacktestReport();
  return {
    jobId: "bt-job-i18n-1",
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: "1h",
    startTs: 1_700_000_000_000,
    endTs: 1_700_086_400_000,
    status: "completed",
    progress: {
      completedSets: 1,
      totalSets: 1,
      currentSetIndex: 0,
      currentSetLabel: "base",
      barsProcessed: 10,
      totalBars: 10,
      percent: 100,
    },
    createdTs: 1_700_000_000_000,
    request: {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      startTs: 1_700_000_000_000,
      endTs: 1_700_086_400_000,
      strategy: {},
    },
    sets: [{ label: "base", strategy: {}, report }],
  } as unknown as BacktestJobRecord;
}

function makeContext(locale: WorkbenchLocale): WorkbenchContextValue {
  const noop = async () => {};
  const sub = makeSubAccount();
  const summary = makeSummary(sub);
  return {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    activeInstrument: {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      venue: "binance",
      symbol: "BTC-USDT-PERP",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      contractType: "perpetual",
      priceTick: assertDecimalStr("0.1"),
      qtyStep: assertDecimalStr("0.001"),
      priceScale: 1,
      qtyScale: 3,
      active: true,
    } as never,
    activeVenue: "binance",
    timeframe: "1h",
    venues: ["binance", "okx"] as never,
    venueCapabilities: [],
    instruments: [
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        venue: "binance",
        symbol: "BTC-USDT-PERP",
        baseAsset: "BTC",
        quoteAsset: "USDT",
        contractType: "perpetual",
        priceTick: assertDecimalStr("0.1"),
        qtyStep: assertDecimalStr("0.001"),
        priceScale: 1,
        qtyScale: 3,
        active: true,
      } as never,
    ],
    theme: "dark",
    locale,
    messages: getWorkbenchMessages(locale),
    wsStatus: "connected",
    systemMode: "ACTIVE",
    keepDaemonOnClose: false,
    loading: false,
    errorBanner: null,
    bars: [],
    seriesByPlugin: {},
    seriesMetaByPlugin: {},
    latestDerivatives: {},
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
    drafts: [makeDraft()],
    alerts: [],
    triggers: [],
    audits: [],
    inspectedSnapshot: null,
    systemHealth: NOOP_HEALTH_READER.getSummary(),
    systemAnomalies: [],
    activeSubAccountId: sub.subAccountId,
    subAccounts: [sub],
    accountSummary: summary,
    executionRounds: [makeRound()],
    ledgerTransfers: [],
    tradeJournal: [],
    tradeJournalSummary: null,
    reconciliationDiscrepancies: [],
    backtestJobs: [makeBacktestJob()],
    watchlists: [
      {
        watchlistId: "wl-1",
        name: "Manual Watchlist",
        source: "HUMAN",
        instrumentIds: ["BINANCE:BTC-USDT-PERP"],
        updatedTs: 1_700_000_000_000,
      } as never,
    ],
    watchedInstrumentIds: ["BINANCE:BTC-USDT-PERP"],
    setInstrumentId: () => {},
    setTimeframe: () => {},
    discoverVenueInstruments: async () => [],
    selectInstrumentFromVenue: noop,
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
    disableAlertRule: noop,
    inspectSnapshot: noop,
    clearInspectedSnapshot: () => {},
    triggerLatchingStop: noop,
    releaseLatchingStop: noop,
    openDownloadsModal: () => {},
    enqueueDownloadJob: async () => ({}) as never,
    controlDownloadJob: noop,
    refreshLocalDatasets: noop,
    syncLocalDatasets: async () => ({}) as never,
    togglePinnedCollector: noop,
    refreshAll: noop,
    setSystemHealthPanelOpen: () => {},
  } as unknown as WorkbenchContextValue;
}

describe("i18n consistency regressions", () => {
  it("localizes alert trigger and wakeup messages including the screenshot indicator condition", () => {
    const screenshotMsg =
      "Indicator condition triggered: price.close gt 46483.2 (lhs=46525, rhs=46483.2)";

    const zhAlert = localizeAlertTriggerMessage(screenshotMsg, "zh-CN");
    expect(zhAlert).toContain("指标条件触发");
    expect(zhAlert).toContain("左值=46525");
    expect(zhAlert).toContain("右值=46483.2");
    expect(zhAlert).not.toContain("Indicator condition triggered");

    const enAlert = localizeAlertTriggerMessage(screenshotMsg, "en");
    expect(enAlert).toContain("Indicator condition triggered:");
    expect(enAlert).toContain("LHS=46525");
    expect(enAlert).toContain("RHS=46483.2");
    expect(enAlert).not.toMatch(CJK_RE);

    expect(
      localizeAlertTriggerMessage("Price crossed above 50000 (close=50120)", "zh-CN"),
    ).toBe("价格上穿 50000（收盘=50120）");
    expect(
      localizeAlertTriggerMessage("Price touched overlay 'Swing High'", "zh-CN"),
    ).toContain("价格触及图表标记");
    expect(
      localizeAlertTriggerMessage(
        "Plugin signal.structure-touch emitted structure_break_up (bullish)",
        "zh-CN",
      ),
    ).toContain("发出信号");

    expect(
      localizeWakeupMessage("[EXECUTION_ROUND_FILLED] BTC-USDT-PERP (long)", "zh-CN"),
    ).toContain("仓位回合已成交");
    expect(
      localizeWakeupMessage("[SYSTEM_MODE_STOP] ACTIVE -> LATCHED_STOP", "zh-CN"),
    ).toContain("交易模式切换");
    expect(
      localizeWakeupMessage(
        "[SYSTEM_MODE_STOP] Trading mode transitioned ACTIVE -> LATCHED_STOP by HUMAN: Manual stop",
        "zh-CN",
      ),
    ).toContain("切换至");
  });

  it("renders WakeupCollabBar in zh-CN with 实盘, localized alert text, and deduplicated note row", () => {
    const screenshotMsg =
      "Indicator condition triggered: price.close gt 46483.2 (lhs=46525, rhs=46483.2)";
    const activeWakeup: WakeupEvent = {
      wakeupId: "wk-i18n-1",
      source: "SCRIPT",
      status: "COMPLETED",
      analysisMode: "LIVE",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      cutoffTs: 1_700_000_000_000,
      snapshotId: "snap-1",
      anchor: {
        kind: "single_bar",
        startTs: 1_700_000_000_000,
        endTs: 1_700_000_000_000,
        label: screenshotMsg,
      },
      note: screenshotMsg,
      createdTs: 1_700_000_000_000,
      updatedTs: 1_700_000_000_000,
    };
    const focus: WakeupFocusState = {
      status: "IDLE",
      activeWakeup,
      waitingCount: 0,
    };
    const { container } = render(
      <WakeupCollabBar
        locale="zh-CN"
        theme="dark"
        instrumentId="BINANCE:BTC-USDT-PERP"
        timeframe="1h"
        latestBarTs={1_700_000_000_000}
        selection={null}
        pickMode="off"
        onPickModeChange={() => {}}
        onClearSelection={() => {}}
        gatewayClient={{} as TalariaGatewayClient}
        wakeupFocus={focus}
        recentWakeups={[activeWakeup]}
      />,
    );

    const text = container.textContent ?? "";
    expect(text).toContain("实盘");
    expect(text).not.toContain("LIVE");
    expect(text).toContain("指标条件触发");
    expect(text).not.toContain("Indicator condition triggered");
    expect(container.querySelector(".wakeup-focus-note")).toBeNull();
  });

  it("localizes sub-account labels and Vela classic / core plugin names across both locales", () => {
    const sub = makeSubAccount();
    expect(formatSubAccountOptionLabel(sub, "zh-CN")).toBe("默认模拟账户 (模拟)");
    expect(formatSubAccountOptionLabel(sub, "en")).toBe("Paper Default (Paper)");

    expect(
      localizePluginDisplayName("zh-CN", "classic.bollinger-bands", "Bollinger Bands"),
    ).toMatch(CJK_RE);
    expect(
      localizePluginDisplayName("zh-CN", "classic.ichimoku-cloud", "Ichimoku Cloud"),
    ).toMatch(CJK_RE);
    expect(localizePluginDisplayName("zh-CN", "classic.rsi", "RSI")).toMatch(CJK_RE);
    expect(
      localizePluginDisplayName("en", "indicator.orderflow-cvd", "indicator.orderflow-cvd"),
    ).toBe("Orderflow Delta & CVD");
    expect(
      localizePluginDisplayName("zh-CN", "indicator.orderflow-cvd", "Orderflow Delta & CVD"),
    ).toMatch(CJK_RE);
  });

  it("renders key workbench components without banned English leaks in zh-CN", () => {
    const ctx = makeContext("zh-CN");
    const anomaly: SystemAnomalyRecord = {
      anomalyId: "anom-1",
      fingerprint: "fp-1",
      code: "STREAM_STALE",
      category: "market_stream",
      severity: "error",
      status: "active",
      message: "Watchdog timeout 90s on BTC perp",
      affectedInstruments: ["BINANCE:BTC-USDT-PERP"],
      affectedFeeds: ["BINANCE:BTC-USDT-PERP:1m (STALE)"],
      firstSeenTs: 1_700_000_000_000,
      lastSeenTs: 1_700_000_060_000,
      occurrenceCount: 1,
    } as unknown as SystemAnomalyRecord;

    const { container } = render(
      <WorkbenchContext.Provider value={ctx}>
        <ExecutionTerminalDock />
        <ExecutionAccountPanel />
        <ProposalDraftInboxPanel />
        <StrategyLabWorkspace />
        <WatchlistPanel />
        <SystemHealthPanel
          open
          locale="zh-CN"
          systemHealth={NOOP_HEALTH_READER.getSummary()}
          systemAnomalies={[anomaly]}
          onClose={() => {}}
        />
        <DataDownloadsModal open onClose={() => {}} />
      </WorkbenchContext.Provider>,
    );

    const text = container.textContent ?? "";
    for (const banned of BANNED_ZH_LEAKS) {
      expect(text, `zh-CN UI leaked "${banned}"`).not.toContain(banned);
    }
    expect(within(container).getByTestId("execution-terminal-dock")).toBeTruthy();
    expect(within(container).getByTestId("panel-execution")).toBeTruthy();
    expect(within(container).getByTestId("panel-draft-inbox")).toBeTruthy();
  });

  it("renders key workbench components without accidental CJK text in en mode", () => {
    const ctx = makeContext("en");
    const { container } = render(
      <WorkbenchContext.Provider value={ctx}>
        <ExecutionTerminalDock />
        <ExecutionAccountPanel />
        <ProposalDraftInboxPanel />
        <StrategyLabWorkspace />
        <WatchlistPanel />
        <SystemHealthPanel
          open
          locale="en"
          systemHealth={NOOP_HEALTH_READER.getSummary()}
          systemAnomalies={[]}
          onClose={() => {}}
        />
        <DataDownloadsModal open onClose={() => {}} />
      </WorkbenchContext.Provider>,
    );

    const text = (container.textContent ?? "").replaceAll("EN → 中文", "");
    expect(text).not.toMatch(CJK_RE);
  });

  it("localizes desktop notification payloads and Electron application menus", () => {
    const dedupZh = createNotificationDedupState();
    const zhNote = buildDesktopNotificationPayload(
      {
        type: "alert.triggered",
        trigger: {
          triggerId: "trig-1",
          alertId: "alert-1",
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1h",
          triggerPrice: assertDecimalStr("46525"),
          tsTriggered: 1_700_000_000_000,
          snapshotId: "snap-1",
          message:
            "Indicator condition triggered: price.close gt 46483.2 (lhs=46525, rhs=46483.2)",
        },
      } as never,
      "zh-CN",
      dedupZh,
    );
    expect(zhNote?.title).toContain("盘面预警触发");
    expect(zhNote?.body).toContain("指标条件触发");
    expect(zhNote?.body).not.toContain("Indicator condition triggered");

    const dedupEn = createNotificationDedupState();
    const enNote = buildDesktopNotificationPayload(
      {
        type: "system.mode_changed",
        state: {
          mode: "LATCHED_STOP",
          previousMode: "ACTIVE",
          reason: "Manual stop",
          tsUtc: 1_700_000_000_000,
        },
      } as never,
      "en",
      dedupEn,
    );
    expect(enNote?.title ?? "").not.toMatch(CJK_RE);
    expect(enNote?.body ?? "").not.toMatch(CJK_RE);

    const zhMenu = buildApplicationMenuTemplate("zh-CN", "darwin");
    const enMenu = buildApplicationMenuTemplate("en", "darwin");
    expect(JSON.stringify(zhMenu)).toContain("文件");
    expect(JSON.stringify(zhMenu)).toContain("关于 Talaria");
    expect(JSON.stringify(enMenu)).toContain("File");
    expect(JSON.stringify(enMenu)).not.toMatch(CJK_RE);
  });

  it("localizes opportunity board reason enums and watchlist alert labels in both zh-CN and en", () => {
    const zh = getWorkbenchMessages("zh-CN");
    const en = getWorkbenchMessages("en");
    for (const reason of [
      "top_volume",
      "price_mover",
      "extreme_funding",
      "volume_spike",
      "oi_mover",
    ] as const) {
      expect(zh.watchlist.reasonLabels[reason]).toMatch(CJK_RE);
      expect(en.watchlist.reasonLabels[reason]).not.toMatch(CJK_RE);
      expect(en.watchlist.reasonLabels[reason]).not.toBe(reason);
    }
    expect(zh.watchlistAlerts.targetDynamicPool).toMatch(CJK_RE);
    expect(en.watchlistAlerts.targetDynamicPool).not.toMatch(CJK_RE);
    expect(zh.watchlist.viewingCacheBadge).toMatch(CJK_RE);
    expect(en.watchlist.viewingCacheBadge).not.toMatch(CJK_RE);
    expect(zh.watchlist.permanentArchiveBadge).toMatch(CJK_RE);
    expect(en.watchlist.permanentArchiveBadge).not.toMatch(CJK_RE);
    expect(zh.wakeup.batchWakeupBadge(3)).toMatch(CJK_RE);
    expect(en.wakeup.batchWakeupBadge(3)).not.toMatch(CJK_RE);

    const singleZh = localizeWakeupMessage(
      "BINANCE:BTC-USDT-PERP: Price crossed above 100 (close=101)",
      "zh-CN",
    );
    expect(singleZh).toContain("BINANCE:BTC-USDT-PERP");
    expect(singleZh).not.toContain("Price crossed above");

    const overflowBatchZh = localizeWakeupMessage(
      "Pool Alert matched 8 instruments (A, B, C, D, E +3 more) (2 suppressed)",
      "zh-CN",
    );
    expect(overflowBatchZh).toContain("Pool Alert");
    expect(overflowBatchZh).toContain("等另 3 个");
    expect(overflowBatchZh).toContain("已抑制 2 次");
    expect(overflowBatchZh).not.toContain("more");
  });
});
