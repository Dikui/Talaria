/**
 * Spec tests for @talaria/plugin-confluence-band (Multi-Timeframe Confluence Bands).
 * Provenance: Ticket 03 (Part 3), spec.md §3.2, §4, §6, ADR-0004, ADR-0007.
 * Scale: small | Kind: spec
 */
import { describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type PointInTimeView,
  type Timeframe,
} from "@talaria/types";
import { computeBarCloseTs, createPluginReadonlyContext } from "@talaria/plugin-sdk";
import {
  PLUGIN_CONFLUENCE_BAND_ID,
  confluenceBandPlugin,
} from "../src/index.js";

// 1_700_006_400_000 is aligned to 4h and 1h UTC boundaries (1700006400000 % 14400000 === 0)
const BASE_TS = 1_700_006_400_000;

const TF_MS: Record<"15m" | "1h" | "4h" | "1d" | "1w", number> = {
  "15m": 900_000,
  "1h": 3_600_000,
  "4h": 14_400_000,
  "1d": 86_400_000,
  "1w": 604_800_000,
};

function makeSeries(
  timeframe: "15m" | "1h" | "4h" | "1d" | "1w",
  hlList: readonly [string, string][],
  startTs = BASE_TS,
): BarRecord[] {
  const step = TF_MS[timeframe];
  return hlList.map(([high, low], idx) => {
    const tsEvent = startTs + idx * step;
    return {
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe,
      tsEvent,
      tsAvailable: computeBarCloseTs(tsEvent, timeframe),
      open: assertDecimalStr(low),
      high: assertDecimalStr(high),
      low: assertDecimalStr(low),
      close: assertDecimalStr(high),
      volume: assertDecimalStr("50"),
      isClosed: true,
    };
  });
}

function makeMtfView(options: {
  readonly primaryTimeframe?: Timeframe;
  readonly primaryBars: readonly BarRecord[];
  readonly extraTimeframeBars?: Partial<Record<Timeframe, readonly BarRecord[]>>;
  readonly cutoffTs: number;
}): PointInTimeView {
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
    timeframe: options.primaryTimeframe ?? "15m",
    cutoffTs: options.cutoffTs,
    bars: options.primaryBars,
    derivatives: [],
    ...(options.extraTimeframeBars ? { extraTimeframeBars: options.extraTimeframeBars } : {}),
  };
}

