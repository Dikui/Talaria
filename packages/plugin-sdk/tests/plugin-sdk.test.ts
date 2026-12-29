/**
 * Contract tests for @talaria/plugin-sdk isomorphic plugin contracts and readonly context builder.
 * Provenance: Ticket 01, docs/architecture.md §4.2, ADR-0004.
 * Scale: small | Kind: spec
 */
import { describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type PointInTimeView,
} from "@talaria/types";
import {
  createPluginReadonlyContext,
  getContextRecordAvailableTs,
  isBarVisibleInContext,
  isDerivativeVisibleInContext,
  type ChartOverlayPrimitive,
  type PluginComputedResult,
  type PluginSignalSpec,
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
    expect(ctx.getDerivativesInBarWindows("funding_rate").map((w) => w.map((d) => d.value))).toEqual([
      ["0.0001"],
    ]);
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

  // Provenance: Ticket 01 (Part 3), spec.md §3.1 | Scale: small | Kind: spec
  it("accepts optional signalsSchema on PluginManifest", () => {
    const signalSpec: PluginSignalSpec = {
      label: "Bullish Cross",
      direction: "bullish",
      description: "Fast crosses above slow.",
    };
    const plugin: TalariaPlugin<Record<string, unknown>, PluginComputedResult> = {
      manifest: {
        id: "signal.test-schema",
        version: "0.1.0",
        kind: "signal",
        displayName: "Test Schema Signal",
        paramsSchema: {},
        signalsSchema: {
          bullish_cross: signalSpec,
        },
      },
      compute() {
        return { signals: [] };
      },
    };
    expect(plugin.manifest.signalsSchema?.bullish_cross?.direction).toBe("bullish");
  });

  // Provenance: Ticket 01 (Part 3), spec.md §3.2 | Scale: small | Kind: spec
  it("getTimeframeBars returns primary bars, frozen empty array when missing, and strictly filters extraTimeframeBars against look-ahead", () => {
    const base = makeView();
    // 1_700_006_400_000 is aligned to 4h UTC boundary: 1700006400000 % 14400000 === 0
    const h4Start = 1_700_006_400_000;
    const h4SecondStart = h4Start + 14_400_000;
    // Cutoff is 1h15m after h4SecondStart: first 4h bar is closed, second 4h bar is STILL in progress!
    const cutoffTs = h4SecondStart + 4_500_000;

    const mtfView: PointInTimeView = {
      ...base,
      cutoffTs,
      bars: [
        {
          instrumentId: base.instrument.instrumentId,
          timeframe: "15m",
          tsEvent: cutoffTs - 900_000,
          tsAvailable: cutoffTs,
          open: assertDecimalStr("50000"),
          high: assertDecimalStr("50100"),
          low: assertDecimalStr("49900"),
          close: assertDecimalStr("50050"),
          volume: assertDecimalStr("10"),
          isClosed: true,
        },
      ],
      extraTimeframeBars: {
        "4h": [
          // Newer revision out of order, should win and sort ascending
          {
            instrumentId: base.instrument.instrumentId,
            timeframe: "4h",
            tsEvent: h4Start,
            tsAvailable: h4Start + 14_400_500,
            open: assertDecimalStr("49500"),
            high: assertDecimalStr("50200"),
            low: assertDecimalStr("49400"),
            close: assertDecimalStr("50100"),
            volume: assertDecimalStr("400"),
            isClosed: true,
            revision: 2,
          },
          {
            instrumentId: base.instrument.instrumentId,
            timeframe: "4h",
            tsEvent: h4Start,
            tsAvailable: h4Start + 14_400_000,
            open: assertDecimalStr("49500"),
            high: assertDecimalStr("50100"),
            low: assertDecimalStr("49400"),
            close: assertDecimalStr("50000"),
            volume: assertDecimalStr("390"),
            isClosed: true,
            revision: 1,
          },
          // In-progress 4h bar (closes at h4SecondStart + 14_400_000 > cutoffTs) — MUST NOT LEAK even if marked closed
          {
            instrumentId: base.instrument.instrumentId,
            timeframe: "4h",
            tsEvent: h4SecondStart,
            tsAvailable: cutoffTs,
            open: assertDecimalStr("50100"),
            high: assertDecimalStr("50900"),
            low: assertDecimalStr("50050"),
            close: assertDecimalStr("50800"),
            volume: assertDecimalStr("999"),
            isClosed: true,
          },
          // Unclosed bar
          {
            instrumentId: base.instrument.instrumentId,
            timeframe: "4h",
            tsEvent: h4Start - 14_400_000,
            tsAvailable: h4Start,
            open: assertDecimalStr("49000"),
            high: assertDecimalStr("49500"),
            low: assertDecimalStr("48900"),
            close: assertDecimalStr("49400"),
            volume: assertDecimalStr("100"),
            isClosed: false,
          },
          // Future tsAvailable > cutoffTs
          {
            instrumentId: base.instrument.instrumentId,
            timeframe: "4h",
            tsEvent: h4Start - 28_800_000,
            tsAvailable: cutoffTs + 1,
            open: assertDecimalStr("48000"),
            high: assertDecimalStr("48500"),
            low: assertDecimalStr("47900"),
            close: assertDecimalStr("48400"),
            volume: assertDecimalStr("100"),
            isClosed: true,
          },
        ],
      },
    };

    const ctx = createPluginReadonlyContext(mtfView);
    expect(ctx.getTimeframeBars("15m")).toBe(ctx.bars);

    const h4Bars = ctx.getTimeframeBars("4h");
    expect(h4Bars).toHaveLength(1);
    expect(h4Bars[0]?.tsEvent).toBe(h4Start);
    expect(h4Bars[0]?.close).toBe("50100");
    expect(h4Bars[0]?.revision).toBe(2);
    expect(Object.isFrozen(h4Bars)).toBe(true);
    expect(Object.isFrozen(h4Bars[0])).toBe(true);

    const missingBars = ctx.getTimeframeBars("1d");
    expect(missingBars).toEqual([]);
    expect(Object.isFrozen(missingBars)).toBe(true);

    // Also verifies resolveDataRequirements & extraTimeframes contract on TalariaPlugin
    const mtfPlugin: TalariaPlugin<{ readonly htf: "4h" | "1d" }, PluginComputedResult> = {
      manifest: {
        id: "indicator.mtf-test",
        version: "0.1.0",
        kind: "indicator",
        displayName: "MTF Test",
        paramsSchema: {
          htf: { type: "enum", label: "HTF", defaultValue: "4h", options: ["4h", "1d"] },
        },
        dataRequirements: { extraTimeframes: ["4h"] },
      },
      resolveDataRequirements(params) {
        return { extraTimeframes: [params.htf] };
      },
      compute(c) {
        return {
          series: {
            htfClose: c.getTimeframeBars("4h").map((b) => ({ tsEvent: b.tsEvent, value: b.close })),
          },
        };
      },
    };
    expect(mtfPlugin.resolveDataRequirements?.({ htf: "1d" }, "15m").extraTimeframes).toEqual(["1d"]);
  });

  it("createPluginReadonlyContext supports useSourceTsAvailable for Hub-received records while keeping default on local tsAvailable", () => {
    const view: PointInTimeView = {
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
      timeframe: "1m",
      cutoffTs: 60_100,
      bars: [
        {
          instrumentId: "binance_usdm:BTC/USDT:USDT",
          timeframe: "1m",
          tsEvent: 0,
          tsAvailable: 60_600,
          sourceTsAvailable: 60_100,
          open: assertDecimalStr("50000"),
          high: assertDecimalStr("50100"),
          low: assertDecimalStr("49900"),
          close: assertDecimalStr("50050"),
          volume: assertDecimalStr("10"),
          isClosed: true,
          revision: 1,
        },
        {
          instrumentId: "binance_usdm:BTC/USDT:USDT",
          timeframe: "1m",
          tsEvent: 0,
          tsAvailable: 60_700,
          sourceTsAvailable: 60_100,
          open: assertDecimalStr("50000"),
          high: assertDecimalStr("50120"),
          low: assertDecimalStr("49900"),
          close: assertDecimalStr("50080"),
          volume: assertDecimalStr("11"),
          isClosed: true,
          revision: 1,
        },
      ],
      derivatives: [
        {
          instrumentId: "binance_usdm:BTC/USDT:USDT",
          kind: "funding_rate",
          tsEvent: 0,
          tsAvailable: 60_600,
          sourceTsAvailable: 60_100,
          value: assertDecimalStr("0.0001"),
        },
      ],
      extraTimeframeBars: {
        "1m": [],
        "5m": [
          {
            instrumentId: "binance_usdm:BTC/USDT:USDT",
            timeframe: "5m",
            tsEvent: -240_000,
            tsAvailable: 60_600,
            sourceTsAvailable: 60_100,
            open: assertDecimalStr("49900"),
            high: assertDecimalStr("50100"),
            low: assertDecimalStr("49850"),
            close: assertDecimalStr("50050"),
            volume: assertDecimalStr("50"),
            isClosed: true,
            revision: 1,
          },
        ],
      },
    };

    const localCtx = createPluginReadonlyContext(view);
    expect(localCtx.useSourceTsAvailable).toBeUndefined();
    expect(localCtx.bars).toEqual([]);
    expect(localCtx.derivatives).toEqual([]);
    expect(localCtx.getTimeframeBars("5m")).toEqual([]);

    const sourceCtx = createPluginReadonlyContext(view, { useSourceTsAvailable: true });
    expect(sourceCtx.useSourceTsAvailable).toBe(true);
    expect(sourceCtx.bars).toHaveLength(1);
    expect(sourceCtx.bars[0]?.close).toBe("50080");
    expect(sourceCtx.bars[0]?.tsAvailable).toBe(60_700);
    expect(sourceCtx.bars[0]?.sourceTsAvailable).toBe(60_100);
    expect(sourceCtx.getDerivatives("funding_rate")).toHaveLength(1);
    expect(sourceCtx.getTimeframeBars("5m")).toHaveLength(1);
  });

  // Provenance: Round 2 H01 counterexample | Scale: small | Kind: regression
  it("exposes context visibility helpers matching useSourceTsAvailable for 10 delayed 1m bars and derivatives", () => {
    const bars = Array.from({ length: 10 }, (_, idx) => {
      const tsEvent = idx * 60_000;
      const closeTs = (idx + 1) * 60_000;
      return {
        instrumentId: "binance_usdm:BTC/USDT:USDT",
        timeframe: "1m" as const,
        tsEvent,
        sourceTsAvailable: closeTs + 250,
        tsAvailable: closeTs + 750,
        open: assertDecimalStr("100"),
        high: assertDecimalStr("101"),
        low: assertDecimalStr("99"),
        close: assertDecimalStr(String(100 + idx)),
        volume: assertDecimalStr("10"),
        isClosed: true,
      };
    });
    const derivative = {
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      kind: "funding_rate" as const,
      tsEvent: 600_000,
      sourceTsAvailable: 600_250,
      tsAvailable: 600_750,
      value: assertDecimalStr("0.0001"),
    };
    const derivativeWithoutSource = {
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      kind: "funding_rate" as const,
      tsEvent: 600_000,
      tsAvailable: 600_750,
      value: assertDecimalStr("0.0002"),
    };
    const view: PointInTimeView = {
      instrument: makeView().instrument,
      timeframe: "1m",
      cutoffTs: 600_250,
      bars,
      derivatives: [derivative, derivativeWithoutSource],
    };

    const localCtx = createPluginReadonlyContext(view);
    const sourceCtx = createPluginReadonlyContext(view, { useSourceTsAvailable: true });
    const bar10 = bars[9]!;
    const unclosedBar10 = { ...bar10, isClosed: false };

    expect(localCtx.bars).toHaveLength(9);
    expect(sourceCtx.bars).toHaveLength(10);
    expect(sourceCtx.bars[9]?.sourceTsAvailable).toBe(600_250);
    expect(sourceCtx.bars[9]?.tsAvailable).toBe(600_750);

    expect(getContextRecordAvailableTs(bar10, localCtx)).toBe(600_750);
    expect(getContextRecordAvailableTs(bar10, sourceCtx)).toBe(600_250);
    expect(getContextRecordAvailableTs(derivativeWithoutSource, sourceCtx)).toBe(600_750);

    expect(isBarVisibleInContext(bar10, localCtx)).toBe(false);
    expect(isBarVisibleInContext(bar10, sourceCtx)).toBe(true);
    expect(isBarVisibleInContext(unclosedBar10, sourceCtx)).toBe(false);

    expect(isDerivativeVisibleInContext(derivative, localCtx)).toBe(false);
    expect(isDerivativeVisibleInContext(derivative, sourceCtx)).toBe(true);
    expect(isDerivativeVisibleInContext(derivativeWithoutSource, sourceCtx)).toBe(false);
  });
});
