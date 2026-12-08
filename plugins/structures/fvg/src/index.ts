import { Decimal } from "decimal.js";
import { assertDecimalStr, cmpDec, type DecimalStr } from "@talaria/types";
import type {
  ChartOverlayPrimitive,
  PluginComputedResult,
  PluginManifest,
  PluginReadonlyContext,
  TalariaPlugin,
} from "@talaria/plugin-sdk";

export const PLUGIN_FVG_ID = "structure.fvg" as const;

export interface FvgParams {
  readonly minGapPct?: DecimalStr;
  readonly onlyUnfilled?: boolean;
}

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

const DEFAULT_MIN_GAP_PCT = assertDecimalStr("0");
const MAX_GAP_PCT = assertDecimalStr("100");
const DEFAULT_ONLY_UNFILLED = true;

export const FVG_MANIFEST: PluginManifest = {
  id: PLUGIN_FVG_ID,
  version: "0.1.0",
  kind: "structure",
  displayName: "Fair Value Gap (FVG)",
  description: "3-bar fair value gap horizontal zones using closed bars up to cutoffTs.",
  paramsSchema: {
    minGapPct: {
      type: "decimal",
      label: "Minimum Gap %",
      description: "Minimum gap width as a percentage of the origin bar edge price.",
      defaultValue: DEFAULT_MIN_GAP_PCT,
      min: DEFAULT_MIN_GAP_PCT,
      max: MAX_GAP_PCT,
    },
    onlyUnfilled: {
      type: "boolean",
      label: "Only Unfilled",
      description: "When true, excludes fair value gaps completely filled by subsequent closed bars.",
      defaultValue: DEFAULT_ONLY_UNFILLED,
    },
  },
  dataRequirements: {},
};

function computeGapPct(
  lowerPrice: DecimalStr,
  upperPrice: DecimalStr,
  referencePrice: DecimalStr,
): InstanceType<typeof FinDecimal> {
  const ref = new FinDecimal(referencePrice);
  if (ref.lte("0")) {
    return new FinDecimal("0");
  }
  const diff = new FinDecimal(upperPrice).minus(new FinDecimal(lowerPrice));
  return diff.dividedBy(ref).times("100");
}

export const fvgPlugin: TalariaPlugin<FvgParams, PluginComputedResult> = {
  manifest: FVG_MANIFEST,

  compute(ctx: PluginReadonlyContext, params: FvgParams = {}): PluginComputedResult {
    const minGapPctStr = assertDecimalStr(params.minGapPct ?? DEFAULT_MIN_GAP_PCT);
    const minGapPct = new FinDecimal(minGapPctStr);
    if (minGapPct.lt("0") || minGapPct.gt("100")) {
      throw new RangeError(`minGapPct must be between 0 and 100, got: ${minGapPctStr}`);
    }
    const onlyUnfilled = params.onlyUnfilled ?? DEFAULT_ONLY_UNFILLED;

    const bars = ctx.bars
      .filter((bar) => bar.isClosed && bar.tsAvailable <= ctx.cutoffTs)
      .slice()
      .sort((a, b) => a.tsEvent - b.tsEvent);

    const overlays: ChartOverlayPrimitive[] = [];

    for (let i = 2; i < bars.length; i += 1) {
      const b0 = bars[i - 2]!;
      const b1 = bars[i - 1]!;
      const b2 = bars[i]!;

      const b0High = assertDecimalStr(b0.high);
      const b0Low = assertDecimalStr(b0.low);
      const b2High = assertDecimalStr(b2.high);
      const b2Low = assertDecimalStr(b2.low);

      if (cmpDec(b2Low, b0High) > 0) {
        const lowerPrice = b0High;
        const upperPrice = b2Low;
        const gapPct = computeGapPct(lowerPrice, upperPrice, b0High);
        if (gapPct.gte(minGapPct)) {
          let filledTs: number | undefined;
          for (let k = i + 1; k < bars.length; k += 1) {
            if (cmpDec(assertDecimalStr(bars[k]!.low), lowerPrice) <= 0) {
              filledTs = bars[k]!.tsEvent;
              break;
            }
          }
          if (!onlyUnfilled || filledTs === undefined) {
            overlays.push({
              key: `fvg-bullish:${ctx.instrument.instrumentId}:${ctx.timeframe}:${b1.tsEvent}`,
              kind: "zone",
              title: `Bullish FVG (${lowerPrice}-${upperPrice})`,
              timeframe: ctx.timeframe,
              geometry: {
                kind: "zone",
                lowerPrice,
                upperPrice,
                startTs: b0.tsEvent,
                ...(filledTs !== undefined ? { endTs: filledTs } : {}),
              },
            });
          }
        }
      } else if (cmpDec(b2High, b0Low) < 0) {
        const lowerPrice = b2High;
        const upperPrice = b0Low;
        const gapPct = computeGapPct(lowerPrice, upperPrice, b0Low);
        if (gapPct.gte(minGapPct)) {
          let filledTs: number | undefined;
          for (let k = i + 1; k < bars.length; k += 1) {
            if (cmpDec(assertDecimalStr(bars[k]!.high), upperPrice) >= 0) {
              filledTs = bars[k]!.tsEvent;
              break;
            }
          }
          if (!onlyUnfilled || filledTs === undefined) {
            overlays.push({
              key: `fvg-bearish:${ctx.instrument.instrumentId}:${ctx.timeframe}:${b1.tsEvent}`,
              kind: "zone",
              title: `Bearish FVG (${lowerPrice}-${upperPrice})`,
              timeframe: ctx.timeframe,
              geometry: {
                kind: "zone",
                lowerPrice,
                upperPrice,
                startTs: b0.tsEvent,
                ...(filledTs !== undefined ? { endTs: filledTs } : {}),
              },
            });
          }
        }
      }
    }

    return { overlays };
  },

  describeChartOverlays(output: PluginComputedResult): readonly ChartOverlayPrimitive[] {
    return output.overlays ?? [];
  },
};

export const plugin = fvgPlugin;
export default fvgPlugin;
