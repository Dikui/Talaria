import { describe, expect, it } from "vitest";
import { assertDecimalStr, type PointInTimeView } from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { orderflowCvdPlugin } from "../src/index.js";

function makeView(useAlignedTaker = false): PointInTimeView {
  const t0 = 1_760_000_000_000;
  return {
    instrument: {
      instrumentId: "OKX:BTC-USDT-PERP",
      venue: "okx",
      symbol: "BTC/USDT:USDT",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      contractType: "perpetual",
      priceTick: assertDecimalStr("0.1"),
      qtyStep: assertDecimalStr("0.0001"),
      priceScale: 1,
      qtyScale: 4,
      active: true,
    },
    timeframe: "1m",
    cutoffTs: t0 + 180_000,
    bars: [
      {
        instrumentId: "OKX:BTC-USDT-PERP",
        timeframe: "1m",
        tsEvent: t0,
        tsAvailable: t0 + 60_000,
        open: assertDecimalStr("90000"),
        high: assertDecimalStr("90050"),
        low: assertDecimalStr("89950"),
        close: assertDecimalStr("90040"),
        volume: assertDecimalStr("10"),
        ...(useAlignedTaker ? {} : { takerBuyVolume: assertDecimalStr("7") }),
        isClosed: true,
      },
      {
        instrumentId: "OKX:BTC-USDT-PERP",
        timeframe: "1m",
        tsEvent: t0 + 60_000,
        tsAvailable: t0 + 120_000,
        open: assertDecimalStr("90040"),
        high: assertDecimalStr("90060"),
        low: assertDecimalStr("89980"),
        close: assertDecimalStr("90000"),
        volume: assertDecimalStr("12"),
        ...(useAlignedTaker ? {} : { takerBuyVolume: assertDecimalStr("4") }),
        isClosed: true,
      },
    ],
    derivatives: useAlignedTaker
      ? [
          {
            instrumentId: "OKX:BTC-USDT-PERP",
            kind: "taker_buy_volume",
            tsEvent: t0,
            tsAvailable: t0 + 60_000,
            value: assertDecimalStr("7"),
          },
          {
            instrumentId: "OKX:BTC-USDT-PERP",
            kind: "taker_sell_volume",
            tsEvent: t0,
            tsAvailable: t0 + 60_000,
            value: assertDecimalStr("3"),
          },
          {
            instrumentId: "OKX:BTC-USDT-PERP",
            kind: "taker_buy_volume",
            tsEvent: t0 + 60_000,
            tsAvailable: t0 + 120_000,
            value: assertDecimalStr("4"),
          },
          {
            instrumentId: "OKX:BTC-USDT-PERP",
            kind: "taker_sell_volume",
            tsEvent: t0 + 60_000,
            tsAvailable: t0 + 120_000,
            value: assertDecimalStr("8"),
          },
        ]
      : [],
  };
}

