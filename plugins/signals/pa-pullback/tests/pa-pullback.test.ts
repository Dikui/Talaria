import { describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord, type Instrument } from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { paPullbackPlugin } from "../src/index.js";

const STEP_MS = 4 * 60 * 60 * 1000;
const BASE_TS = 1_700_000_000_000;

const TEST_INSTRUMENT: Instrument = {
  instrumentId: "BINANCE:BTC-USDT-PERP",
  venue: "binance",
  symbol: "BTC/USDT:USDT",
  baseAsset: "BTC",
  quoteAsset: "USDT",
  contractType: "perpetual",
  priceTick: assertDecimalStr("0.1"),
  qtyStep: assertDecimalStr("0.001"),
  priceScale: 1,
  qtyScale: 3,
  minQty: assertDecimalStr("0.001"),
  maxQty: assertDecimalStr("1000"),
  minNotional: assertDecimalStr("5"),
  maxLeverage: 125,
  leverageBrackets: [],
  defaultMakerFeeRate: assertDecimalStr("0.0002"),
  defaultTakerFeeRate: assertDecimalStr("0.0005"),
  liquidationFeeRate: assertDecimalStr("0.005"),
  active: true,
};

function makeBars(ohlc: readonly (readonly [number, number, number, number])[]): BarRecord[] {
  return ohlc.map(([open, high, low, close], idx) => {
    const tsEvent = BASE_TS + idx * STEP_MS;
    return {
      instrumentId: TEST_INSTRUMENT.instrumentId,
      timeframe: "4h",
      tsEvent,
      tsAvailable: tsEvent + STEP_MS,
      open: assertDecimalStr(open.toFixed(2)),
      high: assertDecimalStr(high.toFixed(2)),
      low: assertDecimalStr(low.toFixed(2)),
      close: assertDecimalStr(close.toFixed(2)),
      volume: assertDecimalStr("100"),
      isClosed: true,
    };
  });
}

function mirrorBars(bars: readonly BarRecord[], pivot = 300): BarRecord[] {
  return bars.map((b) => ({
    ...b,
    open: assertDecimalStr((pivot - Number(b.open)).toFixed(2)),
    high: assertDecimalStr((pivot - Number(b.low)).toFixed(2)),
    low: assertDecimalStr((pivot - Number(b.high)).toFixed(2)),
    close: assertDecimalStr((pivot - Number(b.close)).toFixed(2)),
  }));
}

function buildBullTrendWithPullback(
  tail: readonly (readonly [number, number, number, number])[],
): BarRecord[] {
  const ohlc: Array<readonly [number, number, number, number]> = [];
  let px = 100;
  // Warm up a steady rising trend (with tiny periodic pullbacks so maxTrendBars doesn't saturate)
  for (let i = 0; i < 36; i += 1) {
    if (i % 7 === 4) {
      ohlc.push([px, px + 0.5, px - 2.2, px - 1.2]);
      px -= 1.0;
    } else {
      ohlc.push([px, px + 2.4, px - 0.5, px + 1.8]);
      px += 1.8;
    }
  }
  for (const row of tail) {
    ohlc.push(row);
  }
  return makeBars(ohlc);
}

function scanHistory(bars: readonly BarRecord[], params = {}) {
  const out: Array<{ idx: number; signalName: string; phase: string; attempt: string; direction: string }> = [];
  for (let i = 0; i < bars.length; i += 1) {
    const prefix = bars.slice(0, i + 1);
    const cutoffTs = prefix[prefix.length - 1]!.tsAvailable;
    const ctx = createPluginReadonlyContext({
      instrument: TEST_INSTRUMENT,
      timeframe: "4h",
      cutoffTs,
      bars: prefix,
      derivatives: [],
    });
    const res = paPullbackPlugin.compute(ctx, params);
    for (const s of res.signals ?? []) {
      out.push({
        idx: i,
        signalName: s.signalName,
        phase: String(s.metadata?.phase ?? ""),
        attempt: String(s.metadata?.attempt ?? ""),
        direction: s.direction,
      });
    }
  }
  return out;
}

