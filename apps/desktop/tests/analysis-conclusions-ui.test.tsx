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
});
