import { describe, expect, it, vi } from "vitest";
import { isDataUnavailableError } from "@talaria/vela";
import {
  TIMEFRAMES,
  assertDecimalStr,
  type BarRecord,
  type CoreEvent,
  type Instrument,
  type PointInTimeView,
  type Timeframe,
  type VenueDataCapability,
  type VenueDescriptor,
} from "@talaria/types";
import {
  TalariaGatewayProvider,
  createTalariaGatewayProviders,
  expandOhlcvGapSlots,
  normalizeOhlcvBars,
  talariaTimeframeToVela,
  velaTimeframeToTalaria,
} from "../src/chart/talaria-data-provider.js";
import type { TalariaGatewayClient } from "../src/renderer/lib/gateway-client.js";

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

const OKX_BTC: Instrument = {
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
};

const OKX_ETH: Instrument = {
  instrumentId: "OKX:ETH-USDT-PERP",
  venue: "okx",
  symbol: "ETH/USDT:USDT",
  baseAsset: "ETH",
  quoteAsset: "USDT",
  contractType: "perpetual",
  priceTick: assertDecimalStr("0.01"),
  qtyStep: assertDecimalStr("0.001"),
  priceScale: 2,
  qtyScale: 3,
  active: true,
};

function makeBar(
  instrumentId: string,
  timeframe: Timeframe,
  tsEvent: number,
  close = "50000",
  revision?: number,
): BarRecord {
  return {
    instrumentId,
    timeframe,
    tsEvent,
    tsAvailable: tsEvent + 60_000,
    open: assertDecimalStr("49990"),
    high: assertDecimalStr("50020"),
    low: assertDecimalStr("49980"),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("12.5"),
    isClosed: true,
    ...(revision !== undefined ? { revision } : {}),
  };
}

function makeMockGatewayClient(options?: {
  readonly instruments?: readonly Instrument[];
  readonly barsByQuery?: (
    instrumentId: string,
    timeframe: Timeframe,
  ) => readonly BarRecord[];
}): {
  readonly client: TalariaGatewayClient;
  readonly queryBarsSpy: ReturnType<typeof vi.fn>;
  readonly emitEvent: (event: CoreEvent) => void;
  readonly unsubscribeSpy: ReturnType<typeof vi.fn>;
  readonly subscribeEventsSpy: ReturnType<typeof vi.fn>;
} {
  const instruments = options?.instruments ?? [BINANCE_BTC, OKX_BTC, OKX_ETH];
  const listeners = new Set<(event: CoreEvent) => void>();
  const unsubscribeSpy = vi.fn();

  const queryBarsSpy = vi.fn(
    async (
      instrumentId: string,
      timeframe: Timeframe,
      cutoffTs = Date.now(),
    ): Promise<PointInTimeView> => {
      const inst =
        instruments.find((i) => i.instrumentId === instrumentId) ?? BINANCE_BTC;
      const bars = options?.barsByQuery?.(instrumentId, timeframe) ?? [];
      return {
        instrument: inst,
        timeframe,
        cutoffTs,
        bars,
        derivatives: [],
      };
    },
  );

  const subscribeEventsSpy = vi.fn((onEvent: (event: CoreEvent) => void) => {
    listeners.add(onEvent);
    return () => {
      listeners.delete(onEvent);
      unsubscribeSpy();
    };
  });

  const client = {
    listInstruments: vi.fn(async () => instruments),
    discoverVenueInstruments: vi.fn(async (venue: string) =>
      instruments.filter((i) => i.venue === venue),
    ),
    selectVenueInstrument: vi.fn(
      async (_venue: string, instrumentId: string) =>
        instruments.find((i) => i.instrumentId === instrumentId) ?? BINANCE_BTC,
    ),
    queryBars: queryBarsSpy,
    subscribeEvents: subscribeEventsSpy,
  } as unknown as TalariaGatewayClient;

  return {
    client,
    queryBarsSpy,
    emitEvent: (event) => {
      for (const listener of [...listeners]) {
        listener(event);
      }
    },
    unsubscribeSpy,
    subscribeEventsSpy,
  };
}

