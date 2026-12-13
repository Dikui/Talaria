/**
 * Contract & lookahead-invariance tests for @talaria/plugin-liquidity-sweep.
 */
import { describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord, type PointInTimeView } from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { PLUGIN_LIQUIDITY_SWEEP_ID, liquiditySweepPlugin } from "../src/index.js";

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

describe("@talaria/plugin-liquidity-sweep", () => {
  it("declares neutral sweep_reclaim and directional sweep_choch_* signals", () => {
    expect(liquiditySweepPlugin.manifest.id).toBe(PLUGIN_LIQUIDITY_SWEEP_ID);
    expect(liquiditySweepPlugin.manifest.kind).toBe("signal");
    expect(liquiditySweepPlugin.manifest.signalsSchema).toMatchObject({
      sweep_reclaim: { direction: "neutral" },
      sweep_choch_bullish: { direction: "bullish" },
      sweep_choch_bearish: { direction: "bearish" },
    });
    expect(() => liquiditySweepPlugin.validateParams?.({ maxReclaimBars: 0 })).toThrow(RangeError);
    expect(() =>
      liquiditySweepPlugin.validateParams?.({ maxBreakAtrMult: assertDecimalStr("5") }),
    ).toThrow(RangeError);
  });

  it("emits neutral sweep_reclaim on single-bar wick sweep and sweep_choch_bullish on subsequent CHoCH", () => {
    // confirmBars = 1:
    // idx 1: swing low 100 (confirmed idx 2)
    // idx 3: swing high 108 (confirmed idx 4)
    // idx 5: wick sweeps below 100 to 96, closes 102 -> sweep_reclaim (neutral)
    // idx 6: closes 110 above 108 -> sweep_choch_bullish (bullish)
    const candles: [string, string, string, string][] = [
      ["105", "106", "103", "104"], // 0
      ["104", "105", "100", "103"], // 1: swing low 100
      ["103", "106", "102", "105"], // 2: confirms low 100
      ["105", "108", "104", "105"], // 3: swing high 108
      ["105", "106", "102", "103"], // 4: confirms high 108
      ["103", "104", "96", "102"],  // 5: wick sweep reclaim!
      ["102", "111", "101", "110"], // 6: bullish break above 108!
    ];

    const atSweep = liquiditySweepPlugin.compute(
      createPluginReadonlyContext(makeView(candles.slice(0, 6))),
      { confirmBars: 1, maxReclaimBars: 3, chochWindowBars: 6 },
    );
    expect(atSweep.signals).toEqual([
      expect.objectContaining({
        signalName: "sweep_reclaim",
        direction: "neutral",
        price: "102",
        metadata: expect.objectContaining({
          sweptSide: "low",
          expectedBias: "bullish",
          levelPrice: "100",
          sweepExtremePrice: "96",
          reclaimBars: "1",
        }),
      }),
    ]);

    // Cutoff invariance at bar 5 even when bar 6 exists in view
    const atCutoff5 = liquiditySweepPlugin.compute(
      createPluginReadonlyContext(makeView(candles, 5)),
      { confirmBars: 1, maxReclaimBars: 3, chochWindowBars: 6 },
    );
    expect(atCutoff5).toEqual(atSweep);

    const atBreak = liquiditySweepPlugin.compute(
      createPluginReadonlyContext(makeView(candles)),
      { confirmBars: 1, maxReclaimBars: 3, chochWindowBars: 6 },
    );
    expect(atBreak.signals).toEqual([
      expect.objectContaining({
        signalName: "sweep_reclaim",
        direction: "neutral",
        tsEvent: 1_700_000_000_000 + 5 * 14_400_000,
        price: "102",
      }),
      expect.objectContaining({
        signalName: "sweep_choch_bullish",
        direction: "bullish",
        tsEvent: 1_700_000_000_000 + 6 * 14_400_000,
        price: "110",
        metadata: expect.objectContaining({
          levelPrice: "108",
          sweepLevelPrice: "100",
          sweepExtremePrice: "96",
        }),
      }),
    ]);

    const cutoff5Ts = 1_700_000_000_000 + 5 * 14_400_000;
    expect(atBreak.signals?.filter((s) => s.tsEvent <= cutoff5Ts)).toEqual(atSweep.signals);
  });

  it("supports multi-bar shallow breach reclaim and rejects deep breaks or expired windows", () => {
    // confirmBars = 1, ATR ~ 4 (high-low ~ 4), maxBreakAtrMult = 0.5 -> allowed breach <= 2
    // idx 1: low 100 (confirmed idx 2)
    // idx 3: closes 99 (breach = 1 <= 2)
    // idx 4: closes 101 > 100 (reclaim in 2 bars <= 3)
    const multiBarCandles: [string, string, string, string][] = [
      ["104", "106", "102", "103"], // 0
      ["103", "104", "100", "102"], // 1: low 100
      ["102", "105", "101", "104"], // 2: confirms 100
      ["104", "104", "98", "99"],   // 3: shallow breach (-1)
      ["99", "102", "98.5", "101"], // 4: reclaims > 100
    ];
    const multiRes = liquiditySweepPlugin.compute(
      createPluginReadonlyContext(makeView(multiBarCandles)),
      { confirmBars: 1, maxReclaimBars: 3, maxBreakAtrMult: assertDecimalStr("0.5"), atrLength: 5 },
    );
    expect(multiRes.signals).toEqual([
      expect.objectContaining({
        signalName: "sweep_reclaim",
        direction: "neutral",
        metadata: expect.objectContaining({
          sweepExtremePrice: "98",
          reclaimBars: "2",
        }),
      }),
    ]);

    // Decisive breakdown (-10 far beyond 0.5*ATR) -> invalidates level, no reclaim emitted
    const breakdownCandles: [string, string, string, string][] = [
      ["104", "106", "102", "103"],
      ["103", "104", "100", "102"],
      ["102", "105", "101", "104"],
      ["104", "104", "89", "90"],  // deep close far below 100
      ["90", "103", "90", "102"],   // bounces back later, should NOT trigger sweep_reclaim
    ];
    const breakdownRes = liquiditySweepPlugin.compute(
      createPluginReadonlyContext(makeView(breakdownCandles)),
      { confirmBars: 1, maxReclaimBars: 3, maxBreakAtrMult: assertDecimalStr("0.5"), atrLength: 5 },
    );
    expect(breakdownRes.signals).toEqual([]);
  });

  it("emits sweep_choch_bearish after sweeping and reclaiming a swing high then breaking down", () => {
    const candles: [string, string, string, string][] = [
      ["100", "102", "99", "101"], // 0
      ["101", "108", "100", "103"], // 1: swing high 108
      ["103", "105", "101", "102"], // 2: confirms high 108
      ["102", "104", "98", "101"],  // 3: swing low 98
      ["101", "106", "100", "105"], // 4: confirms low 98
      ["105", "112", "104", "106"], // 5: upper wick sweeps 108, closes 106 -> sweep_reclaim
      ["106", "106", "95", "96"],   // 6: closes below 98 -> sweep_choch_bearish
    ];
    const atSweep = liquiditySweepPlugin.compute(
      createPluginReadonlyContext(makeView(candles.slice(0, 6))),
      { confirmBars: 1, maxReclaimBars: 3, chochWindowBars: 6 },
    );
    expect(atSweep.signals).toEqual([
      expect.objectContaining({
        signalName: "sweep_reclaim",
        direction: "neutral",
        metadata: expect.objectContaining({
          sweptSide: "high",
          expectedBias: "bearish",
          levelPrice: "108",
          sweepExtremePrice: "112",
        }),
      }),
    ]);

    const atBreak = liquiditySweepPlugin.compute(
      createPluginReadonlyContext(makeView(candles)),
      { confirmBars: 1, maxReclaimBars: 3, chochWindowBars: 6 },
    );
    expect(atBreak.signals).toEqual([
      expect.objectContaining({
        signalName: "sweep_reclaim",
        direction: "neutral",
        tsEvent: 1_700_000_000_000 + 5 * 14_400_000,
        price: "106",
      }),
      expect.objectContaining({
        signalName: "sweep_choch_bearish",
        direction: "bearish",
        tsEvent: 1_700_000_000_000 + 6 * 14_400_000,
        price: "96",
        metadata: expect.objectContaining({
          levelPrice: "98",
          sweepLevelPrice: "108",
          sweepExtremePrice: "112",
        }),
      }),
    ]);

    const cutoff5Ts = 1_700_000_000_000 + 5 * 14_400_000;
    expect(atBreak.signals?.filter((s) => s.tsEvent <= cutoff5Ts)).toEqual(atSweep.signals);
  });

  it("supports requireChochOnly to restrict sweep confirmation to counter-trend CHoCH reversals", () => {
    // 1. Continuation sweep (uptrend already established by decisive bar 3 BOS, then sweep low 101 + BOS > 112)
    const bosContinuationCandles: [string, string, string, string][] = [
      ["100", "102", "99", "101"],    // 0
      ["101", "105", "100", "104"],   // 1: swing high 105
      ["104", "104.5", "102", "103"], // 2: confirms high 105
      ["103", "112", "103", "111"],   // 3: decisive Bullish BOS > 105 -> trend = bullish; swing high 112
      ["111", "111", "101", "102"],   // 4: confirms high 112; swing low 101
      ["102", "107", "103", "105"],   // 5: confirms low 101
      ["105", "106", "99", "104"],    // 6: wick sweep below 101 -> sweep_reclaim
      ["104", "114", "103", "113"],   // 7: closes above 112 -> BOS continuation
    ];

    const bosDefault = liquiditySweepPlugin.compute(
      createPluginReadonlyContext(makeView(bosContinuationCandles)),
      { confirmBars: 1, maxReclaimBars: 3, chochWindowBars: 6 },
    );
    expect(bosDefault.signals).toEqual([
      expect.objectContaining({ signalName: "sweep_reclaim", direction: "neutral" }),
      expect.objectContaining({
        signalName: "sweep_choch_bullish",
        direction: "bullish",
        metadata: expect.objectContaining({ breakKind: "bos", levelPrice: "112" }),
      }),
    ]);

    const bosStrict = liquiditySweepPlugin.compute(
      createPluginReadonlyContext(makeView(bosContinuationCandles)),
      { confirmBars: 1, maxReclaimBars: 3, chochWindowBars: 6, requireChochOnly: true },
    );
    expect(bosStrict.signals).toEqual([
      expect.objectContaining({ signalName: "sweep_reclaim", direction: "neutral" }),
    ]);

    // 2. True counter-trend CHoCH reversal (downtrend established by decisive bar 3 BOS, then sweep low 97 + CHoCH > 109)
    const chochReversalCandles: [string, string, string, string][] = [
      ["110", "112", "109", "110"],   // 0
      ["110", "111", "106", "107"],   // 1: swing low 106
      ["107", "108", "107", "107.5"], // 2: confirms low 106
      ["107.5", "109", "99", "100"],  // 3: decisive Bearish BOS < 106 -> trend = bearish; swing high 109
      ["100", "107", "97", "98"],     // 4: confirms high 109; swing low 97
      ["98", "106", "98", "105"],     // 5: confirms low 97
      ["105", "106", "95", "101"],    // 6: wick sweep below 97 -> sweep_reclaim
      ["101", "111", "100", "110"],   // 7: closes above 109 -> Bullish CHoCH!
    ];
    const chochStrict = liquiditySweepPlugin.compute(
      createPluginReadonlyContext(makeView(chochReversalCandles)),
      { confirmBars: 1, maxReclaimBars: 3, chochWindowBars: 6, requireChochOnly: true },
    );
    expect(chochStrict.signals).toEqual([
      expect.objectContaining({ signalName: "sweep_reclaim", direction: "neutral" }),
      expect.objectContaining({
        signalName: "sweep_choch_bullish",
        direction: "bullish",
        metadata: expect.objectContaining({ breakKind: "choch", levelPrice: "109" }),
      }),
    ]);
  });
});
