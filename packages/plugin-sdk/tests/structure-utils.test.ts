/**
 * Spec tests for @talaria/plugin-sdk shared swing pivot and market structure break helpers.
 * Provenance: Ticket 03 (Part 3), spec.md §4 & §6, ADR-0004.
 * Scale: small | Kind: spec
 */
import { describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord } from "@talaria/types";
import {
  detectMarketStructureBreaks,
  findConfirmedSwingPivots,
} from "../src/index.js";

const BASE_TS = 1_700_000_000_000;
const STEP_MS = 900_000;

function makeBar(
  idx: number,
  open: string,
  high: string,
  low: string,
  close: string,
  isClosed = true,
): BarRecord {
  const tsEvent = BASE_TS + idx * STEP_MS;
  return {
    instrumentId: "BTC-USDT-PERP",
    timeframe: "15m",
    tsEvent,
    tsAvailable: tsEvent + STEP_MS,
    open: assertDecimalStr(open),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("100"),
    isClosed,
  };
}

describe("@talaria/plugin-sdk structure-utils", () => {
  it("findConfirmedSwingPivots requires confirmBars closed bars on both sides and records confirmTs", () => {
    const bars: BarRecord[] = [
      makeBar(0, "100", "105", "98", "102"),
      makeBar(1, "102", "110", "100", "108"),
      makeBar(2, "108", "120", "106", "115"), // swing high candidate (high=120)
      makeBar(3, "115", "116", "104", "106"),
      // Before bar 4 closes, pivot at bar 2 is NOT confirmed for confirmBars=2
      makeBar(4, "106", "112", "102", "108", false),
    ];

    expect(findConfirmedSwingPivots(bars, 2)).toEqual([]);

    // Close bar 4 -> now bar 2 swing high is confirmed at bar 4's tsEvent
    const closedBars: BarRecord[] = [
      ...bars.slice(0, 4),
      makeBar(4, "106", "112", "102", "108", true),
    ];

    expect(findConfirmedSwingPivots(closedBars, 2)).toEqual([
      {
        kind: "high",
        price: "120",
        tsEvent: closedBars[2]!.tsEvent,
        confirmTs: closedBars[4]!.tsEvent,
        pivotIndex: 2,
        confirmIndex: 4,
      },
    ]);
  });

  it("findConfirmedSwingPivots detects both swing highs and swing lows in chronological order", () => {
    // confirmBars = 1:
    // idx 1: high=120 (100 < 120 > 110) -> confirmed at idx 2
    // idx 3: low=70 (85 > 70 < 80) -> confirmed at idx 4
    const bars: BarRecord[] = [
      makeBar(0, "95", "100", "90", "98"),
      makeBar(1, "98", "120", "95", "112"),
      makeBar(2, "112", "110", "85", "88"),
      makeBar(3, "88", "95", "70", "75"),
      makeBar(4, "75", "105", "80", "102"),
    ];

    expect(findConfirmedSwingPivots(bars, 1)).toEqual([
      {
        kind: "high",
        price: "120",
        tsEvent: bars[1]!.tsEvent,
        confirmTs: bars[2]!.tsEvent,
        pivotIndex: 1,
        confirmIndex: 2,
      },
      {
        kind: "low",
        price: "70",
        tsEvent: bars[3]!.tsEvent,
        confirmTs: bars[4]!.tsEvent,
        pivotIndex: 3,
        confirmIndex: 4,
      },
    ]);
  });

  it("detectMarketStructureBreaks classifies initial break as BOS, continuation as BOS, reversal as CHoCH, and breaks each pivot at most once", () => {
    // confirmBars = 1
    const bars: BarRecord[] = [
      makeBar(0, "100", "102", "96", "101"),
      makeBar(1, "101", "110", "99", "108"), // H1 = 110 (confirmed at 2)
      makeBar(2, "108", "108", "95", "97"),
      makeBar(3, "97", "100", "90", "92"),   // L1 = 90 (confirmed at 4)
      makeBar(4, "92", "105", "93", "104"),
      makeBar(5, "104", "115", "103", "112"), // closes 112 > H1(110) -> Bullish BOS (neutral -> bullish)
      makeBar(6, "112", "118", "108", "116"), // H1 already broken -> NO duplicate BOS!
      makeBar(7, "116", "122", "110", "120"), // H2 = 122 (confirmed at 8)
      makeBar(8, "120", "119", "111", "110"),
      makeBar(9, "110", "126", "112", "125"), // closes 125 > H2(122) -> Bullish BOS (bullish -> bullish)
      makeBar(10, "125", "125", "86", "88"),  // closes 88 < L1(90) -> Bearish CHoCH (bullish -> bearish)
      makeBar(11, "88", "94", "84", "92"),    // L2 = 84 (confirmed at 12)
      makeBar(12, "92", "95", "87", "89"),
      makeBar(13, "89", "90", "80", "81"),    // closes 81 < L2(84) -> Bearish BOS (bearish -> bearish)
      makeBar(14, "81", "128", "80", "127"),  // H2 was already broken; only unbroken pivot is... wait H2 broken, no new high after idx 7! Let's add H3 first!
    ];

    // Add H3=95 at idx 12 (89/90, 92/95, 89/90 -> H3=95 confirmed at idx 13!)
    // At idx 13 high=90 < 95, at idx 11 high=94 < 95 => idx 12 is H3=95 confirmed at idx 13!
    // So at idx 14, closes 127 > H3(95) -> Bullish CHoCH (bearish -> bullish)!
    const breaks = detectMarketStructureBreaks(bars, 1);

    expect(breaks).toEqual([
      {
        breakKind: "bos",
        direction: "bullish",
        priorTrend: "neutral",
        nextTrend: "bullish",
        levelPrice: "110",
        pivotTs: bars[1]!.tsEvent,
        confirmTs: bars[2]!.tsEvent,
        breakTs: bars[5]!.tsEvent,
        breakClose: "112",
        breakBarIndex: 5,
      },
      {
        breakKind: "bos",
        direction: "bullish",
        priorTrend: "bullish",
        nextTrend: "bullish",
        levelPrice: "122",
        pivotTs: bars[7]!.tsEvent,
        confirmTs: bars[8]!.tsEvent,
        breakTs: bars[9]!.tsEvent,
        breakClose: "125",
        breakBarIndex: 9,
      },
      {
        breakKind: "choch",
        direction: "bearish",
        priorTrend: "bullish",
        nextTrend: "bearish",
        levelPrice: "90",
        pivotTs: bars[3]!.tsEvent,
        confirmTs: bars[4]!.tsEvent,
        breakTs: bars[10]!.tsEvent,
        breakClose: "88",
        breakBarIndex: 10,
      },
      {
        breakKind: "bos",
        direction: "bearish",
        priorTrend: "bearish",
        nextTrend: "bearish",
        levelPrice: "84",
        pivotTs: bars[11]!.tsEvent,
        confirmTs: bars[12]!.tsEvent,
        breakTs: bars[13]!.tsEvent,
        breakClose: "81",
        breakBarIndex: 13,
      },
      {
        breakKind: "choch",
        direction: "bullish",
        priorTrend: "bearish",
        nextTrend: "bullish",
        levelPrice: "95",
        pivotTs: bars[12]!.tsEvent,
        confirmTs: bars[13]!.tsEvent,
        breakTs: bars[14]!.tsEvent,
        breakClose: "127",
        breakBarIndex: 14,
      },
    ]);

    // Prefix invariance (anti-lookahead / zero repainting)
    for (let k = 1; k <= bars.length; k += 1) {
      const prefixBreaks = detectMarketStructureBreaks(bars.slice(0, k), 1);
      expect(prefixBreaks).toEqual(breaks.filter((b) => b.breakBarIndex < k));
    }
  });

  it("rejects invalid confirmBars", () => {
    expect(() => findConfirmedSwingPivots([], 0)).toThrow(RangeError);
    expect(() => detectMarketStructureBreaks([], 0)).toThrow(RangeError);
    expect(() => findConfirmedSwingPivots([], 1.5)).toThrow(RangeError);
  });
});
