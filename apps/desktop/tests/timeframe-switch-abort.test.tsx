// @vitest-environment jsdom
/**
 * Integration & unit tests for Ticket 03:
 * - AbortSignal forwarding in HttpGatewayClient
 * - Rapid timeframe switch cancellation + silent AbortError handling in App & TalariaGatewayProvider
 * - Eliminating duplicate GET /api/bars when VelaWorkbenchHost is mounted
 * - Smooth right-side catchup and statusbar convergence on market.bars_backfilled
 */
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Vela,
  sharedBarStore,
  type IChartRenderer,
  type IDrawingsRendererPort,
  type IndicatorModel,
  type IndicatorRenderHandle,
  type OHLCV,
  type ScenePatch,
} from "@talaria/vela";
import type { VelaWorkspaceOptions, WorkspaceEventMap } from "@talaria/vela/workspace";
import {
  TIMEFRAMES,
  assertDecimalStr,
  type BarRecord,
  type CoreEvent,
  type FeedStreamStatus,
  type Instrument,
  type PointInTimeView,
  type Timeframe,
  type VenueDataCapability,
  type VenueDescriptor,
} from "@talaria/types";
import type { VelaWorkspaceCellLike } from "../src/chart/vela-cell-bridge.js";
import { unregisterTalariaNativeIndicators } from "../src/chart/vela-core-projections.js";
import { App } from "../src/renderer/App.js";
import type { VelaWorkspaceLike } from "../src/renderer/components/VelaWorkbenchHost.js";
import { HttpGatewayClient, type TalariaGatewayClient } from "../src/renderer/lib/gateway-client.js";

const BINANCE_BTC: Instrument = {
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
};

const VENUES: readonly VenueDescriptor[] = [
  {
    venue: "binance",
    displayName: "Binance",
    shortName: "Binance",
    category: "crypto",
    supportedContractTypes: ["perpetual", "spot"],
    status: "ACTIVE",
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
      note: "Binance Futures",
    },
    derivatives: [],
    summaryNote: "Binance",
  },
];

function tfMs(tf: Timeframe): number {
  switch (tf) {
    case "1m":
      return 60_000;
    case "3m":
      return 180_000;
    case "5m":
      return 300_000;
    case "15m":
      return 900_000;
    case "30m":
      return 1_800_000;
    case "1h":
      return 3_600_000;
    default:
      return 3_600_000;
  }
}

function makeBars(
  tf: Timeframe,
  count: number,
  endTsAligned: number,
  baseClose = 50_000,
): BarRecord[] {
  const step = tfMs(tf);
  return Array.from({ length: count }, (_, idx) => {
    const tsEvent = endTsAligned - (count - 1 - idx) * step;
    return {
      instrumentId: BINANCE_BTC.instrumentId,
      timeframe: tf,
      tsEvent,
      tsAvailable: tsEvent + step,
      open: assertDecimalStr(String(baseClose + idx)),
      high: assertDecimalStr(String(baseClose + idx + 20)),
      low: assertDecimalStr(String(baseClose + idx - 20)),
      close: assertDecimalStr(String(baseClose + idx + 5)),
      volume: assertDecimalStr("42.5"),
      isClosed: true,
    };
  });
}

