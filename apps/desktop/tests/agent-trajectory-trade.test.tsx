// @vitest-environment jsdom
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  TIMEFRAMES,
  assertDecimalStr,
  type AnalysisConclusion,
  type BarRecord,
  type Instrument,
  type PointInTimeView,
  type SystemTradingModeInterval,
  type Timeframe,
  type VenueDataCapability,
  type VenueDescriptor,
} from "@talaria/types";
import type { MarkClickEvent, MarkGroup, SerializedDrawing, TimelineMark } from "@talaria/vela";
import { ensureTalariaWorkspaceChromeRegistered } from "../src/chart/vela-workspace-chrome.js";
import { mountFakeVelaTopbar } from "./helpers/fake-vela-topbar.js";
import {
  AGENT_TRAJECTORY_PARENT_GROUP_ID,
  AGENT_TRAJECTORY_PREFS_STORAGE_KEY,
  DEFAULT_AGENT_TRAJECTORY_PREFS,
  buildAgentTrajectoryMarkGroups,
  buildGhostSetupDrawing,
  classifyConclusionMarkGroup,
  getVisibleOrderedTrajectoryConclusions,
  isHardGateBlockedConclusion,
  loadAgentTrajectoryPrefs,
  mapConclusionsToTimelineMarks,
  resolveFloatingInspectorDockSide,
  saveAgentTrajectoryPrefs,
  stepTrajectoryConclusion,
} from "../src/chart/agent-trajectory.js";
import {
  attachVelaCoreBridge,
  type VelaWorkspaceCellLike,
} from "../src/chart/vela-cell-bridge.js";
import {
  AGENT_TRAJECTORY_OVERLAY_NATIVE_TYPE,
  unregisterTalariaNativeIndicators,
} from "../src/chart/vela-core-projections.js";
import { VelaWorkbenchHost, type VelaWorkspaceLike } from "../src/renderer/components/VelaWorkbenchHost.js";
import {
  AgentTrajectoryClusterPicker,
  AgentTrajectoryInspector,
  AgentTrajectoryOverlayBadges,
} from "../src/renderer/components/AgentTrajectoryInspector.js";
import {
  WorkbenchContext,
  type WorkbenchContextValue,
} from "../src/renderer/context/WorkbenchContext.js";
import type { TalariaGatewayClient } from "../src/renderer/lib/gateway-client.js";
import { getWorkbenchMessages } from "../src/renderer/lib/i18n.js";

const BASE_TS = 1_760_000_000_000;
const HOUR_MS = 3_600_000;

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

const VENUE_CAPS: readonly VenueDataCapability[] = [
  {
    venue: "binance",
    displayName: "Binance",
    status: "ACTIVE",
    supportedContractTypes: ["perpetual"],
    bars: { supportedTimeframes: [...TIMEFRAMES], supportsTakerBuyInBars: true, note: "Binance" },
    derivatives: [],
    summaryNote: "Binance",
  },
];

