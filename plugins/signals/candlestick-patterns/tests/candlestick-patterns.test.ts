import { describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord, type PointInTimeView } from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { candlestickPatternsPlugin, PLUGIN_CANDLESTICK_PATTERNS_ID } from "../src/index.js";

function makeBars(candles: readonly [string, string, string, string, string?][]): BarRecord[] {
  return candles.map(([open, high, low, close, volume], idx) => ({
    instrumentId: "binance_usdm:BTC/USDT:USDT",
    timeframe: "4h",
    tsEvent: 1_700_000_000_000 + idx * 14_400_000,
    tsAvailable: 1_700_000_000_000 + (idx + 1) * 14_400_000,
    open: assertDecimalStr(open),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr(volume ?? "100"),
    isClosed: true,
  }));
}

function makeView(
  candles: readonly [string, string, string, string, string?][],
  cutoffBars = candles.length,
): PointInTimeView {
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
    bars: makeBars(candles),
    derivatives: [],
  };
}

function downtrendLead(count = 24): [string, string, string, string][] {
  const out: [string, string, string, string][] = [];
  let p = 200;
  for (let i = 0; i < count; i += 1) {
    const o = p;
    const c = p - 2;
    out.push([String(o), String(o + 1), String(c - 1), String(c)]);
    p = c;
  }
  return out;
}

function uptrendLead(count = 24): [string, string, string, string][] {
  const out: [string, string, string, string][] = [];
  let p = 100;
  for (let i = 0; i < count; i += 1) {
    const o = p;
    const c = p + 2;
    out.push([String(o), String(c + 1), String(o - 1), String(c)]);
    p = c;
  }
  return out;
}

describe("@talaria/plugin-candlestick-patterns", () => {
  it("defaults emitCandidateSignals to false and hides hanging_man_candidate unless enabled", () => {
    expect(candlestickPatternsPlugin.manifest.id).toBe(PLUGIN_CANDLESTICK_PATTERNS_ID);
    expect(candlestickPatternsPlugin.manifest.paramsSchema.emitCandidateSignals?.defaultValue).toBe(
      false,
    );
    expect(candlestickPatternsPlugin.manifest.paramsSchema.marketMode?.defaultValue).toBe(
      "continuous_24x7",
    );

    const lead = uptrendLead(24); // ends at 148
    const candles: [string, string, string, string][] = [
      ...lead,
      ["148.5", "149", "143", "148"], // bar 24: hanging man in uptrend (body=0.5, lower=5)
      ["148", "148.5", "146", "146.5"], // bar 25: closes < 148 -> hanging_man_confirmed_bearish
    ];

    const defaultRes = candlestickPatternsPlugin.compute(
      createPluginReadonlyContext(makeView(candles)),
      {},
    );
    const defaultNames = (defaultRes.signals ?? []).map((s) => s.signalName);
    expect(defaultNames).not.toContain("hanging_man_candidate");
    expect(defaultNames).toContain("hanging_man_confirmed_bearish");

    const candRes = candlestickPatternsPlugin.compute(
      createPluginReadonlyContext(makeView(candles)),
      { emitCandidateSignals: true },
    );
    const candNames = (candRes.signals ?? []).map((s) => s.signalName);
    expect(candNames).toContain("hanging_man_candidate");
    expect(candNames).toContain("hanging_man_confirmed_bearish");
  });

  it("detects hammer, bullish engulfing (24/7 vs strict_gap), and evening star with non-repainting PIT checks", () => {
    const down = downtrendLead(24); // ends at 152
    const bullCandles: [string, string, string, string][] = [
      ...down,
      ["151.6", "152", "145", "151.8"], // bar 24: hammer
      ["151.8", "152", "150", "150.5"], // bar 25: small black
      ["150.5", "155", "150.2", "154.5"], // bar 26: 24/7 bullish engulfing (open == prev close)
    ];

    const continuousRes = candlestickPatternsPlugin.compute(
      createPluginReadonlyContext(makeView(bullCandles)),
      { marketMode: "continuous_24x7" },
    );
    expect((continuousRes.signals ?? []).map((s) => s.signalName)).toEqual([
      "hammer_bullish",
      "bullish_engulfing",
    ]);

    const strictRes = candlestickPatternsPlugin.compute(
      createPluginReadonlyContext(makeView(bullCandles)),
      { marketMode: "strict_gap" },
    );
    // Strict gap rejects bar 26 because open === prev close (no downward gap open)
    expect((strictRes.signals ?? []).map((s) => s.signalName)).toEqual(["hammer_bullish"]);

    // Evening star in uptrend + PIT prefix invariance
    const up = uptrendLead(24); // ends at 148
    const eveningCandles: [string, string, string, string][] = [
      ...up,
      ["148", "154.5", "147.8", "154"], // bar 24: long white
      ["154", "154.6", "153.8", "154.2"], // bar 25: small body
      ["154.1", "154.2", "148", "148.5"], // bar 26: long black cutting below midpoint 151
    ];
    const prefix = candlestickPatternsPlugin.compute(
      createPluginReadonlyContext(makeView(eveningCandles, 26)),
      {},
    );
    const full = candlestickPatternsPlugin.compute(
      createPluginReadonlyContext(makeView(eveningCandles)),
      {},
    );
    expect((full.signals ?? []).map((s) => s.signalName)).toContain("evening_star_bearish");
    expect((full.signals ?? []).filter((s) => s.tsEvent <= 1_700_000_000_000 + 25 * 14_400_000)).toEqual(
      prefix.signals ?? [],
    );

    expect(() => candlestickPatternsPlugin.validateParams?.({ highVolumeMult: assertDecimalStr("0.5") })).toThrow(
      RangeError,
    );
  });
});
