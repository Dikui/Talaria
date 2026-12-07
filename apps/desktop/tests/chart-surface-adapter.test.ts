// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Vela,
  type IChartRenderer,
  type IndicatorModel,
  type IndicatorRenderHandle,
  type OHLCV,
  type PriceFormatContext,
  type ScenePatch,
  type VelaOptions,
  type VisibleRange,
} from "@luxalgo/vela";
import { assertDecimalStr, type BarRecord, type ChartOverlay, type Timeframe } from "@talaria/types";
import {
  ChartSurfaceAdapter,
  computeBarPriceBounds,
  diffVelaBars,
  formatChartPriceWithCompactFallback,
  formatCompactChartNumber,
} from "../src/chart/ChartSurfaceAdapter.js";

function makeBar(
  index: number,
  overrides: Partial<BarRecord> = {},
): BarRecord {
  const baseTs = 1_700_000_000_000;
  const timeframe: Timeframe = overrides.timeframe ?? "1m";
  const tsEvent = overrides.tsEvent ?? baseTs + index * 60_000;
  return {
    instrumentId: overrides.instrumentId ?? "BINANCE:BTC-USDT-PERP",
    timeframe,
    tsEvent,
    tsAvailable: overrides.tsAvailable ?? tsEvent + 60_000,
    open: overrides.open ?? assertDecimalStr(String(50000 + index * 10)),
    high: overrides.high ?? assertDecimalStr(String(50025 + index * 10)),
    low: overrides.low ?? assertDecimalStr(String(49985 + index * 10)),
    close: overrides.close ?? assertDecimalStr(String(50015 + index * 10)),
    volume: overrides.volume ?? assertDecimalStr("10.0"),
    quoteVolume: overrides.quoteVolume ?? assertDecimalStr("500150"),
    takerBuyVolume: overrides.takerBuyVolume ?? assertDecimalStr("5.8"),
    isClosed: overrides.isClosed ?? true,
  };
}

