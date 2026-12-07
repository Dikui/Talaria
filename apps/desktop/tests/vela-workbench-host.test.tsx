// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { VelaWorkspaceOptions } from "@luxalgo/vela/workspace";
import {
  TIMEFRAMES,
  assertDecimalStr,
  type BarRecord,
  type Instrument,
  type PointInTimeView,
  type Timeframe,
  type VenueDataCapability,
  type VenueDescriptor,
} from "@talaria/types";
import { App } from "../src/renderer/App.js";
import {
  VelaWorkbenchHost,
  toVelaLocale,
  type VelaWorkspaceLike,
} from "../src/renderer/components/VelaWorkbenchHost.js";
import type { TalariaGatewayClient } from "../src/renderer/lib/gateway-client.js";

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class ResizeObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    };
  }
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

const VENUES: readonly VenueDescriptor[] = [
  {
    venue: "binance",
    displayName: "Binance",
    shortName: "Binance",
    category: "crypto",
    supportedContractTypes: ["perpetual", "spot"],
    status: "ACTIVE",
  },
  {
    venue: "okx",
    displayName: "OKX",
    shortName: "OKX",
    category: "crypto",
    supportedContractTypes: ["perpetual", "spot"],
    status: "ACTIVE",
  },
  {
    venue: "bybit",
    displayName: "Bybit",
    shortName: "Bybit",
    category: "crypto",
    supportedContractTypes: ["perpetual"],
    status: "RESERVED",
  },
];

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
    instrumentId: "OKX:BTC-USDT-PERP",
    venue: "okx",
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
];

const VENUE_CAPS: readonly VenueDataCapability[] = [
  {
    venue: "binance",
    displayName: "Binance",
    status: "ACTIVE",
    supportedContractTypes: ["perpetual", "spot"],
    bars: {
      supportedTimeframes: [...TIMEFRAMES],
      supportsTakerBuyInBars: true,
      note: "Binance",
    },
    derivatives: [],
    microstructure: [],
    summaryNote: "Binance",
  },
];

function makeSampleBars(instrumentId = "BINANCE:BTC-USDT-PERP"): BarRecord[] {
  const baseTs = 1_700_000_000_000;
  return [0, 1, 2, 3].map((i) => ({
    instrumentId,
    timeframe: "1h",
    tsEvent: baseTs + i * 3_600_000,
    tsAvailable: baseTs + (i + 1) * 3_600_000,
    open: assertDecimalStr(String(50000 + i * 20)),
    high: assertDecimalStr(String(50040 + i * 20)),
    low: assertDecimalStr(String(49980 + i * 20)),
    close: assertDecimalStr(String(50010 + i * 20)),
    volume: assertDecimalStr("25.0"),
    isClosed: true,
  }));
}

