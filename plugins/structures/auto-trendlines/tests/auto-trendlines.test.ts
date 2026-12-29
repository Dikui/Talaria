/**
 * Unit, geometry, clustering, and PIT tests for @talaria/plugin-auto-trendlines.
 */
import { describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord, type PointInTimeView } from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import {
  AUTO_TRENDLINES_MANIFEST,
  PLUGIN_AUTO_TRENDLINES_ID,
  autoTrendlinesPlugin,
  type AutoTrendlinesParams,
} from "../src/index.js";

const BASE_TS = 1_700_000_000_000;
const STEP_MS = 3_600_000; // 1h

function makeBars(
  candles: readonly [string, string, string, string][],
  tsOverrides?: Readonly<Record<number, { readonly tsAvailable?: number; readonly isClosed?: boolean }>>,
): BarRecord[] {
  return candles.map(([open, high, low, close], idx) => {
    const tsEvent = BASE_TS + idx * STEP_MS;
    const ov = tsOverrides?.[idx];
    return {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1h",
      tsEvent,
      tsAvailable: ov?.tsAvailable ?? tsEvent + STEP_MS,
      open: assertDecimalStr(open),
      high: assertDecimalStr(high),
      low: assertDecimalStr(low),
      close: assertDecimalStr(close),
      volume: assertDecimalStr("100"),
      isClosed: ov?.isClosed ?? true,
    };
  });
}

function makeView(
  bars: readonly BarRecord[],
  cutoffTs?: number,
): PointInTimeView {
  const closed = bars.filter((b) => b.isClosed);
  const resolvedCutoff =
    cutoffTs ?? closed[closed.length - 1]?.tsAvailable ?? BASE_TS + STEP_MS;
  return {
    instrument: {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      venue: "binance",
      symbol: "BTC/USDT:USDT",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      contractType: "perpetual",
      priceTick: assertDecimalStr("0.01"),
      qtyStep: assertDecimalStr("0.001"),
      priceScale: 2,
      qtyScale: 3,
      active: true,
    },
    timeframe: "1h",
    cutoffTs: resolvedCutoff,
    bars,
    derivatives: [],
  };
}

function runPlugin(bars: readonly BarRecord[], params: AutoTrendlinesParams = {}, cutoffTs?: number) {
  return autoTrendlinesPlugin.compute(
    createPluginReadonlyContext(makeView(bars, cutoffTs)),
    params,
  );
}