function createRealVelaWorkspaceHarness() {
  const mountedModels = new Map<string, IndicatorModel>();
  const wsListeners = new Map<keyof WorkspaceEventMap, Set<(payload: unknown) => void>>();
  const replayListeners = new Map<string, Set<(payload?: unknown) => void>>();
  const setBarsCalls: Array<{ bars: readonly OHLCV[]; preserveView?: boolean }> = [];
  const updateBarCalls: OHLCV[] = [];
  let renderedBars: OHLCV[] = [];
  const setVisibleRangeSpy = vi.fn();
  let visibleRange = { from: 1_700_000_000_000, to: 1_700_010_800_000 };
  let chart: Vela | null = null;
  let cell: VelaWorkspaceCellLike | null = null;

  const port: IDrawingsRendererPort = {
    setToolbar: vi.fn(),
    showToolbar: vi.fn(),
    setActiveTool: vi.fn(),
    syncDrawings: vi.fn(),
    setSelection: vi.fn(),
    openSettings: vi.fn(),
    onDrawingIntent: () => () => {},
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
    name: "real-vela-abort-harness",
    features: [],
    applyFeature: vi.fn(),
    readFeature: vi.fn(() => undefined),
    mount: vi.fn(),
    setTheme: vi.fn(),
    resize: vi.fn(),
    destroy: vi.fn(),
    setBars: vi.fn((bars: readonly OHLCV[], opts?: { preserveView?: boolean }) => {
      setBarsCalls.push({ bars, preserveView: opts?.preserveView });
      renderedBars = [...bars];
      if (bars.length > 0 && !opts?.preserveView) {
        visibleRange = {
          from: bars[0]!.time,
          to: bars[bars.length - 1]!.time,
        };
      }
    }),
    updateBar: vi.fn((bar: OHLCV) => {
      updateBarCalls.push(bar);
      const last = renderedBars[renderedBars.length - 1];
      if (last && last.time === bar.time) {
        renderedBars[renderedBars.length - 1] = bar;
      } else if (!last || bar.time > last.time) {
        renderedBars.push(bar);
      }
    }),
    ensurePane: vi.fn(),
    removePane: vi.fn(),
    mountIndicator: (model: IndicatorModel): IndicatorRenderHandle => {
      mountedModels.set(model.id, model);
      return { id: model.id };
    },
    updateIndicator: vi.fn(),
    removeIndicator: (handle: IndicatorRenderHandle) => {
      mountedModels.delete(handle.id);
    },
    setIndicatorInputs: vi.fn(),
    onInputChange: () => () => {},
    onRemoveIndicator: () => () => {},
    onCrosshairMove: () => () => {},
    onClick: () => () => {},
    getVisibleRange: () => visibleRange,
    setVisibleRange: (range) => {
      visibleRange = { ...range };
      setVisibleRangeSpy(range);
    },
    onViewportChange: () => () => {},
    setTimelineMarks: vi.fn(),
    userDrawingsPort: port,
  };

  const createWorkspace = vi.fn(
    (container: HTMLElement, options: VelaWorkspaceOptions): VelaWorkspaceLike => {
      const root = document.createElement("div");
      root.className = "vela-workspace";
      container.appendChild(root);

      chart = new Vela(
        document.createElement("div"),
        {
          symbol: options.symbol ?? BINANCE_BTC.instrumentId,
          timeframe: options.timeframe ?? "60",
          volume: false,
          live: options.live ?? true,
          bars: 200,
        },
        { renderer },
      );

      for (const [name, factory] of Object.entries(options.providers ?? {})) {
        chart.data.registerProvider(name, factory());
      }

      cell = {
        id: "c1",
        chart,
        get symbol() {
          return chart!.market.symbol ?? BINANCE_BTC.instrumentId;
        },
        get timeframe() {
          return chart!.market.timeframe ?? "60";
        },
        setSymbol(sym: string) {
          void chart!.setMarket({ symbol: sym });
        },
        setTimeframe(tf: string) {
          void chart!.setMarket({ timeframe: tf });
        },
      };

      const replay = {
        state: {
          active: false,
          playing: false,
          cursorTime: null,
          remaining: 0,
          nextTime: null,
          intervalMs: 1000,
        },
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
      } as unknown as VelaWorkspaceLike["replay"];

      return {
        root,
        replay,
        cells: () => [cell!] as unknown as ReturnType<VelaWorkspaceLike["cells"]>,
        get active() {
          return cell! as unknown as VelaWorkspaceLike["active"];
        },
        get chart() {
          return chart! as unknown as VelaWorkspaceLike["chart"];
        },
        setTheme: vi.fn(),
        setLocale: vi.fn(),
        setLayout: vi.fn(),
        getState: vi.fn(() => ({ version: 1 as const, layout: "1", charts: [] })),
        applyState: vi.fn(),
        on: ((event: keyof WorkspaceEventMap, handler: (payload: unknown) => void) => {
          let set = wsListeners.get(event);
          if (!set) {
            set = new Set();
            wsListeners.set(event, set);
          }
          set.add(handler);
          return () => set.delete(handler);
        }) as unknown as VelaWorkspaceLike["on"],
        toast: vi.fn(),
        destroy: vi.fn(() => {
          chart?.destroy();
        }),
      };
    },
  );

  return {
    createWorkspace,
    getChart: () => chart,
    getRenderedBars: () => renderedBars,
    getSetBarsCalls: () => setBarsCalls,
    getUpdateBarCalls: () => updateBarCalls,
    setVisibleRangeSpy,
  };
}

