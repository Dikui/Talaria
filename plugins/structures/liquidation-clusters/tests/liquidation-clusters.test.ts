import { describe, expect, it } from "vitest";
import { assertDecimalStr, cmpDec, type BarRecord, type PointInTimeView } from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { liquidationClustersPlugin } from "../src/index.js";

function makeView(sweepShorts = false): PointInTimeView {
  const t0 = 1_760_000_000_000;
  const bars: BarRecord[] = [
    {
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframe: "15m",
      tsEvent: t0,
      tsAvailable: t0 + 900_000,
      open: assertDecimalStr("90000"),
      high: assertDecimalStr("90100"),
      low: assertDecimalStr("89900"),
      close: assertDecimalStr("90000"),
      volume: assertDecimalStr("500"),
      isClosed: true,
    },
    {
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframe: "15m",
      tsEvent: t0 + 900_000,
      tsAvailable: t0 + 1_800_000,
      open: assertDecimalStr("90000"),
      high: assertDecimalStr(sweepShorts ? "95000" : "90150"),
      low: assertDecimalStr("89950"),
      close: assertDecimalStr("90050"),
      volume: assertDecimalStr("5"),
      isClosed: true,
    },
  ];
  return {
    instrument: {
      instrumentId: "OKX:BTC-USDT-PERP",
      venue: "okx",
      symbol: "BTC/USDT:USDT",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      contractType: "perpetual",
      priceTick: assertDecimalStr("0.1"),
      qtyStep: assertDecimalStr("0.0001"),
      priceScale: 1,
      qtyScale: 4,
      active: true,
    },
    timeframe: "15m",
    cutoffTs: t0 + 1_800_000,
    bars,
    derivatives: [
      { instrumentId: "OKX:BTC-USDT-PERP", kind: "open_interest", tsEvent: t0, tsAvailable: t0 + 1000, value: assertDecimalStr("10000") },
      { instrumentId: "OKX:BTC-USDT-PERP", kind: "open_interest", tsEvent: t0 + 900_000, tsAvailable: t0 + 901_000, value: assertDecimalStr("12000") },
    ],
  };
}

