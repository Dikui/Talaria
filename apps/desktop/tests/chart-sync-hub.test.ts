// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Vela,
  type CrosshairEvent,
  type DrawingIntent,
  type IChartRenderer,
  type IDrawingsRendererPort,
  type OHLCV,
  type SerializedDrawing,
  type VisibleRange,
} from "@luxalgo/vela";
import { assertDecimalStr, type BarRecord, type Timeframe } from "@talaria/types";
import { ChartSurfaceAdapter } from "../src/chart/ChartSurfaceAdapter.js";
import {
  ChartSyncHub,
  DEFAULT_LINKAGE_SETTINGS,
  type ChartSyncTarget,
} from "../src/chart/chart-sync-hub.js";

function makeBar(index: number, timeframe: Timeframe = "1m", baseTs = 1_700_000_000_000): BarRecord {
  const stepMs = timeframe === "1h" ? 3_600_000 : timeframe === "15m" ? 900_000 : 60_000;
  const tsEvent = baseTs + index * stepMs;
  return {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe,
    tsEvent,
    tsAvailable: tsEvent + stepMs,
    open: assertDecimalStr(String(50000 + index * 10)),
    high: assertDecimalStr(String(50025 + index * 10)),
    low: assertDecimalStr(String(49985 + index * 10)),
    close: assertDecimalStr(String(50015 + index * 10)),
    volume: assertDecimalStr("10.0"),
    quoteVolume: assertDecimalStr("500150"),
    takerBuyVolume: assertDecimalStr("5.8"),
    isClosed: true,
  };
}

