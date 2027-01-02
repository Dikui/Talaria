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
} from "@talaria/vela";
import { assertDecimalStr, type ChartOverlay } from "@talaria/types";
import { DrawingBridge } from "../src/chart/drawing-bridge.js";

interface InteractiveSpyVela {
  chart: Vela;
  emitIntent: (intent: DrawingIntent) => void;
  getSyncedDrawings: () => SerializedDrawing[];
  getToolbarTool: () => string | null;
  getLastSelectedIds: () => string[];
}

function createInteractiveSpyVela(): InteractiveSpyVela {
  let intentCb: ((intent: DrawingIntent) => void) | null = null;
  let syncedDrawings: SerializedDrawing[] = [];
  let activeTool: string | null = null;
  let lastSelectedIds: string[] = [];

  const port: IDrawingsRendererPort = {
    setToolbar: vi.fn(),
    showToolbar: vi.fn(),
    setActiveTool: (type) => {
      activeTool = type;
    },
    syncDrawings: (docs) => {
      syncedDrawings = docs.map((d) => ({ ...d, anchors: d.anchors.map((a) => ({ ...a })) }));
    },
    setSelection: (ids) => {
      lastSelectedIds = [...ids];
    },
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
    getLastSelectedIds: () => lastSelectedIds,
  };
}

