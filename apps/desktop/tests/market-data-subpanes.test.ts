import { describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type DerivativeRecord,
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
    ).toEqual(["oi", "ratio"]);
    expect(sanitizeMarketDataSubpanes(null)).toEqual([]);

    expect(isMarketDataSubpaneAvailable("oi", "perpetual")).toBe(true);
    expect(isMarketDataSubpaneAvailable("rates", "perpetual")).toBe(true);
    expect(isMarketDataSubpaneAvailable("ratio", "perpetual")).toBe(true);

    expect(isMarketDataSubpaneAvailable("oi", "spot")).toBe(false);
    expect(isMarketDataSubpaneAvailable("rates", "spot")).toBe(false);
    expect(isMarketDataSubpaneAvailable("ratio", "spot")).toBe(false);
  });

  it("strips raw market-data plugin subpanes while preserving formula indicators", () => {
    const bars = makeBars();
    const res = buildEffectiveChartSeries({
      bars,
      timeframe: "1m",
      contractType: "perpetual",
      pluginSeriesByPlugin: {
        "indicator.orderflow-cvd": [
          { tsEvent: bars[0]!.tsEvent, values: { delta: assertDecimalStr("2.5") } },
        ],
        "indicator.perp-derivatives": [
          { tsEvent: bars[0]!.tsEvent, values: { openInterestUsd: assertDecimalStr("1000000") } },
        ],
      },
      pluginSeriesMetaByPlugin: {
        "indicator.orderflow-cvd": {
          delta: { label: "Delta", pane: "subpane", style: "histogram" },
        },
        "indicator.perp-derivatives": {
          openInterestUsd: { label: "OI", pane: "subpane", style: "line" },
        },
      },
      enabledSubpanes: [],
      derivatives: [],
    });

    expect(Object.keys(res.seriesByPlugin)).toEqual(["indicator.orderflow-cvd"]);
    expect(Object.keys(res.seriesMetaByPlugin)).toEqual(["indicator.orderflow-cvd"]);
  });

  it("builds OI, Rates, and Ratio subpanes from raw market records", () => {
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

    const res = buildEffectiveChartSeries({
      bars,
      timeframe: "1m",
      contractType: "perpetual",
      pluginSeriesByPlugin: {},
      pluginSeriesMetaByPlugin: {},
      enabledSubpanes: ["oi", "rates", "ratio"],
      derivatives,
      marketDataSeries: {
        cvdMode: "unavailable",
        points: [
          {
            tsEvent: bars[0]!.tsEvent,
            openInterestUsd: assertDecimalStr("10010000"),
            basisBps: assertDecimalStr("10"),
            fundingBps: assertDecimalStr("1"),
            topTraderLsRatio: null,
          },
          {
            tsEvent: bars[1]!.tsEvent,
            openInterestUsd: assertDecimalStr("12000000"),
            basisBps: null,
            fundingBps: null,
            topTraderLsRatio: assertDecimalStr("1.45"),
          },
        ],
      },
    });

    expect(res.seriesByPlugin["market-data.oi"]?.map((p) => p.values.openInterestUsd)).toEqual([
      "10010000",
      "12000000",
    ]);
    expect(res.seriesByPlugin["market-data.rates"]?.[0]?.values).toEqual({
      basisBps: "10",
      fundingBps: "1",
    });
    expect(res.seriesByPlugin["market-data.ratio"]?.map((p) => p.values.topTraderLsRatio)).toEqual([
      null,
      "1.45",
    ]);

    // Without Core marketDataSeries, renderer never computes float basis/funding/CVD/OI*close
    const noCoreRes = buildEffectiveChartSeries({
      bars,
      timeframe: "1m",
      contractType: "perpetual",
      pluginSeriesByPlugin: {},
      pluginSeriesMetaByPlugin: {},
      enabledSubpanes: ["oi", "rates", "ratio", "cvd-usd"],
      derivatives,
    });
    expect(noCoreRes.seriesByPlugin["market-data.rates"]).toBeUndefined();
    expect(noCoreRes.seriesByPlugin["market-data.cvd-usd"]).toBeUndefined();
    expect(noCoreRes.seriesByPlugin["market-data.oi"]?.map((p) => p.values.openInterestUsd)).toEqual([
      null,
      "12000000",
    ]);

    // Spot instrument ignores perpetual-only keys
    const spotRes = buildEffectiveChartSeries({
      bars,
      timeframe: "1m",
      contractType: "spot",
      pluginSeriesByPlugin: {},
      pluginSeriesMetaByPlugin: {},
      enabledSubpanes: ["oi", "rates", "ratio"],
      derivatives,
    });
    expect(Object.keys(spotRes.seriesByPlugin)).toEqual([]);
  });
});
