// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  Vela,
  type IChartRenderer,
  type IndicatorModel,
  type IndicatorRenderHandle,
  type MarketDataFeed,
  type OHLCV,
  type ScenePatch,
  type VisibleRange,
} from "@talaria/vela";
import { topbarActionOverride, type WidgetContext } from "@talaria/vela/plugin";
import {
  assertDecimalStr,
  type AnalysisConclusion,
  type BacktestReport,
  type ChartOverlay,
  type CoreEvent,
  type Instrument,
  type PositionRound,
  type ProposalDraft,
  type SnapshotReplayPayload,
  type SystemTradingModeInterval,
  type Timeframe,
} from "@talaria/types";
import {
  buildGhostSetupDrawing,
  buildGhostSetupPriceLines,
  countConclusionsByTrajectoryGroup,
  mapConclusionsToTimelineMarks,
} from "../src/chart/agent-trajectory.js";
import { projectSystemModeBands } from "../src/chart/system-mode-bands.js";
import { attachVelaCoreBridge } from "../src/chart/vela-cell-bridge.js";
import {
  AGGREGATED_SIGNALS_NATIVE_TYPE,
  BACKTEST_TRADES_NATIVE_TYPE,
  VelaCoreProjectionController,
  marketSubpaneToNativeType,
  projectOverlaysForBarReplayCursor,
  unregisterTalariaNativeIndicators,
} from "../src/chart/vela-core-projections.js";
import {
  bindTalariaWorkspaceChrome,
  ensureTalariaWorkspaceChromeRegistered,
  updateTalariaWorkspaceChrome,
} from "../src/chart/vela-workspace-chrome.js";
import {
  MultiTfClimateHudOverlay,
  clearMultiTfClimateHudCache,
} from "../src/renderer/components/MultiTfClimateHudOverlay.js";
import { ExecutionTerminalDock } from "../src/renderer/components/ExecutionTerminalDock.js";
import { ExecutionAccountPanel } from "../src/renderer/components/ExecutionAccountPanel.js";
import { ProposalDraftInboxPanel } from "../src/renderer/components/ProposalDraftInboxPanel.js";
import { LayersPopover } from "../src/renderer/components/ToolbarPopovers.js";
import { WorkbenchContext, type WorkbenchContextValue } from "../src/renderer/context/WorkbenchContext.js";
import { getWorkbenchMessages } from "../src/renderer/lib/i18n.js";
import type { PluginDescriptor, TalariaGatewayClient } from "../src/renderer/lib/gateway-client.js";

const BASE_TS = 1_700_000_000_000;
const HOUR_MS = 3_600_000;

const PERP_INST: Instrument = {
  instrumentId: "BINANCE:BTC-USDT-PERP",
  venue: "BINANCE",
  symbol: "BTCUSDT",
  baseAsset: "BTC",
  quoteAsset: "USDT",
  contractType: "perpetual",
  priceTick: assertDecimalStr("0.1"),
  qtyStep: assertDecimalStr("0.001"),
  priceScale: 1,
  qtyScale: 3,
  active: true,
};

const SPOT_INST: Instrument = {
  instrumentId: "BINANCE:BTC-USDT-SPOT",
  venue: "BINANCE",
  symbol: "BTCUSDT-SPOT",
  baseAsset: "BTC",
  quoteAsset: "USDT",
  contractType: "spot",
  priceTick: assertDecimalStr("0.01"),
  qtyStep: assertDecimalStr("0.00001"),
  priceScale: 2,
  qtyScale: 5,
  active: true,
};

function makeBars(count = 4): OHLCV[] {
  return Array.from({ length: count }, (_, i) => ({
    time: BASE_TS + i * HOUR_MS,
    open: 50_000 + i * 100,
    high: 50_100 + i * 100,
    low: 49_900 + i * 100,
    close: 50_050 + i * 100,
    volume: 10,
  }));
}

