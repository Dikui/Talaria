import { describe, expect, it } from "vitest";
import { assertDecimalStr, type PointInTimeView } from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { perpDerivativesPlugin } from "../src/index.js";

function makePerpView(contractType: "perpetual" | "spot" = "perpetual"): PointInTimeView {
  const t0 = 1_760_000_000_000;
  const t1 = t0 + 300_000;
  const id = contractType === "perpetual" ? "OKX:BTC-USDT-PERP" : "OKX:BTC-USDT-SPOT";
  return {
    instrument: {
      instrumentId: id,
      venue: "okx",
      symbol: contractType === "perpetual" ? "BTC/USDT:USDT" : "BTC/USDT",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      contractType,
      priceTick: assertDecimalStr("0.1"),
      qtyStep: assertDecimalStr("0.0001"),
      priceScale: 1,
      qtyScale: 4,
      active: true,
    },
    timeframe: "5m",
    cutoffTs: t1 + 300_000,
    bars: [
      {
        instrumentId: id,
        timeframe: "5m",
        tsEvent: t0,
        tsAvailable: t0 + 300_000,
        open: assertDecimalStr("90000"),
        high: assertDecimalStr("90100"),
        low: assertDecimalStr("89900"),
        close: assertDecimalStr("90050"),
        volume: assertDecimalStr("100"),
        isClosed: true,
      },
      {
        instrumentId: id,
        timeframe: "5m",
        tsEvent: t1,
        tsAvailable: t1 + 300_000,
        open: assertDecimalStr("90050"),
        high: assertDecimalStr("90400"),
        low: assertDecimalStr("90000"),
        close: assertDecimalStr("90350"),
        volume: assertDecimalStr("200"),
        isClosed: true,
      },
    ],
    derivatives: [
      { instrumentId: id, kind: "mark_price", tsEvent: t0, tsAvailable: t0 + 1000, value: assertDecimalStr("90090") },
      { instrumentId: id, kind: "index_price", tsEvent: t0, tsAvailable: t0 + 1000, value: assertDecimalStr("90000") },
      { instrumentId: id, kind: "open_interest_value", tsEvent: t0, tsAvailable: t0 + 1000, value: assertDecimalStr("100000000") },
      { instrumentId: id, kind: "open_interest_value", tsEvent: t1, tsAvailable: t1 + 1000, value: assertDecimalStr("105000000") },
      { instrumentId: id, kind: "funding_rate", tsEvent: t0, tsAvailable: t0 + 1000, value: assertDecimalStr("0.0006") },
      { instrumentId: id, kind: "top_long_short_position_ratio", tsEvent: t1, tsAvailable: t1 + 1000, value: assertDecimalStr("1.42") },
    ],
  };
}

