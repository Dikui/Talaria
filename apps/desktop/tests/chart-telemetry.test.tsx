// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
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
import { PerpMicrostructurePanel } from "../src/renderer/components/PerpMicrostructurePanel.js";
import {
  WorkbenchContext,
  type WorkbenchContextValue,
} from "../src/renderer/context/WorkbenchContext.js";
import {
  alignDerivativesToBar,
  buildDerivativeIndex,
  computeTailLagSummary,
  detectOhlcvBarGaps,
  ensureSortedBars,
  formatCompactDuration,
  formatOpenInterestReadout,
  mergeOrderBookSummaries,
  resolveBarLiquidations,
  resolveBarOrderBookSummary,
  resolveBasisRatioRaw,
  resolveHoveredBar,
  summarizeUpstreamFeedHealth,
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
    activeSources: ["SCRIPT"],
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

describe("PerpMicrostructurePanel telemetry readout", () => {
  it("renders live mark/index/basis/funding/OI/orderbook/liquidations from WorkbenchContext", () => {
    const bar0 = makeBar(0);
    const derivs: DerivativeRecord[] = [
      makeDeriv("mark_price", bar0.tsEvent, "46839.6"),
      makeDeriv("index_price", bar0.tsEvent, "46830.0"),
      makeDeriv("premium_index", bar0.tsEvent, "0.000205"),
      makeDeriv("funding_rate", bar0.tsEvent, "-0.000054", { fundingIntervalHours: 8 }),
      makeDeriv("open_interest", bar0.tsEvent, "30700"),
      makeDeriv("open_interest_value", bar0.tsEvent, "1440000000"),
      makeDeriv("top_long_short_position_ratio", bar0.tsEvent, "0.9896"),
    ];
    const latestDerivatives: Partial<Record<DerivativeKind, DerivativeRecord>> = {
      mark_price: derivs[0],
      index_price: derivs[1],
      premium_index: derivs[2],
      funding_rate: derivs[3],
      open_interest: derivs[4],
      open_interest_value: derivs[5],
      top_long_short_position_ratio: derivs[6],
    };
    const liveOb = makeOrderBook(bar0.tsEvent + 10_000, "46839.3", "46839.4");
    const liveLiq = makeLiquidation(bar0.tsEvent + 60_000, "short", "300000");

    const ctx = makeMockContext({
      bars: [bar0],
      derivatives: derivs,
      latestDerivatives,
      orderBookSummaries: [liveOb],
      latestOrderBook: liveOb,
      liquidations: [liveLiq],
      recentLiquidations: [liveLiq],
    });

    render(
      <WorkbenchContext.Provider value={ctx}>
        <PerpMicrostructurePanel />
      </WorkbenchContext.Provider>,
    );

    const panel = screen.getByTestId("panel-orderbook-inspector");
    expect(panel.textContent).toContain("46839.6");
    expect(panel.textContent).toContain("46830.0");
    expect(panel.textContent).toContain("30.7K ($1.44B)");
    expect(panel.textContent).toContain("0.9896");
    expect(panel.textContent).toContain("46839.3 / 46839.4");
    expect(panel.textContent).toContain("$300.0K");
  });
});

describe("Chart data integrity & upstream feed health helpers", () => {
  it("detects missing bar intervals and computes compact durations", () => {
    const t0 = Date.UTC(2026, 11, 8, 22, 0, 0);
    const bars = [
      { time: t0 },
      { time: t0 + HOUR_MS }, // 23:00
      { time: t0 + 14 * HOUR_MS }, // 12:00 next day -> missing 00:00..11:00 (12 bars)
    ];
    const gaps = detectOhlcvBarGaps(bars, "1h");
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({
      prevBarIndex: 1,
      nextBarIndex: 2,
      gapStartTs: t0 + 2 * HOUR_MS,
      gapEndTs: t0 + 14 * HOUR_MS,
      missingBars: 12,
      durationMs: 12 * HOUR_MS,
    });
    expect(formatCompactDuration(12 * HOUR_MS, "zh")).toBe("12小时");
    expect(formatCompactDuration(12 * HOUR_MS, "en")).toBe("12h");
    expect(formatCompactDuration(26 * HOUR_MS + 15 * 60_000, "zh")).toBe("1天2小时");
  });

  it("computes tail lag only outside DEMO/replay and honors degraded vs live thresholds", () => {
    const latestBarTs = Date.UTC(2026, 11, 9, 12, 0, 0); // closes at 13:00Z
    // 2m31s past 13:00Z -> LIVE threshold (1h) does NOT warn, RECONNECTING threshold (60s) DOES warn
    const now2m = latestBarTs + HOUR_MS + 151_000;
    expect(
      computeTailLagSummary({
        latestBarTs,
        timeframe: "1h",
        nowTs: now2m,
        feedMode: "LIVE",
      }),
    ).toBeNull();

    const degradedLag = computeTailLagSummary({
      latestBarTs,
      timeframe: "1h",
      nowTs: now2m,
      feedMode: "RECONNECTING",
    });
    expect(degradedLag).not.toBeNull();
    expect(degradedLag!.missingClosedBars).toBe(0);
    expect(degradedLag!.lagMs).toBe(151_000);

    // Suppressed in DEMO mode or replay
    expect(
      computeTailLagSummary({
        latestBarTs,
        timeframe: "1h",
        nowTs: now2m,
        isDemoMode: true,
        feedMode: "RECONNECTING",
      }),
    ).toBeNull();
    expect(
      computeTailLagSummary({
        latestBarTs,
        timeframe: "1h",
        nowTs: now2m,
        isReplayActive: true,
        feedMode: "RECONNECTING",
      }),
    ).toBeNull();
  });

  it("aggregates upstream health and falls back to sibling failing stream error when bars stream message is empty", () => {
    const summary = summarizeUpstreamFeedHealth({
      wsStatus: "connected",
      activeInstrumentId: "BINANCE:BTC-USDT-PERP",
      activeTimeframe: "1h",
      feedStatuses: [
        {
          streamKey: "BINANCE:BTC-USDT-PERP:1h",
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1h",
          kind: "bars",
          mode: "RECONNECTING",
          reconnectAttempt: 22,
          gapCount: 0,
          message: "",
          updatedTs: 1000,
        },
        {
          streamKey: "deriv:BINANCE:BTC-USDT-PERP",
          instrumentId: "BINANCE:BTC-USDT-PERP",
          kind: "derivatives",
          mode: "RECONNECTING",
          reconnectAttempt: 480,
          gapCount: 0,
          message: "binanceusdm GET https://fapi.binance.com/fapi/v1/exchangeInfo fetch failed: read ECONNRESET",
          updatedTs: 1000,
        },
      ],
    });

    expect(summary.state).toBe("RECONNECTING");
    expect(summary.isAlert).toBe(true);
    expect(summary.maxReconnectAttempt).toBe(480);
    expect(summary.reason).toBe("read ECONNRESET");
    expect(summary.detailLines).toHaveLength(2);
  });
});
