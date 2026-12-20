// @vitest-environment jsdom
/**
 * UI tests for Analysis Conclusions archive/export, WakeupCollabBar non-empty completion
 * & full list rendering, ProposalDraftInboxPanel archived briefing history + metadata,
 * and AgentReplayLabView FALLBACK badge + trace export.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import {
  assertDecimalStr,
  NOOP_HEALTH_READER,
  type AgentReplaySessionRecord,
  type AnalysisConclusion,
  type MarketBriefing,
  type WakeupEvent,
} from "@talaria/types";
import { AgentReplayLabView } from "../src/renderer/components/AgentReplayLabView.js";
import { LedgerJournalWorkspace } from "../src/renderer/components/LedgerJournalWorkspace.js";
import { ProposalDraftInboxPanel } from "../src/renderer/components/ProposalDraftInboxPanel.js";
import { WakeupCollabBar } from "../src/renderer/components/WakeupCollabBar.js";
import { WorkbenchContext, type WorkbenchContextValue } from "../src/renderer/context/WorkbenchContext.js";
import type { TalariaGatewayClient } from "../src/renderer/lib/gateway-client.js";
import { getWorkbenchMessages } from "../src/renderer/lib/i18n.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeBaseContext(overrides: Partial<WorkbenchContextValue> = {}): WorkbenchContextValue {
  const noop = async () => {};
  return {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    activeInstrument: null,
    activeVenue: "binance",
    timeframe: "1h",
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
    activeKindGroups: [
      "KEY_LEVEL",
      "MARKET_STRUCTURE",
      "TRENDLINE",
      "CHANNEL",
      "ANNOTATION",
      "DRAWING",
    ],
    plugins: [],
    briefings: [],
    conclusions: [],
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
    triggerLatchingStop: noop,
    releaseLatchingStop: noop,
    openDownloadsModal: () => {},
    enqueueDownloadJob: async () => ({}) as never,
    controlDownloadJob: noop,
    refreshLocalDatasets: noop,
    syncLocalDatasets: async () => ({ enqueuedJobs: [], skippedUpToDate: [] }),
    togglePinnedCollector: noop,
    refreshAll: noop,
    ...overrides,
  };
}

describe("Analysis Conclusions UI & Non-Swallow Wakeup Controls", () => {
  it("renders all >12 wakeup items with resultSummary / closedWithoutConclusion badge and passes closeWithoutConclusion on complete click", async () => {
    const updateWakeupStatusMock = vi.fn(async (wakeupId: string) => ({
      wakeupId,
      source: "HUMAN" as const,
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h" as const,
      snapshotId: "snap-1",
      cutoffTs: 1_700_000_000_000,
      analysisMode: "LIVE" as const,
      anchor: { kind: "single_bar" as const, startTs: 1_700_000_000_000, endTs: 1_700_000_000_000, label: "Bar" },
      status: "COMPLETED" as const,
      closedWithoutConclusion: true,
      createdTs: 1_700_000_000_000,
      updatedTs: 1_700_000_001_000,
    }));

    const wakeups: WakeupEvent[] = Array.from({ length: 15 }, (_, idx) => ({
      wakeupId: `wk-${idx + 1}`,
      source: idx % 2 === 0 ? "HUMAN" : "SCRIPT",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      snapshotId: `snap-${idx + 1}`,
      cutoffTs: 1_700_000_000_000 + idx * 60_000,
      analysisMode: "LIVE",
      anchor: {
        kind: "single_bar",
        startTs: 1_700_000_000_000 + idx * 60_000,
        endTs: 1_700_000_000_000 + idx * 60_000,
        label: `Bar #${idx + 1}`,
      },
      status: idx === 0 ? "WAITING_AGENT" : "COMPLETED",
      ...(idx === 1 ? { resultSummary: "Verified swing hold.", conclusionId: "conc-1" } : {}),
      ...(idx === 2 ? { closedWithoutConclusion: true } : {}),
      createdTs: 1_700_000_000_000 + idx * 60_000,
      updatedTs: 1_700_000_000_000 + idx * 60_000,
    }));

    render(
      <WakeupCollabBar
        locale="en"
        theme="dark"
        instrumentId="BINANCE:BTC-USDT-PERP"
        timeframe="1h"
        latestBarTs={1_700_000_000_000}
        selection={null}
        pickMode="off"
        onPickModeChange={() => {}}
        onClearSelection={() => {}}
        gatewayClient={{} as unknown as TalariaGatewayClient}
        recentWakeups={wakeups}
        onUpdateWakeupStatus={updateWakeupStatusMock}
      />,
    );

    fireEvent.click(screen.getByTestId("wakeup-history-toggle"));
    const historyPanel = screen.getByTestId("wakeup-history-panel");
    expect(within(historyPanel).getByTestId("wakeup-item-wk-15")).toBeTruthy();
    expect(within(historyPanel).getByTestId("wakeup-summary-wk-2").textContent).toContain(
      "Verified swing hold.",
    );
    expect(within(historyPanel).getByTestId("wakeup-no-conclusion-wk-3")).toBeTruthy();

    fireEvent.click(within(historyPanel).getByTestId("wakeup-complete-btn-wk-1"));
    expect(updateWakeupStatusMock).toHaveBeenCalledWith("wk-1", {
      status: "COMPLETED",
      closeWithoutConclusion: true,
    });
  });

  it("toggles archived briefings in ProposalDraftInboxPanel and renders rationale, author, timestamp, and evidenceRefs", () => {
    const baseTs = 1_700_000_000_000;
    const briefings: MarketBriefing[] = [
      {
        briefingId: "br-active",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        source: "AI",
        title: "Active BTC Brief",
        summary: "Holding upper balance",
        keyFindings: ["Positive delta"],
        rationale: "Confluence with 4H support",
        evidenceRefs: ["snap-a#bar-1"],
        snapshotId: "snap-a",
        wakeupId: "wk-10",
        createdBy: "codex-agent",
        createdTs: baseTs,
        updatedTs: baseTs,
        active: true,
      },
      {
        briefingId: "br-archived",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        source: "AI",
        title: "Archived BTC Brief",
        summary: "Prior setup completed",
        keyFindings: ["Target hit"],
        rationale: "Historical thesis archived after cleanup",
        evidenceRefs: ["snap-b#bar-9"],
        snapshotId: "snap-b",
        createdBy: "claude-agent",
        createdTs: baseTs - 3_600_000,
        updatedTs: baseTs - 1_800_000,
        active: false,
      },
    ];

    render(
      <WorkbenchContext.Provider value={makeBaseContext({ briefings })}>
        <ProposalDraftInboxPanel />
      </WorkbenchContext.Provider>,
    );

    expect(screen.getByTestId("briefing-card-br-active")).toBeTruthy();
    expect(screen.queryByTestId("briefing-card-br-archived")).toBeNull();
    expect(screen.getByTestId("briefing-card-br-active").textContent).toContain(
      "Confluence with 4H support",
    );
    expect(screen.getByTestId("briefing-card-br-active").textContent).toContain("codex-agent");
    expect(screen.getByTestId("briefing-card-br-active").textContent).toContain("snap-a#bar-1");

    fireEvent.click(screen.getByTestId("briefings-toggle-archived"));
    expect(screen.getByTestId("briefing-card-br-archived")).toBeTruthy();
    expect(screen.getByTestId("briefing-card-br-archived").textContent).toContain(
      "Historical thesis archived after cleanup",
    );
  });

  it("supports Conclusions archive subtab filtering, pagination, snapshot jump, and Markdown/JSON export in LedgerJournalWorkspace", () => {
    const refreshConclusions = vi.fn(async () => {});
    const loadMoreConclusions = vi.fn(async () => {});
    const exportConclusions = vi.fn(async (_filter, format = "markdown") => ({
      format,
      filename: format === "json" ? "conclusions.json" : "conclusions.md",
      mimeType: format === "json" ? "application/json" : "text/markdown",
      content: "exported",
      count: 2,
    }));
    const inspectSnapshot = vi.fn(async () => {});
    const setActiveWorkspaceMode = vi.fn();

    if (typeof URL.createObjectURL !== "function") {
      Object.defineProperty(URL, "createObjectURL", { value: vi.fn(() => "blob:mock"), configurable: true });
    } else {
      vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mock");
    }
    if (typeof URL.revokeObjectURL !== "function") {
      Object.defineProperty(URL, "revokeObjectURL", { value: vi.fn(), configurable: true });
    } else {
      vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    }

    const conclusions: AnalysisConclusion[] = [
      {
        conclusionId: "conc-1",
        seq: 2,
        analysisId: "ana-1",
        source: "AI",
        principal: "EXTERNAL_AGENT",
        actorId: "mcp-1",
        reportedActor: "codex-cli",
        model: "gpt-analysis",
        scopeKind: "single_instrument",
        verdict: "bullish",
        analysisMode: "LIVE",
        instrumentIds: ["BINANCE:BTC-USDT-PERP"],
        timeframes: ["4h"],
        title: "4H Break & Retest Bullish",
        summary: "Clean break-retest above 68k.",
        keyFindings: ["Volume expansion"],
        rationale: "Hold above LWP",
        evidenceRefs: ["snap-100#bar-1"],
        snapshotIds: ["snap-100"],
        wakeupId: "wk-100",
        createdTs: 1_700_000_000_000,
      },
      {
        conclusionId: "conc-2",
        seq: 1,
        analysisId: "ana-2",
        source: "AI",
        principal: "EXTERNAL_AGENT",
        actorId: "mcp-1",
        scopeKind: "market_wide",
        verdict: "stand_aside",
        analysisMode: "BACKTEST",
        cutoffTs: 1_699_900_000_000,
        instrumentIds: [],
        timeframes: ["1h"],
        title: "High Overlap Stand Aside",
        summary: "Whipsaw conditions across majors.",
        keyFindings: [],
        evidenceRefs: [],
        snapshotIds: [],
        createdTs: 1_699_900_000_000,
      },
    ];

    render(
      <WorkbenchContext.Provider
        value={makeBaseContext({
          conclusions,
          conclusionsTotalCount: 3,
          conclusionsNextCursor: 1,
          refreshConclusions,
          loadMoreConclusions,
          exportConclusions,
          inspectSnapshot,
          setActiveWorkspaceMode,
        })}
      >
        <LedgerJournalWorkspace />
      </WorkbenchContext.Provider>,
    );

    fireEvent.click(screen.getByTestId("audit-subtab-conclusions"));
    expect(screen.getByTestId("conclusions-tab-count").textContent).toBe("3");
    expect(screen.getByTestId("conclusion-card-conc-1")).toBeTruthy();
    expect(screen.getByTestId("conclusion-card-conc-2")).toBeTruthy();

    // Filter by verdict
    fireEvent.change(screen.getByTestId("conclusions-filter-verdict"), {
      target: { value: "stand_aside" },
    });
    expect(refreshConclusions).toHaveBeenCalledWith(expect.objectContaining({ verdict: "stand_aside" }));
    expect(screen.queryByTestId("conclusion-card-conc-1")).toBeNull();
    expect(screen.getByTestId("conclusion-card-conc-2")).toBeTruthy();

    // Reset verdict filter and test search
    fireEvent.change(screen.getByTestId("conclusions-filter-verdict"), {
      target: { value: "ALL" },
    });
    fireEvent.change(screen.getByTestId("conclusions-search-input"), {
      target: { value: "Retest" },
    });
    expect(screen.getByTestId("conclusion-card-conc-1")).toBeTruthy();
    expect(screen.queryByTestId("conclusion-card-conc-2")).toBeNull();

    // Snapshot jump
    fireEvent.click(screen.getByTestId("conclusion-snapshot-snap-100"));
    expect(setActiveWorkspaceMode).toHaveBeenCalledWith("trade");
    expect(inspectSnapshot).toHaveBeenCalledWith("snap-100", {
      triggerLabel: "4H Break & Retest Bullish",
    });

    // Cursor pagination & exports
    fireEvent.click(screen.getByTestId("conclusions-load-more"));
    expect(loadMoreConclusions).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("conclusions-export-md"));
    expect(exportConclusions).toHaveBeenCalledWith(expect.any(Object), "markdown");
    fireEvent.click(screen.getByTestId("conclusions-export-json"));
    expect(exportConclusions).toHaveBeenCalledWith(expect.any(Object), "json");
  });

  it("renders FALLBACK badge on fallback traces and exports AgentReplay traces as Markdown/JSON", async () => {
    if (typeof URL.createObjectURL !== "function") {
      Object.defineProperty(URL, "createObjectURL", { value: vi.fn(() => "blob:mock"), configurable: true });
    } else {
      vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mock");
    }
    if (typeof URL.revokeObjectURL !== "function") {
      Object.defineProperty(URL, "revokeObjectURL", { value: vi.fn(), configurable: true });
    } else {
      vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    }

    const sampleSession: AgentReplaySessionRecord = {
      sessionId: "ar-fallback-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      startTs: 1_700_000_000_000,
      endTs: 1_700_003_600_000,
      driverMode: "llm_endpoint",
      status: "completed",
      progress: {
        currentRunIndex: 0,
        totalRuns: 1,
        wakeupsProcessed: 1,
        barsProcessed: 5,
        totalBars: 5,
        percent: 100,
      },
      createdTs: 1_700_000_000_000,
      anonymized: false,
      plannedRuns: 1,
      completedRuns: 1,
      pendingWakeup: null,
      request: {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        startTs: 1_700_000_000_000,
        endTs: 1_700_003_600_000,
        warmupBars: 5,
        driverMode: "llm_endpoint",
        triggerMode: "bar_close",
        decisionStrideBars: 1,
        runs: 1,
        compareWithDeterministicBaseline: false,
        strategy: {
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("2"),
          takeProfitRR: assertDecimalStr("2"),
        },
      },
      activeRunTraces: [],
      runs: [
        {
          runIndex: 0,
          seed: 42,
          wakeupCount: 1,
          actionCounts: { HOLD: 1 },
          meanThinkingLatencyMs: 500,
          report: {
            runId: "rep-1",
            deterministicDigest: "dig-fallback-1",
            instrumentId: "BINANCE:BTC-USDT-PERP",
            timeframe: "1h",
            startTs: 1_700_000_000_000,
            endTs: 1_700_003_600_000,
            initialCapital: assertDecimalStr("10000"),
            finalEquity: assertDecimalStr("10000"),
            trades: [],
            equityCurve: [],
            warnings: [],
            waterfall: {
              grossTheoreticalPnl: assertDecimalStr("0"),
              latencyDriftCost: assertDecimalStr("0"),
              slippageCost: assertDecimalStr("0"),
              tradingFees: assertDecimalStr("0"),
              netFunding: assertDecimalStr("0"),
              liquidationPenalty: assertDecimalStr("0"),
              netPnl: assertDecimalStr("0"),
              identityResidual: assertDecimalStr("0"),
            },
            metrics: {
              netPnl: assertDecimalStr("0"),
              netReturnPct: assertDecimalStr("0"),
              cagrPct: assertDecimalStr("0"),
              maxDrawdown: assertDecimalStr("0"),
              maxDrawdownPct: assertDecimalStr("0"),
              maxUnderwaterMs: 0,
              calmarRatio: assertDecimalStr("0"),
              sharpeRatio: assertDecimalStr("0"),
              sortinoRatio: assertDecimalStr("0"),
              profitFactor: assertDecimalStr("0"),
              totalRounds: 0,
              wins: 0,
              losses: 0,
              even: 0,
              winRatePct: assertDecimalStr("0"),
              payoffRatio: assertDecimalStr("0"),
              meanR: assertDecimalStr("0"),
              medianR: assertDecimalStr("0"),
              maxConsecutiveLosses: 0,
              meanMfePct: assertDecimalStr("0"),
              meanMaePct: assertDecimalStr("0"),
              meanHoldingMs: 0,
              costToGrossRatio: assertDecimalStr("0"),
              turnoverNotional: assertDecimalStr("0"),
              buyHoldReturnPct: assertDecimalStr("0"),
              buyHoldPnl: assertDecimalStr("0"),
              outperformancePct: assertDecimalStr("0"),
            },
          },
          traces: [
            {
              traceId: "tr-1",
              runIndex: 0,
              wakeupIndex: 1,
              tsEvent: 1_700_000_000_000,
              displayTs: 1_700_000_000_000,
              triggerReason: "bar_close",
              anonymized: false,
              marketPrice: assertDecimalStr("50000"),
              effectiveLatencyMs: 500,
              decision: {
                action: "HOLD",
                rationale: "LLM parse error -> fallback HOLD",
                isFallback: true,
              },
              executionOutcome: "HOLD",
              outcomeDetail: "Fallback hold applied",
              equityAtDecision: assertDecimalStr("10000"),
            },
          ],
        },
      ],
    };

    const listAgentReplaySessions = vi.fn(async () => [
      {
        sessionId: sampleSession.sessionId,
        instrumentId: sampleSession.instrumentId,
        timeframe: sampleSession.timeframe,
        startTs: sampleSession.startTs,
        endTs: sampleSession.endTs,
        driverMode: sampleSession.driverMode,
        status: sampleSession.status,
        progress: sampleSession.progress,
        createdTs: sampleSession.createdTs,
        anonymized: sampleSession.anonymized,
        plannedRuns: sampleSession.plannedRuns,
        completedRuns: sampleSession.completedRuns,
      },
    ]);
    const getAgentReplaySession = vi.fn(async () => sampleSession);

    render(
      <WorkbenchContext.Provider
        value={makeBaseContext({
          listAgentReplaySessions,
          getAgentReplaySession,
        })}
      >
        <AgentReplayLabView />
      </WorkbenchContext.Provider>,
    );

    await screen.findByTestId("agent-tab-traces");
    fireEvent.click(screen.getByTestId("agent-tab-traces"));

    const row = screen.getByTestId("agent-trace-row-0");
    expect(within(row).getByTestId("agent-trace-fallback-0")).toBeTruthy();

    fireEvent.click(screen.getByTestId("agent-export-traces-md"));
    fireEvent.click(screen.getByTestId("agent-export-traces-json"));
    expect(listAgentReplaySessions).toHaveBeenCalledWith(50);
  });

  it("localizes all four LedgerJournalWorkspace sub-tabs and fallback Markdown export with zero English header or raw enum leaks under zh-CN", async () => {
    const capturedBlobs: string[] = [];
    const OriginalBlob = globalThis.Blob;
    class CapturingBlob extends OriginalBlob {
      constructor(parts: BlobPart[] = [], options?: BlobPropertyBag) {
        super(parts, options);
        if (options?.type?.includes("text/markdown")) {
          capturedBlobs.push(parts.map((p) => String(p)).join(""));
        }
      }
    }
    vi.stubGlobal("Blob", CapturingBlob);
    if (typeof URL.createObjectURL !== "function") {
      Object.defineProperty(URL, "createObjectURL", { value: vi.fn(() => "blob:mock"), configurable: true });
    } else {
      vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mock");
    }
    if (typeof URL.revokeObjectURL !== "function") {
      Object.defineProperty(URL, "revokeObjectURL", { value: vi.fn(), configurable: true });
    } else {
      vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    }

    const conclusions: AnalysisConclusion[] = [
      {
        conclusionId: "c-1",
        seq: 6,
        analysisId: "a-1",
        source: "AI",
        principal: "EXTERNAL_AGENT",
        actorId: "bot-1",
        scopeKind: "single_instrument",
        verdict: "bullish",
        analysisMode: "LIVE",
        instrumentIds: ["BINANCE:BTC-USDT-PERP"],
        timeframes: ["4h"],
        title: "突破回踩看多",
        summary: "站稳关键支撑位。",
        keyFindings: ["放量突破"],
        rationale: "结构完整",
        evidenceRefs: [],
        snapshotIds: [],
        wakeupId: "wk-1",
        briefingId: "br-1",
        draftId: "dr-1",
        roundId: "rd-1",
        replaySessionId: "rp-1",
        createdTs: 1_700_000_000_000,
      },
      {
        conclusionId: "c-2",
        seq: 5,
        analysisId: "a-2",
        source: "HUMAN",
        principal: "HUMAN",
        actorId: "trader-1",
        scopeKind: "multi_instrument",
        verdict: "bearish",
        analysisMode: "BACKTEST",
        instrumentIds: ["BINANCE:BTC-USDT-PERP", "BINANCE:ETH-USDT-PERP"],
        timeframes: ["1h"],
        title: "联动走弱",
        summary: "主流同步破位。",
        keyFindings: [],
        evidenceRefs: [],
        snapshotIds: [],
        createdTs: 1_700_000_001_000,
      },
      {
        conclusionId: "c-3",
        seq: 4,
        analysisId: "a-3",
        source: "SCRIPT",
        principal: "RESEARCH_SCRIPT",
        actorId: "scanner-1",
        scopeKind: "market_wide",
        verdict: "stand_aside",
        analysisMode: "LIVE",
        instrumentIds: [],
        timeframes: ["1d"],
        title: "全市场震荡观望",
        summary: "等待趋势明朗。",
        keyFindings: [],
        evidenceRefs: [],
        snapshotIds: [],
        createdTs: 1_700_000_002_000,
      },
      {
        conclusionId: "c-4",
        seq: 3,
        analysisId: "a-4",
        source: "AI",
        principal: "EXTERNAL_AGENT",
        actorId: "bot-1",
        scopeKind: "account",
        verdict: "action_proposed",
        analysisMode: "LIVE",
        instrumentIds: [],
        timeframes: [],
        title: "提议减仓",
        summary: "风险敞口接近上限。",
        keyFindings: [],
        evidenceRefs: [],
        snapshotIds: [],
        createdTs: 1_700_000_003_000,
      },
      {
        conclusionId: "c-5",
        seq: 2,
        analysisId: "a-5",
        source: "AI",
        principal: "EXTERNAL_AGENT",
        actorId: "bot-1",
        scopeKind: "research",
        verdict: "action_executed",
        analysisMode: "BACKTEST",
        instrumentIds: [],
        timeframes: [],
        title: "已执行止盈",
        summary: "达到目标位。",
        keyFindings: [],
        evidenceRefs: [],
        snapshotIds: [],
        createdTs: 1_700_000_004_000,
      },
      {
        conclusionId: "c-6",
        seq: 1,
        analysisId: "a-6",
        source: "SCRIPT",
        principal: "RESEARCH_SCRIPT",
        actorId: "guard-1",
        scopeKind: "replay",
        verdict: "risk_alert",
        analysisMode: "LIVE",
        instrumentIds: [],
        timeframes: [],
        title: "回放风控告警",
        summary: "检测到回撤逼近阈值。",
        keyFindings: [],
        evidenceRefs: [],
        snapshotIds: [],
        createdTs: 1_700_000_005_000,
      },
      {
        conclusionId: "c-7",
        seq: 7,
        analysisId: "a-7",
        source: "HUMAN",
        principal: "HUMAN",
        actorId: "trader-1",
        scopeKind: "account",
        verdict: "review",
        analysisMode: "LIVE",
        instrumentIds: [],
        timeframes: [],
        title: "周度复盘",
        summary: "整体守规。",
        keyFindings: [],
        evidenceRefs: [],
        snapshotIds: [],
        createdTs: 1_700_000_006_000,
      },
      {
        conclusionId: "c-8",
        seq: 8,
        analysisId: "a-8",
        source: "AI",
        principal: "EXTERNAL_AGENT",
        actorId: "bot-1",
        scopeKind: "single_instrument",
        verdict: "neutral",
        analysisMode: "LIVE",
        instrumentIds: ["BINANCE:SOL-USDT-PERP"],
        timeframes: ["15m"],
        title: "中性整理",
        summary: "区间内运行。",
        keyFindings: [],
        evidenceRefs: [],
        snapshotIds: [],
        createdTs: 1_700_000_007_000,
      },
    ];

    try {
      render(
        <WorkbenchContext.Provider
          value={makeBaseContext({
            locale: "zh-CN",
            messages: getWorkbenchMessages("zh-CN"),
            tradeJournalEntries: [
              {
                journalId: "j-1",
                subAccountId: "paper-default",
                roundId: "r-1",
                instrumentId: "BINANCE:BTC-USDT-PERP",
                direction: "long",
                source: "AI",
                plannedR: assertDecimalStr("2"),
                actualR: assertDecimalStr("1.5"),
                realizedNetPnl: assertDecimalStr("150"),
                complianceStatus: "VIOLATION_WIDENED_STOP",
                complianceLeakageR: assertDecimalStr("-0.5"),
                interventionCount: 1,
                interventionsSummary: "人工放宽止损",
                openedTs: 1_699_996_400_000,
                closedTs: 1_700_000_000_000,
              },
            ],
            ledgerTransfers: [
              {
                transferId: "t-1",
                seq: 1,
                subAccountId: "paper-default",
                venue: "binance",
                asset: "USDT",
                amount: assertDecimalStr("10000"),
                status: "posted",
                purpose: "INITIAL_DEPOSIT",
                entries: [
                  {
                    entryId: "e-1",
                    transferId: "t-1",
                    subAccountId: "paper-default",
                    venue: "binance",
                    asset: "USDT",
                    accountCode: "ASSET_AVAILABLE",
                    amount: assertDecimalStr("10000"),
                    tsUtc: 1_700_000_000_000,
                  },
                  {
                    entryId: "e-2",
                    transferId: "t-1",
                    subAccountId: "paper-default",
                    venue: "binance",
                    asset: "USDT",
                    accountCode: "EQUITY_CAPITAL",
                    amount: assertDecimalStr("-10000"),
                    tsUtc: 1_700_000_000_000,
                  },
                ],
                createdTs: 1_700_000_000_000,
              },
            ],
            audits: [
              {
                requestId: "req-1",
                tsUtc: 1_700_000_000_000,
                principal: "EXTERNAL_AGENT",
                actorId: "bot-1",
                action: "execution.order",
                resource: "paper-default",
                snapshotId: null,
                decision: "DENY",
                reason: "越权拒绝",
              },
            ],
            reconciliationReports: [
              {
                reportId: "rec-1",
                subAccountId: "paper-default",
                venue: "binance",
                trigger: "manual",
                status: "DISCREPANCY_LATCHED",
                checkedTs: 1_700_000_000_000,
                venuePositionCount: 1,
                venueOpenOrderCount: 0,
                venueAlgoOrderCount: 0,
                voidedPendingOrders: 0,
                resolvedUnknownOutbox: 0,
                discrepancies: [
                  {
                    kind: "MISSING_PROTECTIVE_STOP",
                    severity: "critical",
                    message: "缺少硬止损",
                    actionTaken: "已锁停",
                  },
                ],
                recommendedMode: "LATCHED_STOP",
              },
            ],
            conclusions,
          })}
        >
          <LedgerJournalWorkspace />
        </WorkbenchContext.Provider>,
      );

      // Summary strip + Journal sub-tab
      const workspace = screen.getByTestId("workspace-ledger-audit");
      expect(workspace.textContent).toContain("0 笔失衡（共 1 笔）");
      expect(workspace.textContent).not.toContain("unbalanced");
      const journalText = screen.getByTestId("audit-journal-table").textContent ?? "";
      for (const banned of [
        "Instrument / Side",
        "Compliance",
        "Planned R",
        "Actual R",
        "R Leakage",
        "Realized Net",
        "Interventions",
        "VIOLATION_WIDENED_STOP",
      ]) {
        expect(journalText).not.toContain(banned);
      }
      expect(journalText).toContain("标的 / 方向");
      expect(journalText).toContain("违规放宽止损");
      expect(journalText).toContain("做多");

      // Ledger sub-tab
      fireEvent.click(screen.getByTestId("audit-subtab-ledger"));
      const ledgerSectionText = screen.getByTestId("audit-ledger-section").textContent ?? "";
      for (const banned of [
        "Double-Entry Account Postings",
        "Timestamp",
        "INITIAL_DEPOSIT",
        "ASSET_AVAILABLE",
        "EQUITY_CAPITAL",
        "PENDING",
        "POSTED",
      ]) {
        expect(ledgerSectionText).not.toContain(banned);
      }
      expect(ledgerSectionText).toContain("初始入金");
      expect(ledgerSectionText).toContain("可用余额");
      expect(ledgerSectionText).toContain("权益资本");
      expect(ledgerSectionText).toContain("已过账");

      // Security & Reconcile sub-tab
      fireEvent.click(screen.getByTestId("audit-subtab-security"));
      const secText = screen.getByTestId("audit-security-stack").textContent ?? "";
      for (const banned of [
        "Timestamp",
        "Principal",
        "Decision",
        "SubAccount",
        "Venue / Trigger",
        "Mode Rec",
        "Discrepancies",
        "EXTERNAL_AGENT",
        "DISCREPANCY_LATCHED",
        "MISSING_PROTECTIVE_STOP",
        "LATCHED_STOP",
        "DENY",
      ]) {
        expect(secText).not.toContain(banned);
      }
      expect(secText).toContain("外部智能体");
      expect(secText).toContain("差异已锁停");
      expect(secText).toContain("缺失保护止损");
      expect(secText).toContain("单向停止已锁死");
      expect(secText).toContain("拒绝");

      // Conclusions sub-tab
      fireEvent.click(screen.getByTestId("audit-subtab-conclusions"));
      const concText = screen.getByTestId("audit-conclusions-section").textContent ?? "";
      for (const banned of [
        "single_instrument",
        "multi_instrument",
        "market_wide",
        "stand_aside",
        "action_proposed",
        "action_executed",
        "risk_alert",
        "Market-wide / Account",
        "EXTERNAL_AGENT",
        "RESEARCH_SCRIPT",
        "LIVE",
        "BACKTEST",
        "bullish",
        "bearish",
        "neutral",
        "review",
        "wakeup:",
        "briefing:",
        "draft:",
        "round:",
        "replay:",
      ]) {
        expect(concText).not.toContain(banned);
      }
      for (const expected of [
        "单标的",
        "跨标的",
        "全市场",
        "账户级",
        "研究扫描",
        "历史回放",
        "看多",
        "看空",
        "中性",
        "观望停手",
        "已提议动作",
        "已执行动作",
        "风控告警",
        "复盘结论",
        "实盘",
        "回测",
        "全市场 / 账户",
        "唤醒:wk-1",
      ]) {
        expect(concText).toContain(expected);
      }

      // Fallback Markdown export respects zh-CN locale
      fireEvent.click(screen.getByTestId("conclusions-export-md"));
      expect(capturedBlobs).toHaveLength(1);
      const md = capturedBlobs[0]!;
      expect(md).toContain("# Talaria 分析结论档案");
      expect(md).toContain("全市场 / 账户");
      expect(md).toContain("单标的");
      expect(md).toContain("观望停手");
      expect(md).not.toContain("Market-wide / Account");
      expect(md).not.toContain("single_instrument");
      expect(md).not.toContain("stand_aside");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("localizes AgentReplayLabView tables, outcome badges, wakeup console, and trace export under zh-CN and seeds decisionTrace keys in both locales", async () => {
    const capturedBlobs: string[] = [];
    const OriginalBlob = globalThis.Blob;
    class CapturingBlob extends OriginalBlob {
      constructor(parts: BlobPart[] = [], options?: BlobPropertyBag) {
        super(parts, options);
        if (options?.type?.includes("text/markdown")) {
          capturedBlobs.push(parts.map((p) => String(p)).join(""));
        }
      }
    }
    vi.stubGlobal("Blob", CapturingBlob);
    if (typeof URL.createObjectURL !== "function") {
      Object.defineProperty(URL, "createObjectURL", { value: vi.fn(() => "blob:mock"), configurable: true });
    } else {
      vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mock");
    }
    if (typeof URL.revokeObjectURL !== "function") {
      Object.defineProperty(URL, "revokeObjectURL", { value: vi.fn(), configurable: true });
    } else {
      vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    }

    const baseMetrics = {
      netPnl: assertDecimalStr("100"),
      netReturnPct: assertDecimalStr("1"),
      cagrPct: assertDecimalStr("12"),
      maxDrawdown: assertDecimalStr("20"),
      maxDrawdownPct: assertDecimalStr("0.2"),
      maxUnderwaterMs: 60_000,
      calmarRatio: assertDecimalStr("2"),
      sharpeRatio: assertDecimalStr("1.5"),
      sortinoRatio: assertDecimalStr("2"),
      profitFactor: assertDecimalStr("2"),
      totalRounds: 1,
      wins: 1,
      losses: 0,
      even: 0,
      winRatePct: assertDecimalStr("100"),
      payoffRatio: assertDecimalStr("2"),
      meanR: assertDecimalStr("1"),
      medianR: assertDecimalStr("1"),
      maxConsecutiveLosses: 0,
      meanMfePct: assertDecimalStr("2"),
      meanMaePct: assertDecimalStr("0.5"),
      meanHoldingMs: 60_000,
      costToGrossRatio: assertDecimalStr("0.1"),
      turnoverNotional: assertDecimalStr("1000"),
      buyHoldReturnPct: assertDecimalStr("0.5"),
      buyHoldPnl: assertDecimalStr("50"),
      outperformancePct: assertDecimalStr("0.5"),
    };

    const report = {
      runId: "rep-zh-1",
      deterministicDigest: "dig-zh-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h" as const,
      startTs: 1_700_000_000_000,
      endTs: 1_700_003_600_000,
      initialCapital: assertDecimalStr("10000"),
      finalEquity: assertDecimalStr("10100"),
      waterfall: {
        grossTheoreticalPnl: assertDecimalStr("110"),
        latencyDriftCost: assertDecimalStr("2"),
        slippageCost: assertDecimalStr("3"),
        tradingFees: assertDecimalStr("5"),
        netFunding: assertDecimalStr("0"),
        liquidationPenalty: assertDecimalStr("0"),
        netPnl: assertDecimalStr("100"),
        identityResidual: assertDecimalStr("0"),
      },
      metrics: baseMetrics,
      trades: [
        {
          roundId: "r-1",
          side: "long" as const,
          entryTs: 1_700_000_000_000,
          exitTs: 1_700_003_600_000,
          entryPrice: assertDecimalStr("50000"),
          exitPrice: assertDecimalStr("51000"),
          qty: assertDecimalStr("0.1"),
          stopLossPrice: assertDecimalStr("49000"),
          status: "CLOSED" as const,
          grossPnl: assertDecimalStr("110"),
          netPnl: assertDecimalStr("100"),
          fees: assertDecimalStr("5"),
          slippageCost: assertDecimalStr("3"),
          latencyDriftCost: assertDecimalStr("2"),
          netFunding: assertDecimalStr("0"),
          liquidationPenalty: assertDecimalStr("0"),
          rMultiple: assertDecimalStr("1"),
          mfePct: assertDecimalStr("2"),
          maePct: assertDecimalStr("0.5"),
          holdingMs: 3_600_000,
          exitReason: "TAKE_PROFIT",
        },
        {
          roundId: "r-2",
          side: "short" as const,
          entryTs: 1_700_003_600_000,
          exitTs: 1_700_007_200_000,
          entryPrice: assertDecimalStr("51000"),
          exitPrice: assertDecimalStr("51200"),
          qty: assertDecimalStr("0.1"),
          stopLossPrice: assertDecimalStr("52000"),
          status: "CLOSED" as const,
          grossPnl: assertDecimalStr("-20"),
          netPnl: assertDecimalStr("-25"),
          fees: assertDecimalStr("5"),
          slippageCost: assertDecimalStr("0"),
          latencyDriftCost: assertDecimalStr("0"),
          netFunding: assertDecimalStr("0"),
          liquidationPenalty: assertDecimalStr("0"),
          rMultiple: assertDecimalStr("-0.25"),
          mfePct: assertDecimalStr("0.5"),
          maePct: assertDecimalStr("0.4"),
          holdingMs: 3_600_000,
          exitReason: "END_OF_BACKTEST",
        },
      ],
      equityCurve: [],
      warnings: [],
    };

    const session: AgentReplaySessionRecord = {
      sessionId: "ar-zh-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      startTs: 1_700_000_000_000,
      endTs: 1_700_007_200_000,
      driverMode: "built_in_stochastic",
      status: "completed",
      progress: {
        currentRunIndex: 0,
        totalRuns: 1,
        wakeupsProcessed: 4,
        barsProcessed: 5,
        totalBars: 5,
        percent: 100,
      },
      createdTs: 1_700_000_000_000,
      anonymized: false,
      plannedRuns: 1,
      completedRuns: 1,
      pendingWakeup: null,
      request: {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        startTs: 1_700_000_000_000,
        endTs: 1_700_007_200_000,
        warmupBars: 5,
        driverMode: "built_in_stochastic",
        triggerMode: "hybrid",
        decisionStrideBars: 4,
        runs: 1,
        compareWithDeterministicBaseline: true,
        strategy: {
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("2"),
          takeProfitRR: assertDecimalStr("2"),
        },
      },
      monteCarlo: {
        plannedRuns: 1,
        completedRuns: 1,
        meanReturnPct: assertDecimalStr("1"),
        medianReturnPct: assertDecimalStr("1"),
        p10ReturnPct: assertDecimalStr("1"),
        p90ReturnPct: assertDecimalStr("1"),
        worstReturnPct: assertDecimalStr("1"),
        bestReturnPct: assertDecimalStr("1"),
        medianMaxDrawdownPct: assertDecimalStr("0.2"),
        worstMaxDrawdownPct: assertDecimalStr("0.2"),
        medianSharpe: assertDecimalStr("1.5"),
        meanTradesPerRun: assertDecimalStr("2"),
        decisionAgreementRatePct: assertDecimalStr("100"),
        baselineComparison: {
          baselineReport: report,
          medianAlphaReturnPct: assertDecimalStr("0"),
          medianAlphaNetPnl: assertDecimalStr("0"),
          winVsBaselineCount: 0,
          latencyCostDelta: assertDecimalStr("0"),
        },
      },
      activeRunTraces: [],
      runs: [
        {
          runIndex: 0,
          seed: 7,
          wakeupCount: 4,
          actionCounts: { OPEN_PLAN: 4 },
          meanThinkingLatencyMs: 300,
          report,
          traces: [
            {
              traceId: "tr-a",
              runIndex: 0,
              wakeupIndex: 1,
              tsEvent: 1_700_000_000_000,
              displayTs: 1_700_000_000_000,
              triggerReason: "BAR_CLOSE (stride=4)",
              anonymized: false,
              marketPrice: assertDecimalStr("50000"),
              effectiveLatencyMs: 300,
              decision: { action: "OPEN_PLAN", direction: "long", rationale: "趋势突破确认" },
              executionOutcome: "APPLIED",
              outcomeDetail: "已成交",
              equityAtDecision: assertDecimalStr("10000"),
            },
            {
              traceId: "tr-b",
              runIndex: 0,
              wakeupIndex: 2,
              tsEvent: 1_700_000_060_000,
              displayTs: 1_700_000_060_000,
              triggerReason: "SIGNAL:LONG (ema-cross)",
              anonymized: false,
              marketPrice: assertDecimalStr("50100"),
              effectiveLatencyMs: 300,
              decision: { action: "OPEN_PLAN", direction: "long", rationale: "风险超限" },
              executionOutcome: "RISK_DENIED",
              outcomeDetail: "拒绝",
              equityAtDecision: assertDecimalStr("10000"),
            },
            {
              traceId: "tr-c",
              runIndex: 0,
              wakeupIndex: 3,
              tsEvent: 1_700_000_120_000,
              displayTs: 1_700_000_120_000,
              triggerReason: "POSITION_CHECKPOINT (stride=4)",
              anonymized: false,
              marketPrice: assertDecimalStr("50200"),
              effectiveLatencyMs: 300,
              decision: { action: "TIGHTEN_STOP", rationale: "止损方向非法" },
              executionOutcome: "INVALID_STOP",
              outcomeDetail: "止损无效",
              equityAtDecision: assertDecimalStr("10000"),
            },
            {
              traceId: "tr-d",
              runIndex: 0,
              wakeupIndex: 4,
              tsEvent: 1_700_000_180_000,
              displayTs: 1_700_000_180_000,
              triggerReason: "bar_close",
              anonymized: false,
              marketPrice: assertDecimalStr("50300"),
              effectiveLatencyMs: 300,
              decision: { action: "OPEN_PLAN", direction: "short", rationale: "缩仓开空" },
              executionOutcome: "RESIZED",
              outcomeDetail: "已缩仓",
              equityAtDecision: assertDecimalStr("10000"),
            },
          ],
        },
      ],
    };

    try {
      render(
        <WorkbenchContext.Provider
          value={makeBaseContext({
            locale: "zh-CN",
            messages: getWorkbenchMessages("zh-CN"),
            listAgentReplaySessions: vi.fn(async () => [
              {
                sessionId: session.sessionId,
                instrumentId: session.instrumentId,
                timeframe: session.timeframe,
                startTs: session.startTs,
                endTs: session.endTs,
                driverMode: session.driverMode,
                status: session.status,
                progress: session.progress,
                createdTs: session.createdTs,
                anonymized: session.anonymized,
                plannedRuns: session.plannedRuns,
                completedRuns: session.completedRuns,
              },
            ]),
            getAgentReplaySession: vi.fn(async () => session),
          })}
        >
          <AgentReplayLabView />
        </WorkbenchContext.Provider>,
      );

      await screen.findByTestId("agent-ab-table");
      const bannerText = screen.getByTestId("agent-lab-banner").textContent ?? "";
      expect(bannerText).not.toContain("built_in_stochastic");
      expect(bannerText).not.toContain("completed");
      expect(bannerText).toContain("内置随机");
      expect(bannerText).toContain("已完成");

      const abText = screen.getByTestId("agent-ab-table").textContent ?? "";
      for (const banned of [
        "Cohort",
        "Net Return %",
        "MaxDD %",
        "Latency Cost",
        "Deterministic Baseline",
      ]) {
        expect(abText).not.toContain(banned);
      }
      expect(abText).toContain("对照分组");
      expect(abText).toContain("确定性基线");

      // Distribution tab
      fireEvent.click(screen.getByTestId("agent-tab-distribution"));
      const runsText = screen.getByTestId("agent-runs-table").textContent ?? "";
      for (const banned of ["Wakeups", "Mean Latency", "Residual", "Return %"]) {
        expect(runsText).not.toContain(banned);
      }
      expect(runsText).toContain("唤醒次数");

      // Traces tab
      fireEvent.click(screen.getByTestId("agent-tab-traces"));
      const tracesText = screen.getByTestId("agent-traces-table").textContent ?? "";
      for (const banned of [
        "Trigger",
        "Outcome",
        "Rationale",
        "RISK_DENIED",
        "INVALID_STOP",
        "APPLIED",
        "RESIZED",
        "OPEN_PLAN",
        "TIGHTEN_STOP",
        "BAR_CLOSE",
        "POSITION_CHECKPOINT",
        "SIGNAL:LONG",
      ]) {
        expect(tracesText).not.toContain(banned);
      }
      for (const expected of [
        "触发原因",
        "执行结果",
        "已执行",
        "风控拒绝",
        "无效止损",
        "已缩仓执行",
        "开仓计划",
        "收紧止损",
        "K线收盘（步长=4）",
        "持仓检查点（步长=4）",
        "信号：做多 (ema-cross)",
      ]) {
        expect(tracesText).toContain(expected);
      }

      // Trace Markdown export respects zh-CN locale
      fireEvent.click(screen.getByTestId("agent-export-traces-md"));
      expect(capturedBlobs).toHaveLength(1);
      expect(capturedBlobs[0]).toContain("# Agent 回放决策轨迹：ar-zh-1");
      expect(capturedBlobs[0]).toContain("风控拒绝");
      expect(capturedBlobs[0]).not.toContain("RISK_DENIED");
      expect(capturedBlobs[0]).not.toContain("built_in_stochastic");

      // Trades tab
      fireEvent.click(screen.getByTestId("agent-tab-trades"));
      const tradesText = screen.getByTestId("agent-trades-table").textContent ?? "";
      for (const banned of [
        "Round",
        "Side",
        "Entry → Exit",
        "Reason",
        "Fees / Slip / Lat",
        "TAKE_PROFIT",
        "END_OF_BACKTEST",
        "LONG",
        "SHORT",
      ]) {
        expect(tradesText).not.toContain(banned);
      }
      expect(tradesText).toContain("离场原因");
      expect(tradesText).toContain("止盈");
      expect(tradesText).toContain("回测结束平仓");
      expect(tradesText).toContain("做多");
      expect(tradesText).toContain("做空");

      // Verify pre-seeded decisionTrace dictionaries for Tickets 04 & 05
      const zhDt = getWorkbenchMessages("zh-CN").decisionTrace;
      const enDt = getWorkbenchMessages("en").decisionTrace;
      const gateStages = ["TRIGGER", "SYSTEM_HEALTH", "REGIME", "STRUCTURE", "SIZING", "OUTPUT"] as const;
      const gateStatuses = ["PASS", "WARN", "BLOCK", "SKIP"] as const;
      const actionTags = [
        "HOLD",
        "ENTER_LONG",
        "ENTER_SHORT",
        "REDUCE",
        "TIGHTEN_STOP",
        "MOVE_TO_BREAKEVEN",
        "CLOSE_ALL",
        "ONBOARDED",
        "SKIPPED",
        "ERROR",
      ] as const;
      const markGroups = ["agent_trajectory", "trade", "gate", "setup", "noise"] as const;
      const systemModes = ["ACTIVE", "ANALYSIS_ONLY", "REDUCING", "LATCHED_STOP"] as const;

      for (const k of gateStages) {
        expect(zhDt.gateStages[k]).toBeTruthy();
        expect(zhDt.gateStages[k]).not.toContain("_");
        expect(enDt.gateStages[k]).toBeTruthy();
      }
      for (const k of gateStatuses) {
        expect(zhDt.gateStatuses[k]).toBeTruthy();
        expect(enDt.gateStatuses[k]).toBeTruthy();
      }
      for (const k of actionTags) {
        expect(zhDt.actionTags[k]).toBeTruthy();
        expect(zhDt.actionTags[k]).not.toContain("_");
        expect(enDt.actionTags[k]).toBeTruthy();
      }
      for (const k of markGroups) {
        expect(zhDt.markGroups[k]).toBeTruthy();
        expect(zhDt.markGroups[k]).not.toContain("_");
        expect(enDt.markGroups[k]).toBeTruthy();
      }
      for (const k of systemModes) {
        expect(zhDt.systemModes[k]).toBeTruthy();
        expect(zhDt.systemModes[k]).not.toContain("_");
        expect(enDt.systemModes[k]).toBeTruthy();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