function makeSampleConclusions(): AnalysisConclusion[] {
  return [
    {
      conclusionId: "conc-trade-1",
      analysisId: "an-1",
      source: "AI",
      principal: "EXTERNAL_AGENT",
      actorId: "talaria-trader",
      scopeKind: "single_instrument",
      verdict: "action_executed",
      analysisMode: "LIVE",
      instrumentIds: ["BINANCE:BTC-USDT-PERP"],
      timeframes: ["4h"],
      title: "突破回踩开多",
      summary: "4H 结构突破后回踩企稳，按 0.5R 入场做多。",
      keyFindings: ["均线多头排列", "成交量放大确认"],
      evidenceRefs: ["ref-1"],
      snapshotIds: ["snap-trade-1"],
      cutoffTs: BASE_TS + HOUR_MS * 2,
      createdTs: BASE_TS + HOUR_MS * 2,
      decisionTrace: {
        actionTag: "ENTER_LONG",
        gates: [
          { stage: "TRIGGER", status: "PASS", summary: "4H 收线触发" },
          { stage: "SYSTEM_HEALTH", status: "PASS", summary: "实盘数据正常" },
          { stage: "REGIME", status: "PASS", summary: "趋势偏多" },
          { stage: "STRUCTURE", status: "PASS", summary: "回踩前高确认" },
          { stage: "SIZING", status: "PASS", summary: "0.5R 风险合规" },
          { stage: "OUTPUT", status: "PASS", summary: "已提交计划" },
        ],
        opsSummary: {
          readCalls: 6,
          snapshotFrozen: true,
          overlaysUpserted: 2,
          alertsUpserted: 1,
          previewSizingCalled: 1,
          ordersSubmitted: 1,
          toolErrors: 0,
        },
      },
    },
    {
      conclusionId: "conc-gate-1",
      analysisId: "an-2",
      source: "AI",
      principal: "EXTERNAL_AGENT",
      actorId: "talaria-trader",
      scopeKind: "single_instrument",
      verdict: "stand_aside",
      analysisMode: "LIVE",
      instrumentIds: ["BINANCE:BTC-USDT-PERP"],
      timeframes: ["1h"],
      title: "停机模式硬拦截",
      summary: "系统处于单向停止状态，跳过本轮开仓评估。",
      keyFindings: [],
      evidenceRefs: [],
      snapshotIds: [],
      cutoffTs: BASE_TS + HOUR_MS * 5,
      createdTs: BASE_TS + HOUR_MS * 5,
      decisionTrace: {
        actionTag: "SKIPPED",
        gates: [
          { stage: "TRIGGER", status: "PASS", summary: "1H 收线" },
          { stage: "SYSTEM_HEALTH", status: "BLOCK", summary: "系统已锁定紧急停机" },
        ],
        opsSummary: {
          readCalls: 2,
          toolErrors: 0,
        },
      },
    },
    {
      conclusionId: "conc-setup-1",
      analysisId: "an-3",
      source: "AI",
      principal: "EXTERNAL_AGENT",
      actorId: "talaria-trader",
      scopeKind: "single_instrument",
      verdict: "stand_aside",
      analysisMode: "LIVE",
      instrumentIds: ["BINANCE:BTC-USDT-PERP"],
      timeframes: ["4h"],
      title: "候选做多盈亏比不足放弃",
      summary: "评估 65000 回踩多单，但盈亏比仅 1.4 低于门槛 2.0。",
      keyFindings: ["上方 66400 压制明显"],
      evidenceRefs: [],
      snapshotIds: ["snap-setup-1"],
      cutoffTs: BASE_TS + HOUR_MS * 8,
      createdTs: BASE_TS + HOUR_MS * 8,
      decisionTrace: {
        actionTag: "HOLD",
        gates: [
          { stage: "TRIGGER", status: "PASS", summary: "4H 收线" },
          { stage: "SYSTEM_HEALTH", status: "PASS", summary: "正常" },
          { stage: "REGIME", status: "PASS", summary: "震荡偏多" },
          { stage: "STRUCTURE", status: "PASS", summary: "关键位清晰" },
          { stage: "SIZING", status: "WARN", summary: "R:R 1.4 < 2.0 放弃" },
          { stage: "OUTPUT", status: "PASS", summary: "已发布简报" },
        ],
        consideredSetup: {
          direction: "long",
          entryPrice: assertDecimalStr("65000"),
          stopLossPrice: assertDecimalStr("64000"),
          targetPrice: assertDecimalStr("66400"),
          rewardToRisk: assertDecimalStr("1.4"),
          minRequiredRR: assertDecimalStr("2.0"),
          rejectionReason: "盈亏比低于最小门槛 2.0",
        },
      },
    },
    {
      conclusionId: "conc-noise-1",
      analysisId: "an-4",
      source: "AI",
      principal: "EXTERNAL_AGENT",
      actorId: "talaria-trader",
      scopeKind: "single_instrument",
      verdict: "neutral",
      analysisMode: "LIVE",
      instrumentIds: ["BINANCE:BTC-USDT-PERP"],
      timeframes: ["15m"],
      title: "盘中常规观望",
      summary: "未收线，维持观望。",
      keyFindings: [],
      evidenceRefs: [],
      snapshotIds: [],
      cutoffTs: BASE_TS + HOUR_MS * 9,
      createdTs: BASE_TS + HOUR_MS * 9,
      decisionTrace: {
        actionTag: "HOLD",
        gates: [{ stage: "TRIGGER", status: "SKIP", summary: "盘中未收线" }],
      },
    },
    {
      conclusionId: "conc-legacy-1",
      analysisId: "an-5",
      source: "AI",
      principal: "EXTERNAL_AGENT",
      actorId: "talaria-trader",
      scopeKind: "single_instrument",
      verdict: "review",
      analysisMode: "LIVE",
      instrumentIds: ["BINANCE:BTC-USDT-PERP"],
      timeframes: ["1h"],
      title: "旧版结论无决策轨迹",
      summary: "协议升级前的历史结论摘要。",
      keyFindings: ["历史记录兼容"],
      evidenceRefs: [],
      snapshotIds: ["snap-legacy-1"],
      cutoffTs: BASE_TS + HOUR_MS * 10,
      createdTs: BASE_TS + HOUR_MS * 10,
    },
    {
      conclusionId: "conc-other-eth",
      analysisId: "an-6",
      source: "AI",
      principal: "EXTERNAL_AGENT",
      actorId: "talaria-trader",
      scopeKind: "single_instrument",
      verdict: "action_executed",
      analysisMode: "LIVE",
      instrumentIds: ["BINANCE:ETH-USDT-PERP"],
      timeframes: ["4h"],
      title: "ETH 独立标的结论",
      summary: "不应出现在 BTC 主图上。",
      keyFindings: [],
      evidenceRefs: [],
      snapshotIds: [],
      cutoffTs: BASE_TS + HOUR_MS * 3,
      createdTs: BASE_TS + HOUR_MS * 3,
    },
  ];
}

