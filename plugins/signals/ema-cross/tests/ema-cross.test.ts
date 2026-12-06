/**
 * Contract tests for @talaria/plugin-ema-cross.
 * Provenance: Ticket 04 (Part 3), spec.md §4 & §6, ADR-0004.
 * Scale: small | Kind: spec
 */
import { describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord, type PointInTimeView } from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { emaCrossPlugin, PLUGIN_EMA_CROSS_ID } from "../src/index.js";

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

describe("@talaria/plugin-ema-cross", () => {
  it("exposes valid signal manifest with defaults 9/21 and complete signalsSchema", () => {
    expect(emaCrossPlugin.manifest.id).toBe(PLUGIN_EMA_CROSS_ID);
    expect(emaCrossPlugin.manifest.kind).toBe("signal");
    expect(emaCrossPlugin.manifest.paramsSchema.fastPeriod).toMatchObject({
      type: "integer",
      defaultValue: 9,
      min: 2,
      max: 200,
    });
    expect(emaCrossPlugin.manifest.paramsSchema.slowPeriod).toMatchObject({
      type: "integer",
      defaultValue: 21,
      min: 3,
      max: 500,
    });
    expect(Object.keys(emaCrossPlugin.manifest.signalsSchema ?? {}).sort()).toEqual([
      "ema_cross_bearish",
      "ema_cross_bullish",
    ]);
    expect(emaCrossPlugin.manifest.signalsSchema?.ema_cross_bullish?.direction).toBe("bullish");
    expect(emaCrossPlugin.manifest.signalsSchema?.ema_cross_bearish?.direction).toBe("bearish");
  });

  it("emits ema_cross_bullish and ema_cross_bearish only when cross occurs on latest closed bar", () => {
    // fastPeriod=2 (alpha=2/3), slowPeriod=3 (alpha=1/2)
    // ["10","10","10","16"]: prevFast=10, prevSlow=10; currFast=14, currSlow=13 -> golden cross
    const bullRes = emaCrossPlugin.compute(
      createPluginReadonlyContext(makeView(["10", "10", "10", "16"])),
      { fastPeriod: 2, slowPeriod: 3 },
    );
    expect(bullRes.signals).toEqual([
      {
        signalName: "ema_cross_bullish",
        tsEvent: 1_700_002_700_000,
        price: "16",
        direction: "bullish",
        metadata: {
          fastValue: "14",
          slowValue: "13",
          fastPeriod: "2",
          slowPeriod: "3",
        },
      },
    ]);

    // Extending one bar further ["10","10","10","16","16"] -> no cross on latest bar, no historical repaint
    const noCrossRes = emaCrossPlugin.compute(
      createPluginReadonlyContext(makeView(["10", "10", "10", "16", "16"])),
      { fastPeriod: 2, slowPeriod: 3 },
    );
    expect(noCrossRes.signals).toEqual([]);

    // ["20","20","20","8"]: prevFast=20, prevSlow=20; currFast=12, currSlow=14 -> death cross
    const bearRes = emaCrossPlugin.compute(
      createPluginReadonlyContext(makeView(["20", "20", "20", "8"])),
      { fastPeriod: 2, slowPeriod: 3 },
    );
    expect(bearRes.signals).toEqual([
      {
        signalName: "ema_cross_bearish",
        tsEvent: 1_700_002_700_000,
        price: "8",
        direction: "bearish",
        metadata: {
          fastValue: "12",
          slowValue: "14",
          fastPeriod: "2",
          slowPeriod: "3",
        },
      },
    ]);
  });

  it("rejects out-of-range periods and fastPeriod >= slowPeriod", () => {
    const ctx = createPluginReadonlyContext(makeView(["10", "11", "12", "13"]));
    expect(() => emaCrossPlugin.validateParams?.({ fastPeriod: 21, slowPeriod: 9 })).toThrow(RangeError);
    expect(() => emaCrossPlugin.validateParams?.({ fastPeriod: 9, slowPeriod: 9 })).toThrow(RangeError);
    expect(() => emaCrossPlugin.compute(ctx, { fastPeriod: 1, slowPeriod: 21 })).toThrow(RangeError);
    expect(() => emaCrossPlugin.compute(ctx, { fastPeriod: 9, slowPeriod: 501 })).toThrow(RangeError);
    expect(() => emaCrossPlugin.compute(ctx, { fastPeriod: 2.5, slowPeriod: 21 })).toThrow(RangeError);
  });

  it("maintains strict point-in-time lookahead invariance when future or unclosed bars are appended", () => {
    const cutoffTs = 1_700_000_900_000 + 3 * 900_000;
    const baseCtx = createPluginReadonlyContext(makeView(["10", "10", "10", "16"], cutoffTs));
    const extendedCtx = createPluginReadonlyContext(
      makeView(["10", "10", "10", "16", "5", "50"], cutoffTs, {
        closedCount: 5,
        delayedFromIdx: 4,
      }),
    );

    expect(emaCrossPlugin.compute(extendedCtx, { fastPeriod: 2, slowPeriod: 3 })).toEqual(
      emaCrossPlugin.compute(baseCtx, { fastPeriod: 2, slowPeriod: 3 }),
    );
  });
});
