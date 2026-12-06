// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Vela,
  type DrawingIntent,
  type IChartRenderer,
  type IDrawingsRendererPort,
  type MarketDataFeed,
  type OHLCV,
  type SerializedDrawing,
  type VisibleRange,
} from "@luxalgo/vela";
import { assertDecimalStr, type ChartOverlay } from "@talaria/types";
import { DrawingBridge } from "../src/chart/drawing-bridge.js";

function createInteractiveSpyVela(): {
  chart: Vela;
  emitIntent: (intent: DrawingIntent) => void;
  getSyncedDrawings: () => SerializedDrawing[];
  getToolbarTool: () => string | null;
} {
  let intentCb: ((intent: DrawingIntent) => void) | null = null;
  let syncedDrawings: SerializedDrawing[] = [];
  let activeTool: string | null = null;

  const port: IDrawingsRendererPort = {
    setToolbar: vi.fn(),
    showToolbar: vi.fn(),
    setActiveTool: (type) => {
      activeTool = type;
    },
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

  let visibleRange: VisibleRange = { from: 1_700_000_000_000, to: 1_700_000_300_000 };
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
    name: "interactive-spy",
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
    mountIndicator: (model) => ({ id: model.id }),
    updateIndicator: vi.fn(),
    removeIndicator: vi.fn(),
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
    userDrawingsPort: port,
  };

  const bars: OHLCV[] = [
    { time: 1_700_000_000_000, open: 50000, high: 50100, low: 49900, close: 50050, volume: 10 },
    { time: 1_700_000_060_000, open: 50050, high: 50200, low: 50000, close: 50150, volume: 12 },
  ];
  const dataFeed: MarketDataFeed = {
    load: async () => bars,
    subscribe: () => () => {},
    destroy: () => {},
  };

  const container = document.createElement("div");
  const chart = new Vela(
    container,
    { symbol: "BINANCE:BTC-USDT-PERP", timeframe: "1m", bars: 2, drawings: { toolbar: false, clearOnSymbolChange: true } },
    { dataFeed, renderer },
  );

  return {
    chart,
    emitIntent: (intent) => {
      if (!intentCb) throw new Error("onDrawingIntent not subscribed");
      intentCb(intent);
    },
    getSyncedDrawings: () => syncedDrawings,
    getToolbarTool: () => activeTool,
  };
}

