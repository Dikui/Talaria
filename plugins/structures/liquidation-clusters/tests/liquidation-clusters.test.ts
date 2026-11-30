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
});
