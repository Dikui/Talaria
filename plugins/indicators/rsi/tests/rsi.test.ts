/**
 * Contract tests for @talaria/plugin-rsi.
 * Provenance: Ticket 02 (Part 3), spec.md §4, ADR-0004.
 * Scale: small | Kind: spec
 */
import { describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord, type PointInTimeView } from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { PLUGIN_RSI_ID, rsiPlugin } from "../src/index.js";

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

describe("@talaria/plugin-rsi", () => {
  it("exposes valid manifest with default period 14 and subpane line seriesSchema", () => {
    expect(rsiPlugin.manifest.id).toBe(PLUGIN_RSI_ID);
    expect(rsiPlugin.manifest.kind).toBe("indicator");
    expect(rsiPlugin.manifest.paramsSchema.period).toMatchObject({
      type: "integer",
      defaultValue: 14,
      min: 2,
      max: 200,
    });
    expect(rsiPlugin.manifest.seriesSchema).toEqual({
      rsi: { label: "RSI", pane: "subpane", style: "line" },
    });
  });

  it("emits nulls before period + 1 bars and computes exact Wilder-smoothed RSI thereafter", () => {
    // period=3, closes: [100, 103, 102, 103, 101]
    // changes: +3, -1, +1, -2
    // i=0..2: null (fewer than period+1 = 4 bars)
    // i=3: avgGain = (3+0+1)/3 = 4/3, avgLoss = (0+1+0)/3 = 1/3 => RS=4 => RSI = 100 - 100/5 = 80
    // i=4: avgGain = ((4/3)*2 + 0)/3 = 8/9, avgLoss = ((1/3)*2 + 2)/3 = 8/9 => RS=1 => RSI = 50
    const ctx = createPluginReadonlyContext(makeView(["100", "103", "102", "103", "101"]));
    const result = rsiPlugin.compute(ctx, { period: 3 });

    expect(result.series?.rsi).toEqual([
      { tsEvent: 1_700_000_000_000, value: null },
      { tsEvent: 1_700_000_900_000, value: null },
      { tsEvent: 1_700_001_800_000, value: null },
      { tsEvent: 1_700_002_700_000, value: "80" },
      { tsEvent: 1_700_003_600_000, value: "50" },
    ]);
    expect(rsiPlugin.describeChartOverlays?.(result)).toEqual([]);
  });

  it("handles extreme zero-loss (100), zero-gain (0), and flat (50) cases", () => {
    const upCtx = createPluginReadonlyContext(makeView(["10", "11", "12", "13"]));
    expect(rsiPlugin.compute(upCtx, { period: 2 }).series?.rsi?.map((p) => p.value)).toEqual([
      null,
      null,
      "100",
      "100",
    ]);

    const flatCtx = createPluginReadonlyContext(makeView(["10", "10", "10", "10"]));
    expect(rsiPlugin.compute(flatCtx, { period: 2 }).series?.rsi?.map((p) => p.value)).toEqual([
      null,
      null,
      "50",
      "50",
    ]);

    const downCtx = createPluginReadonlyContext(makeView(["13", "12", "11", "10"]));
    expect(rsiPlugin.compute(downCtx, { period: 2 }).series?.rsi?.map((p) => p.value)).toEqual([
      null,
      null,
      "0",
      "0",
    ]);
  });

  it("rejects out-of-range or non-integer periods", () => {
    const ctx = createPluginReadonlyContext(makeView(["10", "11", "12", "13"]));
    expect(() => rsiPlugin.compute(ctx, { period: 1 })).toThrow(RangeError);
    expect(() => rsiPlugin.compute(ctx, { period: 201 })).toThrow(RangeError);
    expect(() => rsiPlugin.compute(ctx, { period: 14.5 })).toThrow(RangeError);
  });

  it("maintains strict point-in-time lookahead invariance when future or unclosed bars are appended", () => {
    const cutoffTs = 1_700_000_900_000 + 4 * 900_000;
    const baseCtx = createPluginReadonlyContext(
      makeView(["100", "103", "102", "103", "101"], cutoffTs),
    );
    const extendedCtx = createPluginReadonlyContext(
      makeView(
        ["100", "103", "102", "103", "101", "200", "50"],
        cutoffTs,
        { closedCount: 6, delayedFromIdx: 5 },
      ),
    );

    expect(rsiPlugin.compute(extendedCtx, { period: 3 })).toEqual(
      rsiPlugin.compute(baseCtx, { period: 3 }),
    );
  });
});
