// @vitest-environment jsdom
/**
 * Phase 2B Desktop & Vela Workbench Tests:
 * - SafeStorageCredentialVault OS encryption, SAFE_STORAGE_UNAVAILABLE refusal, zero secret leak in listSlots, and Electron IPC sender trust
 * - Chart PositionTool trade-plan extraction, stop drag tighten vs widen classification, active barriers, and BacktestReport TradeExecution mapping
 * - ExecutionAccountPanel (mode switcher, balances, rounds, fast interventions, widen confirmation, two-phase ledger, Trade Journal R-leakage)
 * - ProposalDraftInboxPanel (structured trade_plan approval with expectedVersion/contentHash + DRAFT_STALE retry)
 * - ResearchPanel Full-Cost Backtest tab (SVG 6-dim waterfall, equity curve, metrics, chart trade replay toggle)
 */
import { mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, waitFor, within } from "@testing-library/react";
import {
  assertDecimalStr,
  NOOP_HEALTH_READER,
  type AgentReplaySessionRecord,
  type BacktestJobRecord,
  type BacktestReport,
  type PositionRound,
  type ProposalDraft,
  type SubAccountSummary,
} from "@talaria/types";
import type { SerializedDrawing } from "@talaria/vela";
import {
  buildActiveRoundBarrierPriceLines,
  classifyStopDragIntervention,
  extractPositionToolPlanCandidate,
  projectBacktestReportToTradeExecutions,
} from "../src/chart/execution-chart-helpers.js";
import { SafeStorageCredentialVault } from "../src/electron/credential-vault.js";
import { registerWorkbenchIpcHandlers } from "../src/electron/main.js";
import { ExecutionAccountPanel } from "../src/renderer/components/ExecutionAccountPanel.js";
import { ExecutionTerminalDock } from "../src/renderer/components/ExecutionTerminalDock.js";
import { LedgerJournalWorkspace } from "../src/renderer/components/LedgerJournalWorkspace.js";
import { ProposalDraftInboxPanel } from "../src/renderer/components/ProposalDraftInboxPanel.js";
import { ResearchPanel } from "../src/renderer/components/ResearchPanel.js";
import { StrategyLabWorkspace } from "../src/renderer/components/StrategyLabWorkspace.js";
import { WorkbenchContext, type WorkbenchContextValue } from "../src/renderer/context/WorkbenchContext.js";
import { formatReadableDecimal } from "../src/renderer/lib/format.js";
import { GatewayHttpError } from "../src/renderer/lib/gateway-client.js";
import { getWorkbenchMessages } from "../src/renderer/lib/i18n.js";
import { TALARIA_IPC_CHANNELS } from "../src/shared/bridge.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-p2-desktop-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeBaseContext(overrides: Partial<WorkbenchContextValue> = {}): WorkbenchContextValue {
  const noop = async () => {};
  return {
    instrumentId: "BTC-USDT-PERP",
    activeInstrument: null,
    activeVenue: "binance",
    timeframe: "1m",
    venues: [],
    venueCapabilities: [],
    instruments: [],
    theme: "dark",
    locale: "en",
    messages: getWorkbenchMessages("en"),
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

describe("Phase 2B Desktop & Vela Execution Workbench", () => {
  it("encrypts API credentials with safeStorage, refuses plaintext when unavailable, never leaks secrets on listSlots, and enforces IPC trust", () => {
    const dir = makeTempDir();
    const vaultFile = path.join(dir, "credentials.enc.json");

    const xorSafeStorage = (available: boolean) => ({
      isEncryptionAvailable: () => available,
      encryptString: (plain: string) =>
        Buffer.from(Buffer.from(plain, "utf8").map((b) => b ^ 0x5a)),
      decryptString: (cipher: Buffer) =>
        Buffer.from(cipher.map((b) => b ^ 0x5a)).toString("utf8"),
    });

    const unavailableVault = new SafeStorageCredentialVault({
      filePath: vaultFile,
      safeStorage: xorSafeStorage(false),
    });
    expect(() =>
      unavailableVault.saveSlot({
        slotId: "live-binance",
        venue: "binance",
        label: "Binance Live",
        apiKey: "secret-key",
        apiSecret: "secret-val",
      }),
    ).toThrow(/SAFE_STORAGE_UNAVAILABLE/);

    const vault = new SafeStorageCredentialVault({
      filePath: vaultFile,
      safeStorage: xorSafeStorage(true),
      now: () => 1_700_000_000_000,
    });
    const saved = vault.saveSlot({
      slotId: "live-okx",
      venue: "okx",
      label: "OKX Main",
      apiKey: "okx-api-1",
      apiSecret: "okx-sec-1",
      passphrase: "pass-1",
    });
    expect(saved.encryptedWithSafeStorage).toBe(true);
    expect(statSync(vaultFile).mode & 0o777).toBe(0o600);

    const listed = vault.listSlots();
    expect(listed).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain("okx-api-1");
    expect(JSON.stringify(listed)).not.toContain("okx-sec-1");
    expect(JSON.stringify(listed)).not.toContain("pass-1");

    expect(vault.readDecryptedSlot("live-okx")?.passphrase).toBe("pass-1");

    const mainFrame = { frameId: 1 };
    const subFrame = { frameId: 2 };
    const webContents = { mainFrame };
    const handlers = new Map<string, (ev: { sender?: unknown; senderFrame?: unknown }, ...a: unknown[]) => unknown>();
    registerWorkbenchIpcHandlers(
      { handle: (ch, fn) => handlers.set(ch, fn) },
      {
        getMainWindow: () => ({ isDestroyed: () => false, webContents }),
        getConnection: () => ({ baseUrl: "http://127.0.0.1:4100", wsUrl: "ws://127.0.0.1:4100/ws/events", humanToken: "tok" }),
        getKeepDaemonOnClose: () => false,
        setKeepDaemonOnClose: () => {},
        credentialVault: vault,
      },
    );
    const untrusted = { sender: webContents, senderFrame: subFrame };
    const trusted = { sender: webContents, senderFrame: mainFrame };
    for (const ch of [
      TALARIA_IPC_CHANNELS.CREDENTIAL_LIST_SLOTS,
      TALARIA_IPC_CHANNELS.CREDENTIAL_SET,
      TALARIA_IPC_CHANNELS.CREDENTIAL_DELETE,
    ]) {
      expect(() => handlers.get(ch)!(untrusted, "live-okx")).toThrow(/Untrusted IPC sender/);
    }
    expect(handlers.get(TALARIA_IPC_CHANNELS.CREDENTIAL_LIST_SLOTS)!(trusted)).toHaveLength(1);
    expect(handlers.get(TALARIA_IPC_CHANNELS.CREDENTIAL_DELETE)!(trusted, "live-okx")).toBe(true);
  });

  it("extracts PositionTool trade plans, classifies stop drag tighten vs widen, and builds Vela barriers & backtest TradeExecution markers", () => {
    const drawing: SerializedDrawing = {
      id: "pos-1",
      type: "position",
      paneId: "price",
      anchors: [
        { time: 1_700_000_000_000, price: 50000 },
        { time: 1_700_000_060_000, price: 49000 },
        { time: 1_700_000_120_000, price: 53000 },
      ],
      style: {},
      locked: false,
      visible: true,
      zIndex: 0,
      createdAt: 1_700_000_000_000,
      props: { riskPercent: 1.5 },
    } as unknown as SerializedDrawing;

    const candidate = extractPositionToolPlanCandidate(drawing, "BTC-USDT-PERP", "paper-default", 1_700_000_000_000);
    expect(candidate?.direction).toBe("long");
    expect(candidate?.sizingRequest.entryPrice).toBe("50000");
    expect(candidate?.sizingRequest.stopLossPrice).toBe("49000");
    expect(candidate?.sizingRequest.takeProfitPrice).toBe("53000");
    expect(candidate?.sizingRequest.rUnitPct).toBe("1.5");

    expect(
      classifyStopDragIntervention(
        { direction: "long", stopLossPrice: assertDecimalStr("49000") },
        assertDecimalStr("49500"),
      ),
    ).toEqual({ kind: "TIGHTEN_STOP", requiresConfirm: false });

    expect(
      classifyStopDragIntervention(
        { direction: "long", stopLossPrice: assertDecimalStr("49000") },
        assertDecimalStr("48500"),
      ),
    ).toEqual({ kind: "WIDEN_STOP", requiresConfirm: true });

    expect(
      classifyStopDragIntervention(
        { direction: "short", stopLossPrice: assertDecimalStr("51000") },
        assertDecimalStr("50500"),
      ),
    ).toEqual({ kind: "TIGHTEN_STOP", requiresConfirm: false });

    const round: PositionRound = {
      roundId: "r-1",
      subAccountId: "paper-default",
      instrumentId: "BTC-USDT-PERP",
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
      unrealizedPnl: assertDecimalStr("50"),
      totalFees: assertDecimalStr("5"),
      netFunding: assertDecimalStr("-1"),
      liquidationPenalty: assertDecimalStr("0"),
      slippageCost: assertDecimalStr("1"),
      latencyDriftCost: assertDecimalStr("0"),
      interventionCount: 0,
      complianceStatus: "COMPLIANT",
      ledgerSeq: 4,
    };
    const barriers = buildActiveRoundBarrierPriceLines([round], "BTC-USDT-PERP");
    expect(barriers.map((b) => b.title)).toEqual(["ENTRY (LONG)", "HARD SL", "TP 1"]);

    const report: BacktestReport = {
      runId: "bt-1",
      deterministicDigest: "abc",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      startTs: 1_700_000_000_000,
      endTs: 1_700_000_900_000,
      initialCapital: assertDecimalStr("10000"),
      finalEquity: assertDecimalStr("10100"),
      waterfall: {
        grossTheoreticalPnl: assertDecimalStr("120"),
        latencyDriftCost: assertDecimalStr("5"),
        slippageCost: assertDecimalStr("5"),
        tradingFees: assertDecimalStr("10"),
        netFunding: assertDecimalStr("0"),
        liquidationPenalty: assertDecimalStr("0"),
        netPnl: assertDecimalStr("100"),
        identityResidual: assertDecimalStr("0"),
      },
      metrics: {
        netPnl: assertDecimalStr("100"),
        netReturnPct: assertDecimalStr("1"),
        cagrPct: assertDecimalStr("12"),
        maxDrawdown: assertDecimalStr("50"),
        maxDrawdownPct: assertDecimalStr("0.5"),
        maxUnderwaterMs: 600_000,
        calmarRatio: assertDecimalStr("4.0"),
        sharpeRatio: assertDecimalStr("2.1"),
        sortinoRatio: assertDecimalStr("3.0"),
        profitFactor: assertDecimalStr("99"),
        totalRounds: 1,
        wins: 1,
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
        costToGrossRatio: assertDecimalStr("0.1"),
        turnoverNotional: assertDecimalStr("10000"),
        buyHoldReturnPct: assertDecimalStr("0.5"),
        buyHoldPnl: assertDecimalStr("50"),
        outperformancePct: assertDecimalStr("0.5"),
      },
      trades: [
        {
          roundId: "bt-r1",
          side: "long",
          entryTs: 1_700_000_100_000,
          exitTs: 1_700_000_700_000,
          entryPrice: assertDecimalStr("50000"),
          exitPrice: assertDecimalStr("51000"),
          qty: assertDecimalStr("0.1"),
          stopLossPrice: assertDecimalStr("49000"),
          status: "CLOSED",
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
          holdingMs: 600_000,
          exitReason: "TAKE_PROFIT",
        },
      ],
      equityCurve: [
        {
          tsEvent: 1_700_000_100_000,
          equity: assertDecimalStr("10000"),
          drawdown: assertDecimalStr("0"),
          drawdownPct: assertDecimalStr("0"),
          benchmarkEquity: assertDecimalStr("10000"),
        },
        {
          tsEvent: 1_700_000_700_000,
          equity: assertDecimalStr("10100"),
          drawdown: assertDecimalStr("0"),
          drawdownPct: assertDecimalStr("0"),
          benchmarkEquity: assertDecimalStr("10050"),
        },
      ],
      warnings: [],
    };

    const markers = projectBacktestReportToTradeExecutions(report);
    expect(markers).toHaveLength(2);
    expect(markers[0]).toMatchObject({ kind: "entry", side: "buy", price: 50000 });
    expect(markers[1]).toMatchObject({ kind: "exit", side: "sell", price: 51000, label: "TAKE_PROFIT" });
  });

  it("renders ExecutionAccountPanel, DraftInbox trade_plan + DRAFT_STALE retry, and ResearchPanel Backtest SVG + Replay", async () => {
    const interveneMock = vi.fn(async () => ({
      commandId: "cmd-1",
      roundId: "r-1",
      kind: "TIGHTEN_STOP" as const,
      status: "APPLIED" as const,
      message: "ok",
      ledgerSeq: 5,
    }));
    const reconcileMock = vi.fn(async () => {});
    const setModeMock = vi.fn(async (mode: "ACTIVE" | "ANALYSIS_ONLY" | "REDUCING" | "LATCHED_STOP") => ({
      ok: true as const,
      mode,
    }));
    const enterReplayMock = vi.fn();

    const summary: SubAccountSummary = {
      config: {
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
      },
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
      consecutiveLosses: 1,
      activeRoundCount: 1,
      ledgerSeq: 4,
    };

    const round: PositionRound = {
      roundId: "r-1",
      subAccountId: "paper-default",
      instrumentId: "BTC-USDT-PERP",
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
      takeProfitTargets: [],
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

    const completedBtReport: BacktestReport = {
      runId: "bt-ui-1",
      deterministicDigest: "digest-ui",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      startTs: 1_700_000_000_000,
      endTs: 1_700_000_600_000,
      initialCapital: assertDecimalStr("10000"),
      finalEquity: assertDecimalStr("10250"),
      waterfall: {
        grossTheoreticalPnl: assertDecimalStr("300"),
        latencyDriftCost: assertDecimalStr("10"),
        slippageCost: assertDecimalStr("15"),
        tradingFees: assertDecimalStr("20"),
        netFunding: assertDecimalStr("-5"),
        liquidationPenalty: assertDecimalStr("0"),
        netPnl: assertDecimalStr("250"),
        identityResidual: assertDecimalStr("0"),
      },
      metrics: {
        netPnl: assertDecimalStr("250"),
        netReturnPct: assertDecimalStr("2.5"),
        cagrPct: assertDecimalStr("25"),
        maxDrawdown: assertDecimalStr("40"),
        maxDrawdownPct: assertDecimalStr("0.4"),
        maxUnderwaterMs: 300_000,
        calmarRatio: assertDecimalStr("5.0"),
        sharpeRatio: assertDecimalStr("2.4"),
        sortinoRatio: assertDecimalStr("3.1"),
        profitFactor: assertDecimalStr("99"),
        totalRounds: 1,
        wins: 1,
        losses: 0,
        even: 0,
        winRatePct: assertDecimalStr("100"),
        payoffRatio: assertDecimalStr("2.5"),
        meanR: assertDecimalStr("2.5"),
        medianR: assertDecimalStr("2.5"),
        maxConsecutiveLosses: 0,
        meanMfePct: assertDecimalStr("5"),
        meanMaePct: assertDecimalStr("0.2"),
        meanHoldingMs: 300_000,
        costToGrossRatio: assertDecimalStr("0.15"),
        turnoverNotional: assertDecimalStr("10000"),
        buyHoldReturnPct: assertDecimalStr("1.0"),
        buyHoldPnl: assertDecimalStr("100"),
        outperformancePct: assertDecimalStr("1.5"),
      },
      trades: [
        {
          roundId: "bt-r1",
          side: "long",
          entryTs: 1_700_000_100_000,
          exitTs: 1_700_000_400_000,
          entryPrice: assertDecimalStr("50000"),
          exitPrice: assertDecimalStr("52500"),
          qty: assertDecimalStr("0.1"),
          stopLossPrice: assertDecimalStr("49000"),
          status: "CLOSED",
          grossPnl: assertDecimalStr("280"),
          netPnl: assertDecimalStr("250"),
          fees: assertDecimalStr("20"),
          slippageCost: assertDecimalStr("10"),
          latencyDriftCost: assertDecimalStr("0"),
          netFunding: assertDecimalStr("0"),
          liquidationPenalty: assertDecimalStr("0"),
          rMultiple: assertDecimalStr("2.5"),
          mfePct: assertDecimalStr("5"),
          maePct: assertDecimalStr("0.2"),
          holdingMs: 300_000,
          exitReason: "TAKE_PROFIT",
        },
      ],
      equityCurve: [
        {
          tsEvent: 1_700_000_100_000,
          equity: assertDecimalStr("10000"),
          drawdown: assertDecimalStr("0"),
          drawdownPct: assertDecimalStr("0"),
          benchmarkEquity: assertDecimalStr("10000"),
        },
        {
          tsEvent: 1_700_000_400_000,
          equity: assertDecimalStr("10250"),
          drawdown: assertDecimalStr("0"),
          drawdownPct: assertDecimalStr("0"),
          benchmarkEquity: assertDecimalStr("10100"),
        },
      ],
      warnings: [],
    };

    const submitBacktestMock = vi.fn(async (): Promise<BacktestJobRecord> => ({
      jobId: "bt-job-1",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      startTs: 1_700_000_000_000,
      endTs: 1_700_000_600_000,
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
      createdTs: 1_700_000_600_000,
      request: {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        startTs: 1_700_000_000_000,
        endTs: 1_700_000_600_000,
        strategy: {},
      },
      sets: [{ label: "base", strategy: {}, report: completedBtReport }],
    }));

    let reviewCalls = 0;
    const reviewDraftMock = vi.fn(async (_id: string, _dec: string, opts?: { acknowledgeStale?: boolean }) => {
      reviewCalls += 1;
      if (reviewCalls === 1 && !opts?.acknowledgeStale) {
        throw new GatewayHttpError(409, "DRAFT_STALE", "Price drifted 95 bps");
      }
    });

    const tradePlanDraft: ProposalDraft = {
      draftId: "draft-tp-1",
      source: "AI",
      principal: "EXTERNAL_AGENT",
      instrumentId: "BTC-USDT-PERP",
      snapshotId: "snap-1",
      kind: "trade_plan",
      title: "Breakout Long Plan",
      rationale: "Support confirmed",
      evidenceRefs: ["snap-1#bar"],
      payload: {
        instrumentId: "BTC-USDT-PERP",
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

    const ctx = makeBaseContext({
      accountSummary: summary,
      executionRounds: [round],
      ledgerTransfers: [
        {
          transferId: "tr-1",
          subAccountId: "paper-default",
          venue: "binance",
          asset: "USDT",
          status: "posted",
          purpose: "ENTRY_MARGIN",
          amount: assertDecimalStr("500"),
          createdTs: 1_700_000_000_000,
          seq: 2,
          entries: [],
        },
      ],
      tradeJournalSummary: {
        subAccountId: "paper-default",
        totalTrades: 2,
        compliantTrades: 1,
        violationTrades: 1,
        compliantPnl: assertDecimalStr("300"),
        violationPnl: assertDecimalStr("-120"),
        compliantTotalR: assertDecimalStr("3.0"),
        violationTotalR: assertDecimalStr("-1.2"),
        totalComplianceLeakageR: assertDecimalStr("1.5"),
      },
      tradeJournalEntries: [
        {
          journalId: "j-1",
          subAccountId: "paper-default",
          roundId: "r-viol",
          instrumentId: "BTC-USDT-PERP",
          direction: "long",
          source: "HUMAN",
          complianceStatus: "VIOLATION_WIDENED_STOP",
          plannedR: assertDecimalStr("1.0"),
          actualR: assertDecimalStr("-1.2"),
          complianceLeakageR: assertDecimalStr("1.5"),
          realizedNetPnl: assertDecimalStr("-120"),
          interventionCount: 1,
          interventionsSummary: "WIDEN_STOP",
          openedTs: 1_700_000_000_000,
          closedTs: 1_700_000_300_000,
        },
      ],
      drafts: [tradePlanDraft],
      setTradingMode: setModeMock,
      interveneExecution: interveneMock,
      reconcileExecutionVenue: reconcileMock,
      reviewDraft: reviewDraftMock as never,
      submitBacktestJob: submitBacktestMock,
      enterBacktestTradeReplay: enterReplayMock,
      exitBacktestTradeReplay: vi.fn(),
    });

    const { container } = render(
      <WorkbenchContext.Provider value={ctx}>
        <ExecutionAccountPanel compactHeader />
        <ProposalDraftInboxPanel compactHeader />
        <ResearchPanel compactHeader />
      </WorkbenchContext.Provider>,
    );

    const execPanel = within(container).getByTestId("panel-execution");
    expect(within(execPanel).getByTestId("execution-account-summary").textContent).toContain("10000");

    // Trigger MOVE_TO_BREAKEVEN directly
    fireEvent.click(within(execPanel).getByTestId("execution-MOVE_TO_BREAKEVEN-r-1"));
    await waitFor(() => expect(interveneMock).toHaveBeenCalledTimes(1));

    // Attempt widen stop -> requires confirmation dialog
    fireEvent.change(within(execPanel).getByTestId("execution-stop-input-r-1"), {
      target: { value: "48500" },
    });
    fireEvent.click(within(execPanel).getByTestId("execution-stop-btn-r-1"));
    expect(within(execPanel).getByTestId("execution-widen-confirm-r-1")).toBeTruthy();
    fireEvent.click(within(execPanel).getByTestId("execution-widen-confirm-btn-r-1"));
    await waitFor(() => expect(interveneMock).toHaveBeenCalledTimes(2));

    // Switch to Ledger & Trade Journal tabs
    fireEvent.click(within(execPanel).getByTestId("execution-tab-ledger"));
    expect(within(execPanel).getByTestId("execution-ledger-transfer-tr-1")).toBeTruthy();

    fireEvent.click(within(execPanel).getByTestId("execution-tab-journal"));
    expect(within(execPanel).getByTestId("execution-journal-summary").textContent).toContain("1.5R");
    expect(within(execPanel).getByTestId("execution-journal-entry-j-1")).toBeTruthy();

    // ProposalDraftInboxPanel structured trade_plan + DRAFT_STALE retry
    const inbox = within(container).getByTestId("panel-draft-inbox");
    expect(within(inbox).getByTestId("draft-trade-plan-preview").textContent).toContain("Long Market");
    fireEvent.click(within(inbox).getByText("Confirm & Promote"));
    await waitFor(() => expect(within(inbox).getByTestId("draft-stale-warning")).toBeTruthy());
    fireEvent.click(within(inbox).getByTestId("draft-stale-ack-btn"));
    await waitFor(() => expect(reviewDraftMock).toHaveBeenCalledTimes(2));

    // ResearchPanel Full-Cost Backtest tab
    const research = within(container).getByTestId("panel-research");
    fireEvent.click(within(research).getByTestId("research-tab-backtest"));
    fireEvent.click(within(research).getByTestId("backtest-submit-btn"));
    await waitFor(() => expect(within(research).getByTestId("backtest-waterfall-svg")).toBeTruthy());
    expect(within(research).getByTestId("backtest-waterfall-residual").textContent).toContain("0");
    expect(within(research).getByTestId("backtest-equity-svg")).toBeTruthy();
    fireEvent.click(within(research).getByTestId("backtest-chart-replay-btn"));
    expect(enterReplayMock).toHaveBeenCalledWith(completedBtReport);
  });

  it("formats high-precision decimals cleanly and supports Benchmark Dock, Strategy Lab, and Ledger/Journal Workspaces", async () => {
    expect(formatReadableDecimal("10000", 2)).toBe("10000");
    expect(formatReadableDecimal("1.5", 2)).toBe("1.5");
    expect(formatReadableDecimal("0.4861256359477727494586495708163991", 2)).toBe("0.49");
    expect(formatReadableDecimal("-2.115329859798529532392234842790391", 2)).toBe("-2.12");

    const interveneMock = vi.fn(async () => null);
    const enterReplayMock = vi.fn();
    const navMock = vi.fn(async () => {});
    const setWsMock = vi.fn();
    const reconcileMock = vi.fn(async () => {});
    const completedReport: BacktestReport = {
      runId: "bt-lab-1",
      deterministicDigest: "d".repeat(64),
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      startTs: 1_700_000_000_000,
      endTs: 1_700_000_600_000,
      initialCapital: assertDecimalStr("10000"),
      finalEquity: assertDecimalStr("10185.5"),
      waterfall: {
        grossTheoreticalPnl: assertDecimalStr("220"),
        latencyDriftCost: assertDecimalStr("0"),
        slippageCost: assertDecimalStr("14.5"),
        tradingFees: assertDecimalStr("20"),
        netFunding: assertDecimalStr("0"),
        liquidationPenalty: assertDecimalStr("0"),
        netPnl: assertDecimalStr("185.5"),
        identityResidual: assertDecimalStr("0"),
      },
      metrics: {
        netPnl: assertDecimalStr("185.5"),
        netReturnPct: assertDecimalStr("1.855"),
        cagrPct: assertDecimalStr("45"),
        maxDrawdown: assertDecimalStr("30"),
        maxDrawdownPct: assertDecimalStr("0.3"),
        maxUnderwaterMs: 60_000,
        calmarRatio: assertDecimalStr("2"),
        sharpeRatio: assertDecimalStr("2.1"),
        sortinoRatio: assertDecimalStr("2.8"),
        profitFactor: assertDecimalStr("3.1"),
        totalRounds: 1,
        wins: 1,
        losses: 0,
        even: 0,
        winRatePct: assertDecimalStr("100"),
        payoffRatio: assertDecimalStr("2"),
        meanR: assertDecimalStr("1.85"),
        medianR: assertDecimalStr("1.85"),
        maxConsecutiveLosses: 0,
        meanMfePct: assertDecimalStr("2.4"),
        meanMaePct: assertDecimalStr("0.3"),
        meanHoldingMs: 120_000,
        costToGrossRatio: assertDecimalStr("0.15"),
        turnoverNotional: assertDecimalStr("10000"),
        buyHoldReturnPct: assertDecimalStr("1.0"),
        buyHoldPnl: assertDecimalStr("100"),
        outperformancePct: assertDecimalStr("0.855"),
      },
      trades: [
        {
          roundId: "bt-r1",
          side: "long",
          entryTs: 1_700_000_120_000,
          exitTs: 1_700_000_240_000,
          entryPrice: assertDecimalStr("50000"),
          exitPrice: assertDecimalStr("51200"),
          qty: assertDecimalStr("0.2"),
          stopLossPrice: assertDecimalStr("49500"),
          status: "CLOSED",
          grossPnl: assertDecimalStr("220"),
          netPnl: assertDecimalStr("185.5"),
          fees: assertDecimalStr("20"),
          slippageCost: assertDecimalStr("14.5"),
          latencyDriftCost: assertDecimalStr("0"),
          netFunding: assertDecimalStr("0"),
          liquidationPenalty: assertDecimalStr("0"),
          rMultiple: assertDecimalStr("1.855"),
          mfePct: assertDecimalStr("2.4"),
          maePct: assertDecimalStr("0.3"),
          holdingMs: 120_000,
          exitReason: "TAKE_PROFIT",
        },
      ],
      equityCurve: [
        {
          tsEvent: 1_700_000_120_000,
          equity: assertDecimalStr("10000"),
          drawdown: assertDecimalStr("0"),
          drawdownPct: assertDecimalStr("0"),
          benchmarkEquity: assertDecimalStr("10000"),
        },
        {
          tsEvent: 1_700_000_240_000,
          equity: assertDecimalStr("10185.5"),
          drawdown: assertDecimalStr("0"),
          drawdownPct: assertDecimalStr("0"),
          benchmarkEquity: assertDecimalStr("10100"),
        },
      ],
      warnings: [],
    };

    const listBtMock = vi.fn(async () => [
      {
        jobId: "bt-job-lab",
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m" as const,
        startTs: 1_700_000_000_000,
        endTs: 1_700_000_600_000,
        status: "completed" as const,
        progress: {
          completedSets: 1,
          totalSets: 1,
          currentSetIndex: 0,
          currentSetLabel: "base",
          barsProcessed: 20,
          totalBars: 20,
          percent: 100,
        },
        createdTs: 1_700_000_500_000,
      },
    ]);
    const getBtMock = vi.fn(async (): Promise<BacktestJobRecord> => ({
      jobId: "bt-job-lab",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      startTs: 1_700_000_000_000,
      endTs: 1_700_000_600_000,
      status: "completed",
      progress: {
        completedSets: 1,
        totalSets: 1,
        currentSetIndex: 0,
        currentSetLabel: "base",
        barsProcessed: 20,
        totalBars: 20,
        percent: 100,
      },
      createdTs: 1_700_000_500_000,
      request: {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        startTs: 1_700_000_000_000,
        endTs: 1_700_000_600_000,
        strategy: {},
      },
      sets: [{ label: "base", strategy: {}, report: completedReport }],
    }));

    const ctx = makeBaseContext({
      accountSummary: {
        config: {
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
        },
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
        compositeLeverage: assertDecimalStr("0.4861256"),
        openRiskR: assertDecimalStr("1"),
        dailyPnl: assertDecimalStr("0"),
        peakEquity: assertDecimalStr("10000"),
        drawdownPct: assertDecimalStr("0"),
        consecutiveLosses: 0,
        activeRoundCount: 1,
        ledgerSeq: 3,
      },
      executionRounds: [
        {
          roundId: "r-dock-1",
          subAccountId: "paper-default",
          instrumentId: "BTC-USDT-PERP",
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
          unrealizedPnl: assertDecimalStr("40"),
          totalFees: assertDecimalStr("4"),
          netFunding: assertDecimalStr("0"),
          liquidationPenalty: assertDecimalStr("0"),
          slippageCost: assertDecimalStr("0"),
          latencyDriftCost: assertDecimalStr("0"),
          interventionCount: 0,
          complianceStatus: "COMPLIANT",
          ledgerSeq: 3,
        },
      ],
      ledgerTransfers: [
        {
          transferId: "tr-bal-1",
          subAccountId: "paper-default",
          venue: "binance",
          asset: "USDT",
          status: "posted",
          purpose: "INITIAL_DEPOSIT",
          amount: assertDecimalStr("10000"),
          createdTs: 1_700_000_000_000,
          seq: 1,
          entries: [
            {
              entryId: "e-1",
              transferId: "tr-bal-1",
              subAccountId: "paper-default",
              venue: "binance",
              asset: "USDT",
              accountCode: "ASSET_AVAILABLE",
              amount: assertDecimalStr("10000"),
              tsUtc: 1_700_000_000_000,
            },
            {
              entryId: "e-2",
              transferId: "tr-bal-1",
              subAccountId: "paper-default",
              venue: "binance",
              asset: "USDT",
              accountCode: "EQUITY_CAPITAL",
              amount: assertDecimalStr("-10000"),
              tsUtc: 1_700_000_000_000,
            },
          ],
        },
      ],
      audits: [
        {
          requestId: "req-allow-1",
          tsUtc: 1_700_000_005_000,
          principal: "HUMAN",
          actorId: "human-1",
          action: "core.read",
          resource: "/api/execution/accounts",
          snapshotId: null,
          decision: "ALLOW",
          reason: "Routine read",
        },
        {
          requestId: "req-deny-1",
          tsUtc: 1_700_000_000_000,
          principal: "EXTERNAL_AGENT",
          actorId: "ext-1",
          action: "execution.mode.set",
          resource: "/api/system/mode",
          snapshotId: null,
          decision: "DENY",
          reason: "Forbidden for EXTERNAL_AGENT",
        },
      ],
      reconciliationReports: [
        {
          reportId: "rec-1",
          subAccountId: "paper-default",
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
        },
      ],
      tradeJournalEntries: [
        {
          journalId: "j-viol-1",
          subAccountId: "paper-default",
          roundId: "r-viol-1",
          instrumentId: "ETH-USDT-PERP",
          direction: "short",
          source: "HUMAN",
          complianceStatus: "VIOLATION_WIDENED_STOP",
          plannedR: assertDecimalStr("2.05"),
          actualR: assertDecimalStr("-0.06"),
          complianceLeakageR: assertDecimalStr("-2.11"),
          realizedNetPnl: assertDecimalStr("-6.20"),
          interventionCount: 1,
          interventionsSummary: "WIDEN_STOP",
          openedTs: 1_700_000_000_000,
          closedTs: 1_700_000_002_000,
        },
      ],
      interveneExecution: interveneMock,
      reconcileExecutionVenue: reconcileMock,
      listBacktestJobs: listBtMock,
      getBacktestJob: getBtMock,
      enterBacktestTradeReplay: enterReplayMock,
      navigateToTimestamp: navMock,
      setActiveWorkspaceMode: setWsMock,
    });

    const { container } = render(
      <WorkbenchContext.Provider value={ctx}>
        <ExecutionTerminalDock />
        <StrategyLabWorkspace />
        <LedgerJournalWorkspace />
      </WorkbenchContext.Provider>,
    );

    const dock = within(container).getByTestId("execution-terminal-dock");
    expect(dock.getAttribute("data-collapsed")).toBe("true");
    fireEvent.click(within(dock).getByTestId("dock-tab-positions"));
    expect(dock.getAttribute("data-collapsed")).toBe("false");
    expect(within(dock).getByTestId("dock-positions-table").textContent).toContain("49000");
    fireEvent.click(within(dock).getByTestId("dock-be-all-btn"));
    await waitFor(() => expect(interveneMock).toHaveBeenCalledTimes(1));
    fireEvent.click(within(dock).getByTestId("dock-tab-orders"));
    expect(within(dock).getByTestId("dock-orders-table").textContent).toContain("Hard Stop (Stop Market)");
    fireEvent.click(within(dock).getByTestId("dock-toggle-btn"));
    expect(dock.getAttribute("data-collapsed")).toBe("true");

    const lab = within(container).getByTestId("workspace-strategy-lab");
    await waitFor(() => expect(within(lab).getByTestId("lab-waterfall-svg")).toBeTruthy());
    expect(within(lab).getByTestId("lab-equity-svg")).toBeTruthy();
    fireEvent.click(within(lab).getByTestId("lab-tab-trades"));
    fireEvent.click(within(lab).getByTestId("lab-replay-trade-0"));
    expect(enterReplayMock).toHaveBeenCalledWith(completedReport);
    expect(navMock).toHaveBeenCalled();
    expect(setWsMock).toHaveBeenCalledWith("trade");

    const audit = within(container).getByTestId("workspace-ledger-audit");
    expect(within(audit).getByTestId("audit-zerosum-status").textContent).toContain("0 unbalanced");
    // Default sub-tab is Trade Journal
    expect(within(audit).getByTestId("audit-journal-table").textContent).toContain("ETH-USDT-PERP");
    // Switch to Double-Entry Ledger sub-tab
    fireEvent.click(within(audit).getByTestId("audit-subtab-ledger"));
    expect(within(audit).getByTestId("audit-ledger-table").textContent).toContain("Initial Deposit");
    expect(within(audit).getByTestId("audit-ledger-table").textContent).toContain("Σ=0");
    // Switch to Security Audit & Reconcile sub-tab (DENY-only filter active by default)
    fireEvent.click(within(audit).getByTestId("audit-subtab-security"));
    const secTable = within(audit).getByTestId("audit-security-table");
    expect(secTable.textContent).toContain("Deny");
    expect(secTable.textContent).not.toContain("Routine read");
    fireEvent.click(within(audit).getByTestId("audit-filter-all"));
    expect(within(audit).getByTestId("audit-security-table").textContent).toContain("Routine read");
    expect(within(audit).getByTestId("audit-reconcile-reports").textContent).toContain("Matched");
  });

  it("supports Agent Replay tab in StrategyLabWorkspace with Monte Carlo A/B and external_mcp wakeup stepping", async () => {
    const baseReport: BacktestReport = {
      runId: "ar-sess-1-r0",
      deterministicDigest: "dig-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      startTs: 1_700_000_000_000,
      endTs: 1_700_000_600_000,
      initialCapital: assertDecimalStr("10000"),
      finalEquity: assertDecimalStr("10150"),
      waterfall: {
        grossTheoreticalPnl: assertDecimalStr("200"),
        latencyDriftCost: assertDecimalStr("15"),
        slippageCost: assertDecimalStr("15"),
        tradingFees: assertDecimalStr("20"),
        netFunding: assertDecimalStr("0"),
        liquidationPenalty: assertDecimalStr("0"),
        netPnl: assertDecimalStr("150"),
        identityResidual: assertDecimalStr("0"),
      },
      metrics: {
        netPnl: assertDecimalStr("150"),
        netReturnPct: assertDecimalStr("1.5"),
        cagrPct: assertDecimalStr("12"),
        maxDrawdown: assertDecimalStr("40"),
        maxDrawdownPct: assertDecimalStr("0.4"),
        maxUnderwaterMs: 60_000,
        calmarRatio: assertDecimalStr("3"),
        sharpeRatio: assertDecimalStr("2.1"),
        sortinoRatio: assertDecimalStr("2.5"),
        profitFactor: assertDecimalStr("2.2"),
        totalRounds: 1,
        wins: 1,
        losses: 0,
        even: 0,
        winRatePct: assertDecimalStr("100"),
        payoffRatio: assertDecimalStr("2"),
        meanR: assertDecimalStr("1.5"),
        medianR: assertDecimalStr("1.5"),
        maxConsecutiveLosses: 0,
        meanMfePct: assertDecimalStr("2"),
        meanMaePct: assertDecimalStr("0.4"),
        meanHoldingMs: 120_000,
        costToGrossRatio: assertDecimalStr("0.25"),
        turnoverNotional: assertDecimalStr("20000"),
        buyHoldReturnPct: assertDecimalStr("0.5"),
        buyHoldPnl: assertDecimalStr("50"),
        outperformancePct: assertDecimalStr("1"),
      },
      trades: [],
      equityCurve: [
        {
          tsEvent: 1_700_000_000_000,
          equity: assertDecimalStr("10000"),
          drawdown: assertDecimalStr("0"),
          drawdownPct: assertDecimalStr("0"),
          benchmarkEquity: assertDecimalStr("10000"),
        },
        {
          tsEvent: 1_700_000_600_000,
          equity: assertDecimalStr("10150"),
          drawdown: assertDecimalStr("0"),
          drawdownPct: assertDecimalStr("0"),
          benchmarkEquity: assertDecimalStr("10050"),
        },
      ],
      warnings: [],
    };

    const awaitingSession: AgentReplaySessionRecord = {
      sessionId: "ar-mcp-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      startTs: 1_700_000_000_000,
      endTs: 1_700_000_600_000,
      driverMode: "external_mcp",
      status: "awaiting_decision",
      progress: {
        currentRunIndex: 0,
        totalRuns: 1,
        wakeupsProcessed: 1,
        barsProcessed: 10,
        totalBars: 30,
        percent: 33,
      },
      createdTs: 1_700_000_000_000,
      anonymized: true,
      plannedRuns: 1,
      completedRuns: 0,
      request: {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        startTs: 1_700_000_000_000,
        endTs: 1_700_000_600_000,
        driverMode: "external_mcp",
        anonymize: { enabled: true },
        strategy: { entryType: "MARKET" },
      },
      pendingWakeup: {
        wakeupIndex: 1,
        runIndex: 0,
        displaySymbol: "ASSET-A",
        timeframe: "1m",
        displayCutoffTs: 946_685_400_000,
        anonymized: true,
        priceNormalized: true,
        triggerReason: "BAR_CLOSE (stride=4)",
        currentPrice: assertDecimalStr("101.25"),
        markPrice: assertDecimalStr("101.25"),
        atr14: assertDecimalStr("0.45"),
        equity: assertDecimalStr("10000"),
        availableMargin: assertDecimalStr("10000"),
        activePosition: null,
        recentBars: [],
        pluginSignals: [],
        marketRegime: {
          timeframe: "1m",
          regimeCode: 2,
          regimeLabel: "TREND_EXPANSION",
          bftr: assertDecimalStr("0.62"),
          cleanScore: assertDecimalStr("0.78"),
          volRatio: assertDecimalStr("1.14"),
        },
        higherTfRegime: {
          timeframe: "15m",
          regimeCode: 1,
          regimeLabel: "TREND_MODERATE",
          bftr: assertDecimalStr("0.55"),
          cleanScore: assertDecimalStr("0.69"),
          volRatio: assertDecimalStr("1.05"),
        },
        keyLevels: [
          {
            timeframe: "15m",
            source: "swing_low",
            role: "support",
            price: assertDecimalStr("99.5"),
            distancePct: assertDecimalStr("-1.73"),
          },
          {
            timeframe: "1m",
            source: "swing_high",
            role: "resistance",
            price: assertDecimalStr("102.8"),
            distancePct: assertDecimalStr("1.53"),
          },
        ],
        promptSummary: "Symbol=ASSET-A",
      },
      runs: [
        {
          runIndex: 0,
          seed: 42,
          report: baseReport,
          traces: [
            {
              traceId: "tr-0-1",
              runIndex: 0,
              wakeupIndex: 1,
              tsEvent: 1_700_000_300_000,
              displayTs: 946_685_100_000,
              triggerReason: "BAR_CLOSE",
              anonymized: true,
              marketPrice: assertDecimalStr("101.25"),
              decision: {
                action: "OPEN_PLAN",
                direction: "long",
                rationale: "Breakout confirmation",
                confidence: assertDecimalStr("0.85"),
              },
              effectiveLatencyMs: 6000,
              executionOutcome: "APPLIED",
              outcomeDetail: "Queued LONG",
              equityAtDecision: assertDecimalStr("10000"),
            },
          ],
          wakeupCount: 1,
          actionCounts: { OPEN_PLAN: 1 },
          meanThinkingLatencyMs: 5000,
        },
      ],
      activeRunTraces: [],
      monteCarlo: {
        completedRuns: 1,
        plannedRuns: 1,
        medianReturnPct: assertDecimalStr("1.5"),
        meanReturnPct: assertDecimalStr("1.5"),
        p10ReturnPct: assertDecimalStr("1.5"),
        p90ReturnPct: assertDecimalStr("1.5"),
        bestReturnPct: assertDecimalStr("1.5"),
        worstReturnPct: assertDecimalStr("1.5"),
        medianMaxDrawdownPct: assertDecimalStr("0.4"),
        worstMaxDrawdownPct: assertDecimalStr("0.4"),
        medianSharpe: assertDecimalStr("2.1"),
        meanTradesPerRun: assertDecimalStr("1"),
        decisionAgreementRatePct: assertDecimalStr("100"),
        baselineComparison: {
          baselineReport: {
            ...baseReport,
            runId: "bt-base",
            metrics: { ...baseReport.metrics, netReturnPct: assertDecimalStr("0.5"), netPnl: assertDecimalStr("50") },
          },
          medianAlphaReturnPct: assertDecimalStr("1.0"),
          medianAlphaNetPnl: assertDecimalStr("100"),
          winVsBaselineCount: 1,
          latencyCostDelta: assertDecimalStr("5"),
        },
      },
    };

    const submitDecisionMock = vi.fn(async () => ({
      ...awaitingSession,
      status: "completed" as const,
      pendingWakeup: null,
    }));

    const submitBacktestMock = vi.fn(async (_req: unknown) => ({
      jobId: "bt-custom-1",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m" as const,
      startTs: Date.UTC(2025, 0, 1),
      endTs: Date.UTC(2025, 0, 10, 23, 59, 59, 999),
      status: "queued" as const,
      progress: {
        completedSets: 0,
        totalSets: 1,
        currentSetIndex: 0,
        currentSetLabel: "Default",
        barsProcessed: 0,
        totalBars: 0,
        percent: 0,
      },
      createdTs: 1_700_000_000_000,
      request: {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m" as const,
        startTs: Date.UTC(2025, 0, 1),
        endTs: Date.UTC(2025, 0, 10, 23, 59, 59, 999),
        strategy: { entryType: "MARKET" as const },
      },
      sets: [],
    }));
    const createAgentReplayMock = vi.fn(async (_req: unknown) => awaitingSession);

    const ctx = makeBaseContext({
      submitBacktestJob: submitBacktestMock,
      listBacktestJobs: async () => [],
      createAgentReplaySession: createAgentReplayMock,
      listAgentReplaySessions: async () => [awaitingSession],
      getAgentReplaySession: async () => awaitingSession,
      submitAgentReplayDecision: submitDecisionMock,
    });

    const { container } = render(
      <WorkbenchContext.Provider value={ctx}>
        <StrategyLabWorkspace />
      </WorkbenchContext.Provider>,
    );

    const lab = within(container).getByTestId("workspace-strategy-lab");
    fireEvent.change(within(lab).getByTestId("lab-start-date-input"), {
      target: { value: "2025-01-01" },
    });
    fireEvent.change(within(lab).getByTestId("lab-end-date-input"), {
      target: { value: "2025-01-10" },
    });
    fireEvent.click(within(lab).getByTestId("lab-submit-btn"));
    await waitFor(() => expect(submitBacktestMock).toHaveBeenCalledTimes(1));
    expect(submitBacktestMock.mock.calls[0]?.[0]).toMatchObject({
      startTs: Date.UTC(2025, 0, 1, 0, 0, 0, 0),
      endTs: Date.UTC(2025, 0, 10, 23, 59, 59, 999),
    });

    fireEvent.click(within(lab).getByTestId("lab-mode-agent"));

    await waitFor(() => expect(within(lab).getByTestId("agent-wakeup-console")).toBeTruthy());
    expect(within(lab).getByTestId("agent-wakeup-regime").textContent).toContain("Trend Expansion");
    expect(within(lab).getByTestId("agent-wakeup-regime").textContent).toContain("BFTR 0.62");
    expect(within(lab).getByTestId("agent-wakeup-regime").textContent).toContain("HTF 15m");
    expect(within(lab).getByTestId("agent-wakeup-key-levels").textContent).toContain("15m Support 99.5");
    expect(within(lab).getByTestId("agent-wakeup-key-levels").textContent).toContain("1m Resistance 102.8");
    expect(within(lab).getByTestId("agent-sandbox-mcp-hint").textContent).toContain(
      "/mcp?replaySessionId=ar-mcp-1",
    );
    expect(within(lab).getByTestId("agent-ab-table").textContent).toContain("+1%");
    fireEvent.change(within(lab).getByTestId("agent-start-date-input"), {
      target: { value: "2025-02-01" },
    });
    fireEvent.change(within(lab).getByTestId("agent-end-date-input"), {
      target: { value: "2025-02-15" },
    });
    fireEvent.change(within(lab).getByTestId("agent-entry-type-select"), {
      target: { value: "POST_ONLY" },
    });
    fireEvent.click(within(lab).getByTestId("agent-replay-submit-btn"));
    await waitFor(() => expect(createAgentReplayMock).toHaveBeenCalledTimes(1));
    expect(createAgentReplayMock.mock.calls[0]?.[0]).toMatchObject({
      startTs: Date.UTC(2025, 1, 1, 0, 0, 0, 0),
      endTs: Date.UTC(2025, 1, 15, 23, 59, 59, 999),
      strategy: { entryType: "POST_ONLY" },
    });

    fireEvent.click(within(lab).getByTestId("agent-tab-traces"));
    expect(within(lab).getByTestId("agent-traces-table").textContent).toContain("Breakout confirmation");
    fireEvent.click(within(lab).getByTestId("agent-step-submit-btn"));
    await waitFor(() => expect(submitDecisionMock).toHaveBeenCalledTimes(1));
  });

  it("renders paper sub-account AI autonomy toggle and hides it for live sub-accounts", async () => {
    const baseSub = {
      displayName: "Paper Lab",
      venue: "binance",
      marginMode: "isolated" as const,
      positionMode: "one_way" as const,
      initialBalance: assertDecimalStr("10000"),
      quoteAsset: "USDT",
      maxLeverage: 20,
      maxCompositeLeverage: assertDecimalStr("10"),
      defaultRUnitPct: assertDecimalStr("1"),
      maxSingleRPct: assertDecimalStr("2"),
      maxOpenRiskR: assertDecimalStr("6"),
      maxClusterRiskR: assertDecimalStr("3"),
      minNetRR: assertDecimalStr("1.5"),
      liqSafetyBufferPct: assertDecimalStr("1"),
      dailyLossLimitPct: assertDecimalStr("5"),
      peakDrawdownSoftPct: assertDecimalStr("10"),
      peakDrawdownHardPct: assertDecimalStr("15"),
      maxConsecutiveLosses: 5,
      highVolPercentileThreshold: assertDecimalStr("85"),
      highVolRiskScale: assertDecimalStr("0.5"),
      minProfitRForBreakeven: assertDecimalStr("0.8"),
      active: true,
      createdTs: 1_700_000_000_000,
      updatedTs: 1_700_000_000_000,
    };

    const paperDraftSub = {
      ...baseSub,
      subAccountId: "paper-lab",
      mode: "paper" as const,
      agentAutonomyMode: "DRAFT_ONLY" as const,
    };
    const liveSub = {
      ...baseSub,
      subAccountId: "live-main",
      displayName: "Live Main",
      mode: "live" as const,
      agentAutonomyMode: "DRAFT_ONLY" as const,
    };

    const upsertMock = vi.fn(async (cfg: typeof paperDraftSub) => cfg);
    const { container, rerender } = render(
      <WorkbenchContext.Provider
        value={makeBaseContext({
          activeSubAccountId: "paper-lab",
          subAccounts: [paperDraftSub, liveSub],
          upsertSubAccount: upsertMock as never,
        })}
      >
        <ExecutionAccountPanel compactHeader />
      </WorkbenchContext.Provider>,
    );

    const panel = within(container).getByTestId("panel-execution");
    expect(within(panel).getByTestId("execution-autonomy-badge").textContent).toContain("Draft Review (Human Approval)");
    fireEvent.click(within(panel).getByTestId("execution-autonomy-toggle-btn"));
    await waitFor(() => expect(upsertMock).toHaveBeenCalledTimes(1));
    expect(upsertMock.mock.calls[0]?.[0]).toMatchObject({
      subAccountId: "paper-lab",
      mode: "paper",
      agentAutonomyMode: "PAPER_AUTONOMOUS",
    });

    // Switch to live sub-account -> toggle button must NOT exist
    rerender(
      <WorkbenchContext.Provider
        value={makeBaseContext({
          activeSubAccountId: "live-main",
          subAccounts: [paperDraftSub, liveSub],
          upsertSubAccount: upsertMock as never,
        })}
      >
        <ExecutionAccountPanel compactHeader />
      </WorkbenchContext.Provider>,
    );
    expect(within(panel).getByTestId("execution-autonomy-badge").textContent).toContain("Human Gate Only");
    expect(within(panel).queryByTestId("execution-autonomy-toggle-btn")).toBeNull();
  });

  // Source: trade-layout-v2 issue 01 / spec §6.1
  it("validates gateway mode response and requires confirmation to unlock in ExecutionAccountPanel", async () => {
    const setTradingMode = vi.fn(async () => ({
      ok: false as const,
      mode: "ANALYSIS_ONLY" as const,
      error: "mode rejected by gateway",
    }));
    const releaseLatchingStop = vi.fn(async () => ({
      ok: true as const,
      mode: "ANALYSIS_ONLY" as const,
    }));

    const { container, rerender } = render(
      <WorkbenchContext.Provider
        value={makeBaseContext({
          systemMode: "ANALYSIS_ONLY",
          setTradingMode,
          releaseLatchingStop,
        })}
      >
        <ExecutionAccountPanel compactHeader />
      </WorkbenchContext.Provider>,
    );

    const panel = within(container).getByTestId("panel-execution");
    fireEvent.click(within(panel).getByTestId("execution-mode-btn-ACTIVE"));
    await waitFor(() => {
      expect(setTradingMode).toHaveBeenCalledTimes(1);
      expect(within(panel).getByTestId("execution-mode-error").textContent).toContain(
        "mode rejected by gateway",
      );
    });

    // When locked, clicking release stop requires confirmation (standalone inline confirm fallback)
    rerender(
      <WorkbenchContext.Provider
        value={makeBaseContext({
          systemMode: "LATCHED_STOP",
          setTradingMode,
          releaseLatchingStop,
        })}
      >
        <ExecutionAccountPanel compactHeader />
      </WorkbenchContext.Provider>,
    );

    fireEvent.click(within(panel).getByTestId("execution-release-stop-btn"));
    expect(releaseLatchingStop).not.toHaveBeenCalled();
    expect(within(panel).getByTestId("execution-unlock-confirm").textContent).toMatch(
      /will not automatically resume trading/i,
    );

    fireEvent.click(within(panel).getByTestId("execution-unlock-cancel-btn"));
    expect(releaseLatchingStop).not.toHaveBeenCalled();

    fireEvent.click(within(panel).getByTestId("execution-release-stop-btn"));
    fireEvent.click(within(panel).getByTestId("execution-unlock-confirm-btn"));
    await waitFor(() => {
      expect(releaseLatchingStop).toHaveBeenCalledTimes(1);
    });
  });
});

// ADR-0012: a missing target or counterfactual must not be rendered as a numeric R.
it("shows unevaluated violations in both journal views", () => {
  const ctx = makeBaseContext({
    tradeJournalEntries: [{
      journalId: "early", roundId: "r", subAccountId: "paper-default", instrumentId: "BTC-USDT-PERP",
      direction: "long", source: "HUMAN", complianceStatus: "VIOLATION_PREMATURE_EXIT",
      plannedR: null, actualR: assertDecimalStr("0.94"), complianceLeakageR: null,
      realizedNetPnl: assertDecimalStr("9.795"), interventionCount: 1, interventionsSummary: "Early exit",
      openedTs: 1_700_000_000_000, closedTs: 1_700_000_060_000,
    }],
    tradeJournalSummary: {
      subAccountId: "paper-default", totalTrades: 1, compliantTrades: 0, violationTrades: 1,
      compliantPnl: assertDecimalStr("0"), violationPnl: assertDecimalStr("9.795"),
      compliantTotalR: assertDecimalStr("0"), violationTotalR: assertDecimalStr("0.94"),
      totalComplianceLeakageR: null, unevaluatedViolationTrades: 1,
    },
  });
  const { container } = render(
    <WorkbenchContext.Provider value={ctx}>
      <ExecutionAccountPanel compactHeader />
      <LedgerJournalWorkspace />
    </WorkbenchContext.Provider>,
  );
  const view = within(container);
  fireEvent.click(view.getByTestId("execution-tab-journal"));
  for (const id of ["execution-journal-entry-early", "audit-journal-table"]) {
    const element = view.getByTestId(id);
    expect(element.textContent).toContain("0.94R");
    expect(element.textContent).toContain("Pending evaluation");
    expect(element.textContent).not.toContain("—R");
    expect(element.innerHTML).not.toContain("nullR");
  }
  expect(view.getByTestId("execution-journal-summary").textContent).toContain("1 pending");
});