describe("DrawingBridge", () => {
  const bridges: DrawingBridge[] = [];
  const charts: Vela[] = [];

  afterEach(() => {
    while (bridges.length > 0) bridges.pop()!.detach();
    while (charts.length > 0) charts.pop()!.destroy();
  });

  it("creates quantized HUMAN overlays from Vela drawing:created without echo loops", async () => {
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

    await bridge.getPendingMutations();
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
    await bridge.getPendingMutations();
    expect(onCreateOverlay).toHaveBeenCalledTimes(1);
  });

  it("rebinds SCRIPT drawing to HUMAN lineage version in place with HUMAN style and no flicker", async () => {
    const { chart, emitIntent } = createInteractiveSpyVela();
    charts.push(chart);

    const detOverlay: ChartOverlay = {
      overlayId: "det-lvl-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      kind: "key_level",
      source: "SCRIPT",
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
          previousSource: "SCRIPT",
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

    await bridge.getPendingMutations();
    expect(onEditOverlayGeometry).toHaveBeenCalledTimes(1);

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
    expect(updatedDrawings[0]!.style.lineColor).toBe("#14b8a6");
    expect(bridge.getOverlayIdForDrawing(originalDrawingId)).toBe("ov-human-det-lvl-1");
  });

  it("clears previous symbol drawings immediately on instrument change and waits for non-empty text", async () => {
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
    await bridge.getPendingMutations();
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

  it("deactivates HUMAN and AI drawings on delete while blocking SCRIPT deletes without calling backend", async () => {
    const { chart, emitIntent } = createInteractiveSpyVela();
    charts.push(chart);

    const humanOv: ChartOverlay = {
      overlayId: "ov-human-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      kind: "key_level",
      source: "HUMAN",
      title: "Human Level",
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("50100"),
        startTs: 1_700_000_000_000,
      },
      lineage: [],
      createdTs: 1_700_000_000_000,
      updatedTs: 1_700_000_000_000,
      active: true,
    };
    const agentOv: ChartOverlay = {
      ...humanOv,
      overlayId: "ov-agent-1",
      source: "AI",
      title: "AI Level",
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("50200"),
        startTs: 1_700_000_000_000,
      },
    };
    const detOv: ChartOverlay = {
      ...humanOv,
      overlayId: "ov-det-1",
      source: "SCRIPT",
      pluginId: "structure.key-levels",
      title: "Script Level",
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("50000"),
        startTs: 1_700_000_000_000,
      },
    };

    const onDeactivateOverlay = vi.fn();
    const onProtectedDeleteBlocked = vi.fn();
    const bridge = new DrawingBridge(
      { instrumentId: "BINANCE:BTC-USDT-PERP", priceTick: "0.1", priceScale: 1 },
      { onDeactivateOverlay, onProtectedDeleteBlocked },
    );
    bridges.push(bridge);
    bridge.attach(chart, { instrumentId: "BINANCE:BTC-USDT-PERP", priceTick: "0.1", priceScale: 1 });
    bridge.syncOverlays([humanOv, agentOv, detOv], {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      priceTick: "0.1",
      priceScale: 1,
    });

    // 1. Selecting SCRIPT drawing and calling tryDeleteSelected is blocked with 0 backend calls
    bridge.selectOverlay("ov-det-1");
    expect(bridge.tryDeleteSelected()).toBe(true);
    await bridge.getPendingMutations();
    expect(onProtectedDeleteBlocked).toHaveBeenCalledTimes(1);
    expect(onDeactivateOverlay).not.toHaveBeenCalled();
    expect(chart.drawings.all()).toHaveLength(3);

    // 2. Removing SCRIPT drawing via Vela eraser/trash intent is also blocked & restored
    const detDrawingId = bridge.getDrawingIdForOverlay("ov-det-1")!;
    emitIntent({ kind: "delete", ids: [detDrawingId] });
    await bridge.getPendingMutations();
    expect(onProtectedDeleteBlocked).toHaveBeenCalledTimes(2);
    expect(onDeactivateOverlay).not.toHaveBeenCalled();
    expect(chart.drawings.all()).toHaveLength(3);

    // 3. Deleting HUMAN and AGENT drawings calls onDeactivateOverlay
    bridge.selectOverlay("ov-human-1");
    expect(bridge.tryDeleteSelected()).toBe(true);
    const agentDrawingId = bridge.getDrawingIdForOverlay("ov-agent-1")!;
    emitIntent({ kind: "delete", ids: [agentDrawingId] });
    await bridge.getPendingMutations();

    expect(onDeactivateOverlay).toHaveBeenCalledTimes(2);
    expect(onDeactivateOverlay).toHaveBeenNthCalledWith(1, "ov-human-1");
    expect(onDeactivateOverlay).toHaveBeenNthCalledWith(2, "ov-agent-1");
    expect(chart.drawings.all()).toHaveLength(1);
  });

  it("syncs create, edit, and delete across undo and redo sequentially to backend", async () => {
    const { chart, emitIntent } = createInteractiveSpyVela();
    charts.push(chart);

    const onCreateOverlay = vi.fn();
    const onEditOverlayGeometry = vi.fn();
    const onDeactivateOverlay = vi.fn();
    const onRestoreOverlay = vi.fn();

    const bridge = new DrawingBridge(
      { instrumentId: "BINANCE:BTC-USDT-PERP", priceTick: "0.1", priceScale: 1 },
      {
        onCreateOverlay,
        onEditOverlayGeometry,
        onDeactivateOverlay,
        onRestoreOverlay,
      },
      () => "ov-undo-1",
    );
    bridges.push(bridge);
    bridge.attach(chart, { instrumentId: "BINANCE:BTC-USDT-PERP", priceTick: "0.1", priceScale: 1 });
    bridge.syncOverlays([], { instrumentId: "BINANCE:BTC-USDT-PERP", priceTick: "0.1", priceScale: 1 });

    // Create at 50000
    emitIntent({
      kind: "create",
      doc: {
        id: "tmp",
        type: "hline",
        paneId: "price",
        anchors: [{ time: 1_700_000_000_000, price: 50000 }],
        style: { lineColor: "#f59e0b", lineWidth: 2, lineStyle: "solid" },
        locked: false,
        visible: true,
        zIndex: 0,
        createdAt: 1_700_000_000_000,
      },
    });
    await bridge.getPendingMutations();
    await bridge.getPendingMutations();
    expect(onCreateOverlay).toHaveBeenCalledTimes(1);

    // Edit to 50500
    const created = chart.drawings.all()[0]!;
    emitIntent({
      kind: "edit",
      doc: { ...created, anchors: [{ time: 1_700_000_000_000, price: 50500 }] },
    });
    await bridge.getPendingMutations();
    expect(onEditOverlayGeometry).toHaveBeenCalledTimes(1);

    // Undo edit -> reverts to 50000 in Vela and calls onEditOverlayGeometry(50000)
    bridge.undo();
    await bridge.getPendingMutations();
    expect(onEditOverlayGeometry).toHaveBeenCalledTimes(2);
    expect(onEditOverlayGeometry).toHaveBeenLastCalledWith(
      "ov-undo-1",
      { kind: "key_level", price: "50000", startTs: 1_700_000_000_000 },
      undefined,
    );

    // Undo create -> removes drawing in Vela and calls onDeactivateOverlay("ov-undo-1")
    bridge.undo();
    await bridge.getPendingMutations();
    expect(onDeactivateOverlay).toHaveBeenCalledTimes(1);
    expect(onDeactivateOverlay).toHaveBeenCalledWith("ov-undo-1");
    expect(chart.drawings.all()).toHaveLength(0);

    // Redo create -> restores drawing in Vela and calls onRestoreOverlay
    bridge.redo();
    await bridge.getPendingMutations();
    expect(onRestoreOverlay).toHaveBeenCalledTimes(1);
    expect(onRestoreOverlay.mock.calls[0]![0]).toMatchObject({
      overlayId: "ov-undo-1",
      active: true,
      geometry: { kind: "key_level", price: "50000", startTs: 1_700_000_000_000 },
    });

    // Redo edit -> updates to 50500 again
    bridge.redo();
    await bridge.getPendingMutations();
    expect(onEditOverlayGeometry).toHaveBeenCalledTimes(3);
    expect(onEditOverlayGeometry).toHaveBeenLastCalledWith(
      "ov-undo-1",
      { kind: "key_level", price: "50500", startTs: 1_700_000_000_000 },
      undefined,
    );
  });

  it("does not promote untouched SCRIPT open-ended zones during undo/redo of other drawings", async () => {
    const { chart, emitIntent } = createInteractiveSpyVela();
    charts.push(chart);

    const openEndedDetZone: ChartOverlay = {
      overlayId: "det-zone-open",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      kind: "zone",
      source: "SCRIPT",
      pluginId: "structure.fvg",
      title: "Open Bullish FVG",
      geometry: {
        kind: "zone",
        upperPrice: assertDecimalStr("50120"),
        lowerPrice: assertDecimalStr("50080"),
        startTs: 1_700_000_000_000,
      },
      lineage: [],
      createdTs: 1_700_000_000_000,
      updatedTs: 1_700_000_000_000,
      active: true,
    };

    const onCreateOverlay = vi.fn();
    const onEditOverlayGeometry = vi.fn();
    const onDeactivateOverlay = vi.fn();
    const ctx = {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      priceTick: "0.1",
      priceScale: 1,
      fallbackEndTs: 1_700_000_060_000,
    };

    const bridge = new DrawingBridge(
      ctx,
      { onCreateOverlay, onEditOverlayGeometry, onDeactivateOverlay },
      () => "ov-human-temp",
    );
    bridges.push(bridge);
    bridge.attach(chart, ctx);
    bridge.syncOverlays([openEndedDetZone], ctx);

    emitIntent({
      kind: "create",
      doc: {
        id: "tmp",
        type: "hline",
        paneId: "price",
        anchors: [{ time: 1_700_000_000_000, price: 50000 }],
        style: { lineColor: "#f59e0b", lineWidth: 2, lineStyle: "solid" },
        locked: false,
        visible: true,
        zIndex: 0,
        createdAt: 1_700_000_000_000,
      },
    });
    await bridge.getPendingMutations();
    expect(onCreateOverlay).toHaveBeenCalledTimes(1);

    // A new bar changes the projected edge in both the live drawing and the undo snapshot.
    bridge.syncFallbackEndTs(1_700_000_120_000);
    bridge.undo();
    await bridge.getPendingMutations();

    expect(onEditOverlayGeometry).not.toHaveBeenCalled();
    expect(onDeactivateOverlay).toHaveBeenCalledTimes(1);
    expect(onDeactivateOverlay).toHaveBeenCalledWith("ov-human-temp");
    expect(chart.drawings.all()).toHaveLength(1);
    expect(chart.drawings.all()[0]!.style.lineStyle).toBe("dashed");
    expect(chart.drawings.all()[0]!.anchors[1]!.time).toBe(1_700_000_120_000);

    bridge.syncFallbackEndTs(1_700_000_180_000);
    bridge.redo();
    await bridge.getPendingMutations();
    expect(chart.drawings.all()).toHaveLength(2);
    expect(chart.drawings.all()[0]!.anchors[1]!.time).toBe(1_700_000_180_000);
    expect(onEditOverlayGeometry).not.toHaveBeenCalled();
  });

  it("supports bidirectional selection sync and restores selection after filter hide/re-enable", () => {
    const { chart, emitIntent, getLastSelectedIds } = createInteractiveSpyVela();
    charts.push(chart);

    const ov1: ChartOverlay = {
      overlayId: "ov-human-tl-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      kind: "trendline",
      source: "HUMAN",
      title: "Trendline A",
      geometry: {
        kind: "trendline",
        start: { ts: 1_700_000_000_000, price: assertDecimalStr("50010") },
        end: { ts: 1_700_000_060_000, price: assertDecimalStr("50120") },
      },
      lineage: [],
      createdTs: 1_700_000_000_000,
      updatedTs: 1_700_000_000_000,
      active: true,
    };

    const onSelectionChanged = vi.fn();
    const bridge = new DrawingBridge(
      { instrumentId: "BINANCE:BTC-USDT-PERP", priceTick: "0.1", priceScale: 1 },
      { onSelectionChanged },
    );
    bridges.push(bridge);
    bridge.attach(chart, { instrumentId: "BINANCE:BTC-USDT-PERP", priceTick: "0.1", priceScale: 1 });
    bridge.syncOverlays([ov1], {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      priceTick: "0.1",
      priceScale: 1,
    });

    const drawingId1 = bridge.getDrawingIdForOverlay("ov-human-tl-1")!;
    expect(drawingId1).toBeTruthy();

    // Chart click selects drawing -> emits overlayId without loop
    emitIntent({ kind: "select", ids: [drawingId1], additive: false });
    expect(onSelectionChanged).toHaveBeenCalledWith(["ov-human-tl-1"]);
    expect(getLastSelectedIds()).toEqual([drawingId1]);

    // Filter hides overlay -> removed from Vela without clearing desired selection callback
    onSelectionChanged.mockClear();
    bridge.syncOverlays([], {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      priceTick: "0.1",
      priceScale: 1,
    });
    expect(chart.drawings.all()).toHaveLength(0);
    expect(onSelectionChanged).not.toHaveBeenCalled();

    // Filter re-enabled -> overlay restored AND Vela selection restored to new drawing ID
    bridge.syncOverlays([ov1], {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      priceTick: "0.1",
      priceScale: 1,
    });
    const restoredDrawingId = bridge.getDrawingIdForOverlay("ov-human-tl-1")!;
    expect(restoredDrawingId).toBeTruthy();
    expect(getLastSelectedIds()).toEqual([restoredDrawingId]);

    // Programmatic selection from panel syncs to chart without echoing back
    onSelectionChanged.mockClear();
    bridge.syncSelection(["ov-human-tl-1"]);
    expect(getLastSelectedIds()).toEqual([restoredDrawingId]);
    expect(onSelectionChanged).not.toHaveBeenCalled();
  });

  it("preserves redoStack and single-step HUMAN styling when stale syncOverlays arrives during async undo/redo", async () => {
    const { chart, emitIntent } = createInteractiveSpyVela();
    charts.push(chart);

    const ctx = {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      priceTick: "0.1",
      priceScale: 1,
    };
    let serverOverlays: ChartOverlay[] = [];

    const onCreateOverlay = vi.fn(async (input) => {
      await Promise.resolve();
      const created: ChartOverlay = {
        overlayId: input.overlayId,
        instrumentId: ctx.instrumentId,
        kind: input.kind,
        source: "HUMAN",
        title: input.title,
        geometry: input.geometry,
        lineage: [],
        createdTs: 1_700_000_060_000,
        updatedTs: 1_700_000_060_000,
        active: true,
      };
      serverOverlays = [created];
      return created;
    });
    const onDeactivateOverlay = vi.fn(async (overlayId: string) => {
      await Promise.resolve();
      serverOverlays = serverOverlays.filter((ov) => ov.overlayId !== overlayId);
      return null;
    });
    const onRestoreOverlay = vi.fn(async (ov: ChartOverlay) => {
      await Promise.resolve();
      const restored = { ...ov, active: true };
      serverOverlays = [restored];
      return restored;
    });

    const bridge = new DrawingBridge(
      ctx,
      { onCreateOverlay, onDeactivateOverlay, onRestoreOverlay },
      () => "ov-human-redo-1",
    );
    bridges.push(bridge);
    bridge.attach(chart, ctx);
    bridge.syncOverlays(serverOverlays, ctx);

    // Simulate React re-rendering ChartPane immediately on toolbar updates with whatever serverOverlays currently holds
    let syncingToolbar = false;
    const unsubToolbar = bridge.subscribeToolbarState(() => {
      if (syncingToolbar) return;
      syncingToolbar = true;
      try {
        bridge.syncOverlays(serverOverlays, ctx);
      } finally {
        syncingToolbar = false;
      }
    });

    // 1. Create hline with non-HUMAN default doc style (Vela tool defaults seed HUMAN amber style in 1 step)
    emitIntent({
      kind: "create",
      doc: {
        id: "tmp-hline",
        type: "hline",
        paneId: "price",
        anchors: [{ time: 1_700_000_000_000, price: 50000 }],
        style: { lineColor: "#3b82f6", lineWidth: 2, lineStyle: "solid" },
        locked: false,
        visible: true,
        zIndex: 0,
        createdAt: 1_700_000_000_000,
      },
    });
    expect(chart.drawings.all()[0]?.style.lineColor).toBe("#7c93b0");
    await bridge.getPendingMutations();
    bridge.syncOverlays(serverOverlays, ctx);
    expect(bridge.getToolbarState().canUndo).toBe(true);
    expect(bridge.getToolbarState().canRedo).toBe(false);

    // 2. Undo create -> stale serverOverlays still has [created] during notifyToolbarListeners -> must NOT wipe redoStack!
    bridge.undo();
    expect(bridge.getToolbarState().canRedo).toBe(true);
    await bridge.getPendingMutations();
    bridge.syncOverlays(serverOverlays, ctx);
    expect(chart.drawings.all()).toHaveLength(0);
    expect(bridge.getToolbarState().canRedo).toBe(true);
    expect(bridge.getToolbarState().canUndo).toBe(false);

    // 3. Redo create in ONE step -> restores neutral style & calls onRestoreOverlay
    bridge.redo();
    expect(chart.drawings.all()).toHaveLength(1);
    expect(chart.drawings.all()[0]?.style.lineColor).toBe("#7c93b0");
    expect(bridge.getToolbarState().canRedo).toBe(false);
    expect(bridge.getToolbarState().canUndo).toBe(true);
    await bridge.getPendingMutations();
    bridge.syncOverlays(serverOverlays, ctx);
    expect(onRestoreOverlay).toHaveBeenCalledTimes(1);
    expect(bridge.getToolbarState().canRedo).toBe(false);
    expect(bridge.getToolbarState().canUndo).toBe(true);

    // 4. Delete -> Undo -> Redo (stale overlays during async restore must NOT delete drawing or wipe redoStack)
    bridge.selectOverlay("ov-human-redo-1");
    expect(bridge.tryDeleteSelected()).toBe(true);
    await bridge.getPendingMutations();
    bridge.syncOverlays(serverOverlays, ctx);
    expect(chart.drawings.all()).toHaveLength(0);

    bridge.undo();
    expect(chart.drawings.all()).toHaveLength(1);
    expect(bridge.getToolbarState().canRedo).toBe(true);
    await bridge.getPendingMutations();
    bridge.syncOverlays(serverOverlays, ctx);
    expect(chart.drawings.all()).toHaveLength(1);
    expect(bridge.getToolbarState().canRedo).toBe(true);

    bridge.redo();
    expect(chart.drawings.all()).toHaveLength(0);
    await bridge.getPendingMutations();
    bridge.syncOverlays(serverOverlays, ctx);
    expect(chart.drawings.all()).toHaveLength(0);
    expect(onDeactivateOverlay).toHaveBeenCalledTimes(3);

    unsubToolbar();
  });

  it("preserves native style and props for extended drawing tools (fibretracement, position) across create, edit, sync, and undo/redo", async () => {
    const { chart, emitIntent } = createInteractiveSpyVela();
    charts.push(chart);

    const ctx = {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      priceTick: "0.1",
      priceScale: 1,
    };
    let serverOverlays: ChartOverlay[] = [];

    const onCreateOverlay = vi.fn(async (input) => {
      const created: ChartOverlay = {
        overlayId: input.overlayId,
        instrumentId: ctx.instrumentId,
        kind: input.kind,
        source: "HUMAN",
        title: input.title,
        geometry: input.geometry,
        lineage: [],
        createdTs: 1_700_000_060_000,
        updatedTs: 1_700_000_060_000,
        active: true,
      };
      serverOverlays = [...serverOverlays, created];
      return created;
    });
    const onEditOverlayGeometry = vi.fn(async (overlayId: string, geometry, title?: string) => {
      serverOverlays = serverOverlays.map((ov) =>
        ov.overlayId === overlayId
          ? { ...ov, geometry, ...(title ? { title } : {}), updatedTs: 1_700_000_070_000 }
          : ov,
      );
      return serverOverlays.find((ov) => ov.overlayId === overlayId) ?? null;
    });
    const onDeactivateOverlay = vi.fn(async (overlayId: string) => {
      serverOverlays = serverOverlays.filter((ov) => ov.overlayId !== overlayId);
      return null;
    });
    const onRestoreOverlay = vi.fn(async (ov: ChartOverlay) => {
      const restored = { ...ov, active: true };
      serverOverlays = [...serverOverlays.filter((x) => x.overlayId !== ov.overlayId), restored];
      return restored;
    });

    const bridge = new DrawingBridge(
      ctx,
      { onCreateOverlay, onEditOverlayGeometry, onDeactivateOverlay, onRestoreOverlay },
      () => "ov-human-fib-1",
    );
    bridges.push(bridge);
    bridge.attach(chart, ctx);
    bridge.syncOverlays(serverOverlays, ctx);

    // Toggle stayMode via DrawingBridge and verify snapshot updates
    expect(bridge.getToolbarState().stayMode).toBe(false);
    bridge.toggleStayMode();
    expect(bridge.getToolbarState().stayMode).toBe(true);
    bridge.toggleStayMode();
    expect(bridge.getToolbarState().stayMode).toBe(false);

    // Create a fibretracement drawing with native color & props (must NOT be overwritten by #f59e0b)
    emitIntent({
      kind: "create",
      doc: {
        id: "tmp-fib",
        type: "fibretracement",
        paneId: "price",
        anchors: [
          { time: 1_700_000_000_000, price: 49900 },
          { time: 1_700_000_060_000, price: 50200 },
        ],
        style: { lineColor: "#2962ff", lineWidth: 1, lineStyle: "solid" },
        props: { reverse: false, showRatios: true },
        locked: false,
        visible: true,
        zIndex: 0,
        createdAt: 1_700_000_000_000,
      },
    });
    await bridge.getPendingMutations();

    expect(onCreateOverlay).toHaveBeenCalledTimes(1);
    expect(onCreateOverlay.mock.calls[0]?.[0]?.kind).toBe("drawing");
    expect(chart.drawings.all()[0]?.style.lineColor).toBe("#2962ff");
    expect(chart.drawings.all()[0]?.props).toMatchObject({ reverse: false, showRatios: true });

    // Edit via external syncOverlays (e.g. from another pane) -> updates props cleanly in Vela
    const updatedFromRemote: ChartOverlay = {
      ...serverOverlays[0]!,
      geometry: {
        kind: "drawing",
        drawingType: "fibretracement",
        anchors: [
          { ts: 1_700_000_000_000, price: assertDecimalStr("49900") },
          { ts: 1_700_000_060_000, price: assertDecimalStr("50300") },
        ],
        style: { lineColor: "#2962ff", lineWidth: 1, lineStyle: "solid" },
        props: { reverse: true, showRatios: true },
      },
    };
    serverOverlays = [updatedFromRemote];
    bridge.syncOverlays(serverOverlays, ctx);
    expect(chart.drawings.all()[0]?.anchors[1]?.price).toBe(50300);
    expect(chart.drawings.all()[0]?.props).toMatchObject({ reverse: true, showRatios: true });

    // Undo edit step first, then undo creation cleanly
    bridge.undo();
    await bridge.getPendingMutations();
    expect(chart.drawings.all()).toHaveLength(1);
    expect(chart.drawings.all()[0]?.anchors[1]?.price).toBe(50200);
    expect(chart.drawings.all()[0]?.props).toMatchObject({ reverse: false, showRatios: true });
    expect(onEditOverlayGeometry).toHaveBeenCalledTimes(1);

    bridge.undo();
    await bridge.getPendingMutations();
    expect(chart.drawings.all()).toHaveLength(0);
    expect(onDeactivateOverlay).toHaveBeenCalledWith("ov-human-fib-1");

    bridge.redo();
    await bridge.getPendingMutations();
    expect(chart.drawings.all()).toHaveLength(1);
    expect(chart.drawings.all()[0]?.style.lineColor).toBe("#2962ff");
    expect(onRestoreOverlay).toHaveBeenCalledTimes(1);
  });

  it("persists manual lineColor edits on semantic overlays into geometry.color", async () => {
    const { chart, emitIntent } = createInteractiveSpyVela();
    charts.push(chart);

    const existing: ChartOverlay = {
      overlayId: "ov-human-kl-color",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      kind: "key_level",
      source: "HUMAN",
      title: "Support Level",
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
    const onEditOverlayGeometry = vi.fn(async (_id, geometry) => ({
      ...existing,
      geometry,
      updatedTs: 1_700_000_060_000,
    }));

    const ctx = { instrumentId: "BINANCE:BTC-USDT-PERP", priceTick: "0.1", priceScale: 1 };
    const bridge = new DrawingBridge(ctx, { onEditOverlayGeometry });
    bridges.push(bridge);
    bridge.attach(chart, ctx);
    bridge.syncOverlays([existing], ctx);

    const drawing = chart.drawings.all()[0]!;
    expect(drawing.style.lineColor).toBe("#14b8a6");

    emitIntent({
      kind: "edit",
      doc: {
        ...drawing,
        style: { ...drawing.style, lineColor: "#f59e0b" },
      },
    });
    await bridge.getPendingMutations();

    expect(onEditOverlayGeometry).toHaveBeenCalledTimes(1);
    expect(onEditOverlayGeometry.mock.calls[0]?.[1]).toEqual({
      kind: "key_level",
      price: "50000",
      startTs: 1_700_000_000_000,
      color: "#f59e0b",
    });
  });
});
