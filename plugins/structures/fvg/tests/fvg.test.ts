/**
 * Contract tests for @talaria/plugin-fvg.
 * Provenance: Ticket 03, docs/architecture.md §4.2, ADR-0004.
 * Scale: small | Kind: spec
 */
import { describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord, type PointInTimeView } from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { fvgPlugin, PLUGIN_FVG_ID } from "../src/index.js";

function makeBars(candles: readonly [string, string, string, string][]): BarRecord[] {
  return candles.map(([open, high, low, close], idx) => ({
    instrumentId: "binance_usdm:BTC/USDT:USDT",
    timeframe: "15m",
    tsEvent: 1_700_000_000_000 + idx * 900_000,
    tsAvailable: 1_700_000_900_000 + idx * 900_000,
    open: assertDecimalStr(open),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("10"),
    isClosed: true,
  }));
}

function makeView(
  candles: readonly [string, string, string, string][],
  cutoffOffset = candles.length,
): PointInTimeView {
  const bars = makeBars(candles);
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
    cutoffTs: 1_700_000_000_000 + cutoffOffset * 900_000,
    bars,
    derivatives: [],
  };
}

describe("@talaria/plugin-fvg", () => {
  it("exposes valid manifest with minGapPct '0' and onlyUnfilled true", () => {
    expect(fvgPlugin.manifest.id).toBe(PLUGIN_FVG_ID);
    expect(fvgPlugin.manifest.kind).toBe("structure");
    expect(fvgPlugin.manifest.paramsSchema.minGapPct?.defaultValue).toBe("0");
    expect(fvgPlugin.manifest.paramsSchema.onlyUnfilled?.defaultValue).toBe(true);
  });

  it("detects bullish and bearish 3-bar fair value gaps and filters by minGapPct", () => {
    // Bullish FVG: b0.high=100, b2.low=105 => gap 5% of 100
    // Bearish FVG later: b3.low=106, b5.high=104 => gap (106-104)/106 ~= 1.8867%
    const view = makeView([
      ["98", "100", "95", "99"],
      ["99", "108", "99", "107"],
      ["107", "112", "105", "110"],
      ["110", "111", "106", "107"],
      ["107", "107", "102", "103"],
      ["103", "104", "101", "102"],
    ]);

    const ctx = createPluginReadonlyContext(view);
    const allRes = fvgPlugin.compute(ctx, { minGapPct: assertDecimalStr("0"), onlyUnfilled: true });
    const allOverlays = fvgPlugin.describeChartOverlays?.(allRes) ?? [];

    expect(allOverlays).toHaveLength(2);
    expect(allOverlays[0]?.geometry).toEqual({
      kind: "zone",
      lowerPrice: "100",
      upperPrice: "105",
      startTs: 1_700_000_000_000,
    });
    expect(allOverlays[1]?.geometry).toEqual({
      kind: "zone",
      lowerPrice: "104",
      upperPrice: "106",
      startTs: 1_700_000_000_000 + 3 * 900_000,
    });

    // minGapPct="2" filters out the ~1.89% bearish FVG and keeps the 5% bullish FVG
    const filteredRes = fvgPlugin.compute(ctx, {
      minGapPct: assertDecimalStr("2"),
      onlyUnfilled: true,
    });
    expect(filteredRes.overlays).toHaveLength(1);
    expect(filteredRes.overlays?.[0]?.key).toContain("fvg-bullish");
  });

  it("excludes filled FVGs when onlyUnfilled is true and includes them with endTs when false", () => {
    // Bullish FVG [100, 105] on bars 0..2, filled on bar 3 (low=99 <= 100)
    const view = makeView([
      ["98", "100", "95", "99"],
      ["99", "108", "99", "107"],
      ["107", "112", "105", "110"],
      ["110", "110", "99", "101"],
    ]);

    const ctx = createPluginReadonlyContext(view);
    const unfilledRes = fvgPlugin.compute(ctx, { onlyUnfilled: true });
    expect(unfilledRes.overlays).toEqual([]);

    const allRes = fvgPlugin.compute(ctx, { onlyUnfilled: false });
    expect(allRes.overlays).toHaveLength(1);
    expect(allRes.overlays?.[0]?.geometry).toEqual({
      kind: "zone",
      lowerPrice: "100",
      upperPrice: "105",
      startTs: 1_700_000_000_000,
      endTs: 1_700_000_000_000 + 3 * 900_000,
    });
  });

  it("respects cutoffTs and never peeks at bars after cutoffTs", () => {
    // Only bars 0..2 are visible at cutoffOffset = 3 (tsAvailable = 1700002700000)
    // Bar 3 fills the gap, but its tsAvailable = 1700003600000 > cutoffTs
    const view = makeView(
      [
        ["98", "100", "95", "99"],
        ["99", "108", "99", "107"],
        ["107", "112", "105", "110"],
        ["110", "110", "99", "101"],
      ],
      3,
    );
    const ctx = createPluginReadonlyContext(view);
    const res = fvgPlugin.compute(ctx, { onlyUnfilled: true });
    expect(res.overlays).toHaveLength(1);
  });
});
