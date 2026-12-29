import { describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord, type PointInTimeView } from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { PLUGIN_RENKO_STATE_ID, renkoStatePlugin } from "../src/index.js";

function makeView(closes: readonly string[], cutoffBars = closes.length): PointInTimeView {
  const bars: BarRecord[] = closes.map((close, idx) => ({
    instrumentId: "binance_usdm:BTC/USDT:USDT",
    timeframe: "4h",
    tsEvent: 1_700_000_000_000 + idx * 14_400_000,
    tsAvailable: 1_700_000_000_000 + (idx + 1) * 14_400_000,
    open: assertDecimalStr(close),
    high: assertDecimalStr(String(Number(close) + 10)),
    low: assertDecimalStr(String(Number(close) - 10)),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("100"),
    isClosed: true,
  }));
  return {
    instrument: {
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      venue: "binance_usdm",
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
    timeframe: "4h",
    cutoffTs: 1_700_000_000_000 + cutoffBars * 14_400_000,
    bars,
    derivatives: [],
  };
}

describe("@talaria/plugin-renko-state", () => {
  it("defaults to percent brickMode and requires 2-brick reversal in fixed mode", () => {
    expect(renkoStatePlugin.manifest.id).toBe(PLUGIN_RENKO_STATE_ID);
    expect(renkoStatePlugin.manifest.paramsSchema.brickMode?.defaultValue).toBe("percent");
    expect(renkoStatePlugin.manifest.paramsSchema.brickPct?.defaultValue).toBe("1.0");

    const closes = [
      "1000", // anchor
      "1100", // white brick [1000, 1100]
      "1200", // white brick [1100, 1200]
      "1050", // only 1.5 bricks below 1200 -> stays white (flip level is 1000)
      "1000", // crosses brickLow - 100 = 1000 -> flips black [1100, 1000]
      "1200", // crosses brickHigh + 100 = 1200 -> flips white [1100, 1200]
    ];

    const res = renkoStatePlugin.compute(createPluginReadonlyContext(makeView(closes)), {
      brickMode: "fixed",
      brickFixed: assertDecimalStr("100"),
    });

    expect(res.series?.renkoTrend?.map((p) => p.value)).toEqual([
      null,
      "1",
      "1",
      "1",
      "-1",
      "1",
    ]);
    expect((res.signals ?? []).map((s) => s.signalName)).toEqual([
      "renko_black_brick_sell",
      "renko_white_brick_buy",
    ]);
    expect(res.overlays?.[0]?.geometry).toMatchObject({
      kind: "key_level",
      price: "1000",
    });
  });

  it("supports percent and atr modes without repainting past outputs", () => {
    const closes = ["1000", "1012", "1025", "1004", "990", "1020", "1045"];
    const pctPrefix = renkoStatePlugin.compute(createPluginReadonlyContext(makeView(closes, 5)), {
      brickMode: "percent",
      brickPct: assertDecimalStr("1.0"),
    });
    const pctFull = renkoStatePlugin.compute(createPluginReadonlyContext(makeView(closes)), {
      brickMode: "percent",
      brickPct: assertDecimalStr("1.0"),
    });
    expect(pctFull.series?.renkoTrend?.slice(0, 5)).toEqual(pctPrefix.series?.renkoTrend);

    const atrPrefix = renkoStatePlugin.compute(createPluginReadonlyContext(makeView(closes, 5)), {
      brickMode: "atr",
      atrLength: 5,
      atrMult: assertDecimalStr("1.0"),
    });
    const atrFull = renkoStatePlugin.compute(createPluginReadonlyContext(makeView(closes)), {
      brickMode: "atr",
      atrLength: 5,
      atrMult: assertDecimalStr("1.0"),
    });
    expect(atrFull.series?.renkoTrend?.slice(0, 5)).toEqual(atrPrefix.series?.renkoTrend);
    expect(() => renkoStatePlugin.validateParams?.({ brickFixed: assertDecimalStr("0") })).toThrow(RangeError);

    const directCtx = createPluginReadonlyContext(makeView(closes));
    expect(() =>
      renkoStatePlugin.compute(directCtx, { brickFixed: assertDecimalStr("-1") }),
    ).toThrow(RangeError);
    expect(() =>
      renkoStatePlugin.compute(directCtx, { brickFixed: assertDecimalStr("0") }),
    ).toThrow(RangeError);
    expect(() =>
      renkoStatePlugin.compute(directCtx, { brickFixed: assertDecimalStr("0.0000005") }),
    ).toThrow(RangeError);
    expect(() =>
      renkoStatePlugin.compute(directCtx, { brickFixed: assertDecimalStr("1000001") }),
    ).toThrow(RangeError);
  });
});