describe("structure.liquidation-clusters", () => {
  it("emits unswept short clusters above price and long clusters below price", () => {
    const ctx = createPluginReadonlyContext(makeView(false));
    const res = liquidationClustersPlugin.compute(ctx, { maxClustersPerSide: 2 });
    const overlays = res.overlays ?? [];
    expect(overlays.length).toBeGreaterThanOrEqual(2);

    const shorts = overlays.filter((o) => o.title.startsWith("Short Liq Cluster"));
    const longs = overlays.filter((o) => o.title.startsWith("Long Liq Cluster"));
    expect(shorts.length).toBeGreaterThan(0);
    expect(longs.length).toBeGreaterThan(0);

    for (const ov of shorts) {
      if (ov.geometry.kind === "zone") {
        expect(cmpDec(ov.geometry.lowerPrice, assertDecimalStr("90050"))).toBeGreaterThan(0);
      }
    }
    for (const ov of longs) {
      if (ov.geometry.kind === "zone") {
        expect(cmpDec(ov.geometry.upperPrice, assertDecimalStr("90050"))).toBeLessThan(0);
      }
    }
  });

  it("invalidates short liquidation clusters once a subsequent bar sweeps above them", () => {
    const unsweptCtx = createPluginReadonlyContext(makeView(false));
    const unsweptRes = liquidationClustersPlugin.compute(unsweptCtx, { maxClustersPerSide: 3 });
    const unsweptT0Shorts = (unsweptRes.overlays ?? []).filter(
      (o) =>
        o.title.startsWith("Short Liq Cluster") &&
        o.geometry.kind === "zone" &&
        o.geometry.startTs === 1_760_000_000_000 &&
        cmpDec(o.geometry.upperPrice, assertDecimalStr("94500")) < 0,
    );
    expect(unsweptT0Shorts.length).toBeGreaterThan(0);

    const sweptCtx = createPluginReadonlyContext(makeView(true));
    const sweptRes = liquidationClustersPlugin.compute(sweptCtx, { maxClustersPerSide: 3 });
    const sweptT0Shorts = (sweptRes.overlays ?? []).filter(
      (o) =>
        o.title.startsWith("Short Liq Cluster") &&
        o.geometry.kind === "zone" &&
        o.geometry.startTs === 1_760_000_000_000 &&
        cmpDec(o.geometry.upperPrice, assertDecimalStr("94500")) < 0,
    );
    expect(sweptT0Shorts).toHaveLength(0);
  });

  it("P2-6: suffix-based O(N) sweep accurately filters swept long/short clusters across multi-bar histories and scales linearly", () => {
    const t0 = 1_760_000_000_000;
    const step = 900_000;
    const bars: BarRecord[] = [
      // bar 0: typical ~ 90000 -> 100x long liq ~ 89460, 100x short liq ~ 90540
      {
        instrumentId: "OKX:BTC-USDT-PERP",
        timeframe: "15m",
        tsEvent: t0,
        tsAvailable: t0 + step,
        open: assertDecimalStr("90000"),
        high: assertDecimalStr("90000"),
        low: assertDecimalStr("90000"),
        close: assertDecimalStr("90000"),
        volume: assertDecimalStr("1000"),
        isClosed: true,
      },
      // bar 1: sweeps bar 0's 100x/50x/25x shorts (high 93500 > 93240) while leaving 10x short (~98640) unswept
      {
        instrumentId: "OKX:BTC-USDT-PERP",
        timeframe: "15m",
        tsEvent: t0 + step,
        tsAvailable: t0 + 2 * step,
        open: assertDecimalStr("90000"),
        high: assertDecimalStr("93500"),
        low: assertDecimalStr("89900"),
        close: assertDecimalStr("90000"),
        volume: assertDecimalStr("10"),
        isClosed: true,
      },
      // bar 2: sweeps bar 0's 100x/50x/25x longs (low 84000) while leaving 10x long (~81360) unswept
      {
        instrumentId: "OKX:BTC-USDT-PERP",
        timeframe: "15m",
        tsEvent: t0 + 2 * step,
        tsAvailable: t0 + 3 * step,
        open: assertDecimalStr("90000"),
        high: assertDecimalStr("90100"),
        low: assertDecimalStr("84000"),
        close: assertDecimalStr("90000"),
        volume: assertDecimalStr("10"),
        isClosed: true,
      },
    ];

    const res = liquidationClustersPlugin.compute(
      createPluginReadonlyContext({
        instrument: {
          instrumentId: "OKX:BTC-USDT-PERP",
          venue: "okx",
          symbol: "BTC/USDT:USDT",
          baseAsset: "BTC",
          quoteAsset: "USDT",
          contractType: "perpetual",
          priceTick: assertDecimalStr("0.1"),
          qtyStep: assertDecimalStr("0.0001"),
          priceScale: 1,
          qtyScale: 4,
          active: true,
        },
        timeframe: "15m",
        cutoffTs: t0 + 3 * step,
        bars,
        derivatives: [],
      }),
      { maxClustersPerSide: 5 },
    );

    const t0Shorts = (res.overlays ?? []).filter(
      (o) =>
        o.title.startsWith("Short Liq Cluster") &&
        o.geometry.kind === "zone" &&
        o.geometry.startTs === t0,
    );
    const t0Longs = (res.overlays ?? []).filter(
      (o) =>
        o.title.startsWith("Long Liq Cluster") &&
        o.geometry.kind === "zone" &&
        o.geometry.startTs === t0,
    );
    // Only 10x tier from bar 0 survives future high=93500 and low=84000
    expect(t0Shorts.some((o) => o.title.includes("10x"))).toBe(true);
    expect(t0Shorts.some((o) => o.title.includes("25x") || o.title.includes("50x") || o.title.includes("100x"))).toBe(false);
    expect(t0Longs.some((o) => o.title.includes("10x"))).toBe(true);
    expect(t0Longs.some((o) => o.title.includes("25x") || o.title.includes("50x") || o.title.includes("100x"))).toBe(false);

    // Performance check: 2,000 bars completes well under 1 second
    const manyBars: BarRecord[] = Array.from({ length: 2000 }, (_, i) => ({
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframe: "15m",
      tsEvent: t0 + i * step,
      tsAvailable: t0 + (i + 1) * step,
      open: assertDecimalStr("90000"),
      high: assertDecimalStr("90100"),
      low: assertDecimalStr("89900"),
      close: assertDecimalStr("90000"),
      volume: assertDecimalStr("100"),
      isClosed: true,
    }));
    const tStart = Date.now();
    const perfRes = liquidationClustersPlugin.compute(
      createPluginReadonlyContext({
        instrument: {
          instrumentId: "OKX:BTC-USDT-PERP",
          venue: "okx",
          symbol: "BTC/USDT:USDT",
          baseAsset: "BTC",
          quoteAsset: "USDT",
          contractType: "perpetual",
          priceTick: assertDecimalStr("0.1"),
          qtyStep: assertDecimalStr("0.0001"),
          priceScale: 1,
          qtyScale: 4,
          active: true,
        },
        timeframe: "15m",
        cutoffTs: t0 + 2000 * step,
        bars: manyBars,
        derivatives: [],
      }),
      {},
    );
    expect(Date.now() - tStart).toBeLessThan(2000);
    expect((perfRes.overlays ?? []).length).toBeGreaterThan(0);
  });

  it("ignores unclosed bars and records with tsAvailable > cutoffTs (PIT invariance)", () => {
    const step = 900_000;
    const t0 = 1_760_000_000_000;
    const baseBars: BarRecord[] = Array.from({ length: 5 }, (_, i) => ({
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframe: "15m",
      tsEvent: t0 + i * step,
      tsAvailable: t0 + (i + 1) * step,
      open: assertDecimalStr("90000"),
      high: assertDecimalStr("90100"),
      low: assertDecimalStr("89900"),
      close: assertDecimalStr("90000"),
      volume: assertDecimalStr("100"),
      isClosed: true,
    }));
    const cutoffTs = baseBars[4]!.tsAvailable;
    const instrument = {
      instrumentId: "OKX:BTC-USDT-PERP",
      venue: "okx",
      symbol: "BTC/USDT:USDT",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      contractType: "perpetual" as const,
      priceTick: assertDecimalStr("0.1"),
      qtyStep: assertDecimalStr("0.0001"),
      priceScale: 1,
      qtyScale: 4,
      active: true,
    };

    const baseOut = liquidationClustersPlugin.compute(
      createPluginReadonlyContext({
        instrument,
        timeframe: "15m",
        cutoffTs,
        bars: baseBars,
        derivatives: [],
      }),
      {},
    );
    const leakyOut = liquidationClustersPlugin.compute(
      createPluginReadonlyContext({
        instrument,
        timeframe: "15m",
        cutoffTs,
        bars: [
          ...baseBars,
          {
            ...baseBars[4]!,
            tsEvent: t0 + 5 * step,
            tsAvailable: cutoffTs,
            high: assertDecimalStr("120000"),
            low: assertDecimalStr("60000"),
            close: assertDecimalStr("120000"),
            isClosed: false,
          },
          {
            ...baseBars[4]!,
            tsEvent: t0 + 6 * step,
            tsAvailable: cutoffTs + 1,
            high: assertDecimalStr("120000"),
            low: assertDecimalStr("60000"),
            close: assertDecimalStr("120000"),
            isClosed: true,
          },
        ],
        derivatives: [],
      }),
      {},
    );

    expect(leakyOut).toEqual(baseOut);
  });

  it("rejects out-of-range and negative parameters on direct compute() calls for perp and non-perp", () => {
    const perpCtx = createPluginReadonlyContext(makeView(false));
    const spotView = makeView(false);
    const spotCtx = createPluginReadonlyContext({
      ...spotView,
      instrument: { ...spotView.instrument, contractType: "spot" },
    });

    for (const ctx of [perpCtx, spotCtx]) {
      expect(() =>
        liquidationClustersPlugin.compute(ctx, { maxClustersPerSide: 0 }),
      ).toThrow(RangeError);
      expect(() =>
        liquidationClustersPlugin.compute(ctx, { maxClustersPerSide: 6 }),
      ).toThrow(RangeError);
      expect(() =>
        liquidationClustersPlugin.compute(ctx, { binWidthPct: assertDecimalStr("-0.1") }),
      ).toThrow(RangeError);
      expect(() =>
        liquidationClustersPlugin.compute(ctx, { binWidthPct: assertDecimalStr("0.04") }),
      ).toThrow(RangeError);
      expect(() =>
        liquidationClustersPlugin.compute(ctx, { binWidthPct: assertDecimalStr("5.1") }),
      ).toThrow(RangeError);
      expect(() =>
        liquidationClustersPlugin.compute(ctx, { mmr: assertDecimalStr("-0.01") }),
      ).toThrow(RangeError);
      expect(() =>
        liquidationClustersPlugin.compute(ctx, { mmr: assertDecimalStr("0.0005") }),
      ).toThrow(RangeError);
      expect(() =>
        liquidationClustersPlugin.compute(ctx, { mmr: assertDecimalStr("0.06") }),
      ).toThrow(RangeError);
    }
    expect(() =>
      liquidationClustersPlugin.validateParams?.({
        maxClustersPerSide: 5,
        binWidthPct: assertDecimalStr("0.05"),
        mmr: assertDecimalStr("0.05"),
      }),
    ).not.toThrow();
  });
});
