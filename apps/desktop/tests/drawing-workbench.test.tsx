// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
} from "@luxalgo/vela";
import { sidePanels, widgetAttachments, type WidgetContext } from "@luxalgo/vela/plugin";
import type { VelaWorkspaceOptions, WorkspaceEventMap } from "@luxalgo/vela/workspace";
import {
  assertDecimalStr,
  type BarRecord,
  type ChartOverlay,
  type CoreEvent,
  type Instrument,
  type Timeframe,
} from "@talaria/types";
import { unregisterTalariaNativeIndicators } from "../src/chart/vela-core-projections.js";
import type { VelaWorkspaceCellLike } from "../src/chart/vela-cell-bridge.js";
import { App } from "../src/renderer/App.js";
import type { VelaWorkspaceLike } from "../src/renderer/components/VelaWorkbenchHost.js";
import type { ChartStateResponse, TalariaGatewayClient } from "../src/renderer/lib/gateway-client.js";
import { GatewayHttpError } from "../src/renderer/lib/gateway-client.js";

function makeBars(instrumentId = "BINANCE:BTC-USDT-PERP", timeframe: Timeframe = "1h"): BarRecord[] {
  const baseTs = 1_700_000_000_000;
  const stepMs = timeframe === "15m" ? 900_000 : 3_600_000;
  return Array.from({ length: 10 }, (_, idx) => ({
    instrumentId,
    timeframe,
    tsEvent: baseTs + idx * stepMs,
    tsAvailable: baseTs + (idx + 1) * stepMs,
    open: assertDecimalStr(String(67000 + idx * 20)),
    high: assertDecimalStr(String(67040 + idx * 20)),
    low: assertDecimalStr(String(66980 + idx * 20)),
    close: assertDecimalStr(String(67010 + idx * 20)),
    volume: assertDecimalStr("10"),
    isClosed: true,
  }));
}

function toOhlcv(bars: readonly BarRecord[]): OHLCV[] {
  return bars.map((b) => ({
    time: b.tsEvent,
    open: Number(b.open),
    high: Number(b.high),
    low: Number(b.low),
    close: Number(b.close),
    volume: Number(b.volume),
  }));
}

interface HeadlessCellHarness {
  readonly cell: VelaWorkspaceCellLike;
  readonly emitIntent: (intent: DrawingIntent) => void;
  readonly getSyncedDrawings: () => SerializedDrawing[];
}

function createHeadlessCell(
  id: string,
  initialSymbol: string,
  initialTimeframe: string,
  bars: OHLCV[],
): HeadlessCellHarness {
  let intentCb: ((intent: DrawingIntent) => void) | null = null;
  let syncedDrawings: SerializedDrawing[] = [];
  const mountedModels = new Map<string, IndicatorModel>();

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
    name: `drawing-wb-${id}`,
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
      mountedModels.set(handle.id, {
        ...prev,
        ...(patch.kind === "value" && patch.lines ? { lines: patch.lines } : {}),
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
    getVisibleRange: () => ({
      from: bars[0]?.time ?? 1_700_000_000_000,
      to: bars[bars.length - 1]?.time ?? 1_700_036_000_000,
    }),
    setVisibleRange: vi.fn(),
    onViewportChange: () => () => {},
    setTimelineMarks: vi.fn(),
    userDrawingsPort: port,
  };

  const dataFeed: MarketDataFeed = {
    load: async () => bars.map((b) => ({ ...b })),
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
      void chart.setMarket({ symbol: sym });
    },
    setTimeframe(tf: string) {
      void chart.setMarket({ timeframe: tf });
    },
  };

  return {
    cell,
    emitIntent: (intent) => intentCb?.(intent),
    getSyncedDrawings: () => syncedDrawings,
  };
}

