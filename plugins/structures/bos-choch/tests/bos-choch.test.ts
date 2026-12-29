/**
 * Spec tests for @talaria/plugin-bos-choch (BOS / CHoCH structure & signals).
 * Provenance: Ticket 03 (Part 3), spec.md §4 & §6, ADR-0004, ADR-0007.
 * Scale: small | Kind: spec
 */
import { describe, expect, it } from "vitest";
import { assertDecimalStr, subDec, type BarRecord, type PointInTimeView } from "@talaria/types";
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

// ADR-0007: a later close may add evidence, never revise an earlier observation.
describe("BOS follow-through", () => {
  const bars = [
    makeBar(0, "100", "102", "96", "101"),
    makeBar(1, "101", "110", "99", "108"),
    makeBar(2, "108", "108", "95", "97"),
    makeBar(3, "97", "100", "90", "92"),
    makeBar(4, "92", "105", "91", "104"),
    makeBar(5, "104", "115", "103", "112"),
    makeBar(6, "110.5", "113", "109.8", "111"),
    makeBar(7, "111", "111", "106", "109.9"),
    makeBar(8, "109.9", "116", "109", "114"),
    makeBar(9, "114", "115", "110", "111"),
  ];
  function observe(input: BarRecord[], cutoffTs?: number) {
    const ctx = createPluginReadonlyContext(makeView(input, cutoffTs));
    return bosChochPlugin.compute(ctx, { confirmBars: 1, showFollowThrough: true });
  }

  it("shows each close separately without converting a hold or a reclaim into a trade signal", () => {
    const snapshot = observe(bars);
    expect(snapshot.signals).toEqual([]);
    const [line, ...notes] = snapshot.overlays!;
    expect(notes.map((o) => o.geometry)).toEqual([
      { kind: "annotation", anchor: { ts: bars[6]!.tsEvent, price: "109.8" }, text: "1 Hold" },
      { kind: "annotation", anchor: { ts: bars[7]!.tsEvent, price: "106" }, text: "2 Inside" },
      { kind: "annotation", anchor: { ts: bars[8]!.tsEvent, price: "109" }, text: "3 Reclaim" },
    ]);
    expect(notes[0]?.key).toBe(`${line!.key}:follow:1`);
    expect(notes[0]?.title).toContain("body +0.5");
    expect(notes[0]?.title).toContain("progress -1");
    expect(notes[0]?.title).toContain("retest -2 ticks");
  });

  it("distinguishes a close on the level from a directional advance on a bearish BOS", () => {
    const mirror = (price: BarRecord["close"]) => subDec(assertDecimalStr("220"), price);
    const bearish = bars.slice(0, 6).map((bar) => ({
      ...bar, open: mirror(bar.open), high: mirror(bar.low), low: mirror(bar.high), close: mirror(bar.close),
    }));
    const notes = observe([
      ...bearish,
      makeBar(6, "108", "110.2", "106", "107"),
      makeBar(7, "107", "111", "107", "110"),
    ]).overlays!.slice(1);
    expect(notes.map((o) => o.geometry)).toEqual([
      { kind: "annotation", anchor: { ts: bars[6]!.tsEvent, price: "110.2" }, text: "1 Advance" },
      { kind: "annotation", anchor: { ts: bars[7]!.tsEvent, price: "111" }, text: "2 At level" },
    ]);
    expect(notes[0]?.title).toBe("Bearish BOS (110) · 1 Advance · boundary +3 · body +1 · progress +1 · retest -2 ticks");
  });

  it("stops at a missing or open bar and never borrows the next available close", () => {
    const prefix = bars.slice(0, 7);
    const cutoff = bars[6]!.tsAvailable;
    const first = observe(prefix);
    expect(first.overlays).toHaveLength(2);
    expect(observe(bars, cutoff)).toEqual(first);
    expect(observe([...prefix, bars[8]!])).toEqual(first);
    expect(observe([...prefix, { ...bars[7]!, isClosed: false }])).toEqual(first);
    expect(observe(bars).overlays!.slice(0, 2)).toEqual(first.overlays);
  });

  it("sorts unsorted visibleClosedBars before computing breaks, follow-through, and signals", () => {
    const sorted = observe(bars);
    const unsortedBars = [
      bars[7]!,
      bars[2]!,
      bars[9]!,
      bars[0]!,
      bars[5]!,
      bars[8]!,
      bars[1]!,
      bars[6]!,
      bars[4]!,
      bars[3]!,
    ];
    expect(observe(unsortedBars, bars[bars.length - 1]!.tsAvailable)).toEqual(sorted);

    const breakUnsorted = [bars[5]!, bars[1]!, bars[4]!, bars[0]!, bars[3]!, bars[2]!];
    expect(
      bosChochPlugin.compute(createPluginReadonlyContext(makeView(breakUnsorted, bars[5]!.tsAvailable)), {
        confirmBars: 1,
        showFollowThrough: true,
      }),
    ).toEqual(
      bosChochPlugin.compute(createPluginReadonlyContext(makeView(bars.slice(0, 6), bars[5]!.tsAvailable)), {
        confirmBars: 1,
        showFollowThrough: true,
      }),
    );
  });

  it("leaves original signals intact, never annotates CHoCH and defaults to off", () => {
    const reversal = [...bars.slice(0, 8), makeBar(8, "109.9", "112", "86", "88")];
    const ctx = createPluginReadonlyContext(makeView(reversal));
    const original = bosChochPlugin.compute(ctx, { confirmBars: 1 });
    expect(original.overlays?.map((o) => o.title)).toEqual(["Bullish BOS (110)", "Bearish CHoCH (90)"]);
    expect(observe(reversal).signals).toEqual(original.signals);
    const next = [...reversal, makeBar(9, "88", "89", "84", "85")];
    const capped = bosChochPlugin.compute(createPluginReadonlyContext(makeView(next)), {
      confirmBars: 1, showFollowThrough: true, maxEvents: 1,
    });
    expect(capped.overlays?.map((o) => o.title)).toEqual(["Bearish CHoCH (90)"]);
    expect(() => bosChochPlugin.compute(ctx, { showFollowThrough: "false" as unknown as boolean })).toThrow(TypeError);
  });

  // Provenance: Round 2 H01 counterexample | Scale: small | Kind: regression
  it("retains the 10th 1m bar and emits BOS signal on it under useSourceTsAvailable", () => {
    const ohlc: readonly (readonly [string, string, string, string])[] = [
      ["100", "101", "99", "100"],
      ["100", "101", "99", "100"],
      ["100", "101", "99", "100"],
      ["100", "101", "99", "100"],
      ["100", "101", "99", "100"],
      ["101", "110", "99", "108"], // H1 = 110
      ["108", "108", "95", "97"],
      ["97", "100", "90", "92"],   // L1 = 90
      ["92", "105", "93", "104"],
      ["104", "115", "103", "112"], // 10th bar breaks above 110
    ];
    const bars1m: BarRecord[] = ohlc.map(([open, high, low, close], idx) => {
      const tsEvent = idx * 60_000;
      const closeTs = (idx + 1) * 60_000;
      return {
        instrumentId: "binance_usdm:BTC/USDT:USDT",
        timeframe: "1m",
        tsEvent,
        sourceTsAvailable: closeTs + 250,
        tsAvailable: closeTs + 750,
        open: assertDecimalStr(open),
        high: assertDecimalStr(high),
        low: assertDecimalStr(low),
        close: assertDecimalStr(close),
        volume: assertDecimalStr("20"),
        isClosed: true,
      };
    });
    const view: PointInTimeView = {
      instrument: makeView([]).instrument,
      timeframe: "1m",
      cutoffTs: 600_250,
      bars: bars1m,
      derivatives: [],
    };

    const sourceCtx = createPluginReadonlyContext(view, { useSourceTsAvailable: true });
    expect(sourceCtx.bars).toHaveLength(10);
    expect(sourceCtx.bars[9]?.sourceTsAvailable).toBe(600_250);
    expect(sourceCtx.bars[9]?.tsAvailable).toBe(600_750);
    const sourceRes = bosChochPlugin.compute(sourceCtx, { confirmBars: 1, maxEvents: 20 });
    expect(sourceRes.overlays).toHaveLength(1);
    expect(sourceRes.signals).toHaveLength(1);
    expect(sourceRes.signals?.[0]?.signalName).toBe("bos_bullish");
    expect(sourceRes.signals?.[0]?.tsEvent).toBe(540_000);

    const localCtx = createPluginReadonlyContext(view);
    const localRes = bosChochPlugin.compute(localCtx, { confirmBars: 1, maxEvents: 20 });
    expect(localRes.overlays).toEqual([]);
    expect(localRes.signals).toEqual([]);
  });
});