describe("indicator.orderflow-cvd", () => {
  it("computes bar taker delta and cumulative CVD from bar.takerBuyVolume", () => {
    const ctx = createPluginReadonlyContext(makeView(false));
    const res = orderflowCvdPlugin.compute(ctx, {});
    expect(res.series?.delta?.map((p) => p.value)).toEqual(["4", "-4"]);
    expect(res.series?.cvd?.map((p) => p.value)).toEqual(["4", "0"]);
  });

  it("falls back to aligned taker_buy_volume and taker_sell_volume derivatives when bar field is absent", () => {
    const ctx = createPluginReadonlyContext(makeView(true));
    const res = orderflowCvdPlugin.compute(ctx, {});
    expect(res.series?.delta?.map((p) => p.value)).toEqual(["4", "-4"]);
    expect(res.series?.cvd?.map((p) => p.value)).toEqual(["4", "0"]);
  });

  it("sums multiple finer 5m taker buckets within a 15m bar and prefers exact 15m granularity when present", () => {
    const t0 = 1_700_000_100_000;
    const view15m: PointInTimeView = {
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
      timeframe: "15m",
      cutoffTs: t0 + 1_800_000,
      bars: [
        {
          instrumentId: "OKX:BTC-USDT-PERP",
          timeframe: "15m",
          tsEvent: t0,
          tsAvailable: t0 + 900_000,
          open: assertDecimalStr("90000"),
          high: assertDecimalStr("90100"),
          low: assertDecimalStr("89900"),
          close: assertDecimalStr("90050"),
          volume: assertDecimalStr("30"),
          isClosed: true,
        },
        {
          instrumentId: "OKX:BTC-USDT-PERP",
          timeframe: "15m",
          tsEvent: t0 + 900_000,
          tsAvailable: t0 + 1_800_000,
          open: assertDecimalStr("90050"),
          high: assertDecimalStr("90200"),
          low: assertDecimalStr("90000"),
          close: assertDecimalStr("90150"),
          volume: assertDecimalStr("20"),
          isClosed: true,
        },
      ],
      derivatives: [
        // Bar 0: 3x 5m buckets -> deltas (10-4)=6, (5-8)=-3, (7-2)=5 => sum = 8
        {
          instrumentId: "OKX:BTC-USDT-PERP",
          kind: "taker_buy_volume",
          granularity: "5m",
          tsEvent: t0,
          tsAvailable: t0 + 300_000,
          value: assertDecimalStr("10"),
        },
        {
          instrumentId: "OKX:BTC-USDT-PERP",
          kind: "taker_sell_volume",
          granularity: "5m",
          tsEvent: t0,
          tsAvailable: t0 + 300_000,
          value: assertDecimalStr("4"),
        },
        {
          instrumentId: "OKX:BTC-USDT-PERP",
          kind: "taker_buy_volume",
          granularity: "5m",
          tsEvent: t0 + 300_000,
          tsAvailable: t0 + 600_000,
          value: assertDecimalStr("5"),
        },
        {
          instrumentId: "OKX:BTC-USDT-PERP",
          kind: "taker_sell_volume",
          granularity: "5m",
          tsEvent: t0 + 300_000,
          tsAvailable: t0 + 600_000,
          value: assertDecimalStr("8"),
        },
        {
          instrumentId: "OKX:BTC-USDT-PERP",
          kind: "taker_buy_volume",
          granularity: "5m",
          tsEvent: t0 + 600_000,
          tsAvailable: t0 + 900_000,
          value: assertDecimalStr("7"),
        },
        {
          instrumentId: "OKX:BTC-USDT-PERP",
          kind: "taker_sell_volume",
          granularity: "5m",
          tsEvent: t0 + 600_000,
          tsAvailable: t0 + 900_000,
          value: assertDecimalStr("2"),
        },
        // Bar 1: exact 15m bucket present (12 - 15 = -3)
        {
          instrumentId: "OKX:BTC-USDT-PERP",
          kind: "taker_buy_volume",
          granularity: "15m",
          tsEvent: t0 + 900_000,
          tsAvailable: t0 + 1_800_000,
          value: assertDecimalStr("12"),
        },
        {
          instrumentId: "OKX:BTC-USDT-PERP",
          kind: "taker_sell_volume",
          granularity: "15m",
          tsEvent: t0 + 900_000,
          tsAvailable: t0 + 1_800_000,
          value: assertDecimalStr("15"),
        },
      ],
    };

    const res = orderflowCvdPlugin.compute(createPluginReadonlyContext(view15m), {});
    expect(res.series?.delta?.map((p) => p.value)).toEqual(["8", "-3"]);
    expect(res.series?.cvd?.map((p) => p.value)).toEqual(["8", "5"]);
  });

  it("P1-11: does not pull stale prior-bar ASOF taker derivatives when switching from native bar.takerBuyVolume to an empty window", () => {
    const t0 = 1_760_000_000_000;
    const view: PointInTimeView = {
      instrument: {
        instrumentId: "OKX:BTC-USDT-PERP",
        venue: "okx",
        symbol: "BTC/USDT:USDT",
        baseAsset: "BTC",
        quoteAsset: "USDT",
        contractType: "perpetual",
        priceTick: assertDecimalStr("0.1"),
        qtyStep: assertDecimalStr("0.0001"),
        priceScale: 1,
        qtyScale: 4,
        active: true,
      },
      timeframe: "1m",
      cutoffTs: t0 + 180_000,
      bars: [
        {
          instrumentId: "OKX:BTC-USDT-PERP",
          timeframe: "1m",
          tsEvent: t0,
          tsAvailable: t0 + 60_000,
          open: assertDecimalStr("90000"),
          high: assertDecimalStr("90050"),
          low: assertDecimalStr("89950"),
          close: assertDecimalStr("90040"),
          volume: assertDecimalStr("10"),
          takerBuyVolume: assertDecimalStr("8"), // delta = 8*2 - 10 = 6
          isClosed: true,
        },
        {
          instrumentId: "OKX:BTC-USDT-PERP",
          timeframe: "1m",
          tsEvent: t0 + 60_000,
          tsAvailable: t0 + 120_000,
          open: assertDecimalStr("90040"),
          high: assertDecimalStr("90060"),
          low: assertDecimalStr("89980"),
          close: assertDecimalStr("90000"),
          volume: assertDecimalStr("12"),
          isClosed: true,
        },
      ],
      derivatives: [
        // Prior-bar taker derivatives at t0 that ASOF alignment exposes to bar 2
        {
          instrumentId: "OKX:BTC-USDT-PERP",
          kind: "taker_buy_volume",
          tsEvent: t0,
          tsAvailable: t0 + 60_000,
          value: assertDecimalStr("8"),
        },
        {
          instrumentId: "OKX:BTC-USDT-PERP",
          kind: "taker_sell_volume",
          tsEvent: t0,
          tsAvailable: t0 + 60_000,
          value: assertDecimalStr("2"),
        },
      ],
    };

    const res = orderflowCvdPlugin.compute(createPluginReadonlyContext(view), {});
    expect(res.series?.delta?.map((p) => p.value)).toEqual(["6", null]);
    expect(res.series?.cvd?.map((p) => p.value)).toEqual(["6", "6"]);
  });

  it("ignores unclosed bars and future taker derivatives beyond cutoffTs (PIT invariance)", () => {
    const t0 = 1_760_000_000_000;
    const baseView: PointInTimeView = {
      instrument: {
        instrumentId: "OKX:BTC-USDT-PERP",
        venue: "okx",
        symbol: "BTC/USDT:USDT",
        baseAsset: "BTC",
        quoteAsset: "USDT",
        contractType: "perpetual",
        priceTick: assertDecimalStr("0.1"),
        qtyStep: assertDecimalStr("0.0001"),
        priceScale: 1,
        qtyScale: 4,
        active: true,
      },
      timeframe: "1m",
      cutoffTs: t0 + 60_000,
      bars: [
        {
          instrumentId: "OKX:BTC-USDT-PERP",
          timeframe: "1m",
          tsEvent: t0,
          tsAvailable: t0 + 60_000,
          open: assertDecimalStr("90000"),
          high: assertDecimalStr("90050"),
          low: assertDecimalStr("89950"),
          close: assertDecimalStr("90040"),
          volume: assertDecimalStr("10"),
          takerBuyVolume: assertDecimalStr("8"),
          isClosed: true,
        },
      ],
      derivatives: [],
    };
    const leakyView: PointInTimeView = {
      ...baseView,
      bars: [
        ...baseView.bars,
        {
          ...baseView.bars[0]!,
          tsEvent: t0 + 60_000,
          tsAvailable: t0 + 60_000,
          takerBuyVolume: assertDecimalStr("1"),
          isClosed: false,
        },
        {
          ...baseView.bars[0]!,
          tsEvent: t0 + 120_000,
          tsAvailable: t0 + 60_001,
          takerBuyVolume: assertDecimalStr("9"),
          isClosed: true,
        },
      ],
    };

    expect(orderflowCvdPlugin.compute(createPluginReadonlyContext(leakyView), {})).toEqual(
      orderflowCvdPlugin.compute(createPluginReadonlyContext(baseView), {}),
    );
  });
});
