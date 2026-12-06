/**
 * Contract tests for @talaria/plugin-rsi-reversion.
 * Provenance: Ticket 04 (Part 3), spec.md §4 & §6, ADR-0004.
 * Scale: small | Kind: spec
 */
import { describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord, type PointInTimeView } from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { PLUGIN_RSI_REVERSION_ID, rsiReversionPlugin } from "../src/index.js";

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
    bars: makeBars(closes, options),
    derivatives: [],
  };
}

describe("@talaria/plugin-rsi-reversion", () => {
  it("exposes valid signal manifest with defaults 14/30/70 and complete signalsSchema", () => {
    expect(rsiReversionPlugin.manifest.id).toBe(PLUGIN_RSI_REVERSION_ID);
    expect(rsiReversionPlugin.manifest.kind).toBe("signal");
    expect(rsiReversionPlugin.manifest.paramsSchema.period).toMatchObject({
      type: "integer",
      defaultValue: 14,
      min: 2,
      max: 200,
    });
    expect(rsiReversionPlugin.manifest.paramsSchema.oversold).toMatchObject({
      type: "decimal",
      defaultValue: "30",
      min: "1",
      max: "49",
    });
    expect(rsiReversionPlugin.manifest.paramsSchema.overbought).toMatchObject({
      type: "decimal",
      defaultValue: "70",
      min: "51",
      max: "99",
    });
    expect(Object.keys(rsiReversionPlugin.manifest.signalsSchema ?? {}).sort()).toEqual([
      "rsi_overbought_reversion",
      "rsi_oversold_reversion",
    ]);
    expect(rsiReversionPlugin.manifest.signalsSchema?.rsi_oversold_reversion?.direction).toBe(
      "bullish",
    );
    expect(rsiReversionPlugin.manifest.signalsSchema?.rsi_overbought_reversion?.direction).toBe(
      "bearish",
    );
  });

  it("emits rsi_oversold_reversion and rsi_overbought_reversion only on latest closed bar reversion", () => {
    // period=3, oversold="30", overbought="70":
    // ["100","109","91","73","91"] -> i=3: avgGain=3, avgLoss=12 => RSI=20 (<=30); i=4: avgGain=8, avgLoss=8 => RSI=50 (>30)
    const bullCloses = ["100", "109", "91", "73", "91"];
    const bullRes = rsiReversionPlugin.compute(
      createPluginReadonlyContext(makeView(bullCloses)),
      { period: 3, oversold: assertDecimalStr("30"), overbought: assertDecimalStr("70") },
    );
    expect(bullRes.signals).toEqual([
      {
        signalName: "rsi_oversold_reversion",
        tsEvent: 1_700_000_000_000 + 4 * 900_000,
        price: "91",
        direction: "bullish",
        metadata: {
          rsi: "50",
          prevRsi: "20",
          threshold: "30",
        },
      },
    ]);

    // Extending one bar further produces no reversion signal (no historical repaint)
    const noSignalRes = rsiReversionPlugin.compute(
      createPluginReadonlyContext(makeView([...bullCloses, "92"])),
      { period: 3, oversold: assertDecimalStr("30"), overbought: assertDecimalStr("70") },
    );
    expect(noSignalRes.signals).toEqual([]);

    // ["100","91","109","127","109"] -> i=3: avgGain=12, avgLoss=3 => RSI=80 (>=70); i=4: avgGain=8, avgLoss=8 => RSI=50 (<70)
    const bearCloses = ["100", "91", "109", "127", "109"];
    const bearRes = rsiReversionPlugin.compute(
      createPluginReadonlyContext(makeView(bearCloses)),
      { period: 3, oversold: assertDecimalStr("30"), overbought: assertDecimalStr("70") },
    );
    expect(bearRes.signals).toEqual([
      {
        signalName: "rsi_overbought_reversion",
        tsEvent: 1_700_000_000_000 + 4 * 900_000,
        price: "109",
        direction: "bearish",
        metadata: {
          rsi: "50",
          prevRsi: "80",
          threshold: "70",
        },
      },
    ]);
  });

  it("rejects out-of-range period/thresholds and oversold >= overbought", () => {
    const ctx = createPluginReadonlyContext(makeView(["100", "103", "98", "96", "100"]));
    expect(() =>
      rsiReversionPlugin.validateParams?.({
        period: 14,
        oversold: assertDecimalStr("60"),
        overbought: assertDecimalStr("60"),
      }),
    ).toThrow(RangeError);
    expect(() =>
      rsiReversionPlugin.compute(ctx, { period: 1 }),
    ).toThrow(RangeError);
    expect(() =>
      rsiReversionPlugin.compute(ctx, { period: 201 }),
    ).toThrow(RangeError);
    expect(() =>
      rsiReversionPlugin.compute(ctx, { oversold: assertDecimalStr("0") }),
    ).toThrow(RangeError);
    expect(() =>
      rsiReversionPlugin.compute(ctx, { oversold: assertDecimalStr("50") }),
    ).toThrow(RangeError);
    expect(() =>
      rsiReversionPlugin.compute(ctx, { overbought: assertDecimalStr("50") }),
    ).toThrow(RangeError);
    expect(() =>
      rsiReversionPlugin.compute(ctx, { overbought: assertDecimalStr("100") }),
    ).toThrow(RangeError);
  });

  it("maintains strict point-in-time lookahead invariance when future or unclosed bars are appended", () => {
    const bullCloses = ["100", "109", "91", "73", "91"];
    const cutoffTs = 1_700_000_900_000 + 4 * 900_000;
    const baseCtx = createPluginReadonlyContext(makeView(bullCloses, cutoffTs));
    const extendedCtx = createPluginReadonlyContext(
      makeView([...bullCloses, "70", "130"], cutoffTs, {
        closedCount: 6,
        delayedFromIdx: 5,
      }),
    );

    expect(
      rsiReversionPlugin.compute(extendedCtx, { period: 3 }),
    ).toEqual(rsiReversionPlugin.compute(baseCtx, { period: 3 }));
  });
});