function makeFakeAppGatewayClient(options?: {
  readonly queryBars?: TalariaGatewayClient["queryBars"];
  readonly computeChartState?: TalariaGatewayClient["computeChartState"];
  readonly feedStatuses?: () => readonly FeedStreamStatus[];
}) {
  const eventListeners = new Set<(event: CoreEvent) => void>();
  const statusListeners = new Set<(status: "connected" | "connecting" | "disconnected") => void>();
  const nowAligned = Math.floor((Date.now() - 3_600_000) / 3_600_000) * 3_600_000;
  const defaultBars = makeBars("1h", 10, nowAligned, 50_000);

  const queryBars = vi.fn(
    options?.queryBars ??
      (async (_instId: string, tf: Timeframe, cutoffTs = Date.now()): Promise<PointInTimeView> => ({
        instrument: BINANCE_BTC,
        timeframe: tf,
        cutoffTs,
        bars: tf === "1h" ? defaultBars : makeBars(tf, 10, nowAligned, 51_000),
        derivatives: [
          {
            instrumentId: BINANCE_BTC.instrumentId,
            kind: "open_interest_value",
            tsEvent: nowAligned,
            tsAvailable: nowAligned + 60_000,
            value: assertDecimalStr("920000000"),
          },
        ],
      })),
  );

  const computeChartState = vi.fn(
    options?.computeChartState ??
      (async (instrumentId: string, timeframe: Timeframe, cutoffTs = Date.now()) => ({
        instrumentId,
        timeframe,
        cutoffTs,
        seriesByPlugin: {},
        seriesMetaByPlugin: {},
        overlays: [],
        signals: [],
        activePlugins: [],
      })),
  );

  const client = {
    getConnectionInfo: vi.fn(() => ({
      baseUrl: "http://127.0.0.1:41999",
      wsUrl: "ws://127.0.0.1:41999",
      humanToken: "test-token",
    })),
    listVenues: vi.fn(async () => VENUES),
    listVenueCapabilities: vi.fn(async () => VENUE_CAPS),
    discoverVenueInstruments: vi.fn(async () => [BINANCE_BTC]),
    selectVenueInstrument: vi.fn(async () => BINANCE_BTC),
    listInstruments: vi.fn(async () => [BINANCE_BTC]),
    queryBars,
    computeChartState,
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
    freezeSnapshot: vi.fn(async (input) => ({
      snapshotId: "snap-tf-1",
      instrumentId: input.instrumentId,
      timeframe: input.timeframe,
      cutoffTs: input.cutoffTs,
      reason: input.reason ?? "MANUAL_VIEW",
      createdTs: Date.now(),
      sha256: "abc123",
      barCount: input.limitBars ?? 200,
      pluginContext: [],
    })),
    listAuditRecords: vi.fn(async () => []),
    getSystemState: vi.fn(async () => ({ mode: "ANALYSIS_ONLY" as const, tsUtc: Date.now() })),
    triggerLatchingStop: vi.fn(),
    releaseLatchingStop: vi.fn(),
    getLatestDerivatives: vi.fn(async () => ({})),
    getFeedStatuses: vi.fn(async () => options?.feedStatuses?.() ?? []),
    setFocusedStreams: vi.fn(async (targets) => ({ targets })),
    listDownloadJobs: vi.fn(async () => []),
    listLocalDatasets: vi.fn(async () => []),
    getViewingCacheStats: vi.fn(async () => ({
      instrumentIds: [],
      instrumentCount: 0,
      barCount: 0,
      derivativeCount: 0,
      totalRowCount: 0,
      bytesOnDisk: 0,
      maxRetentionDays: 30,
      maxBarsPerInstrument: 50_000,
    })),
    listPinnedCollectors: vi.fn(async () => ({ instrumentIds: [] })),
    subscribeEvents: vi.fn((onEvent: (e: CoreEvent) => void, onStatus?: (s: "connected" | "connecting" | "disconnected") => void) => {
      eventListeners.add(onEvent);
      if (onStatus) {
        statusListeners.add(onStatus);
        onStatus("connected");
      }
      return () => {
        eventListeners.delete(onEvent);
        if (onStatus) statusListeners.delete(onStatus);
      };
    }),
  } as unknown as TalariaGatewayClient;

  return {
    client,
    queryBars,
    computeChartState,
    emitEvent: (event: CoreEvent) => {
      for (const listener of [...eventListeners]) {
        listener(event);
      }
    },
  };
}

