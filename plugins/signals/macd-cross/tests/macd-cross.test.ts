/**
 * Contract tests for @talaria/plugin-macd-cross.
 * Provenance: Ticket 04 (Part 3), spec.md §4 & §6, ADR-0004.
 * Scale: small | Kind: spec
 */
import { describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord, type PointInTimeView } from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { macdCrossPlugin, PLUGIN_MACD_CROSS_ID } from "../src/index.js";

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

describe("@talaria/plugin-macd-cross", () => {
  it("exposes valid signal manifest with defaults 12/26/9 and complete signalsSchema", () => {
    expect(macdCrossPlugin.manifest.id).toBe(PLUGIN_MACD_CROSS_ID);
    expect(macdCrossPlugin.manifest.kind).toBe("signal");
    expect(macdCrossPlugin.manifest.paramsSchema.fastPeriod).toMatchObject({
      type: "integer",
      defaultValue: 12,
      min: 2,
      max: 200,
    });
    expect(macdCrossPlugin.manifest.paramsSchema.slowPeriod).toMatchObject({
      type: "integer",
      defaultValue: 26,
      min: 3,
      max: 500,
    });
    expect(macdCrossPlugin.manifest.paramsSchema.signalPeriod).toMatchObject({
      type: "integer",
      defaultValue: 9,
      min: 1,
      max: 200,
    });
    expect(Object.keys(macdCrossPlugin.manifest.signalsSchema ?? {}).sort()).toEqual([
      "macd_cross_bearish",
      "macd_cross_bullish",
    ]);
    expect(macdCrossPlugin.manifest.signalsSchema?.macd_cross_bullish?.direction).toBe("bullish");
    expect(macdCrossPlugin.manifest.signalsSchema?.macd_cross_bearish?.direction).toBe("bearish");
  });

  it("emits macd_cross_bullish and macd_cross_bearish only on latest closed bar MACD/Signal cross", () => {
    // fastPeriod=3, slowPeriod=7, signalPeriod=3:
    // i=8: macd=17.5, signal=20; i=9 ("112"): macd=22.0625, signal=21.03125, hist=1.03125
    const bullCloses = ["10", "20", "30", "40", "50", "60", "70", "90", "77.5", "112"];
    const bullRes = macdCrossPlugin.compute(
      createPluginReadonlyContext(makeView(bullCloses)),
      { fastPeriod: 3, slowPeriod: 7, signalPeriod: 3 },
    );
    expect(bullRes.signals).toEqual([
      {
        signalName: "macd_cross_bullish",
        tsEvent: 1_700_000_000_000 + 9 * 900_000,
        price: "112",
        direction: "bullish",
        metadata: {
          macd: "22.0625",
          signal: "21.03125",
          histogram: "1.03125",
        },
      },
    ]);

    // Extending with "120" keeps macd (23.015625) above signal (22.0234375) -> no cross (no historical repaint)
    const noCrossRes = macdCrossPlugin.compute(
      createPluginReadonlyContext(makeView([...bullCloses, "120"])),
      { fastPeriod: 3, slowPeriod: 7, signalPeriod: 3 },
    );
    expect(noCrossRes.signals).toEqual([]);

    // Mirrored sequence (200 - x): i=8 macd=-17.5, signal=-20; i=9 ("88"): macd=-22.0625, signal=-21.03125
    const bearCloses = ["190", "180", "170", "160", "150", "140", "130", "110", "122.5", "88"];
    const bearRes = macdCrossPlugin.compute(
      createPluginReadonlyContext(makeView(bearCloses)),
      { fastPeriod: 3, slowPeriod: 7, signalPeriod: 3 },
    );
    expect(bearRes.signals).toEqual([
      {
        signalName: "macd_cross_bearish",
        tsEvent: 1_700_000_000_000 + 9 * 900_000,
        price: "88",
        direction: "bearish",
        metadata: {
          macd: "-22.0625",
          signal: "-21.03125",
          histogram: "-1.03125",
        },
      },
    ]);
  });

  it("rejects out-of-range periods and fastPeriod >= slowPeriod", () => {
    const ctx = createPluginReadonlyContext(makeView(["10", "20", "30", "40"]));
    expect(() =>
      macdCrossPlugin.validateParams?.({ fastPeriod: 26, slowPeriod: 12, signalPeriod: 9 }),
    ).toThrow(RangeError);
    expect(() =>
      macdCrossPlugin.validateParams?.({ fastPeriod: 12, slowPeriod: 12, signalPeriod: 9 }),
    ).toThrow(RangeError);
    expect(() =>
      macdCrossPlugin.compute(ctx, { fastPeriod: 1, slowPeriod: 26, signalPeriod: 9 }),
    ).toThrow(RangeError);
    expect(() =>
      macdCrossPlugin.compute(ctx, { fastPeriod: 12, slowPeriod: 501, signalPeriod: 9 }),
    ).toThrow(RangeError);
    expect(() =>
      macdCrossPlugin.compute(ctx, { fastPeriod: 12, slowPeriod: 26, signalPeriod: 0 }),
    ).toThrow(RangeError);
  });

  it("maintains strict point-in-time lookahead invariance when future or unclosed bars are appended", () => {
    const bullCloses = ["10", "20", "30", "40", "50", "60", "70", "90", "77.5", "112"];
    const cutoffTs = 1_700_000_900_000 + 9 * 900_000;
    const baseCtx = createPluginReadonlyContext(makeView(bullCloses, cutoffTs));
    const extendedCtx = createPluginReadonlyContext(
      makeView([...bullCloses, "10", "200"], cutoffTs, {
        closedCount: 11,
        delayedFromIdx: 10,
      }),
    );

    expect(
      macdCrossPlugin.compute(extendedCtx, { fastPeriod: 3, slowPeriod: 7, signalPeriod: 3 }),
    ).toEqual(macdCrossPlugin.compute(baseCtx, { fastPeriod: 3, slowPeriod: 7, signalPeriod: 3 }));
  });
});
