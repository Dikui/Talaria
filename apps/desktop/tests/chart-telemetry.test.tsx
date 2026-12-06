// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import {
  assertDecimalStr,
  type BarRecord,
  type DerivativeKind,
  type DerivativeRecord,
  type Instrument,
  type LiquidationRecord,
  type OrderBookSummaryRecord,
  type Timeframe,
} from "@talaria/types";
import { ChartSurfaceAdapter } from "../src/chart/ChartSurfaceAdapter.js";
import { ChartSyncHub, type ChartCrosshairMoveEvent } from "../src/chart/chart-sync-hub.js";
import { ChartPane } from "../src/renderer/components/ChartPane.js";
import {
  WorkbenchContext,
  type ChartPaneBinding,
  type WorkbenchContextValue,
} from "../src/renderer/context/WorkbenchContext.js";
import {
  alignDerivativesToBar,
  buildDerivativeIndex,
  ensureSortedBars,
  formatOpenInterestReadout,
  mergeOrderBookSummaries,
  resolveBarLiquidations,
  resolveBarOrderBookSummary,
  resolveBasisRatioRaw,
  resolveHoveredBar,
  upsertLiveDerivativeRecord,
} from "../src/renderer/lib/chart-telemetry.js";
import { getWorkbenchMessages } from "../src/renderer/lib/i18n.js";

const INST_ID = "OKX:BTC-USDT-PERP";
const HOUR_MS = 3_600_000;
const BASE_TS = Date.UTC(2026, 11, 1, 0, 0, 0);

function makeBar(index: number, overrides: Partial<BarRecord> = {}): BarRecord {
  const timeframe: Timeframe = overrides.timeframe ?? "4h";
  const stepMs = timeframe === "1h" ? HOUR_MS : 4 * HOUR_MS;
  const tsEvent = overrides.tsEvent ?? BASE_TS + index * stepMs;
  return {
    instrumentId: overrides.instrumentId ?? INST_ID,
    timeframe,
    tsEvent,
    tsAvailable: overrides.tsAvailable ?? tsEvent + stepMs,
    open: overrides.open ?? assertDecimalStr(String(50000 + index * 100)),
    high: overrides.high ?? assertDecimalStr(String(50150 + index * 100)),
    low: overrides.low ?? assertDecimalStr(String(49900 + index * 100)),
    close: overrides.close ?? assertDecimalStr(String(50100 + index * 100)),
    volume: overrides.volume ?? assertDecimalStr("1000"),
    takerBuyVolume: overrides.takerBuyVolume ?? assertDecimalStr("600"),
    isClosed: overrides.isClosed ?? true,
  };
}

function makeDeriv(
  kind: DerivativeKind,
  tsEvent: number,
  value: string,
  overrides: Partial<DerivativeRecord> = {},
): DerivativeRecord {
  return {
    instrumentId: INST_ID,
    kind,
    tsEvent,
    tsAvailable: overrides.tsAvailable ?? tsEvent + 100,
    value: assertDecimalStr(value),
    ...overrides,
  };
}

function makeOrderBook(tsEvent: number, bestBid: string, bestAsk: string): OrderBookSummaryRecord {
  return {
    instrumentId: INST_ID,
    tsEvent,
    tsAvailable: tsEvent + 50,
    bestBid: assertDecimalStr(bestBid),
    bestAsk: assertDecimalStr(bestAsk),
    spreadBps: assertDecimalStr("0.50"),
    bidDepth05Pct: assertDecimalStr("1000000"),
    askDepth05Pct: assertDecimalStr("900000"),
    obi05Pct: assertDecimalStr("0.0526"),
    bidDepth20Pct: assertDecimalStr("4000000"),
    askDepth20Pct: assertDecimalStr("3800000"),
    obi20Pct: assertDecimalStr("0.0256"),
    wallBandPct: assertDecimalStr("0.05"),
    bidWallPrice: assertDecimalStr(String(Number(bestBid) - 100)),
    bidWallNotional: assertDecimalStr("500000"),
    askWallPrice: assertDecimalStr(String(Number(bestAsk) + 100)),
    askWallNotional: assertDecimalStr("450000"),
  };
}