const MODE_INTERVALS: readonly SystemTradingModeInterval[] = [
  {
    mode: "LATCHED_STOP",
    startTs: BASE_TS + HOUR_MS * 4,
    endTs: BASE_TS + HOUR_MS * 6,
    reason: "手动紧急停机",
    actorId: "human-1",
  },
];

function makeFakeBarRecords(instrumentId = "BINANCE:BTC-USDT-PERP"): BarRecord[] {
  return [0, 1, 2, 3].map((i) => ({
    instrumentId,
    timeframe: "1h",
    tsEvent: BASE_TS + i * HOUR_MS,
    tsAvailable: BASE_TS + (i + 1) * HOUR_MS,
    open: assertDecimalStr("65000"),
    high: assertDecimalStr("65200"),
    low: assertDecimalStr("64800"),
    close: assertDecimalStr("65100"),
    volume: assertDecimalStr("100"),
    isClosed: true,
  }));
}

function createFakeChartAndWorkspace() {
  const chartListeners = new Map<string, Set<(payload?: unknown) => void>>();
  const wsListeners = new Map<string, Set<(payload?: unknown) => void>>();
  const marksStore = new Map<string, TimelineMark>();
  const groupsStore = new Map<string, MarkGroup>();
  const groupVisibility: Record<string, boolean> = {};
  const drawingsStore: SerializedDrawing[] = [];
  const indicatorsStore: Array<{ id: string; nativeType: string; remove: () => void }> = [];

  const setVisibleRange = vi.fn();
  let currentVisibleRange: { from: number; to: number } | null = {
    from: BASE_TS,
    to: BASE_TS + HOUR_MS * 12,
  };

  const emitChart = (event: string, payload?: unknown) => {
    for (const cb of chartListeners.get(event) ?? []) {
      cb(payload);
    }
  };

  const chart = {
    id: "chart-1",
    market: { symbol: "BINANCE:BTC-USDT-PERP", timeframe: "60" },
    on: vi.fn((event: string, handler: (payload?: unknown) => void) => {
      let set = chartListeners.get(event);
      if (!set) {
        set = new Set();
        chartListeners.set(event, set);
      }
      set.add(handler);
      return () => {
        set?.delete(handler);
      };
    }),
    marks: {
      supported: true,
      defineGroup: vi.fn((group: MarkGroup) => {
        groupsStore.set(group.id, { ...group });
      }),
      groups: vi.fn(() => Array.from(groupsStore.values())),
      all: vi.fn(() => Array.from(marksStore.values())),
      add: vi.fn((mark: TimelineMark) => {
        marksStore.set(mark.id, mark);
      }),
      set: vi.fn((marks: readonly TimelineMark[]) => {
        marksStore.clear();
        for (const m of marks) {
          marksStore.set(m.id, m);
        }
      }),
      remove: vi.fn((id: string) => {
        marksStore.delete(id);
      }),
      clear: vi.fn(() => {
        marksStore.clear();
      }),
      setGroupVisible: vi.fn((id: string, visible = true) => {
        groupVisibility[id] = visible;
      }),
      isGroupVisible: vi.fn((id: string) => groupVisibility[id] ?? groupsStore.get(id)?.visible !== false),
    },
    drawings: {
      supported: true,
      all: vi.fn(() => drawingsStore.map((d) => ({ ...d }))),
      add: vi.fn((type: string, opts: Record<string, unknown>) => {
        const id = typeof opts.id === "string" ? opts.id : `drw-${drawingsStore.length + 1}`;
        const created = {
          id,
          type,
          paneId: typeof opts.paneId === "string" ? opts.paneId : "price",
          anchors: Array.isArray(opts.anchors) ? opts.anchors : [],
          style: (opts.style ?? {}) as SerializedDrawing["style"],
          locked: Boolean(opts.locked),
          props: opts.props,
        } as SerializedDrawing;
        drawingsStore.push(created);
        emitChart("drawing:added", { id });
        return { id };
      }),
      remove: vi.fn((id: string) => {
        const idx = drawingsStore.findIndex((d) => d.id === id);
        if (idx >= 0) {
          drawingsStore.splice(idx, 1);
          emitChart("drawing:removed", { id });
        }
      }),
      update: vi.fn((id: string, patch: Partial<SerializedDrawing>) => {
        const idx = drawingsStore.findIndex((d) => d.id === id);
        if (idx >= 0) {
          drawingsStore[idx] = { ...drawingsStore[idx]!, ...patch };
        }
      }),
      removeMany: vi.fn(),
      fromJSON: vi.fn((doc: { drawings: SerializedDrawing[] }) => {
        drawingsStore.splice(0, drawingsStore.length, ...doc.drawings);
      }),
      toJSON: vi.fn(() => ({ version: 1, drawings: [...drawingsStore] })),
      canUndo: vi.fn(() => false),
      canRedo: vi.fn(() => false),
      undo: vi.fn(),
      redo: vi.fn(),
      setTool: vi.fn(),
      getTool: vi.fn(() => null),
      setSnap: vi.fn(),
      getSnapMode: vi.fn(() => "off"),
      setStay: vi.fn(),
      getStayMode: vi.fn(() => false),
      setMode: vi.fn(),
      getMode: vi.fn(() => null),
      clearSelection: vi.fn(),
      select: vi.fn(),
      setSelected: vi.fn(),
    },
    indicators: vi.fn(() => [...indicatorsStore]),
    addNativeIndicator: vi.fn((nativeType: string) => {
      const id = `ind-${indicatorsStore.length + 1}`;
      const handle = {
        id,
        nativeType,
        remove: vi.fn(() => {
          const idx = indicatorsStore.findIndex((h) => h.id === id);
          if (idx >= 0) indicatorsStore.splice(idx, 1);
        }),
      };
      indicatorsStore.push(handle);
      return handle;
    }),
    getVisibleRange: vi.fn(() => currentVisibleRange),
    setVisibleRange,
    renderer: {
      features: ["marks"],
      capabilities: { timelineMarks: true },
      setTimelineMarks: vi.fn(),
    },
  };

  const cell: VelaWorkspaceCellLike = {
    id: "c1",
    chart: chart as unknown as VelaWorkspaceCellLike["chart"],
    symbol: "BINANCE:BTC-USDT-PERP",
    timeframe: "60",
    setSymbol: vi.fn(),
    setTimeframe: vi.fn(),
  };

  const wsRoot = document.createElement("div");
  wsRoot.className = "vela-workspace";
  ensureTalariaWorkspaceChromeRegistered();
  const cleanupTopbar = mountFakeVelaTopbar(wsRoot, chart);

  const ws: VelaWorkspaceLike = {
    root: wsRoot,
    replay: {
      state: { active: false, playing: false, cursorTime: null, remaining: 0 },
      bounds: { first: BASE_TS, last: BASE_TS + HOUR_MS * 10 },
      start: vi.fn(async () => {}),
      stop: vi.fn(),
      play: vi.fn(),
      pause: vi.fn(),
      step: vi.fn(),
      on: vi.fn(() => () => {}),
    } as unknown as VelaWorkspaceLike["replay"],
    cells: () => [cell] as unknown as ReturnType<VelaWorkspaceLike["cells"]>,
    active: cell as unknown as VelaWorkspaceLike["active"],
    chart: chart as unknown as VelaWorkspaceLike["chart"],
    setTheme: vi.fn(),
    setLocale: vi.fn(),
    setLayout: vi.fn(),
    on: vi.fn((event: string, handler: (payload?: unknown) => void) => {
      let set = wsListeners.get(event);
      if (!set) {
        set = new Set();
        wsListeners.set(event, set);
      }
      set.add(handler);
      return () => {
        set?.delete(handler);
      };
    }) as unknown as VelaWorkspaceLike["on"],
    toast: vi.fn(),
    destroy: vi.fn(() => {
      cleanupTopbar();
    }),
  };

  return {
    ws,
    chart,
    marksStore,
    groupsStore,
    groupVisibility,
    drawingsStore,
    indicatorsStore,
    setVisibleRange,
    setMockVisibleRange: (r: { from: number; to: number } | null) => {
      currentVisibleRange = r;
    },
    emitMarkClick: (event: MarkClickEvent) => {
      emitChart("mark:click", event);
    },
  };
}

