/**
 * Contract tests for @talaria/plugin-sdk isomorphic plugin contracts and readonly context builder.
 * Provenance: Ticket 01, docs/architecture.md §4.2, ADR-0004.
 * Scale: small | Kind: spec
 */
import { describe, expect, it } from "vitest";
import { assertDecimalStr, type PointInTimeView } from "@talaria/types";
import {
  createPluginReadonlyContext,
  type ChartOverlayPrimitive,
  type PluginComputedResult,
  type TalariaPlugin,
} from "../src/index.js";

function makeView(): PointInTimeView {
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
    cutoffTs: 1_700_000_900_000,
    bars: [
      {
        instrumentId: "binance_usdm:BTC/USDT:USDT",
        timeframe: "15m",
        tsEvent: 1_700_000_000_000,
        tsAvailable: 1_700_000_900_000,
        open: assertDecimalStr("50000"),
        high: assertDecimalStr("50100"),
        low: assertDecimalStr("49900"),
        close: assertDecimalStr("50050"),
        volume: assertDecimalStr("100"),
        isClosed: true,
      },
      {
        instrumentId: "binance_usdm:BTC/USDT:USDT",
        timeframe: "15m",
        tsEvent: 1_700_000_900_000,
        tsAvailable: 1_700_001_000_000, // after cutoffTs — must not leak
        open: assertDecimalStr("50050"),
        high: assertDecimalStr("50200"),
        low: assertDecimalStr("50000"),
        close: assertDecimalStr("50150"),
        volume: assertDecimalStr("10"),
        isClosed: true,
      },
      {
        instrumentId: "binance_usdm:BTC/USDT:USDT",
        timeframe: "15m",
        tsEvent: 1_700_000_900_000,
        tsAvailable: 1_700_000_900_000, // unclosed bar — must not leak
        open: assertDecimalStr("50050"),
        high: assertDecimalStr("50060"),
        low: assertDecimalStr("50040"),
        close: assertDecimalStr("50055"),
        volume: assertDecimalStr("2"),
        isClosed: false,
      },
    ],
    derivatives: [
      {
        instrumentId: "binance_usdm:BTC/USDT:USDT",
        kind: "funding_rate",
        tsEvent: 1_700_000_000_000,
        tsAvailable: 1_700_000_500_000,
        value: assertDecimalStr("0.0001"),
      },
      {
        instrumentId: "binance_usdm:BTC/USDT:USDT",
        kind: "funding_rate",
        tsEvent: 1_700_000_900_000,
        tsAvailable: 1_700_001_200_000, // after cutoffTs — must not leak
        value: assertDecimalStr("0.0002"),
      },
    ],
  };
}

describe("@talaria/plugin-sdk contracts", () => {
  it("createPluginReadonlyContext enforces PIT cutoff, excludes unclosed bars, and freezes outputs", () => {
    const ctx = createPluginReadonlyContext(makeView());

    expect(ctx.cutoffTs).toBe(1_700_000_900_000);
    expect(ctx.bars).toHaveLength(1);
    expect(ctx.bars[0]?.close).toBe("50050");
    expect(ctx.getDerivatives("funding_rate")).toHaveLength(1);
    expect(ctx.getDerivatives("funding_rate")[0]?.value).toBe("0.0001");
    expect(ctx.alignDerivativesToBars("funding_rate").map((d) => d?.value ?? null)).toEqual(["0.0001"]);
    expect(ctx.getAlignedDerivative("funding_rate", 1_700_000_900_000)?.value).toBe("0.0001");
    expect(Object.isFrozen(ctx.bars)).toBe(true);
    expect(Object.isFrozen(ctx.bars[0])).toBe(true);
  });

  it("createPluginReadonlyContext selects the latest visible bitemporal revision at or before cutoffTs", () => {
    const base = makeView();
    const ctx = createPluginReadonlyContext({
      ...base,
      derivatives: [
        ...base.derivatives,
        {
          instrumentId: "binance_usdm:BTC/USDT:USDT",
          kind: "funding_rate",
          tsEvent: 1_700_000_000_000,
          tsAvailable: 1_700_000_700_000,
          value: assertDecimalStr("0.00015"),
          revision: 2,
        },
      ],
    });

    const funding = ctx.getDerivatives("funding_rate");
    expect(funding).toHaveLength(1);
    expect(funding[0]?.value).toBe("0.00015");
    expect(funding[0]?.revision).toBe(2);
  });

  it("supports isomorphic TalariaPlugin compute and describeChartOverlays contracts", () => {
    const samplePlugin: TalariaPlugin<{ readonly period: number }, PluginComputedResult> = {
      manifest: {
        id: "structure.sample-high",
        version: "0.1.0",
        kind: "structure",
        displayName: "Sample High",
        paramsSchema: {
          period: {
            type: "integer",
            label: "Lookback Period",
            defaultValue: 1,
            min: 1,
            max: 100,
          },
        },
      },
      compute(ctx) {
        const lastBar = ctx.bars[ctx.bars.length - 1];
        if (!lastBar) return { overlays: [] };
        const overlay: ChartOverlayPrimitive = {
          key: `high-${lastBar.tsEvent}`,
          kind: "key_level",
          title: "Last Closed High",
          geometry: {
            kind: "key_level",
            price: lastBar.high,
            startTs: lastBar.tsEvent,
          },
        };
        return { overlays: [overlay] };
      },
      describeChartOverlays(output) {
        return output.overlays ?? [];
      },
    };

    const ctx = createPluginReadonlyContext(makeView());
    const result = samplePlugin.compute(ctx, { period: 1 });
    const overlays = samplePlugin.describeChartOverlays?.(result) ?? [];

    expect(overlays).toHaveLength(1);
    expect(overlays[0]?.kind).toBe("key_level");
    expect(overlays[0]?.geometry.kind === "key_level" && overlays[0].geometry.price).toBe("50100");
  });
});
