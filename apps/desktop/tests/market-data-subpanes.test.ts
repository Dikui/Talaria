import { describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type DerivativeRecord,
  type LiquidationRecord,
  type OrderBookSummaryRecord,
} from "@talaria/types";
import {
  buildEffectiveChartSeries,
  isMarketDataSubpaneAvailable,
  sanitizeMarketDataSubpanes,
} from "../src/renderer/lib/market-data-subpanes.js";

function makeBars(): BarRecord[] {
  return [
    {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: 1_700_000_000_000,
      tsAvailable: 1_700_000_000_100,
      open: assertDecimalStr("50000"),
      high: assertDecimalStr("50100"),
      low: assertDecimalStr("49950"),
      close: assertDecimalStr("50050"),
      volume: assertDecimalStr("10"),
      isClosed: true,
    },
    {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: 1_700_000_060_000,
      tsAvailable: 1_700_000_060_100,
      open: assertDecimalStr("50050"),
      high: assertDecimalStr("50200"),
      low: assertDecimalStr("50000"),
      close: assertDecimalStr("50100"),
      volume: assertDecimalStr("14"),
      isClosed: true,
    },
  ];
}

describe("market-data-subpanes", () => {
  it("sanitizes market data subpane keys and checks contract availability", () => {
    expect(
      sanitizeMarketDataSubpanes(["ratio", "invalid", "oi", "ratio", 123, "orderbook"]),
    ).toEqual(["oi", "ratio", "orderbook"]);
    expect(sanitizeMarketDataSubpanes(null)).toEqual([]);

    expect(isMarketDataSubpaneAvailable("oi", "perpetual")).toBe(true);
    expect(isMarketDataSubpaneAvailable("rates", "perpetual")).toBe(true);
    expect(isMarketDataSubpaneAvailable("ratio", "perpetual")).toBe(true);
    expect(isMarketDataSubpaneAvailable("liquidations", "perpetual")).toBe(true);
    expect(isMarketDataSubpaneAvailable("orderbook", "perpetual")).toBe(true);

    expect(isMarketDataSubpaneAvailable("oi", "spot")).toBe(false);
    expect(isMarketDataSubpaneAvailable("rates", "spot")).toBe(false);
    expect(isMarketDataSubpaneAvailable("ratio", "spot")).toBe(false);
    expect(isMarketDataSubpaneAvailable("liquidations", "spot")).toBe(false);
    expect(isMarketDataSubpaneAvailable("orderbook", "spot")).toBe(true);
  });

  it("strips raw market-data plugin subpanes while preserving formula indicators", () => {
    const bars = makeBars();
    const res = buildEffectiveChartSeries({
      bars,
      timeframe: "1m",
      contractType: "perpetual",
      pluginSeriesByPlugin: {
        "indicator.ema": [{ tsEvent: bars[0]!.tsEvent, values: { ema: assertDecimalStr("50020") } }],
        "indicator.orderflow-cvd": [
          { tsEvent: bars[0]!.tsEvent, values: { delta: assertDecimalStr("2.5") } },
        ],
        "indicator.perp-derivatives": [
          { tsEvent: bars[0]!.tsEvent, values: { openInterestUsd: assertDecimalStr("1000000") } },
        ],
        "indicator.liquidation-flow": [
          { tsEvent: bars[0]!.tsEvent, values: { longLiqNotional: assertDecimalStr("50000") } },
        ],
        "indicator.orderbook-liquidity": [
          { tsEvent: bars[0]!.tsEvent, values: { obi05: assertDecimalStr("0.2") } },
        ],
      },
      pluginSeriesMetaByPlugin: {
        "indicator.ema": { ema: { label: "EMA", pane: "price", style: "line" } },
        "indicator.perp-derivatives": {
          openInterestUsd: { label: "OI", pane: "subpane", style: "line" },
        },
      },
      enabledSubpanes: [],
      derivatives: [],
      liquidations: [],
      orderBookSummaries: [],
    });

    expect(Object.keys(res.seriesByPlugin)).toEqual(["indicator.ema", "indicator.orderflow-cvd"]);
    expect(Object.keys(res.seriesMetaByPlugin)).toEqual(["indicator.ema"]);
  });

  it("builds OI, Rates, Ratio, Liquidations, and OrderBook subpanes from raw market records", () => {
    const bars = makeBars();
    const derivatives: DerivativeRecord[] = [
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        kind: "open_interest",
        tsEvent: bars[0]!.tsEvent,
        tsAvailable: bars[0]!.tsAvailable,
        value: assertDecimalStr("200"),
      },
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        kind: "open_interest_value",
        tsEvent: bars[1]!.tsEvent,
        tsAvailable: bars[1]!.tsAvailable,
        value: assertDecimalStr("12000000"),
      },
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        kind: "mark_price",
        tsEvent: bars[0]!.tsEvent,
        tsAvailable: bars[0]!.tsAvailable,
        value: assertDecimalStr("50050"),
      },
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        kind: "index_price",
        tsEvent: bars[0]!.tsEvent,
        tsAvailable: bars[0]!.tsAvailable,
        value: assertDecimalStr("50000"),
      },
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        kind: "funding_rate",
        tsEvent: bars[0]!.tsEvent,
        tsAvailable: bars[0]!.tsAvailable,
        value: assertDecimalStr("0.0001"),
      },
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        kind: "top_long_short_position_ratio",
        tsEvent: bars[1]!.tsEvent,
        tsAvailable: bars[1]!.tsAvailable,
        value: assertDecimalStr("1.45"),
      },
    ];
    const liquidations: LiquidationRecord[] = [
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        tsEvent: bars[0]!.tsEvent + 10_000,
        tsAvailable: bars[0]!.tsEvent + 10_100,
        side: "long",
        price: assertDecimalStr("50000"),
        qty: assertDecimalStr("2"),
        notional: assertDecimalStr("100000"),
        source: "ws",
      },
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        tsEvent: bars[0]!.tsEvent + 20_000,
        tsAvailable: bars[0]!.tsEvent + 20_100,
        side: "short",
        price: assertDecimalStr("50100"),
        qty: assertDecimalStr("1"),
        notional: assertDecimalStr("50100"),
        source: "ws",
      },
    ];
    const orderBookSummaries: OrderBookSummaryRecord[] = [
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        tsEvent: bars[1]!.tsEvent + 5_000,
        tsAvailable: bars[1]!.tsEvent + 5_050,
        bestBid: assertDecimalStr("50099"),
        bestAsk: assertDecimalStr("50101"),
        spreadBps: assertDecimalStr("0.4"),
        bidDepth05Pct: assertDecimalStr("2000000"),
        askDepth05Pct: assertDecimalStr("1500000"),
        obi05Pct: assertDecimalStr("14.28"),
        bidDepth20Pct: assertDecimalStr("5000000"),
        askDepth20Pct: assertDecimalStr("4500000"),
        obi20Pct: assertDecimalStr("5.26"),
        wallBandPct: assertDecimalStr("0.1"),
        bidWallPrice: assertDecimalStr("50000"),
        bidWallNotional: assertDecimalStr("900000"),
        askWallPrice: assertDecimalStr("50200"),
        askWallNotional: assertDecimalStr("800000"),
      },
    ];

    const res = buildEffectiveChartSeries({
      bars,
      timeframe: "1m",
      contractType: "perpetual",
      pluginSeriesByPlugin: {},
      pluginSeriesMetaByPlugin: {},
      enabledSubpanes: ["oi", "rates", "ratio", "liquidations", "orderbook"],
      derivatives,
      liquidations,
      orderBookSummaries,
    });

    // Bar 0 computes OI USD fallback from open_interest * close (200 * 50050 = 10010000); bar 1 uses open_interest_value
    expect(res.seriesByPlugin["market-data.oi"]?.map((p) => p.values.openInterestUsd)).toEqual([
      "10010000",
      "12000000",
    ]);
    // Basis (50050 - 50000)/50000 * 10000 = 10 bps; Funding 0.0001 * 10000 = 1 bps
    expect(res.seriesByPlugin["market-data.rates"]?.[0]?.values).toEqual({
      basisBps: "10",
      fundingBps: "1",
    });
    expect(res.seriesByPlugin["market-data.ratio"]?.map((p) => p.values.topTraderLsRatio)).toEqual([
      null,
      "1.45",
    ]);
    expect(res.seriesByPlugin["market-data.liquidations"]?.[0]?.values).toEqual({
      longLiqNotional: "100000",
      shortLiqNotional: "50100",
      netLiqDelta: "-49900",
    });
    expect(res.seriesByPlugin["market-data.orderbook"]?.[1]?.values).toEqual({
      obi05: "14.28",
      obi20: "5.26",
    });

    // Spot instrument ignores perpetual-only keys and keeps orderbook
    const spotRes = buildEffectiveChartSeries({
      bars,
      timeframe: "1m",
      contractType: "spot",
      pluginSeriesByPlugin: {},
      pluginSeriesMetaByPlugin: {},
      enabledSubpanes: ["oi", "rates", "ratio", "liquidations", "orderbook"],
      derivatives,
      liquidations,
      orderBookSummaries,
    });
    expect(Object.keys(spotRes.seriesByPlugin)).toEqual(["market-data.orderbook"]);
  });
});