function makeFakeGatewayClient(): TalariaGatewayClient {
  const sampleBars = makeFakeBarRecords();
  return {
    getConnectionInfo: vi.fn(() => ({
      baseUrl: "http://127.0.0.1:41999",
      wsUrl: "ws://127.0.0.1:41999",
      humanToken: "test-token",
    })),
    listVenues: vi.fn(async () => VENUES),
    listVenueCapabilities: vi.fn(async () => VENUE_CAPS),
    listInstruments: vi.fn(async () => INSTRUMENTS),
    queryBars: vi.fn(
      async (instrumentId: string, timeframe: Timeframe, cutoffTs = Date.now()): Promise<PointInTimeView> => ({
        instrument: INSTRUMENTS[0]!,
        timeframe,
        cutoffTs,
        bars: sampleBars.map((b) => ({ ...b, instrumentId, timeframe })),
        derivatives: [],
      }),
    ),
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
    listOverlays: vi.fn(async () => []),
    upsertOverlay: vi.fn(async () => {
      throw new Error("upsertOverlay must NOT be called for ghost setups");
    }),
    deactivateOverlay: vi.fn(async () => {
      throw new Error("deactivateOverlay must NOT be called for ghost setups");
    }),
    listDrafts: vi.fn(async () => []),
    listAlertRules: vi.fn(async () => []),
    listAlertTriggers: vi.fn(async () => []),
    listSnapshots: vi.fn(async () => []),
    getSnapshot: vi.fn(async () => null),
    listAuditRecords: vi.fn(async () => []),
    getSystemState: vi.fn(async () => ({ mode: "ANALYSIS_ONLY" as const, tsUtc: Date.now() })),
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
    subscribeEvents: vi.fn(() => () => {}),
  } as unknown as TalariaGatewayClient;
}