describe("@talaria/plugin-confluence-band", () => {
  it("exposes valid manifest, defaults, and dynamic resolveDataRequirements", () => {
    expect(confluenceBandPlugin.manifest.id).toBe(PLUGIN_CONFLUENCE_BAND_ID);
    expect(confluenceBandPlugin.manifest.kind).toBe("structure");
    expect(confluenceBandPlugin.manifest.dataRequirements?.extraTimeframes).toEqual([
      "1h",
      "4h",
      "1d",
    ]);
    expect(confluenceBandPlugin.manifest.paramsSchema.timeframeGroup?.defaultValue).toBe("1h,4h,1d");
    expect(confluenceBandPlugin.manifest.paramsSchema.confirmBars?.defaultValue).toBe(3);
    expect(confluenceBandPlugin.manifest.paramsSchema.clusterTolerancePct?.defaultValue).toBe("0.35");
    expect(confluenceBandPlugin.manifest.paramsSchema.minTimeframes?.defaultValue).toBe(2);
    expect(confluenceBandPlugin.manifest.paramsSchema.maxBands?.defaultValue).toBe(8);

    expect(
      confluenceBandPlugin.resolveDataRequirements?.({ timeframeGroup: "15m,1h,4h" }, "15m")
        .extraTimeframes,
    ).toEqual(["1h", "4h"]);
    expect(
      confluenceBandPlugin.resolveDataRequirements?.({ timeframeGroup: "4h,1d,1w" }, "1h")
        .extraTimeframes,
    ).toEqual(["4h", "1d", "1w"]);
  });

  it("clusters confirmed multi-timeframe swing pivots within clusterTolerancePct and filters by minTimeframes", () => {
    // 1h swing high = 64200 (confirmed at idx 2) and isolated 1h swing low = 61000 (confirmed at idx 4)
    const h1Bars = makeSeries("1h", [
      ["64000", "63500"],
      ["64200", "63600"], // swing high 64200 (confirmBars=1)
      ["63900", "62000"],
      ["63800", "61000"], // isolated swing low 61000 (not matched by 4h/1d)
      ["63700", "61500"],
    ]);

    // 4h swing high = 64420 (within 0.3427% <= 0.35% of 64200!)
    const h4Bars = makeSeries("4h", [
      ["64100", "63000"],
      ["64420", "63100"], // swing high 64420 (confirmBars=1)
      ["64000", "63200"],
    ]);

    // 1d empty -> only [1h, 4h] available
    const cutoffTs = h4Bars[2]!.tsAvailable;
    const primary15m = makeSeries("15m", [["64000", "63800"]], cutoffTs - TF_MS["15m"]);

    const ctx = createPluginReadonlyContext(
      makeMtfView({
        primaryTimeframe: "15m",
        primaryBars: primary15m,
        extraTimeframeBars: {
          "1h": h1Bars,
          "4h": h4Bars,
          "1d": [],
        },
        cutoffTs,
      }),
    );

    const res = confluenceBandPlugin.compute(ctx, {
      timeframeGroup: "1h,4h,1d",
      confirmBars: 1,
      clusterTolerancePct: assertDecimalStr("0.35"),
      minTimeframes: 2,
      maxBands: 8,
    });

    expect(res.overlays).toHaveLength(1);
    const band = res.overlays![0]!;
    expect(band.kind).toBe("confluence_band");
    expect(band.title).toBe("MTF Confluence [1h, 4h] (64200–64420)");
    expect(band.geometry).toEqual({
      kind: "confluence_band",
      lowerPrice: "64200",
      upperPrice: "64420",
      startTs: h4Bars[2]!.tsEvent,
      constituentIds: [
        `swing-high:1h:${h1Bars[1]!.tsEvent}`,
        `swing-high:4h:${h4Bars[1]!.tsEvent}`,
      ],
    });

    // Tightening tolerance to 0.20% separates 64200 and 64420 (0.34% apart) -> 0 bands
    const tightRes = confluenceBandPlugin.compute(ctx, {
      timeframeGroup: "1h,4h,1d",
      confirmBars: 1,
      clusterTolerancePct: assertDecimalStr("0.2"),
      minTimeframes: 2,
    });
    expect(tightRes.overlays).toEqual([]);
  });

  it("excludes unclosed or in-progress HTF bars and stays invariant when future HTF bars are appended", () => {
    const h1Bars = makeSeries("1h", [
      ["64000", "63500"],
      ["64200", "63600"], // 1h swing high 64200
      ["63900", "63400"],
    ]);

    // First 2 4h bars close BEFORE cutoffTs; 3rd 4h bar is STILL IN PROGRESS at cutoffTs!
    // If the 3rd 4h bar leaked, it would confirm the 4h swing high at idx=1 (64400) and create a confluence band!
    const h4Bars = makeSeries("4h", [
      ["64100", "63000"],
      ["64400", "63100"], // swing high candidate, needs bar 2 to close to confirm!
      ["64000", "63200"],
    ]);

    // Cutoff is after all 3 1h bars close (BASE_TS + 3h), while 4h bar[0] closed at 4h (wait: shift h4 earlier so bar[0] & bar[1] closed, bar[2] still open!)
    const h4Earlier = makeSeries(
      "4h",
      [
        ["64100", "63000"],
        ["64400", "63100"],
        ["64000", "63200"],
      ],
      BASE_TS - 2 * TF_MS["4h"],
    );
    // h4Earlier[0] closes at BASE_TS - 4h
    // h4Earlier[1] closes at BASE_TS
    // h4Earlier[2] closes at BASE_TS + 4h -> at cutoffTs = BASE_TS + 3h, h4Earlier[2] is STILL OPEN!
    const cutoffTs = BASE_TS + 3 * TF_MS["1h"];
    const primary15m = makeSeries("15m", [["64000", "63800"]], cutoffTs - TF_MS["15m"]);

    // Even if an unclosed or premature-tsAvailable 4h bar[2] is present in raw extraTimeframeBars,
    // createPluginReadonlyContext + confluenceBand must NOT see it!
    const leakyH4Bar2: BarRecord = {
      ...h4Earlier[2]!,
      tsAvailable: cutoffTs, // sneaky premature tsAvailable, even though bar closes at BASE_TS + 4h > cutoffTs
      isClosed: true,
    };

    const viewBefore4hClose = makeMtfView({
      primaryTimeframe: "15m",
      primaryBars: primary15m,
      extraTimeframeBars: {
        "1h": h1Bars,
        "4h": [h4Earlier[0]!, h4Earlier[1]!, leakyH4Bar2],
      },
      cutoffTs,
    });

    const beforeRes = confluenceBandPlugin.compute(
      createPluginReadonlyContext(viewBefore4hClose),
      { timeframeGroup: "1h,4h,1d", confirmBars: 1 },
    );
    expect(beforeRes.overlays).toEqual([]);

    // Also appending future closed 4h bars past cutoffTs must leave result at cutoffTs unchanged
    const futureExtendedRes = confluenceBandPlugin.compute(
      createPluginReadonlyContext({
        ...viewBefore4hClose,
        extraTimeframeBars: {
          "1h": h1Bars,
          "4h": [h4Earlier[0]!, h4Earlier[1]!, h4Earlier[2]!],
        },
      }),
      { timeframeGroup: "1h,4h,1d", confirmBars: 1 },
    );
    expect(futureExtendedRes).toEqual(beforeRes);

    // Once cutoffTs advances to BASE_TS + 4h (after h4Earlier[2] actually closes), the band appears!
    const afterCloseCutoff = BASE_TS + TF_MS["4h"];
    const afterRes = confluenceBandPlugin.compute(
      createPluginReadonlyContext(
        makeMtfView({
          primaryTimeframe: "15m",
          primaryBars: makeSeries("15m", [["64000", "63800"]], afterCloseCutoff - TF_MS["15m"]),
          extraTimeframeBars: {
            "1h": h1Bars,
            "4h": h4Earlier,
          },
          cutoffTs: afterCloseCutoff,
        }),
      ),
      { timeframeGroup: "1h,4h,1d", confirmBars: 1 },
    );
    expect(afterRes.overlays).toHaveLength(1);
    expect(afterRes.overlays![0]!.title).toBe("MTF Confluence [1h, 4h] (64200–64400)");
  });

  it("caps bands to maxBands preferring higher timeframe count and recency, and validates params", () => {
    // 1h + 4h form two bands: one near 50000 and one near 52000; 1d joins only the 52000 band (3-TF confluence!)
    const h1Bars = makeSeries("1h", [
      ["49900", "49500"],
      ["50000", "49600"], // H1a = 50000
      ["49950", "49600"],
      ["51800", "51000"],
      ["52000", "51100"], // H1b = 52000
      ["51900", "51200"],
    ]);
    const h4Bars = makeSeries(
      "4h",
      [
        ["49950", "49500"],
        ["50050", "49600"], // H4a = 50050
        ["49900", "49500"],
        ["51850", "51000"],
        ["52050", "51100"], // H4b = 52050
        ["51800", "51200"],
      ],
      BASE_TS - 24 * TF_MS["4h"],
    );
    const d1Bars = makeSeries(
      "1d",
      [
        ["51900", "51000"],
        ["52100", "51100"], // D1b = 52100 (joins 52000 band -> 3 TFs!)
        ["51850", "51200"],
      ],
      BASE_TS - 4 * TF_MS["1d"],
    );

    const cutoffTs = h1Bars[5]!.tsAvailable;
    const ctx = createPluginReadonlyContext(
      makeMtfView({
        primaryTimeframe: "15m",
        primaryBars: makeSeries("15m", [["52000", "51900"]], cutoffTs - TF_MS["15m"]),
        extraTimeframeBars: { "1h": h1Bars, "4h": h4Bars, "1d": d1Bars },
        cutoffTs,
      }),
    );

    const capped = confluenceBandPlugin.compute(ctx, {
      timeframeGroup: "1h,4h,1d",
      confirmBars: 1,
      clusterTolerancePct: assertDecimalStr("0.35"),
      minTimeframes: 2,
      maxBands: 1,
    });
    expect(capped.overlays).toHaveLength(1);
    expect(capped.overlays![0]!.title).toBe("MTF Confluence [1h, 4h, 1d] (52000–52100)");

    expect(() =>
      confluenceBandPlugin.compute(ctx, { timeframeGroup: "5m,15m,1h" as "1h,4h,1d" }),
    ).toThrow(RangeError);
    expect(() =>
      confluenceBandPlugin.compute(ctx, { clusterTolerancePct: assertDecimalStr("0.01") }),
    ).toThrow(RangeError);
    expect(() => confluenceBandPlugin.compute(ctx, { minTimeframes: 4 })).toThrow(RangeError);
    expect(() => confluenceBandPlugin.compute(ctx, { maxBands: 0 })).toThrow(RangeError);
  });
});
