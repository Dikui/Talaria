/**
 * Contract tests for @talaria/plugin-bos-pullback.
 * Provenance: Ticket 04 (Part 3), spec.md §4 & §6, ADR-0004.
 * Scale: small | Kind: spec
 */
import { describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord, type PointInTimeView } from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { bosPullbackPlugin, PLUGIN_BOS_PULLBACK_ID } from "../src/index.js";

function makeBars(
  candles: readonly [string, string, string, string][],
  options: { readonly closedCount?: number; readonly delayedFromIdx?: number } = {},
): BarRecord[] {
  const closedCount = options.closedCount ?? candles.length;
  return candles.map(([open, high, low, close], idx) => {
    const tsEvent = 1_700_000_000_000 + idx * 900_000;
    const isDelayed = options.delayedFromIdx !== undefined && idx >= options.delayedFromIdx;
    return {
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      tsEvent,
      tsAvailable: isDelayed ? tsEvent + 10_000_000 : tsEvent + 900_000,
      open: assertDecimalStr(open),
      high: assertDecimalStr(high),
      low: assertDecimalStr(low),
      close: assertDecimalStr(close),
      volume: assertDecimalStr("10"),
      isClosed: idx < closedCount,
    };
  });
}

function makeView(
  candles: readonly [string, string, string, string][],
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
    cutoffTs: cutoffTs ?? 1_700_000_900_000 + candles.length * 900_000,
    bars: makeBars(candles, options),
    derivatives: [],
  };
}