function createHeadlessChart(symbol: string, timeframe: string, bars: OHLCV[]) {
  const mountedModels = new Map<string, IndicatorModel>();
  const visibleRange: VisibleRange = {
    from: bars[0]?.time ?? BASE_TS,
    to: bars[bars.length - 1]?.time ?? BASE_TS + HOUR_MS,
  };
  const renderer: IChartRenderer = {
    capabilities: {
      panes: true,
      paneManagement: true,
      fills: "native",
      bgcolor: "native",
      hline: "native",
      markers: true,
      barcolor: "native",
      perPointColor: true,
      drawings: true,
      userDrawings: true,
      tables: false,
      inputsUI: false,
    },
    name: "ticket10-headless",
    features: [],
    applyFeature: vi.fn(),
    readFeature: vi.fn(() => undefined),
    mount: vi.fn(),
    setTheme: vi.fn(),
    resize: vi.fn(),
    destroy: vi.fn(),
    setBars: vi.fn(),
    updateBar: vi.fn(),
    ensurePane: vi.fn(),
    removePane: vi.fn(),
    mountIndicator: (model: IndicatorModel): IndicatorRenderHandle => {
      mountedModels.set(model.id, model);
      return { id: model.id };
    },
    updateIndicator: (handle: IndicatorRenderHandle, patch: ScenePatch) => {
      const prev = mountedModels.get(handle.id);
      if (!prev) return;
      if (patch.kind === "schema") {
        const nextSeries = prev.series
          .filter((s) => !patch.removed.includes(s.id))
          .concat(patch.added);
        mountedModels.set(handle.id, { ...prev, series: nextSeries });
        return;
      }
      const nextSeries = prev.series.map((s) => {
        const delta = patch.series.find((d) => d.seriesId === s.id);
        if (!delta) return s;
        if (s.kind === "markers" && delta.kind === "markers") {
          return { ...s, markers: delta.markers };
        }
        if ("points" in s && delta.kind === "points") {
          return { ...s, points: delta.points };
        }
        return s;
      });
      mountedModels.set(handle.id, {
        ...prev,
        series: nextSeries,
        ...(patch.lines ? { lines: patch.lines } : {}),
        ...(patch.boxes ? { boxes: patch.boxes } : {}),
        ...(patch.labels ? { labels: patch.labels } : {}),
        ...(patch.backgrounds ? { backgrounds: patch.backgrounds } : {}),
        ...(patch.priceLines ? { priceLines: patch.priceLines } : {}),
        ...(patch.trades ? { trades: patch.trades } : {}),
      });
    },
    removeIndicator: (handle: IndicatorRenderHandle) => {
      mountedModels.delete(handle.id);
    },
    setIndicatorInputs: vi.fn(),
    onInputChange: () => () => {},
    onRemoveIndicator: () => () => {},
    onCrosshairMove: () => () => {},
    onClick: () => () => {},
    getVisibleRange: () => visibleRange,
    setVisibleRange: () => {},
    onViewportChange: () => () => {},
  };

  const dataFeed: MarketDataFeed = {
    load: async () => bars.map((b) => ({ ...b })),
    subscribe: () => () => {},
  };

  const container = document.createElement("div");
  const chart = new Vela(
    container,
    { symbol, timeframe, volume: false, bars: bars.length },
    { renderer, dataFeed },
  );

  return {
    chart,
    getLatestModel: (id: string) => mountedModels.get(id),
  };
}

function makeGateway(overrides: Partial<TalariaGatewayClient> = {}): TalariaGatewayClient {
  return {
    listVenues: async () => [],
    listInstruments: async () => [PERP_INST, SPOT_INST],
    queryBars: async (instrumentId, timeframe, cutoffTs = BASE_TS) => ({
      instrument: PERP_INST,
      timeframe,
      cutoffTs,
      bars: [],
      derivatives: [],
    }),
    computeChartState: async (instrumentId, timeframe, cutoffTs = BASE_TS) => ({
      instrumentId,
      timeframe,
      cutoffTs,
      seriesByPlugin: {},
      overlays: [],
      signals: [],
      activePlugins: [],
    }),
    listPlugins: async () => [],
    setPluginConfig: async (pluginId, input) => ({
      pluginId,
      enabled: input.enabled,
      params: input.params,
      updatedTs: BASE_TS,
    }),
    listOverlays: async () => [],
    upsertOverlay: async (ov) => ov,
    editOverlayAsHuman: async () => {
      throw new Error("not implemented");
    },
    deactivateOverlay: async (overlayId) => ({
      overlayId,
      instrumentId: PERP_INST.instrumentId,
      kind: "key_level",
      source: "AI",
      title: "AI Level",
      geometry: { kind: "key_level", price: assertDecimalStr("50000"), startTs: BASE_TS },
      lineage: [],
      createdTs: BASE_TS,
      updatedTs: BASE_TS,
      active: false,
      impactedAlertRules: [
        {
          alertId: "al-1",
          name: "Touch AI Level",
          source: "HUMAN",
          instrumentId: PERP_INST.instrumentId,
          timeframe: "1h",
        },
      ],
    }),
    listDrafts: async () => [],
    reviewDraft: async () => {
      throw new Error("not implemented");
    },
    listAlertRules: async () => [],
    upsertAlertRule: async (r) => r,
    deleteAlertRule: async () => {},
    listAlertTriggers: async () => [],
    getSnapshot: async () => {
      throw new Error("not found");
    },
    listAuditRecords: async () => [],
    getSystemState: async () => ({ mode: "ANALYSIS_ONLY" }),
    triggerLatchingStop: async () => ({ mode: "LATCHED_STOP" }),
    releaseLatchingStop: async () => ({ mode: "ANALYSIS_ONLY" }),
    subscribeEvents: () => () => {},
    ...overrides,
  } as TalariaGatewayClient;
}

