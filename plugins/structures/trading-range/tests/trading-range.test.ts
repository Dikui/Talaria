/**
 * Contract & lookahead-invariance tests for @talaria/plugin-trading-range.
 */
import { describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord, type PointInTimeView } from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { PLUGIN_TRADING_RANGE_ID, tradingRangePlugin } from "../src/index.js";

function makeBars(candles: readonly [string, string, string, string][]): BarRecord[] {
  return candles.map(([open, high, low, close], idx) => ({
    instrumentId: "binance_usdm:BTC/USDT:USDT",
    timeframe: "4h",
    tsEvent: 1_700_000_000_000 + idx * 14_400_000,
    tsAvailable: 1_700_000_000_000 + (idx + 1) * 14_400_000,
    open: assertDecimalStr(open),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("100"),
    isClosed: true,
  }));
}

function makeView(candles: readonly [string, string, string, string][], cutoffIndex?: number): PointInTimeView {
  const bars = makeBars(candles);
  const cutoffTs =
    cutoffIndex !== undefined
      ? bars[cutoffIndex]!.tsAvailable
      : bars[bars.length - 1]!.tsAvailable;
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
    cutoffTs,
    bars,
    derivatives: [],
  };
}

describe("@talaria/plugin-trading-range", () => {
  it("validates params and exposes structure manifest", () => {
    expect(tradingRangePlugin.manifest.id).toBe(PLUGIN_TRADING_RANGE_ID);
    expect(tradingRangePlugin.manifest.kind).toBe("structure");
    expect(() => tradingRangePlugin.validateParams?.({ confirmBars: 0 })).toThrow(RangeError);
    expect(() =>
      tradingRangePlugin.validateParams?.({ tolerancePct: assertDecimalStr("10") }),
    ).toThrow(RangeError);
  });

  it("requires double-tested swing boundaries, enforces confirmBars delay, and marks breakouts", () => {
    // confirmBars = 1
    // idx 1: high 110 (confirmed idx 2)
    // idx 3: low 100 (confirmed idx 4)
    // idx 5: high 109.8 (confirmed idx 6)
    // idx 7: low 100.2 (confirmed idx 8 -> locks [100..110], Mid 105!)
    const baseCandles: [string, string, string, string][] = [
      ["103", "105", "102", "104"], // 0
      ["104", "110", "104", "108"], // 1: H1 = 110
      ["108", "109", "103", "104"], // 2
      ["104", "105", "100", "102"], // 3: L1 = 100
      ["102", "107", "101", "106"], // 4
      ["106", "109.8", "105", "107"], // 5: H2 = 109.8
      ["107", "108", "102", "103"], // 6
      ["103", "105", "100.2", "104"], // 7: L2 = 100.2
      ["104", "108", "103", "107"], // 8: confirms L2
      ["107", "109", "104", "106"], // 9: stays inside range
    ];

    // Before idx 8 confirms L2, no double-tested box should be emitted
    const beforeConfirm = tradingRangePlugin.compute(
      createPluginReadonlyContext(makeView(baseCandles.slice(0, 8))),
      { confirmBars: 1, tolerancePct: assertDecimalStr("0.4"), maxBreakPct: assertDecimalStr("0.5") },
    );
    expect(beforeConfirm.overlays).toEqual([]);

    // At idx 8, range locks cleanly with 50% midline metadata in title
    const atConfirm = tradingRangePlugin.compute(
      createPluginReadonlyContext(makeView(baseCandles.slice(0, 9))),
      { confirmBars: 1, tolerancePct: assertDecimalStr("0.4"), maxBreakPct: assertDecimalStr("0.5") },
    );
    expect(atConfirm.overlays).toHaveLength(1);
    expect(atConfirm.overlays![0]).toMatchObject({
      kind: "zone",
      title: "Trading Range (100-110 | Mid 105)",
      geometry: {
        kind: "zone",
        lowerPrice: "100",
        upperPrice: "110",
        startTs: makeBars(baseCandles)[1]!.tsEvent,
      },
    });
    expect((atConfirm.overlays![0]!.geometry as { endTs?: number }).endTs).toBeUndefined();

    // Appending future bars up to idx 9 (inside box) keeps exact same output at cutoff idx 8
    const atCutoff8WithFuture = tradingRangePlugin.compute(
      createPluginReadonlyContext(makeView(baseCandles, 8)),
      { confirmBars: 1, tolerancePct: assertDecimalStr("0.4"), maxBreakPct: assertDecimalStr("0.5") },
    );
    expect(atCutoff8WithFuture).toEqual(atConfirm);

    // Closed breakout bar idx 10 (> 110 * 1.005 = 110.55) closes the active range
    const withBreakout: [string, string, string, string][] = [
      ...baseCandles,
      ["106", "113", "106", "112"], // 10: closes above upperBreak
    ];
    const activeAfterBreak = tradingRangePlugin.compute(
      createPluginReadonlyContext(makeView(withBreakout)),
      {
        confirmBars: 1,
        tolerancePct: assertDecimalStr("0.4"),
        maxBreakPct: assertDecimalStr("0.5"),
        onlyActive: true,
      },
    );
    expect(activeAfterBreak.overlays).toEqual([]);

    const allAfterBreak = tradingRangePlugin.compute(
      createPluginReadonlyContext(makeView(withBreakout)),
      {
        confirmBars: 1,
        tolerancePct: assertDecimalStr("0.4"),
        maxBreakPct: assertDecimalStr("0.5"),
        onlyActive: false,
      },
    );
    expect(allAfterBreak.overlays).toHaveLength(1);
    expect(allAfterBreak.overlays![0]!.geometry).toMatchObject({
      kind: "zone",
      lowerPrice: "100",
      upperPrice: "110",
      endTs: makeBars(withBreakout)[10]!.tsEvent,
    });
  });
});
