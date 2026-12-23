// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Vela,
  type DrawingIntent,
  type IChartRenderer,
  type IDrawingsRendererPort,
  type IndicatorModel,
  type IndicatorRenderHandle,
  type MarketDataFeed,
  type OHLCV,
  type ScenePatch,
  type SerializedDrawing,
  type VisibleRange,
} from "@talaria/vela";
import {
  drawingActions,
  registerNativeIndicator,
  unregisterDrawingAction,
  unregisterNativeIndicator,
  type WidgetContext,
} from "@talaria/vela/plugin";
import type { VelaWorkspace, WorkspaceEventMap } from "@talaria/vela/workspace";
import {
  assertDecimalStr,
  type BarRecord,
  type ChartOverlay,
  type CoreEvent,
  type Instrument,
  type ProposalDraft,
  type SnapshotReplayPayload,
} from "@talaria/types";
import {
  TALARIA_CREATE_STRUCTURE_ALERT_ACTION_ID,
  attachVelaCoreBridge,
  type SnapshotReplayState,
  type VelaWorkspaceBridgeTarget,
  type VelaWorkspaceCellLike,
} from "../src/chart/vela-cell-bridge.js";
import {
  SNAPSHOT_REPLAY_NATIVE_TYPE,
  TALARIA_REPLAY_INSTANCE_PREFIX,
  unregisterTalariaNativeIndicators,
} from "../src/chart/vela-core-projections.js";
import {
  GatewayHttpError,
  type TalariaGatewayClient,
} from "../src/renderer/lib/gateway-client.js";

interface SpyCellHarness {
  readonly cell: VelaWorkspaceCellLike;
  readonly emitIntent: (intent: DrawingIntent) => void;
  readonly getSyncedDrawings: () => SerializedDrawing[];
  readonly getMountedModels: () => Map<string, IndicatorModel>;
  readonly getVisibleRange: () => VisibleRange;
  readonly setSymbolCalls: string[];
  readonly setTimeframeCalls: string[];
  readonly setMarketSpy: ReturnType<typeof vi.spyOn>;
}

const BASE_TS = 1_700_000_000_000;
const STEP_MS = 3_600_000;

function makeOhlcvBars(count = 5, basePrice = 50_000): OHLCV[] {
  return Array.from({ length: count }, (_, i) => ({
    time: BASE_TS + i * STEP_MS,
    open: basePrice + i * 50,
    high: basePrice + 100 + i * 50,
    low: basePrice - 80 + i * 50,
    close: basePrice + 25 + i * 50,
    volume: 100 + i * 5,
  }));
}

function makeBarRecords(
  instrumentId = "BINANCE:BTC-USDT-PERP",
  count = 5,
  basePrice = 50_000,
): BarRecord[] {
  return Array.from({ length: count }, (_, i) => ({
    instrumentId,
    timeframe: "1h",
    tsEvent: BASE_TS + i * STEP_MS,
    tsAvailable: BASE_TS + (i + 1) * STEP_MS,
    open: assertDecimalStr(String(basePrice + i * 50)),
    high: assertDecimalStr(String(basePrice + 100 + i * 50)),
    low: assertDecimalStr(String(basePrice - 80 + i * 50)),
    close: assertDecimalStr(String(basePrice + 25 + i * 50)),
    volume: assertDecimalStr(String(100 + i * 5)),
    isClosed: true,
  }));
}

function makeZone(endTs?: number): ChartOverlay {
  return {
    overlayId: endTs === undefined ? "open" : "fixed",
    instrumentId: INSTRUMENTS[0]!.instrumentId,
    timeframe: "4h",
    kind: "zone",
    source: "AI",
    title: "Test zone",
    geometry: {
      kind: "zone",
      startTs: BASE_TS,
      ...(endTs !== undefined ? { endTs } : {}),
      upperPrice: assertDecimalStr("50100"),
      lowerPrice: assertDecimalStr("50050"),
    },
    lineage: [],
    createdTs: BASE_TS,
    updatedTs: BASE_TS,
    active: true,
  };
}

function createSpyCell(
  id: string,
  initialSymbol: string,
  initialTimeframe: string,
  bars: OHLCV[],
): SpyCellHarness {
  let intentCb: ((intent: DrawingIntent) => void) | null = null;
  let syncedDrawings: SerializedDrawing[] = [];
  const mountedModels = new Map<string, IndicatorModel>();
  let visibleRange: VisibleRange = {
    from: bars[0]?.time ?? BASE_TS,
    to: bars[bars.length - 1]?.time ?? BASE_TS + 4 * STEP_MS,
  };
  const setSymbolCalls: string[] = [];
  const setTimeframeCalls: string[] = [];
  const applyRangeCalls: unknown[] = [];

  const port: IDrawingsRendererPort = {
    setToolbar: vi.fn(),
    showToolbar: vi.fn(),
    setActiveTool: vi.fn(),
    syncDrawings: (docs) => {
      syncedDrawings = docs.map((d) => ({ ...d, anchors: d.anchors.map((a) => ({ ...a })) }));
    },
    setSelection: vi.fn(),
    openSettings: vi.fn(),
    onDrawingIntent: (cb) => {
      intentCb = cb;
      return () => {
        intentCb = null;
      };
    },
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
      timelineMarks: true,
      tables: false,
      inputsUI: false,
    },
    name: `spy-cell-${id}`,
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
    setVisibleRange: (r) => {
      visibleRange = { ...r };
    },
    onViewportChange: () => () => {},
    setTimelineMarks: vi.fn(),
    userDrawingsPort: port,
  };

  const dataFeed: MarketDataFeed = {
    load: async (cfg) => (cfg.data ?? bars).map((b) => ({ ...b })),
    subscribe: () => () => {},
  };

  const chart = new Vela(
    document.createElement("div"),
    {
      symbol: initialSymbol,
      timeframe: initialTimeframe,
      volume: false,
      bars: bars.length,
    },
    { renderer, dataFeed },
  );

  const setMarketSpy = vi.spyOn(chart, "setMarket");

  const cell: VelaWorkspaceCellLike = {
    id,
    chart,
    get symbol() {
      return chart.market.symbol ?? initialSymbol;
    },
    get timeframe() {
      return chart.market.timeframe ?? initialTimeframe;
    },
    setSymbol(sym: string) {
      setSymbolCalls.push(sym);
      void chart.setMarket({ symbol: sym });
    },
    setTimeframe(tf: string) {
      setTimeframeCalls.push(tf);
      void chart.setMarket({ timeframe: tf });
    },
    applyRange(preset: unknown) {
      applyRangeCalls.push(preset);
      const tf =
        preset && typeof preset === "object" && typeof (preset as { tf?: unknown }).tf === "string"
          ? (preset as { tf: string }).tf
          : "60";
      void chart.setMarket({ timeframe: tf });
    },
  };

  return {
    cell,
    emitIntent: (intent) => intentCb?.(intent),
    getSyncedDrawings: () => syncedDrawings,
    getMountedModels: () => mountedModels,
    getVisibleRange: () => visibleRange,
    setSymbolCalls,
    setTimeframeCalls,
    setMarketSpy,
  };
}