function makeBars(count: number, timeframe: Timeframe = "1m", baseTs = 1_700_000_000_000): BarRecord[] {
  return Array.from({ length: count }, (_, i) => makeBar(i, timeframe, baseTs));
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

interface LinkageSpyRendererState {
  renderer: IChartRenderer;
  visibleRange: VisibleRange | null;
  readonly setVisibleRangeCalls: VisibleRange[];
  readonly setExternalCrosshairCalls: Array<{ time: number | null; price: number | null }>;
  readonly setExternalGhostCalls: Array<SerializedDrawing | null>;
  emitCrosshairMove: (event: CrosshairEvent) => void;
  emitViewportChange: (range: VisibleRange) => void;
  emitDrawingIntent: (intent: DrawingIntent) => void;
  reemitOnSetVisibleRange: boolean;
}

function createLinkageSpyRenderer(): LinkageSpyRendererState {
  const crosshairListeners = new Set<(e: CrosshairEvent) => void>();
  const viewportListeners = new Set<(range: VisibleRange) => void>();
  let drawingIntentCb: ((intent: DrawingIntent) => void) | null = null;

  const state: LinkageSpyRendererState = {
    renderer: null as unknown as IChartRenderer,
    visibleRange: null,
    setVisibleRangeCalls: [],
    setExternalCrosshairCalls: [],
    setExternalGhostCalls: [],
    reemitOnSetVisibleRange: true,
    emitCrosshairMove: (event) => {
      for (const cb of crosshairListeners) cb(event);
    },
    emitViewportChange: (range) => {
      state.visibleRange = { ...range };
      for (const cb of viewportListeners) cb(range);
    },
    emitDrawingIntent: (intent) => {
      drawingIntentCb?.(intent);
    },
  };

  const userDrawingsPort: IDrawingsRendererPort = {
    setToolbar: vi.fn(),
    showToolbar: vi.fn(),
    setActiveTool: vi.fn(),
    syncDrawings: vi.fn(),
    setSelection: vi.fn(),
    openSettings: vi.fn(),
    setExternalGhost: (doc) => {
      state.setExternalGhostCalls.push(doc);
    },
    onDrawingIntent: (cb) => {
      drawingIntentCb = cb;
      return () => {
        if (drawingIntentCb === cb) drawingIntentCb = null;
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
      tables: false,
      inputsUI: false,
    },
    name: "linkage-spy",
    features: [],
    applyFeature: vi.fn(),
    readFeature: vi.fn(() => undefined),
    mount: vi.fn(),
    setTheme: vi.fn(),
    resize: vi.fn(),
    destroy: vi.fn(),
    setBars: (bars: OHLCV[], opts?: { preserveView?: boolean }) => {
      if (!opts?.preserveView && bars.length > 0) {
        state.visibleRange = {
          from: bars[0]!.time,
          to: bars[bars.length - 1]!.time,
        };
      }
    },
    updateBar: vi.fn(),
    ensurePane: vi.fn(),
    removePane: vi.fn(),
    mountIndicator: (model) => ({ id: model.id }),
    updateIndicator: vi.fn(),
    removeIndicator: vi.fn(),
    setIndicatorInputs: vi.fn(),
    onInputChange: () => () => {},
    onRemoveIndicator: () => () => {},
    onCrosshairMove: (cb) => {
      crosshairListeners.add(cb);
      return () => crosshairListeners.delete(cb);
    },
    onClick: () => () => {},
    setExternalCrosshair: (time, price = null) => {
      state.setExternalCrosshairCalls.push({ time, price });
    },
    getVisibleRange: () => state.visibleRange,
    setVisibleRange: (range) => {
      state.visibleRange = { ...range };
      state.setVisibleRangeCalls.push({ ...range });
      if (state.reemitOnSetVisibleRange) {
        for (const cb of viewportListeners) cb({ ...range });
      }
    },
    onViewportChange: (cb) => {
      viewportListeners.add(cb);
      return () => viewportListeners.delete(cb);
    },
    userDrawingsPort,
  };

  state.renderer = renderer;
  return state;
}

const cleanupTargets: Array<{ adapter: ChartSurfaceAdapter; container: HTMLElement }> = [];

afterEach(() => {
  while (cleanupTargets.length > 0) {
    const entry = cleanupTargets.pop()!;
    entry.adapter.destroy();
    entry.container.remove();
  }
});

describe("ChartSyncHub", () => {
  it("forwards crosshair time+price to same instrument and time-only to different instrument, clearing on leave or toggle off", () => {
    const hub = new ChartSyncHub({
      ...DEFAULT_LINKAGE_SETTINGS,
      crosshair: true,
    });

    const callsA: Array<{ time: number | null; price?: number | null }> = [];
    const callsB: Array<{ time: number | null; price?: number | null }> = [];
    const callsC: Array<{ time: number | null; price?: number | null }> = [];

    const mkTarget = (
      paneId: string,
      instrumentId: string,
      timeframe: Timeframe,
      calls: Array<{ time: number | null; price?: number | null }>,
    ): ChartSyncTarget => ({
      paneId,
      getInstrumentId: () => instrumentId,
      getTimeframe: () => timeframe,
      setExternalCrosshair: (time, price) => calls.push({ time, price }),
      getVisibleRange: () => null,
      setVisibleRange: () => {},
    });

    const unregA = hub.registerTarget(mkTarget("pane-0", "BINANCE:BTC-USDT-PERP", "1h", callsA));
    const unregB = hub.registerTarget(mkTarget("pane-1", "BINANCE:BTC-USDT-PERP", "15m", callsB));
    const unregC = hub.registerTarget(mkTarget("pane-2", "BINANCE:ETH-USDT-PERP", "1h", callsC));

    // Move on pane-0 -> pane-1 gets price+time, pane-2 gets time-only
    hub.handleCrosshairMove("pane-0", { time: 1_700_003_600_000, price: 65432.5 });
    expect(callsA).toEqual([{ time: null, price: null }]);
    expect(callsB).toEqual([{ time: 1_700_003_600_000, price: 65432.5 }]);
    expect(callsC).toEqual([{ time: 1_700_003_600_000, price: null }]);

    // Delayed mouseleave from an inactive pane must not wipe out active ghost
    hub.handleCrosshairMove("pane-1", { time: null, price: null });
    expect(callsB).toHaveLength(1);
    expect(callsC).toHaveLength(1);

    // Leave active origin pane-0 -> clears ghosts on peers
    hub.handleCrosshairMove("pane-0", { time: null, price: null });
    expect(callsA[callsA.length - 1]).toEqual({ time: null, price: null });
    expect(callsB[callsB.length - 1]).toEqual({ time: null, price: null });
    expect(callsC[callsC.length - 1]).toEqual({ time: null, price: null });

    // Turning crosshair off clears active ghosts and stops forwarding
    hub.handleCrosshairMove("pane-0", { time: 1_700_007_200_000, price: 65500 });
    hub.setSettings({ ...hub.getSettings(), crosshair: false });
    expect(callsB[callsB.length - 1]).toEqual({ time: null, price: null });
    expect(callsC[callsC.length - 1]).toEqual({ time: null, price: null });

    const countBefore = callsB.length;
    hub.handleCrosshairMove("pane-0", { time: 1_700_010_800_000, price: 65600 });
    expect(callsB.length).toBe(countBefore);

    unregA();
    unregB();
    unregC();
  });

  it("synchronizes viewports without echo loops, skips half-bar epsilon matches, and aligns on toggle or load", () => {
    const hub = new ChartSyncHub({
      ...DEFAULT_LINKAGE_SETTINGS,
      viewport: false,
    });

    let rangeA: VisibleRange = { from: 1_700_000_000_000, to: 1_700_036_000_000 };
    let rangeB: VisibleRange = { from: 1_700_010_000_000, to: 1_700_040_000_000 };
    const setRangeACalls: VisibleRange[] = [];
    const setRangeBCalls: VisibleRange[] = [];

    hub.registerTarget({
      paneId: "pane-0",
      getInstrumentId: () => "BINANCE:BTC-USDT-PERP",
      getTimeframe: () => "1h",
      setExternalCrosshair: () => {},
      getVisibleRange: () => rangeA,
      setVisibleRange: (r) => {
        rangeA = r;
        setRangeACalls.push(r);
        hub.handleViewportChanged("pane-0", r);
      },
    });
    hub.registerTarget({
      paneId: "pane-1",
      getInstrumentId: () => "BINANCE:BTC-USDT-PERP",
      getTimeframe: () => "15m",
      setExternalCrosshair: () => {},
      getVisibleRange: () => rangeB,
      setVisibleRange: (r) => {
        rangeB = r;
        setRangeBCalls.push(r);
        // Simulate synchronous echo from follower's renderer
        hub.handleViewportChanged("pane-1", r);
      },
    });
    hub.setFocusedPaneId("pane-0");

    // Disabled -> no sync
    hub.handleViewportChanged("pane-0", rangeA);
    expect(setRangeBCalls).toHaveLength(0);

    // Enabling viewport sync aligns pane-1 to focused pane-0 without echoing back to pane-0
    hub.setSettings({ ...hub.getSettings(), viewport: true });
    expect(setRangeBCalls).toEqual([rangeA]);
    expect(setRangeACalls).toHaveLength(0);

    // Within half-bar epsilon of 15m (450_000ms) -> skipped
    const tinyShift = { from: rangeA.from + 120_000, to: rangeA.to + 120_000 };
    hub.handleViewportChanged("pane-0", tinyShift);
    expect(setRangeBCalls).toHaveLength(1);

    // Larger shift -> propagated cleanly without echo back to pane-0
    const nextRange = { from: rangeA.from - 3_600_000, to: rangeA.to - 3_600_000 };
    hub.handleViewportChanged("pane-0", nextRange);
    expect(setRangeBCalls).toHaveLength(2);
    expect(setRangeBCalls[1]).toEqual(nextRange);
    expect(setRangeACalls).toHaveLength(0);

    // Newly loaded pane-2 aligns to focused pane-0
    const setRangeCCalls: VisibleRange[] = [];
    hub.registerTarget({
      paneId: "pane-2",
      getInstrumentId: () => "BINANCE:ETH-USDT-PERP",
      getTimeframe: () => "1h",
      setExternalCrosshair: () => {},
      getVisibleRange: () => ({ from: 1_700_020_000_000, to: 1_700_050_000_000 }),
      setVisibleRange: (r) => setRangeCCalls.push(r),
    });
    hub.handleTargetLoaded("pane-2");
    expect(setRangeCCalls).toEqual([rangeA]);
  });
});

describe("ChartSurfaceAdapter linkage integration", () => {
  it("forwards crosshair and viewport between Vela adapters without echo loops and triggers older bar load on follower", async () => {
    const baseTs = 1_700_000_000_000;
    const containerA = document.createElement("div");
    const containerB = document.createElement("div");
    document.body.append(containerA, containerB);

    const spyA = createLinkageSpyRenderer();
    const spyB = createLinkageSpyRenderer();
    const onNeedOlderBarsB = vi.fn();

    // Adapter A has 1h bars starting at baseTs; Adapter B has 15m bars starting 10h later
    const barsA = makeBars(30, "1h", baseTs);
    const barsB = makeBars(40, "15m", baseTs + 10 * 3_600_000);

    const adapterA = new ChartSurfaceAdapter(
      containerA,
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        bars: barsA,
        seriesByPlugin: {},
        overlays: [],
        theme: "dark",
      },
      {
        canMountVela: () => true,
        createVela: (el, opts, deps) => new Vela(el, opts, { ...deps, renderer: spyA.renderer }),
      },
    );

    const adapterB = new ChartSurfaceAdapter(
      containerB,
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "15m",
        bars: barsB,
        seriesByPlugin: {},
        overlays: [],
        theme: "dark",
        onNeedOlderBars: onNeedOlderBarsB,
      },
      {
        canMountVela: () => true,
        createVela: (el, opts, deps) => new Vela(el, opts, { ...deps, renderer: spyB.renderer }),
      },
    );
    cleanupTargets.push({ adapter: adapterA, container: containerA }, { adapter: adapterB, container: containerB });

    await flushMicrotasks();
    expect(adapterA.getMode()).toBe("vela");
    expect(adapterB.getMode()).toBe("vela");

    const hub = new ChartSyncHub({
      symbol: false,
      timeframe: false,
      crosshair: true,
      viewport: true,
      drawings: true,
    });

    hub.registerTarget({
      paneId: "pane-0",
      getInstrumentId: () => "BINANCE:BTC-USDT-PERP",
      getTimeframe: () => "1h",
      setExternalCrosshair: (t, p) => adapterA.setExternalCrosshair(t, p),
      getVisibleRange: () => adapterA.getVisibleRange(),
      setVisibleRange: (r) => adapterA.setVisibleRange(r),
    });
    hub.registerTarget({
      paneId: "pane-1",
      getInstrumentId: () => "BINANCE:BTC-USDT-PERP",
      getTimeframe: () => "15m",
      setExternalCrosshair: (t, p) => adapterB.setExternalCrosshair(t, p),
      getVisibleRange: () => adapterB.getVisibleRange(),
      setVisibleRange: (r) => adapterB.setVisibleRange(r),
    });

    adapterA.onCrosshairMove((e) => hub.handleCrosshairMove("pane-0", e));
    adapterB.onCrosshairMove((e) => hub.handleCrosshairMove("pane-1", e));
    adapterA.onViewportChanged((r) => hub.handleViewportChanged("pane-0", r));
    adapterB.onViewportChanged((r) => hub.handleViewportChanged("pane-1", r));

    // Crosshair on price pane forwards time+price; study pane forwards time-only
    spyA.emitCrosshairMove({
      time: baseTs + 12 * 3_600_000,
      price: 50120,
      paneKind: "price",
      paneId: "price",
      values: new Map(),
      ohlc: null,
    });
    expect(spyB.setExternalCrosshairCalls[spyB.setExternalCrosshairCalls.length - 1]).toEqual({
      time: baseTs + 12 * 3_600_000,
      price: 50120,
    });

    spyA.emitCrosshairMove({
      time: baseTs + 13 * 3_600_000,
      price: 1200,
      paneKind: "study",
      paneId: "study-cvd",
      values: new Map(),
      ohlc: null,
    });
    expect(spyB.setExternalCrosshairCalls[spyB.setExternalCrosshairCalls.length - 1]).toEqual({
      time: baseTs + 13 * 3_600_000,
      price: null,
    });

    // Viewport pan on A before B's oldest loaded bar -> B follows without echoing back to A,
    // and B requests older historical bars.
    spyA.setVisibleRangeCalls.length = 0;
    spyB.setVisibleRangeCalls.length = 0;
    const syncedRange: VisibleRange = {
      from: baseTs,
      to: baseTs + 12 * 3_600_000,
    };
    spyA.emitViewportChange(syncedRange);

    expect(spyB.setVisibleRangeCalls).toEqual([syncedRange]);
    expect(spyA.setVisibleRangeCalls).toHaveLength(0);
    expect(onNeedOlderBarsB).toHaveBeenCalledWith(baseTs + 10 * 3_600_000);
  });

  it("keeps linkage methods as safe no-ops in fallback SVG mode", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const adapter = new ChartSurfaceAdapter(
      container,
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        bars: makeBars(5, "1h"),
        seriesByPlugin: {},
        overlays: [],
        theme: "dark",
      },
      { canMountVela: () => false },
    );
    cleanupTargets.push({ adapter, container });

    expect(adapter.getMode()).toBe("fallback");
    expect(adapter.getVisibleRange()).toBeNull();
    expect(() => adapter.setExternalCrosshair(1_700_000_000_000, 50000)).not.toThrow();
    expect(() => adapter.setExternalCrosshair(null)).not.toThrow();
    expect(() =>
      adapter.setVisibleRange({ from: 1_700_000_000_000, to: 1_700_010_000_000 }),
    ).not.toThrow();
    expect(() => adapter.setExternalGhost(null)).not.toThrow();
  });

  it("previews in-progress drawing drafts only on same-symbol charts and clears on completion, cancel, or toggle off", async () => {
    const baseTs = 1_700_000_000_000;
    const containerBtc1h = document.createElement("div");
    const containerBtc15m = document.createElement("div");
    const containerEth1h = document.createElement("div");
    document.body.append(containerBtc1h, containerBtc15m, containerEth1h);

    const spyBtc1h = createLinkageSpyRenderer();
    const spyBtc15m = createLinkageSpyRenderer();
    const spyEth1h = createLinkageSpyRenderer();

    const mkAdapter = (
      container: HTMLElement,
      instrumentId: string,
      timeframe: Timeframe,
      spy: LinkageSpyRendererState,
    ) =>
      new ChartSurfaceAdapter(
        container,
        {
          instrumentId,
          timeframe,
          bars: makeBars(10, timeframe, baseTs),
          seriesByPlugin: {},
          overlays: [],
          theme: "dark",
        },
        {
          canMountVela: () => true,
          createVela: (el, opts, deps) => new Vela(el, opts, { ...deps, renderer: spy.renderer }),
        },
      );

    const adapterBtc1h = mkAdapter(containerBtc1h, "BINANCE:BTC-USDT-PERP", "1h", spyBtc1h);
    const adapterBtc15m = mkAdapter(containerBtc15m, "BINANCE:BTC-USDT-PERP", "15m", spyBtc15m);
    const adapterEth1h = mkAdapter(containerEth1h, "BINANCE:ETH-USDT-PERP", "1h", spyEth1h);
    cleanupTargets.push(
      { adapter: adapterBtc1h, container: containerBtc1h },
      { adapter: adapterBtc15m, container: containerBtc15m },
      { adapter: adapterEth1h, container: containerEth1h },
    );
    await flushMicrotasks();

    const hub = new ChartSyncHub({
      ...DEFAULT_LINKAGE_SETTINGS,
      drawings: true,
    });
    hub.registerTarget({
      paneId: "pane-0",
      getInstrumentId: () => "BINANCE:BTC-USDT-PERP",
      getTimeframe: () => "1h",
      setExternalCrosshair: (t, p) => adapterBtc1h.setExternalCrosshair(t, p),
      getVisibleRange: () => adapterBtc1h.getVisibleRange(),
      setVisibleRange: (r) => adapterBtc1h.setVisibleRange(r),
      setExternalGhost: (doc) => adapterBtc1h.setExternalGhost(doc),
    });
    hub.registerTarget({
      paneId: "pane-1",
      getInstrumentId: () => "BINANCE:BTC-USDT-PERP",
      getTimeframe: () => "15m",
      setExternalCrosshair: (t, p) => adapterBtc15m.setExternalCrosshair(t, p),
      getVisibleRange: () => adapterBtc15m.getVisibleRange(),
      setVisibleRange: (r) => adapterBtc15m.setVisibleRange(r),
      setExternalGhost: (doc) => adapterBtc15m.setExternalGhost(doc),
    });
    hub.registerTarget({
      paneId: "pane-2",
      getInstrumentId: () => "BINANCE:ETH-USDT-PERP",
      getTimeframe: () => "1h",
      setExternalCrosshair: (t, p) => adapterEth1h.setExternalCrosshair(t, p),
      getVisibleRange: () => adapterEth1h.getVisibleRange(),
      setVisibleRange: (r) => adapterEth1h.setExternalGhost(null),
      setExternalGhost: (doc) => adapterEth1h.setExternalGhost(doc),
    });

    adapterBtc1h.onDrawingDraft((doc) => hub.handleDrawingDraft("pane-0", doc));

    const draftDoc: SerializedDrawing = {
      id: "draft-1",
      type: "trendline",
      paneId: "price",
      anchors: [
        { time: baseTs, price: 50000 },
        { time: baseTs + 3_600_000, price: 50200 },
      ],
      style: { lineColor: "#f59e0b", lineWidth: 2, lineStyle: "solid" },
      locked: false,
      visible: true,
      zIndex: 0,
      createdAt: baseTs,
    };

    // Draft on BTC 1h -> BTC 15m previews ghost, ETH 1h receives null (no preview)
    spyBtc1h.emitDrawingIntent({ kind: "draft", doc: draftDoc });
    expect(spyBtc15m.setExternalGhostCalls[spyBtc15m.setExternalGhostCalls.length - 1]).toEqual(
      draftDoc,
    );
    expect(spyEth1h.setExternalGhostCalls[spyEth1h.setExternalGhostCalls.length - 1]).toBeNull();

    // Completion/cancellation (doc: null) clears preview on BTC 15m
    spyBtc1h.emitDrawingIntent({ kind: "draft", doc: null });
    expect(spyBtc15m.setExternalGhostCalls[spyBtc15m.setExternalGhostCalls.length - 1]).toBeNull();

    // Turning drawings linkage off clears active ghosts and stops forwarding
    spyBtc1h.emitDrawingIntent({ kind: "draft", doc: draftDoc });
    expect(spyBtc15m.setExternalGhostCalls[spyBtc15m.setExternalGhostCalls.length - 1]).toEqual(
      draftDoc,
    );
    hub.setSettings({ ...hub.getSettings(), drawings: false });
    expect(spyBtc15m.setExternalGhostCalls[spyBtc15m.setExternalGhostCalls.length - 1]).toBeNull();

    const countBefore = spyBtc15m.setExternalGhostCalls.length;
    spyBtc1h.emitDrawingIntent({ kind: "draft", doc: draftDoc });
    expect(spyBtc15m.setExternalGhostCalls.length).toBe(countBefore);
  });
});