function createWorkspaceHarness(cellsList: HeadlessCellHarness[]) {
  const wsListeners = new Map<keyof WorkspaceEventMap, Set<(payload: unknown) => void>>();
  const replayListeners = new Map<string, Set<(payload?: unknown) => void>>();

  const createWorkspace = vi.fn(
    (container: HTMLElement, options: VelaWorkspaceOptions): VelaWorkspaceLike => {
      const root = document.createElement("div");
      root.className = "vela-workspace";
      const panelsHost = document.createElement("div");
      const stripsHost = document.createElement("div");
      root.append(panelsHost, stripsHost);
      container.appendChild(root);

      const activeCell = cellsList[0]!.cell;
      const ctx: WidgetContext = {
        chart: activeCell.chart as unknown as WidgetContext["chart"],
        symbol: options.symbol ?? "BINANCE:BTC-USDT-PERP",
        timeframe: options.timeframe ?? "60",
        priceStyle: "candles",
        setSymbol: vi.fn(),
        setTimeframe: vi.fn(),
        setPriceStyle: vi.fn(),
        openSymbolSearch: vi.fn(),
        togglePanel: vi.fn(),
        dockStrip: (el) => {
          stripsHost.appendChild(el);
          const undock = (() => el.remove()) as ReturnType<WidgetContext["dockStrip"]>;
          undock.cover = vi.fn();
          return undock;
        },
        dockEdge: () => () => {},
        host: root,
        i18n: {
          locale: options.locale ?? "en",
          direction: "ltr",
          t: (m) => (typeof m === "string" ? m : m.defaultMessage),
          format: {} as WidgetContext["i18n"]["format"],
        } as WidgetContext["i18n"],
        toast: vi.fn(),
        addIndicator: vi.fn(),
        addNativeIndicator: vi.fn(),
        stateChanged: vi.fn(),
        topbar: { isVisible: () => true, setVisible: vi.fn() },
        panels: { list: () => [], openId: () => null, isMaximized: () => false, onDidChange: () => () => {} },
        sidebar: { enabled: true, setBadge: vi.fn(), refresh: vi.fn(), isVisible: () => true, setVisible: vi.fn() },
        fullscreen: { isOn: () => false, set: vi.fn(), onDidChange: () => () => {} },
      };

      const disposers: Array<() => void> = [];
      for (const panel of sidePanels()) {
        if (!panel.id.startsWith("talaria.")) continue;
        const body = document.createElement("div");
        panelsHost.appendChild(body);
        const handle = panel.mount(ctx, body, {
          slot: document.createElement("div"),
          setTitle: vi.fn(),
          maximized: false,
          setMaximized: vi.fn(),
          close: vi.fn(),
        });
        if (handle?.destroy) disposers.push(() => handle.destroy?.());
      }
      for (const att of widgetAttachments()) {
        if (!att.id.startsWith("talaria.")) continue;
        disposers.push(att.mount(ctx));
      }

      return {
        root,
        replay: {
          state: { active: false, playing: false, cursorTime: null, remaining: 0, nextTime: null, intervalMs: 1000 },
          bounds: null,
          on: vi.fn((event: string, cb: (payload?: unknown) => void) => {
            let set = replayListeners.get(event);
            if (!set) {
              set = new Set();
              replayListeners.set(event, set);
            }
            set.add(cb);
            return () => set.delete(cb);
          }),
        } as unknown as VelaWorkspaceLike["replay"],
        cells: () => cellsList.map((h) => h.cell) as unknown as ReturnType<VelaWorkspaceLike["cells"]>,
        active: activeCell as unknown as VelaWorkspaceLike["active"],
        chart: activeCell.chart as unknown as VelaWorkspaceLike["chart"],
        setTheme: vi.fn(),
        setLocale: vi.fn(),
        setLayout: vi.fn(),
        on: ((event: keyof WorkspaceEventMap, cb: (payload: unknown) => void) => {
          let set = wsListeners.get(event);
          if (!set) {
            set = new Set();
            wsListeners.set(event, set);
          }
          set.add(cb);
          return () => set.delete(cb);
        }) as unknown as VelaWorkspaceLike["on"],
        toast: vi.fn(),
        destroy: vi.fn(() => {
          for (const d of disposers) d();
          for (const h of cellsList) h.cell.chart.destroy();
        }),
      };
    },
  );

  return { createWorkspace };
}

