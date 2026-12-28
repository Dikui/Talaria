/**
 * Contract tests for @talaria/plugin-fvg.
 * Provenance: Ticket 03, docs/architecture.md §4.2, ADR-0004.
 * Scale: small | Kind: spec
 */
import { describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  OverlayLifecycleSchema,
  type BarRecord,
  type PointInTimeView,
} from "@talaria/types";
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
  it("exposes valid manifest with minGapPct '0', onlyUnfilled false, and maxDormantZones 4", () => {
    expect(fvgPlugin.manifest.id).toBe(PLUGIN_FVG_ID);
    expect(fvgPlugin.manifest.kind).toBe("structure");
    expect(fvgPlugin.manifest.paramsSchema.minGapPct?.defaultValue).toBe("0");
    expect(fvgPlugin.manifest.paramsSchema.onlyUnfilled?.defaultValue).toBe(false);
    expect(fvgPlugin.manifest.paramsSchema.maxDormantZones?.defaultValue).toBe(4);
    expect(fvgPlugin.manifest.paramsSchema.maxDormantZones).toMatchObject({
      type: "integer",
      min: 0,
      max: 50,
    });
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

  it("keeps filled FVGs as dormant by default, honors onlyUnfilled: true and maxDormantZones: 0", () => {
    // Bullish FVG [100, 105] on bars 0..2, filled on bar 3 (low=99 <= 100)
    const view = makeView([
      ["98", "100", "95", "99"],
      ["99", "108", "99", "107"],
      ["107", "112", "105", "110"],
      ["110", "110", "99", "101"],
    ]);

    const ctx = createPluginReadonlyContext(view);
    const defaultRes = fvgPlugin.compute(ctx, {});
    expect(defaultRes.overlays).toHaveLength(1);
    const dormant = defaultRes.overlays?.[0];
    expect(dormant?.geometry).toEqual({
      kind: "zone",
      lowerPrice: "100",
      upperPrice: "105",
      startTs: 1_700_000_000_000,
      endTs: 1_700_000_000_000 + 3 * 900_000,
    });
    expect(OverlayLifecycleSchema.parse(dormant?.lifecycle)).toEqual({
      level: "15m",
      role: "fvg",
      status: "dormant",
      reason: "Filled by closed bar",
      purposes: [
        {
          kind: "observation",
          description: "Historical filled FVG context",
        },
      ],
    });

    const unfilledRes = fvgPlugin.compute(ctx, { onlyUnfilled: true });
    expect(unfilledRes.overlays).toEqual([]);

    const zeroDormantRes = fvgPlugin.compute(ctx, { maxDormantZones: 0 });
    expect(zeroDormantRes.overlays).toEqual([]);
  });

  it("retains only the most recent maxDormantZones filled FVGs ordered by filledTs then originTs", () => {
    // 6 sequentially filled bullish FVGs across bars 0..29 (5 bars each; bar 4 bridges overlaps cleanly)
    const candles: [string, string, string, string][] = [];
    for (let i = 0; i < 6; i += 1) {
      candles.push(
        ["98", "100", "95", "99"],
        ["99", "108", "99", "107"],
        ["107", "112", "105", "110"],
        ["110", "110", "99", "101"],
        ["101", "105", "99", "99"],
      );
    }
    const ctx = createPluginReadonlyContext(makeView(candles));

    const defaultRes = fvgPlugin.compute(ctx, {});
    expect(defaultRes.overlays).toHaveLength(4);
    expect(
      defaultRes.overlays?.map((o) => (o.geometry.kind === "zone" ? o.geometry.endTs : undefined)),
    ).toEqual([
      1_700_000_000_000 + 13 * 900_000,
      1_700_000_000_000 + 18 * 900_000,
      1_700_000_000_000 + 23 * 900_000,
      1_700_000_000_000 + 28 * 900_000,
    ]);
    for (const overlay of defaultRes.overlays ?? []) {
      const parsed = OverlayLifecycleSchema.parse(overlay.lifecycle);
      expect(parsed.status).toBe("dormant");
      expect(parsed.purposes.length).toBeGreaterThan(0);
    }

    const cappedRes = fvgPlugin.compute(ctx, { maxDormantZones: 2 });
    expect(cappedRes.overlays).toHaveLength(2);
    expect(
      cappedRes.overlays?.map((o) => (o.geometry.kind === "zone" ? o.geometry.endTs : undefined)),
    ).toEqual([
      1_700_000_000_000 + 23 * 900_000,
      1_700_000_000_000 + 28 * 900_000,
    ]);

    // Tie-break on identical filledTs by b1.tsEvent:
    // Bullish FVG #1: b0=[98,100,95,99], b1=[99,108,99,107], b2=[107,112,105,110] -> [100,105]
    // Bullish FVG #2: b3=[108,118,108,116], b4=[116,120,115,119] -> [112,115]
    // Bar 5 crashes to low=99, filling BOTH on bar 5!
    const tieCtx = createPluginReadonlyContext(
      makeView([
        ["98", "100", "95", "99"],
        ["99", "108", "99", "107"],
        ["107", "112", "105", "110"],
        ["108", "118", "108", "116"],
        ["116", "120", "115", "119"],
        ["119", "119", "99", "100"],
      ]),
    );
    const tieRes = fvgPlugin.compute(tieCtx, { maxDormantZones: 1 });
    expect(tieRes.overlays).toHaveLength(1);
    expect(tieRes.overlays?.[0]?.key).toContain(String(1_700_000_000_000 + 3 * 900_000));
    expect(tieRes.overlays?.[0]?.geometry).toMatchObject({
      endTs: 1_700_000_000_000 + 5 * 900_000,
    });

    expect(() => fvgPlugin.compute(ctx, { maxDormantZones: -1 })).toThrow(RangeError);
    expect(() => fvgPlugin.compute(ctx, { maxDormantZones: 51 })).toThrow(RangeError);
    expect(() => fvgPlugin.compute(ctx, { maxDormantZones: 1.5 })).toThrow(RangeError);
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
