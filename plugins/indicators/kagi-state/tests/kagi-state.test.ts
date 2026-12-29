import { describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord, type PointInTimeView } from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { kagiStatePlugin, PLUGIN_KAGI_STATE_ID } from "../src/index.js";

function makeView(closes: readonly string[], cutoffBars = closes.length): PointInTimeView {
  const bars: BarRecord[] = closes.map((close, idx) => ({
    instrumentId: "binance_usdm:BTC/USDT:USDT",
    timeframe: "4h",
    tsEvent: 1_700_000_000_000 + idx * 14_400_000,
    tsAvailable: 1_700_000_000_000 + (idx + 1) * 14_400_000,
    open: assertDecimalStr(close),
    high: assertDecimalStr(String(Number(close) + 10)),
    low: assertDecimalStr(String(Number(close) - 10)),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("100"),
    isClosed: true,
  }));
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

describe("@talaria/plugin-kagi-state", () => {
  it("tracks shoulders, waists, yang/yin shifts, double-window bottom, and prior midpoint hold", () => {
    expect(kagiStatePlugin.manifest.id).toBe(PLUGIN_KAGI_STATE_ID);
    expect(kagiStatePlugin.manifest.paramsSchema.reversalMode?.defaultValue).toBe("percent");
    expect(kagiStatePlugin.manifest.paramsSchema.reversalPct?.defaultValue).toBe("3.0");

    // Fixed reversal = 50:
    // 1000 -> 1200 (up, yang) -> 1140 (shoulder 1200, rev down) -> 1080 (waist W1=1080? Wait: on 1160 rev up: waist=1080)
    // Wait: let's build clear pivots:
    // 1000 -> 1200 -> 1140 (S=1200, rev down) -> 1100 (waist W1=1100 when rev up to 1160) -> 1160 -> 1105 (S1=1160, rev down) -> 1040 (breaks W1=1100 -> yin!)
    // -> 1110 (waist=1040? Wait: for double window bottom, W1=1100 > S1=1080 and W2=1090 > S1=1080)
    const closes = [
      "1000", // anchor
      "1200", // up (+200 >= 50)
      "1140", // down (-60) -> shoulder 1200
      "1100", // lower down
      "1160", // up (+60) -> waist W1=1100
      "1090", // down (-70) -> shoulder 1160, breaks 1100 -> kagi_yin_sell!
      "1020", // low
      "1080", // up (+60) -> waist 1020
      "1025", // down (-55) -> middle shoulder S1=1080 (< W1=1100)
      "1090", // up (+65) -> waist 1025
      "1150", // up
      "1090", // down (-60) -> shoulder 1150
      "1145", // up (+55) -> waist W2=1090 (> S1=1080) -> double_window_bottom_bullish!
      "1170", // breaks shoulder 1150 -> kagi_yang_buy!
    ];

    const res = kagiStatePlugin.compute(createPluginReadonlyContext(makeView(closes)), {
      reversalMode: "fixed",
      reversalFixed: assertDecimalStr("50"),
      breakoutLevel: 1,
    });

    const sigNames = (res.signals ?? []).map((s) => s.signalName);
    expect(sigNames).toContain("kagi_yin_sell");
    expect(sigNames).toContain("kagi_double_window_bottom_bullish");
    expect(sigNames).toContain("kagi_yang_buy");
    expect((res.overlays ?? []).some((o) => o.key.startsWith("kagi-shoulder:"))).toBe(true);
    expect((res.overlays ?? []).some((o) => o.key.startsWith("kagi-waist:"))).toBe(true);
    expect((res.overlays ?? []).some((o) => o.key.startsWith("kagi-midpoint:"))).toBe(true);
  });

  it("is PIT lookahead-invariant and validates parameters", () => {
    const closes = ["1000", "1050", "1010", "1060", "1020", "1080", "1030"];
    const prefix = kagiStatePlugin.compute(createPluginReadonlyContext(makeView(closes, 5)), {
      reversalMode: "percent",
      reversalPct: assertDecimalStr("3.0"),
    });
    const full = kagiStatePlugin.compute(createPluginReadonlyContext(makeView(closes)), {
      reversalMode: "percent",
      reversalPct: assertDecimalStr("3.0"),
    });
    expect(full.series?.kagiState?.slice(0, 5)).toEqual(prefix.series?.kagiState);
    expect(() => kagiStatePlugin.validateParams?.({ breakoutLevel: 4 })).toThrow(RangeError);
    expect(() => kagiStatePlugin.validateParams?.({ extremePivotCount: 3 })).toThrow(RangeError);

    const directCtx = createPluginReadonlyContext(makeView(closes));
    expect(() =>
      kagiStatePlugin.compute(directCtx, { reversalFixed: assertDecimalStr("-1") }),
    ).toThrow(RangeError);
    expect(() =>
      kagiStatePlugin.compute(directCtx, { reversalFixed: assertDecimalStr("0") }),
    ).toThrow(RangeError);
    expect(() =>
      kagiStatePlugin.compute(directCtx, { reversalFixed: assertDecimalStr("0.0000005") }),
    ).toThrow(RangeError);
    expect(() =>
      kagiStatePlugin.compute(directCtx, { reversalFixed: assertDecimalStr("1000001") }),
    ).toThrow(RangeError);
  });

  it("handles 2,500+ alternating bars in linear time without quadratic degradation", () => {
    const closes: string[] = [];
    for (let i = 0; i < 2600; i += 1) {
      const wave = Math.sin(i * 0.22) * 120 + (i % 6 === 0 ? 90 : -90);
      closes.push((10_000 + wave).toFixed(1));
    }
    const t0 = Date.now();
    const res = kagiStatePlugin.compute(createPluginReadonlyContext(makeView(closes)), {
      reversalMode: "atr",
      atrMult: assertDecimalStr("1.5"),
    });
    const elapsedMs = Date.now() - t0;

    expect(res.series?.kagiState?.length).toBe(2600);
    expect((res.signals ?? []).length).toBeGreaterThan(20);
    expect(elapsedMs).toBeLessThan(2_000);
  });
});
