/**
 * Spec tests for @talaria/plugin-bos-choch (BOS / CHoCH structure & signals).
 * Provenance: Ticket 03 (Part 3), spec.md §4 & §6, ADR-0004, ADR-0007.
 * Scale: small | Kind: spec
 */
import { describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord, type PointInTimeView } from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { PLUGIN_BOS_CHOCH_ID, bosChochPlugin } from "../src/index.js";

const BASE_TS = 1_700_000_000_000;
const STEP_MS = 900_000;

function makeBar(
  idx: number,
  open: string,
  high: string,
  low: string,
  close: string,
  tsAvailableOverride?: number,
  isClosed = true,
): BarRecord {
  const tsEvent = BASE_TS + idx * STEP_MS;
  return {
    instrumentId: "binance_usdm:BTC/USDT:USDT",
    timeframe: "15m",
    tsEvent,
    tsAvailable: tsAvailableOverride ?? tsEvent + STEP_MS,
    open: assertDecimalStr(open),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("20"),
    isClosed,
  };
}

function makeView(bars: readonly BarRecord[], cutoffTs?: number): PointInTimeView {
  const lastAvail = bars.length > 0 ? bars[bars.length - 1]!.tsAvailable : BASE_TS;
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
    cutoffTs: cutoffTs ?? lastAvail,
    bars,
    derivatives: [],
  };
}

describe("@talaria/plugin-bos-choch", () => {
  it("exposes valid manifest with signalsSchema and parameter bounds", () => {
    expect(bosChochPlugin.manifest.id).toBe(PLUGIN_BOS_CHOCH_ID);
    expect(bosChochPlugin.manifest.kind).toBe("structure");
    expect(bosChochPlugin.manifest.paramsSchema.confirmBars?.defaultValue).toBe(3);
    expect(bosChochPlugin.manifest.paramsSchema.maxEvents?.defaultValue).toBe(20);
    expect(Object.keys(bosChochPlugin.manifest.signalsSchema ?? {}).sort()).toEqual([
      "bos_bearish",
      "bos_bullish",
      "choch_bearish",
      "choch_bullish",
    ]);
    expect(bosChochPlugin.manifest.signalsSchema?.bos_bullish?.direction).toBe("bullish");
    expect(bosChochPlugin.manifest.signalsSchema?.bos_bearish?.direction).toBe("bearish");
    expect(bosChochPlugin.manifest.signalsSchema?.choch_bullish?.direction).toBe("bullish");
    expect(bosChochPlugin.manifest.signalsSchema?.choch_bearish?.direction).toBe("bearish");
  });

  it("produces BOS and CHoCH overlays, emits signals only on break bar, and respects maxEvents", () => {
    const bars: BarRecord[] = [
      makeBar(0, "100", "102", "96", "101"),
      makeBar(1, "101", "110", "99", "108"), // H1 = 110
      makeBar(2, "108", "108", "95", "97"),
      makeBar(3, "97", "100", "90", "92"),   // L1 = 90
      makeBar(4, "92", "105", "93", "104"),
      makeBar(5, "104", "115", "103", "112"), // Bullish BOS above 110
      makeBar(6, "112", "118", "108", "116"), // quiet bar
      makeBar(7, "116", "125", "110", "112"),
      makeBar(8, "112", "112", "86", "88"),   // Bearish CHoCH below 90
    ];

    // Step 1: On bar 5 (break bar), emits bos_bullish signal and 1 overlay
    const atBreakCtx = createPluginReadonlyContext(makeView(bars.slice(0, 6)));
    const atBreakRes = bosChochPlugin.compute(atBreakCtx, { confirmBars: 1, maxEvents: 20 });
    expect(atBreakRes.overlays).toHaveLength(1);
    expect(atBreakRes.overlays?.[0]?.title).toBe("Bullish BOS (110)");
    expect(atBreakRes.overlays?.[0]?.geometry).toEqual({
      kind: "trendline",
      start: { ts: bars[1]!.tsEvent, price: "110" },
      end: { ts: bars[5]!.tsEvent, price: "110" },
      extendRight: false,
    });
    expect(atBreakRes.signals).toEqual([
      {
        signalName: "bos_bullish",
        tsEvent: bars[5]!.tsEvent,
        price: "112",
        direction: "bullish",
        metadata: {
          structureKind: "trendline",
          structureKey: atBreakRes.overlays![0]!.key,
          breakKind: "bos",
          levelPrice: "110",
        },
      },
    ]);

    // Step 2: On bar 6 (quiet bar), keeps overlay but emits NO signals
    const quietRes = bosChochPlugin.compute(
      createPluginReadonlyContext(makeView(bars.slice(0, 7))),
      { confirmBars: 1, maxEvents: 20 },
    );
    expect(quietRes.overlays).toHaveLength(1);
    expect(quietRes.signals).toEqual([]);

    // Step 3: On bar 8 (CHoCH bar), emits choch_bearish and respects maxEvents=1
    const chochCtx = createPluginReadonlyContext(makeView(bars));
    const fullRes = bosChochPlugin.compute(chochCtx, { confirmBars: 1, maxEvents: 20 });
    expect(fullRes.overlays?.map((o) => o.title)).toEqual([
      "Bullish BOS (110)",
      "Bearish CHoCH (90)",
    ]);
    expect(fullRes.signals).toEqual([
      {
        signalName: "choch_bearish",
        tsEvent: bars[8]!.tsEvent,
        price: "88",
        direction: "bearish",
        metadata: {
          structureKind: "trendline",
          structureKey: fullRes.overlays![1]!.key,
          breakKind: "choch",
          levelPrice: "90",
        },
      },
    ]);

    const cappedRes = bosChochPlugin.compute(chochCtx, { confirmBars: 1, maxEvents: 1 });
    expect(cappedRes.overlays?.map((o) => o.title)).toEqual(["Bearish CHoCH (90)"]);
  });

  it("enforces PIT invariance when future bars or unclosed bars exist past cutoffTs", () => {
    const pastBars: BarRecord[] = [
      makeBar(0, "100", "102", "96", "101"),
      makeBar(1, "101", "110", "99", "108"),
      makeBar(2, "108", "108", "95", "97"),
      makeBar(3, "97", "100", "90", "92"),
      makeBar(4, "92", "105", "93", "104"),
      makeBar(5, "104", "115", "103", "112"),
    ];
    const cutoffTs = pastBars[5]!.tsAvailable;

    const extendedBars: BarRecord[] = [
      ...pastBars,
      makeBar(6, "112", "118", "80", "82", cutoffTs + STEP_MS, true),
      makeBar(6, "112", "118", "80", "82", cutoffTs, false), // unclosed at cutoffTs
    ];

    const pastRes = bosChochPlugin.compute(
      createPluginReadonlyContext(makeView(pastBars, cutoffTs)),
      { confirmBars: 1 },
    );
    const extRes = bosChochPlugin.compute(
      createPluginReadonlyContext(makeView(extendedBars, cutoffTs)),
      { confirmBars: 1 },
    );

    expect(extRes).toEqual(pastRes);
  });

  it("rejects out-of-range params", () => {
    const ctx = createPluginReadonlyContext(makeView([]));
    expect(() => bosChochPlugin.compute(ctx, { confirmBars: 0 })).toThrow(RangeError);
    expect(() => bosChochPlugin.compute(ctx, { maxEvents: 101 })).toThrow(RangeError);
  });
});
