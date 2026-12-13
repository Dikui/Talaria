import { describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord, type PointInTimeView } from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { PLUGIN_RECORD_SESSIONS_ID, recordSessionsPlugin } from "../src/index.js";

function makeView(
  candles: readonly [string, string, string, string][],
  cutoffBars = candles.length,
): PointInTimeView {
  const bars: BarRecord[] = candles.map(([open, high, low, close], idx) => ({
    instrumentId: "binance_usdm:BTC/USDT:USDT",
    timeframe: "1h",
    tsEvent: 1_700_000_000_000 + idx * 3_600_000,
    tsAvailable: 1_700_000_000_000 + (idx + 1) * 3_600_000,
    open: assertDecimalStr(open),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("50"),
    isClosed: true,
  }));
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
    timeframe: "1h",
    cutoffTs: 1_700_000_000_000 + cutoffBars * 3_600_000,
    bars,
    derivatives: [],
  };
}

describe("@talaria/plugin-record-sessions", () => {
  it("counts 8 record highs while tolerating <= 3 sideways bars, and resets on extended sideways or deep pullback", () => {
    const candles: [string, string, string, string][] = [
      ["100", "101", "99", "100"], // 0: high=101 (1)
      ["100", "102", "100", "101"], // 1: (2)
      ["101", "103", "101", "102"], // 2: (3)
      ["102", "104", "102", "103"], // 3: (4)
      ["103", "105", "103", "104"], // 4: (5)
      ["104", "104.5", "103.5", "104"], // 5: sideways 1 -> stays 5
      ["104", "104.8", "103.5", "104.2"], // 6: sideways 2 -> stays 5
      ["104", "106", "104", "105"], // 7: (6)
      ["105", "107", "105", "106"], // 8: (7)
      ["106", "108", "106", "107"], // 9: (8) -> emits record_highs_extreme
      ["107", "107.5", "102", "103"], // 10: pullback=6 > 1.5*ATR (~2.8) -> resets to 1
    ];

    const res = recordSessionsPlugin.compute(createPluginReadonlyContext(makeView(candles)), {});
    const highCounts = (res.series?.recordHighCount ?? []).map((p) => p.value);
    expect(highCounts).toEqual(["1", "2", "3", "4", "5", "5", "5", "6", "7", "8", "1"]);

    const sigs = res.signals ?? [];
    expect(sigs).toHaveLength(1);
    expect(sigs[0]?.signalName).toBe("record_highs_extreme");
    expect(sigs[0]?.metadata?.count).toBe("8");
  });

  it("resets when sideways pause exceeds maxSidewaysBars and preserves PIT lookahead invariance", () => {
    const candles: [string, string, string, string][] = [
      ["100", "101", "99", "100"], // 1
      ["100", "102", "100", "101"], // 2
      ["101", "103", "101", "102"], // 3
      ["102", "102.5", "102", "102.2"], // sideways 1
      ["102", "102.5", "102", "102.2"], // sideways 2
      ["102", "102.5", "102", "102.2"], // sideways 3
      ["102", "102.5", "102", "102.2"], // sideways 4 > 3 -> reset to 1
    ];
    const prefixRes = recordSessionsPlugin.compute(
      createPluginReadonlyContext(makeView(candles, 5)),
      {},
    );
    const fullRes = recordSessionsPlugin.compute(createPluginReadonlyContext(makeView(candles)), {});
    const highCounts = (fullRes.series?.recordHighCount ?? []).map((p) => p.value);
    expect(highCounts).toEqual(["1", "2", "3", "3", "3", "3", "1"]);
    expect(fullRes.series?.recordHighCount?.slice(0, 5)).toEqual(
      prefixRes.series?.recordHighCount,
    );

    expect(() => recordSessionsPlugin.validateParams?.({ threshold: 10, maxThreshold: 8 })).toThrow(
      RangeError,
    );
  });
});
