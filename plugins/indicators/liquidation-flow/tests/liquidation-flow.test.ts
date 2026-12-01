import { describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type LiquidationRecord,
  type PointInTimeView,
} from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { liquidationFlowPlugin } from "../src/index.js";

const T0 = 1_760_000_040_000;

function makeBar(minuteIdx: number, close: string): BarRecord {
  const tsEvent = T0 + minuteIdx * 60_000;
  return {
    instrumentId: "OKX:BTC-USDT-PERP",
    timeframe: "1m",
    tsEvent,
    tsAvailable: tsEvent + 60_000,
    open: assertDecimalStr(close),
    high: assertDecimalStr(close),
    low: assertDecimalStr(close),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("10"),
    isClosed: true,
  };
}

function makeLiq(
  tsEvent: number,
  side: "long" | "short",
  price: string,
  notional: string,
  eventId: string,
): LiquidationRecord {
  return {
    instrumentId: "OKX:BTC-USDT-PERP",
    tsEvent,
    tsAvailable: tsEvent + 50,
    side,
    price: assertDecimalStr(price),
    qty: assertDecimalStr("1"),
    notional: assertDecimalStr(notional),
    source: "ws",
    eventId,
  };
}

function makeView(
  bars: readonly BarRecord[],
  liquidations: readonly LiquidationRecord[],
  cutoffTs = T0 + bars.length * 60_000,
): PointInTimeView {
  return {
    instrument: {
      instrumentId: "OKX:BTC-USDT-PERP",
      venue: "okx",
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
    cutoffTs,
    bars,
    derivatives: [],
    liquidations,
  };
}

describe("indicator.liquidation-flow", () => {
  it("emits explicit zero histograms on quiet bars and exact netLiqDelta (short - long)", () => {
    const bars = [makeBar(0, "90000"), makeBar(1, "89800"), makeBar(2, "90200")];
    const liquidations = [
      makeLiq(T0 + 60_000 + 12_000, "long", "89750", "120000", "l1"),
      makeLiq(T0 + 60_000 + 25_000, "short", "89850", "30000", "s1"),
    ];

    const ctx = createPluginReadonlyContext(makeView(bars, liquidations));
    const res = liquidationFlowPlugin.compute(ctx, {});

    expect(res.series?.longLiqNotional?.map((p) => p.value)).toEqual(["0", "120000", "0"]);
    expect(res.series?.shortLiqNotional?.map((p) => p.value)).toEqual(["0", "30000", "0"]);
    expect(res.series?.netLiqDelta?.map((p) => p.value)).toEqual(["0", "-90000", "0"]);
  });

  it("emits snapped main-chart annotation overlays only for liquidations >= minMarkerNotional inside closed bars", () => {
    const bars = [makeBar(0, "90000"), makeBar(1, "89500")];
    const liq1Ts = T0 + 15_000;
    const liq2Ts = T0 + 60_000 + 42_000;
    const liquidations = [
      makeLiq(liq1Ts, "long", "89900.04", "40000", "small-1"),
      makeLiq(liq1Ts + 5_000, "long", "89850.06", "250000", "big-long"),
      makeLiq(liq2Ts, "short", "90500", "1500000", "big-short"),
      // Belongs to unclosed bar 2 (>= bar 1 close), must not emit overlay
      makeLiq(T0 + 120_000 + 1_000, "long", "89000", "800000", "future-bar"),
    ];

    const ctx = createPluginReadonlyContext(makeView(bars, liquidations, T0 + 180_000));
    const res = liquidationFlowPlugin.compute(ctx, { minMarkerNotional: assertDecimalStr("100000") });

    expect(res.overlays).toHaveLength(2);
    expect(res.overlays![0]).toEqual({
      key: `liq-long-${liq1Ts + 5_000}-0`,
      kind: "annotation",
      title: "Liq LONG $250K",
      timeframe: "1m",
      geometry: {
        kind: "annotation",
        anchor: { ts: bars[0]!.tsEvent, price: "89850.1" },
        text: "Liq LONG $250K",
      },
    });
    expect(res.overlays![1]).toEqual({
      key: `liq-short-${liq2Ts}-0`,
      kind: "annotation",
      title: "Liq SHORT $1.5M",
      timeframe: "1m",
      geometry: {
        kind: "annotation",
        anchor: { ts: bars[1]!.tsEvent, price: "90500" },
        text: "Liq SHORT $1.5M",
      },
    });

    // Window-shift invariance: dropping earlier markers must not change liq2's overlay key
    const shiftedCtx = createPluginReadonlyContext(
      makeView([bars[1]!], [liquidations[2]!], T0 + 180_000),
    );
    const shiftedRes = liquidationFlowPlugin.compute(shiftedCtx, {
      minMarkerNotional: assertDecimalStr("100000"),
    });
    expect(shiftedRes.overlays?.[0]?.key).toBe(`liq-short-${liq2Ts}-0`);
  });

  it("emits long_liquidation_cascade and short_liquidation_squeeze signals when bar notional >= cascadeBarNotional", () => {
    const bars = [makeBar(0, "89500"), makeBar(1, "91000")];
    const liquidations = [
      makeLiq(T0 + 10_000, "long", "89500", "300000", "l1"),
      makeLiq(T0 + 20_000, "long", "89400", "250000", "l2"),
      makeLiq(T0 + 60_000 + 10_000, "short", "91000", "600000", "s1"),
    ];
    const ctx = createPluginReadonlyContext(makeView(bars, liquidations));
    const res = liquidationFlowPlugin.compute(ctx, {
      cascadeBarNotional: assertDecimalStr("500000"),
    });

    expect(res.signals).toEqual([
      {
        signalName: "long_liquidation_cascade",
        tsEvent: bars[0]!.tsEvent,
        price: "89500",
        direction: "bearish",
        metadata: {
          longNotional: "550000",
          count: "2",
        },
      },
      {
        signalName: "short_liquidation_squeeze",
        tsEvent: bars[1]!.tsEvent,
        price: "91000",
        direction: "bullish",
        metadata: {
          shortNotional: "600000",
          count: "1",
        },
      },
    ]);
  });
});