interface FakeWorkspaceHarness {
  readonly ws: VelaWorkspaceBridgeTarget;
  readonly addCell: (harness: SpyCellHarness) => void;
  readonly destroyCell: (id: string) => void;
  readonly setActiveCell: (id: string) => void;
  readonly toasts: Array<{ readonly message: string; readonly kind?: string }>;
  readonly replayStopSpy: ReturnType<typeof vi.fn>;
  readonly replayStartSpy: ReturnType<typeof vi.fn>;
}

function createFakeWorkspace(initialCells: SpyCellHarness[]): FakeWorkspaceHarness {
  const cells = new Map<string, SpyCellHarness>(
    initialCells.map((h) => [h.cell.id, h]),
  );
  let activeId = initialCells[0]?.cell.id ?? "";
  const toasts: Array<{ readonly message: string; readonly kind?: string }> = [];

  const wsListeners = new Map<keyof WorkspaceEventMap, Set<(payload: unknown) => void>>();
  const emitWs = <K extends keyof WorkspaceEventMap>(event: K, payload: WorkspaceEventMap[K]) => {
    const set = wsListeners.get(event);
    if (!set) return;
    for (const cb of set) cb(payload);
  };

  let replayActive = false;
  let replayPlaying = false;
  const replayListeners = new Map<string, Set<(payload: unknown) => void>>();
  const emitReplay = (event: string, payload?: unknown) => {
    const set = replayListeners.get(event);
    if (!set) return;
    for (const cb of set) cb(payload);
  };

  const replayStartSpy = vi.fn(async (opts: { from: number }) => {
    replayActive = true;
    emitReplay("replay:start", { from: opts.from });
  });
  const replayStopSpy = vi.fn(() => {
    if (!replayActive) return;
    replayActive = false;
    replayPlaying = false;
    emitReplay("replay:end", { reason: "stopped" });
  });

  const replay: VelaWorkspace["replay"] = {
    get state() {
      return {
        active: replayActive,
        playing: replayPlaying,
        cursorTime: replayActive ? BASE_TS : null,
        remaining: replayActive ? 2 : 0,
        nextTime: null,
        intervalMs: 1000,
      };
    },
    get bounds() {
      return { first: BASE_TS, last: BASE_TS + 4 * STEP_MS };
    },
    start: replayStartSpy,
    step: vi.fn(() => false),
    stepUpdate: vi.fn(() => false),
    play: vi.fn(() => {
      replayPlaying = true;
      return replay;
    }),
    pause: vi.fn(() => {
      replayPlaying = false;
      return replay;
    }),
    stop: (() => {
      replayStopSpy();
      return replay;
    }) as VelaWorkspace["replay"]["stop"],
    on: ((event: string, handler: (payload: unknown) => void) => {
      let set = replayListeners.get(event);
      if (!set) {
        set = new Set();
        replayListeners.set(event, set);
      }
      set.add(handler);
      return () => set?.delete(handler);
    }) as VelaWorkspace["replay"]["on"],
    destroy: vi.fn(),
  } as unknown as VelaWorkspace["replay"];

  const ws: VelaWorkspaceBridgeTarget = {
    replay,
    cells: () => Array.from(cells.values(), (h) => h.cell),
    get active() {
      const active = cells.get(activeId) ?? Array.from(cells.values())[0];
      if (!active) throw new Error("No active cell");
      return active.cell;
    },
    get chart() {
      return this.active.chart;
    },
    on: ((event: keyof WorkspaceEventMap, handler: (payload: unknown) => void) => {
      let set = wsListeners.get(event);
      if (!set) {
        set = new Set();
        wsListeners.set(event, set);
      }
      set.add(handler);
      return () => set?.delete(handler);
    }) as VelaWorkspace["on"],
    toast: (message, kind) => {
      toasts.push({ message, kind });
    },
    setActiveCell: (id) => {
      if (id && cells.has(id)) {
        const prev = activeId;
        activeId = id;
        emitWs("cell:active", { id, prev });
      }
    },
  };

  return {
    ws,
    addCell: (harness) => {
      cells.set(harness.cell.id, harness);
      emitWs("cell:created", { id: harness.cell.id });
    },
    destroyCell: (id) => {
      cells.delete(id);
      emitWs("cell:destroyed", { id });
    },
    setActiveCell: (id) => {
      const prev = activeId;
      activeId = id;
      emitWs("cell:active", { id, prev });
    },
    toasts,
    replayStopSpy,
    replayStartSpy,
  };
}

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
  {
    instrumentId: "OKX:ETH-USDT-PERP",
    venue: "okx",
    symbol: "ETH/USDT:USDT",
    baseAsset: "ETH",
    quoteAsset: "USDT",
    contractType: "perpetual",
    priceTick: assertDecimalStr("0.01"),
    qtyStep: assertDecimalStr("0.001"),
    priceScale: 2,
    qtyScale: 3,
    active: true,
  },
];

