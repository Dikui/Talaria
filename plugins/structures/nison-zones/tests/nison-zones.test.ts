import { describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord, type PointInTimeView } from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { nisonZonesPlugin, PLUGIN_NISON_ZONES_ID } from "../src/index.js";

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

function makeView(
  candles: readonly [string, string, string, string][],
  cutoffBars = candles.length,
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
    timeframe: "4h",
    cutoffTs: 1_700_000_000_000 + cutoffBars * 14_400_000,
    bars,
    derivatives: [],
  };
}

describe("@talaria/plugin-nison-zones", () => {
  it("exposes valid manifest defaults (24/7 mode, long body enabled, windows disabled)", () => {
    expect(nisonZonesPlugin.manifest.id).toBe(PLUGIN_NISON_ZONES_ID);
    expect(nisonZonesPlugin.manifest.kind).toBe("structure");
    expect(nisonZonesPlugin.manifest.paramsSchema.marketMode?.defaultValue).toBe("continuous_24x7");
    expect(nisonZonesPlugin.manifest.paramsSchema.enableWindows?.defaultValue).toBe(false);
    expect(nisonZonesPlugin.manifest.paramsSchema.onlyActive?.defaultValue).toBe(true);
  });

  it("creates long white 50% support zone and keeps it active on wick pierce, invalidating only on close breach", () => {
    // 6 small warmup bars (body=1, range=2), then bar 6 is a long white candle [100 -> 110, low=99, high=111]
    // body=10 >= 3*1, ratio=10/12=0.833 >= 0.65, ATR~=2 => body >= 0.8*2. Midpoint=105, zone=[99, 105].
    const base: [string, string, string, string][] = [
      ["100", "101", "99", "101"],
      ["101", "102", "100", "100"],
      ["100", "101", "99", "101"],
      ["101", "102", "100", "100"],
      ["100", "101", "99", "101"],
      ["101", "102", "100", "100"],
      ["100", "111", "99", "110"], // bar 6: Long White -> support [99, 105]
      ["103", "105", "97", "101"], // bar 7: small body, wick pierces 99 (low=97), closes at 101 >= 99 -> still active!
    ];
    const wickCtx = createPluginReadonlyContext(makeView(base));
    const wickRes = nisonZonesPlugin.compute(wickCtx, { onlyActive: true });
    expect(wickRes.overlays).toHaveLength(1);
    expect(wickRes.overlays?.[0]?.geometry).toEqual({
      kind: "zone",
      lowerPrice: "99",
      upperPrice: "105",
      startTs: 1_700_000_000_000 + 6 * 14_400_000,
    });
    expect(wickRes.signals).toEqual([]);

    // Bar 8 closes at 98 < 99 -> invalidated on close!
    const broken: [string, string, string, string][] = [
      ...base,
      ["101", "102", "97", "98"],
    ];
    const brokenCtx = createPluginReadonlyContext(makeView(broken));
    expect(nisonZonesPlugin.compute(brokenCtx, { onlyActive: true }).overlays).toEqual([]);
    const historyRes = nisonZonesPlugin.compute(brokenCtx, { onlyActive: false });
    expect(historyRes.overlays).toHaveLength(1);
    expect(historyRes.overlays?.[0]?.geometry).toMatchObject({
      kind: "zone",
      lowerPrice: "99",
      upperPrice: "105",
      endTs: 1_700_000_000_000 + 8 * 14_400_000,
    });
    expect(historyRes.signals?.some((s) => s.signalName === "long_body_zone_broken_bearish")).toBe(
      true,
    );
  });

  it("tracks rising windows, 3-bar confirmation, three-windows extreme, and closed-bar reversal when enabled", () => {
    const candles: [string, string, string, string][] = [
      ["100", "102", "99", "101"],
      ["101", "103", "100", "102"],
      ["102", "104", "101", "103"],
      ["103", "105", "102", "104"],
      ["104", "106", "103", "105"],
      ["105", "107", "104", "106"], // bar 5
      ["110", "112", "109", "111"], // bar 6: window 1 [107, 109]
      ["115", "117", "114", "116"], // bar 7: window 2 [112, 114]
      ["120", "122", "119", "121"], // bar 8: window 3 [117, 119] -> three_windows_overbought
      ["121", "123", "120", "122"], // bar 9: bar 6 window survives 3 bars -> window_confirmed_3bar_bullish
      ["122", "122", "116", "117"], // bar 10: closes <= 117 -> closes window 3 -> window_closed_reversal_bearish
    ];
    const res = nisonZonesPlugin.compute(createPluginReadonlyContext(makeView(candles)), {
      enableLongBodyZones: false,
      enableWindows: true,
      onlyActive: true,
    });

    const sigNames = (res.signals ?? []).map((s) => s.signalName);
    expect(sigNames).toContain("three_windows_overbought");
    expect(sigNames).toContain("window_confirmed_3bar_bullish");
    expect(sigNames).toContain("window_closed_reversal_bearish");
    expect(res.overlays).toHaveLength(2); // windows 1 and 2 remain active
  });

  it("is PIT lookahead-invariant across prefix truncations and validates parameters", () => {
    const candles: [string, string, string, string][] = [
      ["100", "101", "99", "101"],
      ["101", "102", "100", "100"],
      ["100", "101", "99", "101"],
      ["101", "102", "100", "100"],
      ["100", "101", "99", "101"],
      ["101", "102", "100", "100"],
      ["100", "111", "99", "110"],
      ["110", "112", "109", "111"],
      ["111", "112", "97", "98"],
    ];
    const prefixTs = 1_700_000_000_000 + 7 * 14_400_000;
    const prefixRes = nisonZonesPlugin.compute(createPluginReadonlyContext(makeView(candles, 7)), {});
    const fullRes = nisonZonesPlugin.compute(createPluginReadonlyContext(makeView(candles)), {});
    expect((fullRes.signals ?? []).filter((s) => s.tsEvent <= prefixTs)).toEqual(
      prefixRes.signals ?? [],
    );

    expect(() => nisonZonesPlugin.validateParams?.({ bodyLookback: 2 })).toThrow(RangeError);
    expect(() => nisonZonesPlugin.validateParams?.({ longBodyMult: assertDecimalStr("1.0") })).toThrow(RangeError);
  });
});
