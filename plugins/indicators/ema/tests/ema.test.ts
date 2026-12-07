/**
 * Contract tests for @talaria/plugin-ema.
 * Provenance: Ticket 03, docs/architecture.md §4.2, ADR-0004.
 * Scale: small | Kind: spec
 */
import { describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord, type PointInTimeView } from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { emaPlugin, PLUGIN_EMA_ID } from "../src/index.js";

function makeBars(closes: readonly string[]): BarRecord[] {
  return closes.map((close, idx) => ({
    instrumentId: "binance_usdm:BTC/USDT:USDT",
    timeframe: "15m",
    tsEvent: 1_700_000_000_000 + idx * 900_000,
    tsAvailable: 1_700_000_900_000 + idx * 900_000,
    open: assertDecimalStr(close),
    high: assertDecimalStr(close),
    low: assertDecimalStr(close),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("10"),
    isClosed: true,
  }));
}

function makeView(closes: readonly string[]): PointInTimeView {
  const bars = makeBars(closes);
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
    cutoffTs: 1_700_000_900_000 + closes.length * 900_000,
    bars,
    derivatives: [],
  };
}

describe("@talaria/plugin-ema", () => {
  it("exposes valid manifest with default period 20", () => {
    expect(emaPlugin.manifest.id).toBe(PLUGIN_EMA_ID);
    expect(emaPlugin.manifest.kind).toBe("indicator");
    expect(emaPlugin.manifest.paramsSchema.period?.defaultValue).toBe(20);
  });

  it("emits warmup nulls before period and exact decimal.js EMA thereafter", () => {
    // period=3 => alpha = 2 / (3 + 1) = 0.5
    // closes: [10, 20, 30, 50, 70]
    // idx 0: null
    // idx 1: null
    // idx 2: SMA(10, 20, 30) = 20
    // idx 3: 0.5 * 50 + 0.5 * 20 = 35
    // idx 4: 0.5 * 70 + 0.5 * 35 = 52.5
    const ctx = createPluginReadonlyContext(makeView(["10", "20", "30", "50", "70"]));
    const result = emaPlugin.compute(ctx, { period: 3 });

    expect(result.series?.ema).toEqual([
      { tsEvent: 1_700_000_000_000, value: null },
      { tsEvent: 1_700_000_900_000, value: null },
      { tsEvent: 1_700_001_800_000, value: "20" },
      { tsEvent: 1_700_002_700_000, value: "35" },
      { tsEvent: 1_700_003_600_000, value: "52.5" },
    ]);
    expect(emaPlugin.describeChartOverlays?.(result)).toEqual([]);
  });

  it("rejects invalid non-positive or non-integer periods", () => {
    const ctx = createPluginReadonlyContext(makeView(["10", "20", "30"]));
    expect(() => emaPlugin.compute(ctx, { period: 0 })).toThrow();
    expect(() => emaPlugin.compute(ctx, { period: 2.5 })).toThrow();
  });

  it("ignores unclosed bars and records with tsAvailable > cutoffTs (PIT invariance)", () => {
    const baseBars = makeBars(["10", "20", "30", "50"]);
    const cutoffTs = baseBars[3]!.tsAvailable;
    const baseOut = emaPlugin.compute(
      createPluginReadonlyContext({
        ...makeView(["10", "20", "30", "50"]),
        cutoffTs,
        bars: baseBars,
      }),
      { period: 3 },
    );

    const leakyBars: BarRecord[] = [
      ...baseBars,
      {
        ...baseBars[3]!,
        tsEvent: baseBars[3]!.tsEvent + 900_000,
        tsAvailable: cutoffTs,
        close: assertDecimalStr("999"),
        isClosed: false,
      },
      {
        ...baseBars[3]!,
        tsEvent: baseBars[3]!.tsEvent + 1_800_000,
        tsAvailable: cutoffTs + 1,
        close: assertDecimalStr("999"),
        isClosed: true,
      },
    ];
    const leakyOut = emaPlugin.compute(
      createPluginReadonlyContext({
        ...makeView(["10", "20", "30", "50"]),
        cutoffTs,
        bars: leakyBars,
      }),
      { period: 3 },
    );

    expect(leakyOut).toEqual(baseOut);
  });
});
