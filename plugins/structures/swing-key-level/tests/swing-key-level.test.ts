/**
 * Contract tests for @talaria/plugin-swing-key-level.
 * Provenance: Ticket 03, docs/architecture.md §4.2, ADR-0004.
 * Scale: small | Kind: spec
 */
import { describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord, type PointInTimeView } from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { PLUGIN_SWING_KEY_LEVEL_ID, swingKeyLevelPlugin } from "../src/index.js";

function makeBars(hl: readonly [string, string][]): BarRecord[] {
  return hl.map(([high, low], idx) => ({
    instrumentId: "binance_usdm:BTC/USDT:USDT",
    timeframe: "15m",
    tsEvent: 1_700_000_000_000 + idx * 900_000,
    tsAvailable: 1_700_000_900_000 + idx * 900_000,
    open: assertDecimalStr(low),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(high),
    volume: assertDecimalStr("10"),
    isClosed: true,
  }));
}

function makeView(hl: readonly [string, string][]): PointInTimeView {
  const bars = makeBars(hl);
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
    cutoffTs: 1_700_000_900_000 + hl.length * 900_000,
    bars,
    derivatives: [],
  };
}

describe("@talaria/plugin-swing-key-level", () => {
  it("exposes valid manifest with default confirmBars 3 and maxLevels 12", () => {
    expect(swingKeyLevelPlugin.manifest.id).toBe(PLUGIN_SWING_KEY_LEVEL_ID);
    expect(swingKeyLevelPlugin.manifest.kind).toBe("structure");
    expect(swingKeyLevelPlugin.manifest.paramsSchema.confirmBars?.defaultValue).toBe(3);
    expect(swingKeyLevelPlugin.manifest.paramsSchema.maxLevels?.defaultValue).toBe(12);
  });

  it("enforces lookahead-free pivot confirmation delay until i + confirmBars < bars.length", () => {
    // Peak at idx 2 (high=120) with confirmBars=2 requires bars[3] and bars[4] to exist (length >= 5)
    const beforeConfirm = makeView([
      ["100", "90"],
      ["110", "95"],
      ["120", "105"],
      ["112", "100"],
    ]);
    const beforeCtx = createPluginReadonlyContext(beforeConfirm);
    const beforeRes = swingKeyLevelPlugin.compute(beforeCtx, { confirmBars: 2 });
    expect(swingKeyLevelPlugin.describeChartOverlays?.(beforeRes)).toEqual([]);

    // Now add confirmation bar idx 4
    const afterConfirm = makeView([
      ["100", "90"],
      ["110", "95"],
      ["120", "105"],
      ["112", "100"],
      ["108", "98"],
    ]);
    const afterCtx = createPluginReadonlyContext(afterConfirm);
    const afterRes = swingKeyLevelPlugin.compute(afterCtx, { confirmBars: 2 });
    const overlays = swingKeyLevelPlugin.describeChartOverlays?.(afterRes) ?? [];

    expect(overlays).toHaveLength(1);
    expect(overlays[0]?.kind).toBe("key_level");
    expect(overlays[0]?.geometry).toEqual({
      kind: "key_level",
      price: "120",
      startTs: 1_700_000_000_000 + 2 * 900_000,
    });

    // Adding more bars later preserves the exact deterministic key for the confirmed pivot
    const laterView = makeView([
      ["100", "90"],
      ["110", "95"],
      ["120", "105"],
      ["112", "100"],
      ["108", "98"],
      ["109", "99"],
    ]);
    const laterRes = swingKeyLevelPlugin.compute(createPluginReadonlyContext(laterView), {
      confirmBars: 2,
    });
    expect(laterRes.overlays?.[0]?.key).toBe(overlays[0]?.key);
  });

  it("detects both swing highs and swing lows and caps results to maxLevels", () => {
    // confirmBars=1:
    // idx 1: high 120 (100 < 120 > 110) -> swing high
    // idx 3: low 70 (85 > 70 < 80) -> swing low
    // idx 5: high 130 (115 < 130 > 105) -> swing high
    const view = makeView([
      ["100", "90"],
      ["120", "95"],
      ["110", "85"],
      ["95", "70"],
      ["115", "80"],
      ["130", "95"],
      ["105", "90"],
    ]);
    const ctx = createPluginReadonlyContext(view);
    const allRes = swingKeyLevelPlugin.compute(ctx, { confirmBars: 1, maxLevels: 12 });
    expect(allRes.overlays).toHaveLength(3);
    expect(allRes.overlays?.map((o) => o.geometry.kind === "key_level" && o.geometry.price)).toEqual([
      "120",
      "70",
      "130",
    ]);

    const cappedRes = swingKeyLevelPlugin.compute(ctx, { confirmBars: 1, maxLevels: 2 });
    expect(cappedRes.overlays).toHaveLength(2);
    expect(
      cappedRes.overlays?.map((o) => o.geometry.kind === "key_level" && o.geometry.price),
    ).toEqual(["70", "130"]);
  });
});