function makeWorkbenchContextValue(
  overrides: Partial<WorkbenchContextValue> = {},
): WorkbenchContextValue {
  const locale = overrides.locale ?? "zh-CN";
  return {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    activeInstrument: INSTRUMENTS[0]!,
    activeVenue: "binance",
    timeframe: "1h",
    venues: VENUES,
    venueCapabilities: VENUE_CAPS,
    instruments: INSTRUMENTS,
    theme: "dark",
    locale,
    messages: getWorkbenchMessages(locale),
    wsStatus: "connected",
    systemMode: "ANALYSIS_ONLY",
    systemModeIntervals: MODE_INTERVALS,
    keepDaemonOnClose: false,
    loading: false,
    errorBanner: null,
    bars: makeFakeBarRecords(),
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
    conclusions: makeSampleConclusions(),
    drafts: [],
    alerts: [],
    triggers: [],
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
    inspectSnapshot: vi.fn(async () => {}),
    clearInspectedSnapshot: vi.fn(),
    triggerLatchingStop: vi.fn(async () => ({ ok: true as const, mode: "LATCHED_STOP" as const })),
    releaseLatchingStop: vi.fn(async () => ({ ok: true as const, mode: "ANALYSIS_ONLY" as const })),
    openDownloadsModal: vi.fn(),
    enqueueDownloadJob: vi.fn(async () => {
      throw new Error("unused");
    }),
    controlDownloadJob: vi.fn(async () => {}),
    refreshLocalDatasets: vi.fn(async () => {}),
    syncLocalDatasets: vi.fn(async () => ({ enqueuedJobs: [], skippedUpToDate: [] })),
    togglePinnedCollector: vi.fn(async () => {}),
    refreshAll: vi.fn(async () => {}),
    openConclusionInAudit: vi.fn(),
    setFocusedConclusionId: vi.fn(),
    clearPendingTrajectoryFocus: vi.fn(),
    ...overrides,
  };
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
  unregisterTalariaNativeIndicators();
  window.localStorage.clear();
});

describe("agent-trajectory pure helpers", () => {
  const sample = makeSampleConclusions();

  it("classifies conclusions by priority and keeps noise OFF by default", () => {
    expect(classifyConclusionMarkGroup(sample[0]!)).toBe("trade");
    expect(classifyConclusionMarkGroup(sample[1]!)).toBe("gate");
    expect(classifyConclusionMarkGroup(sample[2]!)).toBe("setup");
    expect(classifyConclusionMarkGroup(sample[3]!)).toBe("noise");
    expect(classifyConclusionMarkGroup(sample[4]!)).toBe("setup");

    const groups = buildAgentTrajectoryMarkGroups("zh-CN");
    expect(groups.map((g) => g.id)).toEqual([
      AGENT_TRAJECTORY_PARENT_GROUP_ID,
      "trade",
      "gate",
      "setup",
      "noise",
    ]);
    expect(groups.slice(1).every((g) => g.parent === AGENT_TRAJECTORY_PARENT_GROUP_ID)).toBe(true);
    expect(groups.find((g) => g.id === "trade")?.visible).toBe(true);
    expect(groups.find((g) => g.id === "gate")?.visible).toBe(true);
    expect(groups.find((g) => g.id === "setup")?.visible).toBe(true);
    expect(groups.find((g) => g.id === "noise")?.visible).toBe(false);
  });

  it("maps only active-instrument conclusions with distinct shapes/colors and skips noise when stepping", () => {
    const marks = mapConclusionsToTimelineMarks(sample, {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      locale: "zh-CN",
      visible: true,
    });
    expect(marks.some((m) => m.id === "conc-other-eth")).toBe(false);
    expect(marks).toHaveLength(5);
    expect(marks.every((m) => m.content === undefined)).toBe(true);
    expect(marks.find((m) => m.id === "conc-trade-1")?.glyph.color).toBe("#10b981");
    expect(marks.find((m) => m.id === "conc-gate-1")?.glyph.color).toBe("#ef4444");
    expect(marks.find((m) => m.id === "conc-setup-1")?.glyph.color).toBe("#a855f7");
    expect(marks.find((m) => m.id === "conc-noise-1")?.glyph.color).toBe("#64748b");

    expect(
      mapConclusionsToTimelineMarks(sample, {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        visible: false,
      }),
    ).toEqual([]);

    const ordered = getVisibleOrderedTrajectoryConclusions(sample, {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      groups: DEFAULT_AGENT_TRAJECTORY_PREFS.groups,
    });
    expect(ordered.some((c) => c.conclusionId === "conc-noise-1")).toBe(false);
    expect(stepTrajectoryConclusion(ordered, "conc-setup-1", 1)?.conclusionId).toBe("conc-legacy-1");
  });

  it("builds locked dashed ghost PositionTool drawings and detects hard gate blocks", () => {
    const ghost = buildGhostSetupDrawing(sample[2]!);
    expect(ghost).not.toBeNull();
    expect(ghost?.id).toBe("ghost-setup:conc-setup-1");
    expect(ghost?.type).toBe("position");
    expect(ghost?.locked).toBe(true);
    expect(ghost?.style.lineStyle).toBe("dashed");
    expect(ghost?.props?.showText).toBe(false);
    expect(buildGhostSetupDrawing(sample[1]!)).toBeNull();

    expect(isHardGateBlockedConclusion(sample[1]!)).toBe(true);
    expect(isHardGateBlockedConclusion(sample[2]!)).toBe(false);
    expect(isHardGateBlockedConclusion(sample[0]!)).toBe(false);
  });

  it("docks floating inspector opposite the conclusion bar and persists prefs safely", () => {
    expect(
      resolveFloatingInspectorDockSide({
        conclusionTs: BASE_TS + HOUR_MS * 10,
        visibleRange: { from: BASE_TS, to: BASE_TS + HOUR_MS * 12 },
      }),
    ).toBe("left");
    expect(
      resolveFloatingInspectorDockSide({
        conclusionTs: BASE_TS + HOUR_MS * 2,
        visibleRange: { from: BASE_TS, to: BASE_TS + HOUR_MS * 12 },
      }),
    ).toBe("right");

    saveAgentTrajectoryPrefs({
      ...DEFAULT_AGENT_TRAJECTORY_PREFS,
      masterVisible: false,
      groups: { ...DEFAULT_AGENT_TRAJECTORY_PREFS.groups, noise: true },
    });
    const loaded = loadAgentTrajectoryPrefs();
    expect(loaded.masterVisible).toBe(false);
    expect(loaded.groups.noise).toBe(true);

    window.localStorage.setItem(AGENT_TRAJECTORY_PREFS_STORAGE_KEY, "{broken-json");
    expect(loadAgentTrajectoryPrefs()).toEqual(DEFAULT_AGENT_TRAJECTORY_PREFS);
  });
});

