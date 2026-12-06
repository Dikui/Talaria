// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { assertDecimalStr, type BarRecord, type CoreEvent, type Instrument } from "@talaria/types";
import { App } from "../src/renderer/App.js";
import {
  TOOLTIP_SHOW_DELAY_MS,
  WorkbenchTooltipLayer,
  computeTooltipPosition,
} from "../src/renderer/components/WorkbenchTooltipLayer.js";
import type { ChartStateResponse, TalariaGatewayClient } from "../src/renderer/lib/gateway-client.js";

function makeMinimalGateway(): TalariaGatewayClient {
  const baseTs = 1_700_000_000_000;
  const bars: BarRecord[] = Array.from({ length: 5 }, (_, idx) => ({
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: "1m",
    tsEvent: baseTs + idx * 60_000,
    tsAvailable: baseTs + (idx + 1) * 60_000,
    open: assertDecimalStr("67000"),
    high: assertDecimalStr("67050"),
    low: assertDecimalStr("66950"),
    close: assertDecimalStr("67020"),
    volume: assertDecimalStr("10"),
    isClosed: true,
  }));
  const instrument: Instrument = {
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
  };

  return {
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
    discoverVenueInstruments: async () => [instrument],
    selectVenueInstrument: async () => instrument,
    listInstruments: async () => [instrument],
    queryBars: async () => ({
      instrument,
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
      overlays: [],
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
    listOverlays: async () => [],
    upsertOverlay: async (overlay) => overlay,
    editOverlayAsHuman: async () => {
      throw new Error("not used");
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

describe("computeTooltipPosition", () => {
  const viewport = { width: 1000, height: 800 };
  const tooltip = { width: 120, height: 28 };

  it("places tooltips accurately for right, left, top, and bottom placements", () => {
    const anchor = { left: 400, top: 300, right: 440, bottom: 340, width: 40, height: 40 };

    expect(computeTooltipPosition(anchor, tooltip, "right", viewport)).toEqual({
      left: 448,
      top: 306,
      placement: "right",
    });
    expect(computeTooltipPosition(anchor, tooltip, "left", viewport)).toEqual({
      left: 272,
      top: 306,
      placement: "left",
    });
    expect(computeTooltipPosition(anchor, tooltip, "top", viewport)).toEqual({
      left: 360,
      top: 264,
      placement: "top",
    });
    expect(computeTooltipPosition(anchor, tooltip, "bottom", viewport)).toEqual({
      left: 360,
      top: 348,
      placement: "bottom",
    });
  });

  it("flips placement automatically when near viewport edges", () => {
    expect(
      computeTooltipPosition(
        { left: 400, top: 4, right: 440, bottom: 32, width: 40, height: 28 },
        tooltip,
        "top",
        viewport,
      ),
    ).toEqual({
      left: 360,
      top: 40,
      placement: "bottom",
    });

    expect(
      computeTooltipPosition(
        { left: 950, top: 300, right: 990, bottom: 340, width: 40, height: 40 },
        tooltip,
        "right",
        viewport,
      ),
    ).toEqual({
      left: 822,
      top: 306,
      placement: "left",
    });

    expect(
      computeTooltipPosition(
        { left: 10, top: 300, right: 40, bottom: 340, width: 30, height: 40 },
        tooltip,
        "left",
        viewport,
      ),
    ).toEqual({
      left: 48,
      top: 306,
      placement: "right",
    });

    expect(
      computeTooltipPosition(
        { left: 400, top: 760, right: 440, bottom: 792, width: 40, height: 32 },
        tooltip,
        "bottom",
        viewport,
      ),
    ).toEqual({
      left: 360,
      top: 724,
      placement: "top",
    });
  });

  it("clamps cross-axis coordinates inside viewport margins", () => {
    const nearTopLeft = { left: 2, top: 2, right: 26, bottom: 26, width: 24, height: 24 };
    const topPos = computeTooltipPosition(nearTopLeft, tooltip, "bottom", viewport);
    expect(topPos.left).toBe(8);
    expect(topPos.top).toBe(34);

    const nearBottomRight = {
      left: 970,
      top: 770,
      right: 996,
      bottom: 796,
      width: 26,
      height: 26,
    };
    const rightPos = computeTooltipPosition(nearBottomRight, tooltip, "top", viewport);
    expect(rightPos.left).toBe(872);
    expect(rightPos.top).toBe(734);
  });
});

describe("WorkbenchTooltipLayer", () => {
  const originalElementsFromPoint = document.elementsFromPoint;

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    if (originalElementsFromPoint) {
      document.elementsFromPoint = originalElementsFromPoint;
    } else {
      delete (document as { elementsFromPoint?: unknown }).elementsFromPoint;
    }
  });

  it("shows tooltip after hover delay, warm-switches immediately, and hides on click/Escape/leave", () => {
    vi.useFakeTimers();

    render(
      <div className="workbench-shell theme-dark">
        <div data-testid="toolbar">
          <button
            type="button"
            data-testid="icon-a"
            data-tooltip="趋势线"
            data-tooltip-placement="right"
          >
            A
          </button>
          <button
            type="button"
            data-testid="icon-b"
            data-tooltip="水平线"
            data-tooltip-placement="right"
          >
            B
          </button>
        </div>
        <div data-testid="outside">Canvas</div>
        <WorkbenchTooltipLayer />
      </div>,
    );

    const iconA = screen.getByTestId("icon-a");
    const iconB = screen.getByTestId("icon-b");
    const outside = screen.getByTestId("outside");

    fireEvent.mouseOver(iconA);
    expect(screen.queryByRole("tooltip")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(TOOLTIP_SHOW_DELAY_MS - 1);
    });
    expect(screen.queryByRole("tooltip")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    const tip = screen.getByRole("tooltip");
    expect(tip.textContent).toBe("趋势线");
    expect(tip.dataset.placement).toBe("right");

    // Warm-switch to sibling icon immediately (0ms delay)
    fireEvent.mouseOver(iconB);
    expect(screen.getByRole("tooltip").textContent).toBe("水平线");

    // Escape hides tooltip
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();

    // Pointerdown hides tooltip
    fireEvent.mouseOver(iconA);
    expect(screen.getByRole("tooltip").textContent).toBe("趋势线");
    fireEvent.pointerDown(iconA);
    expect(screen.queryByRole("tooltip")).toBeNull();

    // Leaving to non-tooltip element hides tooltip
    fireEvent.mouseOver(iconB);
    expect(screen.getByRole("tooltip").textContent).toBe("水平线");
    fireEvent.mouseOver(outside);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("shows tooltip when hovering disabled buttons via parent mousemove + elementsFromPoint", () => {
    vi.useFakeTimers();

    render(
      <div className="workbench-shell theme-dark">
        <nav data-testid="toolbar">
          <button
            type="button"
            disabled
            data-testid="disabled-undo"
            data-tooltip="撤销画线 (Ctrl/Cmd+Z)"
            data-tooltip-placement="right"
          >
            Undo
          </button>
        </nav>
        <WorkbenchTooltipLayer />
      </div>,
    );

    const toolbar = screen.getByTestId("toolbar");
    const disabledUndo = screen.getByTestId("disabled-undo");
    const mockElementsFromPoint = vi.fn(() => [disabledUndo, toolbar]);
    document.elementsFromPoint = mockElementsFromPoint;

    fireEvent.mouseMove(toolbar, { clientX: 12, clientY: 16 });
    expect(mockElementsFromPoint).toHaveBeenCalledWith(12, 16);

    act(() => {
      vi.advanceTimersByTime(TOOLTIP_SHOW_DELAY_MS);
    });
    expect(screen.getByRole("tooltip").textContent).toBe("撤销画线 (Ctrl/Cmd+Z)");

    // Moving onto empty toolbar area hides the tooltip
    mockElementsFromPoint.mockReturnValue([toolbar]);
    fireEvent.mouseMove(toolbar, { clientX: 12, clientY: 160 });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("live-updates displayed tooltip text when data-tooltip attribute mutates", async () => {
    vi.useFakeTimers();

    const { rerender } = render(
      <div className="workbench-shell theme-dark">
        <button
          type="button"
          data-testid="snap-btn"
          data-tooltip="磁吸模式：关"
          data-tooltip-placement="right"
        >
          Snap
        </button>
        <WorkbenchTooltipLayer />
      </div>,
    );

    fireEvent.mouseOver(screen.getByTestId("snap-btn"));
    act(() => {
      vi.advanceTimersByTime(TOOLTIP_SHOW_DELAY_MS);
    });
    expect(screen.getByRole("tooltip").textContent).toBe("磁吸模式：关");

    rerender(
      <div className="workbench-shell theme-dark">
        <button
          type="button"
          data-testid="snap-btn"
          data-tooltip="磁吸模式：弱"
          data-tooltip-placement="right"
        >
          Snap
        </button>
        <WorkbenchTooltipLayer />
      </div>,
    );

    // Flush MutationObserver microtasks
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByRole("tooltip").textContent).toBe("磁吸模式：弱");
  });
});

describe("App icon tooltips integration", () => {
  const originalElementsFromPoint = document.elementsFromPoint;

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    window.localStorage.clear();
    if (originalElementsFromPoint) {
      document.elementsFromPoint = originalElementsFromPoint;
    } else {
      delete (document as { elementsFromPoint?: unknown }).elementsFromPoint;
    }
  });

  it("shows localized tooltips for drawing tools, disabled undo, header icons, bottom toggle, and right rail", async () => {
    const client = makeMinimalGateway();
    render(<App gatewayClient={client} initialLocale="zh-CN" />);

    const hlineBtn = await screen.findByTestId("drawing-tool-hline");
    const toolbar = screen.getByTestId("drawing-toolbar");
    const undoBtn = screen.getByTestId("drawing-tool-undo");
    const settingsBtn = screen.getByTestId("header-settings-btn");
    const bottomToggle = screen.getByTestId("toggle-bottom-console");
    const rightRailPlugins = screen.getByTestId("right-rail-plugins");

    vi.spyOn(hlineBtn, "getBoundingClientRect").mockReturnValue({
      left: 4,
      top: 120,
      right: 32,
      bottom: 148,
      width: 28,
      height: 28,
      x: 4,
      y: 120,
      toJSON: () => ({}),
    });
    vi.spyOn(settingsBtn, "getBoundingClientRect").mockReturnValue({
      left: 1100,
      top: 6,
      right: 1126,
      bottom: 32,
      width: 26,
      height: 26,
      x: 1100,
      y: 6,
      toJSON: () => ({}),
    });
    vi.spyOn(bottomToggle, "getBoundingClientRect").mockReturnValue({
      left: 900,
      top: 740,
      right: 922,
      bottom: 762,
      width: 22,
      height: 22,
      x: 900,
      y: 740,
      toJSON: () => ({}),
    });
    vi.spyOn(rightRailPlugins, "getBoundingClientRect").mockReturnValue({
      left: 1230,
      top: 80,
      right: 1270,
      bottom: 120,
      width: 40,
      height: 40,
      x: 1230,
      y: 80,
      toJSON: () => ({}),
    });

    vi.useFakeTimers();

    // Drawing toolbar icon (enabled)
    fireEvent.mouseOver(hlineBtn);
    act(() => {
      vi.advanceTimersByTime(TOOLTIP_SHOW_DELAY_MS);
    });
    expect(screen.getByRole("tooltip").textContent).toContain("水平线");
    expect(screen.getByRole("tooltip").dataset.placement).toBe("right");

    // Disabled undo button via toolbar mousemove + elementsFromPoint
    document.elementsFromPoint = vi.fn(() => [undoBtn, toolbar]);
    fireEvent.mouseMove(toolbar, { clientX: 18, clientY: 240 });
    expect(screen.getByRole("tooltip").textContent).toContain("撤销画线");

    // Header icon
    fireEvent.mouseOver(settingsBtn);
    expect(screen.getByRole("tooltip").textContent).toBe("工作台设置");
    expect(screen.getByRole("tooltip").dataset.placement).toBe("bottom");

    // Bottom console toggle icon (previously lacked tooltip)
    fireEvent.mouseOver(bottomToggle);
    expect(screen.getByRole("tooltip").textContent).toBe("切换底部监控面板");
    expect(screen.getByRole("tooltip").dataset.placement).toBe("top");

    // Right rail icon
    fireEvent.mouseOver(rightRailPlugins);
    expect(screen.getByRole("tooltip").textContent).toContain("插件");
    expect(screen.getByRole("tooltip").dataset.placement).toBe("left");

    // Switching locale updates button tooltips to English
    fireEvent.click(screen.getByTestId("locale-toggle"));
    fireEvent.mouseOver(settingsBtn);
    act(() => {
      vi.advanceTimersByTime(TOOLTIP_SHOW_DELAY_MS);
    });
    expect(screen.getByRole("tooltip").textContent).toBe("Workbench settings");
  });
});
