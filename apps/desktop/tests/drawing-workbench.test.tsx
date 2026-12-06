// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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

  it("renders only the 5 persistent drawing tools plus select, measure, eraser, magnet, undo, and redo in both zh-CN and en", async () => {
    const { client } = makeMockGateway();
    render(<App gatewayClient={client} initialLocale="zh-CN" />);

    const toolbar = await screen.findByTestId("drawing-toolbar");
    const buttons = toolbar.querySelectorAll("button");
    expect(buttons).toHaveLength(11);

    expect(screen.getByTestId("drawing-tool-select").getAttribute("aria-label")).toContain("选择");
    expect(screen.getByTestId("drawing-tool-hline").getAttribute("aria-label")).toContain("水平线");
    expect(screen.getByTestId("drawing-tool-trendline").getAttribute("aria-label")).toContain("趋势线");
    expect(screen.getByTestId("drawing-tool-box").getAttribute("aria-label")).toContain("矩形");
    expect(screen.getByTestId("drawing-tool-parallelchannel").getAttribute("aria-label")).toContain("平行通道");
    expect(screen.getByTestId("drawing-tool-text").getAttribute("aria-label")).toContain("文字");
    expect(screen.getByTestId("drawing-tool-measure").getAttribute("aria-label")).toContain("测距");
    expect(screen.getByTestId("drawing-tool-eraser").getAttribute("aria-label")).toContain("橡皮擦");
    expect(screen.getByTestId("drawing-tool-magnet").getAttribute("aria-label")).toContain("磁吸");
    expect(screen.getByTestId("drawing-tool-undo").getAttribute("aria-label")).toContain("撤销");
    expect(screen.getByTestId("drawing-tool-redo").getAttribute("aria-label")).toContain("重做");

    fireEvent.click(screen.getByTestId("locale-toggle"));
    await waitFor(() => {
      expect(screen.getByTestId("drawing-tool-hline").getAttribute("aria-label")).toContain(
        "Horizontal Line",
      );
    });
    expect(screen.getByTestId("drawing-tool-parallelchannel").getAttribute("aria-label")).toContain(
      "Parallel Channel",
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
});