describe("VelaCoreBridge trajectory integration", () => {
  it("preserves snapshot-trigger marks, ignores ghost setups in DrawingBridge, and filters mark:click", () => {
    const gatewayClient = makeFakeGatewayClient();
    const { ws, marksStore, groupsStore, drawingsStore, indicatorsStore, emitMarkClick } =
      createFakeChartAndWorkspace();
    const bridge = attachVelaCoreBridge(ws, {
      gatewayClient,
      instruments: INSTRUMENTS,
      plugins: [],
      autoRegisterNativeIndicators: true,
      autoManageNativeHandles: true,
      autoSubscribeGatewayEvents: false,
      autoRegisterDrawingAction: false,
    });

    // Seed an unrelated snapshot trigger mark first
    marksStore.set("snapshot-trigger:snap-9", {
      id: "snapshot-trigger:snap-9",
      group: "snapshot-trigger",
      time: BASE_TS,
      glyph: { color: "#fff" },
    });

    const sample = makeSampleConclusions();
    bridge.setTrajectoryMarks(
      mapConclusionsToTimelineMarks(sample, { instrumentId: "BINANCE:BTC-USDT-PERP" }),
      buildAgentTrajectoryMarkGroups("zh-CN"),
      { agent_trajectory: true, trade: true, gate: true, setup: true, noise: false },
    );

    expect(groupsStore.has("agent_trajectory")).toBe(true);
    expect(marksStore.has("snapshot-trigger:snap-9")).toBe(true);
    expect(marksStore.has("conc-trade-1")).toBe(true);

    // Ghost setup drawing must NEVER trigger gateway upsertOverlay/deactivateOverlay
    const ghost = buildGhostSetupDrawing(sample[2]!)!;
    bridge.setGhostSetupDrawing(ghost);
    expect(drawingsStore.some((d) => d.type === "position" && d.locked)).toBe(true);
    bridge.setGhostSetupDrawing(null);
    expect(drawingsStore.some((d) => d.type === "position" && d.locked)).toBe(false);
    expect(gatewayClient.upsertOverlay).not.toHaveBeenCalled();
    expect(gatewayClient.deactivateOverlay).not.toHaveBeenCalled();

    // Native trajectory overlay handle mounts/removes cleanly
    bridge.setTrajectoryOverlay(
      [
        {
          id: "system-mode-band:LATCHED_STOP:1:2:0",
          paneId: "price",
          from: BASE_TS,
          to: BASE_TS + HOUR_MS,
          color: "rgba(239,68,68,0.14)",
        },
      ],
      [],
    );
    expect(indicatorsStore.some((h) => h.nativeType === AGENT_TRAJECTORY_OVERLAY_NATIVE_TYPE)).toBe(
      true,
    );
    bridge.setTrajectoryOverlay([], []);
    expect(indicatorsStore.some((h) => h.nativeType === AGENT_TRAJECTORY_OVERLAY_NATIVE_TYPE)).toBe(
      false,
    );

    // mark:click forwarding ignores snapshot-trigger marks
    const clicks: MarkClickEvent[] = [];
    bridge.subscribeTrajectoryMarkClick((e) => clicks.push(e));
    emitMarkClick({
      id: "snapshot-trigger:snap-9",
      ids: ["snapshot-trigger:snap-9"],
      time: BASE_TS,
      group: "snapshot-trigger",
    });
    emitMarkClick({
      id: "conc-trade-1",
      ids: ["conc-trade-1", "conc-setup-1"],
      time: BASE_TS + HOUR_MS * 2,
      group: "trade",
    });
    expect(clicks).toHaveLength(1);
    expect(clicks[0]?.ids).toEqual(["conc-trade-1", "conc-setup-1"]);

    bridge.detach();
  });
});

