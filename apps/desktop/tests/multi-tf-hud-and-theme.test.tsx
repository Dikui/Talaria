// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { topbarActionOverride, type WidgetContext } from "@talaria/vela/plugin";
import {
  assertDecimalStr,
  type BarRecord,
  type ChartOverlay,
  type CoreIndicatorPoint,
  type Instrument,
  type Timeframe,
  type VenueDescriptor,
} from "@talaria/types";
import type { PricePaneViewportMetrics } from "@talaria/vela";
import { App, THEME_PREFERENCE_STORAGE_KEY } from "../src/renderer/App.js";
import {
  MultiTfClimateHudOverlay,
  clearMultiTfClimateHudCache,
  resolvePairedCounterpartInstrument,
} from "../src/renderer/components/MultiTfClimateHudOverlay.js";
import {
  VelaWorkbenchHost,
  type VelaWorkspaceLike,
} from "../src/renderer/components/VelaWorkbenchHost.js";
import * as cellBridge from "../src/chart/vela-cell-bridge.js";
import type { VelaWorkspaceCellLike } from "../src/chart/vela-cell-bridge.js";
import {
  VELA_STRUCTURE_NATIVE_TYPES,
  VIEWPORT_COUPLED_NATIVE_TYPES,
  bindTalariaWorkspaceChrome,
  classifyNativeStudyTab,
  getSubpaneLabel,
  updateTalariaWorkspaceChrome,
} from "../src/chart/vela-workspace-chrome.js";
import type {
  ChartStateResponse,
  TalariaGatewayClient,
} from "../src/renderer/lib/gateway-client.js";
import type { MarketDataSubpaneKey } from "../src/renderer/lib/market-data-subpanes.js";

const VENUES: readonly VenueDescriptor[] = [
  {
    venue: "BINANCE",
    displayName: "Binance",
    shortName: "BN",
    category: "crypto",
    supportedContractTypes: ["perpetual", "spot"],
    status: "ACTIVE",
  },
];