describe("indicator.perp-derivatives", () => {
  it("computes basisBps, openInterestUsd, fundingBps, topTraderLsRatio, and emits OI/funding signals", () => {
    const ctx = createPluginReadonlyContext(makePerpView("perpetual"));
    const res = perpDerivativesPlugin.compute(ctx, {});

    expect(res.series?.basisBps?.map((p) => p.value)).toEqual(["10", "10"]);
    expect(res.series?.openInterestUsd?.map((p) => p.value)).toEqual(["100000000", "105000000"]);
    expect(res.series?.fundingBps?.map((p) => p.value)).toEqual(["6", "6"]);
    expect(res.series?.topTraderLsRatio?.map((p) => p.value)).toEqual([null, "1.42"]);

    const signalNames = (res.signals ?? []).map((s) => s.signalName);
    expect(signalNames).toContain("oi_breakout_long");
    expect(signalNames).toContain("crowded_funding_warning");
  });

  it("returns empty series and signals for spot instruments", () => {
    const ctx = createPluginReadonlyContext(makePerpView("spot"));
    const res = perpDerivativesPlugin.compute(ctx, {});
    expect(res.series?.basisBps).toEqual([]);
    expect(res.signals).toEqual([]);
  });

  it("assigns scale-compatible subpaneGroup metadata with openInterestUsd ordered first", () => {
    const schema = perpDerivativesPlugin.manifest.seriesSchema;
    expect(Object.keys(schema ?? {})).toEqual([
      "openInterestUsd",
      "basisBps",
      "fundingBps",
      "topTraderLsRatio",
    ]);
    expect(schema?.openInterestUsd?.subpaneGroup).toBe("oi");
    expect(schema?.basisBps?.subpaneGroup).toBe("rates");
    expect(schema?.fundingBps?.subpaneGroup).toBe("rates");
    expect(schema?.topTraderLsRatio?.subpaneGroup).toBe("ratio");
  });

  it("declares complete signalsSchema entries matching emitted signals", () => {
    const schema = perpDerivativesPlugin.manifest.signalsSchema;
    expect(schema).toBeDefined();
    expect(Object.keys(schema!).sort()).toEqual([
      "crowded_funding_warning",
      "oi_breakout_long",
      "oi_breakout_short",
    ]);
    expect(schema?.oi_breakout_long?.direction).toBe("bullish");
    expect(schema?.oi_breakout_short?.direction).toBe("bearish");
    expect(schema?.crowded_funding_warning?.direction).toBe("neutral");
    for (const spec of Object.values(schema!)) {
      expect(spec.label.trim().length).toBeGreaterThan(0);
      expect((spec.description ?? "").trim().length).toBeGreaterThan(0);
    }
  });

  it("rejects out-of-range and negative parameters on direct compute() calls for perp and spot", () => {
    const perpCtx = createPluginReadonlyContext(makePerpView("perpetual"));
    const spotCtx = createPluginReadonlyContext(makePerpView("spot"));

    for (const ctx of [perpCtx, spotCtx]) {
      expect(() =>
        perpDerivativesPlugin.compute(ctx, { oiSurgePct: assertDecimalStr("-1") }),
      ).toThrow(RangeError);
      expect(() =>
        perpDerivativesPlugin.compute(ctx, { oiSurgePct: assertDecimalStr("0.05") }),
      ).toThrow(RangeError);
      expect(() =>
        perpDerivativesPlugin.compute(ctx, { oiSurgePct: assertDecimalStr("101") }),
      ).toThrow(RangeError);
      expect(() =>
        perpDerivativesPlugin.compute(ctx, { fundingExtremeBps: assertDecimalStr("-5") }),
      ).toThrow(RangeError);
      expect(() =>
        perpDerivativesPlugin.compute(ctx, { fundingExtremeBps: assertDecimalStr("0.4") }),
      ).toThrow(RangeError);
      expect(() =>
        perpDerivativesPlugin.compute(ctx, { fundingExtremeBps: assertDecimalStr("501") }),
      ).toThrow(RangeError);
    }
    expect(() =>
      perpDerivativesPlugin.validateParams?.({ oiSurgePct: assertDecimalStr("0.1"), fundingExtremeBps: assertDecimalStr("500") }),
    ).not.toThrow();
  });

  it("ignores unclosed bars and derivatives with tsAvailable > cutoffTs (PIT invariance)", () => {
    const baseView = makePerpView("perpetual");
    const cutoffTs = baseView.bars[1]!.tsAvailable;
    const leakyView: PointInTimeView = {
      ...baseView,
      cutoffTs,
      bars: [
        ...baseView.bars,
        {
          ...baseView.bars[1]!,
          tsEvent: baseView.bars[1]!.tsEvent + 300_000,
          tsAvailable: cutoffTs,
          close: assertDecimalStr("99999"),
          isClosed: false,
        },
        {
          ...baseView.bars[1]!,
          tsEvent: baseView.bars[1]!.tsEvent + 600_000,
          tsAvailable: cutoffTs + 1,
          close: assertDecimalStr("99999"),
          isClosed: true,
        },
      ],
      derivatives: [
        ...baseView.derivatives,
        {
          instrumentId: baseView.instrument.instrumentId,
          kind: "funding_rate",
          tsEvent: baseView.bars[1]!.tsEvent,
          tsAvailable: cutoffTs + 1,
          value: assertDecimalStr("0.05"),
        },
      ],
    };

    expect(
      perpDerivativesPlugin.compute(createPluginReadonlyContext(leakyView), {}),
    ).toEqual(
      perpDerivativesPlugin.compute(
        createPluginReadonlyContext({ ...baseView, cutoffTs }),
        {},
      ),
    );
  });
});
