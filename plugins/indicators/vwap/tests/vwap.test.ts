/**
 * Contract tests for @talaria/plugin-vwap.
 * Provenance: Ticket 02 (Part 3), spec.md §4 & §5 D4, ADR-0004.
 * Scale: small | Kind: spec
 */
import { describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord, type PointInTimeView } from "@talaria/types";
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
import { PLUGIN_VWAP_ID, vwapPlugin } from "../src/index.js";

interface BarInput {
  readonly tsEvent: number;
  readonly high: string;
  readonly low: string;
  readonly close: string;
  readonly volume: string;
  readonly isClosed?: boolean;
  readonly tsAvailable?: number;
}

function makeView(inputs: readonly BarInput[], cutoffTs?: number): PointInTimeView {
  const bars: BarRecord[] = inputs.map((item) => ({
    instrumentId: "binance_usdm:BTC/USDT:USDT",
    timeframe: "15m",
    tsEvent: item.tsEvent,
    tsAvailable: item.tsAvailable ?? item.tsEvent + 900_000,
    open: assertDecimalStr(item.close),
    high: assertDecimalStr(item.high),
    low: assertDecimalStr(item.low),
    close: assertDecimalStr(item.close),
    volume: assertDecimalStr(item.volume),
    isClosed: item.isClosed ?? true,
  }));
  const maxTs = bars.reduce((acc, b) => Math.max(acc, b.tsAvailable), 0);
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
    cutoffTs: cutoffTs ?? maxTs,
    bars,
    derivatives: [],
  };
}

describe("@talaria/plugin-vwap", () => {
  it("exposes valid manifest with default resetMode='utc_day' and price pane line seriesSchema", () => {
    expect(vwapPlugin.manifest.id).toBe(PLUGIN_VWAP_ID);
    expect(vwapPlugin.manifest.kind).toBe("indicator");
    expect(vwapPlugin.manifest.paramsSchema.resetMode).toMatchObject({
      type: "enum",
      defaultValue: "utc_day",
      options: ["utc_day", "none"],
    });
    expect(vwapPlugin.manifest.seriesSchema).toEqual({
      vwap: { label: "VWAP", pane: "price", style: "line" },
    });
  });

  it("resets cumulative VWAP on UTC day boundaries and emits null when cumulative volume is 0", () => {
    // 19676 * 86_400_000 = 1_700_006_400_000 (2023-11-15T00:00:00Z)
    const ctx = createPluginReadonlyContext(
      makeView([
        { tsEvent: 1_700_004_600_000, high: "12", low: "6", close: "9", volume: "10" }, // tp=9, sumVol=10 => 9
        { tsEvent: 1_700_005_500_000, high: "15", low: "9", close: "12", volume: "20" }, // tp=12, sumTpVol=330, sumVol=30 => 11
        { tsEvent: 1_700_006_400_000, high: "30", low: "24", close: "27", volume: "0" }, // new UTC day, vol=0 => null
        { tsEvent: 1_700_007_300_000, high: "21", low: "15", close: "18", volume: "10" }, // tp=18, sumVol=10 => 18
      ]),
    );

    const result = vwapPlugin.compute(ctx, {});
    expect(result.series?.vwap).toEqual([
      { tsEvent: 1_700_004_600_000, value: "9" },
      { tsEvent: 1_700_005_500_000, value: "11" },
      { tsEvent: 1_700_006_400_000, value: null },
      { tsEvent: 1_700_007_300_000, value: "18" },
    ]);
    expect(vwapPlugin.describeChartOverlays?.(result)).toEqual([]);
  });

  it("accumulates continuously across UTC days when resetMode='none'", () => {
    const ctx = createPluginReadonlyContext(
      makeView([
        { tsEvent: 1_700_004_600_000, high: "12", low: "6", close: "9", volume: "10" },
        { tsEvent: 1_700_005_500_000, high: "15", low: "9", close: "12", volume: "20" },
        { tsEvent: 1_700_006_400_000, high: "30", low: "24", close: "27", volume: "0" },
        { tsEvent: 1_700_007_300_000, high: "21", low: "15", close: "18", volume: "10" }, // (330+180)/40 = 12.75
      ]),
    );

    const result = vwapPlugin.compute(ctx, { resetMode: "none" });
    expect(result.series?.vwap?.map((p) => p.value)).toEqual(["9", "11", "11", "12.75"]);
  });

  it("rejects invalid resetMode values", () => {
    const ctx = createPluginReadonlyContext(
      makeView([{ tsEvent: 1_700_004_600_000, high: "12", low: "6", close: "9", volume: "10" }]),
    );
    expect(() =>
      vwapPlugin.compute(ctx, { resetMode: "weekly" as "utc_day" }),
    ).toThrow(RangeError);
  });

  it("maintains strict point-in-time lookahead invariance when future or unclosed bars are appended", () => {
    const baseInputs: BarInput[] = [
      { tsEvent: 1_700_004_600_000, high: "12", low: "6", close: "9", volume: "10" },
      { tsEvent: 1_700_005_500_000, high: "15", low: "9", close: "12", volume: "20" },
    ];
    const cutoffTs = 1_700_005_500_000 + 900_000;
    const baseCtx = createPluginReadonlyContext(makeView(baseInputs, cutoffTs));
    const extendedCtx = createPluginReadonlyContext(
      makeView(
        [
          ...baseInputs,
          {
            tsEvent: 1_700_006_400_000,
            high: "100",
            low: "90",
            close: "95",
            volume: "500",
            isClosed: false,
          },
          {
            tsEvent: 1_700_007_300_000,
            high: "200",
            low: "190",
            close: "195",
            volume: "1000",
            tsAvailable: cutoffTs + 900_000,
          },
        ],
        cutoffTs,
      ),
    );

    expect(vwapPlugin.compute(extendedCtx, { resetMode: "utc_day" })).toEqual(
      vwapPlugin.compute(baseCtx, { resetMode: "utc_day" }),
    );
  });
});