function makeBars(count: number, instrumentId = "BINANCE:BTC-USDT-PERP", timeframe: Timeframe = "1m"): BarRecord[] {
  return Array.from({ length: count }, (_, i) => makeBar(i, { instrumentId, timeframe }));
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

async function flushVelaReady(): Promise<void> {
  await flushMicrotasks();
  if (typeof requestAnimationFrame === "function") {
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  }
  await new Promise((resolve) => setTimeout(resolve, 10));
  await flushMicrotasks();
}

interface SpyRendererState {
  renderer: IChartRenderer;
  visibleRange: VisibleRange | null;
  readonly viewportListeners: Set<(range: VisibleRange) => void>;
  emitViewportChange: (range: VisibleRange) => void;
  readonly setBarsCalls: Array<{ bars: OHLCV[]; opts?: { preserveView?: boolean; variableDuration?: boolean } }>;
  readonly updateBarCalls: OHLCV[];
  readonly setVisibleRangeCalls: VisibleRange[];
  readonly mountIndicatorCalls: IndicatorModel[];
  readonly updateIndicatorCalls: Array<{ handle: IndicatorRenderHandle; patch: ScenePatch }>;
}

function createSpyRenderer(): SpyRendererState {
  const viewportListeners = new Set<(range: VisibleRange) => void>();
  const state: SpyRendererState = {
    visibleRange: null,
    viewportListeners,
    emitViewportChange: (range) => {
      state.visibleRange = { ...range };
      for (const listener of viewportListeners) {
        listener(range);
      }
    },
    setBarsCalls: [],
    updateBarCalls: [],
    setVisibleRangeCalls: [],
    mountIndicatorCalls: [],
    updateIndicatorCalls: [],
    renderer: null as unknown as IChartRenderer,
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
      userDrawings: false,
      tables: false,
      inputsUI: false,
    },
    name: "spy",
    features: [],
    applyFeature: vi.fn(),
    readFeature: vi.fn(() => undefined),
    mount: vi.fn(),
    setTheme: vi.fn(),
    resize: vi.fn(),
    destroy: vi.fn(),
    setBars: (bars, opts) => {
      state.setBarsCalls.push({
        bars: bars.map((b) => ({ ...b })),
        opts,
      });
      if (!opts?.preserveView && bars.length > 0) {
        state.visibleRange = {
          from: bars[0]!.time,
          to: bars[bars.length - 1]!.time,
        };
      }
    },
    updateBar: (bar) => {
      state.updateBarCalls.push({ ...bar });
    },
    ensurePane: vi.fn(),
    removePane: vi.fn(),
    mountIndicator: (model) => {
      state.mountIndicatorCalls.push(model);
      return { id: model.id };
    },
    updateIndicator: (handle, patch) => {
      state.updateIndicatorCalls.push({ handle, patch });
    },
    removeIndicator: vi.fn(),
    setIndicatorInputs: vi.fn(),
    onInputChange: () => () => {},
    onRemoveIndicator: () => () => {},
    onCrosshairMove: () => () => {},
    onClick: () => () => {},
    getVisibleRange: () => state.visibleRange,
    setVisibleRange: (range) => {
      state.visibleRange = { ...range };
      state.setVisibleRangeCalls.push({ ...range });
    },
    onViewportChange: (cb) => {
      viewportListeners.add(cb);
      return () => {
        viewportListeners.delete(cb);
      };
    },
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

describe("diffVelaBars", () => {
  const sample: OHLCV[] = [
    { time: 1_000, open: 100, high: 105, low: 95, close: 102, volume: 10 },
    { time: 2_000, open: 102, high: 108, low: 100, close: 106, volume: 12 },
  ];

  it("returns unchanged for identical arrays", () => {
    expect(diffVelaBars(sample, sample.map((b) => ({ ...b })))).toEqual({ kind: "unchanged" });
  });

  it("returns tail with updated forming bar when only the last bar values change", () => {
    const next = [
      { ...sample[0]! },
      { ...sample[1]!, high: 112, close: 110, volume: 18 },
    ];
    expect(diffVelaBars(sample, next)).toEqual({
      kind: "tail",
      bars: [next[1]],
    });
  });

  it("returns tail with forming bar update and newly appended bars", () => {
    const next = [
      { ...sample[0]! },
      { ...sample[1]!, close: 107 },
      { time: 3_000, open: 107, high: 111, low: 105, close: 109, volume: 8 },
    ];
    expect(diffVelaBars(sample, next)).toEqual({
      kind: "tail",
      bars: [next[1], next[2]],
    });
  });

  it("returns prepend when historical bars are prepended, and reload when modified or shrunk", () => {
    expect(
      diffVelaBars(sample, [
        { time: 500, open: 98, high: 101, low: 97, close: 100, volume: 5 },
        ...sample.map((b) => ({ ...b })),
      ]),
    ).toEqual({ kind: "prepend", prependedCount: 1, tailBars: [] });

    expect(
      diffVelaBars(sample, [
        { ...sample[0]!, close: 103 },
        { ...sample[1]! },
      ]),
    ).toEqual({ kind: "reload" });

    expect(diffVelaBars(sample, [{ ...sample[0]! }])).toEqual({ kind: "reload" });
  });
});

describe("ChartSurfaceAdapter live streaming viewport preservation", () => {
  it("streams live intrabar ticks via updateBar without resetting scrolled historical visibleRange", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const spy = createSpyRenderer();
    const bars = makeBars(5);

    const adapter = new ChartSurfaceAdapter(
      container,
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        bars,
        seriesByPlugin: {},
        overlays: [],
        theme: "dark",
      },
      {
        canMountVela: () => true,
        createVela: (el, opts, deps) => new Vela(el, opts, { ...deps, renderer: spy.renderer }),
      },
    );
    cleanupTargets.push({ adapter, container });

    await flushMicrotasks();
    expect(adapter.getMode()).toBe("vela");
    expect(spy.setBarsCalls).toHaveLength(1);
    expect(spy.setBarsCalls[0]!.bars).toHaveLength(5);

    const scrolledHistoryRange: VisibleRange = {
      from: bars[0]!.tsEvent,
      to: bars[2]!.tsEvent,
    };
    spy.visibleRange = { ...scrolledHistoryRange };

    const updatedBars = [
      ...bars.slice(0, 4),
      makeBar(4, {
        high: assertDecimalStr("50120"),
        close: assertDecimalStr("50110"),
        isClosed: false,
      }),
    ];

    adapter.update({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      bars: updatedBars,
      seriesByPlugin: {},
      overlays: [],
      theme: "dark",
    });

    expect(spy.setBarsCalls).toHaveLength(1);
    expect(spy.updateBarCalls).toHaveLength(1);
    expect(spy.updateBarCalls[0]!.time).toBe(bars[4]!.tsEvent);
    expect(spy.updateBarCalls[0]!.close).toBe(50110);
    expect(spy.visibleRange).toEqual(scrolledHistoryRange);
    expect(spy.setVisibleRangeCalls).toHaveLength(0);
  });

  it("appends new live candles via updateBar without triggering setMarket reload", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const spy = createSpyRenderer();
    const bars = makeBars(5);

    const adapter = new ChartSurfaceAdapter(
      container,
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        bars,
        seriesByPlugin: {},
        overlays: [],
        theme: "dark",
      },
      {
        canMountVela: () => true,
        createVela: (el, opts, deps) => new Vela(el, opts, { ...deps, renderer: spy.renderer }),
      },
    );
    cleanupTargets.push({ adapter, container });

    await flushMicrotasks();
    const scrolledHistoryRange: VisibleRange = {
      from: bars[0]!.tsEvent,
      to: bars[2]!.tsEvent,
    };
    spy.visibleRange = { ...scrolledHistoryRange };

    const bar6 = makeBar(5, { isClosed: false });
    adapter.update({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      bars: [...bars, bar6],
      seriesByPlugin: {},
      overlays: [],
      theme: "dark",
    });

    expect(spy.setBarsCalls).toHaveLength(1);
    expect(spy.updateBarCalls).toHaveLength(1);
    expect(spy.updateBarCalls[0]!.time).toBe(bar6.tsEvent);
    expect(spy.visibleRange).toEqual(scrolledHistoryRange);
  });

  it("does not touch bars or viewport on overlay/series-only updates", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const spy = createSpyRenderer();
    const bars = makeBars(5);

    const adapter = new ChartSurfaceAdapter(
      container,
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        bars,
        seriesByPlugin: {},
        overlays: [],
        theme: "dark",
      },
      {
        canMountVela: () => true,
        createVela: (el, opts, deps) => new Vela(el, opts, { ...deps, renderer: spy.renderer }),
      },
    );
    cleanupTargets.push({ adapter, container });

    await flushVelaReady();
    const scrolledHistoryRange: VisibleRange = {
      from: bars[0]!.tsEvent,
      to: bars[2]!.tsEvent,
    };
    spy.visibleRange = { ...scrolledHistoryRange };

    const overlay: ChartOverlay = {
      overlayId: "ov-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      kind: "key_level",
      source: "HUMAN",
      title: "Support",
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("50000"),
        startTs: bars[0]!.tsEvent,
      },
      lineage: [],
      createdTs: bars[0]!.tsEvent,
      updatedTs: bars[0]!.tsEvent,
      active: true,
    };

    adapter.update({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      bars,
      seriesByPlugin: {},
      overlays: [overlay],
      theme: "dark",
    });

    expect(spy.setBarsCalls).toHaveLength(1);
    expect(spy.updateBarCalls).toHaveLength(0);
    expect(spy.visibleRange).toEqual(scrolledHistoryRange);
    expect(spy.updateIndicatorCalls.length).toBeGreaterThanOrEqual(1);
  });

  it("preserves historical visibleRange when non-tail historical bars are prepended on the same market", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const spy = createSpyRenderer();
    const bars = makeBars(5);

    const adapter = new ChartSurfaceAdapter(
      container,
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        bars,
        seriesByPlugin: {},
        overlays: [],
        theme: "dark",
      },
      {
        canMountVela: () => true,
        createVela: (el, opts, deps) => new Vela(el, opts, { ...deps, renderer: spy.renderer }),
      },
    );
    cleanupTargets.push({ adapter, container });

    await flushMicrotasks();
    const scrolledHistoryRange: VisibleRange = {
      from: bars[0]!.tsEvent,
      to: bars[2]!.tsEvent,
    };
    spy.visibleRange = { ...scrolledHistoryRange };

    const olderBar = makeBar(-1);
    adapter.update({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      bars: [olderBar, ...bars],
      seriesByPlugin: {},
      overlays: [],
      theme: "dark",
    });

    await flushMicrotasks();

    const emptyResetCalls = spy.setBarsCalls.filter((c) => c.bars.length === 0);
    expect(emptyResetCalls).toHaveLength(0);
    const nonEmptyCalls = spy.setBarsCalls.filter((c) => c.bars.length > 0);
    const lastCall = nonEmptyCalls[nonEmptyCalls.length - 1]!;
    expect(lastCall.bars).toHaveLength(6);
    expect(lastCall.opts?.preserveView).toBe(true);
    expect(spy.visibleRange).toEqual(scrolledHistoryRange);
  });

  it("fires onNeedOlderBars once per oldest timestamp when viewport approaches the left edge", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const spy = createSpyRenderer();
    const bars = makeBars(40);
    const onNeedOlderBars = vi.fn();

    const adapter = new ChartSurfaceAdapter(
      container,
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        bars,
        seriesByPlugin: {},
        overlays: [],
        theme: "dark",
        onNeedOlderBars,
      },
      {
        canMountVela: () => true,
        createVela: (el, opts, deps) => new Vela(el, opts, { ...deps, renderer: spy.renderer }),
      },
    );
    cleanupTargets.push({ adapter, container });

    await flushMicrotasks();

    // Far right viewport: should not trigger history load
    spy.emitViewportChange({
      from: bars[30]!.tsEvent,
      to: bars[39]!.tsEvent,
    });
    expect(onNeedOlderBars).not.toHaveBeenCalled();

    // Scroll close to the oldest loaded bar: triggers once
    spy.emitViewportChange({
      from: bars[5]!.tsEvent,
      to: bars[20]!.tsEvent,
    });
    expect(onNeedOlderBars).toHaveBeenCalledTimes(1);
    expect(onNeedOlderBars).toHaveBeenLastCalledWith(bars[0]!.tsEvent);

    // Repeat pan near same oldest bar: deduplicated
    spy.emitViewportChange({
      from: bars[2]!.tsEvent,
      to: bars[15]!.tsEvent,
    });
    expect(onNeedOlderBars).toHaveBeenCalledTimes(1);

    // Prepend older bars and pan to new left edge: triggers with new oldest timestamp
    const olderBars = [-3, -2, -1].map((i) => makeBar(i));
    adapter.update({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      bars: [...olderBars, ...bars],
      seriesByPlugin: {},
      overlays: [],
      theme: "dark",
      onNeedOlderBars,
    });
    await flushMicrotasks();

    spy.emitViewportChange({
      from: olderBars[0]!.tsEvent,
      to: bars[5]!.tsEvent,
    });
    expect(onNeedOlderBars).toHaveBeenCalledTimes(2);
    expect(onNeedOlderBars).toHaveBeenLastCalledWith(olderBars[0]!.tsEvent);
  });

  it("does not carry old visibleRange across a timeframe or instrument switch", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const spy = createSpyRenderer();
    const bars1m = makeBars(5, "BINANCE:BTC-USDT-PERP", "1m");

    const adapter = new ChartSurfaceAdapter(
      container,
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        bars: bars1m,
        seriesByPlugin: {},
        overlays: [],
        theme: "dark",
      },
      {
        canMountVela: () => true,
        createVela: (el, opts, deps) => new Vela(el, opts, { ...deps, renderer: spy.renderer }),
      },
    );
    cleanupTargets.push({ adapter, container });

    await flushMicrotasks();
    const oldRange: VisibleRange = {
      from: bars1m[0]!.tsEvent,
      to: bars1m[2]!.tsEvent,
    };
    spy.visibleRange = { ...oldRange };

    const bars5m = makeBars(5, "BINANCE:BTC-USDT-PERP", "5m").map((b, i) => ({
      ...b,
      tsEvent: 1_700_000_000_000 + i * 300_000,
    }));

    adapter.update({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "5m",
      bars: bars5m,
      seriesByPlugin: {},
      overlays: [],
      theme: "dark",
    });

    await flushMicrotasks();

    expect(spy.setVisibleRangeCalls).not.toContainEqual(oldRange);
    expect(spy.visibleRange).toEqual({
      from: bars5m[0]!.tsEvent,
      to: bars5m[4]!.tsEvent,
    });
  });

  it("flushes live ticks arriving before initial subscribe attaches without losing data", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const spy = createSpyRenderer();
    const bars = makeBars(5);

    const adapter = new ChartSurfaceAdapter(
      container,
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        bars,
        seriesByPlugin: {},
        overlays: [],
        theme: "dark",
      },
      {
        canMountVela: () => true,
        createVela: (el, opts, deps) => new Vela(el, opts, { ...deps, renderer: spy.renderer }),
      },
    );
    cleanupTargets.push({ adapter, container });

    const updatedBars = [
      ...bars.slice(0, 4),
      makeBar(4, { close: assertDecimalStr("50222"), isClosed: false }),
    ];
    adapter.update({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      bars: updatedBars,
      seriesByPlugin: {},
      overlays: [],
      theme: "dark",
    });

    await flushMicrotasks();

    const lastLoaded = spy.setBarsCalls[spy.setBarsCalls.length - 1]!.bars;
    const latestClose =
      spy.updateBarCalls.length > 0
        ? spy.updateBarCalls[spy.updateBarCalls.length - 1]!.close
        : lastLoaded[lastLoaded.length - 1]!.close;
    expect(latestClose).toBe(50222);
  });

  it("caches converted Vela bars when nextData.bars is unchanged on overlay/series/theme updates", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const spy = createSpyRenderer();
    const bars = makeBars(6);
    const convertSpy = vi.fn((input: readonly BarRecord[]): OHLCV[] =>
      input.map((b) => ({
        time: b.tsEvent,
        open: Number(b.open),
        high: Number(b.high),
        low: Number(b.low),
        close: Number(b.close),
        volume: Number(b.volume),
      })),
    );

    const adapter = new ChartSurfaceAdapter(
      container,
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        bars,
        seriesByPlugin: {},
        overlays: [],
        theme: "dark",
      },
      {
        canMountVela: () => true,
        createVela: (el, opts, deps) => new Vela(el, opts, { ...deps, renderer: spy.renderer }),
        convertBars: convertSpy,
      },
    );
    cleanupTargets.push({ adapter, container });

    await flushMicrotasks();
    expect(convertSpy).toHaveBeenCalledTimes(1);

    const overlay: ChartOverlay = {
      overlayId: "ov-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      kind: "key_level",
      source: "HUMAN",
      title: "Support",
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("50000"),
        startTs: bars[0]!.tsEvent,
      },
      lineage: [],
      createdTs: bars[0]!.tsEvent,
      updatedTs: bars[0]!.tsEvent,
      active: true,
    };

    // Overlay-only, series-only, and theme-only updates reuse cached latestVelaBars
    adapter.update({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      bars,
      seriesByPlugin: {},
      overlays: [overlay],
      theme: "dark",
    });
    adapter.update({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      bars,
      seriesByPlugin: {
        "indicator.orderflow-cvd": bars.map((b) => ({
          tsEvent: b.tsEvent,
          values: { cvd: b.close },
        })),
      },
      overlays: [overlay],
      theme: "light",
    });
    await flushMicrotasks();
    expect(convertSpy).toHaveBeenCalledTimes(1);

    // Changing bars invalidates the cache and triggers conversion
    adapter.update({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      bars: [...bars, makeBar(6)],
      seriesByPlugin: {},
      overlays: [overlay],
      theme: "light",
    });
    await flushMicrotasks();
    expect(convertSpy).toHaveBeenCalledTimes(2);
  });

  // Provenance: Ticket 07 (Part 3), spec.md §5 | Scale: medium | Kind: spec
  it("renders overlays read-only in Core model and suppresses interactive drawings/older-bar fetches when readOnly=true", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const spy = createSpyRenderer();
    const bars = makeBars(40);
    const onNeedOlderBars = vi.fn();
    const triggerOverlay: ChartOverlay = {
      overlayId: "replay-trigger:snap-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      kind: "annotation",
      source: "DETERMINISTIC",
      title: "Signal Trigger",
      geometry: {
        kind: "annotation",
        anchor: { ts: bars[20]!.tsEvent, price: assertDecimalStr("50120") },
        text: "Trigger @ 50120",
      },
      lineage: [],
      createdTs: bars[20]!.tsAvailable,
      updatedTs: bars[20]!.tsAvailable,
      active: true,
    };

    const adapter = new ChartSurfaceAdapter(
      container,
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        bars,
        seriesByPlugin: {},
        overlays: [triggerOverlay],
        theme: "dark",
        readOnly: true,
        onNeedOlderBars,
      },
      {
        canMountVela: () => true,
        createVela: (el, opts, deps) => new Vela(el, opts, { ...deps, renderer: spy.renderer }),
      },
    );
    cleanupTargets.push({ adapter, container });
    await flushMicrotasks();

    // DrawingBridge should be read-only (unsupported in toolbar snapshot) and emit no drawings
    expect(adapter.getDrawingBridge().getToolbarState().supported).toBe(false);
    // Panning to left edge in readOnly mode must not trigger onNeedOlderBars
    spy.emitViewportChange({
      from: bars[0]!.tsEvent,
      to: bars[10]!.tsEvent,
    });
    expect(onNeedOlderBars).not.toHaveBeenCalled();
  });

  it("remounts price indicator structurally when price-pane series are removed or re-added", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const spy = createSpyRenderer();
    const bars = makeBars(8);
    const priceSeries = bars.map((b) => ({
      tsEvent: b.tsEvent,
      values: { cvd: b.close },
    }));

    const adapter = new ChartSurfaceAdapter(
      container,
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        bars,
        seriesByPlugin: { "indicator.orderflow-cvd": priceSeries },
        seriesMetaByPlugin: {
          "indicator.orderflow-cvd": { cvd: { label: "CVD", pane: "price", style: "line" } },
        },
        overlays: [],
        theme: "dark",
      },
      {
        canMountVela: () => true,
        createVela: (el, opts, deps) => new Vela(el, opts, { ...deps, renderer: spy.renderer }),
      },
    );
    cleanupTargets.push({ adapter, container });

    await flushVelaReady();
    const getExecutedPriceMounts = () =>
      spy.mountIndicatorCalls.filter((m) => m.overlay && m.shorttitle !== undefined);

    expect(getExecutedPriceMounts().length).toBe(1);
    expect(getExecutedPriceMounts()[0]!.series.map((s) => s.id)).toEqual([
      "core:indicator.orderflow-cvd:cvd",
    ]);
    expect(getExecutedPriceMounts()[0]!.anchorTime).toBe(bars[0]!.tsEvent);

    // Unchecking plugin removes the series -> must trigger structural remount instead of value patch
    adapter.update({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      bars,
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [],
      theme: "dark",
    });
    await flushVelaReady();

    expect(getExecutedPriceMounts().length).toBe(2);
    expect(getExecutedPriceMounts()[1]!.series).toEqual([]);
    expect(getExecutedPriceMounts()[1]!.anchorTime).toBeUndefined();

    // Re-enabling plugin -> must structurally remount with the new series again
    adapter.update({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      bars,
      seriesByPlugin: { "indicator.orderflow-cvd": priceSeries },
      seriesMetaByPlugin: {
        "indicator.orderflow-cvd": { cvd: { label: "CVD", pane: "price", style: "line" } },
      },
      overlays: [],
      theme: "dark",
    });
    await flushVelaReady();

    expect(getExecutedPriceMounts().length).toBe(3);
    expect(getExecutedPriceMounts()[2]!.series.map((s) => s.id)).toEqual([
      "core:indicator.orderflow-cvd:cvd",
    ]);
    expect(getExecutedPriceMounts()[2]!.anchorTime).toBe(bars[0]!.tsEvent);
  });

  it("leaves no ghost price series on prepend after unchecking plugin and keeps anchorTime aligned when active", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const spy = createSpyRenderer();
    const recentBars = Array.from({ length: 10 }, (_, i) => makeBar(10 + i));
    const olderBars = Array.from({ length: 10 }, (_, i) => makeBar(i));
    const cvdRecent = recentBars.map((b) => ({
      tsEvent: b.tsEvent,
      values: { cvd: b.close },
    }));

    const adapter = new ChartSurfaceAdapter(
      container,
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        bars: recentBars,
        seriesByPlugin: { "indicator.orderflow-cvd": cvdRecent },
        seriesMetaByPlugin: {
          "indicator.orderflow-cvd": { cvd: { label: "CVD", pane: "price", style: "line" } },
        },
        overlays: [],
        theme: "dark",
      },
      {
        canMountVela: () => true,
        createVela: (el, opts, deps) => new Vela(el, opts, { ...deps, renderer: spy.renderer }),
      },
    );
    cleanupTargets.push({ adapter, container });

    await flushVelaReady();
    const getExecutedPriceMounts = () =>
      spy.mountIndicatorCalls.filter((m) => m.overlay && m.shorttitle !== undefined);
    expect(getExecutedPriceMounts()[0]!.series.length).toBe(1);

    // Uncheck plugin, then prepend 10 older bars
    adapter.update({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      bars: recentBars,
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [],
      theme: "dark",
    });
    await flushVelaReady();

    const combinedBars = [...olderBars, ...recentBars];
    adapter.update({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      bars: combinedBars,
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [],
      theme: "dark",
    });
    await flushVelaReady();

    const latestMounted = spy.mountIndicatorCalls[spy.mountIndicatorCalls.length - 1]!;
    expect(latestMounted.series).toEqual([]);

    // Re-enable plugin on the prepended bar array -> anchorTime must point to the prepended first bar
    adapter.update({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      bars: combinedBars,
      seriesByPlugin: {
        "indicator.orderflow-cvd": combinedBars.map((b) => ({
          tsEvent: b.tsEvent,
          values: { cvd: b.close },
        })),
      },
      seriesMetaByPlugin: {
        "indicator.orderflow-cvd": { cvd: { label: "CVD", pane: "price", style: "line" } },
      },
      overlays: [],
      theme: "dark",
    });
    await flushVelaReady();

    const remounted = spy.mountIndicatorCalls[spy.mountIndicatorCalls.length - 1]!;
    expect(remounted.anchorTime).toBe(olderBars[0]!.tsEvent);
    const remountedSeries = remounted.series[0]!;
    expect("points" in remountedSeries && remountedSeries.points.length).toBe(combinedBars.length);
  });

  it("remounts subpane indicator structurally in place when subpane series membership changes", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const spy = createSpyRenderer();
    const bars = makeBars(6);
    const perpMeta = {
      basisBps: { label: "Basis (bps)", pane: "subpane" as const, style: "histogram" as const },
      openInterestUsd: {
        label: "Open Interest (USDT)",
        pane: "subpane" as const,
        style: "line" as const,
      },
    };

    const adapter = new ChartSurfaceAdapter(
      container,
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        bars,
        seriesByPlugin: {
          "indicator.perp-derivatives": bars.map((b) => ({
            tsEvent: b.tsEvent,
            values: { basisBps: null, openInterestUsd: assertDecimalStr("1000000") },
          })),
        },
        seriesMetaByPlugin: { "indicator.perp-derivatives": perpMeta },
        overlays: [],
        theme: "dark",
      },
      {
        canMountVela: () => true,
        createVela: (el, opts, deps) => new Vela(el, opts, { ...deps, renderer: spy.renderer }),
      },
    );
    cleanupTargets.push({ adapter, container });

    await flushVelaReady();
    const initialSubpaneMounts = spy.mountIndicatorCalls.filter(
      (m) => !m.overlay && m.shorttitle !== undefined,
    );
    expect(initialSubpaneMounts.length).toBe(1);
    expect(initialSubpaneMounts[0]!.series.map((s) => s.id)).toEqual([
      "core:indicator.perp-derivatives:openInterestUsd",
    ]);

    // Later bar update brings basisBps non-null -> subpane indicator must remount structurally with both series without removing the pane
    adapter.update({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      bars,
      seriesByPlugin: {
        "indicator.perp-derivatives": bars.map((b) => ({
          tsEvent: b.tsEvent,
          values: {
            basisBps: assertDecimalStr("2.5"),
            openInterestUsd: assertDecimalStr("1000000"),
          },
        })),
      },
      seriesMetaByPlugin: { "indicator.perp-derivatives": perpMeta },
      overlays: [],
      theme: "dark",
    });
    await flushVelaReady();

    const updatedSubpaneMounts = spy.mountIndicatorCalls.filter(
      (m) => !m.overlay && m.shorttitle !== undefined,
    );
    expect(updatedSubpaneMounts.length).toBe(2);
    expect(updatedSubpaneMounts[1]!.series.map((s) => s.id)).toEqual([
      "core:indicator.perp-derivatives:basisBps",
      "core:indicator.perp-derivatives:openInterestUsd",
    ]);
    expect(spy.renderer.removePane).not.toHaveBeenCalled();
  });

  it("abbreviates large subpane numbers while preserving main-chart prices and small subpane values", () => {
    expect(formatCompactChartNumber(1_841_786_889.74)).toBe("1.84B");
    expect(formatCompactChartNumber(2_000_000_000)).toBe("2.00B");
    expect(formatCompactChartNumber(520_400_000)).toBe("520.4M");
    expect(formatCompactChartNumber(-1_250_000)).toBe("-1.25M");
    expect(formatCompactChartNumber(250_000)).toBe("250.0K");

    const fallback = vi.fn(() => "FALLBACK");
    const makeCtx = (
      overrides: Partial<Pick<PriceFormatContext, "mode" | "surface" | "paneId">> = {},
    ): Pick<PriceFormatContext, "mode" | "surface" | "paneId" | "fallback"> => ({
      mode: overrides.mode ?? "price",
      surface: overrides.surface ?? "priceAxis",
      paneId: overrides.paneId,
      fallback,
    });

    const ethBounds = computeBarPriceBounds([
      { time: 1, open: 2500, high: 4000, low: 2000, close: 3000, volume: 10 },
    ]);
    expect(formatChartPriceWithCompactFallback(250_000, makeCtx(), ethBounds)).toBe("250.0K");
    expect(
      formatChartPriceWithCompactFallback(1_841_786_889.74, makeCtx({ surface: "legend" }), ethBounds),
    ).toBe("1.84B");

    const btcBounds = computeBarPriceBounds([
      { time: 1, open: 45000, high: 125000, low: 40000, close: 120000, volume: 10 },
    ]);
    expect(formatChartPriceWithCompactFallback(46_886.6, makeCtx(), btcBounds)).toBe("FALLBACK");
    expect(formatChartPriceWithCompactFallback(125_000, makeCtx(), btcBounds)).toBe("FALLBACK");
    expect(
      formatChartPriceWithCompactFallback(1_841_786_889.74, makeCtx({ surface: "lastPrice" }), btcBounds),
    ).toBe("FALLBACK");
    expect(
      formatChartPriceWithCompactFallback(1_841_786_889.74, makeCtx({ surface: "drawing" }), btcBounds),
    ).toBe("FALLBACK");
    expect(
      formatChartPriceWithCompactFallback(1_841_786_889.74, makeCtx({ mode: "percent" }), btcBounds),
    ).toBe("FALLBACK");
    expect(
      formatChartPriceWithCompactFallback(1_841_786_889.74, makeCtx({ paneId: "price" }), btcBounds),
    ).toBe("FALLBACK");
    expect(formatChartPriceWithCompactFallback(-4.35, makeCtx({ surface: "legend" }), btcBounds)).toBe(
      "FALLBACK",
    );
    expect(formatChartPriceWithCompactFallback(0.87, makeCtx({ surface: "legend" }), btcBounds)).toBe(
      "FALLBACK",
    );
  });

  it("splits subpaneGroup series into separate Vela subpanes, omits all-null groups, and wires compact formatter", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const spy = createSpyRenderer();
    const bars = makeBars(6);
    const capturedOpts: VelaOptions[] = [];
    const perpMeta = {
      openInterestUsd: {
        label: "Open Interest (USDT)",
        pane: "subpane" as const,
        style: "line" as const,
        subpaneGroup: "oi",
      },
      basisBps: {
        label: "Basis (bps)",
        pane: "subpane" as const,
        style: "histogram" as const,
        subpaneGroup: "rates",
      },
      fundingBps: {
        label: "Funding (bps)",
        pane: "subpane" as const,
        style: "line" as const,
        subpaneGroup: "rates",
      },
      topTraderLsRatio: {
        label: "Top L/S Ratio",
        pane: "subpane" as const,
        style: "line" as const,
        subpaneGroup: "ratio",
      },
    };

    const adapter = new ChartSurfaceAdapter(
      container,
      {
        instrumentId: "OKX:BTC-USDT-PERP",
        timeframe: "1h",
        bars,
        locale: "zh-CN",
        seriesByPlugin: {
          "indicator.perp-derivatives": bars.map((b, i) => ({
            tsEvent: b.tsEvent,
            values: {
              openInterestUsd: assertDecimalStr("1841786889.74"),
              basisBps: assertDecimalStr("-4.35"),
              fundingBps: assertDecimalStr("0.75"),
              topTraderLsRatio: i >= 0 ? null : assertDecimalStr("0.87"),
            },
          })),
        },
        seriesMetaByPlugin: { "indicator.perp-derivatives": perpMeta },
        overlays: [],
        theme: "dark",
      },
      {
        canMountVela: () => true,
        createVela: (el, opts, deps) => {
          capturedOpts.push(opts);
          return new Vela(el, opts, { ...deps, renderer: spy.renderer });
        },
      },
    );
    cleanupTargets.push({ adapter, container });

    await flushVelaReady();
    expect(capturedOpts.length).toBe(1);
    const priceFmt = capturedOpts[0]?.formatters?.price;
    expect(priceFmt).toBeTypeOf("function");
    expect(
      priceFmt!(1_841_786_889.74, {
        locale: "en",
        timeZone: "UTC",
        surface: "legend",
        decimals: 2,
        mode: "price",
        grouping: false,
        fallback: () => "1841786889.74",
      }),
    ).toBe("1.84B");

    const initialSubpanes = spy.mountIndicatorCalls.filter(
      (m) => !m.overlay && m.shorttitle !== undefined,
    );
    expect(initialSubpanes.map((m) => m.title)).toEqual([
      "OI 持仓量 (USDT)",
      "基差 / 资金费率 (bps)",
    ]);
    expect(initialSubpanes[0]!.series.map((s) => s.id)).toEqual([
      "core:indicator.perp-derivatives:openInterestUsd",
    ]);
    expect(initialSubpanes[1]!.series.map((s) => s.id)).toEqual([
      "core:indicator.perp-derivatives:basisBps",
      "core:indicator.perp-derivatives:fundingBps",
    ]);

    // When topTraderLsRatio becomes non-null, its third subpane mounts cleanly
    adapter.update({
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframe: "1h",
      bars,
      locale: "zh-CN",
      seriesByPlugin: {
        "indicator.perp-derivatives": bars.map((b) => ({
          tsEvent: b.tsEvent,
          values: {
            openInterestUsd: assertDecimalStr("1841786889.74"),
            basisBps: assertDecimalStr("-4.35"),
            fundingBps: assertDecimalStr("0.75"),
            topTraderLsRatio: assertDecimalStr("0.87"),
          },
        })),
      },
      seriesMetaByPlugin: { "indicator.perp-derivatives": perpMeta },
      overlays: [],
      theme: "dark",
    });
    await flushVelaReady();

    const afterUpdateSubpanes = spy.mountIndicatorCalls.filter(
      (m) => !m.overlay && m.shorttitle !== undefined,
    );
    expect(afterUpdateSubpanes.length).toBe(3);
    expect(afterUpdateSubpanes[2]!.title).toBe("大户多空比");
    expect(afterUpdateSubpanes[2]!.series.map((s) => s.id)).toEqual([
      "core:indicator.perp-derivatives:topTraderLsRatio",
    ]);
  });

  it("isolates subpaneGroup entries into separate fallback SVG subpanes", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const bars = makeBars(5);

    const adapter = new ChartSurfaceAdapter(
      container,
      {
        instrumentId: "OKX:BTC-USDT-PERP",
        timeframe: "1h",
        bars,
        locale: "zh-CN",
        seriesByPlugin: {
          "indicator.perp-derivatives": bars.map((b) => ({
            tsEvent: b.tsEvent,
            values: {
              openInterestUsd: assertDecimalStr("1841786889.74"),
              basisBps: assertDecimalStr("-4.35"),
              fundingBps: assertDecimalStr("0.75"),
              topTraderLsRatio: assertDecimalStr("0.87"),
            },
          })),
        },
        seriesMetaByPlugin: {
          "indicator.perp-derivatives": {
            openInterestUsd: { label: "Open Interest (USDT)", pane: "subpane", style: "line", subpaneGroup: "oi" },
            basisBps: { label: "Basis (bps)", pane: "subpane", style: "histogram", subpaneGroup: "rates" },
            fundingBps: { label: "Funding (bps)", pane: "subpane", style: "line", subpaneGroup: "rates" },
            topTraderLsRatio: { label: "Top L/S Ratio", pane: "subpane", style: "line", subpaneGroup: "ratio" },
          },
        },
        overlays: [],
        theme: "dark",
      },
      { canMountVela: () => false },
    );
    cleanupTargets.push({ adapter, container });

    const oiPane = container.querySelector('[data-testid="chart-subpane-indicator.perp-derivatives::oi"]');
    const ratesPane = container.querySelector('[data-testid="chart-subpane-indicator.perp-derivatives::rates"]');
    const ratioPane = container.querySelector('[data-testid="chart-subpane-indicator.perp-derivatives::ratio"]');

    expect(oiPane).not.toBeNull();
    expect(ratesPane).not.toBeNull();
    expect(ratioPane).not.toBeNull();
    expect(oiPane!.querySelector(".talaria-fallback-subpane-title")?.textContent).toBe("OI 持仓量 (USDT)");
    expect(ratesPane!.querySelector(".talaria-fallback-subpane-title")?.textContent).toBe("基差 / 资金费率 (bps)");
    expect(ratioPane!.querySelector(".talaria-fallback-subpane-title")?.textContent).toBe("大户多空比");
    expect(oiPane!.querySelector('[data-series="indicator.perp-derivatives:openInterestUsd"]')).not.toBeNull();
    expect(ratesPane!.querySelector('[data-series="indicator.perp-derivatives:fundingBps"]')).not.toBeNull();
    expect(ratioPane!.querySelector('[data-series="indicator.perp-derivatives:topTraderLsRatio"]')).not.toBeNull();
  });

  it("wires priceScaleMode into Vela options, live toggle, config sync, and fallback SVG scale", async () => {
    const bars = [
      ...makeBars(2),
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m" as const,
        tsEvent: 1_700_000_120_000,
        tsAvailable: 1_700_000_120_000,
        open: assertDecimalStr("100"),
        high: assertDecimalStr("400"),
        low: assertDecimalStr("100"),
        close: assertDecimalStr("200"),
        volume: assertDecimalStr("10"),
        isClosed: true,
        source: "test",
      },
    ];

    // 1. Vela mode: passes logScale on init, toggles via renderer.set("logScale", ...), and notifies onConfigChanged
    const velaContainer = document.createElement("div");
    document.body.appendChild(velaContainer);
    const spy = createSpyRenderer();
    (spy.renderer as { features: readonly string[] }).features = ["logScale"];
    let currentLogState = true;
    (spy.renderer as { readFeature: (key: string) => unknown }).readFeature = (key: string) =>
      key === "logScale" ? currentLogState : undefined;
    const configListeners = new Set<() => void>();
    (spy.renderer as { onConfigChanged: (cb: () => void) => () => void }).onConfigChanged = (cb) => {
      configListeners.add(cb);
      return () => {
        configListeners.delete(cb);
      };
    };

    let capturedVelaOptions: Record<string, unknown> | null = null;
    const velaAdapter = new ChartSurfaceAdapter(
      velaContainer,
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        bars,
        seriesByPlugin: {},
        overlays: [],
        theme: "dark",
        priceScaleMode: "log",
      },
      {
        canMountVela: () => true,
        createVela: (el, opts, deps) => {
          capturedVelaOptions = opts as unknown as Record<string, unknown>;
          return new Vela(el, opts, { ...deps, renderer: spy.renderer });
        },
      },
    );
    cleanupTargets.push({ adapter: velaAdapter, container: velaContainer });
    await flushVelaReady();

    expect(capturedVelaOptions?.["logScale"]).toBe(true);
    expect(velaAdapter.getRenderedSnapshot().priceScaleMode).toBe("log");

    velaAdapter.update({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      bars,
      seriesByPlugin: {},
      overlays: [],
      theme: "dark",
      priceScaleMode: "linear",
    });

    expect(spy.renderer.applyFeature).toHaveBeenCalledWith("logScale", {
      pane: "price",
      value: false,
    });
    expect(velaAdapter.getRenderedSnapshot().priceScaleMode).toBe("linear");

    const modeChanges: string[] = [];
    const unsub = velaAdapter.onPriceScaleModeChanged((mode) => {
      modeChanges.push(mode);
    });
    currentLogState = true;
    for (const cb of configListeners) cb();
    expect(modeChanges).toEqual(["log"]);
    unsub();

    // 2. Fallback SVG mode: updates data-price-scale-mode and renders bar midpoint logarithmically vs linearly
    const fallbackContainer = document.createElement("div");
    document.body.appendChild(fallbackContainer);
    const scaleBars = [
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m" as const,
        tsEvent: 1_700_000_000_000,
        tsAvailable: 1_700_000_000_000,
        open: assertDecimalStr("100"),
        high: assertDecimalStr("100"),
        low: assertDecimalStr("100"),
        close: assertDecimalStr("100"),
        volume: assertDecimalStr("10"),
        isClosed: true,
        source: "test",
      },
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m" as const,
        tsEvent: 1_700_000_060_000,
        tsAvailable: 1_700_000_060_000,
        open: assertDecimalStr("200"),
        high: assertDecimalStr("200"),
        low: assertDecimalStr("200"),
        close: assertDecimalStr("200"),
        volume: assertDecimalStr("10"),
        isClosed: true,
        source: "test",
      },
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m" as const,
        tsEvent: 1_700_000_120_000,
        tsAvailable: 1_700_000_120_000,
        open: assertDecimalStr("400"),
        high: assertDecimalStr("400"),
        low: assertDecimalStr("400"),
        close: assertDecimalStr("400"),
        volume: assertDecimalStr("10"),
        isClosed: true,
        source: "test",
      },
    ];
    const fallbackAdapter = new ChartSurfaceAdapter(
      fallbackContainer,
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        bars: scaleBars,
        seriesByPlugin: {},
        overlays: [],
        theme: "dark",
        priceScaleMode: "linear",
      },
      { canMountVela: () => false },
    );
    cleanupTargets.push({ adapter: fallbackAdapter, container: fallbackContainer });

    const linearSvg = fallbackContainer.querySelector('[data-testid="chart-price-svg"]');
    expect(linearSvg?.getAttribute("data-price-scale-mode")).toBe("linear");
    const linearMidY = Number(
      linearSvg?.querySelector('line[data-bar-idx="1"]')?.getAttribute("y1"),
    );
    // In linear space [100..400], 200 is at 1/3 height -> y = 320 - 24 - (272 * 1/3) = 205.33
    expect(linearMidY).toBeCloseTo(205.33, 1);

    fallbackAdapter.update({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      bars: scaleBars,
      seriesByPlugin: {},
      overlays: [],
      theme: "dark",
      priceScaleMode: "log",
    });

    const logSvg = fallbackContainer.querySelector('[data-testid="chart-price-svg"]');
    expect(logSvg?.getAttribute("data-price-scale-mode")).toBe("log");
    const logMidY = Number(
      logSvg?.querySelector('line[data-bar-idx="1"]')?.getAttribute("y1"),
    );
    // In log space [100..400], 200 is the geometric midpoint -> y = 160
    expect(logMidY).toBeCloseTo(160, 1);
  });

  it("toggles Vela native volume indicator and fallback bottom volume bars via showVolume", async () => {
    const bars = makeBars(3);
    const spy = createSpyRenderer();
    let mountedVela: Vela | null = null;
    const velaContainer = document.createElement("div");
    document.body.appendChild(velaContainer);

    const velaAdapter = new ChartSurfaceAdapter(
      velaContainer,
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        bars,
        seriesByPlugin: {},
        overlays: [],
        theme: "dark",
        showVolume: true,
      },
      {
        canMountVela: () => true,
        createVela: (el, opts, deps) => {
          mountedVela = new Vela(el, opts, { ...deps, renderer: spy.renderer });
          return mountedVela;
        },
      },
    );
    cleanupTargets.push({ adapter: velaAdapter, container: velaContainer });
    await flushVelaReady();

    expect(mountedVela).not.toBeNull();
    expect(mountedVela!.presentNativeIndicators()).toContain("volume");
    expect(velaAdapter.getRenderedSnapshot().showVolume).toBe(true);

    velaAdapter.update({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      bars,
      seriesByPlugin: {},
      overlays: [],
      theme: "dark",
      showVolume: false,
    });
    await flushVelaReady();

    expect(mountedVela!.presentNativeIndicators()).not.toContain("volume");
    expect(velaAdapter.getRenderedSnapshot().showVolume).toBe(false);

    velaAdapter.update({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      bars,
      seriesByPlugin: {},
      overlays: [],
      theme: "dark",
      showVolume: true,
    });
    await flushVelaReady();

    expect(mountedVela!.presentNativeIndicators()).toContain("volume");

    const externalChanges: boolean[] = [];
    const unsub = velaAdapter.onShowVolumeChanged((visible) => {
      externalChanges.push(visible);
    });
    const volHandle = mountedVela!
      .indicators()
      .find((h) => h.nativeType === "volume");
    expect(volHandle).toBeDefined();
    volHandle!.remove();
    expect(externalChanges).toEqual([false]);
    unsub();

    // Fallback SVG mode
    const fallbackContainer = document.createElement("div");
    document.body.appendChild(fallbackContainer);
    const fallbackAdapter = new ChartSurfaceAdapter(
      fallbackContainer,
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        bars,
        seriesByPlugin: {},
        overlays: [],
        theme: "dark",
        showVolume: true,
      },
      { canMountVela: () => false },
    );
    cleanupTargets.push({ adapter: fallbackAdapter, container: fallbackContainer });

    const svgOn = fallbackContainer.querySelector('[data-testid="chart-price-svg"]');
    expect(svgOn?.getAttribute("data-show-volume")).toBe("true");
    const volGroup = svgOn?.querySelector('[data-testid="chart-volume-bars"]');
    expect(volGroup).not.toBeNull();
    expect(volGroup?.querySelectorAll("rect").length).toBe(3);

    fallbackAdapter.update({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      bars,
      seriesByPlugin: {},
      overlays: [],
      theme: "dark",
      showVolume: false,
    });

    const svgOff = fallbackContainer.querySelector('[data-testid="chart-price-svg"]');
    expect(svgOff?.getAttribute("data-show-volume")).toBe("false");
    expect(svgOff?.querySelector('[data-testid="chart-volume-bars"]')).toBeNull();
  });
});