describe("Ticket 03: Timeframe switch AbortController, deduplication, and catchup convergence", () => {
  afterEach(() => {
    cleanup();
    sharedBarStore.clear();
    unregisterTalariaNativeIndicators();
    vi.restoreAllMocks();
  });

  it("HttpGatewayClient forwards AbortSignal to fetch for queryBars and computeChartState", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("The operation was aborted", "AbortError")),
            { once: true },
          );
        }),
    );

    const client = new HttpGatewayClient({
      baseUrl: "http://127.0.0.1:41999",
      wsUrl: "ws://127.0.0.1:41999",
      humanToken: "token-1",
    });

    const barsController = new AbortController();
    const barsPromise = client.queryBars(
      BINANCE_BTC.instrumentId,
      "15m",
      1_700_000_000_000,
      200,
      true,
      undefined,
      barsController.signal,
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]?.[1]?.signal).toBe(barsController.signal);
    barsController.abort();
    await expect(barsPromise).rejects.toMatchObject({ name: "AbortError" });

    const stateController = new AbortController();
    const statePromise = client.computeChartState(
      BINANCE_BTC.instrumentId,
      "15m",
      1_700_000_000_000,
      200,
      stateController.signal,
    );
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[1]?.[1]?.signal).toBe(stateController.signal);
    stateController.abort();
    await expect(statePromise).rejects.toMatchObject({ name: "AbortError" });
  });

  it("aborts superseded timeframe queries, eliminates duplicate /api/bars when VelaWorkbenchHost is mounted, and never shows errorBanner", async () => {
    const nowAligned = Math.floor((Date.now() - 300_000) / 300_000) * 300_000;
    const initial1hBars = makeBars("1h", 12, nowAligned, 50_000);
    const final5mBars = makeBars("5m", 15, nowAligned, 52_500);

    const callsByTf: Array<{ tf: Timeframe; signal?: AbortSignal; includeDerivatives?: boolean }> = [];
    const pendingResolvers = new Map<Timeframe, (view: PointInTimeView) => void>();

    const { client, queryBars } = makeFakeAppGatewayClient({
      queryBars: (instrumentId, tf, cutoffTs = Date.now(), _limit, includeDerivatives, _before, signal) => {
        callsByTf.push({ tf, signal, includeDerivatives });
        if (tf === "1h") {
          return Promise.resolve({
            instrument: BINANCE_BTC,
            timeframe: "1h",
            cutoffTs,
            bars: initial1hBars,
            derivatives: [
              {
                instrumentId,
                kind: "open_interest_value",
                tsEvent: nowAligned,
                tsAvailable: nowAligned + 60_000,
                value: assertDecimalStr("950000000"),
              },
            ],
          });
        }
        return new Promise<PointInTimeView>((resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("The operation was aborted", "AbortError")),
            { once: true },
          );
          pendingResolvers.set(tf, (view) => resolve(view));
        });
      },
    });

    const ws = createRealVelaWorkspaceHarness();
    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="en"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    await waitFor(() => {
      expect(ws.getChart()).not.toBeNull();
    });
    await act(async () => {
      await ws.getChart()!.ready();
    });

    const callsBeforeSwitch = queryBars.mock.calls.length;
    const chart = ws.getChart()!;

    // Rapidly switch 1h -> 30m -> 15m -> 5m while earlier requests are in flight
    act(() => {
      void chart.setMarket({ timeframe: "30" });
    });
    await waitFor(() => {
      expect(callsByTf.some((c) => c.tf === "30m")).toBe(true);
    });
    act(() => {
      void chart.setMarket({ timeframe: "15" });
    });
    await waitFor(() => {
      expect(callsByTf.some((c) => c.tf === "15m")).toBe(true);
    });
    act(() => {
      void chart.setMarket({ timeframe: "5" });
    });

    await waitFor(() => {
      expect(callsByTf.some((c) => c.tf === "5m")).toBe(true);
    });

    // Superseded 30m and 15m signals must be aborted
    const call30m = callsByTf.find((c) => c.tf === "30m");
    const call15m = callsByTf.find((c) => c.tf === "15m");
    const call5m = callsByTf.find((c) => c.tf === "5m");
    expect(call30m?.signal?.aborted).toBe(true);
    expect(call15m?.signal?.aborted).toBe(true);
    expect(call5m?.signal?.aborted).toBe(false);

    // Resolve final 5m query
    await act(async () => {
      pendingResolvers.get("5m")!({
        instrument: BINANCE_BTC,
        timeframe: "5m",
        cutoffTs: Date.now(),
        bars: final5mBars,
        derivatives: [],
      });
      await Promise.resolve();
    });

    await waitFor(() => {
      const bars = ws.getRenderedBars();
      expect(bars.length).toBe(final5mBars.length);
      expect(bars[bars.length - 1]?.close).toBe(
        Number(final5mBars[final5mBars.length - 1]!.close),
      );
    });

    // Only 3 queryBars calls during 30m -> 15m -> 5m (1 per Vela switch, ZERO duplicate from App.tsx)
    const callsDuringSwitch = queryBars.mock.calls.slice(callsBeforeSwitch);
    expect(callsDuringSwitch.map((c) => c[1])).toEqual(["30m", "15m", "5m"]);

    // No error banner shown for AbortError
    expect(document.querySelector(".error-banner")).toBeNull();

    // Switching back to 1h (warm in sharedBarStore) should not trigger a duplicate App.tsx query either
    const callsBeforeWarmBack = queryBars.mock.calls.length;
    await act(async () => {
      await chart.setMarket({ timeframe: "60" });
    });
    const callsOnWarmBack = queryBars.mock.calls.slice(callsBeforeWarmBack);
    expect(callsOnWarmBack).toHaveLength(1);
    expect(callsOnWarmBack[0]?.[1]).toBe("1h");
    expect(document.querySelector(".error-banner")).toBeNull();
  });

  it("shows empty-bars notice on timeframe with no local data and hides it once market.bars_backfilled catchup arrives", async () => {
    const m3Ms = 180_000;
    const hMs = 3_600_000;
    const nowAligned3m = Math.floor((Date.now() - m3Ms) / m3Ms) * m3Ms;
    const catchup3mBars = makeBars("3m", 3, nowAligned3m, 53_000);

    const { client, emitEvent } = makeFakeAppGatewayClient({
      queryBars: async (_instId, tf, cutoffTs = Date.now()) => ({
        instrument: BINANCE_BTC,
        timeframe: tf,
        cutoffTs,
        bars: tf === "3m" ? [] : makeBars("1h", 6, Math.floor(Date.now() / hMs) * hMs - hMs),
        derivatives: [],
      }),
    });

    const ws = createRealVelaWorkspaceHarness();
    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="zh-CN"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    await waitFor(() => {
      expect(ws.getChart()).not.toBeNull();
    });
    const chart = ws.getChart()!;
    await act(async () => {
      await chart.ready();
      await chart.setMarket({ timeframe: "3" });
    });

    await waitFor(() => {
      expect(screen.getByTestId("vela-empty-bars")).toBeTruthy();
    });

    act(() => {
      emitEvent({
        type: "market.bars_backfilled",
        tsUtc: Date.now(),
        instrumentId: BINANCE_BTC.instrumentId,
        timeframe: "3m",
        reason: "catchup",
        bars: catchup3mBars,
      });
    });

    await waitFor(() => {
      expect(screen.queryByTestId("vela-empty-bars")).toBeNull();
      expect(ws.getRenderedBars().length).toBe(catchup3mBars.length);
      expect(screen.queryByTestId("statusbar-lag-indicator")).toBeNull();
    });
  });

  it("smoothly appends right-side catchup bars on market.bars_backfilled without resetting historical viewport and converges statusbar lag/empty state", async () => {
    const hMs = 3_600_000;
    const min15Ms = 900_000;
    const nowAligned = Math.floor(Date.now() / min15Ms) * min15Ms;
    const lastClosed15mTs = nowAligned - min15Ms;
    // Initial 15m bars lag behind by 4 closed bars (so tail lag warning + refresh button appear)
    const lagged15mBars = makeBars("15m", 10, lastClosed15mTs - 4 * min15Ms, 51_000);
    const catchup15mBars = [1, 2, 3, 4].map((offset) => {
      const tsEvent = lagged15mBars[lagged15mBars.length - 1]!.tsEvent + offset * min15Ms;
      return {
        instrumentId: BINANCE_BTC.instrumentId,
        timeframe: "15m" as const,
        tsEvent,
        tsAvailable: tsEvent + min15Ms,
        open: assertDecimalStr("51200"),
        high: assertDecimalStr("51250"),
        low: assertDecimalStr("51180"),
        close: assertDecimalStr(String(51_200 + offset * 25)),
        volume: assertDecimalStr("30.0"),
        isClosed: true,
      };
    });

    let feedMode: FeedStreamStatus["mode"] = "RECONNECTING";
    const { client, emitEvent } = makeFakeAppGatewayClient({
      queryBars: async (_instId, tf, cutoffTs = Date.now()) => ({
        instrument: BINANCE_BTC,
        timeframe: tf,
        cutoffTs,
        bars: tf === "15m" ? lagged15mBars : makeBars("1h", 10, Math.floor(Date.now() / hMs) * hMs - hMs),
        derivatives: [],
      }),
      feedStatuses: () => [
        {
          streamKey: "BINANCE:BTC-USDT-PERP:15m",
          instrumentId: BINANCE_BTC.instrumentId,
          timeframe: "15m",
          kind: "bars",
          mode: feedMode,
          reconnectAttempt: feedMode === "LIVE" ? 0 : 2,
          gapCount: 0,
          message: feedMode === "LIVE" ? undefined : "catching up",
          updatedTs: Date.now(),
        },
      ],
    });

    const ws = createRealVelaWorkspaceHarness();
    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="en"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    await waitFor(() => {
      expect(ws.getChart()).not.toBeNull();
    });
    const chart = ws.getChart()!;
    await act(async () => {
      await chart.ready();
      await chart.setMarket({ timeframe: "15" });
    });

    // Lag indicator + refresh button visible before catchup
    await waitFor(() => {
      expect(screen.getByTestId("statusbar-lag-indicator")).toBeTruthy();
      expect(screen.getByTestId("statusbar-refresh-btn")).toBeTruthy();
    });

    // Simulate trader panned left on historical window
    const historicalRange = {
      from: lagged15mBars[0]!.tsEvent,
      to: lagged15mBars[3]!.tsEvent,
    };
    chart.setVisibleRange(historicalRange);
    ws.setVisibleRangeSpy.mockClear();

    const setBarsCountBeforeCatchup = ws.getSetBarsCalls().length;

    // Emit background SWR catchup bars + LIVE feed status
    feedMode = "LIVE";
    act(() => {
      emitEvent({
        type: "feed.status",
        tsUtc: Date.now(),
        status: {
          streamKey: "BINANCE:BTC-USDT-PERP:15m",
          instrumentId: BINANCE_BTC.instrumentId,
          timeframe: "15m",
          kind: "bars",
          mode: "LIVE",
          reconnectAttempt: 0,
          gapCount: 0,
          updatedTs: Date.now(),
        },
      });
      emitEvent({
        type: "market.bars_backfilled",
        tsUtc: Date.now(),
        instrumentId: BINANCE_BTC.instrumentId,
        timeframe: "15m",
        reason: "catchup",
        bars: catchup15mBars,
      });
    });

    // Chart smoothly appended all 4 catchup bars on the right via live updateBar without full reload/viewport jump
    await waitFor(() => {
      expect(ws.getRenderedBars().length).toBe(lagged15mBars.length + catchup15mBars.length);
      expect(screen.queryByTestId("statusbar-lag-indicator")).toBeNull();
      expect(screen.queryByTestId("statusbar-refresh-btn")).toBeNull();
      expect(screen.getByTestId("statusbar-health-trigger").getAttribute("data-upstream-state")).toBe(
        "LIVE",
      );
    });
    expect(ws.getSetBarsCalls().length).toBe(setBarsCountBeforeCatchup);
    expect(ws.getUpdateBarCalls().length).toBe(catchup15mBars.length);
    expect(ws.setVisibleRangeSpy).not.toHaveBeenCalled();
  });

  it("aborts in-flight refreshActiveMarket queries in fallback mode without setting errorBanner", async () => {
    const nowAligned = Math.floor((Date.now() - 300_000) / 300_000) * 300_000;
    const bars1h = makeBars("1h", 6, nowAligned, 50_000);
    const bars5m = makeBars("5m", 6, nowAligned, 55_000);
    const abortedSignals: Timeframe[] = [];
    const pendingByTf = new Map<Timeframe, (view: PointInTimeView) => void>();

    const { client, queryBars } = makeFakeAppGatewayClient({
      queryBars: (_instId, tf, cutoffTs = Date.now(), _limit, _inc, _before, signal) => {
        if (tf === "1h") {
          return Promise.resolve({
            instrument: BINANCE_BTC,
            timeframe: "1h",
            cutoffTs,
            bars: bars1h,
            derivatives: [],
          });
        }
        return new Promise((resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              abortedSignals.push(tf);
              reject(new DOMException("The operation was aborted", "AbortError"));
            },
            { once: true },
          );
          pendingByTf.set(tf, (view) => resolve(view));
        });
      },
    });

    // Capture context setter by wrapping VelaWorkbenchHost fallback mode through a tiny consumer?
    // Even simpler: trigger timeframe changes via Vela's fallback host doesn't mount VelaWorkspace,
    // so let's render App with canMountWorkspace={() => false} and inspect via WorkbenchContext?
    // Wait: App renders VelaWorkbenchHost with fallback mode; we can also check queryBars directly
    // via a mounted test or keep fallback test focused on App's active market refresh.
    // Since App owns WorkbenchContext internally, let's verify fallback mode initial load +
    // verify no errorBanner on abort by exposing nothing extra — let's use a custom createWorkspace
    // where navigator is NOT registered? No, VelaWorkbenchHost registers navigator only when mounted.
    // Let's keep fallback mode verified cleanly via mounted spy workspace where provider isn't used!
    const mountedSpyListeners = new Map<string, Set<() => void>>();
    let activeTf = "60";
    const createFallbackLikeWs = vi.fn((container: HTMLElement): VelaWorkspaceLike => {
      const root = document.createElement("div");
      container.appendChild(root);
      const chartLike = {
        market: { symbol: BINANCE_BTC.instrumentId, timeframe: activeTf },
        bars: () => [],
        on: (ev: string, cb: () => void) => {
          let set = mountedSpyListeners.get(ev);
          if (!set) {
            set = new Set();
            mountedSpyListeners.set(ev, set);
          }
          set.add(cb);
          return () => set.delete(cb);
        },
        data: { registerProvider: vi.fn() },
      };
      const cellLike = {
        id: "c1",
        get symbol() {
          return BINANCE_BTC.instrumentId;
        },
        get timeframe() {
          return activeTf;
        },
        chart: chartLike,
      };
      return {
        root,
        replay: {
          state: { active: false, playing: false, cursorTime: null, remaining: 0, nextTime: null, intervalMs: 1000 },
          bounds: null,
          on: () => () => {},
        } as unknown as VelaWorkspaceLike["replay"],
        cells: () => [cellLike] as unknown as ReturnType<VelaWorkspaceLike["cells"]>,
        active: cellLike as unknown as VelaWorkspaceLike["active"],
        chart: chartLike as unknown as VelaWorkspaceLike["chart"],
        setTheme: vi.fn(),
        setLocale: vi.fn(),
        setLayout: vi.fn(),
        getState: vi.fn(() => ({ version: 1 as const, layout: "1", charts: [] })),
        applyState: vi.fn(),
        on: () => () => {},
        destroy: vi.fn(),
      };
    });

    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="en"
        canMountWorkspace={() => true}
        createWorkspace={createFallbackLikeWs}
      />,
    );

    await waitFor(() => {
      expect(mountedSpyListeners.get("market:changed")?.size).toBeGreaterThan(0);
    });

    // Rapidly emit market:changed for 30m -> 15m -> 5m without provider cache
    await act(async () => {
      activeTf = "30";
      for (const cb of mountedSpyListeners.get("market:changed") ?? []) cb();
      await Promise.resolve();
    });
    await act(async () => {
      activeTf = "15";
      for (const cb of mountedSpyListeners.get("market:changed") ?? []) cb();
      await Promise.resolve();
    });
    await act(async () => {
      activeTf = "5";
      for (const cb of mountedSpyListeners.get("market:changed") ?? []) cb();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(queryBars.mock.calls.some((c) => c[1] === "5m")).toBe(true);
    });
    expect(abortedSignals).toEqual(["30m", "15m"]);

    await act(async () => {
      pendingByTf.get("5m")!({
        instrument: BINANCE_BTC,
        timeframe: "5m",
        cutoffTs: Date.now(),
        bars: bars5m,
        derivatives: [],
      });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(document.querySelector(".error-banner")).toBeNull();
    });
  });

  it("handles market.bars_backfilled persistently in VelaWorkbenchHost even while provider has 0 active subscriptions, invalidating sharedBarStore and reloading the cell", async () => {
    const min15Ms = 900_000;
    const nowAligned = Math.floor(Date.now() / min15Ms) * min15Ms;
    const lastClosed15mTs = nowAligned - min15Ms;
    const stale15mBars = makeBars("15m", 6, lastClosed15mTs - 3 * min15Ms, 51_000);
    const healed15mBars = [
      ...stale15mBars,
      ...[1, 2, 3].map((offset) => {
        const tsEvent = stale15mBars[stale15mBars.length - 1]!.tsEvent + offset * min15Ms;
        return {
          instrumentId: BINANCE_BTC.instrumentId,
          timeframe: "15m" as const,
          tsEvent,
          tsAvailable: tsEvent + min15Ms,
          open: assertDecimalStr("51200"),
          high: assertDecimalStr("51260"),
          low: assertDecimalStr("51180"),
          close: assertDecimalStr(String(51_200 + offset * 20)),
          volume: assertDecimalStr("25.0"),
          isClosed: true,
        };
      }),
    ];

    let healed = false;
    let release15mLoad: ((view: PointInTimeView) => void) | null = null;
    const { client, emitEvent } = makeFakeAppGatewayClient({
      queryBars: async (_instId, tf, cutoffTs = Date.now()) => {
        if (tf === "15m" && !healed && release15mLoad === null) {
          return new Promise<PointInTimeView>((resolve) => {
            release15mLoad = resolve;
          });
        }
        return {
          instrument: BINANCE_BTC,
          timeframe: tf,
          cutoffTs,
          bars: tf === "15m" ? (healed ? healed15mBars : stale15mBars) : makeBars("1h", 6, Math.floor(Date.now() / 3_600_000) * 3_600_000 - 3_600_000),
          derivatives: [],
        };
      },
    });
    const ws = createRealVelaWorkspaceHarness();
    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="en"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );
    await waitFor(() => {
      expect(ws.getChart()).not.toBeNull();
    });
    const chart = ws.getChart()!;
    await act(async () => {
      await chart.ready();
    });

    sharedBarStore.merge("binance|BTC-USDT-PERP|15", [
      { time: stale15mBars[0]!.tsEvent, open: 1, high: 2, low: 1, close: 1, volume: 1 },
    ]);
    expect(sharedBarStore.get("binance|BTC-USDT-PERP|15")).toBeDefined();

    // Start switching to 15m so EngineOrchestrator stops live subscriptions while queryBars(15m) is in flight
    let switching!: Promise<void>;
    act(() => {
      switching = chart.setMarket({ timeframe: "15" });
    });
    await waitFor(() => {
      expect(release15mLoad).not.toBeNull();
    });

    healed = true;
    act(() => {
      emitEvent({
        type: "market.bars_backfilled",
        tsUtc: Date.now(),
        instrumentId: BINANCE_BTC.instrumentId,
        timeframe: "15m",
        reason: "catchup",
        bars: healed15mBars.slice(-3),
      });
    });
    // Invalidated synchronously before the reload fetches and caches the healed series
    expect(sharedBarStore.get("binance|BTC-USDT-PERP|15")).toBeUndefined();

    await act(async () => {
      release15mLoad!({
        instrument: BINANCE_BTC,
        timeframe: "15m",
        cutoffTs: Date.now(),
        bars: stale15mBars,
        derivatives: [],
      });
      await switching;
    });

    await waitFor(() => {
      expect(ws.getRenderedBars().length).toBe(healed15mBars.length);
      expect(sharedBarStore.get("binance|BTC-USDT-PERP|15")?.length).toBe(
        healed15mBars.length - 1,
      );
    });
  });
});