describe("@talaria/plugin-auto-trendlines", () => {
  it("validates manifest and parameter constraints", () => {
    expect(AUTO_TRENDLINES_MANIFEST.id).toBe(PLUGIN_AUTO_TRENDLINES_ID);
    expect(AUTO_TRENDLINES_MANIFEST.kind).toBe("structure");
    expect(Object.keys(AUTO_TRENDLINES_MANIFEST.signalsSchema ?? {}).sort()).toEqual([
      "channel_breakout_bearish",
      "channel_breakout_bullish",
      "trendline_breakout_bearish",
      "trendline_breakout_bullish",
      "trendline_touch_resistance",
      "trendline_touch_support",
    ]);

    expect(() => autoTrendlinesPlugin.validateParams?.({})).not.toThrow();
    expect(() => autoTrendlinesPlugin.validateParams?.({ lookbackBars: 5 })).toThrow(RangeError);
    expect(() => autoTrendlinesPlugin.validateParams?.({ swingRight: 0 })).toThrow(RangeError);
    expect(() =>
      autoTrendlinesPlugin.validateParams?.({ engine: "invalid" as "both" }),
    ).toThrow(RangeError);
    expect(() =>
      autoTrendlinesPlugin.validateParams?.({ clusterPriceTolPct: assertDecimalStr("20") }),
    ).toThrow(RangeError);
  });

  it("distinguishes linear vs log slope projections, honors wick vs body fitMode, and includes Truth in Analysis bounds", () => {
    // Exponential uptrend where swing lows double every 6 bars:
    // i=4 (100), i=10 (200), i=16 (400), with pullbacks between rallies so each is a true local swing low.
    const candles: [string, string, string, string][] = [];
    for (let i = 0; i < 20; i += 1) {
      const trend = 100 * Math.pow(2, (i - 4) / 6);
      const dist = Math.min(Math.abs(i - 4), Math.abs(i - 10), Math.abs(i - 16));
      let lo: number;
      let op: number;
      let cl: number;
      let hi: number;
      if (i === 4 || i === 10 || i === 16) {
        lo = i === 4 ? 100 : i === 10 ? 200 : 400;
        cl = lo * 1.03;
        op = lo * 1.05;
        hi = lo * 1.1;
      } else {
        const bounce = dist === 1 ? 1.2 : dist === 2 ? 1.38 : 1.55;
        lo = trend * bounce;
        op = lo * 1.03;
        cl = lo * 1.07;
        hi = lo * 1.12;
      }
      candles.push([op.toFixed(4), hi.toFixed(4), lo.toFixed(4), cl.toFixed(4)]);
    }
    const bars = makeBars(candles);

    const logWick = runPlugin(bars, {
      engine: "pivot_clustered",
      swingLeft: 2,
      swingRight: 2,
      fitMode: "wick",
      priceScaleMode: "log",
      islandAtrMult: assertDecimalStr("0"),
      enableChannels: false,
      maxTrendlines: 4,
    });
    expect(logWick.overlays?.length).toBeGreaterThanOrEqual(1);
    const logSupport = logWick.overlays!.find((ov) => ov.metadata?.role === "support")!;
    expect(logSupport).toBeDefined();
    expect(logSupport.geometry).toMatchObject({
      kind: "trendline",
      priceScaleMode: "log",
      extendRight: true,
    });
    expect(logSupport.metadata?.hits).toBeGreaterThanOrEqual(3);
    expect(logSupport.metadata?.sampleStartTs).toBe(bars[0]!.tsEvent);
    expect(logSupport.metadata?.sampleEndTs).toBe(bars[bars.length - 1]!.tsEvent);

    // Body fitMode uses body bottom (115 / 225) instead of wick low (100 / 200)
    const logBody = runPlugin(bars, {
      engine: "pivot_clustered",
      swingLeft: 2,
      swingRight: 2,
      fitMode: "body",
      priceScaleMode: "log",
      islandAtrMult: assertDecimalStr("0"),
      enableChannels: false,
    });
    const bodySupport = logBody.overlays!.find((ov) => ov.metadata?.role === "support")!;
    expect(bodySupport).toBeDefined();
    expect(bodySupport.metadata?.fitMode).toBe("body");
    if (bodySupport.geometry.kind === "trendline" && logSupport.geometry.kind === "trendline") {
      expect(Number(bodySupport.geometry.start.price)).toBeGreaterThan(
        Number(logSupport.geometry.start.price),
      );
    }

    // Linear mode records priceScaleMode = "linear" and projects linearly (different from log extrapolation)
    const linearWick = runPlugin(bars, {
      engine: "pivot_clustered",
      swingLeft: 2,
      swingRight: 2,
      fitMode: "wick",
      priceScaleMode: "linear",
      islandAtrMult: assertDecimalStr("0"),
      enableChannels: false,
    });
    const linSupport = linearWick.overlays!.find((ov) => ov.metadata?.role === "support");
    if (linSupport && linSupport.metadata && logSupport.metadata) {
      expect(linSupport.metadata.priceScaleMode).toBe("linear");
      expect(linSupport.metadata.currentPrice).not.toBe(logSupport.metadata.currentPrice);
    }
  });

  it("enforces ATR gap island isolation when islandAtrMult > 0", () => {
    // Island 0 (bars 0..8): swing high at bar 3 (110), then drops to ~98
    // Huge downward gap at bar 9: jumps down from 98 to 72 (gap >> 3 * ATR)
    // Island 1 (bars 9..15): bounces to swing high at bar 12 (108), then fades
    // Resistance line 110 -> 108 is valid & unpenetrated when islandAtrMult = 0, blocked when islandAtrMult = 3.
    const candles: [string, string, string, string][] = [
      ["103", "105", "102", "104"], // 0
      ["104", "106", "103", "105"], // 1
      ["105", "108", "104", "107"], // 2
      ["107", "110", "106", "108"], // 3: H1 = 110
      ["108", "108.5", "104", "105"], // 4
      ["105", "106", "102", "103"], // 5: confirms H1
      ["103", "104", "100", "101"], // 6
      ["101", "102", "99", "100"], // 7
      ["100", "101", "97", "98"], // 8
      // Huge gap down at bar 9!
      ["73", "76", "72", "75"], // 9
      ["75", "88", "74", "86"], // 10
      ["86", "101", "85", "99"], // 11
      ["99", "108", "98", "104"], // 12: H2 = 108
      ["104", "105", "99", "100"], // 13
      ["100", "102", "97", "98"], // 14: confirms H2
      ["98", "100", "95", "96"], // 15
    ];
    const bars = makeBars(candles);

    const isolated = runPlugin(bars, {
      engine: "pivot_clustered",
      swingLeft: 2,
      swingRight: 2,
      islandAtrMult: assertDecimalStr("3"),
      enableChannels: false,
    });
    expect(isolated.overlays).toEqual([]);

    const crossIslandAllowed = runPlugin(bars, {
      engine: "pivot_clustered",
      swingLeft: 2,
      swingRight: 2,
      islandAtrMult: assertDecimalStr("0"),
      enableChannels: false,
    });
    expect(crossIslandAllowed.overlays!.length).toBeGreaterThanOrEqual(1);
    expect(crossIslandAllowed.overlays![0]!.metadata?.role).toBe("resistance");
  });

  it("rejects penetrated pivot pairs, deduplicates collinear lines via 2D (slope, currentPrice) clustering, and respects onlyActive", () => {
    // Create 4 exact collinear swing lows on ascending line y(i) = 100 + i * 2:
    // L1 at i=3 (106), L2 at i=8 (116), L3 at i=13 (126), L4 at i=18 (136)
    // Wave offsets ensure every pivot is strictly lower than its 2 left & 2 right neighbors.
    const waveOffsets = [0, 6, 12, 10, 5];
    const candles: [string, string, string, string][] = [];
    for (let i = 0; i < 23; i += 1) {
      const lineP = 100 + i * 2;
      const phase = (((i - 3) % 5) + 5) % 5;
      const lo = lineP + waveOffsets[phase]!;
      const op = lo + 2;
      const cl = lo + 3;
      const hi = lo + 4.5;
      candles.push([op.toFixed(2), hi.toFixed(2), lo.toFixed(2), cl.toFixed(2)]);
    }
    const bars = makeBars(candles);

    const clustered = runPlugin(bars, {
      engine: "pivot_clustered",
      swingLeft: 2,
      swingRight: 2,
      islandAtrMult: assertDecimalStr("0"),
      enableChannels: false,
      maxTrendlines: 6,
      clusterSlopeTol: assertDecimalStr("0.01"),
      clusterPriceTolPct: assertDecimalStr("1"),
    });
    const supportLines = clustered.overlays!.filter((ov) => ov.metadata?.role === "support");
    // All 6 candidate pairs collapse into exactly 1 cluster leader!
    expect(supportLines).toHaveLength(1);
    expect(supportLines[0]!.metadata?.hits).toBe(4);

    // Now test breakdown invalidation + onlyActive filter
    const brokenBars = makeBars([
      ...candles,
      ["145", "146", "130", "132"], // bar 23: line is at 146, closes far below at 132 -> breaks support!
    ]);
    const activeOnly = runPlugin(brokenBars, {
      engine: "pivot_clustered",
      swingLeft: 2,
      swingRight: 2,
      islandAtrMult: assertDecimalStr("0"),
      enableChannels: false,
      onlyActive: true,
    });
    expect(activeOnly.overlays!.filter((ov) => ov.metadata?.role === "support")).toEqual([]);
    expect(
      activeOnly.signals?.some((s) => s.signalName === "trendline_breakout_bearish"),
    ).toBe(true);

    const includeInactive = runPlugin(brokenBars, {
      engine: "pivot_clustered",
      swingLeft: 2,
      swingRight: 2,
      islandAtrMult: assertDecimalStr("0"),
      enableChannels: false,
      onlyActive: false,
    });
    const brokenLine = includeInactive.overlays!.find((ov) => ov.metadata?.role === "support");
    expect(brokenLine).toBeDefined();
    expect(brokenLine!.metadata?.active).toBe(false);
    expect(brokenLine!.metadata?.brokenTs).toBe(brokenBars[23]!.tsEvent);
    if (brokenLine!.geometry.kind === "trendline") {
      expect(brokenLine!.geometry.extendRight).toBe(false);
    }
  });

  it("projects parallel channel rails from validated primary trendlines and emits channel_breakout signals", () => {
    // Ascending channel:
    // Lower support line: low(i) = 100 + i * 2, touched cleanly at swing lows i=3 (106) and i=11 (122)
    // Upper channel rail: high(i) = 120 + i * 2 (constant +20 width), touched at i=5 (130), i=9 (138), i=13 (146)
    // Between i=3 and i=11 we avoid an opposing swing-high pair out-scoring the support line by giving i=5 a higher peak than i=9?
    // Even simpler: keep i=5 and i=9 touching +20 rail, and set maxTrendlines=2 so both/primary support are kept!
    const lowOffsets = [0, 6, 11, 13, 12, 9, 8, 4]; // phase (i-3)%8 -> low at 0 (i=3,11)
    const highOffsets = [5, 11, 20, 17, 16, 15, 20, 11]; // high hits +20 at i=5, 9, 13
    const candles: [string, string, string, string][] = [];
    for (let i = 0; i < 16; i += 1) {
      const sup = 100 + i * 2;
      const phase = (((i - 3) % 8) + 8) % 8;
      const lo = sup + lowOffsets[phase]!;
      const hi = sup + highOffsets[phase]!;
      const op = (lo + hi) / 2 - 1;
      const cl = (lo + hi) / 2 + 1;
      candles.push([op.toFixed(2), hi.toFixed(2), lo.toFixed(2), cl.toFixed(2)]);
    }
    const bars = makeBars(candles);

    const res = runPlugin(bars, {
      engine: "pivot_clustered",
      swingLeft: 2,
      swingRight: 2,
      islandAtrMult: assertDecimalStr("0"),
      enableChannels: true,
      maxTrendlines: 4,
    });

    const channelUpper = res.overlays!.find((ov) => ov.metadata?.role === "channel_upper");
    expect(channelUpper).toBeDefined();
    expect(channelUpper!.key).toContain(":channel_upper:");
    expect(channelUpper!.metadata?.hits).toBeGreaterThanOrEqual(2);
    expect(channelUpper!.metadata?.parentKey).toBeDefined();

    // Breakout above the channel upper rail on bar 16 (rail at 120 + 32 = 152)
    const breakoutBars = makeBars([
      ...candles,
      ["150", "162", "149", "160"],
    ]);
    const breakoutRes = runPlugin(breakoutBars, {
      engine: "pivot_clustered",
      swingLeft: 2,
      swingRight: 2,
      islandAtrMult: assertDecimalStr("0"),
      enableChannels: true,
      maxTrendlines: 2,
    });
    expect(
      breakoutRes.signals?.some((s) => s.signalName === "channel_breakout_bullish"),
    ).toBe(true);
  });

  it("fits causal rolling_envelope with zero penetration in-window and detects linear/log breakouts", () => {
    const candles: [string, string, string, string][] = [];
    for (let i = 0; i < 24; i += 1) {
      const center = 1000 + i * 5;
      const wave = (i % 4 === 0 ? -10 : i % 4 === 2 ? 10 : 0);
      const op = center + wave - 2;
      const cl = center + wave + 2;
      const hi = Math.max(op, cl) + 8;
      const lo = Math.min(op, cl) - 8;
      candles.push([op.toFixed(2), hi.toFixed(2), lo.toFixed(2), cl.toFixed(2)]);
    }
    const bars = makeBars(candles);

    for (const scaleMode of ["linear", "log"] as const) {
      const envRes = runPlugin(bars, {
        engine: "rolling_envelope",
        envelopeLookbackBars: 20,
        priceScaleMode: scaleMode,
      });
      expect(envRes.overlays).toHaveLength(2);
      const upper = envRes.overlays!.find((o) => o.metadata?.role === "resistance")!;
      const lower = envRes.overlays!.find((o) => o.metadata?.role === "support")!;
      expect(upper).toBeDefined();
      expect(lower).toBeDefined();
      expect(upper.metadata?.sampleStartTs).toBe(bars[4]!.tsEvent);
      expect(upper.metadata?.sampleEndTs).toBe(bars[23]!.tsEvent);

      // Verify zero penetration on all 20 bars in the envelope window
      if (upper.geometry.kind === "trendline" && lower.geometry.kind === "trendline") {
        const u1 = Number(upper.geometry.start.price);
        const u2 = Number(upper.geometry.end.price);
        const l1 = Number(lower.geometry.start.price);
        const l2 = Number(lower.geometry.end.price);
        const t1 = upper.geometry.start.ts;
        const t2 = upper.geometry.end.ts;

        for (let i = 4; i < 24; i += 1) {
          const bar = bars[i]!;
          const frac = (bar.tsEvent - t1) / (t2 - t1);
          const uPrice =
            scaleMode === "log"
              ? Math.exp(Math.log(u1) + (Math.log(u2) - Math.log(u1)) * frac)
              : u1 + (u2 - u1) * frac;
          const lPrice =
            scaleMode === "log"
              ? Math.exp(Math.log(l1) + (Math.log(l2) - Math.log(l1)) * frac)
              : l1 + (l2 - l1) * frac;
          expect(uPrice).toBeGreaterThanOrEqual(Number(bar.high) - 0.01);
          expect(lPrice).toBeLessThanOrEqual(Number(bar.low) + 0.01);
        }
      }
    }

    // Append strong breakout bar above prior upper envelope
    const breakoutBars = makeBars([
      ...candles,
      ["1130", "1210", "1125", "1205"],
    ]);
    const breakoutRes = runPlugin(breakoutBars, {
      engine: "rolling_envelope",
      envelopeLookbackBars: 20,
    });
    expect(
      breakoutRes.signals?.some(
        (s) => s.signalName === "trendline_breakout_bullish" && s.metadata?.engine === "rolling_envelope",
      ),
    ).toBe(true);

    // Engine = "both" produces rolling_envelope + pivot_clustered lines when pivots exist
    const bothRes = runPlugin(breakoutBars, {
      engine: "both",
      envelopeLookbackBars: 20,
      swingLeft: 2,
      swingRight: 2,
      islandAtrMult: assertDecimalStr("0"),
    });
    expect(bothRes.overlays!.some((o) => o.metadata?.engine === "rolling_envelope")).toBe(true);
  });

  it("handles zero-volatility (high == low), short sequences, and unclosed/future PIT bar filtering safely", () => {
    const empty = runPlugin([]);
    expect(empty).toEqual({ overlays: [], signals: [] });

    const single = runPlugin(makeBars([["100", "102", "99", "101"]]));
    expect(single).toEqual({ overlays: [], signals: [] });

    const flatCandles: [string, string, string, string][] = Array.from({ length: 25 }, () => [
      "100",
      "100",
      "100",
      "100",
    ]);
    const flatRes = runPlugin(makeBars(flatCandles), {
      engine: "both",
      envelopeLookbackBars: 15,
      swingLeft: 2,
      swingRight: 2,
    });
    expect(flatRes.signals).toEqual([]);
    expect(flatRes.overlays!.every((ov) => ov.geometry.kind === "trendline")).toBe(true);

    // PIT check: unclosed bar or bar with tsAvailable > cutoffTs must be completely ignored
    const cleanBars = makeBars(
      Array.from({ length: 20 }, (_, i) => [
        String(100 + i),
        String(105 + i),
        String(98 + i),
        String(102 + i),
      ]),
    );
    const cutoff = cleanBars[19]!.tsAvailable;
    const withUnclosedAndFuture = [
      ...cleanBars,
      ...makeBars([["122", "999", "10", "900"]], {
        0: { tsAvailable: cutoff, isClosed: false },
      }).map((b, _, arr) => ({
        ...b,
        tsEvent: cleanBars[19]!.tsEvent + STEP_MS,
        tsAvailable: cutoff,
        isClosed: false,
      })),
      ...makeBars([["125", "1500", "5", "1400"]]).map((b) => ({
        ...b,
        tsEvent: cleanBars[19]!.tsEvent + 2 * STEP_MS,
        tsAvailable: cutoff + STEP_MS,
        isClosed: true,
      })),
    ];

    const outClean = runPlugin(cleanBars, { engine: "both", envelopeLookbackBars: 12 }, cutoff);
    const outPolluted = runPlugin(
      withUnclosedAndFuture,
      { engine: "both", envelopeLookbackBars: 12 },
      cutoff,
    );
    expect(outPolluted).toEqual(outClean);
  });

  it("invalidates post-p2 deep wick penetration, deduplicates both engines, and cools down repeated touch signals", () => {
    // Resistance through highs i=3 (100) and i=9 (100), then bar 12 wicks far above (118 >> 100 + ATR)
    // and closes back at 99 -> must be invalidated instead of rewarded with hits=3!
    const deepWickCandles: [string, string, string, string][] = [
      ["94", "96", "92", "95"], // 0
      ["95", "97", "93", "96"], // 1
      ["96", "98", "94", "97"], // 2
      ["97", "100", "95", "98"], // 3: H1 = 100
      ["98", "99", "94", "95"], // 4
      ["95", "96", "92", "93"], // 5
      ["93", "95", "91", "94"], // 6
      ["94", "97", "92", "96"], // 7
      ["96", "99", "94", "98"], // 8
      ["98", "100", "95", "98"], // 9: H2 = 100
      ["98", "99", "94", "95"], // 10
      ["95", "97", "93", "96"], // 11: confirms H2
      ["96", "118", "95", "99"], // 12: deep wick penetration (+18 >> 1 ATR) -> invalidates!
      ["99", "100", "95", "96"], // 13
    ];
    const wickBars = makeBars(deepWickCandles);
    const wickActive = runPlugin(wickBars, {
      engine: "pivot_clustered",
      swingLeft: 2,
      swingRight: 2,
      islandAtrMult: assertDecimalStr("0"),
      enableChannels: false,
      onlyActive: true,
    });
    expect(wickActive.overlays!.filter((o) => o.metadata?.role === "resistance")).toEqual([]);

    // Touch cooldown + cross-engine signal dedup check on steady ascending channel
    const steadyCandles: [string, string, string, string][] = [];
    for (let i = 0; i < 20; i += 1) {
      const base = 100 + i * 2;
      const isLow = i === 3 || i === 9 || i === 15 || i === 18 || i === 19;
      const lo = isLow ? base : base + 4;
      const op = lo + 1.5;
      const cl = lo + 2.5;
      const hi = lo + 5;
      steadyCandles.push([op.toFixed(2), hi.toFixed(2), lo.toFixed(2), cl.toFixed(2)]);
    }
    // Bar 18 touches support -> may emit; Bar 19 immediately touches again -> suppressed by 3-bar cooldown!
    const bars19 = makeBars(steadyCandles.slice(0, 19));
    const bars20 = makeBars(steadyCandles);
    const res19 = runPlugin(bars19, {
      engine: "both",
      swingLeft: 2,
      swingRight: 2,
      envelopeLookbackBars: 14,
      islandAtrMult: assertDecimalStr("0"),
    });
    const res20 = runPlugin(bars20, {
      engine: "both",
      swingLeft: 2,
      swingRight: 2,
      envelopeLookbackBars: 14,
      islandAtrMult: assertDecimalStr("0"),
    });
    // Cross-engine dedup: never emits duplicate signalName on same bar
    const names20 = (res20.signals ?? []).map((s) => s.signalName);
    expect(new Set(names20).size).toBe(names20.length);
    if (res19.signals?.some((s) => s.signalName === "trendline_touch_support")) {
      expect(res20.signals?.some((s) => s.signalName === "trendline_touch_support")).toBe(false);
    }
  });

  it("does not suppress first post-confirmation touch signal due to unconfirmed or confirmation-bar touches", () => {
    // Resistance through strict swing highs at bar 3 (100) and bar 9 (100), confirmed at bar 11.
    // Bars 10 and 11 stay strictly below 100 (high = 99.5) so H2 remains valid, while 99.5 falls
    // within touch tolerance (~1.0 ATR tolerance). Neither bar can emit before p2 is confirmed.
    const baseCandles: [string, string, string, string][] = [
      ["94", "96", "92", "95"], // 0
      ["95", "97", "93", "96"], // 1
      ["96", "98", "94", "97"], // 2
      ["97", "100", "95", "98"], // 3: H1 = 100
      ["98", "99", "94", "95"], // 4
      ["95", "96", "92", "93"], // 5
      ["93", "95", "91", "94"], // 6
      ["94", "97", "92", "96"], // 7
      ["96", "99", "94", "98"], // 8
      ["98", "100", "95", "98"], // 9: H2 = 100
      ["98", "99.5", "94", "95"], // 10: unconfirmed bar touches tolerance zone
      ["95", "99.5", "93", "96"], // 11: confirms H2 and touches tolerance zone
    ];
    const params: AutoTrendlinesParams = {
      engine: "pivot_clustered",
      swingLeft: 2,
      swingRight: 2,
      islandAtrMult: assertDecimalStr("0"),
      enableChannels: false,
      toleranceAtrMult: assertDecimalStr("0.25"),
    };

    const atConfirm = runPlugin(makeBars(baseCandles), params);
    expect(
      atConfirm.signals?.some((s) => s.signalName === "trendline_touch_resistance"),
    ).toBe(false);

    const firstEligible = runPlugin(
      makeBars([...baseCandles, ["96", "100.2", "95", "98"]]),
      params,
    );
    expect(
      firstEligible.signals?.some((s) => s.signalName === "trendline_touch_resistance"),
    ).toBe(true);

    const repeatTouch = runPlugin(
      makeBars([
        ...baseCandles,
        ["96", "100.2", "95", "98"],
        ["98", "100.1", "95", "97"],
      ]),
      params,
    );
    expect(
      repeatTouch.signals?.some((s) => s.signalName === "trendline_touch_resistance"),
    ).toBe(false);
  });
});