describe("signal.pa-pullback", () => {
  it("detects bullish H1/H2 and mirrored bearish L1/L2 pullbacks near EMA20", () => {
    // At index 35, price is ~143.4, EMA20 is ~131-136.
    // Push down gently to EMA20 zone with a strong bull armed H1 bar, trigger H1, then pull back again for H2.
    const tail: Array<readonly [number, number, number, number]> = [
      [146.0, 147.0, 142.0, 142.5], // 36 retreat starts
      [142.5, 143.0, 137.0, 138.0], // 37 retreat into EMA zone
      [136.5, 140.5, 135.5, 140.0], // 38 bull armed H1 signal bar (low < prevLow, bullish close near high)
      [139.5, 142.0, 139.0, 141.6], // 39 breaks prev high -> triggers H1 (deduped because armed emitted)
      [141.6, 141.8, 137.5, 138.2], // 40 second leg pullback (low < prevLow)
      [137.8, 141.2, 136.8, 140.8], // 41 bull armed H2 signal bar
      [140.8, 143.2, 140.2, 142.8], // 42 breaks prev high -> confirms H2 (deduped)
    ];
    const bullBars = buildBullTrendWithPullback(tail);
    const bullHits = scanHistory(bullBars, { emaLength: 20, maxTrendBars: 30, emaZoneAtr: "1.5" });
    const h1 = bullHits.find((h) => h.attempt === "H1");
    const h2 = bullHits.find((h) => h.attempt === "H2");
    expect(h1).toBeDefined();
    expect(h1?.signalName).toBe("pa_h1_bullish");
    expect(h1?.direction).toBe("bullish");
    expect(h2).toBeDefined();
    expect(h2?.signalName).toBe("pa_h2_bullish");
    expect(h2!.idx).toBeGreaterThan(h1!.idx);

    const bearBars = mirrorBars(bullBars, 300);
    const bearHits = scanHistory(bearBars, { emaLength: 20, maxTrendBars: 30, emaZoneAtr: "1.5" });
    const l1 = bearHits.find((h) => h.attempt === "L1");
    const l2 = bearHits.find((h) => h.attempt === "L2");
    expect(l1?.idx).toBe(h1?.idx);
    expect(l1?.signalName).toBe("pa_l1_bearish");
    expect(l2?.idx).toBe(h2?.idx);
    expect(l2?.signalName).toBe("pa_l2_bearish");
  });

  it("resets pullback count on outside bars and new trend extremes", () => {
    const tail: Array<readonly [number, number, number, number]> = [
      [146.0, 147.0, 142.0, 142.5],
      [142.5, 143.0, 137.0, 138.0],
      [136.5, 140.5, 135.5, 140.0], // H1 armed
      [139.0, 149.0, 134.0, 148.0], // outside bar + new extreme -> resets count to 0
      [148.0, 148.2, 140.0, 140.5], // fresh pullback starts -> next armed must be H1 again (not H2)
      [139.5, 143.0, 138.5, 142.6],
    ];
    const bars = buildBullTrendWithPullback(tail);
    const hits = scanHistory(bars, { emaLength: 20, maxTrendBars: 30, emaZoneAtr: "1.5" });
    const afterReset = hits.filter((h) => h.idx >= 40);
    expect(afterReset.every((h) => h.attempt !== "H2")).toBe(true);
    if (afterReset.length > 0) {
      expect(afterReset[0]!.attempt).toBe("H1");
    }
  });

  it("stays silent in choppy barbed-wire ranges with frequent EMA crosses", () => {
    const ohlc: Array<readonly [number, number, number, number]> = [];
    for (let i = 0; i < 60; i += 1) {
      if (i % 2 === 0) {
        ohlc.push([99, 102, 98.5, 101.5]);
      } else {
        ohlc.push([101.5, 102.2, 98.2, 98.7]);
      }
    }
    const bars = makeBars(ohlc);
    const hits = scanHistory(bars, { maxEmaCrosses: 3 });
    expect(hits).toEqual([]);
  });

  it("is strictly causal and invariant when future bars are appended", () => {
    const tail: Array<readonly [number, number, number, number]> = [
      [146.0, 147.0, 142.0, 142.5],
      [142.5, 143.0, 137.0, 138.0],
      [136.5, 140.5, 135.5, 140.0],
    ];
    const fullBars = buildBullTrendWithPullback([
      ...tail,
      [140.0, 160.0, 139.0, 159.0],
      [159.0, 161.0, 120.0, 121.0],
    ]);
    const cutoffTs = fullBars[38]!.tsAvailable;
    const prefixRes = paPullbackPlugin.compute(
      createPluginReadonlyContext({
        instrument: TEST_INSTRUMENT,
        timeframe: "4h",
        cutoffTs,
        bars: fullBars.slice(0, 39),
        derivatives: [],
      }),
      { emaLength: 20, maxTrendBars: 30, emaZoneAtr: assertDecimalStr("1.5") },
    );
    const futureAppendedRes = paPullbackPlugin.compute(
      createPluginReadonlyContext({
        instrument: TEST_INSTRUMENT,
        timeframe: "4h",
        cutoffTs,
        bars: fullBars,
        derivatives: [],
      }),
      { emaLength: 20, maxTrendBars: 30, emaZoneAtr: assertDecimalStr("1.5") },
    );
    expect(futureAppendedRes).toEqual(prefixRes);
  });

  it("rejects out-of-range parameters", () => {
    expect(() => paPullbackPlugin.validateParams?.({ emaLength: 2 })).toThrow(RangeError);
    expect(() => paPullbackPlugin.validateParams?.({ emaZoneAtr: assertDecimalStr("9") })).toThrow(
      RangeError,
    );
  });

  // Provenance: Round 2 H01 counterexample | Scale: small | Kind: regression
  it("preserves visibility of the final 1m bar under useSourceTsAvailable and emits signal on that bar", () => {
    const oneMinMs = 60_000;
    const bars10: BarRecord[] = Array.from({ length: 10 }, (_, idx) => {
      const tsEvent = idx * oneMinMs;
      const closeTs = (idx + 1) * oneMinMs;
      return {
        instrumentId: TEST_INSTRUMENT.instrumentId,
        timeframe: "1m",
        tsEvent,
        sourceTsAvailable: closeTs + 250,
        tsAvailable: closeTs + 750,
        open: assertDecimalStr("100.00"),
        high: assertDecimalStr("101.00"),
        low: assertDecimalStr("99.00"),
        close: assertDecimalStr((100 + idx * 0.5).toFixed(2)),
        volume: assertDecimalStr("100"),
        isClosed: true,
      };
    });
    const ctx10 = createPluginReadonlyContext(
      {
        instrument: TEST_INSTRUMENT,
        timeframe: "1m",
        cutoffTs: 600_250,
        bars: bars10,
        derivatives: [],
      },
      { useSourceTsAvailable: true },
    );
    expect(ctx10.bars).toHaveLength(10);
    expect(ctx10.bars[9]?.sourceTsAvailable).toBe(600_250);
    expect(ctx10.bars[9]?.tsAvailable).toBe(600_750);
    expect(paPullbackPlugin.compute(ctx10, {})).toEqual({ signals: [] });

    // pa-pullback requires warmup + 12 bars; use 39 1m bars with identical +250/+750ms skew
    const fullBars = buildBullTrendWithPullback([
      [146.0, 147.0, 142.0, 142.5], // 36 retreat starts
      [142.5, 143.0, 137.0, 138.0], // 37 retreat into EMA zone
      [136.5, 140.5, 135.5, 140.0], // 38 bull armed H1 signal bar
    ]).map((bar, idx) => {
      const tsEvent = idx * oneMinMs;
      const closeTs = (idx + 1) * oneMinMs;
      return {
        ...bar,
        timeframe: "1m" as const,
        tsEvent,
        sourceTsAvailable: closeTs + 250,
        tsAvailable: closeTs + 750,
      };
    });
    const cutoffTs = fullBars[38]!.sourceTsAvailable!;
    const params = { emaLength: 20, maxTrendBars: 30, emaZoneAtr: assertDecimalStr("1.5") };

    const sourceCtx = createPluginReadonlyContext(
      {
        instrument: TEST_INSTRUMENT,
        timeframe: "1m",
        cutoffTs,
        bars: fullBars,
        derivatives: [],
      },
      { useSourceTsAvailable: true },
    );
    expect(sourceCtx.bars).toHaveLength(39);
    const sourceRes = paPullbackPlugin.compute(sourceCtx, params);
    expect(sourceRes.signals?.some((s) => s.signalName === "pa_h1_bullish" && s.tsEvent === fullBars[38]!.tsEvent)).toBe(true);
    expect(sourceCtx.bars[38]?.sourceTsAvailable).toBe(cutoffTs);
    expect(sourceCtx.bars[38]?.tsAvailable).toBe(cutoffTs + 500);

    const localCtx = createPluginReadonlyContext({
      instrument: TEST_INSTRUMENT,
      timeframe: "1m",
      cutoffTs,
      bars: fullBars,
      derivatives: [],
    });
    expect(localCtx.bars).toHaveLength(38);
    expect(paPullbackPlugin.compute(localCtx, params).signals).toEqual([]);
  });
});
