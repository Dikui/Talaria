/**
 * Contract tests for @talaria/plugin-atr.
 * Provenance: Ticket 02 (Part 3), spec.md §4, ADR-0004.
 * Scale: small | Kind: spec
 */
import { describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord, type PointInTimeView } from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { atrPlugin, PLUGIN_ATR_ID } from "../src/index.js";

interface OhlcInput {
  readonly open: string;
  readonly high: string;
  readonly low: string;
  readonly close: string;
}

function makeBars(
  inputs: readonly OhlcInput[],
  options: { readonly closedCount?: number; readonly delayedFromIdx?: number } = {},
): BarRecord[] {
  const closedCount = options.closedCount ?? inputs.length;
  return inputs.map((item, idx) => {
    const tsEvent = 1_700_000_000_000 + idx * 900_000;
    const isDelayed = options.delayedFromIdx !== undefined && idx >= options.delayedFromIdx;
    return {
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      tsEvent,
      tsAvailable: isDelayed ? tsEvent + 10_000_000 : tsEvent + 900_000,
      open: assertDecimalStr(item.open),
      high: assertDecimalStr(item.high),
      low: assertDecimalStr(item.low),
      close: assertDecimalStr(item.close),
      volume: assertDecimalStr("10"),
      isClosed: idx < closedCount,
    };
  });
}

function makeView(
  inputs: readonly OhlcInput[],
  cutoffTs?: number,
  options: { readonly closedCount?: number; readonly delayedFromIdx?: number } = {},
): PointInTimeView {
  const bars = makeBars(inputs, options);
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
    cutoffTs: cutoffTs ?? 1_700_000_900_000 + inputs.length * 900_000,
    bars,
    derivatives: [],
  };
}

describe("@talaria/plugin-atr", () => {
  it("exposes valid manifest with default period 14 and subpane line seriesSchema", () => {
    expect(atrPlugin.manifest.id).toBe(PLUGIN_ATR_ID);
    expect(atrPlugin.manifest.kind).toBe("indicator");
    expect(atrPlugin.manifest.paramsSchema.period).toMatchObject({
      type: "integer",
      defaultValue: 14,
      min: 1,
      max: 200,
    });
    expect(atrPlugin.manifest.seriesSchema).toEqual({
      atr: { label: "ATR", pane: "subpane", style: "line" },
    });
  });

  it("computes True Range and Wilder-smoothed ATR with exact Decimal arithmetic", () => {
    // period=3:
    // Bar 0: H=12, L=10, C=11 => TR0 = 2 => null
    // Bar 1: H=15, L=12, C=14 (prevC=11) => max(3, 4, 1) = 4 => null
    // Bar 2: H=13, L=8,  C=9  (prevC=14) => max(5, 1, 6) = 6 => SMA(2,4,6) = 4
    // Bar 3: H=14, L=7,  C=10 (prevC=9)  => max(7, 5, 2) = 7 => (4*2 + 7)/3 = 5
    // Bar 4: H=12, L=11, C=11 (prevC=10) => max(1, 2, 1) = 2 => (5*2 + 2)/3 = 4
    const ctx = createPluginReadonlyContext(
      makeView([
        { open: "11", high: "12", low: "10", close: "11" },
        { open: "12", high: "15", low: "12", close: "14" },
        { open: "13", high: "13", low: "8", close: "9" },
        { open: "9", high: "14", low: "7", close: "10" },
        { open: "11", high: "12", low: "11", close: "11" },
      ]),
    );
    const result = atrPlugin.compute(ctx, { period: 3 });

    expect(result.series?.atr).toEqual([
      { tsEvent: 1_700_000_000_000, value: null },
      { tsEvent: 1_700_000_900_000, value: null },
      { tsEvent: 1_700_001_800_000, value: "4" },
      { tsEvent: 1_700_002_700_000, value: "5" },
      { tsEvent: 1_700_003_600_000, value: "4" },
    ]);
    expect(atrPlugin.describeChartOverlays?.(result)).toEqual([]);
  });

  it("supports period=1 by outputting raw True Range from the first bar", () => {
    const ctx = createPluginReadonlyContext(
      makeView([
        { open: "11", high: "12", low: "10", close: "11" },
        { open: "12", high: "15", low: "12", close: "14" },
      ]),
    );
    expect(atrPlugin.compute(ctx, { period: 1 }).series?.atr?.map((p) => p.value)).toEqual([
      "2",
      "4",
    ]);
  });

  it("rejects out-of-range or non-integer periods", () => {
    const ctx = createPluginReadonlyContext(
      makeView([{ open: "11", high: "12", low: "10", close: "11" }]),
    );
    expect(() => atrPlugin.compute(ctx, { period: 0 })).toThrow(RangeError);
    expect(() => atrPlugin.compute(ctx, { period: 201 })).toThrow(RangeError);
    expect(() => atrPlugin.compute(ctx, { period: 2.5 })).toThrow(RangeError);
  });

  it("maintains strict point-in-time lookahead invariance when future or unclosed bars are appended", () => {
    const cutoffTs = 1_700_000_900_000 + 3 * 900_000;
    const baseBars: OhlcInput[] = [
      { open: "11", high: "12", low: "10", close: "11" },
      { open: "12", high: "15", low: "12", close: "14" },
      { open: "13", high: "13", low: "8", close: "9" },
      { open: "9", high: "14", low: "7", close: "10" },
    ];
    const extendedBars: OhlcInput[] = [
      ...baseBars,
      { open: "10", high: "50", low: "5", close: "45" },
      { open: "45", high: "80", low: "40", close: "75" },
    ];
    const baseCtx = createPluginReadonlyContext(makeView(baseBars, cutoffTs));
    const extendedCtx = createPluginReadonlyContext(
      makeView(extendedBars, cutoffTs, { closedCount: 5, delayedFromIdx: 4 }),
    );

    expect(atrPlugin.compute(extendedCtx, { period: 3 })).toEqual(
      atrPlugin.compute(baseCtx, { period: 3 }),
    );
  });
});