function makeLiquidation(
  tsEvent: number,
  side: "long" | "short",
  notional: string,
): LiquidationRecord {
  return {
    instrumentId: INST_ID,
    tsEvent,
    tsAvailable: tsEvent + 20,
    side,
    price: assertDecimalStr("50000"),
    qty: assertDecimalStr("1"),
    notional: assertDecimalStr(notional),
    source: "ws",
  };
}

function makeMockContext(overrides: Partial<WorkbenchContextValue> = {}): WorkbenchContextValue {
  const instrument: Instrument = {
    instrumentId: INST_ID,
    venue: "okx",
    symbol: "BTC-USDT-SWAP",
    baseAsset: "BTC",
    quoteAsset: "USDT",
    contractType: "perpetual",
    priceTick: assertDecimalStr("0.1"),
    qtyStep: assertDecimalStr("0.01"),
    priceScale: 1,
    qtyScale: 2,
    fundingIntervalHours: 8,
    active: true,
  };

  return {
    instrumentId: INST_ID,
    activeInstrument: instrument,
    activeVenue: "okx",
    timeframe: "4h",
    venues: [
      {
        venue: "okx",
        displayName: "OKX",
        shortName: "OKX",
        category: "crypto",
        supportedContractTypes: ["perpetual", "spot"],
        status: "ACTIVE",
      },
    ],
    venueCapabilities: [],
    instruments: [instrument],
    theme: "dark",
    locale: "zh-CN",
    messages: getWorkbenchMessages("zh-CN"),
    wsStatus: "connected",
    systemMode: "ACTIVE",
    keepDaemonOnClose: false,
    loading: false,
    loadingMoreHistory: false,
    hasMoreHistory: false,
    loadedMarket: { instrumentId: INST_ID, timeframe: "4h" },
    errorBanner: null,
    bars: [],
    seriesByPlugin: {},
    seriesMetaByPlugin: {},
    latestDerivatives: {},
    derivatives: [],
    orderBookSummaries: [],
    liquidations: [],
    latestOrderBook: null,
    recentLiquidations: [],
    microstructureCoverage: null,
    pinnedCollectors: [],
    feedStatuses: [],
    downloadJobs: [],
    localDatasets: [],
    viewingCacheStats: null,
    overlays: [],
    filteredOverlays: [],
    activeSources: ["DETERMINISTIC"],
    activeKindGroups: ["KEY_LEVEL"],
    plugins: [],
    drafts: [],
    alerts: [],
    triggers: [],
    audits: [],
    inspectedSnapshot: null,
    setInstrumentId: () => {},
    setTimeframe: () => {},
    discoverVenueInstruments: async () => [],
    selectInstrumentFromVenue: async () => {},
    setLocale: () => {},
    toggleLocale: () => {},
    toggleTheme: () => {},
    toggleKeepDaemonOnClose: async () => {},
    toggleSourceFilter: () => {},
    toggleKindGroupFilter: () => {},
    togglePlugin: async () => {},
    addHumanKeyLevel: async () => {},
    editOverlayAsHuman: async () => {},
    reviewDraft: async () => {},
    createAlertRule: async () => {},
    disableAlertRule: async () => {},
    inspectSnapshot: async () => {},
    clearInspectedSnapshot: () => {},
    triggerLatchingStop: async () => {},
    releaseLatchingStop: async () => {},
    openDownloadsModal: () => {},
    enqueueDownloadJob: async () => {
      throw new Error("not implemented");
    },
    controlDownloadJob: async () => {},
    refreshLocalDatasets: async () => {},
    syncLocalDatasets: async () => ({
      enqueuedJobs: [],
      skippedUpToDate: [],
    }),
    togglePinnedCollector: async () => {},
    refreshAll: async () => {},
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("chart-telemetry helpers", () => {
  it("resolves exact bar, cross-timeframe in-window bar, 1M calendar bar, unsorted input, and null off-range", () => {
    const bars = [makeBar(2), makeBar(0), makeBar(1)];
    const sorted = ensureSortedBars(bars);
    expect(sorted.map((b) => b.tsEvent)).toEqual([
      BASE_TS,
      BASE_TS + 4 * HOUR_MS,
      BASE_TS + 8 * HOUR_MS,
    ]);

    expect(resolveHoveredBar(sorted, null, "4h")).toBeNull();
    expect(resolveHoveredBar(sorted, BASE_TS - 1, "4h")).toBeNull();
    expect(resolveHoveredBar(sorted, BASE_TS, "4h")?.tsEvent).toBe(BASE_TS);
    // Cross-timeframe cursor (e.g., 15m bar inside 2nd 4h bar)
    expect(resolveHoveredBar(sorted, BASE_TS + 5 * HOUR_MS, "4h")?.tsEvent).toBe(
      BASE_TS + 4 * HOUR_MS,
    );
    // After the last bar's close window -> null
    expect(resolveHoveredBar(sorted, BASE_TS + 12 * HOUR_MS, "4h")).toBeNull();

    // 1M calendar month boundaries (Feb 2026 has 28 days)
    const febOpen = Date.UTC(2026, 1, 1, 0, 0, 0);
    const marOpen = Date.UTC(2026, 2, 1, 0, 0, 0);
    const aprOpen = Date.UTC(2026, 3, 1, 0, 0, 0);
    const monthlyBars = [
      makeBar(0, { timeframe: "1M", tsEvent: febOpen, tsAvailable: marOpen }),
      makeBar(1, { timeframe: "1M", tsEvent: marOpen, tsAvailable: aprOpen }),
    ];
    expect(resolveHoveredBar(monthlyBars, Date.UTC(2026, 1, 28, 23, 0, 0), "1M")?.tsEvent).toBe(
      febOpen,
    );
    expect(resolveHoveredBar(monthlyBars, Date.UTC(2026, 2, 15, 0, 0, 0), "1M")?.tsEvent).toBe(
      marOpen,
    );
    expect(resolveHoveredBar(monthlyBars, aprOpen, "1M")).toBeNull();
  });

  it("aligns derivatives with ASOF semantics, deduplicates by tsAvailable/revision, and avoids live leakage", () => {
    const bar0 = makeBar(0); // [BASE_TS, BASE_TS + 4h)
    const bar1 = makeBar(1); // [BASE_TS + 4h, BASE_TS + 8h)
    const bar2 = makeBar(2); // [BASE_TS + 8h, BASE_TS + 12h)

    const index = buildDerivativeIndex([
      makeDeriv("open_interest", BASE_TS, "10000", { tsAvailable: BASE_TS + 100, revision: 1 }),
      makeDeriv("open_interest", BASE_TS, "10500", { tsAvailable: BASE_TS + 200, revision: 2 }),
      makeDeriv("open_interest", BASE_TS + 4 * HOUR_MS + 60_000, "12000"),
      // Live-only mark_price strictly newer than bar0 & bar1 close
      makeDeriv("mark_price", BASE_TS + 9 * HOUR_MS, "50250"),
      makeDeriv("index_price", BASE_TS + 9 * HOUR_MS, "50200"),
    ]);

    const alignedBar0 = alignDerivativesToBar(index, bar0, "4h");
    expect(alignedBar0.open_interest?.value).toBe("10500");
    expect(alignedBar0.mark_price).toBeUndefined();

    const alignedBar1 = alignDerivativesToBar(index, bar1, "4h");
    expect(alignedBar1.open_interest?.value).toBe("12000");
    expect(alignedBar1.mark_price).toBeUndefined();

    const alignedBar2 = alignDerivativesToBar(index, bar2, "4h");
    expect(alignedBar2.mark_price?.value).toBe("50250");
    expect(resolveBasisRatioRaw(alignedBar2)).toBe(String((50250 - 50200) / 50200));

    // premium_index takes precedence over mark/index fallback
    expect(
      resolveBasisRatioRaw({
        ...alignedBar2,
        premium_index: makeDeriv("premium_index", BASE_TS + 9 * HOUR_MS, "-0.0003"),
      }),
    ).toBe("-0.0003");

    expect(
      formatOpenInterestReadout(
        makeDeriv("open_interest", BASE_TS, "30700"),
        makeDeriv("open_interest_value", BASE_TS, "1440000000"),
      ),
    ).toBe("30.7K ($1.44B)");
    expect(formatOpenInterestReadout(makeDeriv("open_interest", BASE_TS, "30700"), undefined)).toBe(
      "30.7K",
    );
    expect(
      formatOpenInterestReadout(undefined, makeDeriv("open_interest_value", BASE_TS, "1440000000")),
    ).toBe("$1.44B");
    expect(formatOpenInterestReadout(undefined, undefined)).toBe("—");
  });

  it("scopes orderbook summaries and liquidations strictly to the bar window", () => {
    const bar0 = makeBar(0);
    const bar1 = makeBar(1);
    const ob0a = makeOrderBook(BASE_TS + 10_000, "50000.1", "50000.2");
    const ob0b = makeOrderBook(BASE_TS + 20_000, "50010.1", "50010.2");
    const ob1 = makeOrderBook(BASE_TS + 4 * HOUR_MS + 5_000, "50100.1", "50100.2");

    expect(resolveBarOrderBookSummary([ob0a, ob0b, ob1], bar0, "4h")?.bestBid).toBe("50010.1");
    expect(resolveBarOrderBookSummary([ob1], bar0, "4h")).toBeNull();
    expect(resolveBarOrderBookSummary([ob0a, ob0b, ob1], bar1, "4h")?.bestBid).toBe("50100.1");

    const liq0 = makeLiquidation(BASE_TS + 60_000, "long", "120000");
    const liq1 = makeLiquidation(BASE_TS + 4 * HOUR_MS + 60_000, "short", "250000");
    expect(resolveBarLiquidations([liq0, liq1], bar0, "4h")).toEqual([liq0]);
    expect(resolveBarLiquidations([liq0, liq1], bar1, "4h")).toEqual([liq1]);
  });

  it("buckets live derivative ticks and orderbook summaries per minute to bound memory", () => {
    let derivs: readonly DerivativeRecord[] = [];
    derivs = upsertLiveDerivativeRecord(
      derivs,
      makeDeriv("mark_price", BASE_TS + 1_000, "50001"),
      5,
    );
    derivs = upsertLiveDerivativeRecord(
      derivs,
      makeDeriv("mark_price", BASE_TS + 20_000, "50002"),
      5,
    );
    expect(derivs).toHaveLength(1);
    expect(derivs[0]!.value).toBe("50002");

    for (let m = 1; m <= 6; m += 1) {
      derivs = upsertLiveDerivativeRecord(
        derivs,
        makeDeriv("mark_price", BASE_TS + m * 60_000, String(50002 + m)),
        5,
      );
    }
    expect(derivs).toHaveLength(5);
    expect(derivs[0]!.tsEvent).toBe(BASE_TS + 2 * 60_000);

    const obs = mergeOrderBookSummaries(
      [makeOrderBook(BASE_TS + 5_000, "50000", "50001")],
      [
        makeOrderBook(BASE_TS + 45_000, "50005", "50006"),
        makeOrderBook(BASE_TS + 65_000, "50010", "50011"),
      ],
    );
    expect(obs).toHaveLength(2);
    expect(obs[0]!.bestBid).toBe("50005");
    expect(obs[1]!.bestBid).toBe("50010");
  });
});

describe("ChartPane crosshair hover telemetry", () => {
  function spyOnCrosshairListeners() {
    const listeners = new Set<(e: ChartCrosshairMoveEvent) => void>();
    vi.spyOn(ChartSurfaceAdapter.prototype, "onCrosshairMove").mockImplementation((cb) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    });
    return (event: ChartCrosshairMoveEvent) => {
      act(() => {
        for (const cb of [...listeners]) {
          cb(event);
        }
      });
    };
  }

  it("updates OHLC, taker flow, derivatives, orderbook, and liquidations on hover and restores on leave", () => {
    const emitCrosshair = spyOnCrosshairListeners();

    const bar0 = makeBar(0, {
      open: assertDecimalStr("46000.0"),
      high: assertDecimalStr("46500.0"),
      low: assertDecimalStr("45800.0"),
      close: assertDecimalStr("45900.0"), // down bar
      volume: assertDecimalStr("1000"),
      takerBuyVolume: assertDecimalStr("400"), // 400 / 600
    });
    const bar1 = makeBar(1, {
      open: assertDecimalStr("45900.0"),
      high: assertDecimalStr("47000.0"),
      low: assertDecimalStr("45850.0"),
      close: assertDecimalStr("46839.3"), // up bar
      volume: assertDecimalStr("2000"),
      takerBuyVolume: assertDecimalStr("1200"), // 1.20K / 800.00
    });

    const derivs: DerivativeRecord[] = [
      makeDeriv("mark_price", bar0.tsEvent, "45910.0"),
      makeDeriv("index_price", bar0.tsEvent, "45900.0"),
      makeDeriv("funding_rate", bar0.tsEvent, "0.0001", { fundingIntervalHours: 8 }),
      makeDeriv("open_interest", bar0.tsEvent, "25000"),
      makeDeriv("open_interest_value", bar0.tsEvent, "1147500000"),
      makeDeriv("top_long_short_position_ratio", bar0.tsEvent, "1.1234"),
      makeDeriv("mark_price", bar1.tsEvent, "46839.6"),
      makeDeriv("funding_rate", bar1.tsEvent, "-0.000054", { fundingIntervalHours: 8 }),
      makeDeriv("open_interest", bar1.tsEvent, "30700"),
      makeDeriv("open_interest_value", bar1.tsEvent, "1440000000"),
      makeDeriv("top_long_short_position_ratio", bar1.tsEvent, "0.9896"),
    ];

    const latestDerivatives: Partial<Record<DerivativeKind, DerivativeRecord>> = {
      mark_price: derivs[6],
      funding_rate: derivs[7],
      open_interest: derivs[8],
      open_interest_value: derivs[9],
      top_long_short_position_ratio: derivs[10],
    };

    const liveOb = makeOrderBook(bar1.tsEvent + 10_000, "46839.3", "46839.4");
    const histLiq = makeLiquidation(bar0.tsEvent + 60_000, "long", "150000");
    const liveLiq = makeLiquidation(bar1.tsEvent + 60_000, "short", "300000");

    const ctx = makeMockContext({
      bars: [bar0, bar1],
      derivatives: derivs,
      latestDerivatives,
      orderBookSummaries: [liveOb],
      latestOrderBook: liveOb,
      liquidations: [histLiq, liveLiq],
      recentLiquidations: [liveLiq],
    });

    const { container } = render(
      <WorkbenchContext.Provider value={ctx}>
        <ChartPane />
      </WorkbenchContext.Provider>,
    );

    const ohlcEl = screen.getByTestId("chart-ohlc-readout");
    const stripEl = screen.getByTestId("derivatives-strip");
    const takerEl = screen.getByTestId("live-taker-flow");

    // Initial state reflects latestBar + live derivatives/orderbook
    expect(ohlcEl.className).toContain("is-up");
    expect(ohlcEl.textContent).toContain("46839.3");
    expect(takerEl.textContent).toContain("1.2K / 800.00");
    expect(stripEl.textContent).toContain("46839.6");
    expect(stripEl.textContent).toContain("30.7K ($1.44B)");
    expect(stripEl.textContent).toContain("0.9896");
    expect(stripEl.textContent).toContain("46839.3 / 46839.4");
    expect(stripEl.textContent).toContain("空$300.0K");

    // Move crosshair onto bar0
    emitCrosshair({ time: bar0.tsEvent, price: 46100 });

    const telemetryBar = container.querySelector(".chart-telemetry-bar");
    expect(telemetryBar?.getAttribute("data-hover-ts")).toBe(String(bar0.tsEvent));
    expect(ohlcEl.className).toContain("is-down");
    expect(ohlcEl.textContent).toContain("开 46000.0");
    expect(ohlcEl.textContent).toContain("高 46500.0");
    expect(ohlcEl.textContent).toContain("低 45800.0");
    expect(ohlcEl.textContent).toContain("收 45900.0");
    expect(takerEl.textContent).toContain("400.00 / 600.00");
    expect(stripEl.textContent).toContain("45910.0");
    expect(stripEl.textContent).toContain("45900.0");
    expect(stripEl.textContent).toContain("+2.2 bps");
    expect(stripEl.textContent).toContain("+0.0100%·8h");
    expect(stripEl.textContent).toContain("25.0K ($1.15B)");
    expect(stripEl.textContent).toContain("1.1234");
    // No historical OB recorded inside bar0 -> shows — rather than bleeding liveOb
    expect(stripEl.textContent).not.toContain("46839.3 / 46839.4");
    // Historical liquidation inside bar0
    expect(stripEl.textContent).toContain("多$150.0K");
    expect(stripEl.textContent).not.toContain("空$300.0K");

    // Leave chart -> restores latest bar + live metrics
    emitCrosshair({ time: null, price: null });

    expect(telemetryBar?.getAttribute("data-hover-ts")).toBeNull();
    expect(ohlcEl.className).toContain("is-up");
    expect(ohlcEl.textContent).toContain("46839.3");
    expect(stripEl.textContent).toContain("30.7K ($1.44B)");
    expect(stripEl.textContent).toContain("46839.3 / 46839.4");
    expect(stripEl.textContent).toContain("空$300.0K");
  });

  it("tracks local crosshair in Evidence Snapshot Replay mode even when chartSyncHub is present", () => {
    const emitCrosshair = spyOnCrosshairListeners();
    const syncHub = new ChartSyncHub();
    syncHub.setSettings({
      symbol: false,
      timeframe: false,
      crosshair: true,
      viewport: false,
      drawings: false,
    });

    const bar0 = makeBar(0, { close: assertDecimalStr("49111.1") });
    const bar1 = makeBar(1, { close: assertDecimalStr("50222.2") });
    const ob0 = makeOrderBook(bar0.tsEvent + 5_000, "49110.0", "49111.0");
    const ob1 = makeOrderBook(bar1.tsEvent + 5_000, "50220.0", "50221.0");

    const ctx = makeMockContext({
      chartSyncHub: syncHub,
      bars: [bar0, bar1],
      derivatives: [
        makeDeriv("open_interest", bar0.tsEvent, "11100"),
        makeDeriv("open_interest", bar1.tsEvent, "22200"),
      ],
      latestDerivatives: {
        open_interest: makeDeriv("open_interest", bar1.tsEvent, "22200"),
      },
      orderBookSummaries: [ob0, ob1],
      focusedReplay: {
        snapshot: {
          snapshotId: "snap-1",
          instrumentId: INST_ID,
          timeframe: "4h",
          cutoffTs: bar1.tsAvailable,
          reason: "MANUAL_VIEW",
          sha256: "a".repeat(64),
          createdTs: bar1.tsAvailable,
          barCount: 2,
          derivativeCount: 2,
        },
        parameterSource: "SNAPSHOT_CONTEXT",
        markerTs: bar1.tsEvent,
        previousInstrumentId: INST_ID,
        previousTimeframe: "4h",
      },
    });

    render(
      <WorkbenchContext.Provider value={ctx}>
        <ChartPane />
      </WorkbenchContext.Provider>,
    );

    expect(screen.getByTestId("chart-ohlc-readout").textContent).toContain("50222.2");
    expect(screen.getByTestId("derivatives-strip").textContent).toContain("50220.0 / 50221.0");

    emitCrosshair({ time: bar0.tsEvent, price: 49111 });

    expect(screen.getByTestId("chart-ohlc-readout").textContent).toContain("49111.1");
    expect(screen.getByTestId("derivatives-strip").textContent).toContain("11.1K");
    expect(screen.getByTestId("derivatives-strip").textContent).toContain("49110.0 / 49111.0");
  });

  it("syncs follower pane telemetry via ChartSyncHub without clobbering origin pane local hover", () => {
    const listenersByAdapter = new Map<ChartSurfaceAdapter, Set<(e: ChartCrosshairMoveEvent) => void>>();
    vi.spyOn(ChartSurfaceAdapter.prototype, "onCrosshairMove").mockImplementation(function (
      this: ChartSurfaceAdapter,
      cb,
    ) {
      let set = listenersByAdapter.get(this);
      if (!set) {
        set = new Set();
        listenersByAdapter.set(this, set);
      }
      set.add(cb);
      return () => {
        set?.delete(cb);
      };
    });

    const syncHub = new ChartSyncHub();
    syncHub.setSettings({
      symbol: false,
      timeframe: false,
      crosshair: true,
      viewport: false,
      drawings: false,
    });

    const bar0 = makeBar(0, { close: assertDecimalStr("48100.0") });
    const bar1 = makeBar(1, { close: assertDecimalStr("49200.0") });
    const basePaneProps = {
      instrumentId: INST_ID,
      timeframe: "4h" as Timeframe,
      isFocused: true,
      isMultiPane: true,
      loading: false,
      loadingMoreHistory: false,
      hasMoreHistory: false,
      loadedMarket: { instrumentId: INST_ID, timeframe: "4h" as Timeframe },
      bars: [bar0, bar1],
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      filteredOverlays: [],
      latestDerivatives: {
        open_interest: makeDeriv("open_interest", bar1.tsEvent, "22000"),
      },
      derivatives: [
        makeDeriv("open_interest", bar0.tsEvent, "11000"),
        makeDeriv("open_interest", bar1.tsEvent, "22000"),
      ],
      orderBookSummaries: [],
      liquidations: [],
      onFocus: () => {},
      onSetTimeframe: () => {},
      onOpenSymbolPicker: () => {},
      onLoadMoreHistory: async () => {},
      onRefreshPane: async () => {},
    };

    const paneA: ChartPaneBinding = { ...basePaneProps, paneId: "pane-0" };
    const paneB: ChartPaneBinding = { ...basePaneProps, paneId: "pane-1", isFocused: false };
    const ctx = makeMockContext({ chartSyncHub: syncHub });

    render(
      <WorkbenchContext.Provider value={ctx}>
        <ChartPane pane={paneA} />
        <ChartPane pane={paneB} />
      </WorkbenchContext.Provider>,
    );

    const adapters = Array.from(listenersByAdapter.keys());
    expect(adapters).toHaveLength(2);
    const originListeners = listenersByAdapter.get(adapters[0]!)!;

    act(() => {
      for (const cb of [...originListeners]) {
        cb({ time: bar0.tsEvent, price: 48100 });
      }
    });

    const paneAEl = screen.getByTestId("panel-chart-pane-0");
    const paneBEl = screen.getByTestId("panel-chart-pane-1");
    expect(paneAEl.querySelector('[data-testid="chart-ohlc-readout"]')?.textContent).toContain(
      "48100.0",
    );
    expect(paneBEl.querySelector('[data-testid="chart-ohlc-readout"]')?.textContent).toContain(
      "48100.0",
    );
    expect(paneAEl.querySelector('[data-testid="derivatives-strip"]')?.textContent).toContain("11.0K");
    expect(paneBEl.querySelector('[data-testid="derivatives-strip"]')?.textContent).toContain("11.0K");
  });
});
