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
});
