/**
 * Contract tests for @talaria/plugin-macd.
 * Provenance: Ticket 02 (Part 3), spec.md §4, ADR-0004.
 * Scale: small | Kind: spec
 */
import { describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord, type PointInTimeView } from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { macdPlugin, PLUGIN_MACD_ID } from "../src/index.js";

function makeBars(
  closes: readonly string[],
  options: { readonly closedCount?: number; readonly delayedFromIdx?: number } = {},
): BarRecord[] {
  const closedCount = options.closedCount ?? closes.length;
  return closes.map((close, idx) => {
    const tsEvent = 1_700_000_000_000 + idx * 900_000;
    const isDelayed = options.delayedFromIdx !== undefined && idx >= options.delayedFromIdx;
    return {
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      tsEvent,
      tsAvailable: isDelayed ? tsEvent + 10_000_000 : tsEvent + 900_000,
      open: assertDecimalStr(close),
      high: assertDecimalStr(close),
      low: assertDecimalStr(close),
      close: assertDecimalStr(close),
      volume: assertDecimalStr("10"),
      isClosed: idx < closedCount,
    };
  });
}

function makeView(
  closes: readonly string[],
  cutoffTs?: number,
  options: { readonly closedCount?: number; readonly delayedFromIdx?: number } = {},
): PointInTimeView {
  const bars = makeBars(closes, options);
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
    timeframe: "15m",
    cutoffTs: cutoffTs ?? 1_700_000_900_000 + closes.length * 900_000,
    bars,
    derivatives: [],
  };
}

describe("@talaria/plugin-macd", () => {
  it("exposes valid manifest with default 12/26/9 params and 3 subpane series", () => {
    expect(macdPlugin.manifest.id).toBe(PLUGIN_MACD_ID);
    expect(macdPlugin.manifest.kind).toBe("indicator");
    expect(macdPlugin.manifest.paramsSchema.fastPeriod).toMatchObject({
      type: "integer",
      defaultValue: 12,
      min: 2,
      max: 200,
    });
    expect(macdPlugin.manifest.paramsSchema.slowPeriod).toMatchObject({
      type: "integer",
      defaultValue: 26,
      min: 2,
      max: 500,
    });
    expect(macdPlugin.manifest.paramsSchema.signalPeriod).toMatchObject({
      type: "integer",
      defaultValue: 9,
      min: 1,
      max: 200,
    });
    expect(macdPlugin.manifest.seriesSchema).toEqual({
      macd: { label: "MACD", pane: "subpane", style: "line" },
      signal: { label: "Signal", pane: "subpane", style: "line" },
      histogram: { label: "Histogram", pane: "subpane", style: "histogram" },
    });
  });

  it("computes macd, signal (seeded from first valid macd), and histogram with exact Decimal math", () => {
    // fastPeriod=3 (alpha=0.5), slowPeriod=7 (alpha=0.25), signalPeriod=3 (alpha=0.5)
    // closes: ["10","20","30","40","50","60","70","90","77.5","90"]
    // i=0..5: macd=null, signal=null, histogram=null
    // i=6: emaFast=60, emaSlow=40 => macd=20, signal=null, histogram=null
    // i=7: emaFast=75, emaSlow=52.5 => macd=22.5, signal=null, histogram=null
    // i=8: emaFast=76.25, emaSlow=58.75 => macd=17.5, signal=SMA(20,22.5,17.5)=20, histogram=-2.5
    // i=9: emaFast=83.125, emaSlow=66.5625 => macd=16.5625, signal=18.28125, histogram=-1.71875
    const ctx = createPluginReadonlyContext(
      makeView(["10", "20", "30", "40", "50", "60", "70", "90", "77.5", "90"]),
    );
    const result = macdPlugin.compute(ctx, { fastPeriod: 3, slowPeriod: 7, signalPeriod: 3 });

    expect(result.series?.macd?.map((p) => p.value)).toEqual([
      null,
      null,
      null,
      null,
      null,
      null,
      "20",
      "22.5",
      "17.5",
      "16.5625",
    ]);
    expect(result.series?.signal?.map((p) => p.value)).toEqual([
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      "20",
      "18.28125",
    ]);
    expect(result.series?.histogram?.map((p) => p.value)).toEqual([
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      "-2.5",
      "-1.71875",
    ]);
    expect(macdPlugin.describeChartOverlays?.(result)).toEqual([]);
  });

  it("rejects invalid periods or fastPeriod >= slowPeriod", () => {
    const ctx = createPluginReadonlyContext(makeView(["10", "20", "30", "40"]));
    expect(() =>
      macdPlugin.compute(ctx, { fastPeriod: 12, slowPeriod: 12, signalPeriod: 9 }),
    ).toThrow(RangeError);
    expect(() =>
      macdPlugin.compute(ctx, { fastPeriod: 20, slowPeriod: 10, signalPeriod: 9 }),
    ).toThrow(RangeError);
    expect(() =>
      macdPlugin.compute(ctx, { fastPeriod: 1, slowPeriod: 26, signalPeriod: 9 }),
    ).toThrow(RangeError);
    expect(() =>
      macdPlugin.compute(ctx, { fastPeriod: 12, slowPeriod: 501, signalPeriod: 9 }),
    ).toThrow(RangeError);
    expect(() =>
      macdPlugin.compute(ctx, { fastPeriod: 12, slowPeriod: 26, signalPeriod: 0 }),
    ).toThrow(RangeError);
    expect(() =>
      macdPlugin.compute(ctx, { fastPeriod: 3.5, slowPeriod: 26, signalPeriod: 9 }),
    ).toThrow(RangeError);
  });

  it("maintains strict point-in-time lookahead invariance when future or unclosed bars are appended", () => {
    const cutoffTs = 1_700_000_900_000 + 9 * 900_000;
    const baseCloses = ["10", "20", "30", "40", "50", "60", "70", "90", "77.5", "90"];
    const baseCtx = createPluginReadonlyContext(makeView(baseCloses, cutoffTs));
    const extendedCtx = createPluginReadonlyContext(
      makeView([...baseCloses, "500", "20"], cutoffTs, {
        closedCount: 11,
        delayedFromIdx: 10,
      }),
    );

    expect(
      macdPlugin.compute(extendedCtx, { fastPeriod: 3, slowPeriod: 7, signalPeriod: 3 }),
    ).toEqual(macdPlugin.compute(baseCtx, { fastPeriod: 3, slowPeriod: 7, signalPeriod: 3 }));
  });
});