function makeFakeGatewayClient(instruments: readonly Instrument[] = INSTRUMENTS) {
  const sampleBars = makeSampleBars();
  const queryBars = vi.fn(
    async (
      instrumentId: string,
      timeframe: Timeframe,
      cutoffTs = Date.now(),
    ): Promise<PointInTimeView> => ({
      instrument:
        instruments.find((i) => i.instrumentId === instrumentId) ?? INSTRUMENTS[0]!,
      timeframe,
      cutoffTs,
      bars: sampleBars.map((b) => ({ ...b, instrumentId, timeframe })),
      derivatives: [],
    }),
  );

  const client = {
    getConnectionInfo: vi.fn(() => ({
      baseUrl: "http://127.0.0.1:41999",
      wsUrl: "ws://127.0.0.1:41999",
      humanToken: "test-token",
    })),
    listVenues: vi.fn(async () => VENUES),
    listVenueCapabilities: vi.fn(async () => VENUE_CAPS),
    discoverVenueInstruments: vi.fn(async (venue: string) =>
      instruments.filter((i) => i.venue === venue),
    ),
    selectVenueInstrument: vi.fn(
      async (_venue: string, instrumentId: string) =>
        instruments.find((i) => i.instrumentId === instrumentId) ?? INSTRUMENTS[0]!,
    ),
    listInstruments: vi.fn(async () => instruments),
    queryBars,
    computeChartState: vi.fn(async (instrumentId: string, timeframe: Timeframe, cutoffTs = Date.now()) => ({
      instrumentId,
      timeframe,
      cutoffTs,
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [],
      signals: [],
      activePlugins: [],
    })),
    listPlugins: vi.fn(async () => []),
    setPluginConfig: vi.fn(),
    listOverlays: vi.fn(async () => []),
    upsertOverlay: vi.fn(),
    editOverlayAsHuman: vi.fn(),
    listDrafts: vi.fn(async () => []),
    reviewDraft: vi.fn(),
    listAlertRules: vi.fn(async () => []),
    upsertAlertRule: vi.fn(),
    disableAlertRule: vi.fn(),
    listAlertTriggers: vi.fn(async () => []),
    listSnapshots: vi.fn(async () => []),
    getSnapshot: vi.fn(async () => null),
    listAuditRecords: vi.fn(async () => []),
    getSystemState: vi.fn(async () => ({ mode: "ANALYSIS_ONLY" as const, tsUtc: Date.now() })),
    triggerLatchingStop: vi.fn(),
    releaseLatchingStop: vi.fn(),
    getLatestDerivatives: vi.fn(async () => ({})),
    getFeedStatuses: vi.fn(async () => []),
    setFocusedStreams: vi.fn(async (targets) => ({ targets })),
    listDownloadJobs: vi.fn(async () => []),
    listLocalDatasets: vi.fn(async () => []),
    getViewingCacheStats: vi.fn(async () => ({
      instrumentIds: [],
      instrumentCount: 0,
      barCount: 0,
      derivativeCount: 0,
      liquidationCount: 0,
      orderBookSummaryCount: 0,
      totalRowCount: 0,
      bytesOnDisk: 0,
      maxRetentionDays: 30,
      maxBarsPerInstrument: 50_000,
    })),
    getMicrostructureState: vi.fn(async (instrumentId: string) => ({
      instrumentId,
      latestOrderBook: null,
      recentLiquidations: [],
      coverage: null,
    })),
    listPinnedCollectors: vi.fn(async () => ({ instrumentIds: [] })),
    subscribeEvents: vi.fn(() => () => {}),
  } as unknown as TalariaGatewayClient;

  return { client, queryBars };
}

function createSpyWorkspace() {
  const replayListeners = new Map<string, Set<(payload?: unknown) => void>>();
  let replayActive = false;
  let replayPlaying = false;
  let replayCursor: number | null = null;
  let replayRemaining = 0;

  const emitReplay = (event: string, payload?: unknown) => {
    for (const cb of replayListeners.get(event) ?? []) {
      cb(payload);
    }
  };

  const setTheme = vi.fn();
  const setLocale = vi.fn();
  const setLayout = vi.fn();
  const destroy = vi.fn();
  const registerProvider = vi.fn();

  const replay = {
    start: vi.fn(async ({ from }: { from: number }) => {
      replayActive = true;
      replayPlaying = false;
      replayCursor = from;
      replayRemaining = 3;
      emitReplay("replay:start", { cursorTime: from, remaining: 3 });
    }),
    step: vi.fn(() => {
      if (!replayActive || replayRemaining <= 0) return false;
      replayCursor = (replayCursor ?? 1_700_000_000_000) + 3_600_000;
      replayRemaining -= 1;
      emitReplay("replay:step", { cursorTime: replayCursor, remaining: replayRemaining });
      return true;
    }),
    stepUpdate: vi.fn(() => true),
    play: vi.fn(() => {
      replayPlaying = true;
      emitReplay("replay:play", { intervalMs: 1000 });
    }),
    pause: vi.fn(() => {
      replayPlaying = false;
      emitReplay("replay:pause");
    }),
    stop: vi.fn(() => {
      replayActive = false;
      replayPlaying = false;
      replayCursor = null;
      replayRemaining = 0;
      emitReplay("replay:end", { reason: "stopped" });
    }),
    get state() {
      return {
        active: replayActive,
        playing: replayPlaying,
        cursorTime: replayCursor,
        remaining: replayRemaining,
        nextTime: replayCursor ? replayCursor + 3_600_000 : null,
        intervalMs: 1000,
      };
    },
    get bounds() {
      return { first: 1_700_000_000_000, last: 1_700_010_800_000 };
    },
    on: vi.fn((event: string, cb: (payload?: unknown) => void) => {
      let set = replayListeners.get(event);
      if (!set) {
        set = new Set();
        replayListeners.set(event, set);
      }
      set.add(cb);
      return () => set.delete(cb);
    }),
  };

  let capturedOptions: VelaWorkspaceOptions | null = null;
  const createWorkspace = vi.fn(
    (container: HTMLElement, options: VelaWorkspaceOptions): VelaWorkspaceLike => {
      capturedOptions = options;
      const root = document.createElement("div");
      root.className = "vela-workspace";
      container.appendChild(root);

      const cells = [
        {
          id: "c1",
          symbol: options.cells?.c1?.symbol ?? "BINANCE:BTC-USDT-PERP",
          timeframe: options.cells?.c1?.timeframe ?? "60",
          chart: {
            on: vi.fn(() => () => {}),
            data: { registerProvider },
          },
        },
        {
          id: "c2",
          symbol: options.cells?.c2?.symbol ?? "OKX:BTC-USDT-PERP",
          timeframe: options.cells?.c2?.timeframe ?? "15",
          chart: {
            on: vi.fn(() => () => {}),
            data: { registerProvider },
          },
        },
      ];

      return {
        root,
        replay: replay as unknown as VelaWorkspaceLike["replay"],
        cells: () => cells as unknown as ReturnType<VelaWorkspaceLike["cells"]>,
        active: {
          ...cells[0]!,
          setSymbol: vi.fn(),
        } as unknown as VelaWorkspaceLike["active"],
        chart: cells[0]!.chart as unknown as VelaWorkspaceLike["chart"],
        setTheme,
        setLocale,
        setLayout,
        on: vi.fn(() => () => {}),
        destroy,
      };
    },
  );

  return {
    createWorkspace,
    getOptions: () => capturedOptions,
    setTheme,
    setLocale,
    replay,
    destroy,
  };
}