function makeFakeGatewayClient(
  overrides: Partial<TalariaGatewayClient> = {},
): TalariaGatewayClient {
  return {
    getConnectionInfo: () => ({
      baseUrl: "http://127.0.0.1:41999",
      wsUrl: "ws://127.0.0.1:41999",
      humanToken: "test-token",
    }),
    listVenues: async () => [],
    discoverVenueInstruments: async () => [],
    selectVenueInstrument: async (_v, id) =>
      INSTRUMENTS.find((i) => i.instrumentId === id) ?? INSTRUMENTS[0]!,
    listInstruments: async () => INSTRUMENTS,
    queryBars: async (instrumentId, timeframe, cutoffTs = Date.now()) => ({
      instrument: INSTRUMENTS[0]!,
      timeframe,
      cutoffTs,
      bars: makeBarRecords(instrumentId),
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
    setPluginConfig: vi.fn(async (pluginId, input) => ({
      pluginId,
      enabled: input.enabled,
      params: input.params,
      updatedTs: Date.now(),
    })),
    listOverlays: async () => [],
    upsertOverlay: vi.fn(async (ov) => ov),
    editOverlayAsHuman: vi.fn(async () => {
      throw new GatewayHttpError(404, "NOT_FOUND", "Overlay not found");
    }),
    deactivateOverlay: vi.fn(async (overlayId) => ({
      overlayId,
      instrumentId: "BINANCE:BTC-USDT-PERP",
      kind: "key_level" as const,
      source: "HUMAN" as const,
      title: "Deactivated",
      geometry: {
        kind: "key_level" as const,
        price: assertDecimalStr("50000"),
        startTs: BASE_TS,
      },
      lineage: [],
      createdTs: BASE_TS,
      updatedTs: Date.now(),
      active: false,
    })),
    listDrafts: async () => [],
    reviewDraft: vi.fn(),
    listAlertRules: async () => [],
    upsertAlertRule: vi.fn(async (r) => r),
    disableAlertRule: vi.fn(),
    listAlertTriggers: async () => [],
    getSnapshot: async () => null,
    listAuditRecords: async () => [],
    getSystemState: async () => ({ mode: "ANALYSIS_ONLY", tsUtc: Date.now() }),
    triggerLatchingStop: vi.fn(),
    releaseLatchingStop: vi.fn(),
    subscribeEvents: () => () => {},
    ...overrides,
  };
}

afterEach(() => {
  unregisterDrawingAction(TALARIA_CREATE_STRUCTURE_ALERT_ACTION_ID);
  unregisterTalariaNativeIndicators();
});

describe("vela-cell-bridge", () => {
  it("extends an open zone to the cell's last loaded bar and follows the replay cursor", async () => {
    const c = createSpyCell("c1", INSTRUMENTS[0]!.instrumentId, "60", makeOhlcvBars());
    await c.cell.chart.ready();
    const handle = attachVelaCoreBridge(createFakeWorkspace([c]).ws, {
      gatewayClient: makeFakeGatewayClient({ listOverlays: async () => [makeZone()] }),
      instruments: INSTRUMENTS,
    });
    try {
      await handle.refreshAll();
      const end = () => c.getSyncedDrawings()[0]?.anchors[1]?.time;
      expect(end()).toBe(BASE_TS + 4 * STEP_MS);
      await c.cell.chart.replay.start({ from: BASE_TS + STEP_MS });
      expect(end()).toBe(BASE_TS + STEP_MS);
      handle.syncMarketData(c.cell.symbol, "1h", { bars: makeBarRecords() });
      expect(end()).toBe(BASE_TS + STEP_MS);
      c.cell.chart.replay.step();
      expect(end()).toBe(BASE_TS + 2 * STEP_MS);
      c.cell.chart.replay.stop();
      expect(end()).toBe(BASE_TS + 4 * STEP_MS);
      await c.cell.chart.setMarket({ data: makeOhlcvBars(7), force: true });
      expect(end()).toBe(BASE_TS + 6 * STEP_MS);
    } finally {
      handle.detach();
      c.cell.chart.destroy();
    }
  });

  it("extends only open zones when bars arrive after overlays without creating undo steps", async () => {
    const c = createSpyCell("c1", INSTRUMENTS[0]!.instrumentId, "60", []);
    await c.cell.chart.ready();
    const gatewayClient = makeFakeGatewayClient({
      listOverlays: async () => [makeZone(), makeZone(BASE_TS + STEP_MS)],
    });
    const handle = attachVelaCoreBridge(createFakeWorkspace([c]).ws, { gatewayClient, instruments: INSTRUMENTS });
    try {
      await handle.refreshAll();
      const ends = () => c.getSyncedDrawings().map((d) => d.anchors[1]?.time);
      const fixed = BASE_TS + STEP_MS;
      handle.syncMarketData(c.cell.symbol, "1h", { bars: makeBarRecords() });
      expect(ends()).toEqual([BASE_TS + 4 * STEP_MS, fixed]);
      handle.syncMarketData(c.cell.symbol, "1h", { bars: makeBarRecords(c.cell.symbol, 6) });
      expect(ends()).toEqual([BASE_TS + 5 * STEP_MS, fixed]);
      handle.syncMarketData(c.cell.symbol, "1h", { bars: makeBarRecords() });
      handle.syncMarketData(c.cell.symbol, "4h", { bars: makeBarRecords(c.cell.symbol, 8) });
      expect(ends()).toEqual([BASE_TS + 5 * STEP_MS, fixed]);
      expect(c.cell.chart.drawings.canUndo()).toBe(false);
      expect(gatewayClient.editOverlayAsHuman).not.toHaveBeenCalled();
    } finally {
      handle.detach();
      c.cell.chart.destroy();
    }
  });

  it("manages DrawingBridge lifecycle via cell:created and cell:destroyed", async () => {
    const c1 = createSpyCell("c1", "BINANCE:BTC-USDT-PERP", "60", makeOhlcvBars());
    await c1.cell.chart.ready();

    const wsHarness = createFakeWorkspace([c1]);
    const upsertOverlay = vi.fn(async (ov: ChartOverlay) => ov);
    const gatewayClient = makeFakeGatewayClient({ upsertOverlay });

    const bridgeHandle = attachVelaCoreBridge(wsHarness.ws, {
      gatewayClient,
      instruments: INSTRUMENTS,
    });

    expect(bridgeHandle.getDrawingBridge("c1")).toBeDefined();
    expect(bridgeHandle.getDrawingBridge("c2")).toBeUndefined();

    // Add a new cell dynamically -> automatically binds DrawingBridge
    const c2 = createSpyCell("c2", "OKX:ETH-USDT-PERP", "15", makeOhlcvBars(5, 2500));
    await c2.cell.chart.ready();
    wsHarness.addCell(c2);

    const c2Bridge = bridgeHandle.getDrawingBridge("c2");
    expect(c2Bridge).toBeDefined();

    // Draw on c2 -> persists as HUMAN ChartOverlay for OKX:ETH-USDT-PERP
    c2.emitIntent({
      kind: "create",
      doc: {
        id: "tmp-c2-1",
        type: "hline",
        paneId: "price",
        anchors: [{ time: BASE_TS, price: 2550.25 }],
        style: { lineColor: "#f59e0b", lineWidth: 2, lineStyle: "solid" },
        locked: false,
        visible: true,
        zIndex: 0,
        createdAt: BASE_TS,
      },
    });
    await c2Bridge!.getPendingMutations();

    expect(upsertOverlay).toHaveBeenCalledWith(
      expect.objectContaining({
        instrumentId: "OKX:ETH-USDT-PERP",
        kind: "key_level",
        source: "HUMAN",
        geometry: expect.objectContaining({ kind: "key_level", price: "2550.25" }),
      }),
    );
    expect(upsertOverlay.mock.calls[0]![0]!.timeframe).toBeUndefined();

    // Destroy c2 -> DrawingBridge detaches cleanly
    upsertOverlay.mockClear();
    wsHarness.destroyCell("c2");
    expect(bridgeHandle.getDrawingBridge("c2")).toBeUndefined();

    c2.emitIntent({
      kind: "create",
      doc: {
        id: "tmp-c2-2",
        type: "hline",
        paneId: "price",
        anchors: [{ time: BASE_TS, price: 2600 }],
        style: { lineColor: "#f59e0b", lineWidth: 2, lineStyle: "solid" },
        locked: false,
        visible: true,
        zIndex: 0,
        createdAt: BASE_TS,
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(upsertOverlay).not.toHaveBeenCalled();

    bridgeHandle.detach();
    c1.cell.chart.destroy();
    c2.cell.chart.destroy();
  });

  it("protects Category 3 SCRIPT structures, renders Category 5 AI drafts with lineage promotion, and filters by Output Source x kind", async () => {
    const c1 = createSpyCell("c1", "BINANCE:BTC-USDT-PERP", "60", makeOhlcvBars());
    await c1.cell.chart.ready();

    const detLevel: ChartOverlay = {
      overlayId: "ov-det-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      kind: "key_level",
      source: "SCRIPT",
      pluginId: "structure.swing-key-level",
      title: "Swing High 50200",
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("50200"),
        startTs: BASE_TS,
      },
      lineage: [],
      createdTs: BASE_TS,
      updatedTs: BASE_TS,
      active: true,
    };

    const humanTrend: ChartOverlay = {
      overlayId: "ov-human-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      kind: "trendline",
      source: "HUMAN",
      title: "Human Trend",
      geometry: {
        kind: "trendline",
        start: { ts: BASE_TS, price: assertDecimalStr("49950") },
        end: { ts: BASE_TS + 2 * STEP_MS, price: assertDecimalStr("50100") },
      },
      lineage: [],
      createdTs: BASE_TS,
      updatedTs: BASE_TS,
      active: true,
    };

    const confluenceBand: ChartOverlay = {
      overlayId: "ov-confluence-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      kind: "confluence_band",
      source: "SCRIPT",
      pluginId: "structure.confluence-band",
      title: "MTF Band",
      geometry: {
        kind: "confluence_band",
        upperPrice: assertDecimalStr("50250"),
        lowerPrice: assertDecimalStr("50150"),
        startTs: BASE_TS,
        endTs: BASE_TS + 3 * STEP_MS,
      },
      lineage: [],
      createdTs: BASE_TS,
      updatedTs: BASE_TS,
      active: true,
    };

    const agentDraft: ProposalDraft = {
      draftId: "draft-ai-1",
      source: "AI",
      principal: "EXTERNAL_AGENT",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      snapshotId: "snap-1",
      kind: "chart_overlay",
      title: "AI FVG Zone",
      rationale: "FVG imbalance zone",
      evidenceRefs: ["bar-1"],
      payload: {
        kind: "zone",
        upperPrice: assertDecimalStr("50180"),
        lowerPrice: assertDecimalStr("50080"),
        startTs: BASE_TS,
        endTs: BASE_TS + 2 * STEP_MS,
      },
      status: "PENDING_REVIEW",
      createdTs: BASE_TS,
    };

    const upsertOverlay = vi.fn(async (ov: ChartOverlay) => ov);
    const deactivateOverlay = vi.fn(async (overlayId: string) => ({
      ...humanTrend,
      overlayId,
      active: false,
    }));
    const onProtectedDeleteBlocked = vi.fn();

    const gatewayClient = makeFakeGatewayClient({
      listOverlays: async () => [humanTrend],
      listDrafts: async () => [agentDraft],
      computeChartState: async (instrumentId, timeframe, cutoffTs = Date.now()) => ({
        instrumentId,
        timeframe,
        cutoffTs,
        seriesByPlugin: {},
        seriesMetaByPlugin: {},
        overlays: [detLevel, confluenceBand],
        signals: [],
        activePlugins: [],
      }),
      upsertOverlay,
      deactivateOverlay,
    });

    const wsHarness = createFakeWorkspace([c1]);
    const bridgeHandle = attachVelaCoreBridge(wsHarness.ws, {
      gatewayClient,
      instruments: INSTRUMENTS,
      onProtectedDeleteBlocked,
    });

    await bridgeHandle.syncCell("c1");
    await new Promise((r) => setTimeout(r, 0));

    // DrawingBridge should contain detLevel + humanTrend + draft:draft-ai-1 (not confluence_band)
    const drawingsAll = c1.cell.chart.drawings.all();
    expect(drawingsAll).toHaveLength(3);

    const c1Bridge = bridgeHandle.getDrawingBridge("c1")!;
    const detDrawingId = c1Bridge.getDrawingIdForOverlay("ov-det-1")!;
    const draftDrawingId = c1Bridge.getDrawingIdForOverlay("draft:draft-ai-1")!;
    expect(detDrawingId).toBeTruthy();
    expect(draftDrawingId).toBeTruthy();

    // Attempt to delete protected Category 3 SCRIPT overlay -> blocked & restored!
    c1Bridge.selectOverlay(detOverlayIdOrThrow(detLevel));
    const handled = c1Bridge.tryDeleteSelected();
    expect(handled).toBe(true);
    expect(onProtectedDeleteBlocked).toHaveBeenCalledWith(
      expect.objectContaining({ overlayId: "ov-det-1" }),
    );
    expect(deactivateOverlay).not.toHaveBeenCalled();

    // Also test canvas removal of SCRIPT drawing restores it
    c1.emitIntent({ kind: "delete", ids: [detDrawingId] });
    expect(onProtectedDeleteBlocked).toHaveBeenCalledTimes(2);
    expect(c1Bridge.getDrawingIdForOverlay("ov-det-1")).toBeTruthy();

    // Edit AI draft on canvas -> promotes to HUMAN with lineage!
    const draftDoc = c1.cell.chart.drawings.all().find((d) => d.id === draftDrawingId)!;
    c1.emitIntent({
      kind: "edit",
      doc: {
        ...draftDoc,
        anchors: [
          { time: draftDoc.anchors[0]!.time, price: 50190 },
          { time: draftDoc.anchors[1]!.time, price: 50070 },
        ],
      },
    });
    await c1Bridge.getPendingMutations();
    expect(upsertOverlay).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "HUMAN",
        lineage: [
          expect.objectContaining({
            parentOverlayId: "draft:draft-ai-1",
            rootOverlayId: "draft:draft-ai-1",
            previousSource: "AI",
          }),
        ],
      }),
    );

    // Output Source x kind filtering
    bridgeHandle.setOverlayFilter({
      sources: ["SCRIPT"],
      kindGroups: ["KEY_LEVEL"],
    });
    expect(c1.getSyncedDrawings()).toHaveLength(1);
    expect(c1Bridge.getOverlayIdForDrawing(c1.getSyncedDrawings()[0]!.id)).toBe("ov-det-1");

    // Re-including MARKET_STRUCTURE shows confluence_band in native projection
    bridgeHandle.setOverlayFilter({
      sources: ["SCRIPT"],
      kindGroups: ["MARKET_STRUCTURE"],
    });
    expect(c1.getSyncedDrawings()).toHaveLength(0);
    const confluenceHandle = c1.cell.chart
      .indicators()
      .find((h) => h.nativeType === "talaria.core.structure.confluence-band");
    expect(confluenceHandle).toBeDefined();
    expect(c1.getMountedModels().get(confluenceHandle!.id)?.boxes).toHaveLength(1);

    bridgeHandle.detach();
    c1.cell.chart.destroy();
  });

  it("registers registerDrawingAction for quick Create Structure Alert from selected drawing", async () => {
    const c1 = createSpyCell("c1", "BINANCE:BTC-USDT-PERP", "60", makeOhlcvBars());
    await c1.cell.chart.ready();

    const detLevel: ChartOverlay = {
      overlayId: "ov-structure-alert-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      kind: "key_level",
      source: "SCRIPT",
      pluginId: "structure.swing-key-level",
      title: "Key Support 49900",
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("49900"),
        startTs: BASE_TS,
      },
      lineage: [],
      createdTs: BASE_TS,
      updatedTs: BASE_TS,
      active: true,
    };

    const upsertAlertRule = vi.fn(async (rule) => rule);
    const onAlertCreated = vi.fn();
    const gatewayClient = makeFakeGatewayClient({
      computeChartState: async (instrumentId, timeframe, cutoffTs = Date.now()) => ({
        instrumentId,
        timeframe,
        cutoffTs,
        seriesByPlugin: {},
        seriesMetaByPlugin: {},
        overlays: [detLevel],
        signals: [],
        activePlugins: [],
      }),
      upsertAlertRule,
    });

    const wsHarness = createFakeWorkspace([c1]);
    const bridgeHandle = attachVelaCoreBridge(wsHarness.ws, {
      gatewayClient,
      instruments: INSTRUMENTS,
      onAlertCreated,
    });

    await bridgeHandle.syncCell("c1");

    const action = drawingActions().find(
      (a) => a.id === TALARIA_CREATE_STRUCTURE_ALERT_ACTION_ID,
    );
    expect(action).toBeDefined();

    const c1Bridge = bridgeHandle.getDrawingBridge("c1")!;
    const drawingId = c1Bridge.getDrawingIdForOverlay("ov-structure-alert-1")!;
    const drawing = c1.cell.chart.drawings.all().find((d) => d.id === drawingId)!;
    expect(action?.when?.(drawing)).toBe(true);

    const toastSpy = vi.fn();
    const mockWidgetCtx = {
      chart: c1.cell.chart,
      symbol: c1.cell.symbol,
      timeframe: c1.cell.timeframe,
      toast: toastSpy,
    } as unknown as WidgetContext;

    action!.run(mockWidgetCtx, drawing);
    await new Promise((r) => setTimeout(r, 0));

    expect(upsertAlertRule).toHaveBeenCalledWith(
      expect.objectContaining({
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        condition: {
          kind: "overlay_touch",
          overlayId: "ov-structure-alert-1",
        },
        enabled: true,
      }),
    );
    expect(onAlertCreated).toHaveBeenCalledTimes(1);
    expect(toastSpy).toHaveBeenCalled();

    bridgeHandle.detach();
    expect(
      drawingActions().some((a) => a.id === TALARIA_CREATE_STRUCTURE_ALERT_ACTION_ID),
    ).toBe(false);
    c1.cell.chart.destroy();
  });

  it("enforces strict mutual exclusion between workspace.replay and Snapshot Chart Replay with full lock and exit recovery", async () => {
    const liveBars = makeOhlcvBars(5, 50_000);
    const c1 = createSpyCell("c1", "BINANCE:BTC-USDT-PERP", "60", liveBars);
    await c1.cell.chart.ready();

    const snapBars = makeBarRecords("OKX:ETH-USDT-PERP", 6, 2_400);
    const triggerBar = snapBars[3]!;
    const snapshotPayload: SnapshotReplayPayload = {
      snapshot: {
        snapshotId: "snap-trigger-001",
        instrumentId: "OKX:ETH-USDT-PERP",
        timeframe: "1h",
        cutoffTs: snapBars[5]!.tsAvailable,
        reason: "ALERT_TRIGGER",
        sha256: "a".repeat(64),
        createdTs: snapBars[5]!.tsAvailable,
        barCount: snapBars.length,
        derivativeCount: 0,
        pluginContext: [
          {
            pluginId: "structure.swing-key-level",
            version: "0.1.0",
            enabled: true,
            params: { confirmBars: 3 },
          },
        ],
      },
      parameterSource: "SNAPSHOT_CONTEXT",
      bars: snapBars,
      derivatives: [],
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [
        {
          overlayId: "ov-snap-level",
          instrumentId: "OKX:ETH-USDT-PERP",
          timeframe: "1h",
          kind: "key_level",
          source: "SCRIPT",
          pluginId: "structure.swing-key-level",
          title: "Snapshot Level 2550",
          geometry: {
            kind: "key_level",
            price: assertDecimalStr("2550"),
            startTs: snapBars[0]!.tsEvent,
          },
          lineage: [],
          snapshotId: "snap-trigger-001",
          createdTs: snapBars[0]!.tsEvent,
          updatedTs: snapBars[0]!.tsEvent,
          active: true,
        },
      ],
      signals: [],
      pluginWarnings: ["Warning: partial orderbook coverage"],
    };

    const replaySnapshot = vi.fn(async () => snapshotPayload);
    const gatewayClient = makeFakeGatewayClient({
      replaySnapshot,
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
    });

    const wsHarness = createFakeWorkspace([c1]);
    const onWorkspaceReplayBlocked = vi.fn();
    const onSnapshotNavigationLocked = vi.fn();
    const replayStateHistory: SnapshotReplayState[] = [];

    const bridgeHandle = attachVelaCoreBridge(wsHarness.ws, {
      gatewayClient,
      instruments: INSTRUMENTS,
      onWorkspaceReplayBlocked,
      onSnapshotNavigationLocked,
    });
    const unsubSnap = bridgeHandle.subscribeSnapshotReplay((s) => {
      replayStateHistory.push(s);
    });

    // 1. Start workspace.replay first
    const barReplayResult = await bridgeHandle.startBarReplay({ from: BASE_TS + STEP_MS });
    expect(barReplayResult.started).toBe(true);
    expect(wsHarness.ws.replay.state.active).toBe(true);

    // 2. Entering Snapshot Chart Replay must auto-stop workspace.replay
    const entered = await bridgeHandle.enterSnapshotReplay("snap-trigger-001", {
      triggerMeta: {
        triggerTs: triggerBar.tsEvent,
        triggerPrice: triggerBar.close,
        triggerLabel: "BOS Touch Trigger",
      },
    });

    expect(wsHarness.replayStopSpy).toHaveBeenCalled();
    expect(wsHarness.ws.replay.state.active).toBe(false);
    expect(entered.active).toBe(true);
    expect(entered.locked).toBe(true);
    expect(entered.snapshotId).toBe("snap-trigger-001");
    expect(entered.parameterSource).toBe("SNAPSHOT_CONTEXT");
    expect(entered.pluginContext).toHaveLength(1);
    expect(entered.pluginWarnings).toEqual(["Warning: partial orderbook coverage"]);
    expect(entered.triggerBarTs).toBe(triggerBar.tsEvent);
    expect(entered.previousContext).toEqual({
      cellId: "c1",
      symbol: "BINANCE:BTC-USDT-PERP",
      timeframe: "60",
      instrumentId: "BINANCE:BTC-USDT-PERP",
    });

    // 3. Starting workspace.replay while Snapshot Replay is active must be blocked
    const blockedStart = await bridgeHandle.startBarReplay({ from: BASE_TS });
    expect(blockedStart).toEqual({
      started: false,
      blockedReason: "snapshot_replay_active",
    });
    expect(wsHarness.ws.replay.state.active).toBe(false);
    expect(onWorkspaceReplayBlocked).toHaveBeenCalledTimes(1);

    // Even direct ws.replay.start() call is guarded and does not activate bar replay
    await wsHarness.ws.replay.start({ from: BASE_TS });
    expect(wsHarness.ws.replay.state.active).toBe(false);
    expect(onWorkspaceReplayBlocked).toHaveBeenCalledTimes(2);

    // 4. Drawing edits and drawing actions are locked
    expect(c1.getSyncedDrawings()).toHaveLength(0);
    const snapAction = drawingActions().find(
      (a) => a.id === TALARIA_CREATE_STRUCTURE_ALERT_ACTION_ID,
    )!;
    expect(
      snapAction.when?.({
        id: "any-drawing",
        type: "hline",
        paneId: "price",
        anchors: [{ time: triggerBar.tsEvent, price: 2550 }],
        style: { lineColor: "#f59e0b", lineWidth: 2, lineStyle: "solid" },
        locked: false,
        visible: true,
        zIndex: 0,
        createdAt: BASE_TS,
      }),
    ).toBe(false);

    // Trigger bar highlight & trigger annotation are rendered in NativeIndicatorOutput
    await new Promise((r) => setTimeout(r, 0));
    const snapReplayHandle = c1.cell.chart
      .indicators()
      .find((h) => h.nativeType === SNAPSHOT_REPLAY_NATIVE_TYPE);
    expect(snapReplayHandle).toBeDefined();
    const snapReplayModel = c1.getMountedModels().get(snapReplayHandle!.id);
    expect(snapReplayModel?.backgrounds).toEqual([
      expect.objectContaining({
        from: triggerBar.tsEvent,
        to: triggerBar.tsEvent + STEP_MS,
      }),
    ]);
    expect(snapReplayModel?.labels).toEqual([
      expect.objectContaining({
        x: triggerBar.tsEvent,
        text: "BOS Touch Trigger",
      }),
    ]);

    // 5. Symbol/timeframe/range switching on locked cell is blocked
    c1.setMarketSpy.mockClear();
    c1.cell.setSymbol?.("BINANCE:BTC-USDT-PERP");
    c1.cell.setTimeframe?.("15");
    c1.cell.applyRange?.({ id: "1D", tf: "1", preset: "1D", bars: 1500 });
    expect(onSnapshotNavigationLocked).toHaveBeenCalledTimes(3);
    expect(c1.setMarketSpy).not.toHaveBeenCalled();

    // 6. Exit Snapshot Replay restores live symbol, timeframe, DrawingBridge, and unblocks bar replay
    const exited = await bridgeHandle.exitSnapshotReplay();
    expect(exited.active).toBe(false);
    expect(exited.locked).toBe(false);
    expect(c1.setMarketSpy).toHaveBeenCalledWith({
      symbol: "BINANCE:BTC-USDT-PERP",
      timeframe: "60",
      force: true,
    });
    expect(c1.cell.symbol).toBe("BINANCE:BTC-USDT-PERP");
    expect(c1.cell.timeframe).toBe("60");

    // applyRange is restored after exit
    c1.setMarketSpy.mockClear();
    c1.cell.applyRange?.({ id: "1D", tf: "1", preset: "1D", bars: 1500 });
    expect(c1.setMarketSpy).toHaveBeenCalledWith({ timeframe: "1" });

    // Workspace replay is unblocked again after exit
    const resumedReplay = await bridgeHandle.startBarReplay({ from: BASE_TS + STEP_MS });
    expect(resumedReplay.started).toBe(true);
    expect(wsHarness.ws.replay.state.active).toBe(true);
    expect(replayStateHistory.length).toBeGreaterThanOrEqual(3);

    unsubSnap();
    bridgeHandle.detach();
    c1.cell.chart.destroy();
  });

  it("handles CURRENT_CONFIG_FALLBACK snapshots, reject-mode mutual exclusion, and ignores live CoreEvents while replaying", async () => {
    const c1 = createSpyCell("c1", "BINANCE:BTC-USDT-PERP", "60", makeOhlcvBars());
    await c1.cell.chart.ready();

    const coreListeners = new Set<(event: CoreEvent) => void>();
    const emitCoreEvent = (event: CoreEvent) => {
      for (const listener of coreListeners) {
        listener(event);
      }
    };
    const legacySnapshotPayload: SnapshotReplayPayload = {
      snapshot: {
        snapshotId: "snap-legacy-002",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        cutoffTs: BASE_TS + 2 * STEP_MS,
        reason: "MANUAL_VIEW",
        sha256: "b".repeat(64),
        createdTs: BASE_TS + 2 * STEP_MS,
        barCount: 3,
        derivativeCount: 0,
      },
      parameterSource: "CURRENT_CONFIG_FALLBACK",
      bars: makeBarRecords("BINANCE:BTC-USDT-PERP", 3),
      derivatives: [],
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [],
      signals: [],
    };

    const gatewayClient = makeFakeGatewayClient({
      replaySnapshot: vi.fn(async () => legacySnapshotPayload),
      subscribeEvents: (cb) => {
        coreListeners.add(cb);
        return () => {
          coreListeners.delete(cb);
        };
      },
    });

    const wsHarness = createFakeWorkspace([c1]);
    const bridgeHandle = attachVelaCoreBridge(wsHarness.ws, {
      gatewayClient,
      instruments: INSTRUMENTS,
    });

    // Reject-mode throws if workspace bar replay is active
    await bridgeHandle.startBarReplay({ from: BASE_TS + STEP_MS });
    await expect(
      bridgeHandle.enterSnapshotReplay("snap-legacy-002", { ifBarReplayActive: "reject" }),
    ).rejects.toThrow(/bar replay/i);

    // Stop bar replay, enter legacy snapshot replay -> surfaces CURRENT_CONFIG_FALLBACK
    wsHarness.ws.replay.stop();
    const state = await bridgeHandle.enterSnapshotReplay("snap-legacy-002");
    expect(state.parameterSource).toBe("CURRENT_CONFIG_FALLBACK");
    expect(state.pluginContext).toEqual([]);

    // Live overlay.updated / plugin.evaluated events must NOT mutate frozen snapshot state
    emitCoreEvent({
      type: "overlay.updated",
      tsUtc: Date.now(),
      overlay: {
        overlayId: "ov-live-ignored",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        kind: "key_level",
        source: "HUMAN",
        title: "Live Level",
        geometry: { kind: "key_level", price: assertDecimalStr("51000"), startTs: BASE_TS },
        lineage: [],
        createdTs: BASE_TS,
        updatedTs: BASE_TS,
        active: true,
      },
    });
    expect(c1.getSyncedDrawings()).toHaveLength(0);

    // Exit replay -> live overlay.updated events resume syncing to DrawingBridge
    await bridgeHandle.exitSnapshotReplay();
    emitCoreEvent({
      type: "overlay.updated",
      tsUtc: Date.now(),
      overlay: {
        overlayId: "ov-live-accepted",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        kind: "key_level",
        source: "HUMAN",
        title: "Live Level Accepted",
        geometry: { kind: "key_level", price: assertDecimalStr("51000"), startTs: BASE_TS },
        lineage: [],
        createdTs: BASE_TS,
        updatedTs: BASE_TS,
        active: true,
      },
    });
    expect(
      bridgeHandle.getDrawingBridge("c1")?.getDrawingIdForOverlay("ov-live-accepted"),
    ).toBeTruthy();

    bridgeHandle.detach();
    c1.cell.chart.destroy();
  });

  it("collects active multi-instance chart indicators for freeze and preserves live classic indicators across Snapshot Chart Replay enter/exit", async () => {
    const liveBars = makeOhlcvBars(5, 50_000);
    const c1 = createSpyCell("c1", "BINANCE:BTC-USDT-PERP", "60", liveBars);
    await c1.cell.chart.ready();

    registerNativeIndicator({
      type: "ema",
      title: "EMA",
      paneHint: "price",
      overlay: true,
      multiInstance: true,
      inputsSchema: () => [
        { key: "length", title: "Length", type: "int", defval: 9 },
        { key: "color", title: "Color", type: "string", defval: "#38bdf8" },
      ],
      defaultInputs: () => ({ length: 9, color: "#38bdf8" }),
      create: () => ({
        start: (ctx) => ctx.emit({ series: [] }),
        onBars: () => {},
        onViewport: () => {},
        setInputs: () => {},
        suspend: () => {},
        resume: () => {},
        stop: () => {},
      }),
    });

    const emaLive10 = c1.cell.chart.addNativeIndicator("ema", {
      inputs: { length: 10, color: "#10b981" },
    });
    const emaLive200 = c1.cell.chart.addNativeIndicator("ema", {
      inputs: { length: 200, color: "#ef4444" },
    });
    emaLive200.setVisible(false);
    await new Promise((r) => setTimeout(r, 0));

    const snapBars = makeBarRecords("BINANCE:BTC-USDT-PERP", 5, 48_000);
    const snapshotPayload: SnapshotReplayPayload = {
      snapshot: {
        snapshotId: "snap-classic-multi-01",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        cutoffTs: snapBars[4]!.tsAvailable,
        reason: "MANUAL_VIEW",
        sha256: "c".repeat(64),
        createdTs: snapBars[4]!.tsAvailable,
        barCount: snapBars.length,
        derivativeCount: 0,
        pluginContext: [
          {
            pluginId: "classic.ema",
            instanceId: "ema-20",
            version: "0.1.0",
            enabled: true,
            classic: true,
            params: { length: 20, color: "#2196f3" },
          },
          {
            pluginId: "classic.ema",
            instanceId: "ema-50",
            version: "0.1.0",
            enabled: true,
            classic: true,
            params: { length: 50, color: "#ff9800" },
          },
        ],
      },
      parameterSource: "SNAPSHOT_CONTEXT",
      bars: snapBars,
      derivatives: [],
      seriesByPlugin: {
        "classic.ema": [{ tsEvent: snapBars[0]!.tsEvent, values: { ema: assertDecimalStr("48010") } }],
      },
      seriesMetaByPlugin: {
        "classic.ema": { ema: { label: "EMA", pane: "price", style: "line" } },
      },
      instances: [
        {
          pluginId: "classic.ema",
          instanceId: "ema-20",
          version: "0.1.0",
          classic: true,
          displayName: "Exponential Moving Average",
          params: { length: 20, color: "#2196f3" },
          series: [{ tsEvent: snapBars[0]!.tsEvent, values: { ema: assertDecimalStr("48010") } }],
          seriesMeta: { ema: { label: "EMA", pane: "price", style: "line" } },
          overlays: [],
          signals: [],
        },
        {
          pluginId: "classic.ema",
          instanceId: "ema-50",
          version: "0.1.0",
          classic: true,
          displayName: "Exponential Moving Average",
          params: { length: 50, color: "#ff9800" },
          series: [{ tsEvent: snapBars[0]!.tsEvent, values: { ema: assertDecimalStr("47950") } }],
          seriesMeta: { ema: { label: "EMA", pane: "price", style: "line" } },
          overlays: [],
          signals: [],
        },
      ],
      seriesByInstance: {
        "ema-20": [{ tsEvent: snapBars[0]!.tsEvent, values: { ema: assertDecimalStr("48010") } }],
        "ema-50": [{ tsEvent: snapBars[0]!.tsEvent, values: { ema: assertDecimalStr("47950") } }],
      },
      overlays: [],
      signals: [],
    };

    const gatewayClient = makeFakeGatewayClient({
      replaySnapshot: vi.fn(async () => snapshotPayload),
    });
    const wsHarness = createFakeWorkspace([c1]);
    const bridgeHandle = attachVelaCoreBridge(wsHarness.ws, {
      gatewayClient,
      instruments: INSTRUMENTS,
    });

    // 1. Collect active multi-instance indicators before replay
    const activeInstances = bridgeHandle.collectActivePluginInstances();
    expect(activeInstances).toHaveLength(2);
    expect(activeInstances.map((i) => i.params)).toEqual([
      { length: 10, color: "#10b981" },
      { length: 200, color: "#ef4444" },
    ]);
    expect(activeInstances.map((i) => i.enabled)).toEqual([true, false]);

    // 2. Enter Snapshot Replay -> live ema(10/200) removed during replay; only snapshot EMA(20/50) mount
    await bridgeHandle.enterSnapshotReplay("snap-classic-multi-01");
    await new Promise((r) => setTimeout(r, 0));

    const duringReplayHandles = c1.cell.chart.indicators();
    expect(duringReplayHandles.some((h) => h.id === emaLive10.id)).toBe(false);
    expect(duringReplayHandles.some((h) => h.nativeType === "ema")).toBe(false);
    const replayInstances = duringReplayHandles.filter((h) =>
      h.nativeType?.startsWith(TALARIA_REPLAY_INSTANCE_PREFIX),
    );
    expect(replayInstances).toHaveLength(2);
    expect(bridgeHandle.collectActivePluginInstances()).toEqual([]);

    // 3. Exit Snapshot Replay -> replay handles removed, original live EMA(10) & hidden EMA(200) restored
    await bridgeHandle.exitSnapshotReplay();
    await new Promise((r) => setTimeout(r, 0));

    const postExitHandles = c1.cell.chart.indicators();
    expect(
      postExitHandles.some((h) => h.nativeType?.startsWith(TALARIA_REPLAY_INSTANCE_PREFIX)),
    ).toBe(false);
    const restoredEmas = postExitHandles.filter((h) => h.nativeType === "ema");
    expect(restoredEmas).toHaveLength(2);
    expect(restoredEmas.map((h) => h.inputValues())).toEqual([
      { length: 10, color: "#10b981" },
      { length: 200, color: "#ef4444" },
    ]);
    expect(restoredEmas.map((h) => h.visible)).toEqual([true, false]);

    bridgeHandle.detach();
    c1.cell.chart.destroy();
    unregisterNativeIndicator("ema");
  });

  it("keeps HUMAN drawings visible after switching timeframes on the same instrument", async () => {
    const c1 = createSpyCell("c1", "BINANCE:BTC-USDT-PERP", "15", makeOhlcvBars());
    await c1.cell.chart.ready();

    let storedOverlays: ChartOverlay[] = [];
    const gatewayClient = makeFakeGatewayClient({
      listOverlays: async (instrumentId, timeframe) =>
        storedOverlays.filter(
          (ov) =>
            ov.instrumentId === instrumentId &&
            ov.active &&
            (ov.timeframe === undefined || ov.timeframe === timeframe || ov.source === "HUMAN"),
        ),
      upsertOverlay: async (ov) => {
        storedOverlays = [...storedOverlays.filter((x) => x.overlayId !== ov.overlayId), ov];
        return ov;
      },
    });
    const wsHarness = createFakeWorkspace([c1]);
    const bridgeHandle = attachVelaCoreBridge(wsHarness.ws, {
      gatewayClient,
      instruments: INSTRUMENTS,
    });

    await bridgeHandle.refreshAll();
    c1.emitIntent({
      kind: "create",
      doc: {
        id: "tmp-human-tf",
        type: "hline",
        paneId: "price",
        anchors: [{ time: BASE_TS, price: 50123.45 }],
        style: { lineColor: "#f59e0b", lineWidth: 2, lineStyle: "solid" },
        locked: false,
        visible: true,
        zIndex: 0,
        createdAt: BASE_TS,
      },
    });
    const c1Bridge = bridgeHandle.getDrawingBridge("c1");
    await c1Bridge!.getPendingMutations();
    expect(storedOverlays).toHaveLength(1);
    expect(storedOverlays[0]!.timeframe).toBeUndefined();
    expect(c1.getSyncedDrawings()).toHaveLength(1);

    // Switch cell timeframe 15m -> 1h via setTimeframe (which triggers setMarket + market:changed)
    c1.cell.setTimeframe!("60");
    await new Promise((r) => setTimeout(r, 20));

    expect(c1.getSyncedDrawings()).toHaveLength(1);
    bridgeHandle.detach();
    c1.cell.chart.destroy();
  });

  it("keeps AI drawings with originating timeframe visible after switching timeframes on the same instrument", async () => {
    const c1 = createSpyCell("c1", "BINANCE:BTC-USDT-PERP", "15", makeOhlcvBars());
    await c1.cell.chart.ready();

    const aiOverlay: ChartOverlay = {
      overlayId: "ov-ai-4h-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "4h",
      kind: "key_level",
      source: "AI",
      title: "AI 4H Key Level",
      geometry: { kind: "key_level", price: assertDecimalStr("50300.0"), startTs: BASE_TS },
      lineage: [],
      snapshotId: "snap-ai-1",
      createdTs: BASE_TS,
      updatedTs: BASE_TS,
      active: true,
    };

    const listOverlays = vi.fn(async (instrumentId: string, timeframe?: string) =>
      [aiOverlay].filter(
        (ov) =>
          ov.instrumentId === instrumentId &&
          ov.active &&
          (ov.timeframe === undefined ||
            ov.timeframe === timeframe ||
            ov.source === "HUMAN" ||
            ov.source === "AI"),
      ),
    );
    const gatewayClient = makeFakeGatewayClient({ listOverlays });
    const wsHarness = createFakeWorkspace([c1]);
    const bridgeHandle = attachVelaCoreBridge(wsHarness.ws, {
      gatewayClient,
      instruments: INSTRUMENTS,
    });

    await bridgeHandle.refreshAll();
    const c1Bridge = bridgeHandle.getDrawingBridge("c1");
    expect(c1Bridge?.getDrawingIdForOverlay("ov-ai-4h-1")).toBeTruthy();
    expect(c1.getSyncedDrawings().map((d) => d.text?.value)).toEqual(["AI 4H Key Level"]);

    // Switch cell timeframe 15m -> 1h via setTimeframe (which triggers setMarket + market:changed)
    c1.cell.setTimeframe!("60");
    await new Promise((r) => setTimeout(r, 20));

    expect(listOverlays).toHaveBeenCalledWith("BINANCE:BTC-USDT-PERP", "1h");
    expect(c1Bridge?.getDrawingIdForOverlay("ov-ai-4h-1")).toBeTruthy();
    expect(c1.getSyncedDrawings().map((d) => d.text?.value)).toEqual(["AI 4H Key Level"]);
    bridgeHandle.detach();
    c1.cell.chart.destroy();
  });
});

function detOverlayIdOrThrow(ov: ChartOverlay): string {
  return ov.overlayId;
}