describe("@talaria/plugin-bos-pullback", () => {
  it("exposes valid signal manifest with defaults 3/12/0.25 and complete signalsSchema", () => {
    expect(bosPullbackPlugin.manifest.id).toBe(PLUGIN_BOS_PULLBACK_ID);
    expect(bosPullbackPlugin.manifest.kind).toBe("signal");
    expect(bosPullbackPlugin.manifest.paramsSchema.confirmBars).toMatchObject({
      type: "integer",
      defaultValue: 3,
      min: 1,
      max: 50,
    });
    expect(bosPullbackPlugin.manifest.paramsSchema.maxPullbackBars).toMatchObject({
      type: "integer",
      defaultValue: 12,
      min: 1,
      max: 100,
    });
    expect(bosPullbackPlugin.manifest.paramsSchema.tolerancePct).toMatchObject({
      type: "decimal",
      defaultValue: "0.25",
      min: "0",
      max: "5",
    });
    expect(Object.keys(bosPullbackPlugin.manifest.signalsSchema ?? {}).sort()).toEqual([
      "bos_pullback_bearish",
      "bos_pullback_bullish",
    ]);
    expect(bosPullbackPlugin.manifest.signalsSchema?.bos_pullback_bullish?.direction).toBe(
      "bullish",
    );
    expect(bosPullbackPlugin.manifest.signalsSchema?.bos_pullback_bearish?.direction).toBe(
      "bearish",
    );
  });

  it("emits bos_pullback_bullish once on first hold pullback after bullish BOS and skips duplicates/CHoCH", () => {
    const baseBullish: [string, string, string, string][] = [
      ["100", "102", "99", "101"],
      ["101", "110", "100", "105"], // idx 1: swing high 110 (confirmed idx 2)
      ["105", "106", "102", "104"],
      ["104", "114", "103", "112"], // idx 3: bullish BOS above 110
      ["112", "115", "111.5", "114"], // idx 4: stays above upperBand (110.55) -> no signal
    ];

    const noPullbackYet = bosPullbackPlugin.compute(
      createPluginReadonlyContext(makeView(baseBullish)),
      { confirmBars: 1, maxPullbackBars: 4, tolerancePct: assertDecimalStr("0.5") },
    );
    expect(noPullbackYet.signals).toEqual([]);

    // idx 5: pulls back to 110.2 (<= 110.55) and closes 113 (>= 109.45) -> triggers once
    const pullbackCandle: [string, string, string, string] = ["114", "114", "110.2", "113"];
    const bullHit = bosPullbackPlugin.compute(
      createPluginReadonlyContext(makeView([...baseBullish, pullbackCandle])),
      { confirmBars: 1, maxPullbackBars: 4, tolerancePct: assertDecimalStr("0.5") },
    );
    const pivotTs = 1_700_000_000_000 + 1 * 900_000;
    const breakTs = 1_700_000_000_000 + 3 * 900_000;
    expect(bullHit.signals).toEqual([
      {
        signalName: "bos_pullback_bullish",
        tsEvent: 1_700_000_000_000 + 5 * 900_000,
        price: "113",
        direction: "bullish",
        metadata: {
          structureKey: `bos-choch:bos-bullish:binance_usdm:BTC/USDT:USDT:15m:${pivotTs}:${breakTs}`,
          levelPrice: "110",
          breakTs: String(breakTs),
          breakKind: "bos",
        },
      },
    ]);

    // idx 6: second pullback on same BOS must NOT re-emit
    const duplicatePullback = bosPullbackPlugin.compute(
      createPluginReadonlyContext(
        makeView([...baseBullish, pullbackCandle, ["113", "113", "110.1", "112"]]),
      ),
      { confirmBars: 1, maxPullbackBars: 4, tolerancePct: assertDecimalStr("0.5") },
    );
    expect(duplicatePullback.signals).toEqual([]);

    // Beyond maxPullbackBars (1 < distance=2) -> no signal
    const expiredWindow = bosPullbackPlugin.compute(
      createPluginReadonlyContext(makeView([...baseBullish, pullbackCandle])),
      { confirmBars: 1, maxPullbackBars: 1, tolerancePct: assertDecimalStr("0.5") },
    );
    expect(expiredWindow.signals).toEqual([]);

    // Failed hold (close=109 < lowerBand=109.45) -> no signal
    const failedHold = bosPullbackPlugin.compute(
      createPluginReadonlyContext(makeView([...baseBullish, ["114", "114", "108", "109"]])),
      { confirmBars: 1, maxPullbackBars: 4, tolerancePct: assertDecimalStr("0.5") },
    );
    expect(failedHold.signals).toEqual([]);

    // CHoCH reversal must not trigger BOS pullback
    const chochSequence: [string, string, string, string][] = [
      ["100", "102", "99", "101"],
      ["101", "110", "100", "105"],
      ["105", "106", "102", "104"],
      ["104", "114", "103", "112"], // bullish BOS
      ["112", "113", "100", "105"], // swing low 100 (confirmed idx 5)
      ["105", "108", "102", "106"],
      ["106", "107", "98", "99"], // bearish CHoCH below 100
      ["99", "100", "97", "98"], // pullback to 100 after CHoCH -> ignored
    ];
    const chochRes = bosPullbackPlugin.compute(
      createPluginReadonlyContext(makeView(chochSequence)),
      { confirmBars: 1, maxPullbackBars: 4, tolerancePct: assertDecimalStr("0.5") },
    );
    expect(chochRes.signals).toEqual([]);
  });

  it("emits bos_pullback_bearish on bearish BOS retest hold", () => {
    const bearCandles: [string, string, string, string][] = [
      ["100", "102", "99", "100"],
      ["100", "101", "90", "95"], // idx 1: swing low 90 (confirmed idx 2)
      ["95", "98", "94", "96"],
      ["96", "97", "86", "88"], // idx 3: bearish BOS below 90
      ["88", "90.2", "85", "87"], // idx 4: high 90.2 >= 89.55, close 87 <= 90.45
    ];
    const res = bosPullbackPlugin.compute(
      createPluginReadonlyContext(makeView(bearCandles)),
      { confirmBars: 1, maxPullbackBars: 4, tolerancePct: assertDecimalStr("0.5") },
    );
    const pivotTs = 1_700_000_000_000 + 1 * 900_000;
    const breakTs = 1_700_000_000_000 + 3 * 900_000;
    expect(res.signals).toEqual([
      {
        signalName: "bos_pullback_bearish",
        tsEvent: 1_700_000_000_000 + 4 * 900_000,
        price: "87",
        direction: "bearish",
        metadata: {
          structureKey: `bos-choch:bos-bearish:binance_usdm:BTC/USDT:USDT:15m:${pivotTs}:${breakTs}`,
          levelPrice: "90",
          breakTs: String(breakTs),
          breakKind: "bos",
        },
      },
    ]);
  });

  it("rejects out-of-range parameters", () => {
    const ctx = createPluginReadonlyContext(makeView([["100", "102", "99", "101"]]));
    expect(() => bosPullbackPlugin.validateParams?.({ confirmBars: 0 })).toThrow(RangeError);
    expect(() => bosPullbackPlugin.validateParams?.({ confirmBars: 51 })).toThrow(RangeError);
    expect(() => bosPullbackPlugin.validateParams?.({ maxPullbackBars: 0 })).toThrow(RangeError);
    expect(() => bosPullbackPlugin.validateParams?.({ maxPullbackBars: 101 })).toThrow(RangeError);
    expect(() =>
      bosPullbackPlugin.compute(ctx, { tolerancePct: assertDecimalStr("-0.1") }),
    ).toThrow(RangeError);
    expect(() =>
      bosPullbackPlugin.compute(ctx, { tolerancePct: assertDecimalStr("5.1") }),
    ).toThrow(RangeError);
  });

  it("maintains strict point-in-time lookahead invariance when future or unclosed bars are appended", () => {
    const candles: [string, string, string, string][] = [
      ["100", "102", "99", "101"],
      ["101", "110", "100", "105"],
      ["105", "106", "102", "104"],
      ["104", "114", "103", "112"],
      ["112", "115", "111.5", "114"],
      ["114", "114", "110.2", "113"],
    ];
    const cutoffTs = 1_700_000_900_000 + 5 * 900_000;
    const baseCtx = createPluginReadonlyContext(makeView(candles, cutoffTs));
    const extendedCtx = createPluginReadonlyContext(
      makeView([...candles, ["113", "120", "100", "102"], ["102", "105", "95", "96"]], cutoffTs, {
        closedCount: 7,
        delayedFromIdx: 6,
      }),
    );

    expect(
      bosPullbackPlugin.compute(extendedCtx, {
        confirmBars: 1,
        maxPullbackBars: 4,
        tolerancePct: assertDecimalStr("0.5"),
      }),
    ).toEqual(
      bosPullbackPlugin.compute(baseCtx, {
        confirmBars: 1,
        maxPullbackBars: 4,
        tolerancePct: assertDecimalStr("0.5"),
      }),
    );
  });
});