describe("VelaWorkbenchHost", () => {
  it("never imports @luxalgo/vela/providers/* or @luxalgo/vela-pinets", () => {
    const providerSrc = readFileSync(
      path.resolve(__dirname, "../src/chart/talaria-data-provider.ts"),
      "utf8",
    );
    const hostSrc = readFileSync(
      path.resolve(__dirname, "../src/renderer/components/VelaWorkbenchHost.tsx"),
      "utf8",
    );

    for (const src of [providerSrc, hostSrc]) {
      expect(src).not.toMatch(/@luxalgo\/vela\/providers\//);
      expect(src).not.toMatch(/@luxalgo\/vela-pinets/);
    }
  });

  it("mounts VelaWorkspace with gateway providers, multi-chart grid, sync, theme, and zh-Hans/en locale", async () => {
    const { client, queryBars } = makeFakeGatewayClient();
    const spy = createSpyWorkspace();

    const { rerender } = render(
      <VelaWorkbenchHost
        gatewayClient={client}
        venues={VENUES}
        venueCapabilities={VENUE_CAPS}
        instruments={INSTRUMENTS}
        theme="dark"
        locale="en"
        canMountWorkspace={() => true}
        createWorkspace={spy.createWorkspace}
      />,
    );

    expect(spy.createWorkspace).toHaveBeenCalledTimes(1);
    const opts = spy.getOptions()!;
    expect(opts.layout).toBe("4");
    expect(opts.sidebar).toBe(true);
    expect(opts.drawingToolbar).toBe(true);
    expect(opts.sync).toEqual({ crosshair: true, drawings: true });
    expect(opts.theme).toBe("dark");
    expect(opts.locale).toBe("en");
    expect(Object.keys(opts.providers ?? {}).sort()).toEqual(["binance", "okx"]);

    // Verify provider returned by factory routes strictly through gatewayClient
    const binanceProvider = opts.providers!.binance!();
    const bars = await binanceProvider.getBars("BTC-USDT-PERP", "60", { limit: 4 });
    expect(bars.length).toBe(4);
    expect(queryBars).toHaveBeenCalledWith(
      "BINANCE:BTC-USDT-PERP",
      "1h",
      expect.any(Number),
      4,
      false,
    );

    // Theme & locale live sync
    rerender(
      <VelaWorkbenchHost
        gatewayClient={client}
        venues={VENUES}
        venueCapabilities={VENUE_CAPS}
        instruments={INSTRUMENTS}
        theme="light"
        locale="zh-CN"
        canMountWorkspace={() => true}
        createWorkspace={spy.createWorkspace}
      />,
    );

    expect(spy.createWorkspace).toHaveBeenCalledTimes(1);
    expect(spy.setTheme).toHaveBeenCalledWith("light");
    expect(spy.setLocale).toHaveBeenCalledWith("zh-Hans");
    expect(toVelaLocale("zh-CN")).toBe("zh-Hans");
    expect(toVelaLocale("en")).toBe("en");
    expect(screen.getByTestId("vela-workbench-host").getAttribute("data-theme")).toBe("light");
    expect(screen.getByTestId("vela-workbench-host").getAttribute("data-locale")).toBe("zh-Hans");

    // Visible Apache-2.0 Vela attribution
    const attribution = screen.getByTestId("vela-attribution");
    expect(attribution.textContent).toContain("Vela");
    expect(attribution.textContent).toContain("Apache-2.0");
  });

  it("drives multi-chart workspace.replay controls", async () => {
    const { client } = makeFakeGatewayClient();
    const spy = createSpyWorkspace();

    render(
      <VelaWorkbenchHost
        gatewayClient={client}
        venues={VENUES}
        instruments={INSTRUMENTS}
        theme="dark"
        locale="en"
        canMountWorkspace={() => true}
        createWorkspace={spy.createWorkspace}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId("vela-replay-toggle"));
    });
    expect(spy.replay.start).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("vela-replay-play")).toBeTruthy();
    expect(screen.getByTestId("vela-replay-step")).toBeTruthy();

    fireEvent.click(screen.getByTestId("vela-replay-play"));
    expect(spy.replay.play).toHaveBeenCalledWith(1000);

    fireEvent.click(screen.getByTestId("vela-replay-step"));
    expect(spy.replay.step).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(screen.getByTestId("vela-replay-toggle"));
    });
    expect(spy.replay.stop).toHaveBeenCalledTimes(1);
  });

  it("renders empty-instruments state and headless fallback cleanly with attribution", () => {
    const { client } = makeFakeGatewayClient([]);
    const onOpenDownloads = vi.fn();

    render(
      <VelaWorkbenchHost
        gatewayClient={client}
        venues={VENUES}
        instruments={[]}
        theme="dark"
        locale="zh-CN"
        onOpenDownloads={onOpenDownloads}
        canMountWorkspace={() => false}
      />,
    );

    expect(screen.getByTestId("vela-empty-instruments")).toBeTruthy();
    expect(screen.getByTestId("vela-workspace-fallback")).toBeTruthy();
    expect(screen.getByTestId("vela-fallback-providers").textContent).toContain("binance, okx");
    expect(screen.getByTestId("vela-attribution").textContent).toContain("Apache-2.0");

    fireEvent.click(screen.getByText("历史数据下载"));
    expect(onOpenDownloads).toHaveBeenCalledTimes(1);
  });

  it("supports non-destructive toggle in App.tsx between legacy dockview shell and VelaWorkbenchHost", async () => {
    const { client } = makeFakeGatewayClient();
    render(<App gatewayClient={client} initialLocale="en" />);

    await waitFor(() => {
      expect(screen.getByTestId("instrument-picker-trigger")).toBeTruthy();
    });
    expect(screen.queryByTestId("vela-workbench-host")).toBeNull();

    // Toggle ON -> switches to VelaWorkbenchHost (falls back cleanly in jsdom)
    fireEvent.click(screen.getByTestId("vela-workspace-toggle"));
    await waitFor(() => {
      expect(screen.getByTestId("vela-workbench-host")).toBeTruthy();
    });
    expect(screen.queryByTestId("instrument-picker-trigger")).toBeNull();
    expect(screen.getByTestId("vela-attribution")).toBeTruthy();

    // Locale toggle continues to sync into VelaWorkbenchHost
    fireEvent.click(screen.getByTestId("locale-toggle"));
    expect(screen.getByTestId("vela-workbench-host").getAttribute("data-locale")).toBe("zh-Hans");

    // Toggle OFF -> restores legacy dockview shell intact
    fireEvent.click(screen.getByTestId("vela-workspace-toggle"));
    await waitFor(() => {
      expect(screen.getByTestId("instrument-picker-trigger")).toBeTruthy();
    });
    expect(screen.queryByTestId("vela-workbench-host")).toBeNull();
  });

  it("invokes onWorkspaceLifecycle on mount and runs returned cleanup on unmount", () => {
    const { client } = makeFakeGatewayClient();
    const spy = createSpyWorkspace();
    const lifecycleCleanup = vi.fn();
    const onWorkspaceLifecycle = vi.fn(() => lifecycleCleanup);

    const { unmount } = render(
      <VelaWorkbenchHost
        gatewayClient={client}
        venues={VENUES}
        instruments={INSTRUMENTS}
        theme="dark"
        locale="en"
        onWorkspaceLifecycle={onWorkspaceLifecycle}
        canMountWorkspace={() => true}
        createWorkspace={spy.createWorkspace}
      />,
    );

    expect(onWorkspaceLifecycle).toHaveBeenCalledTimes(1);
    expect(lifecycleCleanup).not.toHaveBeenCalled();

    unmount();
    expect(lifecycleCleanup).toHaveBeenCalledTimes(1);
  });
});