describe("DrawingBridge", () => {
  const bridges: DrawingBridge[] = [];
  const charts: Vela[] = [];

  afterEach(() => {
    while (bridges.length > 0) bridges.pop()!.detach();
    while (charts.length > 0) charts.pop()!.destroy();
  });

  it("creates quantized HUMAN overlays from Vela drawing:created without echo loops", () => {
    const { chart, emitIntent } = createInteractiveSpyVela();
    charts.push(chart);

    const onCreateOverlay = vi.fn();
    const bridge = new DrawingBridge(
      { instrumentId: "BINANCE:BTC-USDT-PERP", priceTick: "0.5", priceScale: 1 },
      { onCreateOverlay },
      () => "ov-human-fixed-1",
    );
    bridges.push(bridge);
    bridge.attach(chart, { instrumentId: "BINANCE:BTC-USDT-PERP", priceTick: "0.5", priceScale: 1 });
    bridge.syncOverlays([], { instrumentId: "BINANCE:BTC-USDT-PERP", priceTick: "0.5", priceScale: 1 });

    emitIntent({
      kind: "create",
      doc: {
        id: "tmp",
        type: "trendline",
        paneId: "price",
        anchors: [
          { time: 1_700_000_000_000.4, price: 50012.34 },
          { time: 1_700_000_060_000.6, price: 50188.76 },
        ],
        style: { lineColor: "#ffffff", lineWidth: 1, lineStyle: "solid" },
        locked: false,
        visible: true,
        zIndex: 0,
        createdAt: 1_700_000_060_000,
      },
    });

    expect(onCreateOverlay).toHaveBeenCalledTimes(1);
    expect(onCreateOverlay).toHaveBeenCalledWith({
      overlayId: "ov-human-fixed-1",
      kind: "trendline",
      title: "Trendline 50012.5 → 50189",
      geometry: {
        kind: "trendline",
        start: { ts: 1_700_000_000_000, price: "50012.5" },
        end: { ts: 1_700_000_060_001, price: "50189" },
      },
    });

    // Re-syncing the persisted overlay back into the bridge is an idempotent no-op
    const savedOverlay: ChartOverlay = {
      overlayId: "ov-human-fixed-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      kind: "trendline",
      source: "HUMAN",
      title: "Trendline 50012.5 → 50189",
      geometry: {
        kind: "trendline",
        start: { ts: 1_700_000_000_000, price: assertDecimalStr("50012.5") },
        end: { ts: 1_700_000_060_001, price: assertDecimalStr("50189") },
      },
      lineage: [],
      createdTs: 1_700_000_060_000,
      updatedTs: 1_700_000_060_000,
      active: true,
    };
    bridge.syncOverlays([savedOverlay], {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      priceTick: "0.5",
      priceScale: 1,
    });
    expect(chart.drawings.all()).toHaveLength(1);
    expect(onCreateOverlay).toHaveBeenCalledTimes(1);
  });

  it("rebinds DETERMINISTIC drawing to HUMAN lineage version in place with HUMAN style and no flicker", async () => {
    const { chart, emitIntent } = createInteractiveSpyVela();
    charts.push(chart);

    const detOverlay: ChartOverlay = {
      overlayId: "det-lvl-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      kind: "key_level",
      source: "DETERMINISTIC",
      title: "Det Support",
      pluginId: "structure.key-levels",
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("50000"),
        startTs: 1_700_000_000_000,
      },
      lineage: [],
      createdTs: 1_700_000_000_000,
      updatedTs: 1_700_000_000_000,
      active: true,
    };

    const humanVersion: ChartOverlay = {
      ...detOverlay,
      overlayId: "ov-human-det-lvl-1",
      source: "HUMAN",
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("50080"),
        startTs: 1_700_000_000_000,
      },
      lineage: [
        {
          parentOverlayId: "det-lvl-1",
          rootOverlayId: "det-lvl-1",
          previousSource: "DETERMINISTIC",
          editedBy: "human",
          editedTs: 1_700_000_120_000,
        },
      ],
      updatedTs: 1_700_000_120_000,
    };

    const onEditOverlayGeometry = vi.fn(async () => humanVersion);
    const bridge = new DrawingBridge(
      { instrumentId: "BINANCE:BTC-USDT-PERP", priceTick: "0.1", priceScale: 1 },
      { onEditOverlayGeometry },
    );
    bridges.push(bridge);
    bridge.attach(chart, { instrumentId: "BINANCE:BTC-USDT-PERP", priceTick: "0.1", priceScale: 1 });
    bridge.syncOverlays([detOverlay], {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      priceTick: "0.1",
      priceScale: 1,
    });

    const initialDrawing = chart.drawings.all()[0]!;
    expect(initialDrawing.style.lineStyle).toBe("dashed");
    const originalDrawingId = initialDrawing.id;

    emitIntent({
      kind: "edit",
      doc: {
        ...initialDrawing,
        anchors: [{ time: 1_700_000_000_000, price: 50080.02 }],
      },
    });

    expect(onEditOverlayGeometry).toHaveBeenCalledTimes(1);
    await Promise.resolve();

    // Syncing the new HUMAN overlay keeps the exact same Vela drawing ID and switches style to solid HUMAN
    bridge.syncOverlays([humanVersion], {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      priceTick: "0.1",
      priceScale: 1,
    });
    const updatedDrawings = chart.drawings.all();
    expect(updatedDrawings).toHaveLength(1);
    expect(updatedDrawings[0]!.id).toBe(originalDrawingId);
    expect(updatedDrawings[0]!.style.lineStyle).toBe("solid");
    expect(updatedDrawings[0]!.style.lineColor).toBe("#f59e0b");
    expect(bridge.getOverlayIdForDrawing(originalDrawingId)).toBe("ov-human-det-lvl-1");
  });

  it("clears previous symbol drawings immediately on instrument change and waits for non-empty text", () => {
    const { chart, emitIntent } = createInteractiveSpyVela();
    charts.push(chart);

    const onCreateOverlay = vi.fn();
    const bridge = new DrawingBridge(
      { instrumentId: "BINANCE:BTC-USDT-PERP", priceTick: "0.1", priceScale: 1 },
      { onCreateOverlay },
      () => "ov-text-1",
    );
    bridges.push(bridge);
    bridge.attach(chart, { instrumentId: "BINANCE:BTC-USDT-PERP", priceTick: "0.1", priceScale: 1 });
    bridge.syncOverlays([], { instrumentId: "BINANCE:BTC-USDT-PERP", priceTick: "0.1", priceScale: 1 });

    // 1. Place empty text annotation -> should NOT trigger onCreateOverlay yet
    emitIntent({
      kind: "create",
      doc: {
        id: "tmp-text",
        type: "text",
        paneId: "price",
        anchors: [{ time: 1_700_000_000_000, price: 50020 }],
        style: { lineColor: "#fff", lineWidth: 1, lineStyle: "solid" },
        text: { value: "", size: "small", hAlign: "left", vAlign: "top" },
        locked: false,
        visible: true,
        zIndex: 0,
        createdAt: 1_700_000_000_000,
      },
    });
    expect(onCreateOverlay).not.toHaveBeenCalled();

    // 2. User finishes typing -> triggers create once
    const createdTextDrawing = chart.drawings.all()[0]!;
    emitIntent({
      kind: "edit",
      doc: {
        ...createdTextDrawing,
        text: { ...createdTextDrawing.text!, value: "Sweep low" },
      },
    });
    expect(onCreateOverlay).toHaveBeenCalledTimes(1);
    expect(onCreateOverlay).toHaveBeenCalledWith({
      overlayId: "ov-text-1",
      kind: "annotation",
      title: "Sweep low",
      geometry: {
        kind: "annotation",
        anchor: { ts: 1_700_000_000_000, price: "50020" },
        text: "Sweep low",
      },
    });

    // 3. Switch symbol -> drawings cleared immediately
    bridge.onInstrumentChanged("BINANCE:ETH-USDT-PERP");
    expect(chart.drawings.all()).toHaveLength(0);
  });
});
