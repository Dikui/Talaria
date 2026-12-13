import { describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord, type PointInTimeView } from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { PLUGIN_THREE_LINE_BREAK_ID, threeLineBreakPlugin } from "../src/index.js";

function makeView(closes: readonly string[], cutoffBars = closes.length): PointInTimeView {
  const bars: BarRecord[] = closes.map((close, idx) => ({
    instrumentId: "binance_usdm:BTC/USDT:USDT",
    timeframe: "4h",
    tsEvent: 1_700_000_000_000 + idx * 14_400_000,
    tsAvailable: 1_700_000_000_000 + (idx + 1) * 14_400_000,
    open: assertDecimalStr(close),
    high: assertDecimalStr(close),
    low: assertDecimalStr(close),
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

describe("@talaria/plugin-three-line-break", () => {
  it("tracks 3-line break reversals, black shoe + white suit + neck, and extreme streak", () => {
    expect(threeLineBreakPlugin.manifest.id).toBe(PLUGIN_THREE_LINE_BREAK_ID);
    const closes = [
      "100", // anchor
      "102", // white 1 [100, 102]
      "104", // white 2 [102, 104]
      "106", // white 3 [104, 106]
      "101", // inside [100..106], does not break 100 -> no new line
      "99",  // breaks 100 -> black turnaround [104, 99] (tlb_turn_bearish)
      "97",  // short black shoe [99, 97]
      "105", // breaks above 104 -> white turnaround suit [99, 105] (tlb_turn_bullish)
      "108", // higher white neck [105, 108] -> tlb_black_shoe_white_suit_neck_buy
    ];

    const res = threeLineBreakPlugin.compute(createPluginReadonlyContext(makeView(closes)), {
      breakLines: 3,
      extremeStreak: 5,
      requireConfirmLine: false,
    });

    const sigNames = (res.signals ?? []).map((s) => s.signalName);
    expect(sigNames).toEqual([
      "tlb_turn_bearish",
      "tlb_neck_black_suit_black_shoe_sell",
      "tlb_turn_bullish",
      "tlb_black_shoe_white_suit_neck_buy",
    ]);
    expect(res.overlays).toHaveLength(1);
    expect(res.overlays?.[0]?.geometry).toMatchObject({
      kind: "key_level",
      price: "99",
    });
  });

  it("respects requireConfirmLine, 2-line sensitivity, and PIT lookahead invariance", () => {
    const closes = ["100", "102", "104", "106", "108", "103", "101", "100"];
    const twoLine = threeLineBreakPlugin.compute(createPluginReadonlyContext(makeView(closes)), {
      breakLines: 2,
      requireConfirmLine: true,
    });
    // In 2-line break, last 2 white lines are [104,106] and [106,108] -> reversal at 104
    // Bar 5 (103) breaks 104 -> black turnaround; bar 6 (101) confirms -> tlb_turn_bearish at bar 6
    const turnSigs = (twoLine.signals ?? []).filter((s) => s.signalName === "tlb_turn_bearish");
    expect(turnSigs).toHaveLength(1);
    expect(turnSigs[0]?.tsEvent).toBe(1_700_000_000_000 + 6 * 14_400_000);

    const prefix = threeLineBreakPlugin.compute(createPluginReadonlyContext(makeView(closes, 6)), {});
    const full = threeLineBreakPlugin.compute(createPluginReadonlyContext(makeView(closes)), {});
    expect(full.series?.tlbTrend?.slice(0, 6)).toEqual(prefix.series?.tlbTrend);
    expect(() => threeLineBreakPlugin.validateParams?.({ breakLines: 1 })).toThrow(RangeError);
  });
});