describe("VelaWorkbenchHost trajectory controls, cluster picker, and floating inspector", () => {
  it("toggles master OFF cleanly without mutating activeSources and persists across remount", async () => {
    const gatewayClient = makeFakeGatewayClient();
    const toggleSourceFilter = vi.fn();
    const ctx = makeWorkbenchContextValue({ toggleSourceFilter });
    const fake = createFakeChartAndWorkspace();

    const { unmount } = render(
      <WorkbenchContext.Provider value={ctx}>
        <VelaWorkbenchHost
          gatewayClient={gatewayClient}
          venues={VENUES}
          venueCapabilities={VENUE_CAPS}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={(container) => {
            container.appendChild(fake.ws.root);
            return fake.ws;
          }}
        />
      </WorkbenchContext.Provider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("agent-trajectory-controls")).toBeTruthy();
      expect(screen.getByTestId("agent-traj-mode-band-strip")).toBeTruthy();
    });

    // Open popover and verify noise defaults OFF
    fireEvent.click(screen.getByTestId("agent-traj-menu-toggle"));
    expect((screen.getByTestId("agent-traj-group-checkbox-trade") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId("agent-traj-group-checkbox-noise") as HTMLInputElement).checked).toBe(false);

    // Master OFF hides mode-band pills, persists pref, and leaves activeSources untouched
    fireEvent.click(screen.getByTestId("agent-traj-master-toggle"));
    expect(screen.getByTestId("agent-trajectory-controls").getAttribute("data-master-visible")).toBe("false");
    expect(screen.queryByTestId("agent-traj-mode-band-strip")).toBeNull();
    expect(toggleSourceFilter).not.toHaveBeenCalled();
    expect(JSON.parse(window.localStorage.getItem(AGENT_TRAJECTORY_PREFS_STORAGE_KEY) ?? "{}").masterVisible).toBe(false);

    unmount();

    // Remount honors persisted masterVisible=false
    const fake2 = createFakeChartAndWorkspace();
    render(
      <WorkbenchContext.Provider value={ctx}>
        <VelaWorkbenchHost
          gatewayClient={gatewayClient}
          venues={VENUES}
          venueCapabilities={VENUE_CAPS}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={(container) => {
            container.appendChild(fake2.ws.root);
            return fake2.ws;
          }}
        />
      </WorkbenchContext.Provider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("agent-trajectory-controls").getAttribute("data-master-visible")).toBe("false");
    });
  });

  it("opens cluster picker on multi-mark click, renders 3-tab inspector with auto-dodge, ghost pills, and Audit/Replay actions", async () => {
    const gatewayClient = makeFakeGatewayClient();
    const inspectSnapshot = vi.fn(async () => {});
    const openConclusionInAudit = vi.fn();
    const ctx = makeWorkbenchContextValue({ inspectSnapshot, openConclusionInAudit });
    const fake = createFakeChartAndWorkspace();

    render(
      <WorkbenchContext.Provider value={ctx}>
        <VelaWorkbenchHost
          gatewayClient={gatewayClient}
          venues={VENUES}
          venueCapabilities={VENUE_CAPS}
          instruments={INSTRUMENTS}
          theme="dark"
          locale="zh-CN"
          canMountWorkspace={() => true}
          createWorkspace={(container) => {
            container.appendChild(fake.ws.root);
            return fake.ws;
          }}
        />
      </WorkbenchContext.Provider>,
    );

    await waitFor(() => {
      expect(fake.groupsStore.has("agent_trajectory")).toBe(true);
    });

    // Multi-mark cluster click opens cluster picker listing all runs
    act(() => {
      fake.emitMarkClick({
        id: "conc-setup-1",
        ids: ["conc-setup-1", "conc-gate-1"],
        time: BASE_TS + HOUR_MS * 8,
        group: "setup",
      });
    });

    expect(screen.getByTestId("agent-traj-cluster-picker")).toBeTruthy();
    fireEvent.click(screen.getByTestId("agent-traj-cluster-item-conc-setup-1"));

    // Inspector docks LEFT because conc-setup-1 (8h) is on the right half of [0, 12h]
    const inspector = screen.getByTestId("agent-traj-inspector");
    expect(inspector.getAttribute("data-dock-side")).toBe("left");
    expect(screen.getByTestId("decision-gate-strip")).toBeTruthy();
    expect(screen.getByTestId("agent-traj-ghost-pills")).toBeTruthy();

    // Verify 3 tabs
    fireEvent.click(screen.getByTestId("agent-traj-tab-ops"));
    expect(screen.getByTestId("agent-traj-panel-ops")).toBeTruthy();
    fireEvent.click(screen.getByTestId("agent-traj-tab-json"));
    expect(screen.getByTestId("agent-traj-json-pre").textContent).toContain("consideredSetup");

    // Snapshot Replay & Audit jump actions
    fireEvent.click(screen.getByTestId("agent-traj-snapshot-replay-btn"));
    expect(inspectSnapshot).toHaveBeenCalledWith(
      "snap-setup-1",
      expect.objectContaining({ triggerTs: BASE_TS + HOUR_MS * 8 }),
    );
    fireEvent.click(screen.getByTestId("agent-traj-open-audit-btn"));
    expect(openConclusionInAudit).toHaveBeenCalledWith("conc-setup-1");
  });

  it("renders gate shield badge, legacy graceful degradation, and clean zh-CN / en labels", () => {
    const sample = makeSampleConclusions();
    const onClose = vi.fn();
    const onReplay = vi.fn();
    const onAudit = vi.fn();

    const { rerender } = render(
      <>
        <AgentTrajectoryOverlayBadges
          conclusion={sample[1]!}
          locale="zh-CN"
          showGhostSetup
          dockSide="right"
        />
        <AgentTrajectoryInspector
          conclusion={sample[4]!}
          locale="zh-CN"
          dockSide="right"
          onClose={onClose}
          onEnterSnapshotReplay={onReplay}
          onOpenInAudit={onAudit}
        />
        <AgentTrajectoryClusterPicker
          items={[sample[0]!, sample[1]!]}
          locale="zh-CN"
          onSelect={vi.fn()}
          onClose={onClose}
        />
      </>,
    );

    expect(screen.getByTestId("agent-traj-gate-shield").textContent).toContain("门禁拦截");
    expect(screen.getByTestId("agent-traj-legacy-notice")).toBeTruthy();
    expect(screen.getByTestId("agent-traj-inspector").textContent).not.toMatch(/SYSTEM_HEALTH|TRIGGER|LATCHED_STOP/);

    rerender(
      <>
        <AgentTrajectoryOverlayBadges
          conclusion={sample[1]!}
          locale="en"
          showGhostSetup
          dockSide="right"
        />
        <AgentTrajectoryInspector
          conclusion={sample[4]!}
          locale="en"
          dockSide="left"
          onClose={onClose}
          onEnterSnapshotReplay={onReplay}
          onOpenInAudit={onAudit}
        />
      </>,
    );
    expect(screen.getByTestId("agent-traj-gate-shield").textContent).toContain("Gate Block");
    expect(screen.getByTestId("agent-traj-snapshot-replay-btn").textContent).toContain("Snapshot Replay");
  });

  it("re-enables masterVisible and floatingInspector when consuming pendingTrajectoryFocus from Audit", async () => {
    window.localStorage.setItem(
      AGENT_TRAJECTORY_PREFS_STORAGE_KEY,
      JSON.stringify({
        masterVisible: false,
        groups: { trade: true, gate: true, setup: true, noise: false },
        subLayers: {
          ghostSetup: true,
          runAlerts: true,
          floatingInspector: false,
          modeBands: true,
        },
      }),
    );

    const clearPendingTrajectoryFocus = vi.fn();
    const gatewayClient = makeFakeGatewayClient();
    const fake = createFakeChartAndWorkspace();

    function StatefulFocusHarness() {
      const [pending, setPending] = useState<{
        readonly conclusionId: string;
        readonly centerTs: number;
        readonly nonce: number;
      } | null>({
        conclusionId: "conc-setup-1",
        centerTs: BASE_TS + HOUR_MS * 8,
        nonce: 1,
      });
      const ctx = makeWorkbenchContextValue({
        pendingTrajectoryFocus: pending,
        clearPendingTrajectoryFocus: () => {
          clearPendingTrajectoryFocus();
          setPending(null);
        },
      });
      return (
        <WorkbenchContext.Provider value={ctx}>
          <VelaWorkbenchHost
            gatewayClient={gatewayClient}
            venues={VENUES}
            venueCapabilities={VENUE_CAPS}
            instruments={INSTRUMENTS}
            theme="dark"
            locale="zh-CN"
            canMountWorkspace={() => true}
            createWorkspace={() => fake.ws}
          />
        </WorkbenchContext.Provider>
      );
    }

    render(<StatefulFocusHarness />);

    await waitFor(() => {
      expect(clearPendingTrajectoryFocus).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("agent-traj-inspector")).toBeTruthy();
    });

    const persisted = JSON.parse(
      window.localStorage.getItem(AGENT_TRAJECTORY_PREFS_STORAGE_KEY) ?? "{}",
    );
    expect(persisted.masterVisible).toBe(true);
    expect(persisted.subLayers?.floatingInspector).toBe(true);
  });
});
