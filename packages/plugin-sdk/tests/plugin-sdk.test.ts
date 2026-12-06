/**
 * Contract tests for @talaria/plugin-sdk isomorphic plugin contracts and readonly context builder.
 * Provenance: Ticket 01, docs/architecture.md §4.2, ADR-0004.
 * Scale: small | Kind: spec
 */
import { describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type LiquidationRecord,
  type OrderBookSummaryRecord,
  type PointInTimeView,
} from "@talaria/types";
import {
  createPluginReadonlyContext,
  type BarLiquidationSummary,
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

  it("enforces PIT cutoff and deduplication on liquidations and filters via getLiquidations", () => {
    const t0 = 1_700_000_000_000;
    const cutoff = t0 + 900_000;
    const base = makeView();
    const liquidations: LiquidationRecord[] = [
      {
        instrumentId: "binance_usdm:BTC/USDT:USDT",
        tsEvent: t0 + 10_000,
        tsAvailable: t0 + 10_100,
        side: "long",
        price: assertDecimalStr("50000"),
        qty: assertDecimalStr("1.5"),
        notional: assertDecimalStr("75000"),
        source: "ws",
        eventId: "liq-1",
        revision: 1,
      },
      {
        // Revised eventId="liq-1" with higher tsAvailable <= cutoff
        instrumentId: "binance_usdm:BTC/USDT:USDT",
        tsEvent: t0 + 10_000,
        tsAvailable: t0 + 12_000,
        side: "long",
        price: assertDecimalStr("50000"),
        qty: assertDecimalStr("2"),
        notional: assertDecimalStr("100000"),
        source: "rest",
        eventId: "liq-1",
        revision: 2,
      },
      {
        // Same composite key without eventId, duplicate with higher revision
        instrumentId: "binance_usdm:BTC/USDT:USDT",
        tsEvent: t0 + 20_000,
        tsAvailable: t0 + 20_100,
        side: "short",
        price: assertDecimalStr("50100"),
        qty: assertDecimalStr("0.5"),
        notional: assertDecimalStr("25050"),
        source: "ws",
      },
      {
        instrumentId: "binance_usdm:BTC/USDT:USDT",
        tsEvent: t0 + 20_000,
        tsAvailable: t0 + 20_200,
        side: "short",
        price: assertDecimalStr("50100"),
        qty: assertDecimalStr("0.5"),
        notional: assertDecimalStr("25050"),
        source: "rest",
        revision: 2,
      },
      {
        // Future tsAvailable > cutoffTs — must not leak
        instrumentId: "binance_usdm:BTC/USDT:USDT",
        tsEvent: t0 + 30_000,
        tsAvailable: cutoff + 1,
        side: "long",
        price: assertDecimalStr("49900"),
        qty: assertDecimalStr("10"),
        notional: assertDecimalStr("499000"),
        source: "ws",
        eventId: "liq-future",
      },
    ];

    const ctx = createPluginReadonlyContext({
      ...base,
      cutoffTs: cutoff,
      liquidations,
    });

    expect(ctx.liquidations).toHaveLength(2);
    expect(Object.isFrozen(ctx.liquidations)).toBe(true);
    expect(Object.isFrozen(ctx.liquidations[0])).toBe(true);
    expect(ctx.liquidations[0]?.notional).toBe("100000");
    expect(ctx.liquidations[0]?.source).toBe("rest");
    expect(ctx.liquidations[1]?.source).toBe("rest");

    expect(ctx.getLiquidations({ side: "long" }).map((l) => l.notional)).toEqual(["100000"]);
    expect(
      ctx.getLiquidations({ minNotional: assertDecimalStr("50000") }).map((l) => l.notional),
    ).toEqual(["100000"]);
    expect(
      ctx.getLiquidations({ side: "short", minNotional: assertDecimalStr("50000") }),
    ).toEqual([]);
  });

  it("aggregateLiquidationsToBars sums per-bar windows with explicit zero on quiet bars and no carry-forward", () => {
    const t0 = 1_700_000_000_000;
    const t1 = t0 + 900_000;
    const t2 = t0 + 1_800_000;
    const cutoff = t2 + 900_000;
    const base = makeView();

    const makeBar = (tsEvent: number) => ({
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m" as const,
      tsEvent,
      tsAvailable: tsEvent + 900_000,
      open: assertDecimalStr("50000"),
      high: assertDecimalStr("50100"),
      low: assertDecimalStr("49900"),
      close: assertDecimalStr("50050"),
      volume: assertDecimalStr("10"),
      isClosed: true,
    });

    const ctx = createPluginReadonlyContext({
      ...base,
      cutoffTs: cutoff,
      bars: [makeBar(t0), makeBar(t1), makeBar(t2)],
      liquidations: [
        {
          instrumentId: "binance_usdm:BTC/USDT:USDT",
          tsEvent: t0,
          tsAvailable: t0 + 50,
          side: "long",
          price: assertDecimalStr("50000"),
          qty: assertDecimalStr("1.25"),
          notional: assertDecimalStr("62500"),
          source: "ws",
          eventId: "b0-1",
        },
        {
          instrumentId: "binance_usdm:BTC/USDT:USDT",
          tsEvent: t0 + 600_000,
          tsAvailable: t0 + 600_050,
          side: "short",
          price: assertDecimalStr("50100"),
          qty: assertDecimalStr("2.5"),
          notional: assertDecimalStr("125250"),
          source: "ws",
          eventId: "b0-2",
        },
        {
          instrumentId: "binance_usdm:BTC/USDT:USDT",
          tsEvent: t0 + 899_999,
          tsAvailable: t0 + 900_000,
          side: "long",
          price: assertDecimalStr("49900"),
          qty: assertDecimalStr("0.75"),
          notional: assertDecimalStr("37425"),
          source: "ws",
          eventId: "b0-3",
        },
        // t1 has ZERO liquidations!
        // t2 has one valid inside [t2, t2 + 900_000) and one at exact t2 + 900_000 (excluded)
        {
          instrumentId: "binance_usdm:BTC/USDT:USDT",
          tsEvent: t2 + 120_000,
          tsAvailable: t2 + 120_100,
          side: "short",
          price: assertDecimalStr("50200"),
          qty: assertDecimalStr("0.5"),
          notional: assertDecimalStr("25100"),
          source: "ws",
          eventId: "b2-1",
        },
        {
          instrumentId: "binance_usdm:BTC/USDT:USDT",
          tsEvent: t2 + 900_000, // equals bar close (exclusive) -> not in bar t2
          tsAvailable: t2 + 900_000,
          side: "long",
          price: assertDecimalStr("50000"),
          qty: assertDecimalStr("5"),
          notional: assertDecimalStr("250000"),
          source: "ws",
          eventId: "b2-edge",
        },
      ],
    });

    const agg: readonly BarLiquidationSummary[] = ctx.aggregateLiquidationsToBars();
    expect(agg).toEqual([
      {
        barTsEvent: t0,
        longNotional: "99925",
        shortNotional: "125250",
        longQty: "2",
        shortQty: "2.5",
        longCount: 2,
        shortCount: 1,
        maxSingleNotional: "125250",
      },
      {
        barTsEvent: t1,
        longNotional: "0",
        shortNotional: "0",
        longQty: "0",
        shortQty: "0",
        longCount: 0,
        shortCount: 0,
        maxSingleNotional: "0",
      },
      {
        barTsEvent: t2,
        longNotional: "0",
        shortNotional: "25100",
        longQty: "0",
        shortQty: "0.5",
        longCount: 0,
        shortCount: 1,
        maxSingleNotional: "25100",
      },
    ]);
    expect(Object.isFrozen(agg)).toBe(true);
    expect(Object.isFrozen(agg[1])).toBe(true);
  });

  it("alignOrderBookSummariesToBars aligns latest visible summary up to bar close without look-ahead", () => {
    const t0 = 1_700_000_000_000;
    const t1 = t0 + 900_000;
    const t2 = t0 + 1_800_000;
    const cutoff = t2 + 900_000;
    const base = makeView();

    const makeBar = (tsEvent: number) => ({
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m" as const,
      tsEvent,
      tsAvailable: tsEvent + 900_000,
      open: assertDecimalStr("50000"),
      high: assertDecimalStr("50100"),
      low: assertDecimalStr("49900"),
      close: assertDecimalStr("50050"),
      volume: assertDecimalStr("10"),
      isClosed: true,
    });

    const makeOb = (
      tsEvent: number,
      tsAvailable: number,
      spreadBps: string,
      revision?: number,
    ): OrderBookSummaryRecord => ({
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      tsEvent,
      tsAvailable,
      bestBid: assertDecimalStr("50000"),
      bestAsk: assertDecimalStr("50001"),
      spreadBps: assertDecimalStr(spreadBps),
      bidDepth05Pct: assertDecimalStr("1000000"),
      askDepth05Pct: assertDecimalStr("900000"),
      obi05Pct: assertDecimalStr("0.05"),
      bidDepth20Pct: assertDecimalStr("5000000"),
      askDepth20Pct: assertDecimalStr("4500000"),
      obi20Pct: assertDecimalStr("0.05"),
      wallBandPct: assertDecimalStr("0.05"),
      bidWallPrice: assertDecimalStr("49800"),
      bidWallNotional: assertDecimalStr("2000000"),
      askWallPrice: assertDecimalStr("50200"),
      askWallNotional: assertDecimalStr("1800000"),
      ...(revision !== undefined ? { revision } : {}),
    });

    const ctx = createPluginReadonlyContext({
      ...base,
      cutoffTs: cutoff,
      bars: [makeBar(t0), makeBar(t1), makeBar(t2)],
      orderBookSummaries: [
        // Inside t1 (none before t1!)
        makeOb(t1 + 300_000, t1 + 300_050, "1.2"),
        makeOb(t1 + 300_000, t1 + 301_000, "1.1", 2),
        // Inside t2
        makeOb(t2 + 600_000, t2 + 600_050, "2.5"),
        // After cutoffTs -> must not leak
        makeOb(t2 + 700_000, cutoff + 1, "9.9"),
      ],
    });

    expect(ctx.getOrderBookSummaries().map((s) => s.spreadBps)).toEqual(["1.1", "2.5"]);
    expect(ctx.alignOrderBookSummariesToBars().map((s) => s?.spreadBps ?? null)).toEqual([
      null,
      "1.1",
      "2.5",
    ]);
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
});