function makeMockGateway(options?: { readonly unpersistedDet?: boolean }): {
  client: TalariaGatewayClient;
  calls: { upsertOverlay: ReturnType<typeof vi.fn>; editOverlayAsHuman: ReturnType<typeof vi.fn> };
  getPersistedOverlays: () => ChartOverlay[];
  emitEvent: (event: CoreEvent) => void;
} {
  const bars = makeBars("BINANCE:BTC-USDT-PERP", "1h");
  const instruments: Instrument[] = [
    {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      venue: "binance",
      symbol: "BTCUSDT",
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

  const projectedDet: ChartOverlay = {
    overlayId: "det-projected-unpersisted",
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: "1h",
    kind: "key_level",
    source: "DETERMINISTIC",
    title: "Projected Unpersisted Level",
    pluginId: "structure.swing-key-level",
    geometry: {
      kind: "key_level",
      price: assertDecimalStr("67100"),
      startTs: bars[0]!.tsEvent,
    },
    lineage: [],
    createdTs: bars[0]!.tsEvent,
    updatedTs: bars[0]!.tsEvent,
    active: true,
  };

  let persisted: ChartOverlay[] = options?.unpersistedDet ? [] : [projectedDet];
  const eventListeners = new Set<(event: CoreEvent) => void>();

  const calls = {
    upsertOverlay: vi.fn(),
    editOverlayAsHuman: vi.fn(),
  };

  const client: TalariaGatewayClient = {
    getConnectionInfo: () => ({
      baseUrl: "http://127.0.0.1:4999",
      wsUrl: "ws://127.0.0.1:4999/ws/events",
      humanToken: "h-tok",
    }),
    listVenues: async () => [
      {
        venue: "binance",
        displayName: "Binance",
        shortName: "Binance",
        category: "crypto",
        supportedContractTypes: ["perpetual", "spot"],
        status: "ACTIVE",
      },
    ],
    discoverVenueInstruments: async () => instruments,
    selectVenueInstrument: async () => instruments[0]!,
    listInstruments: async () => instruments,
    queryBars: async (instrumentId, timeframe) => ({
      instrument: instruments.find((i) => i.instrumentId === instrumentId) ?? instruments[0]!,
      timeframe,
      cutoffTs: bars[bars.length - 1]!.tsAvailable,
      bars,
      derivatives: [],
    }),
    computeChartState: async (instrumentId, timeframe): Promise<ChartStateResponse> => ({
      instrumentId,
      timeframe,
      cutoffTs: bars[bars.length - 1]!.tsAvailable,
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [projectedDet],
      signals: [],
      activePlugins: [],
    }),
    listPlugins: async () => [],
    setPluginConfig: async (pluginId, input) => ({
      pluginId,
      enabled: input.enabled,
      params: input.params,
      updatedTs: Date.now(),
    }),
    listOverlays: async (instrumentId, timeframe, filter) =>
      persisted.filter(
        (o) =>
          o.instrumentId === instrumentId &&
          (o.timeframe === undefined || o.timeframe === timeframe) &&
          (filter?.includeInactive ? true : o.active),
      ),
    upsertOverlay: async (overlay) => {
      calls.upsertOverlay(overlay);
      persisted = [...persisted.filter((o) => o.overlayId !== overlay.overlayId), overlay];
      return overlay;
    },
    editOverlayAsHuman: async (overlayId, patch) => {
      calls.editOverlayAsHuman(overlayId, patch);
      const existing = persisted.find((o) => o.overlayId === overlayId);
      if (!existing) {
        throw new GatewayHttpError(404, "NOT_FOUND", `Overlay not found: ${overlayId}`);
      }
      const next: ChartOverlay = {
        ...existing,
        overlayId: existing.source === "HUMAN" ? existing.overlayId : `ov-human-${overlayId}`,
        source: "HUMAN",
        title: patch.title ?? existing.title,
        geometry: patch.geometry ?? existing.geometry,
        lineage:
          existing.source === "HUMAN"
            ? existing.lineage
            : [
                ...existing.lineage,
                {
                  parentOverlayId: existing.overlayId,
                  rootOverlayId: existing.overlayId,
                  previousSource: existing.source,
                  editedBy: "human",
                  editedTs: Date.now(),
                },
              ],
        updatedTs: Date.now(),
        active: true,
      };
      persisted = persisted.map((o) =>
        o.overlayId === overlayId && existing.source !== "HUMAN" ? { ...o, active: false } : o,
      );
      persisted = [...persisted.filter((o) => o.overlayId !== next.overlayId), next];
      return next;
    },
    listDrafts: async () => [],
    reviewDraft: async () => {
      throw new Error("not used");
    },
    listAlertRules: async () => [],
    upsertAlertRule: async (r) => r,
    disableAlertRule: async () => {
      throw new Error("not used");
    },
    listAlertTriggers: async () => [],
    getSnapshot: async () => null,
    listAuditRecords: async () => [],
    getSystemState: async () => ({ mode: "ANALYSIS_ONLY", tsUtc: Date.now() }),
    triggerLatchingStop: async () => ({ mode: "LATCHED_STOP" }),
    releaseLatchingStop: async () => ({ mode: "ANALYSIS_ONLY" }),
    subscribeEvents: (onEvent: (e: CoreEvent) => void, onStatus) => {
      eventListeners.add(onEvent);
      onStatus?.("connected");
      return () => {
        eventListeners.delete(onEvent);
      };
    },
  };

  return {
    client,
    calls,
    getPersistedOverlays: () => persisted,
    emitEvent: (event) => {
      for (const listener of eventListeners) {
        listener(event);
      }
    },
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

describe("VelaWorkspace DrawingBridge & overlay preservation", () => {
  afterEach(() => {
    cleanup();
    unregisterTalariaNativeIndicators();
    window.localStorage.clear();
  });

  it("blocks protected DETERMINISTIC overlay delete with toast notice and keeps form inputs unaffected by drawing shortcuts", async () => {
    const bars = makeBars("BINANCE:BTC-USDT-PERP", "1h");
    const c1 = createHeadlessCell("c1", "BINANCE:BTC-USDT-PERP", "60", toOhlcv(bars));
    await c1.cell.chart.ready();
    const ws = createWorkspaceHarness([c1]);
    const { client } = makeMockGateway();

    render(
      <App
        gatewayClient={client}
        initialLocale="en"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    await waitFor(() => {
      expect(c1.getSyncedDrawings().length).toBe(1);
    });

    // Attempting to delete DETERMINISTIC drawing restores it and shows App drawing-notice-toast
    const detDoc = c1.cell.chart.drawings.all()[0]!;
    await act(async () => {
      c1.emitIntent({ kind: "delete", ids: [detDoc.id] });
    });

    await waitFor(() => {
      expect(screen.getByTestId("drawing-notice-toast")).toBeTruthy();
      expect(c1.getSyncedDrawings().length).toBe(1);
    });

    // Focused input inside docked AlertsAuditPanel Portal is not intercepted by drawing shortcuts
    fireEvent.click(screen.getByTestId("vela-alerts-dock-toggle"));
    const alertNameInput = await screen.findByLabelText("Alert name");
    alertNameInput.focus();

    const deleteEvent = new KeyboardEvent("keydown", {
      key: "Delete",
      bubbles: true,
      cancelable: true,
    });
    alertNameInput.dispatchEvent(deleteEvent);
    expect(deleteEvent.defaultPrevented).toBe(false);

    const undoEvent = new KeyboardEvent("keydown", {
      key: "z",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    alertNameInput.dispatchEvent(undoEvent);
    expect(undoEvent.defaultPrevented).toBe(false);
  });

  it("preserves unpersisted DETERMINISTIC projection overlays when adding a HUMAN drawing and replaces superseded parent on edit", async () => {
    const bars = makeBars("BINANCE:BTC-USDT-PERP", "1h");
    const c1 = createHeadlessCell("c1", "BINANCE:BTC-USDT-PERP", "60", toOhlcv(bars));
    await c1.cell.chart.ready();
    const ws = createWorkspaceHarness([c1]);
    const { client, calls, getPersistedOverlays } = makeMockGateway({ unpersistedDet: true });

    render(
      <App
        gatewayClient={client}
        initialLocale="en"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    await waitFor(() => {
      expect(c1.getSyncedDrawings()).toHaveLength(1);
      expect(c1.getSyncedDrawings()[0]?.anchors[0]?.price).toBe(67100);
    });

    // Draw a new HUMAN horizontal line via Vela canvas intent -> persisted & unpersisted DETERMINISTIC stays visible
    await act(async () => {
      c1.emitIntent({
        kind: "create",
        doc: {
          id: "tmp-human-1",
          type: "hline",
          paneId: "price",
          anchors: [{ time: bars[0]!.tsEvent, price: 67250.5 }],
          style: { lineColor: "#f59e0b", lineWidth: 2, lineStyle: "solid" },
          locked: false,
          visible: true,
          zIndex: 0,
          createdAt: bars[0]!.tsEvent,
        },
      });
    });

    await waitFor(() => {
      expect(calls.upsertOverlay).toHaveBeenCalledTimes(1);
      expect(c1.getSyncedDrawings()).toHaveLength(2);
    });

    // Editing the unpersisted DETERMINISTIC drawing promotes it to HUMAN with lineage & supersedes parent
    const detDrawing = c1.cell.chart.drawings.all().find((d) => d.anchors[0]?.price === 67100)!;
    await act(async () => {
      c1.emitIntent({
        kind: "edit",
        doc: {
          ...detDrawing,
          anchors: [{ time: bars[0]!.tsEvent, price: 67120 }],
        },
      });
    });

    await waitFor(() => {
      const humanPromoted = getPersistedOverlays().find((o) => o.lineage.length > 0);
      expect(humanPromoted).toBeDefined();
      expect(humanPromoted!.source).toBe("HUMAN");
      expect(humanPromoted!.lineage[0]?.parentOverlayId).toBe("det-projected-unpersisted");
      expect(c1.getSyncedDrawings().some((d) => d.anchors[0]?.price === 67120)).toBe(true);
      expect(c1.getSyncedDrawings().some((d) => d.anchors[0]?.price === 67100)).toBe(false);
    });
  });

  it("syncs overlays across BTC 1h + BTC 15m cells (not ETH 1h) and propagates external overlay.updated deactivation", async () => {
    const bars1h = makeBars("BINANCE:BTC-USDT-PERP", "1h");
    const bars15m = makeBars("BINANCE:BTC-USDT-PERP", "15m");
    const barsEth = makeBars("BINANCE:ETH-USDT-PERP", "1h").map((b) => ({
      ...b,
      open: assertDecimalStr("3000"),
      high: assertDecimalStr("3020"),
      low: assertDecimalStr("2990"),
      close: assertDecimalStr("3010"),
    }));

    const c1 = createHeadlessCell("c1", "BINANCE:BTC-USDT-PERP", "60", toOhlcv(bars1h));
    const c2 = createHeadlessCell("c2", "BINANCE:BTC-USDT-PERP", "15", toOhlcv(bars15m));
    const c3 = createHeadlessCell("c3", "BINANCE:ETH-USDT-PERP", "60", toOhlcv(barsEth));
    await Promise.all([c1.cell.chart.ready(), c2.cell.chart.ready(), c3.cell.chart.ready()]);
    const ws = createWorkspaceHarness([c1, c2, c3]);

    const instruments: Instrument[] = [
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        venue: "binance",
        symbol: "BTCUSDT",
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
        instrumentId: "BINANCE:ETH-USDT-PERP",
        venue: "binance",
        symbol: "ETHUSDT",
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

    const initialBtcTrendline: ChartOverlay = {
      overlayId: "ov-human-btc-tl",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      kind: "trendline",
      source: "HUMAN",
      title: "BTC Trendline",
      geometry: {
        kind: "trendline",
        start: { ts: bars1h[1]!.tsEvent, price: assertDecimalStr("67020") },
        end: { ts: bars1h[7]!.tsEvent, price: assertDecimalStr("67120") },
      },
      lineage: [],
      createdTs: bars1h[0]!.tsEvent,
      updatedTs: bars1h[0]!.tsEvent,
      active: true,
    };

    let persistedOverlays: ChartOverlay[] = [initialBtcTrendline];
    const base = makeMockGateway();
    const multiClient: TalariaGatewayClient = {
      ...base.client,
      discoverVenueInstruments: async () => instruments,
      selectVenueInstrument: async (_venue, id) =>
        instruments.find((i) => i.instrumentId === id) ?? instruments[0]!,
      listInstruments: async () => instruments,
      queryBars: async (instrumentId, timeframe) => ({
        instrument: instruments.find((i) => i.instrumentId === instrumentId) ?? instruments[0]!,
        timeframe,
        cutoffTs: Date.now(),
        bars:
          instrumentId === "BINANCE:ETH-USDT-PERP"
            ? barsEth
            : timeframe === "15m"
              ? bars15m
              : bars1h,
        derivatives: [],
      }),
      computeChartState: async (instrumentId, timeframe): Promise<ChartStateResponse> => ({
        instrumentId,
        timeframe,
        cutoffTs: Date.now(),
        seriesByPlugin: {},
        seriesMetaByPlugin: {},
        overlays: [],
        signals: [],
        activePlugins: [],
      }),
      listOverlays: async (instrumentId, timeframe, filter) =>
        persistedOverlays.filter(
          (o) =>
            o.instrumentId === instrumentId &&
            (o.timeframe === undefined || o.timeframe === timeframe) &&
            (filter?.includeInactive ? true : o.active),
        ),
      upsertOverlay: async (overlay) => {
        persistedOverlays = [
          ...persistedOverlays.filter((o) => o.overlayId !== overlay.overlayId),
          overlay,
        ];
        return overlay;
      },
    };

    render(
      <App
        gatewayClient={multiClient}
        initialLocale="en"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    await waitFor(() => {
      expect(c1.getSyncedDrawings()).toHaveLength(1);
      expect(c2.getSyncedDrawings()).toHaveLength(1);
      expect(c3.getSyncedDrawings()).toHaveLength(0);
    });

    // External deactivation (overlay.updated active=false) removes overlay from both BTC 1h and BTC 15m immediately
    persistedOverlays = persistedOverlays.map((o) =>
      o.overlayId === "ov-human-btc-tl" ? { ...o, active: false } : o,
    );
    await act(async () => {
      base.emitEvent({
        type: "overlay.updated",
        tsUtc: Date.now(),
        overlay: { ...initialBtcTrendline, active: false },
      });
    });

    await waitFor(() => {
      expect(c1.getSyncedDrawings()).toHaveLength(0);
      expect(c2.getSyncedDrawings()).toHaveLength(0);
      expect(c3.getSyncedDrawings()).toHaveLength(0);
    });
  });
});