const PERP_INSTRUMENT: Instrument = {
  instrumentId: "BINANCE:BTC-USDT-PERP",
  venue: "BINANCE",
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

const SPOT_INSTRUMENT: Instrument = {
  instrumentId: "BINANCE:BTC-USDT-SPOT",
  venue: "BINANCE",
  symbol: "BTCUSDT",
  baseAsset: "BTC",
  quoteAsset: "USDT",
  contractType: "spot",
  priceTick: assertDecimalStr("0.01"),
  qtyStep: assertDecimalStr("0.0001"),
  priceScale: 2,
  qtyScale: 4,
  active: true,
};

function makeBar(
  instrumentId: string,
  timeframe: Timeframe,
  tsEvent: number,
  close: number,
  volume: number,
  takerBuyVolume: number,
): BarRecord {
  return {
    instrumentId,
    timeframe,
    tsEvent,
    tsAvailable: tsEvent + 60_000,
    open: assertDecimalStr(String(close - 10)),
    high: assertDecimalStr(String(close + 20)),
    low: assertDecimalStr(String(close - 20)),
    close: assertDecimalStr(String(close)),
    volume: assertDecimalStr(String(volume)),
    takerBuyVolume: assertDecimalStr(String(takerBuyVolume)),
    isClosed: true,
  };
}

function makeFakeMatchMedia(initialDark: boolean) {
  let dark = initialDark;
  const listeners = new Set<(event: MediaQueryListEvent) => void>();

  const matchMedia = vi.fn((query: string): MediaQueryList => {
    const isColorScheme = query.includes("prefers-color-scheme: dark");
    return {
      get matches() {
        return isColorScheme ? dark : false;
      },
      media: query,
      onchange: null,
      addEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => {
        if (typeof cb === "function") {
          listeners.add(cb as (event: MediaQueryListEvent) => void);
        }
      },
      removeEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => {
        if (typeof cb === "function") {
          listeners.delete(cb as (event: MediaQueryListEvent) => void);
        }
      },
      addListener: (cb: (event: MediaQueryListEvent) => void) => {
        listeners.add(cb);
      },
      removeListener: (cb: (event: MediaQueryListEvent) => void) => {
        listeners.delete(cb);
      },
      dispatchEvent: () => true,
    } as unknown as MediaQueryList;
  });

  const emitChange = (nextDark: boolean) => {
    dark = nextDark;
    const event = {
      matches: nextDark,
      media: "(prefers-color-scheme: dark)",
    } as MediaQueryListEvent;
    for (const cb of [...listeners]) {
      cb(event);
    }
  };

  return { matchMedia, emitChange };
}

function makeMinimalGatewayClient(
  overrides: Partial<TalariaGatewayClient> = {},
): TalariaGatewayClient {
  return {
    getConnectionInfo: () => ({ baseUrl: "http://127.0.0.1:0", token: "test" }),
    listVenues: vi.fn(async () => VENUES),
    listInstruments: vi.fn(async () => [PERP_INSTRUMENT, SPOT_INSTRUMENT]),
    discoverVenueInstruments: vi.fn(async () => [PERP_INSTRUMENT, SPOT_INSTRUMENT]),
    selectVenueInstrument: vi.fn(async () => PERP_INSTRUMENT),
    queryBars: vi.fn(async (instrumentId: string, timeframe: Timeframe) => ({
      instrument:
        instrumentId === SPOT_INSTRUMENT.instrumentId ? SPOT_INSTRUMENT : PERP_INSTRUMENT,
      timeframe,
      cutoffTs: 1_700_000_000_000,
      bars: [],
      derivatives: [],
    })),
    computeChartState: vi.fn(
      async (instrumentId: string, timeframe: Timeframe, cutoffTs = 1_700_000_000_000): Promise<ChartStateResponse> => ({
        instrumentId,
        timeframe,
        cutoffTs,
        seriesByPlugin: {},
        overlays: [],
        signals: [],
        activePlugins: [],
      }),
    ),
    listPlugins: vi.fn(async () => []),
    setPluginConfig: vi.fn(async () => {
      throw new Error("not used");
    }),
    listOverlays: vi.fn(async () => [] as ChartOverlay[]),
    createOverlay: vi.fn(async () => {
      throw new Error("not used");
    }),
    updateOverlay: vi.fn(async () => {
      throw new Error("not used");
    }),
    deleteOverlay: vi.fn(async () => {
      throw new Error("not used");
    }),
    listDrafts: vi.fn(async () => []),
    reviewDraft: vi.fn(async () => {
      throw new Error("not used");
    }),
    listAlertRules: vi.fn(async () => []),
    createAlertRule: vi.fn(async () => {
      throw new Error("not used");
    }),
    patchAlertRule: vi.fn(async () => {
      throw new Error("not used");
    }),
    deleteAlertRule: vi.fn(async () => {
      throw new Error("not used");
    }),
    listAlertTriggers: vi.fn(async () => []),
    createSnapshot: vi.fn(async () => {
      throw new Error("not used");
    }),
    getSnapshot: vi.fn(async () => null),
    listAuditRecords: vi.fn(async () => []),
    getSystemState: vi.fn(async () => ({ mode: "ANALYSIS_ONLY" as const, tsUtc: 1_700_000_000_000 })),
    setSystemMode: vi.fn(async () => ({ mode: "ANALYSIS_ONLY" as const, tsUtc: 1_700_000_000_000 })),
    subscribeEvents: vi.fn(() => () => {}),
    onWsStatusChange: vi.fn(() => () => {}),
    ...overrides,
  } as unknown as TalariaGatewayClient;
}

function makeMetrics(rightAxisWidth: number, pricePaneTop = 0): PricePaneViewportMetrics {
  return {
    width: 1200,
    height: 600,
    toolbarGutter: 40,
    rightAxisWidth,
    pricePaneTop,
    pricePaneHeight: 500,
    volumeHeight: 80,
    lastPrice: 65000,
    lastPriceY: 220,
    lastPriceChipTop: 212,
    lastPriceChipBottom: 228,
    lastBarX: 980,
    logScale: false,
    priceMin: 60000,
    priceMax: 70000,
    priceToY: () => 220,
  };
}

function makeHudCell(metrics: PricePaneViewportMetrics | null): {
  cell: VelaWorkspaceCellLike;
  host: HTMLDivElement;
} {
  const host = document.createElement("div");
  host.style.position = "relative";
  document.body.appendChild(host);
  const chart = {
    renderer: {
      getPricePaneMetrics: () => metrics,
    },
    on: () => () => {},
  } as unknown as VelaWorkspaceCellLike["chart"];
  return {
    host,
    cell: {
      id: "c1",
      chart,
      symbol: PERP_INSTRUMENT.instrumentId,
      timeframe: "60",
      host,
    },
  };
}

describe("Theme preference, MultiTfClimateHudOverlay, and chrome wiring", () => {
  const originalMatchMedia = window.matchMedia;
  const originalBridge = window.talariaBridge;

  beforeEach(() => {
    localStorage.clear();
    clearMultiTfClimateHudCache();
    document.documentElement.removeAttribute("data-workbench-theme");
    document.documentElement.style.colorScheme = "";
  });

  afterEach(() => {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: originalMatchMedia,
    });
    window.talariaBridge = originalBridge;
    document.body.innerHTML = "";
  });

  it("defaults App to system theme, follows matchMedia live changes, and smart-cycles system(dark) -> light -> dark -> system", async () => {
    const mm = makeFakeMatchMedia(true);
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: mm.matchMedia,
    });
    const setThemeSpy = vi.fn(async () => {});
    window.talariaBridge = { setTheme: setThemeSpy } as unknown as typeof window.talariaBridge;

    render(
      <App
        gatewayClient={makeMinimalGatewayClient()}
        initialLocale="zh-CN"
        canMountWorkspace={() => false}
      />,
    );

    const shell = document.querySelector(".workbench-shell") as HTMLElement;
    expect(shell.dataset.themePreference).toBe("system");
    expect(shell.dataset.workbenchTheme).toBe("dark");
    expect(document.documentElement.dataset.workbenchTheme).toBe("dark");
    expect(document.documentElement.style.colorScheme).toBe("dark");
    expect(setThemeSpy).toHaveBeenCalledWith("dark");

    act(() => {
      mm.emitChange(false);
    });
    await waitFor(() => {
      expect(shell.dataset.workbenchTheme).toBe("light");
      expect(document.documentElement.dataset.workbenchTheme).toBe("light");
      expect(document.documentElement.style.colorScheme).toBe("light");
      expect(setThemeSpy).toHaveBeenCalledWith("light");
    });

    // Return system to dark before testing smart cycle from system(dark)
    act(() => {
      mm.emitChange(true);
    });
    await waitFor(() => {
      expect(shell.dataset.workbenchTheme).toBe("dark");
    });

    fireEvent.click(screen.getByTestId("header-settings-btn"));
    const themeBtn = screen.getByTestId("settings-theme-btn");
    expect(themeBtn.dataset.themePreference).toBe("system");

    // system(dark) -> light (opposite theme on first click)
    fireEvent.click(themeBtn);
    await waitFor(() => {
      expect(shell.dataset.themePreference).toBe("light");
      expect(shell.dataset.workbenchTheme).toBe("light");
      expect(localStorage.getItem(THEME_PREFERENCE_STORAGE_KEY)).toBe("light");
    });

    // light -> dark
    fireEvent.click(themeBtn);
    await waitFor(() => {
      expect(shell.dataset.themePreference).toBe("dark");
      expect(shell.dataset.workbenchTheme).toBe("dark");
      expect(localStorage.getItem(THEME_PREFERENCE_STORAGE_KEY)).toBe("dark");
    });

    // dark -> system (currently dark per mm)
    fireEvent.click(themeBtn);
    await waitFor(() => {
      expect(shell.dataset.themePreference).toBe("system");
      expect(shell.dataset.workbenchTheme).toBe("dark");
      expect(localStorage.getItem(THEME_PREFERENCE_STORAGE_KEY)).toBe("system");
    });
  });

  it("smart-cycles system(light) -> dark -> light -> system and safely catches throwing matchMedia", async () => {
    const mm = makeFakeMatchMedia(false);
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: mm.matchMedia,
    });

    const { unmount } = render(
      <App
        gatewayClient={makeMinimalGatewayClient()}
        initialLocale="en"
        canMountWorkspace={() => false}
      />,
    );

    const shell = document.querySelector(".workbench-shell") as HTMLElement;
    expect(shell.dataset.themePreference).toBe("system");
    expect(shell.dataset.workbenchTheme).toBe("light");

    fireEvent.click(screen.getByTestId("header-settings-btn"));
    const themeBtn = screen.getByTestId("settings-theme-btn");

    // system(light) -> dark (opposite theme on first click)
    fireEvent.click(themeBtn);
    await waitFor(() => {
      expect(shell.dataset.themePreference).toBe("dark");
      expect(shell.dataset.workbenchTheme).toBe("dark");
    });

    // dark -> light
    fireEvent.click(themeBtn);
    await waitFor(() => {
      expect(shell.dataset.themePreference).toBe("light");
      expect(shell.dataset.workbenchTheme).toBe("light");
    });

    // light -> system (follows light system)
    fireEvent.click(themeBtn);
    await waitFor(() => {
      expect(shell.dataset.themePreference).toBe("system");
      expect(shell.dataset.workbenchTheme).toBe("light");
    });
    unmount();

    // Throwing matchMedia falls back safely to dark without crashing
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: vi.fn(() => {
        throw new Error("matchMedia unsupported");
      }),
    });
    render(
      <App
        gatewayClient={makeMinimalGatewayClient()}
        initialLocale="en"
        canMountWorkspace={() => false}
      />,
    );
    const fallbackShell = document.querySelector(".workbench-shell") as HTMLElement;
    expect(fallbackShell.dataset.themePreference).toBe("system");
    expect(fallbackShell.dataset.workbenchTheme).toBe("dark");
  });

  it("supports explicit initialTheme prop and safely falls back to dark when matchMedia is absent", () => {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: undefined,
    });

    const { unmount } = render(
      <App
        gatewayClient={makeMinimalGatewayClient()}
        initialLocale="en"
        initialTheme="light"
        canMountWorkspace={() => false}
      />,
    );

    const shell = document.querySelector(".workbench-shell") as HTMLElement;
    expect(shell.dataset.themePreference).toBe("light");
    expect(shell.dataset.workbenchTheme).toBe("light");
    unmount();

    render(
      <App
        gatewayClient={makeMinimalGatewayClient()}
        initialLocale="en"
        canMountWorkspace={() => false}
      />,
    );
    const defaultShell = document.querySelector(".workbench-shell") as HTMLElement;
    expect(defaultShell.dataset.themePreference).toBe("system");
    expect(defaultShell.dataset.workbenchTheme).toBe("dark");
  });

  it("renders MultiTfClimateHudOverlay collapsed below PaneControls with screenshot opt-in, expands matrix, and caches by (instrumentId, cutoffTs)", async () => {
    const cutoffTs = 1_700_005_000_000;
    const baseTs = 1_700_000_000_000;
    const regimePoints: Partial<Record<Timeframe, CoreIndicatorPoint[]>> = {
      "1d": [{ tsEvent: baseTs, values: { regimeCode: assertDecimalStr("1"), bftr: assertDecimalStr("0.58"), volRatio: assertDecimalStr("0.80") } }],
      "4h": [{ tsEvent: baseTs, values: { regimeCode: assertDecimalStr("2"), bftr: assertDecimalStr("0.71"), volRatio: assertDecimalStr("1.40") } }],
      "1h": [{ tsEvent: baseTs, values: { regimeCode: assertDecimalStr("0"), bftr: assertDecimalStr("0.41"), volRatio: assertDecimalStr("1.02") } }],
    };

    const computeChartState = vi.fn(async (instrumentId: string, timeframe: Timeframe, reqCutoff?: number) => ({
      instrumentId,
      timeframe,
      cutoffTs: reqCutoff ?? cutoffTs,
      seriesByPlugin: {
        "indicator.market-regime": regimePoints[timeframe] ?? [],
      },
      climateSummary: {
        instrumentId,
        cutoffTs: reqCutoff ?? cutoffTs,
        pairedSpotInstrumentId: SPOT_INSTRUMENT.instrumentId,
        rows: [
          {
            timeframe: "1d" as Timeframe,
            ema20: assertDecimalStr("65000"),
            ema50: assertDecimalStr("64000"),
            maSpreadPct: assertDecimalStr("1.56"),
            bftr: assertDecimalStr("0.58"),
            volRatio: assertDecimalStr("0.80"),
            regimeCode: 1,
            climate: "bullish" as const,
            volState: "compressed" as const,
            driver: "spot" as const,
            asOfTs: baseTs,
          },
          {
            timeframe: "4h" as Timeframe,
            ema20: assertDecimalStr("65000"),
            ema50: assertDecimalStr("64000"),
            maSpreadPct: assertDecimalStr("1.56"),
            bftr: assertDecimalStr("0.71"),
            volRatio: assertDecimalStr("1.40"),
            regimeCode: 2,
            climate: "expansion" as const,
            volState: "expanded" as const,
            driver: "spot" as const,
            asOfTs: baseTs,
          },
          {
            timeframe: "1h" as Timeframe,
            ema20: assertDecimalStr("65000"),
            ema50: assertDecimalStr("64900"),
            maSpreadPct: assertDecimalStr("0.15"),
            bftr: assertDecimalStr("0.41"),
            volRatio: assertDecimalStr("1.02"),
            regimeCode: 0,
            climate: "range" as const,
            volState: "normal" as const,
            driver: "balanced" as const,
            asOfTs: baseTs,
          },
        ],
      },
      overlays: [],
      signals: [],
      activePlugins: [],
    }));
    const queryBars = vi.fn(async (instrumentId: string, timeframe: Timeframe, reqCutoff?: number) => ({
      instrument:
        instrumentId === SPOT_INSTRUMENT.instrumentId ? SPOT_INSTRUMENT : PERP_INSTRUMENT,
      timeframe,
      cutoffTs: reqCutoff ?? cutoffTs,
      bars: [
        makeBar(
          instrumentId,
          timeframe,
          baseTs,
          65000,
          100,
          instrumentId === SPOT_INSTRUMENT.instrumentId ? 90 : 52,
        ),
      ],
      derivatives: [],
    }));

    const client = makeMinimalGatewayClient({ computeChartState, queryBars });
    const { cell, host } = makeHudCell(makeMetrics(74, 0));

    const { rerender } = render(
      <MultiTfClimateHudOverlay
        gatewayClient={client}
        cell={cell}
        instrumentId={PERP_INSTRUMENT.instrumentId}
        instruments={[PERP_INSTRUMENT, SPOT_INSTRUMENT]}
        locale="zh-CN"
        theme="dark"
        cutoffTs={cutoffTs}
      />,
    );

    const hud = screen.getByTestId("multi-tf-climate-hud");
    expect(hud.hasAttribute("data-vela-screenshot")).toBe(true);
    expect(Number.parseFloat(hud.style.top)).toBeGreaterThanOrEqual(28);
    expect(hud.style.right).toBe("82px");
    expect(host.contains(hud)).toBe(true);

    // Default collapsed
    expect(screen.queryByTestId("multi-tf-climate-hud-matrix")).toBeNull();
    const toggle = screen.getByTestId("multi-tf-climate-hud-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    await waitFor(() => {
      expect(toggle.textContent).toContain("1D 偏多");
      expect(toggle.textContent).toContain("4H 突破");
      expect(toggle.textContent).toContain("1H 震荡");
    });
    expect(computeChartState).toHaveBeenCalledWith(
      PERP_INSTRUMENT.instrumentId,
      "1h",
      cutoffTs,
      200,
      undefined,
      { includeClimate: true, strictCutoff: true },
    );

    // Expand matrix
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const matrix = screen.getByTestId("multi-tf-climate-hud-matrix");
    expect(matrix.textContent).toContain("0.58");
    expect(matrix.textContent).toContain("0.71");
    expect(matrix.textContent).toContain("0.41");
    expect(screen.getByTestId("multi-tf-hud-driver-1D").textContent).toBe("Spot");

    // Re-rendering with same (instrumentId, cutoffTs) hits cache
    const callsBefore = computeChartState.mock.calls.length;
    rerender(
      <MultiTfClimateHudOverlay
        gatewayClient={client}
        cell={cell}
        instrumentId={PERP_INSTRUMENT.instrumentId}
        instruments={[PERP_INSTRUMENT, SPOT_INSTRUMENT]}
        locale="zh-CN"
        theme="dark"
        cutoffTs={cutoffTs}
      />,
    );
    expect(computeChartState.mock.calls.length).toBe(callsBefore);
  });

  it("degrades flow driver to em-dash when no paired spot instrument exists and falls back to 68px right axis offset", async () => {
    const client = makeMinimalGatewayClient({
      queryBars: vi.fn(async (instrumentId: string, timeframe: Timeframe) => ({
        instrument:
          instrumentId === SPOT_INSTRUMENT.instrumentId ? SPOT_INSTRUMENT : PERP_INSTRUMENT,
        timeframe,
        cutoffTs: 1_700_000_000_000,
        bars: [makeBar(instrumentId, timeframe, 1_700_000_000_000, 65000, 100, 80)],
        derivatives: [],
      })),
    });
    const { cell } = makeHudCell(null);

    render(
      <MultiTfClimateHudOverlay
        gatewayClient={client}
        cell={cell}
        instrumentId={PERP_INSTRUMENT.instrumentId}
        instruments={[PERP_INSTRUMENT]}
        locale="zh-CN"
        theme="light"
      />,
    );

    const hud = screen.getByTestId("multi-tf-climate-hud");
    expect(hud.style.top).toBe("32px");
    expect(hud.style.right).toBe("76px");

    fireEvent.click(screen.getByTestId("multi-tf-climate-hud-toggle"));
    await waitFor(() => {
      expect(screen.getByTestId("multi-tf-hud-driver-1D").textContent).toBe("—");
      expect(screen.getByTestId("multi-tf-hud-driver-4H").textContent).toBe("—");
      expect(screen.getByTestId("multi-tf-hud-driver-1H").textContent).toBe("—");
    });
  });

  it("wires po3 and cvd-usd cleanly in vela-workspace-chrome", () => {
    expect(VELA_STRUCTURE_NATIVE_TYPES.has("po3")).toBe(true);
    expect(VIEWPORT_COUPLED_NATIVE_TYPES.has("po3")).toBe(true);
    expect(classifyNativeStudyTab({ type: "po3" })).toBe("structure");

    expect(getSubpaneLabel("cvd-usd" as MarketDataSubpaneKey, "zh-CN")).toBe(
      "现货 vs 永续 CVD (USD)",
    );
    expect(getSubpaneLabel("cvd-usd" as MarketDataSubpaneKey, "en")).toBe(
      "Spot vs Perp CVD (USD)",
    );
  });

  it("toggles clean signal mode and auto-hides/restores visible po3 handles across Snapshot Chart Replay", async () => {
    const po3VisibleHandle = {
      id: "ind-po3-1",
      title: "PO3",
      nativeType: "po3",
      visible: true,
      inputValues: () => ({}),
      setVisible: vi.fn((next: boolean) => {
        po3VisibleHandle.visible = next;
      }),
      remove: vi.fn(),
    };
    const po3AlreadyHiddenHandle = {
      id: "ind-po3-2",
      title: "PO3 Hidden",
      nativeType: "po3",
      visible: false,
      inputValues: () => ({}),
      setVisible: vi.fn((next: boolean) => {
        po3AlreadyHiddenHandle.visible = next;
      }),
      remove: vi.fn(),
    };

    const setCleanSignalModeSpy = vi.fn();
    const realAttach = cellBridge.attachVelaCoreBridge;
    const attachSpy = vi.spyOn(cellBridge, "attachVelaCoreBridge").mockImplementation((ws, deps) => {
      const handle = realAttach(ws, deps);
      return Object.assign(handle, { setCleanSignalMode: setCleanSignalModeSpy });
    });
    const chartHost = document.createElement("div");
    const mockChart = {
      on: vi.fn(() => () => {}),
      off: vi.fn(),
      indicators: () => [po3VisibleHandle, po3AlreadyHiddenHandle],
      renderer: {
        getPricePaneMetrics: () => makeMetrics(68, 0),
      },
      setMarket: vi.fn(async () => {}),
      setVisibleRange: vi.fn(),
      setPriceScale: vi.fn(),
      getPriceScale: vi.fn(() => "normal"),
      addIndicator: vi.fn(),
      addNativeIndicator: vi.fn(),
      addDrawing: vi.fn(),
      setDrawings: vi.fn(),
      getDrawings: vi.fn(() => []),
      clearDrawings: vi.fn(),
      setBackgrounds: vi.fn(),
      setPriceLines: vi.fn(),
      setMarks: vi.fn(),
      setMarkGroups: vi.fn(),
      setVisibleBars: vi.fn(),
      getVisibleRange: vi.fn(() => null),
      bars: vi.fn(() => []),
      setTimezone: vi.fn(),
      resize: vi.fn(),
      destroy: vi.fn(),
    };
    const cell = {
      id: "c1",
      symbol: PERP_INSTRUMENT.instrumentId,
      timeframe: "60",
      host: chartHost,
      chart: mockChart,
      setSymbol: vi.fn(),
      setTimeframe: vi.fn(),
    };

    const mockWorkspace = {
      root: document.createElement("div"),
      replay: {
        state: { active: false, playing: false, cursorTime: null, remaining: 0 },
        bounds: null,
        on: () => () => {},
        stop: vi.fn(),
        start: vi.fn(),
        step: vi.fn(),
        play: vi.fn(),
        pause: vi.fn(),
        setSpeed: vi.fn(),
      },
      cells: () => [cell],
      active: cell,
      chart: mockChart,
      setTheme: vi.fn(),
      setLocale: vi.fn(),
      setLayout: vi.fn(),
      on: () => () => {},
      destroy: vi.fn(),
    } as unknown as VelaWorkspaceLike;

    const snapshotMeta = {
      snapshotId: "snap-1",
      instrumentId: PERP_INSTRUMENT.instrumentId,
      timeframe: "1h" as Timeframe,
      cutoffTs: 1_700_005_000_000,
      reason: "RESEARCH_AUDIT" as const,
      sha256: "0".repeat(64),
      barCount: 0,
      derivativeCount: 0,
      createdTs: 1_700_005_000_000,
    };
    const gateway = makeMinimalGatewayClient({
      getSnapshot: vi.fn(async () => snapshotMeta),
      replaySnapshot: vi.fn(async () => ({
        snapshot: snapshotMeta,
        bars: [],
        derivatives: [],
        overlays: [],
        signals: [],
        seriesByPlugin: {},
        seriesMetaByPlugin: {},
        parameterSource: "SNAPSHOT_CONTEXT" as const,
        pluginWarnings: [],
      })),
    });

    const { rerender } = render(
      <VelaWorkbenchHost
        gatewayClient={gateway}
        venues={VENUES}
        instruments={[PERP_INSTRUMENT, SPOT_INSTRUMENT]}
        theme="dark"
        locale="zh-CN"
        snapshotReplay={null}
        canMountWorkspace={() => true}
        createWorkspace={() => mockWorkspace}
      />,
    );

    // Toggle button starts false (All) and invokes optional setCleanSignalMode on bridge
    const cleanBtn = await screen.findByTestId("clean-signal-mode-toggle");
    expect(cleanBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(cleanBtn);
    expect(cleanBtn.getAttribute("aria-pressed")).toBe("true");
    expect(setCleanSignalModeSpy).toHaveBeenLastCalledWith(true);
    fireEvent.click(cleanBtn);
    expect(cleanBtn.getAttribute("aria-pressed")).toBe("false");
    expect(setCleanSignalModeSpy).toHaveBeenLastCalledWith(false);
    attachSpy.mockRestore();

    // Enter snapshot replay -> hides visible po3, leaves already-hidden po3 untouched
    rerender(
      <VelaWorkbenchHost
        gatewayClient={gateway}
        venues={VENUES}
        instruments={[PERP_INSTRUMENT, SPOT_INSTRUMENT]}
        theme="dark"
        locale="zh-CN"
        snapshotReplay={{ snapshotId: "snap-1" }}
        canMountWorkspace={() => true}
        createWorkspace={() => mockWorkspace}
      />,
    );

    await waitFor(() => {
      expect(po3VisibleHandle.setVisible).toHaveBeenCalledWith(false);
    });
    expect(po3AlreadyHiddenHandle.setVisible).not.toHaveBeenCalled();

    // Exit snapshot replay -> restores previously visible po3, leaves already-hidden po3 false
    rerender(
      <VelaWorkbenchHost
        gatewayClient={gateway}
        venues={VENUES}
        instruments={[PERP_INSTRUMENT, SPOT_INSTRUMENT]}
        theme="dark"
        locale="zh-CN"
        snapshotReplay={null}
        canMountWorkspace={() => true}
        createWorkspace={() => mockWorkspace}
      />,
    );

    await waitFor(() => {
      expect(po3VisibleHandle.setVisible).toHaveBeenLastCalledWith(true);
    });
    expect(po3AlreadyHiddenHandle.setVisible).not.toHaveBeenCalled();
  });

  it("synchronously clears stale HUD rows when instrumentId, cutoffTs, or cellId changes", async () => {
    const baseTs = 1_700_000_000_000;
    const cutoffA = 1_700_005_000_000;
    const cutoffB = 1_700_009_000_000;
    const deferred: { resolve: (() => void) | null } = { resolve: null };
    let blockNext = false;

    const computeChartState = vi.fn(
      (instrumentId: string, timeframe: Timeframe, reqCutoff?: number) => {
        const result: ChartStateResponse = {
          instrumentId,
          timeframe,
          cutoffTs: reqCutoff ?? cutoffA,
          seriesByPlugin: {
            "indicator.market-regime": [
              {
                tsEvent: baseTs,
                values: {
                  regimeCode: assertDecimalStr(reqCutoff === cutoffB ? "2" : "1"),
                  bftr: assertDecimalStr("0.60"),
                  volRatio: assertDecimalStr("1.10"),
                },
              },
            ],
          },
          climateSummary: {
            instrumentId,
            cutoffTs: reqCutoff ?? cutoffA,
            pairedSpotInstrumentId: SPOT_INSTRUMENT.instrumentId,
            rows: [
              {
                timeframe: "1d",
                ema20: assertDecimalStr("65000"),
                ema50: assertDecimalStr("64000"),
                maSpreadPct: assertDecimalStr("1.5"),
                bftr: assertDecimalStr("0.60"),
                volRatio: assertDecimalStr("1.10"),
                regimeCode: reqCutoff === cutoffB ? 2 : 1,
                climate: reqCutoff === cutoffB ? "expansion" : "bullish",
                volState: "normal",
                driver: "spot",
                asOfTs: baseTs,
              },
            ],
          },
          overlays: [],
          signals: [],
          activePlugins: [],
        };
        if (!blockNext) {
          return Promise.resolve(result);
        }
        return new Promise<ChartStateResponse>((resolve) => {
          deferred.resolve = () => resolve(result);
        });
      },
    );

    const client = makeMinimalGatewayClient({ computeChartState });
    const { cell: cell1 } = makeHudCell(makeMetrics(68, 0));
    const { cell: cell2 } = makeHudCell(makeMetrics(68, 0));
    const cell2WithId = { ...cell2, id: "c2" };

    const { rerender } = render(
      <MultiTfClimateHudOverlay
        gatewayClient={client}
        cell={cell1}
        cellId="c1"
        instrumentId={PERP_INSTRUMENT.instrumentId}
        instruments={[PERP_INSTRUMENT, SPOT_INSTRUMENT]}
        locale="zh-CN"
        theme="dark"
        cutoffTs={cutoffA}
      />,
    );

    const toggle = screen.getByTestId("multi-tf-climate-hud-toggle");
    await waitFor(() => {
      expect(toggle.textContent).toContain("1D 偏多");
    });

    // Switch cutoffTs while next request is pending -> must immediately show placeholders, never stale "偏多"
    blockNext = true;
    rerender(
      <MultiTfClimateHudOverlay
        gatewayClient={client}
        cell={cell1}
        cellId="c1"
        instrumentId={PERP_INSTRUMENT.instrumentId}
        instruments={[PERP_INSTRUMENT, SPOT_INSTRUMENT]}
        locale="zh-CN"
        theme="dark"
        cutoffTs={cutoffB}
      />,
    );
    expect(screen.getByTestId("multi-tf-climate-hud-toggle").textContent).not.toContain("偏多");
    expect(screen.getByTestId("multi-tf-climate-hud-toggle").textContent).toContain("1D —");

    // Switching instrumentId also synchronously clears old rows
    blockNext = false;
    rerender(
      <MultiTfClimateHudOverlay
        gatewayClient={client}
        cell={cell1}
        cellId="c1"
        instrumentId={SPOT_INSTRUMENT.instrumentId}
        instruments={[PERP_INSTRUMENT, SPOT_INSTRUMENT]}
        locale="zh-CN"
        theme="dark"
        cutoffTs={cutoffB}
      />,
    );
    expect(screen.getByTestId("multi-tf-climate-hud-toggle").textContent).not.toContain("偏多");
    expect(screen.getByTestId("multi-tf-climate-hud-toggle").textContent).toContain("1D —");
    deferred.resolve?.();

    await waitFor(() => {
      expect(screen.getByTestId("multi-tf-climate-hud-toggle").textContent).toContain("1D 突破");
    });

    // Switching cellId with a pending request synchronously clears stale snapshot rows
    clearMultiTfClimateHudCache();
    blockNext = true;
    rerender(
      <MultiTfClimateHudOverlay
        gatewayClient={client}
        cell={cell2WithId}
        cellId="c2"
        instrumentId={SPOT_INSTRUMENT.instrumentId}
        instruments={[PERP_INSTRUMENT, SPOT_INSTRUMENT]}
        locale="zh-CN"
        theme="dark"
        cutoffTs={cutoffB}
      />,
    );
    expect(screen.getByTestId("multi-tf-climate-hud-toggle").textContent).not.toContain("突破");
    expect(screen.getByTestId("multi-tf-climate-hud-toggle").textContent).toContain("1D —");
    deferred.resolve?.();
  });

  it("hides HUD during bar replay and binds HUD to snapshot target cell & instrument during snapshot replay", async () => {
    const replayListeners = new Set<() => void>();
    const replayState = { active: false, playing: false, cursorTime: null as number | null, remaining: 0 };
    const snapCutoff = 1_700_005_000_000;

    const makeMockChart = () => ({
      on: vi.fn(() => () => {}),
      off: vi.fn(),
      indicators: () => [],
      renderer: { getPricePaneMetrics: () => makeMetrics(68, 0) },
      setMarket: vi.fn(async () => {}),
      setVisibleRange: vi.fn(),
      setPriceScale: vi.fn(),
      getPriceScale: vi.fn(() => "normal"),
      addIndicator: vi.fn(),
      addNativeIndicator: vi.fn(),
      addDrawing: vi.fn(),
      setDrawings: vi.fn(),
      getDrawings: vi.fn(() => []),
      clearDrawings: vi.fn(),
      setBackgrounds: vi.fn(),
      setPriceLines: vi.fn(),
      setMarks: vi.fn(),
      setMarkGroups: vi.fn(),
      setVisibleBars: vi.fn(),
      getVisibleRange: vi.fn(() => null),
      bars: vi.fn(() => []),
      setTimezone: vi.fn(),
      resize: vi.fn(),
      destroy: vi.fn(),
    });

    const host1 = document.createElement("div");
    const host2 = document.createElement("div");
    document.body.appendChild(host1);
    document.body.appendChild(host2);
    const cell1 = {
      id: "c1",
      symbol: PERP_INSTRUMENT.instrumentId,
      timeframe: "60",
      host: host1,
      chart: makeMockChart(),
      setSymbol: vi.fn(),
      setTimeframe: vi.fn(),
    };
    const cell2 = {
      id: "c2",
      symbol: SPOT_INSTRUMENT.instrumentId,
      timeframe: "60",
      host: host2,
      chart: makeMockChart(),
      setSymbol: vi.fn(),
      setTimeframe: vi.fn(),
    };

    const mockWorkspace = {
      root: document.createElement("div"),
      replay: {
        state: replayState,
        bounds: null,
        on: (_evt: string, cb: () => void) => {
          replayListeners.add(cb);
          return () => replayListeners.delete(cb);
        },
        stop: vi.fn(),
        start: vi.fn(),
        step: vi.fn(),
        play: vi.fn(),
        pause: vi.fn(),
        setSpeed: vi.fn(),
      },
      cells: () => [cell1, cell2],
      active: cell2,
      chart: cell2.chart,
      setTheme: vi.fn(),
      setLocale: vi.fn(),
      setLayout: vi.fn(),
      on: () => () => {},
      destroy: vi.fn(),
    } as unknown as VelaWorkspaceLike;

    const computeChartState = vi.fn(async (instrumentId: string, timeframe: Timeframe, reqCutoff?: number) => ({
      instrumentId,
      timeframe,
      cutoffTs: reqCutoff ?? snapCutoff,
      seriesByPlugin: {},
      overlays: [],
      signals: [],
      activePlugins: [],
    }));
    const snapshotTargetMeta = {
      snapshotId: "snap-target",
      instrumentId: PERP_INSTRUMENT.instrumentId,
      timeframe: "1h" as Timeframe,
      cutoffTs: snapCutoff,
      reason: "RESEARCH_AUDIT" as const,
      sha256: "0".repeat(64),
      barCount: 0,
      derivativeCount: 0,
      createdTs: snapCutoff,
    };
    const gateway = makeMinimalGatewayClient({
      computeChartState,
      getSnapshot: vi.fn(async () => snapshotTargetMeta),
      replaySnapshot: vi.fn(async () => ({
        snapshot: snapshotTargetMeta,
        bars: [],
        derivatives: [],
        overlays: [],
        signals: [],
        seriesByPlugin: {},
        seriesMetaByPlugin: {},
        climateSummary: {
          instrumentId: PERP_INSTRUMENT.instrumentId,
          cutoffTs: snapCutoff,
          rows: [
            {
              timeframe: "1d" as Timeframe,
              ema20: null,
              ema50: null,
              maSpreadPct: null,
              bftr: assertDecimalStr("0.64"),
              volRatio: null,
              regimeCode: 1,
              climate: "bullish" as const,
              volState: "unknown" as const,
              driver: "unavailable" as const,
              asOfTs: snapCutoff,
            },
          ],
        },
        parameterSource: "SNAPSHOT_CONTEXT" as const,
        pluginWarnings: [],
      })),
    });

    const { rerender } = render(
      <VelaWorkbenchHost
        gatewayClient={gateway}
        venues={VENUES}
        instruments={[PERP_INSTRUMENT, SPOT_INSTRUMENT]}
        theme="dark"
        locale="zh-CN"
        snapshotReplay={null}
        canMountWorkspace={() => true}
        createWorkspace={() => mockWorkspace}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("multi-tf-climate-hud")).toBeTruthy();
    });

    // Enter bar replay -> HUD is hidden
    act(() => {
      replayState.active = true;
      for (const cb of replayListeners) cb();
    });
    await waitFor(() => {
      expect(screen.queryByTestId("multi-tf-climate-hud")).toBeNull();
    });

    // Exit bar replay -> HUD reappears
    act(() => {
      replayState.active = false;
      for (const cb of replayListeners) cb();
    });
    await waitFor(() => {
      expect(screen.getByTestId("multi-tf-climate-hud")).toBeTruthy();
    });

    // Enter snapshot replay -> HUD binds to snapshot.instrumentId and cutoffTs (even though cell2 is active)
    computeChartState.mockClear();
    rerender(
      <VelaWorkbenchHost
        gatewayClient={gateway}
        venues={VENUES}
        instruments={[PERP_INSTRUMENT, SPOT_INSTRUMENT]}
        theme="dark"
        locale="zh-CN"
        snapshotReplay={{ snapshotId: "snap-target" }}
        canMountWorkspace={() => true}
        createWorkspace={() => mockWorkspace}
      />,
    );
    await waitFor(() => {
      const toggle = screen.getByTestId("multi-tf-climate-hud-toggle");
      expect(toggle.textContent).toContain("1D 偏多");
    });
    // Snapshot Replay consumes payload.climateSummary directly without extra live fetch
    expect(computeChartState).not.toHaveBeenCalled();
  });

  it("includes peer instrument & plugin config in HUD cache key, refreshes live every 30s with cleanup, and skips caching failures", async () => {
    const baseTs = 1_700_000_000_000;
    let shouldFail = true;
    const computeChartState = vi.fn(async (instrumentId: string, timeframe: Timeframe) => {
      if (shouldFail) throw new Error("gateway unavailable");
      return {
        instrumentId,
        timeframe,
        cutoffTs: baseTs,
        seriesByPlugin: {
          "indicator.market-regime": [
            {
              tsEvent: baseTs,
              values: {
                regimeCode: assertDecimalStr("1"),
                bftr: assertDecimalStr("0.55"),
                volRatio: assertDecimalStr("1.00"),
              },
            },
          ],
        },
        climateSummary: {
          instrumentId,
          cutoffTs: baseTs,
          rows: [
            {
              timeframe: "1d" as Timeframe,
              ema20: null,
              ema50: null,
              maSpreadPct: null,
              bftr: assertDecimalStr("0.55"),
              volRatio: assertDecimalStr("1.00"),
              regimeCode: 1,
              climate: "bullish" as const,
              volState: "normal" as const,
              driver: "unavailable" as const,
              asOfTs: baseTs,
            },
          ],
        },
        overlays: [],
        signals: [],
        activePlugins: [],
      };
    });
    const client = makeMinimalGatewayClient({ computeChartState });
    const { cell } = makeHudCell(makeMetrics(68, 0));

    // Failure must NOT cache empty rows
    const first = render(
      <MultiTfClimateHudOverlay
        gatewayClient={client}
        cell={cell}
        instrumentId={PERP_INSTRUMENT.instrumentId}
        instruments={[PERP_INSTRUMENT]}
        locale="zh-CN"
        theme="dark"
      />,
    );
    await waitFor(() => {
      expect(computeChartState).toHaveBeenCalledTimes(1);
    });
    first.unmount();

    shouldFail = false;
    const second = render(
      <MultiTfClimateHudOverlay
        gatewayClient={client}
        cell={cell}
        instrumentId={PERP_INSTRUMENT.instrumentId}
        instruments={[PERP_INSTRUMENT]}
        locale="zh-CN"
        theme="dark"
      />,
    );
    await waitFor(() => {
      expect(computeChartState).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId("multi-tf-climate-hud-toggle").textContent).toContain("1D 偏多");
    });

    // Adding paired spot changes peer cache key and triggers refetch
    second.rerender(
      <MultiTfClimateHudOverlay
        gatewayClient={client}
        cell={cell}
        instrumentId={PERP_INSTRUMENT.instrumentId}
        instruments={[PERP_INSTRUMENT, SPOT_INSTRUMENT]}
        locale="zh-CN"
        theme="dark"
      />,
    );
    await waitFor(() => {
      expect(computeChartState).toHaveBeenCalledTimes(3);
    });

    // Changing pluginConfigVersion invalidates cache key and triggers refetch
    second.rerender(
      <MultiTfClimateHudOverlay
        gatewayClient={client}
        cell={cell}
        instrumentId={PERP_INSTRUMENT.instrumentId}
        instruments={[PERP_INSTRUMENT, SPOT_INSTRUMENT]}
        locale="zh-CN"
        theme="dark"
        pluginConfigVersion="1.0.0:1:v2"
      />,
    );
    await waitFor(() => {
      expect(computeChartState).toHaveBeenCalledTimes(4);
    });
    second.unmount();

    // Verify 30s live refresh interval fires and cleans up on unmount
    vi.useFakeTimers();
    try {
      clearMultiTfClimateHudCache();
      computeChartState.mockClear();
      const timed = render(
        <MultiTfClimateHudOverlay
          gatewayClient={client}
          cell={cell}
          instrumentId={PERP_INSTRUMENT.instrumentId}
          instruments={[PERP_INSTRUMENT, SPOT_INSTRUMENT]}
          locale="zh-CN"
          theme="dark"
        />,
      );
      await act(async () => {
        await Promise.resolve();
      });
      expect(computeChartState).toHaveBeenCalledTimes(1);

      await act(async () => {
        vi.advanceTimersByTime(30_000);
        await Promise.resolve();
      });
      expect(computeChartState).toHaveBeenCalledTimes(2);

      timed.unmount();
      await act(async () => {
        vi.advanceTimersByTime(60_000);
        await Promise.resolve();
      });
      expect(computeChartState).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("disables adding po3 from the unified indicators dialog during snapshot or bar replay", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const addNativeIndicator = vi.fn();
    const baseSnapshot = {
      locale: "zh-CN" as const,
      theme: "dark" as const,
      instrumentId: PERP_INSTRUMENT.instrumentId,
      activeInstrument: PERP_INSTRUMENT,
      systemMode: "ANALYSIS_ONLY" as const,
      pendingDraftCount: 0,
      activeAlertCount: 0,
      triggerCount: 0,
      snapshotCount: 0,
      auditCount: 0,
      plugins: [],
      marketDataSubpanes: [] as const,
      latestPrice: null,
      inSnapshotReplay: false,
      inBarReplay: false,
      freezingSnapshot: false,
    };
    const cleanup = bindTalariaWorkspaceChrome(host, baseSnapshot, {});
    const ctx = {
      host,
      chart: {
        availableNativeIndicators: async () => [
          {
            type: "po3",
            title: "PO3 HTF Candles",
            supported: true,
            present: false,
            multiInstance: false,
          },
        ],
      },
      addNativeIndicator,
    } as unknown as WidgetContext;

    const override = topbarActionOverride("indicators");
    expect(override).toBeDefined();

    await act(async () => {
      override!.run(ctx);
    });
    const dialog = screen.getByTestId("talaria-indicators-dialog");
    fireEvent.click(within(dialog).getByTestId("talaria-indicator-tab-structure"));
    const liveAddBtn = await within(dialog).findByTestId("talaria-add-native-po3") as HTMLButtonElement;
    expect(liveAddBtn.disabled).toBe(false);

    // Snapshot replay disables PO3 add
    act(() => {
      updateTalariaWorkspaceChrome(host, { ...baseSnapshot, inSnapshotReplay: true, inBarReplay: false });
    });
    const snapAddBtn = within(dialog).getByTestId("talaria-add-native-po3") as HTMLButtonElement;
    expect(snapAddBtn.disabled).toBe(true);
    fireEvent.click(snapAddBtn);
    expect(addNativeIndicator).not.toHaveBeenCalled();

    // Bar replay also disables PO3 add
    act(() => {
      updateTalariaWorkspaceChrome(host, { ...baseSnapshot, inSnapshotReplay: false, inBarReplay: true });
    });
    const barAddBtn = within(dialog).getByTestId("talaria-add-native-po3") as HTMLButtonElement;
    expect(barAddBtn.disabled).toBe(true);
    fireEvent.click(barAddBtn);
    expect(addNativeIndicator).not.toHaveBeenCalled();

    cleanup();
  });

  it("strictly matches paired counterpart quotes (rejects EUR for USDT perp, accepts compatible USD stable quote with active priority)", () => {
    const eurSpot: Instrument = {
      ...SPOT_INSTRUMENT,
      instrumentId: "BINANCE:BTC-EUR-SPOT",
      symbol: "BTCEUR",
      quoteAsset: "EUR",
      active: true,
    };
    const usdcSpotInactive: Instrument = {
      ...SPOT_INSTRUMENT,
      instrumentId: "BINANCE:BTC-USDC-SPOT",
      symbol: "BTCUSDC",
      quoteAsset: "USDC",
      active: false,
    };
    const fdusdSpotActive: Instrument = {
      ...SPOT_INSTRUMENT,
      instrumentId: "BINANCE:BTC-FDUSD-SPOT",
      symbol: "BTCFDUSD",
      quoteAsset: "FDUSD",
      active: true,
    };
    const usdtSpotInactive: Instrument = {
      ...SPOT_INSTRUMENT,
      instrumentId: "BINANCE:BTC-USDT-SPOT",
      symbol: "BTCUSDT",
      quoteAsset: "USDT",
      active: false,
    };
    const usdtSpotActiveLower: Instrument = {
      ...SPOT_INSTRUMENT,
      instrumentId: "binance:btc-usdt-spot-active",
      venue: "binance",
      baseAsset: "btc",
      quoteAsset: "usdt",
      symbol: "BTCUSDT",
      active: true,
    };

    // Reject EUR spot for USDT perp
    expect(
      resolvePairedCounterpartInstrument(PERP_INSTRUMENT.instrumentId, [PERP_INSTRUMENT, eurSpot])
        .peer,
    ).toBeNull();

    // Accept USDC spot when no USDT spot exists (still ignoring EUR)
    expect(
      resolvePairedCounterpartInstrument(PERP_INSTRUMENT.instrumentId, [
        PERP_INSTRUMENT,
        eurSpot,
        usdcSpotInactive,
      ]).peer?.instrumentId,
    ).toBe(usdcSpotInactive.instrumentId);

    // Prefer active USD stable over inactive USD stable when exact quote is absent
    expect(
      resolvePairedCounterpartInstrument(PERP_INSTRUMENT.instrumentId, [
        PERP_INSTRUMENT,
        usdcSpotInactive,
        fdusdSpotActive,
      ]).peer?.instrumentId,
    ).toBe(fdusdSpotActive.instrumentId);

    // Prefer same quote (even inactive) over compatible USD stable (even active)
    expect(
      resolvePairedCounterpartInstrument(PERP_INSTRUMENT.instrumentId, [
        PERP_INSTRUMENT,
        fdusdSpotActive,
        usdtSpotInactive,
      ]).peer?.instrumentId,
    ).toBe(usdtSpotInactive.instrumentId);

    // Case-insensitive venue/base/quote match and active exact-quote priority
    expect(
      resolvePairedCounterpartInstrument(PERP_INSTRUMENT.instrumentId, [
        PERP_INSTRUMENT,
        usdtSpotInactive,
        usdtSpotActiveLower,
      ]).peer?.instrumentId,
    ).toBe(usdtSpotActiveLower.instrumentId);
  });

  it("cancels pending replaySnapshot when snapshotId is cleared without entering read-only, and hides HUD during entering/exiting phases", async () => {
    const makeMockChart = () => ({
      on: vi.fn(() => () => {}),
      off: vi.fn(),
      indicators: () => [],
      renderer: { getPricePaneMetrics: () => makeMetrics(68, 0) },
      setMarket: vi.fn(async () => {}),
      setVisibleRange: vi.fn(),
      setPriceScale: vi.fn(),
      getPriceScale: vi.fn(() => "normal"),
      addIndicator: vi.fn(),
      addNativeIndicator: vi.fn(),
      addDrawing: vi.fn(),
      setDrawings: vi.fn(),
      getDrawings: vi.fn(() => []),
      clearDrawings: vi.fn(),
      setBackgrounds: vi.fn(),
      setPriceLines: vi.fn(),
      setMarks: vi.fn(),
      setMarkGroups: vi.fn(),
      setVisibleBars: vi.fn(),
      getVisibleRange: vi.fn(() => null),
      bars: vi.fn(() => []),
      setTimezone: vi.fn(),
      resize: vi.fn(),
      destroy: vi.fn(),
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const mockChart = makeMockChart();
    const cell = {
      id: "c1",
      symbol: PERP_INSTRUMENT.instrumentId,
      timeframe: "60",
      host,
      chart: mockChart,
      setSymbol: vi.fn(),
      setTimeframe: vi.fn(),
    };
    const mockWorkspace = {
      root: document.createElement("div"),
      replay: {
        state: { active: false, playing: false, cursorTime: null, remaining: 0 },
        bounds: null,
        on: () => () => {},
        stop: vi.fn(),
        start: vi.fn(),
        step: vi.fn(),
        play: vi.fn(),
        pause: vi.fn(),
        setSpeed: vi.fn(),
      },
      cells: () => [cell],
      active: cell,
      chart: mockChart,
      setTheme: vi.fn(),
      setLocale: vi.fn(),
      setLayout: vi.fn(),
      on: () => () => {},
      destroy: vi.fn(),
    } as unknown as VelaWorkspaceLike;

    const snapshotMeta = {
      snapshotId: "snap-pending",
      instrumentId: PERP_INSTRUMENT.instrumentId,
      timeframe: "1h" as Timeframe,
      cutoffTs: 1_700_005_000_000,
      reason: "RESEARCH_AUDIT" as const,
      sha256: "0".repeat(64),
      barCount: 0,
      derivativeCount: 0,
      createdTs: 1_700_005_000_000,
    };

    type ReplayResult = Awaited<ReturnType<NonNullable<TalariaGatewayClient["replaySnapshot"]>>>;
    let resolveReplay!: (value: ReplayResult) => void;
    const replaySnapshot = vi.fn(
      () =>
        new Promise<ReplayResult>((resolve) => {
          resolveReplay = resolve;
        }),
    );

    let capturedBridge: ReturnType<typeof cellBridge.attachVelaCoreBridge> | null = null;
    let exitSpy: ReturnType<typeof vi.spyOn> | null = null;
    const realAttach = cellBridge.attachVelaCoreBridge;
    const attachSpy = vi.spyOn(cellBridge, "attachVelaCoreBridge").mockImplementation((ws, deps) => {
      const handle = realAttach(ws, deps);
      capturedBridge = handle;
      exitSpy = vi.spyOn(handle, "exitSnapshotReplay");
      return handle;
    });

    const gateway = makeMinimalGatewayClient({
      getSnapshot: vi.fn(async () => snapshotMeta),
      replaySnapshot,
    });

    const { rerender, unmount } = render(
      <VelaWorkbenchHost
        gatewayClient={gateway}
        venues={VENUES}
        instruments={[PERP_INSTRUMENT, SPOT_INSTRUMENT]}
        theme="dark"
        locale="zh-CN"
        snapshotReplay={null}
        canMountWorkspace={() => true}
        createWorkspace={() => mockWorkspace}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("multi-tf-climate-hud")).toBeTruthy();
      expect(capturedBridge).not.toBeNull();
    });

    // Trigger snapshot replay whose replaySnapshot request stays pending
    rerender(
      <VelaWorkbenchHost
        gatewayClient={gateway}
        venues={VENUES}
        instruments={[PERP_INSTRUMENT, SPOT_INSTRUMENT]}
        theme="dark"
        locale="zh-CN"
        snapshotReplay={{ snapshotId: "snap-pending" }}
        canMountWorkspace={() => true}
        createWorkspace={() => mockWorkspace}
      />,
    );

    await waitFor(() => {
      expect(replaySnapshot).toHaveBeenCalledTimes(1);
    });
    // HUD must stay hidden while entering/pending
    expect(screen.queryByTestId("multi-tf-climate-hud")).toBeNull();

    // Clear snapshotId while replaySnapshot is still in flight -> must invoke exitSnapshotReplay immediately
    rerender(
      <VelaWorkbenchHost
        gatewayClient={gateway}
        venues={VENUES}
        instruments={[PERP_INSTRUMENT, SPOT_INSTRUMENT]}
        theme="dark"
        locale="zh-CN"
        snapshotReplay={null}
        canMountWorkspace={() => true}
        createWorkspace={() => mockWorkspace}
      />,
    );

    await waitFor(() => {
      expect(exitSpy).toHaveBeenCalledTimes(1);
    });

    // Late resolution of the cancelled replaySnapshot must NOT enter read-only snapshot replay state
    await act(async () => {
      resolveReplay({
        snapshot: snapshotMeta,
        bars: [],
        derivatives: [],
        overlays: [],
        signals: [],
        seriesByPlugin: {},
        seriesMetaByPlugin: {},
        parameterSource: "SNAPSHOT_CONTEXT",
        pluginWarnings: [],
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(capturedBridge!.getSnapshotReplayState().active).toBe(false);
    expect(capturedBridge!.getSnapshotReplayState().snapshotId).toBeNull();
    expect(screen.getByTestId("multi-tf-climate-hud")).toBeTruthy();

    unmount();
    attachSpy.mockRestore();

    // Verify HUD stays hidden specifically during phase: "entering" and phase: "exiting"
    let snapshotListener: ((state: cellBridge.SnapshotReplayState) => void) | null = null;
    let fakeSnapState: cellBridge.SnapshotReplayState = {
      active: false,
      phase: "idle",
      cellId: null,
      snapshotId: null,
      snapshot: null,
      parameterSource: null,
      pluginContext: [],
      pluginWarnings: [],
      triggerBarTs: null,
      triggerPrice: null,
      triggerLabel: null,
      locked: false,
      previousContext: null,
    };
    const emitSnapState = (next: cellBridge.SnapshotReplayState) => {
      fakeSnapState = next;
      snapshotListener?.(next);
    };

    const phaseAttachSpy = vi
      .spyOn(cellBridge, "attachVelaCoreBridge")
      .mockImplementation((ws, deps) => {
        const handle = realAttach(ws, deps);
        snapshotListener = deps.onSnapshotReplayChange ?? null;
        return Object.assign(handle, {
          getSnapshotReplayState: () => fakeSnapState,
          enterSnapshotReplay: vi.fn(async () => fakeSnapState),
          exitSnapshotReplay: vi.fn(async () => fakeSnapState),
        });
      });

    render(
      <VelaWorkbenchHost
        gatewayClient={gateway}
        venues={VENUES}
        instruments={[PERP_INSTRUMENT, SPOT_INSTRUMENT]}
        theme="dark"
        locale="zh-CN"
        snapshotReplay={null}
        canMountWorkspace={() => true}
        createWorkspace={() => mockWorkspace}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("multi-tf-climate-hud")).toBeTruthy();
    });

    act(() => {
      emitSnapState({ ...fakeSnapState, active: false, phase: "entering", snapshotId: "snap-pending" });
    });
    expect(screen.queryByTestId("multi-tf-climate-hud")).toBeNull();

    act(() => {
      emitSnapState({ ...fakeSnapState, active: true, phase: "exiting", snapshotId: "snap-pending" });
    });
    expect(screen.queryByTestId("multi-tf-climate-hud")).toBeNull();

    act(() => {
      emitSnapState({ ...fakeSnapState, active: false, phase: "idle", snapshotId: null });
    });
    await waitFor(() => {
      expect(screen.getByTestId("multi-tf-climate-hud")).toBeTruthy();
    });

    phaseAttachSpy.mockRestore();
  });
});
