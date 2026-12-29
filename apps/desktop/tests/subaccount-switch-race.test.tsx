// @vitest-environment jsdom
/**
 * Regression tests for Defect 09:
 * - Eliminating sub-account switching race in App (`selectSubAccount` synchronous ref/state clear + `executionRefreshSeqRef` stale-response guard)
 * - Defensive sub-account scoping in `ExecutionAccountPanel` (`scopedExecutionRounds`, `scopedSummary`, ledger/journal scoping, `dispatchIntervention` guard)
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { sharedBarStore } from "@talaria/vela";
import {
  sidePanels,
  widgetAttachments,
  type NativeIndicatorInfo,
  type WidgetContext,
} from "@talaria/vela/plugin";
import type { VelaWorkspaceOptions } from "@talaria/vela/workspace";
import {
  TIMEFRAMES,
  assertDecimalStr,
  type CoreEvent,
  type Instrument,
  type LedgerTransfer,
  type PointInTimeView,
  type PositionRound,
  type ReconciliationReport,
  type SubAccountConfig,
  type SubAccountSummary,
  type Timeframe,
  type TradeJournalEntry,
  type TradeJournalSummary,
  type VenueDataCapability,
  type VenueDescriptor,
} from "@talaria/types";
import { unregisterTalariaNativeIndicators } from "../src/chart/vela-core-projections.js";
import { App } from "../src/renderer/App.js";
import { ExecutionAccountPanel } from "../src/renderer/components/ExecutionAccountPanel.js";
import type { VelaWorkspaceLike } from "../src/renderer/components/VelaWorkbenchHost.js";
import {
  WorkbenchContext,
  type WorkbenchContextValue,
} from "../src/renderer/context/WorkbenchContext.js";
import type { TalariaGatewayClient } from "../src/renderer/lib/gateway-client.js";
import { getWorkbenchMessages } from "../src/renderer/lib/i18n.js";
import { NOOP_HEALTH_READER } from "@talaria/types";

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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
  sharedBarStore.clear();
  unregisterTalariaNativeIndicators();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

const BINANCE_BTC: Instrument = {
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
};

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

const VENUE_CAPS: readonly VenueDataCapability[] = [
  {
    venue: "binance",
    displayName: "Binance",
    status: "ACTIVE",
    supportedContractTypes: ["perpetual", "spot"],
    bars: {
      supportedTimeframes: [...TIMEFRAMES],
      supportsTakerBuyInBars: true,
      note: "Binance Futures",
    },
    derivatives: [],
    summaryNote: "Binance",
  },
];

function makeSubAccountConfig(
  subAccountId: string,
  displayName: string,
  marginMode: "isolated" | "cross",
): SubAccountConfig {
  return {
    subAccountId,
    displayName,
    mode: "paper",
    venue: "binance",
    marginMode,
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
  };
}

function makeSubAccountSummary(
  config: SubAccountConfig,
  equity: string,
  ledgerSeq: number,
): SubAccountSummary {
  return {
    config,
    balances: {
      EQUITY_CAPITAL: assertDecimalStr("-10000"),
      ASSET_AVAILABLE: assertDecimalStr(equity),
      ASSET_PENDING_RESERVE: assertDecimalStr("0"),
      ASSET_MARGIN_LOCKED: assertDecimalStr("500"),
      PNL_REALIZED: assertDecimalStr("0"),
      EXPENSE_TRADING_FEE: assertDecimalStr("0"),
      REBATE_TRADING_FEE: assertDecimalStr("0"),
      INCOME_FUNDING: assertDecimalStr("0"),
      EXPENSE_FUNDING: assertDecimalStr("0"),
      EXPENSE_LIQUIDATION_PENALTY: assertDecimalStr("0"),
    },
    equity: assertDecimalStr(equity),
    unrealizedPnl: assertDecimalStr("0"),
    compositeLeverage: assertDecimalStr("1.0"),
    openRiskR: assertDecimalStr("1"),
    dailyPnl: assertDecimalStr("0"),
    peakEquity: assertDecimalStr(equity),
    drawdownPct: assertDecimalStr("0"),
    consecutiveLosses: 0,
    activeRoundCount: 1,
    ledgerSeq,
  };
}

function makeRound(
  roundId: string,
  subAccountId: string,
  marginMode: "isolated" | "cross",
  ledgerSeq: number,
): PositionRound {
  return {
    roundId,
    subAccountId,
    instrumentId: BINANCE_BTC.instrumentId,
    direction: "long",
    mode: "paper",
    marginMode,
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
    takeProfitTargets: [],
    openedTs: 1_700_000_000_000,
    leverage: 10,
    lockedMargin: assertDecimalStr("500"),
    plannedRiskAmount: assertDecimalStr("100"),
    initialRiskAmount: assertDecimalStr("100"),
    realizedPnl: assertDecimalStr("0"),
    unrealizedPnl: assertDecimalStr("25"),
    totalFees: assertDecimalStr("4"),
    netFunding: assertDecimalStr("0"),
    liquidationPenalty: assertDecimalStr("0"),
    slippageCost: assertDecimalStr("0"),
    latencyDriftCost: assertDecimalStr("0"),
    interventionCount: 0,
    complianceStatus: "COMPLIANT",
    ledgerSeq,
  };
}

function makeTransfer(transferId: string, subAccountId: string, amount: string): LedgerTransfer {
  return {
    transferId,
    subAccountId,
    venue: "binance",
    asset: "USDT",
    status: "posted",
    purpose: "ENTRY_MARGIN",
    amount: assertDecimalStr(amount),
    createdTs: 1_700_000_000_000,
    seq: 1,
    entries: [],
  };
}

function makeJournalEntry(journalId: string, subAccountId: string, pnl: string): TradeJournalEntry {
  return {
    journalId,
    subAccountId,
    roundId: `closed-${journalId}`,
    instrumentId: BINANCE_BTC.instrumentId,
    direction: "long",
    source: "HUMAN",
    complianceStatus: "COMPLIANT",
    plannedR: assertDecimalStr("1.0"),
    actualR: assertDecimalStr("1.2"),
    complianceLeakageR: assertDecimalStr("0"),
    realizedNetPnl: assertDecimalStr(pnl),
    interventionCount: 0,
    interventionsSummary: "",
    openedTs: 1_700_000_000_000,
    closedTs: 1_700_000_120_000,
  };
}

function makeJournalSummary(subAccountId: string, compliantPnl: string): TradeJournalSummary {
  return {
    subAccountId,
    totalTrades: 1,
    compliantTrades: 1,
    violationTrades: 0,
    compliantPnl: assertDecimalStr(compliantPnl),
    violationPnl: assertDecimalStr("0"),
    compliantTotalR: assertDecimalStr("1.2"),
    violationTotalR: assertDecimalStr("0"),
    totalComplianceLeakageR: assertDecimalStr("0"),
  };
}

function makeReconcileReport(reportId: string, subAccountId: string): ReconciliationReport {
  return {
    reportId,
    subAccountId,
    venue: "binance",
    trigger: "manual",
    status: "MATCHED",
    checkedTs: 1_700_000_004_000,
    venuePositionCount: 1,
    venueOpenOrderCount: 0,
    venueAlgoOrderCount: 1,
    voidedPendingOrders: 0,
    resolvedUnknownOutbox: 0,
    discrepancies: [],
    recommendedMode: "ACTIVE",
  };
}

function createChromeIntegratedWorkspace() {
  const createWorkspace = vi.fn(
    (container: HTMLElement, options: VelaWorkspaceOptions): VelaWorkspaceLike => {
      const root = document.createElement("div");
      root.className = "vela-workspace";
      const panelsHost = document.createElement("div");
      panelsHost.className = "vela-ws-panels";
      const stripsHost = document.createElement("div");
      stripsHost.className = "vela-ws-strips";
      root.append(panelsHost, stripsHost);
      container.appendChild(root);

      const chartStub = {
        on: vi.fn(() => () => {}),
        data: { registerProvider: vi.fn() },
        availableNativeIndicators: vi.fn(async (): Promise<readonly NativeIndicatorInfo[]> => []),
        bars: vi.fn(() => [{ close: 50_000 }]),
      };

      const ctx: WidgetContext = {
        chart: chartStub as unknown as WidgetContext["chart"],
        symbol: BINANCE_BTC.instrumentId,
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
          enabled: Boolean(options.sidebar),
          setBadge: vi.fn(),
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

      const cell = {
        id: "c1",
        symbol: BINANCE_BTC.instrumentId,
        timeframe: "60",
        chart: chartStub,
      };

      return {
        root,
        replay: {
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
        cells: () => [cell] as unknown as ReturnType<VelaWorkspaceLike["cells"]>,
        active: { ...cell, setSymbol: vi.fn() } as unknown as VelaWorkspaceLike["active"],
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

  return { createWorkspace };
}

function makeBaseContext(overrides: Partial<WorkbenchContextValue> = {}): WorkbenchContextValue {
  const noop = async () => {};
  return {
    instrumentId: BINANCE_BTC.instrumentId,
    activeInstrument: BINANCE_BTC,
    activeVenue: "binance",
    timeframe: "1m",
    venues: VENUES,
    venueCapabilities: VENUE_CAPS,
    instruments: [BINANCE_BTC],
    theme: "dark",
    locale: "en",
    messages: getWorkbenchMessages("en"),
    wsStatus: "connected",
    systemMode: "ACTIVE",
    keepDaemonOnClose: false,
    loading: false,
    errorBanner: null,
    bars: [
      {
        instrumentId: BINANCE_BTC.instrumentId,
        timeframe: "1m",
        tsEvent: 1_700_000_000_000,
        tsAvailable: 1_700_000_060_000,
        open: assertDecimalStr("50000"),
        high: assertDecimalStr("50100"),
        low: assertDecimalStr("49900"),
        close: assertDecimalStr("50050"),
        volume: assertDecimalStr("10"),
        isClosed: true,
      },
    ],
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
    activeKindGroups: ["KEY_LEVEL", "MARKET_STRUCTURE", "TRENDLINE", "CHANNEL", "ANNOTATION", "DRAWING"],
    plugins: [],
    drafts: [],
    alerts: [],
    triggers: [],
    audits: [],
    inspectedSnapshot: null,
    systemHealth: NOOP_HEALTH_READER.getSummary(),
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
    triggerLatchingStop: async () => ({ ok: true as const, mode: "LATCHED_STOP" as const }),
    releaseLatchingStop: async () => ({ ok: true as const, mode: "ANALYSIS_ONLY" as const }),
    openDownloadsModal: () => {},
    enqueueDownloadJob: async () => ({}) as never,
    controlDownloadJob: noop,
    refreshLocalDatasets: noop,
    syncLocalDatasets: async () => ({}) as never,
    togglePinnedCollector: noop,
    refreshAll: noop,
    ...overrides,
  };
}

describe("Defect 09: Sub-account switching race & ExecutionAccountPanel defensive scoping", () => {
  it("prevents stale sub-account A response from overwriting sub-account B across App and ExecutionAccountPanel", async () => {
    const subAccountA = makeSubAccountConfig("paper-default", "Alpha Cross", "cross");
    const subAccountB = makeSubAccountConfig("paper-beta", "Beta Isolated", "isolated");
    const subAccounts = [subAccountA, subAccountB];

    const summaryA = makeSubAccountSummary(subAccountA, "11111", 11);
    const summaryB = makeSubAccountSummary(subAccountB, "22222", 22);
    const roundA = makeRound("round-A", "paper-default", "cross", 11);
    const roundB = makeRound("round-B", "paper-beta", "isolated", 22);
    const transferA = makeTransfer("tr-A", "paper-default", "111");
    const transferB = makeTransfer("tr-B", "paper-beta", "222");
    const journalA = makeJournalEntry("j-A", "paper-default", "111");
    const journalB = makeJournalEntry("j-B", "paper-beta", "222");
    const journalSummaryA = makeJournalSummary("paper-default", "111");
    const journalSummaryB = makeJournalSummary("paper-beta", "222");
    const reconcileA = makeReconcileReport("rec-A", "paper-default");
    const reconcileB = makeReconcileReport("rec-B", "paper-beta");

    let deferNextA = false;
    let deferNextB = false;
    let deferNextSysState = false;
    const deferredASummaryCalls: Array<Deferred<SubAccountSummary | null>> = [];
    const deferredARoundCalls: Array<Deferred<readonly PositionRound[]>> = [];
    const deferredALedgerCalls: Array<Deferred<readonly LedgerTransfer[]>> = [];
    const deferredAJournalCalls: Array<Deferred<readonly TradeJournalEntry[]>> = [];
    const deferredAJournalSumCalls: Array<Deferred<TradeJournalSummary | null>> = [];
    const deferredAReconcileCalls: Array<Deferred<readonly ReconciliationReport[]>> = [];
    const deferredASysStateCalls: Array<Deferred<{ mode: "ACTIVE" | "REDUCING"; tsUtc: number }>> = [];

    const deferredBSummaryCalls: Array<Deferred<SubAccountSummary | null>> = [];

    const eventListeners = new Set<(event: CoreEvent) => void>();
    const previewSizingMock = vi.fn(async () => ({
      qty: assertDecimalStr("0.2"),
      notional: assertDecimalStr("10000"),
      initialMargin: assertDecimalStr("1000"),
      riskAmount: assertDecimalStr("200"),
      effectiveLeverage: assertDecimalStr("10"),
      estimatedLiquidationPrice: assertDecimalStr("45500"),
      netRR: assertDecimalStr("2.5"),
      feeEstimate: assertDecimalStr("5"),
      allowed: true,
      violations: [],
    }));
    const submitDraftMock = vi.fn(async (input: Record<string, unknown>) => ({
      draftId: "draft-race-1",
      source: "HUMAN" as const,
      principal: "HUMAN" as const,
      instrumentId: BINANCE_BTC.instrumentId,
      snapshotId: "snap-race-1",
      kind: "trade_plan" as const,
      title: String(input.title),
      rationale: String(input.rationale),
      evidenceRefs: ["snap-race-1#bar"],
      payload: input.payload,
      status: "PENDING_REVIEW" as const,
      version: 1,
      contentHash: "a".repeat(64),
      createdTs: 1_700_000_000_000,
    }));

    const gatewayClient = {
      getConnectionInfo: vi.fn(() => ({
        baseUrl: "http://127.0.0.1:41999",
        wsUrl: "ws://127.0.0.1:41999",
        humanToken: "test-token",
      })),
      listVenues: vi.fn(async () => VENUES),
      listVenueCapabilities: vi.fn(async () => VENUE_CAPS),
      discoverVenueInstruments: vi.fn(async () => [BINANCE_BTC]),
      selectVenueInstrument: vi.fn(async () => BINANCE_BTC),
      listInstruments: vi.fn(async () => [BINANCE_BTC]),
      queryBars: vi.fn(async (_id: string, tf: Timeframe, cutoffTs = Date.now()): Promise<PointInTimeView> => ({
        instrument: BINANCE_BTC,
        timeframe: tf,
        cutoffTs,
        bars: [
          {
            instrumentId: BINANCE_BTC.instrumentId,
            timeframe: tf,
            tsEvent: 1_700_000_000_000,
            tsAvailable: 1_700_000_060_000,
            open: assertDecimalStr("50000"),
            high: assertDecimalStr("50100"),
            low: assertDecimalStr("49900"),
            close: assertDecimalStr("50050"),
            volume: assertDecimalStr("10"),
            isClosed: true,
          },
        ],
        derivatives: [],
      })),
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
      freezeSnapshot: vi.fn(async (input) => ({
        snapshotId: "snap-race-1",
        instrumentId: input.instrumentId,
        timeframe: input.timeframe,
        cutoffTs: input.cutoffTs,
        reason: input.reason ?? "MANUAL_VIEW",
        createdTs: Date.now(),
        sha256: "abc123",
        barCount: input.limitBars ?? 120,
        pluginContext: [],
      })),
      submitDraft: submitDraftMock,
      listAuditRecords: vi.fn(async () => []),
      getSystemState: vi.fn(() => {
        if (deferNextSysState) {
          deferNextSysState = false;
          const d = createDeferred<{ mode: "ACTIVE" | "REDUCING"; tsUtc: number }>();
          deferredASysStateCalls.push(d);
          return d.promise;
        }
        return Promise.resolve({ mode: "ACTIVE" as const, tsUtc: Date.now() });
      }),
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
      listSubAccounts: vi.fn(async () => subAccounts),
      getAccountSummary: vi.fn((subAccountId: string) => {
        if (subAccountId === "paper-default") {
          if (deferNextA) {
            const d = createDeferred<SubAccountSummary | null>();
            deferredASummaryCalls.push(d);
            return d.promise;
          }
          return Promise.resolve(summaryA);
        }
        if (deferNextB) {
          const d = createDeferred<SubAccountSummary | null>();
          deferredBSummaryCalls.push(d);
          return d.promise;
        }
        return Promise.resolve(summaryB);
      }),
      listExecutionRounds: vi.fn((params?: { subAccountId?: string }) => {
        if (params?.subAccountId === "paper-default") {
          if (deferNextA) {
            const d = createDeferred<readonly PositionRound[]>();
            deferredARoundCalls.push(d);
            return d.promise;
          }
          return Promise.resolve([roundA]);
        }
        return Promise.resolve([roundB]);
      }),
      listLedgerTransfers: vi.fn((params?: { subAccountId?: string }) => {
        if (params?.subAccountId === "paper-default") {
          if (deferNextA) {
            const d = createDeferred<readonly LedgerTransfer[]>();
            deferredALedgerCalls.push(d);
            return d.promise;
          }
          return Promise.resolve([transferA]);
        }
        return Promise.resolve([transferB]);
      }),
      listTradeJournal: vi.fn((params?: { subAccountId?: string }) => {
        if (params?.subAccountId === "paper-default") {
          if (deferNextA) {
            const d = createDeferred<readonly TradeJournalEntry[]>();
            deferredAJournalCalls.push(d);
            return d.promise;
          }
          return Promise.resolve([journalA]);
        }
        return Promise.resolve([journalB]);
      }),
      getTradeJournalSummary: vi.fn((subAccountId: string) => {
        if (subAccountId === "paper-default") {
          if (deferNextA) {
            const d = createDeferred<TradeJournalSummary | null>();
            deferredAJournalSumCalls.push(d);
            return d.promise;
          }
          return Promise.resolve(journalSummaryA);
        }
        return Promise.resolve(journalSummaryB);
      }),
      listReconciliationReports: vi.fn((subAccountId: string) => {
        if (subAccountId === "paper-default") {
          if (deferNextA) {
            const d = createDeferred<readonly ReconciliationReport[]>();
            deferredAReconcileCalls.push(d);
            return d.promise;
          }
          return Promise.resolve([reconcileA]);
        }
        return Promise.resolve([reconcileB]);
      }),
      previewSizing: previewSizingMock,
      subscribeEvents: vi.fn((onEvent: (e: CoreEvent) => void, onStatus?: (s: "connected" | "connecting" | "disconnected") => void) => {
        eventListeners.add(onEvent);
        if (onStatus) onStatus("connected");
        return () => {
          eventListeners.delete(onEvent);
        };
      }),
    } as unknown as TalariaGatewayClient;

    const ws = createChromeIntegratedWorkspace();
    const { container } = render(
      <App
        gatewayClient={gatewayClient}
        initialKeepDaemonOnClose={false}
        initialLocale="en"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    // Wait for initial sub-account A ("paper-default") to render in both header and ExecutionAccountPanel
    await waitFor(() => {
      expect(screen.getByTestId("header-subaccount-select")).toBeTruthy();
      expect(within(container).getByTestId("panel-execution")).toBeTruthy();
      expect(within(container).getByTestId("execution-account-summary").textContent).toContain("11111");
    });
    expect(within(container).getByTestId("execution-round-card-round-A")).toBeTruthy();
    expect(screen.getByTestId("header-account-equity").textContent).toContain("11111");

    // Step 1: Switch A -> B while B's summary is still pending -> A's state must clear IMMEDIATELY
    deferNextB = true;
    fireEvent.change(screen.getByTestId("header-subaccount-select"), {
      target: { value: "paper-beta" },
    });

    await waitFor(() => {
      expect((screen.getByTestId("header-subaccount-select") as HTMLSelectElement).value).toBe("paper-beta");
    });
    expect(within(container).queryByTestId("execution-account-summary")).toBeNull();
    expect(within(container).queryByTestId("execution-round-card-round-A")).toBeNull();
    expect(screen.queryByTestId("header-account-equity")).toBeNull();

    // Resolve B so B becomes active & rendered
    expect(deferredBSummaryCalls).toHaveLength(1);
    await act(async () => {
      deferredBSummaryCalls[0]!.resolve(summaryB);
    });
    await waitFor(() => {
      expect(within(container).getByTestId("execution-account-summary").textContent).toContain("22222");
    });
    expect(within(container).getByTestId("execution-round-card-round-B")).toBeTruthy();

    // Step 2: Switch B -> A (with A slow/deferred), then rapidly switch A -> B (B resolves fast!)
    deferNextA = true;
    deferNextSysState = true;
    deferNextB = false;

    fireEvent.change(within(container).getByTestId("execution-subaccount-select"), {
      target: { value: "paper-default" },
    });
    await waitFor(() => {
      expect(deferredASummaryCalls).toHaveLength(1);
    });
    // While A is still loading, B's data must also already be cleared
    expect(within(container).queryByTestId("execution-account-summary")).toBeNull();

    // Switch quickly back to B before A resolves
    fireEvent.change(screen.getByTestId("header-subaccount-select"), {
      target: { value: "paper-beta" },
    });

    await waitFor(() => {
      expect(within(container).getByTestId("execution-account-summary").textContent).toContain("22222");
      expect(within(container).getByTestId("execution-round-card-round-B")).toBeTruthy();
    });
    expect(screen.getByTestId("header-account-equity").textContent).toContain("22222");

    // Step 3: Now resolve A's stale deferred Promises AFTER B has rendered!
    await act(async () => {
      deferredASummaryCalls[0]!.resolve(summaryA);
      deferredARoundCalls[0]!.resolve([roundA]);
      deferredALedgerCalls[0]!.resolve([transferA]);
      deferredAJournalCalls[0]!.resolve([journalA]);
      deferredAJournalSumCalls[0]!.resolve(journalSummaryA);
      deferredAReconcileCalls[0]!.resolve([reconcileA]);
      deferredASysStateCalls[0]!.resolve({ mode: "REDUCING", tsUtc: Date.now() });
      await Promise.resolve();
      await Promise.resolve();
    });

    // Assert UI state stays strictly B's and is NEVER overwritten by A
    expect((screen.getByTestId("header-subaccount-select") as HTMLSelectElement).value).toBe("paper-beta");
    expect(
      (within(container).getByTestId("execution-subaccount-select") as HTMLSelectElement).value,
    ).toBe("paper-beta");
    expect(screen.getByTestId("header-account-equity").textContent).toContain("22222");
    expect(screen.getByTestId("header-account-equity").textContent).not.toContain("11111");

    const execPanel = within(container).getByTestId("panel-execution");
    expect(within(execPanel).getByTestId("execution-current-mode").textContent).toBe("Active");
    expect(within(execPanel).getByTestId("execution-account-summary").textContent).toContain("22222");
    expect(within(execPanel).getByTestId("execution-account-summary").textContent).not.toContain("11111");
    expect(within(execPanel).getByTestId("execution-round-card-round-B")).toBeTruthy();
    expect(within(execPanel).queryByTestId("execution-round-card-round-A")).toBeNull();

    // Ledger tab stays strictly B's
    fireEvent.click(within(execPanel).getByTestId("execution-tab-ledger"));
    expect(within(execPanel).getByTestId("execution-ledger-transfer-tr-B")).toBeTruthy();
    expect(within(execPanel).queryByTestId("execution-ledger-transfer-tr-A")).toBeNull();

    // Journal tab stays strictly B's
    fireEvent.click(within(execPanel).getByTestId("execution-tab-journal"));
    expect(within(execPanel).getByTestId("execution-journal-entry-j-B")).toBeTruthy();
    expect(within(execPanel).getByTestId("execution-journal-summary").textContent).toContain("222");
    expect(within(execPanel).queryByTestId("execution-journal-entry-j-A")).toBeNull();

    // Sizing Ticket uses strictly B's subAccountId ("paper-beta") and marginMode ("isolated", NOT A's "cross")
    fireEvent.click(within(execPanel).getByTestId("execution-tab-ticket"));
    fireEvent.click(within(execPanel).getByTestId("execution-ticket-preview-btn"));
    await waitFor(() => expect(previewSizingMock).toHaveBeenCalledTimes(1));
    expect(previewSizingMock).toHaveBeenCalledWith(
      expect.objectContaining({
        subAccountId: "paper-beta",
        marginMode: "isolated",
      }),
    );

    await waitFor(() => {
      expect(
        (within(execPanel).getByTestId("execution-ticket-submit-draft-btn") as HTMLButtonElement).disabled,
      ).toBe(false);
    });
    fireEvent.click(within(execPanel).getByTestId("execution-ticket-submit-draft-btn"));
    await waitFor(() => expect(submitDraftMock).toHaveBeenCalledTimes(1));
    expect(submitDraftMock).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          subAccountId: "paper-beta",
          marginMode: "isolated",
        }),
      }),
    );

    // Step 4: Also verify WS-triggered slow refresh while on A cannot overwrite fast switch to B
    deferNextA = false;
    fireEvent.change(screen.getByTestId("header-subaccount-select"), {
      target: { value: "paper-default" },
    });
    await waitFor(() => {
      expect(within(execPanel).getByTestId("execution-account-summary").textContent).toContain("11111");
    });

    // Emit WS execution.round_updated while on A with deferred A refresh
    deferNextA = true;
    deferNextSysState = true;
    act(() => {
      for (const listener of eventListeners) {
        listener({
          type: "execution.round_updated",
          round: roundA,
          tsUtc: Date.now(),
        } as unknown as CoreEvent);
      }
    });
    await waitFor(() => {
      expect(deferredASummaryCalls).toHaveLength(2);
    });

    // Switch to B fast before WS-triggered A refresh resolves
    fireEvent.change(screen.getByTestId("header-subaccount-select"), {
      target: { value: "paper-beta" },
    });
    await waitFor(() => {
      expect(within(execPanel).getByTestId("execution-account-summary").textContent).toContain("22222");
    });

    // Resolve stale WS-triggered A refresh after B rendered
    await act(async () => {
      deferredASummaryCalls[1]!.resolve(summaryA);
      deferredARoundCalls[1]!.resolve([roundA]);
      deferredALedgerCalls[1]!.resolve([transferA]);
      deferredAJournalCalls[1]!.resolve([journalA]);
      deferredAJournalSumCalls[1]!.resolve(journalSummaryA);
      deferredAReconcileCalls[1]!.resolve([reconcileA]);
      deferredASysStateCalls[1]!.resolve({ mode: "REDUCING", tsUtc: Date.now() });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(within(execPanel).getByTestId("execution-account-summary").textContent).toContain("22222");
    expect(within(execPanel).getByTestId("execution-account-summary").textContent).not.toContain("11111");
    expect(within(execPanel).getByTestId("execution-current-mode").textContent).toBe("Active");
    fireEvent.click(within(execPanel).getByTestId("execution-tab-positions"));
    expect(within(execPanel).getByTestId("execution-round-card-round-B")).toBeTruthy();
    expect(within(execPanel).queryByTestId("execution-round-card-round-A")).toBeNull();
  });

  it("defensively scopes rounds, summary, ledger, journal, ticket defaults, and interventions in ExecutionAccountPanel", async () => {
    const subA = makeSubAccountConfig("acct-a", "Account A", "cross");
    const subB = makeSubAccountConfig("acct-b", "Account B", "isolated");
    const summaryA = makeSubAccountSummary(subA, "99999", 88);
    const roundA = makeRound("round-A", "acct-a", "cross", 88);
    const roundB = makeRound("round-B", "acct-b", "isolated", 3);
    const transferA = makeTransfer("tr-A", "acct-a", "999");
    const transferB = makeTransfer("tr-B", "acct-b", "250");
    const journalA = makeJournalEntry("j-A", "acct-a", "999");
    const journalB = makeJournalEntry("j-B", "acct-b", "250");
    const journalSumA = makeJournalSummary("acct-a", "999");

    const interveneMock = vi.fn(async () => ({
      commandId: "cmd-b-1",
      roundId: "round-B",
      kind: "MOVE_TO_BREAKEVEN" as const,
      status: "APPLIED" as const,
      message: "ok",
      ledgerSeq: 4,
    }));
    const previewMock = vi.fn(async (_req: unknown) => null);
    const submitDraftMock = vi.fn(async (_input: unknown) => null);

    // Case 1: Active sub-account is acct-b while stale acct-a summary, rounds, ledger, and journal are present
    const { container, rerender } = render(
      <WorkbenchContext.Provider
        value={makeBaseContext({
          activeSubAccountId: "acct-b",
          subAccounts: [subA, subB],
          accountSummary: summaryA,
          executionRounds: [roundA, roundB],
          ledgerTransfers: [transferA, transferB],
          tradeJournalEntries: [journalA, journalB],
          tradeJournalSummary: journalSumA,
          interveneExecution: interveneMock,
          previewPositionSizing: previewMock,
          submitTradePlanDraft: submitDraftMock,
        })}
      >
        <ExecutionAccountPanel compactHeader />
      </WorkbenchContext.Provider>,
    );

    const panel = within(container).getByTestId("panel-execution");
    // Mismatched summaryA must NOT render
    expect(within(panel).queryByTestId("execution-account-summary")).toBeNull();
    // Only roundB is rendered; roundA is filtered out and count reflects only scoped rounds
    expect(within(panel).queryByTestId("execution-round-card-round-A")).toBeNull();
    expect(within(panel).getByTestId("execution-round-card-round-B")).toBeTruthy();
    expect(within(panel).getByTestId("execution-rounds-section").querySelector(".muted-count")?.textContent).toBe("1");

    // Intervention on roundB must use roundB's ledgerSeq (3), NOT mismatched summaryA.ledgerSeq (88)
    fireEvent.click(within(panel).getByTestId("execution-MOVE_TO_BREAKEVEN-round-B"));
    await waitFor(() => expect(interveneMock).toHaveBeenCalledTimes(1));
    expect(interveneMock).toHaveBeenCalledWith(
      expect.objectContaining({
        subAccountId: "acct-b",
        roundId: "round-B",
        basedOnLedgerSeq: 3,
      }),
    );

    // Ledger and Journal tabs must filter out acct-a entries and summary
    fireEvent.click(within(panel).getByTestId("execution-tab-ledger"));
    expect(within(panel).getByTestId("execution-ledger-transfer-tr-B")).toBeTruthy();
    expect(within(panel).queryByTestId("execution-ledger-transfer-tr-A")).toBeNull();

    fireEvent.click(within(panel).getByTestId("execution-tab-journal"));
    expect(within(panel).queryByTestId("execution-journal-summary")).toBeNull();
    expect(within(panel).getByTestId("execution-journal-entry-j-B")).toBeTruthy();
    expect(within(panel).queryByTestId("execution-journal-entry-j-A")).toBeNull();

    // Ticket preview and submit must NEVER inherit acct-a's "cross" marginMode
    fireEvent.click(within(panel).getByTestId("execution-tab-ticket"));
    fireEvent.click(within(panel).getByTestId("execution-ticket-preview-btn"));
    await waitFor(() => expect(previewMock).toHaveBeenCalledTimes(1));
    expect(previewMock).toHaveBeenCalledWith(
      expect.objectContaining({
        subAccountId: "acct-b",
        marginMode: "isolated",
      }),
    );

    fireEvent.click(within(panel).getByTestId("execution-ticket-submit-draft-btn"));
    await waitFor(() => expect(submitDraftMock).toHaveBeenCalledTimes(1));
    expect(submitDraftMock).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          subAccountId: "acct-b",
          marginMode: "isolated",
        }),
      }),
    );

    // Case 2: No subAccounts entry for acct-b and only roundA + summaryA ("cross") in context
    rerender(
      <WorkbenchContext.Provider
        value={makeBaseContext({
          activeSubAccountId: "acct-b",
          subAccounts: [],
          accountSummary: summaryA,
          executionRounds: [roundA],
          previewPositionSizing: previewMock,
          submitTradePlanDraft: submitDraftMock,
        })}
      >
        <ExecutionAccountPanel compactHeader />
      </WorkbenchContext.Provider>,
    );

    fireEvent.click(within(panel).getByTestId("execution-tab-positions"));
    expect(within(panel).getByTestId("execution-empty-rounds")).toBeTruthy();
    expect(within(panel).queryByTestId("execution-account-summary")).toBeNull();

    fireEvent.click(within(panel).getByTestId("execution-tab-ticket"));
    fireEvent.click(within(panel).getByTestId("execution-ticket-preview-btn"));
    await waitFor(() => expect(previewMock).toHaveBeenCalledTimes(2));
    expect(previewMock.mock.calls[1]?.[0]).toMatchObject({
      subAccountId: "acct-b",
      marginMode: "isolated",
    });
  });
});
