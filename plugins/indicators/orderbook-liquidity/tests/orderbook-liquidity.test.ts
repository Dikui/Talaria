import { describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type OrderBookSummaryRecord,
  type PointInTimeView,
} from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { orderbookLiquidityPlugin } from "../src/index.js";

const T0 = 1_760_000_040_000; // aligned to UTC minute boundary (1760000040000 / 60000 = 29333334)

function makeBar(minuteIdx: number, low: string, high: string, close: string): BarRecord {
  const tsEvent = T0 + minuteIdx * 60_000;
  return {
    instrumentId: "OKX:BTC-USDT-PERP",
    timeframe: "1m",
    tsEvent,
    tsAvailable: tsEvent + 60_000,
    open: assertDecimalStr(close),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("10"),
    isClosed: true,
  };
}

function makeSummary(
  minuteIdx: number,
  overrides: Partial<OrderBookSummaryRecord> = {},
): OrderBookSummaryRecord {
  const tsEvent = T0 + minuteIdx * 60_000 + 30_000;
  return {
    instrumentId: "OKX:BTC-USDT-PERP",
    tsEvent,
    tsAvailable: tsEvent + 100,
    bestBid: assertDecimalStr("90000"),
    bestAsk: assertDecimalStr("90009"),
    spreadBps: assertDecimalStr("1"),
    bidDepth05Pct: assertDecimalStr("500000"),
    askDepth05Pct: assertDecimalStr("400000"),
    obi05Pct: assertDecimalStr("0.1111"),
    bidDepth20Pct: assertDecimalStr("1500000"),
    askDepth20Pct: assertDecimalStr("1200000"),
    obi20Pct: assertDecimalStr("0.1111"),
    wallBandPct: assertDecimalStr("0.05"),
    bidWallPrice: assertDecimalStr("89800"),
    bidWallNotional: assertDecimalStr("1250000"),
    askWallPrice: assertDecimalStr("90400"),
    askWallNotional: assertDecimalStr("850000"),
    ...overrides,
  };
}