function makeRound(roundId = "r-1"): PositionRound {
  return {
    roundId,
    subAccountId: "paper-default",
    instrumentId: PERP_INST.instrumentId,
    direction: "long",
    status: "OPEN",
    marginMode: "isolated",
    leverage: 10,
    entryAvgPrice: assertDecimalStr("50000"),
    stopLossPrice: assertDecimalStr("49000"),
    currentQty: assertDecimalStr("1"),
    peakQty: assertDecimalStr("1"),
    takeProfitTargets: [{ price: assertDecimalStr("52000"), ratioPct: assertDecimalStr("100") }],
    realizedPnl: assertDecimalStr("0"),
    unrealizedPnl: assertDecimalStr("100"),
    totalFees: assertDecimalStr("5"),
    netFunding: assertDecimalStr("0"),
    complianceStatus: "COMPLIANT",
    ledgerSeq: 1,
    openedTs: BASE_TS,
    updatedTs: BASE_TS,
  } as unknown as PositionRound;
}

function makeDraft(draftId = "d-1"): ProposalDraft {
  return {
    draftId,
    instrumentId: PERP_INST.instrumentId,
    snapshotId: "snap-1",
    kind: "trade_plan",
    source: "AI",
    status: "PENDING_REVIEW",
    title: "Long Plan",
    rationale: "Test rationale",
    evidenceRefs: ["snap-1#bar"],
    payload: {
      subAccountId: "paper-default",
      instrumentId: PERP_INST.instrumentId,
      direction: "long",
      entryType: "MARKET",
      entryPrice: assertDecimalStr("50000"),
      stopLossPrice: assertDecimalStr("49000"),
      sizingMode: "r_unit",
      rUnitPct: assertDecimalStr("1"),
      leverage: 10,
      marginMode: "isolated",
      validUntilTs: BASE_TS + 3_600_000,
    },
    createdTs: BASE_TS,
    updatedTs: BASE_TS,
  } as unknown as ProposalDraft;
}

function makeWorkbenchValue(overrides: Partial<WorkbenchContextValue> = {}): WorkbenchContextValue {
  const noop = async () => {};
  return {
    instrumentId: PERP_INST.instrumentId,
    timeframe: "1h",
    venues: [],
    venueCapabilities: [],
    instruments: [PERP_INST, SPOT_INST],
    theme: "dark",
    locale: "zh-CN",
    messages: getWorkbenchMessages("zh-CN"),
    wsStatus: "connected",
    systemMode: "ANALYSIS_ONLY",
    systemHealth: { status: "healthy", updatedTs: BASE_TS, venues: [], checks: [] } as unknown as WorkbenchContextValue["systemHealth"],
    systemAnomalies: [],
    systemHealthPanelOpen: false,
    notificationSettingsOpen: false,
    externalAiConnectOpen: false,
    aiUnreadCount: 0,
    keepDaemonOnClose: false,
    daemonStatus: { status: "running", pid: 1, port: 47821, managed: false } as unknown as WorkbenchContextValue["daemonStatus"],
    loading: false,
    loadingMoreHistory: false,
    hasMoreHistory: false,
    loadedMarket: { instrumentId: PERP_INST.instrumentId, timeframe: "1h" },
    errorBanner: null,
    bars: [],
    seriesByPlugin: {},
    seriesMetaByPlugin: {},
    latestDerivatives: {},
    derivatives: [],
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
    setInstrumentId: () => {},
    setTimeframe: () => {},
    discoverVenueInstruments: async () => [],
    selectInstrumentFromVenue: async () => {},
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
    deleteAlertRule: noop,
    inspectSnapshot: noop,
    clearInspectedSnapshot: () => {},
    triggerLatchingStop: async () => ({ ok: true, mode: "LATCHED_STOP" }),
    releaseLatchingStop: async () => ({ ok: true, mode: "ANALYSIS_ONLY" }),
    ...overrides,
  } as WorkbenchContextValue;
}

