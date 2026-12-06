/**
 * Contract tests for @talaria/plugin-structure-touch.
 * Provenance: Ticket 03, docs/architecture.md §4.2, ADR-0004.
 * Scale: small | Kind: spec
 */
import { describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord, type PointInTimeView } from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { PLUGIN_STRUCTURE_TOUCH_ID, structureTouchPlugin } from "../src/index.js";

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

function makeView(candles: readonly [string, string, string, string][]): PointInTimeView {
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
    cutoffTs: 1_700_000_900_000 + candles.length * 900_000,
    bars: makeBars(candles),
    derivatives: [],
  };
}

describe("@talaria/plugin-structure-touch", () => {
  it("exposes valid signal manifest with confirmBars and tolerancePct params", () => {
    expect(structureTouchPlugin.manifest.id).toBe(PLUGIN_STRUCTURE_TOUCH_ID);
    expect(structureTouchPlugin.manifest.kind).toBe("signal");
    expect(structureTouchPlugin.manifest.paramsSchema.confirmBars?.defaultValue).toBe(3);
    expect(structureTouchPlugin.manifest.paramsSchema.tolerancePct?.defaultValue).toBe("0.05");
  });

  // Provenance: Ticket 01 (Part 3), spec.md §3.1 | Scale: small | Kind: spec
  it("declares all 8 signals in manifest.signalsSchema with accurate directions", () => {
    const schema = structureTouchPlugin.manifest.signalsSchema;
    expect(schema).toBeDefined();
    expect(Object.keys(schema!).sort()).toEqual([
      "fvg_break_bearish",
      "fvg_break_bullish",
      "fvg_touch_bearish",
      "fvg_touch_bullish",
      "structure_break_down",
      "structure_break_up",
      "structure_touch_resistance",
      "structure_touch_support",
    ]);
    expect(schema!.structure_break_up?.direction).toBe("bullish");
    expect(schema!.structure_touch_resistance?.direction).toBe("bearish");
    expect(schema!.structure_break_down?.direction).toBe("bearish");
    expect(schema!.structure_touch_support?.direction).toBe("bullish");
    expect(schema!.fvg_break_bearish?.direction).toBe("bearish");
    expect(schema!.fvg_touch_bullish?.direction).toBe("bullish");
    expect(schema!.fvg_break_bullish?.direction).toBe("bullish");
    expect(schema!.fvg_touch_bearish?.direction).toBe("bearish");
    for (const spec of Object.values(schema!)) {
      expect(spec.label.trim().length).toBeGreaterThan(0);
    }
  });

  it("emits bearish touch signal on resistance test and bullish break signal on breakout", () => {
    // confirmBars=1:
    // idx 1 is swing high at 120 (confirmed by idx 2 before lastBar idx 3)
    // Case A: idx 3 tests 120 (high=120, close=115) -> bearish resistance touch
    const touchView = makeView([
      ["98", "100", "95", "99"],
      ["99", "120", "98", "110"],
      ["110", "112", "105", "108"],
      ["108", "120", "107", "115"],
    ]);
    const touchRes = structureTouchPlugin.compute(createPluginReadonlyContext(touchView), {
      confirmBars: 1,
      tolerancePct: assertDecimalStr("0"),
    });
    expect(touchRes.signals).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          signalName: "structure_touch_resistance",
          direction: "bearish",
          price: "115",
        }),
      ]),
    );

    // Case B: idx 3 closes above 120 (close=125) -> bullish breakout
    const breakView = makeView([
      ["98", "100", "95", "99"],
      ["99", "120", "98", "110"],
      ["110", "112", "105", "108"],
      ["108", "126", "107", "125"],
    ]);
    const breakRes = structureTouchPlugin.compute(createPluginReadonlyContext(breakView), {
      confirmBars: 1,
      tolerancePct: assertDecimalStr("0"),
    });
    expect(breakRes.signals).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          signalName: "structure_break_up",
          direction: "bullish",
          price: "125",
        }),
      ]),
    );
  });

  it("emits bullish touch signal when latest bar dips into an unfilled bullish FVG", () => {
    // Bullish FVG [100, 105] formed by bars 0..2, bar 3 dips to 103 and closes 108
    const fvgTouchView = makeView([
      ["98", "100", "95", "99"],
      ["99", "108", "99", "107"],
      ["107", "112", "105", "110"],
      ["110", "111", "103", "108"],
    ]);
    const res = structureTouchPlugin.compute(createPluginReadonlyContext(fvgTouchView), {
      confirmBars: 3,
      tolerancePct: assertDecimalStr("0"),
    });
    expect(res.signals).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          signalName: "fvg_touch_bullish",
          direction: "bullish",
          price: "108",
        }),
      ]),
    );
  });
});