function makeView(
  bars: readonly BarRecord[],
  orderBookSummaries: readonly OrderBookSummaryRecord[],
  cutoffTs = T0 + bars.length * 60_000,
): PointInTimeView {
  return {
    instrument: {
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
    timeframe: "1m",
    cutoffTs,
    bars,
    derivatives: [],
    orderBookSummaries,
  };
}

describe("indicator.orderbook-liquidity", () => {
  it("emits aligned subpane series with null where no summary precedes the bar", () => {
    const bars = [
      makeBar(0, "89950", "90050", "90000"),
      makeBar(1, "89980", "90080", "90020"),
      makeBar(2, "90000", "90100", "90050"),
    ];
    const summaries = [
      makeSummary(1, {
        obi05Pct: assertDecimalStr("0.25"),
        bidDepth05Pct: assertDecimalStr("600000"),
        askDepth05Pct: assertDecimalStr("360000"),
        obi20Pct: assertDecimalStr("0.1"),
        bidDepth20Pct: assertDecimalStr("1100000"),
        askDepth20Pct: assertDecimalStr("900000"),
        spreadBps: assertDecimalStr("2.5"),
      }),
    ];
    const ctx = createPluginReadonlyContext(makeView(bars, summaries));
    const res = orderbookLiquidityPlugin.compute(ctx, {});

    expect(res.series?.obi05?.map((p) => p.value)).toEqual([null, "0.25", "0.25"]);
    expect(res.series?.bidDepth05?.map((p) => p.value)).toEqual([null, "600000", "600000"]);
    expect(res.series?.askDepth05?.map((p) => p.value)).toEqual([null, "360000", "360000"]);
    expect(res.series?.obi20?.map((p) => p.value)).toEqual([null, "0.1", "0.1"]);
    expect(res.series?.bidDepth20?.map((p) => p.value)).toEqual([null, "1100000", "1100000"]);
    expect(res.series?.askDepth20?.map((p) => p.value)).toEqual([null, "900000", "900000"]);
    expect(res.series?.spreadBps?.map((p) => p.value)).toEqual([null, "2.5", "2.5"]);
  });

  it("filters transient spoofing walls and emits persistent Bid/Ask Wall zone overlays", () => {
    const bars = [
      makeBar(0, "89900", "90100", "90000"),
      makeBar(1, "89900", "90100", "90010"),
      makeBar(2, "89900", "90100", "90020"),
      makeBar(3, "89780", "90100", "89950"),
    ];
    // Bid wall persists across minutes 1, 2, 3 (3m >= 3m) within 0.1% tolerance;
    // Ask wall jumps price on minute 3 so streak is only 1m (< 3m spoofing filter).
    const summaries = [
      makeSummary(0, { bidWallPrice: assertDecimalStr("89200"), askWallPrice: assertDecimalStr("90400") }),
      makeSummary(1, { bidWallPrice: assertDecimalStr("89800"), askWallPrice: assertDecimalStr("90400") }),
      makeSummary(2, { bidWallPrice: assertDecimalStr("89820"), askWallPrice: assertDecimalStr("90400") }),
      makeSummary(3, {
        bidWallPrice: assertDecimalStr("89810"),
        bidWallNotional: assertDecimalStr("1500000"),
        askWallPrice: assertDecimalStr("91200"),
        askWallNotional: assertDecimalStr("900000"),
      }),
    ];

    const ctx = createPluginReadonlyContext(makeView(bars, summaries));
    const res = orderbookLiquidityPlugin.compute(ctx, { minPersistenceMinutes: 3 });

    expect(res.overlays).toHaveLength(1);
    const bidWall = res.overlays![0]!;
    expect(bidWall.key).toBe(`bid-wall:${summaries[1]!.tsEvent}`);
    expect(bidWall.kind).toBe("zone");
    expect(bidWall.title).toBe("Bid Wall $1.5M (3m)");
    expect(bidWall.geometry).toEqual({
      kind: "zone",
      lowerPrice: "89787.5",
      upperPrice: "89832.5",
      startTs: bars[1]!.tsEvent,
    });

    // Bar 3 low=89780..high=90100 overlaps bid wall [89787.5, 89832.5] -> bid_wall_support
    expect(res.signals?.some((s) => s.signalName === "bid_wall_support" && s.direction === "bullish")).toBe(
      true,
    );
  });

  it("emits liquidity_spread_widening and ask_wall_resistance signals when triggered", () => {
    const bars = [
      makeBar(0, "89950", "90050", "90000"),
      makeBar(1, "90000", "90420", "90350"),
    ];
    const summaries = [
      makeSummary(0, { askWallPrice: assertDecimalStr("90400"), spreadBps: assertDecimalStr("5") }),
      makeSummary(1, {
        askWallPrice: assertDecimalStr("90400"),
        askWallNotional: assertDecimalStr("750000"),
        spreadBps: assertDecimalStr("12.5"),
      }),
    ];
    const ctx = createPluginReadonlyContext(makeView(bars, summaries));
    const res = orderbookLiquidityPlugin.compute(ctx, {
      minPersistenceMinutes: 2,
      spreadAlertBps: assertDecimalStr("10"),
    });

    expect(
      res.overlays?.some(
        (o) => o.key === `ask-wall:${summaries[0]!.tsEvent}` && o.title === "Ask Wall $750K (2m)",
      ),
    ).toBe(true);
    expect(
      res.signals?.some(
        (s) => s.signalName === "liquidity_spread_widening" && s.direction === "bearish",
      ),
    ).toBe(true);
    expect(
      res.signals?.some(
        (s) => s.signalName === "ask_wall_resistance" && s.direction === "bearish",
      ),
    ).toBe(true);
  });

  it("emits liquidity_depth_drop when ±0.5% depth drops sharply and suppresses stale walls after feed gap", () => {
    const bars = [
      makeBar(0, "89950", "90050", "90000"),
      makeBar(1, "89950", "90050", "90010"),
      makeBar(2, "89950", "90050", "90020"),
      makeBar(10, "89780", "90050", "89900"),
    ];
    const dropSummaries = [
      makeSummary(0, {
        bidDepth05Pct: assertDecimalStr("600000"),
        askDepth05Pct: assertDecimalStr("400000"),
      }),
      makeSummary(1, {
        bidDepth05Pct: assertDecimalStr("150000"),
        askDepth05Pct: assertDecimalStr("150000"),
      }),
    ];
    const dropCtx = createPluginReadonlyContext(makeView(bars.slice(0, 2), dropSummaries));
    const dropRes = orderbookLiquidityPlugin.compute(dropCtx, { depthDropPct: assertDecimalStr("50") });
    expect(
      dropRes.signals?.some(
        (s) => s.signalName === "liquidity_depth_drop" && s.direction === "bearish",
      ),
    ).toBe(true);

    // Summaries end at minute 2, while latest closed bar is minute 10 -> stale wall must not emit
    const staleSummaries = [makeSummary(0), makeSummary(1), makeSummary(2)];
    const staleCtx = createPluginReadonlyContext(makeView(bars, staleSummaries, T0 + 11 * 60_000));
    const staleRes = orderbookLiquidityPlugin.compute(staleCtx, { minPersistenceMinutes: 3 });
    expect(staleRes.overlays).toEqual([]);
  });

  it("assigns distinct overlay keys for two separate walls and exposes version 0.2.0", () => {
    expect(orderbookLiquidityPlugin.manifest.version).toBe("0.2.0");

    const bars = [
      makeBar(0, "89900", "90100", "90000"),
      makeBar(1, "89900", "90100", "90010"),
      makeBar(2, "89900", "90100", "90020"),
      makeBar(3, "89900", "90100", "90030"),
      makeBar(4, "89900", "90100", "90040"),
    ];
    // Wall 1 at minutes 0..1 around 89000; gap / price jump at minute 2; Wall 2 at minutes 3..4 around 89800
    const summaries = [
      makeSummary(0, { bidWallPrice: assertDecimalStr("89000") }),
      makeSummary(1, { bidWallPrice: assertDecimalStr("89000") }),
      makeSummary(3, { bidWallPrice: assertDecimalStr("89800") }),
      makeSummary(4, { bidWallPrice: assertDecimalStr("89800") }),
    ];

    const res1 = orderbookLiquidityPlugin.compute(
      createPluginReadonlyContext(makeView(bars.slice(0, 2), summaries.slice(0, 2))),
      { minPersistenceMinutes: 2 },
    );
    const res2 = orderbookLiquidityPlugin.compute(
      createPluginReadonlyContext(makeView(bars, summaries)),
      { minPersistenceMinutes: 2 },
    );
    const wall1 = res1.overlays?.find((o) => o.key.startsWith("bid-wall:"));
    const wall2 = res2.overlays?.find((o) => o.key.startsWith("bid-wall:"));

    expect(wall1).toBeDefined();
    expect(wall2).toBeDefined();
    expect(wall1!.key).toBe(`bid-wall:${summaries[0]!.tsEvent}`);
    expect(wall2!.key).toBe(`bid-wall:${summaries[2]!.tsEvent}`);
    expect(wall1!.key).not.toBe(wall2!.key);
  });

  it("ignores unclosed bars and future orderBookSummaries with tsAvailable > cutoffTs (PIT invariance)", () => {
    const bars = [makeBar(0, "89900", "90100", "90000"), makeBar(1, "89900", "90100", "90010")];
    const summaries = [
      makeSummary(0, { askWallPrice: assertDecimalStr("90400") }),
      makeSummary(1, { askWallPrice: assertDecimalStr("90400") }),
    ];
    const cutoffTs = bars[1]!.tsAvailable;
    const baseView = makeView(bars, summaries, cutoffTs);
    const leakyView: PointInTimeView = {
      ...baseView,
      bars: [
        ...bars,
        { ...makeBar(2, "89000", "92000", "91000"), tsAvailable: cutoffTs, isClosed: false },
        { ...makeBar(3, "89000", "92000", "91000"), tsAvailable: cutoffTs + 1, isClosed: true },
      ],
      orderBookSummaries: [
        ...summaries,
        {
          ...makeSummary(2, { spreadBps: assertDecimalStr("99") }),
          tsAvailable: cutoffTs + 1,
        },
      ],
    };

    expect(
      orderbookLiquidityPlugin.compute(createPluginReadonlyContext(leakyView), {
        minPersistenceMinutes: 2,
      }),
    ).toEqual(
      orderbookLiquidityPlugin.compute(createPluginReadonlyContext(baseView), {
        minPersistenceMinutes: 2,
      }),
    );
  });
});