afterEach(() => {
  cleanup();
  clearMultiTfClimateHudCache();
  unregisterTalariaNativeIndicators();
});

describe("Ticket 10: Core projections, unified replay locks, PIT clipping, and UI alignment", () => {
  it("MultiTfClimateHudOverlay shows unknown when Core climateSummary is absent (zero local formula fallback)", async () => {
    const queryBars = vi.fn();
    const client = makeGateway({
      computeChartState: vi.fn(async (instrumentId, timeframe, cutoffTs = BASE_TS) => ({
        instrumentId,
        timeframe,
        cutoffTs,
        seriesByPlugin: {
          "indicator.market-regime": [
            {
              tsEvent: BASE_TS,
              values: {
                regimeCode: assertDecimalStr("2"),
                bftr: assertDecimalStr("0.91"),
                volRatio: assertDecimalStr("1.80"),
              },
            },
          ],
        },
        overlays: [],
        signals: [],
        activePlugins: [],
      })),
      queryBars,
    });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const cell = { id: "c1", host, chart: { renderer: { getPricePaneMetrics: () => null } } } as never;

    render(
      <MultiTfClimateHudOverlay
        gatewayClient={client}
        cell={cell}
        instrumentId={PERP_INST.instrumentId}
        instruments={[PERP_INST, SPOT_INST]}
        locale="zh-CN"
        theme="dark"
        cutoffTs={BASE_TS}
      />,
    );
    fireEvent.click(screen.getByTestId("multi-tf-climate-hud-toggle"));
    await waitFor(() => {
      expect(screen.getByTestId("multi-tf-hud-driver-1D").textContent).toBe("—");
    });
    expect(screen.getByTestId("multi-tf-climate-hud-toggle").textContent).toContain("1D —");
    expect(queryBars).not.toHaveBeenCalled();
    host.remove();
  });

  it("Snapshot Chart Replay renders Core aggregatedSignals and marketDataSeries CVD, and hides live PositionRound barriers", async () => {
    const bars = makeBars(3);
    const harness = createHeadlessChart(PERP_INST.instrumentId, "60", bars);
    await harness.chart.ready();
    const controller = new VelaCoreProjectionController({ instruments: [PERP_INST, SPOT_INST] });
    controller.bindChart("c-snap", harness.chart, {
      instrumentId: PERP_INST.instrumentId,
      timeframe: "1h",
      enabledMarketSubpanes: ["cvd-usd"],
    });
    controller.setActiveExecutionRounds("c-snap", [makeRound()]);

    const payload: SnapshotReplayPayload = {
      snapshot: {
        snapshotId: "snap-1",
        instrumentId: PERP_INST.instrumentId,
        timeframe: "1h",
        cutoffTs: bars[2]!.time,
        reason: "MANUAL_VIEW",
        sha256: "a".repeat(64),
        createdTs: bars[2]!.time,
        barCount: 3,
        derivativeCount: 0,
      },
      parameterSource: "SNAPSHOT_CONTEXT",
      bars: bars.map((b) => ({
        instrumentId: PERP_INST.instrumentId,
        timeframe: "1h" as Timeframe,
        tsEvent: b.time,
        tsAvailable: b.time + HOUR_MS,
        open: assertDecimalStr(String(b.open)),
        high: assertDecimalStr(String(b.high)),
        low: assertDecimalStr(String(b.low)),
        close: assertDecimalStr(String(b.close)),
        volume: assertDecimalStr("10"),
        isClosed: true,
      })),
      derivatives: [],
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [],
      signals: [],
      aggregatedSignals: [
        {
          id: `agg-sig:${bars[1]!.time}:bullish`,
          tsEvent: bars[1]!.time,
          direction: "bullish",
          tier: 3,
          signalCount: 2,
          familyCount: 2,
          families: ["liquidity", "price-action"],
          anchorPrice: assertDecimalStr("50000"),
          hasCoreSignal: true,
          items: [
            {
              pluginId: "signal.liquidity-sweep",
              signalName: "bullish_sweep",
              direction: "bullish",
              family: "liquidity",
              price: assertDecimalStr("50000"),
            },
            {
              pluginId: "signal.pa-pullback",
              signalName: "pa_h2_bullish",
              direction: "bullish",
              family: "price-action",
              price: assertDecimalStr("50000"),
            },
          ],
        },
      ],
      marketDataSeries: {
        cvdMode: "single",
        points: bars.map((b, i) => ({
          tsEvent: b.time,
          cvdUsd: assertDecimalStr(String((i + 1) * 500)),
        })),
      },
    };

    controller.setChartReadOnly("c-snap", true);
    controller.syncChartState("c-snap", payload);
    controller.syncMarketData("c-snap", {
      bars: payload.bars,
      timeframe: "1h",
      contractType: "perpetual",
      marketDataSeries: payload.marketDataSeries,
    });

    await waitFor(() => {
      const aggHandle = harness.chart
        .indicators()
        .find((h) => h.nativeType === AGGREGATED_SIGNALS_NATIVE_TYPE);
      expect(aggHandle).toBeDefined();
      expect(harness.getLatestModel(aggHandle!.id)?.labels?.[0]?.text).toContain("★A+");

      const cvdHandle = harness.chart
        .indicators()
        .find((h) => h.nativeType === marketSubpaneToNativeType("cvd-usd"));
      expect(cvdHandle).toBeDefined();
      const cvdLine = harness.getLatestModel(cvdHandle!.id)?.series[0];
      expect(cvdLine?.kind === "line" ? cvdLine.points.map((p) => p.value) : null).toEqual([500, 1000, 1500]);

      const btHandle = harness.chart
        .indicators()
        .find((h) => h.nativeType === BACKTEST_TRADES_NATIVE_TYPE);
      expect(btHandle).toBeUndefined();
    });

    controller.destroy();
    harness.chart.destroy();
  });

  it("clips HUMAN/AI overlays, Decision Trace marks/ghost boxes, and system-mode bands to replay cutoffTs", () => {
    const cutoffTs = BASE_TS + HOUR_MS;
    const overlays: ChartOverlay[] = [
      {
        overlayId: "h-past",
        instrumentId: PERP_INST.instrumentId,
        kind: "key_level",
        source: "HUMAN",
        title: "Past",
        geometry: { kind: "key_level", price: assertDecimalStr("50000"), startTs: BASE_TS },
        lineage: [],
        createdTs: BASE_TS,
        updatedTs: BASE_TS,
        active: true,
      },
      {
        overlayId: "h-future",
        instrumentId: PERP_INST.instrumentId,
        kind: "key_level",
        source: "HUMAN",
        title: "Future",
        geometry: { kind: "key_level", price: assertDecimalStr("51000"), startTs: BASE_TS },
        lineage: [],
        createdTs: cutoffTs + HOUR_MS + 1,
        updatedTs: cutoffTs + HOUR_MS + 1,
        active: true,
      },
      {
        overlayId: "ai-future",
        instrumentId: PERP_INST.instrumentId,
        kind: "key_level",
        source: "AI",
        title: "AI Future",
        geometry: { kind: "key_level", price: assertDecimalStr("52000"), startTs: BASE_TS },
        lineage: [],
        createdTs: cutoffTs + HOUR_MS + 1,
        updatedTs: cutoffTs + HOUR_MS + 1,
        active: true,
      },
    ];
    expect(
      projectOverlaysForBarReplayCursor(overlays, BASE_TS, { timeframe: "1h" }).map((o) => o.overlayId),
    ).toEqual(["h-past"]);

    const makeConclusion = (id: string, ts: number): AnalysisConclusion =>
      ({
        conclusionId: id,
        source: "AI",
        instrumentIds: [PERP_INST.instrumentId],
        timeframes: ["1h"],
        title: id,
        summary: id,
        verdict: "bullish",
        confidence: "0.8",
        evidenceRefs: [],
        snapshotIds: [],
        cutoffTs: ts,
        createdTs: ts,
        decisionTrace: {
          actionTag: "ENTER_LONG",
          gates: [],
          consideredSetup: {
            direction: "long",
            entryPrice: assertDecimalStr("50000"),
            stopLossPrice: assertDecimalStr("49000"),
            targetPrice: assertDecimalStr("52000"),
          },
        },
      }) as unknown as AnalysisConclusion;

    const pastC = makeConclusion("c-past", BASE_TS);
    const futureC = makeConclusion("c-future", cutoffTs + 1000);
    expect(mapConclusionsToTimelineMarks([pastC, futureC], { cutoffTs }).map((m) => m.id)).toEqual(["c-past"]);
    expect(countConclusionsByTrajectoryGroup([pastC, futureC], PERP_INST.instrumentId, cutoffTs).trade).toBe(1);
    expect(buildGhostSetupDrawing(futureC, { cutoffTs })).toBeNull();
    expect(buildGhostSetupPriceLines(futureC, "zh-CN", { cutoffTs })).toEqual([]);

    const intervals: SystemTradingModeInterval[] = [
      { mode: "LATCHED_STOP", startTs: BASE_TS, endTs: cutoffTs + 5 * HOUR_MS, reason: "test", actorId: "h" },
      { mode: "ANALYSIS_ONLY", startTs: cutoffTs + 1000, endTs: cutoffTs + 2 * HOUR_MS, reason: "future", actorId: "h" },
    ];
    const bands = projectSystemModeBands(intervals, { cutoffTs, locale: "en" });
    expect(bands).toHaveLength(1);
    expect(bands[0]!.endTs).toBe(cutoffTs);
  });

  it("locks ExecutionTerminalDock, ExecutionAccountPanel, and ProposalDraftInboxPanel during replay", () => {
    const interveneExecution = vi.fn(async () => null);
    const reviewDraft = vi.fn(async () => {});
    const submitTradePlanDraft = vi.fn(async () => null);
    const ctx = makeWorkbenchValue({
      isAnyReplayActive: true,
      inBarReplay: true,
      executionRounds: [makeRound()],
      drafts: [makeDraft()],
      interveneExecution,
      reviewDraft,
      submitTradePlanDraft,
    });

    const { rerender } = render(
      <WorkbenchContext.Provider value={ctx}>
        <ExecutionTerminalDock expanded />
      </WorkbenchContext.Provider>,
    );
    expect((screen.getByTestId("dock-be-all-btn") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("dock-CLOSE_ALL-r-1") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("dock-tab-drafts"));
    expect((screen.getByTestId("dock-approve-draft-d-1") as HTMLButtonElement).disabled).toBe(true);
    expect(interveneExecution).not.toHaveBeenCalled();
    expect(reviewDraft).not.toHaveBeenCalled();

    rerender(
      <WorkbenchContext.Provider value={ctx}>
        <ExecutionAccountPanel />
      </WorkbenchContext.Provider>,
    );
    expect((screen.getByTestId("execution-CLOSE_ALL-r-1") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("execution-tab-ticket"));
    expect((screen.getByTestId("execution-ticket-submit-draft-btn") as HTMLButtonElement).disabled).toBe(true);

    rerender(
      <WorkbenchContext.Provider value={ctx}>
        <ProposalDraftInboxPanel />
      </WorkbenchContext.Provider>,
    );
    expect(submitTradePlanDraft).not.toHaveBeenCalled();
  });

  it("bridge passes strictCutoff on bar replay, skips screenshot mark on occlusion, blocks WS overlay.updated in replay, and rejects mismatched backtest replay", async () => {
    const bars = makeBars(4);
    const harness = createHeadlessChart(PERP_INST.instrumentId, "60", bars);
    await harness.chart.ready();
    const host = document.createElement("div");
    const screenshotMark = document.createElement("div");
    screenshotMark.setAttribute("data-vela-screenshot", "1");
    host.appendChild(screenshotMark);
    const toast = vi.fn();
    let emitEvent: ((ev: CoreEvent) => void) | undefined;
    const computeChartState = vi.fn(async (instrumentId, timeframe, cutoffTs = BASE_TS) => ({
      instrumentId,
      timeframe,
      cutoffTs,
      seriesByPlugin: {},
      overlays: [],
      signals: [],
      activePlugins: [],
    }));
    const replayListeners = new Map<string, Set<() => void>>();
    const cellListeners = new Map<string, Set<(p: unknown) => void>>();
    const origOn = harness.chart.on.bind(harness.chart);
    const replayState = { active: false, playing: false, cursorTime: null as number | null, remaining: 0 };
    const wrappedChart = Object.create(harness.chart, {
      replay: { get: () => ({ state: replayState }) },
      on: {
        value: (ev: string, fn: (p: unknown) => void) => {
          let set = cellListeners.get(ev);
          if (!set) cellListeners.set(ev, (set = new Set()));
          set.add(fn);
          const off = origOn(ev as never, fn as never);
          return () => {
            set?.delete(fn);
            off();
          };
        },
      },
    });
    const ws = {
      cells: () => [{ id: "c1", host, symbol: PERP_INST.instrumentId, timeframe: "60", chart: wrappedChart }],
      active: { id: "c1", host, symbol: PERP_INST.instrumentId, timeframe: "60", chart: wrappedChart },
      replay: {
        get state() {
          return replayState;
        },
        start: vi.fn(),
        stop: vi.fn(),
        on: (ev: string, fn: () => void) => {
          let set = replayListeners.get(ev);
          if (!set) replayListeners.set(ev, (set = new Set()));
          set.add(fn);
          return () => set?.delete(fn);
        },
      },
      toast,
      on: () => () => {},
    } as never;

    const gatewayClient = makeGateway({
      computeChartState,
      subscribeEvents: (cb) => {
        emitEvent = cb;
        return () => {};
      },
    });
    const bridge = attachVelaCoreBridge(ws, { gatewayClient, instruments: [PERP_INST, SPOT_INST] });

    // Start bar replay -> strictCutoff forwarded
    replayState.active = true;
    replayState.cursorTime = bars[1]!.time;
    for (const fn of cellListeners.get("replay:start") ?? []) fn({ cursorTime: bars[1]!.time });
    await waitFor(() => {
      expect(computeChartState).toHaveBeenCalledWith(
        PERP_INST.instrumentId,
        "1h",
        bars[1]!.time + HOUR_MS,
        200,
        undefined,
        { strictCutoff: true },
      );
    });

    // WS overlay.updated ignored during barReplayActive
    emitEvent?.({
      type: "overlay.updated",
      tsUtc: BASE_TS,
      overlay: {
        overlayId: "ws-ov",
        instrumentId: PERP_INST.instrumentId,
        kind: "key_level",
        source: "HUMAN",
        title: "WS Push",
        geometry: { kind: "key_level", price: assertDecimalStr("50000"), startTs: BASE_TS },
        lineage: [],
        createdTs: BASE_TS,
        updatedTs: BASE_TS,
        active: true,
      },
    });
    const binding = (
      bridge.cellBridge as unknown as {
        cellBindings: Map<string, { persistedOverlays: ChartOverlay[] }>;
        setCellChartOcclusion: (rec: unknown, reason: string | null) => void;
      }
    ).cellBindings.get("c1")!;
    expect(binding.persistedOverlays.some((o) => o.overlayId === "ws-ov")).toBe(false);

    // Occlusion skips data-vela-screenshot="1" elements
    const regularChild = document.createElement("div");
    host.appendChild(regularChild);
    (
      bridge.cellBridge as unknown as {
        setCellChartOcclusion: (rec: unknown, reason: string | null) => void;
      }
    ).setCellChartOcclusion(binding, "offline");
    expect(regularChild.style.visibility).toBe("hidden");
    expect(screenshotMark.style.visibility).not.toBe("hidden");

    // Mismatched backtest report rejected
    const badReport = {
      runId: "bt-bad",
      instrumentId: "BINANCE:ETH-USDT-PERP",
      timeframe: "4h",
      trades: [],
    } as unknown as BacktestReport;
    bridge.enterBacktestTradeReplay(badReport, "c1");
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("mismatch"), "error");

    bridge.detach();
    harness.chart.destroy();
  });

  it("renders Output Source filter pills in / dialog, updates watch button tooltip, and edits HUMAN overlay lifecycle", async () => {
    ensureTalariaWorkspaceChromeRegistered();
    const plugins: PluginDescriptor[] = [
      {
        manifest: {
          id: "indicator.human-demo",
          version: "1.0.0",
          displayName: "Human Demo",
          kind: "indicator",
          paramsSchema: {},
          seriesSchema: { v: { label: "V", pane: "subpane", style: "line" } },
        },
        origin: "HUMAN",
        config: { pluginId: "indicator.human-demo", enabled: true, params: {}, updatedTs: BASE_TS },
      },
      {
        manifest: {
          id: "indicator.ai-demo",
          version: "1.0.0",
          displayName: "AI Demo",
          kind: "indicator",
          paramsSchema: {},
          seriesSchema: { v: { label: "V", pane: "subpane", style: "line" } },
        },
        origin: "AI",
        config: { pluginId: "indicator.ai-demo", enabled: true, params: {}, updatedTs: BASE_TS },
      },
    ];
    const host = document.createElement("div");
    host.className = "vela-ui";
    const watchBtn = document.createElement("button");
    watchBtn.dataset.actionId = "talaria.toggle-watch";
    host.appendChild(watchBtn);
    document.body.appendChild(host);

    const snap = {
      locale: "en" as const,
      theme: "dark" as const,
      instrumentId: PERP_INST.instrumentId,
      activeInstrument: PERP_INST,
      systemMode: "ANALYSIS_ONLY" as const,
      pendingDraftCount: 0,
      activeAlertCount: 0,
      triggerCount: 0,
      snapshotCount: 0,
      auditCount: 0,
      plugins,
      marketDataSubpanes: [] as const,
      latestPrice: null,
      inSnapshotReplay: false,
      inBarReplay: false,
      freezingSnapshot: false,
      isCurrentInstrumentWatched: false,
    };
    const cleanupChrome = bindTalariaWorkspaceChrome(host, snap, {});
    updateTalariaWorkspaceChrome(host, snap);
    expect(watchBtn.title).toBe(`Add ${PERP_INST.instrumentId} to Human Watchlist`);
    expect(watchBtn.title).not.toMatch(/auto-pin|perpetual collector/i);

    const override = topbarActionOverride("indicators");
    expect(override).toBeDefined();
    await act(async () => {
      override!.run({
        host,
        chart: { availableNativeIndicators: async () => [] },
        addNativeIndicator: vi.fn(),
      } as unknown as WidgetContext);
    });
    const dialog = screen.getByTestId("talaria-indicators-dialog");
    expect(within(dialog).getByTestId("talaria-indicator-origin-filter-ALL")).toBeTruthy();
    expect(within(dialog).getByTestId("talaria-indicator-origin-filter-BUILTIN")).toBeTruthy();
    expect(within(dialog).getByTestId("talaria-indicator-origin-filter-HUMAN")).toBeTruthy();
    expect(within(dialog).getByTestId("talaria-indicator-origin-filter-AI")).toBeTruthy();
    fireEvent.click(within(dialog).getByTestId("talaria-indicator-tab-technical"));
    fireEvent.click(within(dialog).getByTestId("talaria-indicator-origin-filter-AI"));
    expect(dialog.textContent).toContain("AI Demo");
    expect(dialog.textContent).not.toContain("Human Demo");
    cleanupChrome();
    host.remove();

    const popHost = document.createElement("div");
    document.body.appendChild(popHost);
    const onEditOverlayLifecycle = vi.fn(async () => {});
    const humanOverlay: ChartOverlay = {
      overlayId: "ov-h1",
      instrumentId: PERP_INST.instrumentId,
      kind: "key_level",
      source: "HUMAN",
      title: "Support",
      geometry: { kind: "key_level", price: assertDecimalStr("50000"), startTs: BASE_TS },
      lineage: [],
      lifecycle: {
        level: "1h",
        status: "active",
        reason: "initial",
        purposes: [{ kind: "observation", description: "watch" }],
      },
      createdTs: BASE_TS,
      updatedTs: BASE_TS,
      active: true,
    };
    const anchor = document.createElement("button");
    render(
      <LayersPopover
        open
        locale="en"
        theme="dark"
        anchorEl={anchor}
        hostEl={popHost}
        activeSources={["HUMAN", "SCRIPT", "AI"]}
        overlays={[humanOverlay]}
        view={{}}
        onView={() => {}}
        onEditOverlayLifecycle={onEditOverlayLifecycle}
        onToggleSource={() => {}}
        onClose={() => {}}
      />,
    );
    const outerDetails = screen.getByText("Details & history").closest("details")!;
    outerDetails.open = true;
    fireEvent(outerDetails, new Event("toggle"));
    await waitFor(() => {
      expect(screen.getByTestId("overlay-lifecycle-level-ov-h1")).toBeTruthy();
    });
    fireEvent.change(screen.getByTestId("overlay-lifecycle-level-ov-h1"), { target: { value: "4h" } });
    fireEvent.change(screen.getByTestId("overlay-lifecycle-status-ov-h1"), { target: { value: "dormant" } });
    fireEvent.click(screen.getByTestId("overlay-lifecycle-purpose-ov-h1-structure"));
    fireEvent.click(screen.getByTestId("overlay-lifecycle-save-ov-h1"));
    await waitFor(() => {
      expect(onEditOverlayLifecycle).toHaveBeenCalledWith(
        "ov-h1",
        expect.objectContaining({
          level: "4h",
          status: "dormant",
          purposes: expect.arrayContaining([
            expect.objectContaining({ kind: "observation" }),
            expect.objectContaining({ kind: "structure" }),
          ]),
        }),
      );
    });

    popHost.remove();
  });
});