describe("TalariaGatewayProvider", () => {
  it("maps Talaria timeframes <-> Vela canonical timeframes bidirectionally", () => {
    const expectedPairs: ReadonlyArray<readonly [Timeframe, string]> = [
      ["1m", "1"],
      ["3m", "3"],
      ["5m", "5"],
      ["15m", "15"],
      ["30m", "30"],
      ["1h", "60"],
      ["2h", "120"],
      ["4h", "240"],
      ["6h", "360"],
      ["8h", "480"],
      ["12h", "720"],
      ["1d", "1D"],
      ["3d", "3D"],
      ["1w", "1W"],
      ["1M", "1M"],
    ];

    expect(expectedPairs).toHaveLength(TIMEFRAMES.length);
    for (const [talariaTf, velaTf] of expectedPairs) {
      expect(talariaTimeframeToVela(talariaTf)).toBe(velaTf);
      expect(velaTimeframeToTalaria(velaTf)).toBe(talariaTf);
    }

    // Vela canonical & shorthand aliases
    expect(velaTimeframeToTalaria("D")).toBe("1d");
    expect(velaTimeframeToTalaria("1440")).toBe("1d");
    expect(velaTimeframeToTalaria("4320")).toBe("3d");
    expect(velaTimeframeToTalaria("W")).toBe("1w");
    expect(velaTimeframeToTalaria("10080")).toBe("1w");
    expect(velaTimeframeToTalaria("M")).toBe("1M");
    expect(velaTimeframeToTalaria("43200")).toBe("1M");

    // 1m (minute) vs 1M (month) must remain strictly distinct
    expect(velaTimeframeToTalaria("1m")).toBe("1m");
    expect(velaTimeframeToTalaria("1M")).toBe("1M");

    // Unsupported timeframes
    expect(velaTimeframeToTalaria("45")).toBeNull();
    expect(velaTimeframeToTalaria("2W")).toBeNull();
    expect(velaTimeframeToTalaria("10T")).toBeNull();
    expect(velaTimeframeToTalaria("")).toBeNull();
  });

  it("enforces strict per-venue isolation for listSymbols, getSymbolInfo, and getBars", async () => {
    const { client, queryBarsSpy } = makeMockGatewayClient();
    const venues: VenueDescriptor[] = [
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
    const capabilities: VenueDataCapability[] = [
      {
        venue: "okx",
        displayName: "OKX",
        status: "ACTIVE",
        supportedContractTypes: ["perpetual", "spot"],
        bars: {
          supportedTimeframes: TIMEFRAMES.filter((tf) => tf !== "8h"),
          supportsTakerBuyInBars: false,
          note: "OKX",
        },
        derivatives: [],
        summaryNote: "OKX",
      },
    ];

    const bundle = createTalariaGatewayProviders({
      venues,
      venueCapabilities: capabilities,
      gatewayClient: client,
    });

    expect(Object.keys(bundle.factories).sort()).toEqual(["binance", "okx"]);

    const binance = bundle.factories.binance!();
    const okx = bundle.factories.okx!();

    const binanceSymbols = await binance.listSymbols();
    const okxSymbols = await okx.listSymbols();

    expect(binanceSymbols.map((s) => `${s.prefix}:${s.ticker}`)).toEqual([
      "BINANCE:BTC-USDT-PERP",
    ]);
    expect(okxSymbols.map((s) => `${s.prefix}:${s.ticker}`)).toEqual([
      "OKX:BTC-USDT-PERP",
      "OKX:ETH-USDT-PERP",
    ]);

    // Cross-venue queries must be blocked without invoking gateway queryBars
    expect(await binance.getBars("OKX:BTC-USDT-PERP", "60", {})).toEqual([]);
    expect(await binance.getBars("ETH-USDT-PERP", "60", {})).toEqual([]);
    expect(await okx.getBars("BINANCE:BTC-USDT-PERP", "60", {})).toEqual([]);
    expect(await binance.getSymbolInfo("OKX:ETH-USDT-PERP")).toBeUndefined();
    expect(queryBarsSpy).not.toHaveBeenCalled();

    // Same bare ticker routes to each venue's own instrumentId
    await binance.getBars("BTC-USDT-PERP", "60", { limit: 10 });
    expect(queryBarsSpy).toHaveBeenLastCalledWith(
      "BINANCE:BTC-USDT-PERP",
      "1h",
      expect.any(Number),
      10,
      false,
      undefined,
      expect.any(AbortSignal),
      undefined,
      { awaitTailCatchup: true, includeForming: true },
    );

    await okx.getBars("BTC-USDT-PERP", "1D", { limit: 5 });
    expect(queryBarsSpy).toHaveBeenLastCalledWith(
      "OKX:BTC-USDT-PERP",
      "1d",
      expect.any(Number),
      5,
      false,
      undefined,
      expect.any(AbortSignal),
      undefined,
      { awaitTailCatchup: true, includeForming: true },
    );

    // Unsupported timeframe throws DataUnavailableError
    await expect(okx.getBars("BTC-USDT-PERP", "480", {})).rejects.toSatisfy((err: unknown) =>
      isDataUnavailableError(err),
    );
  });

  it("sorts ascending, deduplicates by tsEvent revision, and filters range in getBars", async () => {
    const t1 = 1_700_000_000_000;
    const t2 = 1_700_000_060_000;
    const t3 = 1_700_000_120_000;
    const t4 = 1_700_000_180_000;

    const rawBars: BarRecord[] = [
      makeBar(BINANCE_BTC.instrumentId, "1m", t3, "50300", 1),
      makeBar(BINANCE_BTC.instrumentId, "1m", t1, "50100", 1),
      makeBar(BINANCE_BTC.instrumentId, "1m", t2, "50200", 1),
      makeBar(BINANCE_BTC.instrumentId, "1m", t2, "50250", 2),
      makeBar(BINANCE_BTC.instrumentId, "1m", t4, "50400", 1),
    ];

    expect(normalizeOhlcvBars(rawBars)).toEqual([
      { time: t1, open: 49990, high: 50020, low: 49980, close: 50100, volume: 12.5 },
      { time: t2, open: 49990, high: 50020, low: 49980, close: 50250, volume: 12.5 },
      { time: t3, open: 49990, high: 50020, low: 49980, close: 50300, volume: 12.5 },
      { time: t4, open: 49990, high: 50020, low: 49980, close: 50400, volume: 12.5 },
    ]);

    const { client } = makeMockGatewayClient({
      barsByQuery: () => rawBars,
    });
    const provider = new TalariaGatewayProvider({
      venue: "binance",
      gatewayClient: client,
      instruments: [BINANCE_BTC],
    });

    const filtered = await provider.getBars("BTC-USDT-PERP", "1", {
      from: t2,
      to: t4,
      limit: 2,
    });
    expect(filtered.map((b) => [b.time, b.close])).toEqual([
      [t3, 50300],
      [t4, 50400],
    ]);
  });

  it("subscribes to matching gateway ticks and cleanly unsubscribes", () => {
    const { client, emitEvent, subscribeEventsSpy, unsubscribeSpy } =
      makeMockGatewayClient();

    const binance = new TalariaGatewayProvider({
      venue: "binance",
      gatewayClient: client,
      instruments: [BINANCE_BTC],
    });

    const received: Array<{ time: number; close: number }> = [];
    const unsubForeign = binance.subscribe("OKX:BTC-USDT-PERP", "1", (bar) => {
      received.push({ time: bar.time, close: bar.close });
    });
    expect(subscribeEventsSpy).not.toHaveBeenCalled();
    unsubForeign();

    const unsub = binance.subscribe("BTC-USDT-PERP", "1", (bar) => {
      received.push({ time: bar.time, close: bar.close });
    });
    expect(subscribeEventsSpy).toHaveBeenCalledTimes(1);

    // Non-matching instrument / timeframe must be ignored
    emitEvent({
      type: "market.tick",
      tsUtc: 1_700_000_060_000,
      tick: {
        instrumentId: OKX_BTC.instrumentId,
        timeframe: "1m",
        tsEvent: 1_700_000_060_000,
        tsAvailable: 1_700_000_060_100,
        bar: makeBar(OKX_BTC.instrumentId, "1m", 1_700_000_060_000, "99999"),
        isBarClosed: false,
      },
    });
    emitEvent({
      type: "market.tick",
      tsUtc: 1_700_000_060_000,
      tick: {
        instrumentId: BINANCE_BTC.instrumentId,
        timeframe: "1h",
        tsEvent: 1_700_000_060_000,
        tsAvailable: 1_700_000_060_100,
        bar: makeBar(BINANCE_BTC.instrumentId, "1h", 1_700_000_060_000, "88888"),
        isBarClosed: false,
      },
    });
    expect(received).toEqual([]);

    // Matching tick delivers bar
    emitEvent({
      type: "market.tick",
      tsUtc: 1_700_000_060_000,
      tick: {
        instrumentId: BINANCE_BTC.instrumentId,
        timeframe: "1m",
        tsEvent: 1_700_000_060_000,
        tsAvailable: 1_700_000_060_100,
        bar: makeBar(BINANCE_BTC.instrumentId, "1m", 1_700_000_060_000, "50123"),
        isBarClosed: false,
      },
    });
    expect(received).toEqual([{ time: 1_700_000_060_000, close: 50123 }]);

    // Unsubscribe closes underlying gateway listener and stops further deliveries
    unsub();
    expect(unsubscribeSpy).toHaveBeenCalledTimes(1);

    emitEvent({
      type: "market.tick",
      tsUtc: 1_700_000_120_000,
      tick: {
        instrumentId: BINANCE_BTC.instrumentId,
        timeframe: "1m",
        tsEvent: 1_700_000_120_000,
        tsAvailable: 1_700_000_120_100,
        bar: makeBar(BINANCE_BTC.instrumentId, "1m", 1_700_000_120_000, "50999"),
        isBarClosed: true,
      },
    });
    expect(received).toEqual([{ time: 1_700_000_060_000, close: 50123 }]);
  });

  it("prefers canonical venue-prefixed instrument over legacy un-prefixed alias in getBars and listSymbols", async () => {
    const legacyBtc: Instrument = {
      ...BINANCE_BTC,
      instrumentId: "BTC-USDT-PERP",
    };
    const { client, queryBarsSpy } = makeMockGatewayClient({
      instruments: [BINANCE_BTC, legacyBtc],
    });

    const provider = new TalariaGatewayProvider({
      venue: "binance",
      gatewayClient: client,
      instruments: [BINANCE_BTC, legacyBtc],
    });

    const symbols = await provider.listSymbols();
    expect(symbols).toHaveLength(1);
    expect(symbols[0]?.ticker).toBe("BTC-USDT-PERP");

    await provider.getBars("BTC-USDT-PERP", "60", { limit: 10 });
    expect(queryBarsSpy).toHaveBeenLastCalledWith(
      "BINANCE:BTC-USDT-PERP",
      "1h",
      expect.any(Number),
      10,
      false,
      undefined,
      expect.any(AbortSignal),
      undefined,
      { awaitTailCatchup: true, includeForming: true },
    );

    // Explicit legacy ID still resolves to the legacy ID if specifically requested
    await provider.getBars("BTC-USDT-PERP", "60", { limit: 10 });
    expect(queryBarsSpy).toHaveBeenLastCalledWith(
      "BINANCE:BTC-USDT-PERP",
      "1h",
      expect.any(Number),
      10,
      false,
      undefined,
      expect.any(AbortSignal),
      undefined,
      { awaitTailCatchup: true, includeForming: true },
    );
  });

  it("translates backward range.to queries to live cutoffTs + inclusive beforeTs while forwarding AbortSignal on open-ended queries", async () => {
    const { client, queryBarsSpy } = makeMockGatewayClient();
    const binance = new TalariaGatewayProvider({
      venue: "binance",
      gatewayClient: client,
      instruments: [BINANCE_BTC],
    });

    await binance.getBars("BTC-USDT-PERP", "60", { limit: 10 });
    expect(queryBarsSpy).toHaveBeenLastCalledWith(
      "BINANCE:BTC-USDT-PERP",
      "1h",
      expect.any(Number),
      10,
      false,
      undefined,
      expect.any(AbortSignal),
      undefined,
      { awaitTailCatchup: true, includeForming: true },
    );

    const oldestTs = 1_650_000_000_000;
    const beforeCallNow = Date.now();
    await binance.getBars("BTC-USDT-PERP", "W", { to: oldestTs, limit: 4_000 });
    expect(queryBarsSpy).toHaveBeenLastCalledWith(
      "BINANCE:BTC-USDT-PERP",
      "1w",
      expect.any(Number),
      4_000,
      false,
      oldestTs + 1,
    );
    const callArgs = queryBarsSpy.mock.calls[queryBarsSpy.mock.calls.length - 1]!;
    expect(callArgs[2]).toBeGreaterThanOrEqual(beforeCallNow);
  });

  it("expands missing intervals into invisible whitespace slots in getBars and subscribe while reporting real bars in onBarsLoaded", async () => {
    const hMs = 3_600_000;
    const t23 = Date.UTC(2026, 11, 8, 23, 0, 0);
    const t12 = Date.UTC(2026, 11, 9, 12, 0, 0); // 12 missing 1h slots: 00:00..11:00
    const gappedBars: BarRecord[] = [
      makeBar(BINANCE_BTC.instrumentId, "1h", t23, "47306.5"),
      makeBar(BINANCE_BTC.instrumentId, "1h", t12, "49594.3"),
    ];

    const onBarsLoaded = vi.fn();
    const { client, emitEvent } = makeMockGatewayClient({
      barsByQuery: () => gappedBars,
    });
    const provider = new TalariaGatewayProvider({
      venue: "binance",
      gatewayClient: client,
      instruments: [BINANCE_BTC],
      onBarsLoaded,
    });

    const returned = await provider.getBars("BTC-USDT-PERP", "60", {});
    // 2 real bars + 12 invisible gap slots = 14 entries aligned 1h apart
    expect(returned).toHaveLength(14);
    expect(returned[0]!.time).toBe(t23);
    expect(returned[0]!.volume).toBe(12.5);
    expect(returned[13]!.time).toBe(t12);
    expect(returned[13]!.volume).toBe(12.5);
    for (let i = 1; i <= 12; i += 1) {
      expect(returned[i]).toEqual({
        time: t23 + i * hMs,
        open: 47306.5,
        high: 47306.5,
        low: 47306.5,
        close: 47306.5,
        isGapSlot: true,
      });
    }

    // onBarsLoaded still receives ONLY the 2 real bars
    expect(onBarsLoaded).toHaveBeenCalledWith({
      instrumentId: BINANCE_BTC.instrumentId,
      timeframe: "1h",
      barCount: 2,
      bars: expect.arrayContaining([
        expect.objectContaining({ time: t23, volume: 12.5 }),
        expect.objectContaining({ time: t12, volume: 12.5 }),
      ]),
      isPartialRange: false,
    });
    expect(onBarsLoaded.mock.calls[0]![0].bars).toHaveLength(2);

    // Ranged tail queries set isPartialRange: true
    await provider.getBars("BTC-USDT-PERP", "60", { from: t23, limit: 1 });
    expect(onBarsLoaded).toHaveBeenLastCalledWith(
      expect.objectContaining({
        instrumentId: BINANCE_BTC.instrumentId,
        timeframe: "1h",
        isPartialRange: true,
      }),
    );

    // Live subscription gap between t12 and t15 emits 2 empty slots (t13, t14) before t15
    const liveEmitted: Array<{ time: number; hasVol: boolean }> = [];
    const unsub = provider.subscribe("BTC-USDT-PERP", "60", (bar) => {
      liveEmitted.push({ time: bar.time, hasVol: bar.volume !== undefined });
    });
    const t15 = t12 + 3 * hMs;
    emitEvent({
      type: "market.tick",
      tsUtc: t15 + 10_000,
      tick: {
        instrumentId: BINANCE_BTC.instrumentId,
        timeframe: "1h",
        tsEvent: t15,
        tsAvailable: t15 + 10_000,
        bar: makeBar(BINANCE_BTC.instrumentId, "1h", t15, "49800"),
        isBarClosed: false,
      },
    });
    expect(liveEmitted).toEqual([
      { time: t12 + hMs, hasVol: false },
      { time: t12 + 2 * hMs, hasVol: false },
      { time: t15, hasVol: true },
    ]);
    unsub();

    // maxSlotsPerGap caps runaway allocation on huge gaps
    const capped = expandOhlcvGapSlots(
      [
        { time: t23, open: 100, high: 110, low: 90, close: 105, volume: 1 },
        { time: t23 + 1_000 * hMs, open: 105, high: 115, low: 95, close: 110, volume: 2 },
      ],
      "1h",
      { maxSlotsPerGap: 5 },
    );
    expect(capped).toHaveLength(7);
  });

  it("calls onBackfillNeedsReload when market.bars_backfilled heals gap slots or older bars, but skips for contiguous forward catchup", async () => {
    const hMs = 3_600_000;
    const t0 = Date.UTC(2026, 11, 8, 20, 0, 0);
    const t1 = t0 + hMs;
    const t2 = t0 + 2 * hMs;
    const t3 = t0 + 3 * hMs;

    const onBackfillNeedsReload = vi.fn();
    const { client, emitEvent } = makeMockGatewayClient({
      barsByQuery: () => [makeBar(BINANCE_BTC.instrumentId, "1h", t0, "49000")],
    });
    const provider = new TalariaGatewayProvider({
      venue: "binance",
      gatewayClient: client,
      instruments: [BINANCE_BTC],
      onBackfillNeedsReload,
    });

    const received: Array<{ time: number; volume?: number }> = [];
    const unsub = provider.subscribe("BTC-USDT-PERP", "60", (bar) => {
      received.push({ time: bar.time, volume: bar.volume });
    });
    await provider.getBars("BTC-USDT-PERP", "60", {});

    // 1. Contiguous forward catchup (t1 right after t0) -> forwarded directly without reload
    emitEvent({
      type: "market.bars_backfilled",
      tsUtc: t1 + 5_000,
      instrumentId: BINANCE_BTC.instrumentId,
      timeframe: "1h",
      reason: "catchup",
      bars: [makeBar(BINANCE_BTC.instrumentId, "1h", t1, "49100")],
    });
    expect(onBackfillNeedsReload).not.toHaveBeenCalled();
    expect(received.map((b) => b.time)).toEqual([t1]);

    // 2. Live tick jumps from t1 to t3 -> gap slot injected at t2; subsequent backfill of t2 triggers reload
    emitEvent({
      type: "market.tick",
      tsUtc: t3 + 5_000,
      tick: {
        instrumentId: BINANCE_BTC.instrumentId,
        timeframe: "1h",
        tsEvent: t3,
        tsAvailable: t3 + 5_000,
        bar: makeBar(BINANCE_BTC.instrumentId, "1h", t3, "49300"),
        isBarClosed: false,
      },
    });
    expect(received).toHaveLength(3); // t1, invisible slot t2, t3

    emitEvent({
      type: "market.bars_backfilled",
      tsUtc: t3 + 6_000,
      instrumentId: BINANCE_BTC.instrumentId,
      timeframe: "1h",
      reason: "gap_heal",
      bars: [makeBar(BINANCE_BTC.instrumentId, "1h", t2, "49200")],
    });
    expect(onBackfillNeedsReload).toHaveBeenCalledTimes(1);
    expect(onBackfillNeedsReload).toHaveBeenCalledWith({
      instrumentId: BINANCE_BTC.instrumentId,
      timeframe: "1h",
      reason: "gap_heal",
      barCount: 1,
    });
    // Must not push duplicate/stale t2 via sub.onBar when reload is requested
    expect(received).toHaveLength(3);

    unsub();
  });

  it("aborts superseded open-ended getBars queries on rapid timeframe switch and ignores AbortError silently", async () => {
    const signalsByTf = new Map<Timeframe, AbortSignal>();
    const resolvers = new Map<Timeframe, (view: PointInTimeView) => void>();
    const rejecters = new Map<Timeframe, (err: unknown) => void>();
    const loadingHistory: number[] = [];
    const onBarsLoaded = vi.fn();

    const queryBars = vi.fn(
      (
        instrumentId: string,
        timeframe: Timeframe,
        cutoffTs = Date.now(),
        _limitBars = 200,
        _includeDerivatives = false,
        _beforeTs?: number,
        signal?: AbortSignal,
      ) =>
        new Promise<PointInTimeView>((resolve, reject) => {
          if (signal) {
            signalsByTf.set(timeframe, signal);
            signal.addEventListener(
              "abort",
              () => {
                reject(new DOMException("The operation was aborted", "AbortError"));
              },
              { once: true },
            );
          }
          resolvers.set(timeframe, (view) =>
            resolve({ ...view, instrument: BINANCE_BTC, timeframe, cutoffTs }),
          );
          rejecters.set(timeframe, reject);
        }),
    );

    const client = {
      listInstruments: vi.fn(async () => [BINANCE_BTC]),
      queryBars,
      subscribeEvents: vi.fn(() => () => {}),
    } as unknown as TalariaGatewayClient;

    const provider = new TalariaGatewayProvider({
      venue: "binance",
      gatewayClient: client,
      instruments: [BINANCE_BTC],
      onLoadingChange: (count) => loadingHistory.push(count),
      onBarsLoaded,
    });

    const p1h = provider.getBars("BTC-USDT-PERP", "60", {});
    const p30m = provider.getBars("BTC-USDT-PERP", "30", {});
    const p15m = provider.getBars("BTC-USDT-PERP", "15", {});
    const p5m = provider.getBars("BTC-USDT-PERP", "5", {});

    // Wait for async instrument resolution microtasks if any
    await Promise.resolve();

    expect(signalsByTf.get("1h")?.aborted).toBe(true);
    expect(signalsByTf.get("30m")?.aborted).toBe(true);
    expect(signalsByTf.get("15m")?.aborted).toBe(true);
    expect(signalsByTf.get("5m")?.aborted).toBe(false);

    const t5m = Date.UTC(2026, 11, 9, 10, 0, 0);
    resolvers.get("5m")!({
      instrument: BINANCE_BTC,
      timeframe: "5m",
      cutoffTs: t5m,
      bars: [makeBar(BINANCE_BTC.instrumentId, "5m", t5m, "50555")],
      derivatives: [],
    });

    const [r1h, r30m, r15m, r5m] = await Promise.all([p1h, p30m, p15m, p5m]);
    expect(r1h).toEqual([]);
    expect(r30m).toEqual([]);
    expect(r15m).toEqual([]);
    expect(r5m.map((b) => [b.time, b.close])).toEqual([[t5m, 50555]]);

    expect(onBarsLoaded).toHaveBeenCalledTimes(1);
    expect(onBarsLoaded).toHaveBeenCalledWith(
      expect.objectContaining({
        instrumentId: BINANCE_BTC.instrumentId,
        timeframe: "5m",
        barCount: 1,
      }),
    );
    expect(loadingHistory[loadingHistory.length - 1]).toBe(0);
    expect(provider.getCachedBarRecords(BINANCE_BTC.instrumentId, "5m")).toHaveLength(1);
  });

  it("propagates external AbortSignal via getBarsProgressive and delivers catchup into empty market", async () => {
    const t0 = Date.UTC(2026, 11, 9, 8, 0, 0);
    const { client, queryBarsSpy, emitEvent } = makeMockGatewayClient({
      barsByQuery: () => [],
    });
    const onBarsLoaded = vi.fn();
    const provider = new TalariaGatewayProvider({
      venue: "binance",
      gatewayClient: client,
      instruments: [BINANCE_BTC],
      onBarsLoaded,
    });

    // External AbortSignal cancels getBarsProgressive cleanly
    const externalAc = new AbortController();
    queryBarsSpy.mockImplementationOnce(
      (_instId, _tf, _cutoff, _limit, _inc, _before, signal?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        }),
    );
    const pAborted = provider.getBarsProgressive("BTC-USDT-PERP", "15", {}, () => {}, {
      signal: externalAc.signal,
    });
    await Promise.resolve();
    externalAc.abort();
    expect(await pAborted).toEqual([]);
    expect(onBarsLoaded).not.toHaveBeenCalled();

    // Empty initial load followed by market.bars_backfilled updates empty state cleanly
    await provider.getBars("BTC-USDT-PERP", "3", {});
    expect(onBarsLoaded).toHaveBeenLastCalledWith(
      expect.objectContaining({ timeframe: "3m", barCount: 0 }),
    );
    const received: number[] = [];
    const unsub = provider.subscribe("BTC-USDT-PERP", "3", (bar) => received.push(bar.time));
    emitEvent({
      type: "market.bars_backfilled",
      tsUtc: t0 + 180_000,
      instrumentId: BINANCE_BTC.instrumentId,
      timeframe: "3m",
      reason: "catchup",
      bars: [makeBar(BINANCE_BTC.instrumentId, "3m", t0, "50111")],
    });
    expect(received).toEqual([t0]);
    expect(onBarsLoaded).toHaveBeenLastCalledWith(
      expect.objectContaining({ timeframe: "3m", barCount: 1 }),
    );
    expect(provider.getCachedBarRecords(BINANCE_BTC.instrumentId, "3m")).toHaveLength(1);
    unsub();
  });

  it("emits onBackfillBarsApplied for contiguous catchup and onLiveGapDetected on live jumps", async () => {
    const hMs = 3_600_000;
    const t0 = Date.UTC(2026, 11, 20, 10, 0, 0);
    const { client, emitEvent } = makeMockGatewayClient({
      barsByQuery: () => [makeBar(BINANCE_BTC.instrumentId, "1h", t0, "50000")],
    });
    const onBackfillBarsApplied = vi.fn();
    const onLiveGapDetected = vi.fn();
    const provider = new TalariaGatewayProvider({
      venue: "binance",
      gatewayClient: client,
      instruments: [BINANCE_BTC],
      onBackfillBarsApplied,
      onLiveGapDetected,
    });
    await provider.getBars("BTC-USDT-PERP", "60", {});
    const unsub = provider.subscribe("BTC-USDT-PERP", "60", () => {});

    emitEvent({
      type: "market.bars_backfilled",
      tsUtc: t0 + hMs,
      instrumentId: BINANCE_BTC.instrumentId,
      timeframe: "1h",
      reason: "catchup",
      bars: [makeBar(BINANCE_BTC.instrumentId, "1h", t0 + hMs, "50100")],
    });
    expect(onBackfillBarsApplied).toHaveBeenCalledWith({
      instrumentId: BINANCE_BTC.instrumentId,
      timeframe: "1h",
      barCount: 1,
    });

    emitEvent({
      type: "market.tick",
      tsUtc: t0 + 4 * hMs,
      tick: {
        instrumentId: BINANCE_BTC.instrumentId,
        timeframe: "1h",
        tsEvent: t0 + 4 * hMs,
        tsAvailable: t0 + 4 * hMs,
        bar: makeBar(BINANCE_BTC.instrumentId, "1h", t0 + 4 * hMs, "50400"),
        isBarClosed: false,
      },
    });
    expect(onLiveGapDetected).toHaveBeenCalledWith({
      instrumentId: BINANCE_BTC.instrumentId,
      timeframe: "1h",
      missingSlots: 2,
    });
    unsub();
  });

  it("smoothly appends right-side catchup even when an older historical gap exists, and reloads only when backfill hits a known gap slot", async () => {
    const hMs = 3_600_000;
    const t0 = Date.UTC(2026, 11, 20, 10, 0, 0);
    // Bars at t0 and t0+2h -> gap slot at t0+1h
    const { client, emitEvent } = makeMockGatewayClient({
      barsByQuery: () => [
        makeBar(BINANCE_BTC.instrumentId, "1h", t0, "50000"),
        makeBar(BINANCE_BTC.instrumentId, "1h", t0 + 2 * hMs, "50200"),
      ],
    });
    const onBackfillNeedsReload = vi.fn();
    const onBackfillBarsApplied = vi.fn();
    const provider = new TalariaGatewayProvider({
      venue: "binance",
      gatewayClient: client,
      instruments: [BINANCE_BTC],
      onBackfillNeedsReload,
      onBackfillBarsApplied,
    });
    await provider.getBars("BTC-USDT-PERP", "60", {});
    const unsub = provider.subscribe("BTC-USDT-PERP", "60", () => {});

    // Right-side contiguous catchup at t0+3h must NOT trigger full reload despite historical gap at t0+1h
    emitEvent({
      type: "market.bars_backfilled",
      tsUtc: t0 + 3 * hMs,
      instrumentId: BINANCE_BTC.instrumentId,
      timeframe: "1h",
      reason: "catchup",
      bars: [makeBar(BINANCE_BTC.instrumentId, "1h", t0 + 3 * hMs, "50300")],
    });
    expect(onBackfillBarsApplied).toHaveBeenCalledTimes(1);
    expect(onBackfillNeedsReload).not.toHaveBeenCalled();

    // Non-contiguous backfill [t0+3h, t0+5h] that skips known gap slot t0+4h must NOT falsely trigger gap reload
    const internalProvider = provider as unknown as {
      gapSlotTimesByMarket: Map<string, Set<number>>;
      lastRealBarByMarket: Map<string, unknown>;
    };
    const marketKey = `${BINANCE_BTC.instrumentId}|1h`;
    const slots = internalProvider.gapSlotTimesByMarket.get(marketKey) ?? new Set<number>();
    slots.add(t0 + 4 * hMs);
    internalProvider.gapSlotTimesByMarket.set(marketKey, slots);
    emitEvent({
      type: "market.bars_backfilled",
      tsUtc: t0 + 5 * hMs,
      instrumentId: BINANCE_BTC.instrumentId,
      timeframe: "1h",
      reason: "catchup",
      bars: [
        makeBar(BINANCE_BTC.instrumentId, "1h", t0 + 3 * hMs, "50300"),
        makeBar(BINANCE_BTC.instrumentId, "1h", t0 + 5 * hMs, "50500"),
      ],
    });
    expect(onBackfillNeedsReload).not.toHaveBeenCalled();

    // Backfill hitting the historical gap slot at t0+1h MUST trigger reload
    emitEvent({
      type: "market.bars_backfilled",
      tsUtc: t0 + 3 * hMs,
      instrumentId: BINANCE_BTC.instrumentId,
      timeframe: "1h",
      reason: "gap_heal",
      bars: [makeBar(BINANCE_BTC.instrumentId, "1h", t0 + hMs, "50100")],
    });
    expect(onBackfillNeedsReload).toHaveBeenCalledTimes(1);
    unsub();
    provider.destroy();
    expect(internalProvider.gapSlotTimesByMarket.size).toBe(0);
    expect(internalProvider.lastRealBarByMarket.size).toBe(0);
  });

  it("does not abort sibling panes with externalSignal on the same instrument and emits onLiveGapDetected once per market", async () => {
    const hMs = 3_600_000;
    const t0 = Date.UTC(2026, 11, 20, 10, 0, 0);
    const signals: AbortSignal[] = [];
    const { client, emitEvent } = makeMockGatewayClient({
      barsByQuery: () => [makeBar(BINANCE_BTC.instrumentId, "1h", t0, "50000")],
    });
    const origQueryBars = client.queryBars.bind(client);
    client.queryBars = async (instId, tf, cutoff, limit, inc, before, signal) => {
      if (signal) signals.push(signal);
      await new Promise((r) => setTimeout(r, 20));
      return origQueryBars(instId, tf, cutoff, limit, inc, before);
    };
    const onLiveGapDetected = vi.fn();
    const provider = new TalariaGatewayProvider({
      venue: "binance",
      gatewayClient: client,
      instruments: [BINANCE_BTC],
      onLiveGapDetected,
    });
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    await Promise.all([
      provider.getBarsProgressive("BTC-USDT-PERP", "60", {}, () => {}, { signal: ac1.signal }),
      provider.getBarsProgressive("BTC-USDT-PERP", "15", {}, () => {}, { signal: ac2.signal }),
    ]);
    expect(signals).toHaveLength(2);
    expect(signals[0]?.aborted).toBe(false);
    expect(signals[1]?.aborted).toBe(false);

    const unsub1 = provider.subscribe("BTC-USDT-PERP", "60", () => {});
    const unsub2 = provider.subscribe("BTC-USDT-PERP", "60", () => {});
    emitEvent({
      type: "market.tick",
      tsUtc: t0 + 4 * hMs,
      tick: {
        instrumentId: BINANCE_BTC.instrumentId,
        timeframe: "1h",
        tsEvent: t0 + 4 * hMs,
        tsAvailable: t0 + 4 * hMs,
        bar: makeBar(BINANCE_BTC.instrumentId, "1h", t0 + 4 * hMs, "50400"),
        isBarClosed: false,
      },
    });
    expect(onLiveGapDetected).toHaveBeenCalledTimes(1);
    unsub1();
    unsub2();
  });
});
