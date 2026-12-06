// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  assertDecimalStr,
  type BarRecord,
  type ChartOverlay,
  type CoreEvent,
  type Instrument,
  type Timeframe,
} from "@talaria/types";
import { App } from "../src/renderer/App.js";
import type { ChartStateResponse, TalariaGatewayClient } from "../src/renderer/lib/gateway-client.js";
import { GatewayHttpError } from "../src/renderer/lib/gateway-client.js";

function makeBars(): BarRecord[] {
  const baseTs = 1_700_000_000_000;
  return Array.from({ length: 10 }, (_, idx) => ({
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: "1m" as Timeframe,
    tsEvent: baseTs + idx * 60_000,
    tsAvailable: baseTs + (idx + 1) * 60_000,
    open: assertDecimalStr(String(67000 + idx * 20)),
    high: assertDecimalStr(String(67040 + idx * 20)),
    low: assertDecimalStr(String(66980 + idx * 20)),
    close: assertDecimalStr(String(67010 + idx * 20)),
    volume: assertDecimalStr("10"),
    isClosed: true,
  }));
}

function makeMockGateway(options?: { readonly unpersistedDet?: boolean }): {
  client: TalariaGatewayClient;
  calls: { upsertOverlay: ReturnType<typeof vi.fn>; editOverlayAsHuman: ReturnType<typeof vi.fn> };
  getPersistedOverlays: () => ChartOverlay[];
} {
  const bars = makeBars();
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

  // Unpersisted deterministic projection (not returned by listOverlays unless persisted)
  const projectedDet: ChartOverlay = {
    overlayId: "det-projected-unpersisted",
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: "1m",
    kind: "key_level",
    source: "DETERMINISTIC",
    title: "Projected Unpersisted Level",
    pluginId: "structure.key-levels",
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

  let persisted: ChartOverlay[] = options?.unpersistedDet
    ? []
    : [projectedDet];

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
    queryBars: async () => ({
      instrument: instruments[0]!,
      timeframe: "1m",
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
    listOverlays: async (_instrumentId, _timeframe, filter) =>
      persisted.filter((o) => (filter?.includeInactive ? true : o.active)),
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
    subscribeEvents: (_onEvent: (e: CoreEvent) => void, onStatus) => {
      onStatus?.("connected");
      return () => {};
    },
  };

  return { client, calls, getPersistedOverlays: () => persisted };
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

describe("DrawingToolbar & unpersisted deterministic overlay preservation", () => {
  afterEach(() => {
    cleanup();
    window.localStorage.clear();
  });

  it("renders 7 grouped drawing tool slots with flyout menus plus select, measure, eraser, magnet, stay, undo, and redo in both zh-CN and en", async () => {
    const { client } = makeMockGateway();
    render(<App gatewayClient={client} initialLocale="zh-CN" />);

    const toolbar = await screen.findByTestId("drawing-toolbar");
    const buttons = toolbar.querySelectorAll("button");
    // 1 select + 7*(1 tool + 1 caret) + 6 controls (measure, eraser, magnet, stay, undo, redo) = 21
    expect(buttons).toHaveLength(21);

    expect(screen.getByTestId("drawing-tool-select").getAttribute("aria-label")).toContain("选择");
    expect(screen.getByTestId("drawing-tool-hline").getAttribute("aria-label")).toContain("水平线");
    expect(screen.getByTestId("drawing-tool-trendline").getAttribute("aria-label")).toContain("趋势线");
    expect(screen.getByTestId("drawing-tool-parallelchannel").getAttribute("aria-label")).toContain("平行通道");
    expect(screen.getByTestId("drawing-tool-fibretracement").getAttribute("aria-label")).toContain("斐波那契回撤");
    expect(screen.getByTestId("drawing-tool-box").getAttribute("aria-label")).toContain("矩形");
    expect(screen.getByTestId("drawing-tool-position").getAttribute("aria-label")).toContain("多/空仓位");
    expect(screen.getByTestId("drawing-tool-text").getAttribute("aria-label")).toContain("文字");
    expect(screen.getByTestId("drawing-tool-measure").getAttribute("aria-label")).toContain("测距");
    expect(screen.getByTestId("drawing-tool-eraser").getAttribute("aria-label")).toContain("橡皮擦");
    expect(screen.getByTestId("drawing-tool-magnet").getAttribute("aria-label")).toContain("磁吸");
    expect(screen.getByTestId("drawing-tool-stay").getAttribute("aria-label")).toContain("连续画线");
    expect(screen.getByTestId("drawing-tool-undo").getAttribute("aria-label")).toContain("撤销");
    expect(screen.getByTestId("drawing-tool-redo").getAttribute("aria-label")).toContain("重做");

    // Open Fibonacci flyout, pick Trend-Based Fib Extension, verify group updates to last-used tool and flyout closes
    fireEvent.click(screen.getByTestId("drawing-group-flyout-fibonacci"));
    const fibFlyout = await screen.findByTestId("drawing-flyout-fibonacci");
    expect(within(fibFlyout).getByTestId("drawing-flyout-tool-fibextensiontrend").textContent).toContain(
      "趋势斐波那契扩展",
    );
    fireEvent.click(within(fibFlyout).getByTestId("drawing-flyout-tool-fibextensiontrend"));
    await waitFor(() => {
      expect(screen.queryByTestId("drawing-flyout-fibonacci")).toBeNull();
    });
    expect(screen.getByTestId("drawing-tool-fibextensiontrend").getAttribute("aria-label")).toContain(
      "趋势斐波那契扩展",
    );

    // Open Levels flyout and pick Horizontal Ray; verify Escape closes an open flyout
    fireEvent.click(screen.getByTestId("drawing-group-flyout-levels"));
    const levelsFlyout = await screen.findByTestId("drawing-flyout-levels");
    expect(within(levelsFlyout).getByTestId("drawing-flyout-tool-hray")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("drawing-flyout-levels")).toBeNull();
    });

    // Open Forecast flyout and verify outside mousedown closes it, then pick Date & Price Range
    fireEvent.click(screen.getByTestId("drawing-group-flyout-forecast"));
    expect(await screen.findByTestId("drawing-flyout-forecast")).toBeTruthy();
    fireEvent.mouseDown(document.body);
    await waitFor(() => {
      expect(screen.queryByTestId("drawing-flyout-forecast")).toBeNull();
    });

    fireEvent.click(screen.getByTestId("drawing-group-flyout-forecast"));
    fireEvent.click(screen.getByTestId("drawing-flyout-tool-datepricerange"));
    expect(screen.getByTestId("drawing-tool-datepricerange").getAttribute("aria-label")).toContain(
      "时空尺",
    );

    fireEvent.click(screen.getByTestId("locale-toggle"));
    await waitFor(() => {
      expect(screen.getByTestId("drawing-tool-hline").getAttribute("aria-label")).toContain(
        "Horizontal Line",
      );
    });
    expect(screen.getByTestId("drawing-tool-parallelchannel").getAttribute("aria-label")).toContain(
      "Parallel Channel",
    );
    expect(screen.getByTestId("drawing-tool-fibextensiontrend").getAttribute("aria-label")).toContain(
      "Trend-Based Fib Extension",
    );
    expect(screen.getByTestId("drawing-tool-datepricerange").getAttribute("aria-label")).toContain(
      "Date & Price Range",
    );
    expect(screen.getByTestId("drawing-tool-stay").getAttribute("aria-label")).toContain(
      "Stay in Drawing Mode",
    );
    expect(screen.getByTestId("drawing-tool-eraser").getAttribute("aria-label")).toContain("Eraser");
    expect(screen.getByTestId("drawing-tool-undo").getAttribute("aria-label")).toContain("Undo");
    expect(screen.getByTestId("drawing-tool-redo").getAttribute("aria-label")).toContain("Redo");
  });

  it("does not trigger Delete or Ctrl+Z drawing shortcuts when a form input is focused", async () => {
    const { client } = makeMockGateway();
    render(<App gatewayClient={client} initialLocale="en" />);

    fireEvent.click(await screen.findByTestId("right-rail-overlays"));
    const titleInput = await screen.findByLabelText("Key level title");
    titleInput.focus();

    const deleteEvent = new KeyboardEvent("keydown", {
      key: "Delete",
      bubbles: true,
      cancelable: true,
    });
    titleInput.dispatchEvent(deleteEvent);
    expect(deleteEvent.defaultPrevented).toBe(false);

    const undoEvent = new KeyboardEvent("keydown", {
      key: "z",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    titleInput.dispatchEvent(undoEvent);
    expect(undoEvent.defaultPrevented).toBe(false);
    expect(screen.queryByTestId("drawing-notice-toast")).toBeNull();
  });

  it("preserves unpersisted DETERMINISTIC projection overlays after adding a new overlay and replaces superseded parent on edit", async () => {
    const { client, calls } = makeMockGateway({ unpersistedDet: true });
    render(<App gatewayClient={client} initialLocale="en" />);

    // Open Overlays dockable panel and confirm the unpersisted projected overlay is shown
    fireEvent.click(await screen.findByTestId("right-rail-overlays"));
    await waitFor(() => {
      expect(screen.getByText("Projected Unpersisted Level")).toBeTruthy();
    });

    // Add a new HUMAN key level -> unpersisted DETERMINISTIC projection must NOT disappear
    fireEvent.change(screen.getByLabelText("Key level title"), {
      target: { value: "Manual Pivot" },
    });
    fireEvent.change(screen.getByLabelText("Key level price"), {
      target: { value: "67250.5" },
    });
    fireEvent.click(screen.getByRole("button", { name: /add human level/i }));

    await waitFor(() => {
      expect(calls.upsertOverlay).toHaveBeenCalledTimes(1);
      expect(screen.getByText("Manual Pivot")).toBeTruthy();
    });
    // Critical regression check: projected deterministic overlay stays visible!
    expect(screen.getByText("Projected Unpersisted Level")).toBeTruthy();

    // Edit the unpersisted DETERMINISTIC overlay -> falls back cleanly to HUMAN version with lineage, and original parent is hidden
    const editBtn = screen.getByRole("button", { name: /edit as human/i });
    fireEvent.click(editBtn);
    await waitFor(() => {
      expect(screen.getByText(/lineage:/i)).toBeTruthy();
      expect(screen.queryByText("Projected Unpersisted Level")).toBeNull();
    });
  });

  it("syncs overlays across BTC 1h + BTC 15m (not ETH 1h), links chart <-> panel selection, and preserves selection across filters", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });
    const bars1h = makeBars();
    const bars15m: BarRecord[] = bars1h.map((b, idx) => ({
      ...b,
      timeframe: "15m",
      tsEvent: 1_700_000_000_000 + idx * 900_000,
      tsAvailable: 1_700_000_000_000 + (idx + 1) * 900_000,
    }));
    const barsEth: BarRecord[] = bars1h.map((b) => ({
      ...b,
      instrumentId: "BINANCE:ETH-USDT-PERP",
      open: assertDecimalStr("3000"),
      high: assertDecimalStr("3020"),
      low: assertDecimalStr("2990"),
      close: assertDecimalStr("3010"),
    }));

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
    const eventListeners = new Set<(event: CoreEvent) => void>();

    const multiClient: TalariaGatewayClient = {
      ...makeMockGateway().client,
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
      subscribeEvents: (onEvent, onStatus) => {
        eventListeners.add(onEvent);
        onStatus?.("connected");
        return () => {
          eventListeners.delete(onEvent);
        };
      },
    };

    render(<App gatewayClient={multiClient} initialLocale="en" />);

    await waitFor(() => {
      expect(screen.getByTestId("chart-grid-cell-pane-0")).toBeTruthy();
    });

    // Open pane-1: BTC 15m
    fireEvent.click(screen.getByTestId("add-chart-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("market-row-BINANCE:BTC-USDT-PERP")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("market-row-BINANCE:BTC-USDT-PERP"));
    await waitFor(() => {
      expect(screen.getByTestId("chart-grid-cell-pane-1")).toBeTruthy();
    });
    fireEvent.click(
      within(screen.getByTestId("chart-grid-cell-pane-1")).getByRole("button", { name: "15m" }),
    );

    // Open pane-2: ETH 1h
    fireEvent.click(screen.getByTestId("add-chart-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("market-row-BINANCE:ETH-USDT-PERP")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("market-row-BINANCE:ETH-USDT-PERP"));
    await waitFor(() => {
      expect(screen.getByTestId("chart-grid-cell-pane-2")).toBeTruthy();
    });

    // Focus back to pane-0 (BTC 1h) and open Overlays side panel
    fireEvent.mouseDown(screen.getByTestId("chart-grid-cell-pane-0"));
    fireEvent.click(screen.getByTestId("right-rail-overlays"));

    await waitFor(() => {
      expect(screen.getByTestId("overlay-row-ov-human-btc-tl")).toBeTruthy();
      expect(
        screen
          .getByTestId("chart-grid-cell-pane-0")
          .querySelector('[data-overlay-id="ov-human-btc-tl"]'),
      ).toBeTruthy();
      expect(
        screen
          .getByTestId("chart-grid-cell-pane-1")
          .querySelector('[data-overlay-id="ov-human-btc-tl"]'),
      ).toBeTruthy();
      expect(
        screen
          .getByTestId("chart-grid-cell-pane-2")
          .querySelector('[data-overlay-id="ov-human-btc-tl"]'),
      ).toBeNull();
    });

    // Add a new HUMAN key level from panel -> both BTC 1h and BTC 15m sync immediately; ETH 1h stays clean
    fireEvent.change(screen.getByLabelText("Key level title"), {
      target: { value: "BTC Synced Level" },
    });
    fireEvent.change(screen.getByLabelText("Key level price"), {
      target: { value: "67150" },
    });
    fireEvent.click(screen.getByRole("button", { name: /add human level/i }));

    await waitFor(() => {
      const added = persistedOverlays.find((o) => o.title === "BTC Synced Level");
      expect(added).toBeTruthy();
      expect(
        screen
          .getByTestId("chart-grid-cell-pane-0")
          .querySelector(`[data-overlay-id="${added!.overlayId}"]`),
      ).toBeTruthy();
      expect(
        screen
          .getByTestId("chart-grid-cell-pane-1")
          .querySelector(`[data-overlay-id="${added!.overlayId}"]`),
      ).toBeTruthy();
      expect(
        screen
          .getByTestId("chart-grid-cell-pane-2")
          .querySelector(`[data-overlay-id="${added!.overlayId}"]`),
      ).toBeNull();
    });

    // Panel click selects row AND marks chart overlay selected on both BTC panes
    fireEvent.click(screen.getByTestId("overlay-row-ov-human-btc-tl"));
    await waitFor(() => {
      expect(
        screen.getByTestId("overlay-row-ov-human-btc-tl").getAttribute("data-selected"),
      ).toBe("true");
      expect(
        screen
          .getByTestId("chart-grid-cell-pane-0")
          .querySelector('[data-overlay-id="ov-human-btc-tl"]')
          ?.getAttribute("data-selected"),
      ).toBe("true");
      expect(
        screen
          .getByTestId("chart-grid-cell-pane-1")
          .querySelector('[data-overlay-id="ov-human-btc-tl"]')
          ?.getAttribute("data-selected"),
      ).toBe("true");
    });

    // Chart click on the second overlay highlights its row in the Overlays panel
    const addedLevel = persistedOverlays.find((o) => o.title === "BTC Synced Level")!;
    const addedLineEl = screen
      .getByTestId("chart-grid-cell-pane-0")
      .querySelector(`[data-overlay-id="${addedLevel.overlayId}"]`)!;
    fireEvent.click(addedLineEl);
    await waitFor(() => {
      expect(
        screen.getByTestId(`overlay-row-${addedLevel.overlayId}`).getAttribute("data-selected"),
      ).toBe("true");
      expect(
        screen.getByTestId("overlay-row-ov-human-btc-tl").getAttribute("data-selected"),
      ).toBe("false");
    });

    // Toggle Trendline filter off -> hides BTC trendline; toggle back on -> restores it AND preserves selection
    fireEvent.click(screen.getByTestId("overlay-row-ov-human-btc-tl"));
    await waitFor(() => {
      expect(
        screen.getByTestId("overlay-row-ov-human-btc-tl").getAttribute("data-selected"),
      ).toBe("true");
    });

    const overlaysPanel = screen.getByTestId("panel-plugins-overlays");
    const trendlineChip = within(overlaysPanel).getByRole("button", { name: /^trendline$/i });
    fireEvent.click(trendlineChip);
    await waitFor(() => {
      expect(screen.queryByTestId("overlay-row-ov-human-btc-tl")).toBeNull();
      expect(
        screen
          .getByTestId("chart-grid-cell-pane-0")
          .querySelector('[data-overlay-id="ov-human-btc-tl"]'),
      ).toBeNull();
    });

    fireEvent.click(trendlineChip);
    await waitFor(() => {
      expect(
        screen.getByTestId("overlay-row-ov-human-btc-tl").getAttribute("data-selected"),
      ).toBe("true");
      expect(
        screen
          .getByTestId("chart-grid-cell-pane-0")
          .querySelector('[data-overlay-id="ov-human-btc-tl"]')
          ?.getAttribute("data-selected"),
      ).toBe("true");
    });

    // External deactivation (overlay.updated active=false) removes overlay from both BTC 1h and BTC 15m immediately
    persistedOverlays = persistedOverlays.map((o) =>
      o.overlayId === "ov-human-btc-tl" ? { ...o, active: false } : o,
    );
    for (const listener of eventListeners) {
      listener({
        type: "overlay.updated",
        tsUtc: Date.now(),
        overlay: { ...initialBtcTrendline, active: false },
      });
    }
    await waitFor(() => {
      expect(
        screen
          .getByTestId("chart-grid-cell-pane-0")
          .querySelector('[data-overlay-id="ov-human-btc-tl"]'),
      ).toBeNull();
      expect(
        screen
          .getByTestId("chart-grid-cell-pane-1")
          .querySelector('[data-overlay-id="ov-human-btc-tl"]'),
      ).toBeNull();
    });
  });
});
