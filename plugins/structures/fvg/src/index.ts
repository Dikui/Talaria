import { Decimal } from "decimal.js";
import { assertDecimalStr, cmpDec, type DecimalStr } from "@talaria/types";
import {
  isBarVisibleInContext,
  type ChartOverlayPrimitive,
  type PluginComputedResult,
  type PluginManifest,
  type PluginReadonlyContext,
  type TalariaPlugin,
} from "@talaria/plugin-sdk";

export const PLUGIN_FVG_ID = "structure.fvg" as const;

export interface FvgParams {
  readonly minGapPct?: DecimalStr;
  readonly onlyUnfilled?: boolean;
  readonly maxDormantZones?: number;
}

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

const DEFAULT_MIN_GAP_PCT = assertDecimalStr("0");
const MAX_GAP_PCT = assertDecimalStr("100");
const DEFAULT_ONLY_UNFILLED = false;
const DEFAULT_MAX_DORMANT_ZONES = 4;
const MIN_MAX_DORMANT_ZONES = 0;
const MAX_DORMANT_ZONES = 50;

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
    maxDormantZones: {
      type: "integer",
      label: "Max Dormant Zones",
      description: "Maximum number of most recent filled fair value gaps kept as dormant context.",
      defaultValue: DEFAULT_MAX_DORMANT_ZONES,
      min: MIN_MAX_DORMANT_ZONES,
      max: MAX_DORMANT_ZONES,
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
    const maxDormantZones = params.maxDormantZones ?? DEFAULT_MAX_DORMANT_ZONES;
    if (
      !Number.isInteger(maxDormantZones) ||
      maxDormantZones < MIN_MAX_DORMANT_ZONES ||
      maxDormantZones > MAX_DORMANT_ZONES
    ) {
      throw new RangeError(
        `maxDormantZones must be an integer between ${MIN_MAX_DORMANT_ZONES} and ${MAX_DORMANT_ZONES}, got: ${maxDormantZones}`,
      );
    }

    const bars = ctx.bars
      .filter((bar) => isBarVisibleInContext(bar, ctx))
      .slice()
      .sort((a, b) => a.tsEvent - b.tsEvent);

    const activeOverlays: ChartOverlayPrimitive[] = [];
    const dormantEntries: {
      readonly filledTs: number;
      readonly originTs: number;
      readonly overlay: ChartOverlayPrimitive;
    }[] = [];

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
          if (filledTs === undefined) {
            activeOverlays.push({
              key: `fvg-bullish:${ctx.instrument.instrumentId}:${ctx.timeframe}:${b1.tsEvent}`,
              kind: "zone",
              title: `Bullish FVG (${lowerPrice}-${upperPrice})`,
              timeframe: ctx.timeframe,
              geometry: {
                kind: "zone",
                lowerPrice,
                upperPrice,
                startTs: b0.tsEvent,
              },
            });
          } else if (!onlyUnfilled && maxDormantZones > 0) {
            dormantEntries.push({
              filledTs,
              originTs: b1.tsEvent,
              overlay: {
                key: `fvg-bullish:${ctx.instrument.instrumentId}:${ctx.timeframe}:${b1.tsEvent}`,
                kind: "zone",
                title: `Bullish FVG (${lowerPrice}-${upperPrice})`,
                timeframe: ctx.timeframe,
                geometry: {
                  kind: "zone",
                  lowerPrice,
                  upperPrice,
                  startTs: b0.tsEvent,
                  endTs: filledTs,
                },
                lifecycle: {
                  level: ctx.timeframe,
                  role: "fvg",
                  status: "dormant",
                  reason: "Filled by closed bar",
                  purposes: [
                    {
                      kind: "observation",
                      description: "Historical filled FVG context",
                    },
                  ],
                },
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
          if (filledTs === undefined) {
            activeOverlays.push({
              key: `fvg-bearish:${ctx.instrument.instrumentId}:${ctx.timeframe}:${b1.tsEvent}`,
              kind: "zone",
              title: `Bearish FVG (${lowerPrice}-${upperPrice})`,
              timeframe: ctx.timeframe,
              geometry: {
                kind: "zone",
                lowerPrice,
                upperPrice,
                startTs: b0.tsEvent,
              },
            });
          } else if (!onlyUnfilled && maxDormantZones > 0) {
            dormantEntries.push({
              filledTs,
              originTs: b1.tsEvent,
              overlay: {
                key: `fvg-bearish:${ctx.instrument.instrumentId}:${ctx.timeframe}:${b1.tsEvent}`,
                kind: "zone",
                title: `Bearish FVG (${lowerPrice}-${upperPrice})`,
                timeframe: ctx.timeframe,
                geometry: {
                  kind: "zone",
                  lowerPrice,
                  upperPrice,
                  startTs: b0.tsEvent,
                  endTs: filledTs,
                },
                lifecycle: {
                  level: ctx.timeframe,
                  role: "fvg",
                  status: "dormant",
                  reason: "Filled by closed bar",
                  purposes: [
                    {
                      kind: "observation",
                      description: "Historical filled FVG context",
                    },
                  ],
                },
              },
            });
          }
        }
      }
    }

    dormantEntries.sort((a, b) => a.filledTs - b.filledTs || a.originTs - b.originTs);
    const keptDormant =
      dormantEntries.length > maxDormantZones
        ? dormantEntries.slice(dormantEntries.length - maxDormantZones)
        : dormantEntries;

    const overlays: ChartOverlayPrimitive[] = [
      ...activeOverlays,
      ...keptDormant.map((entry) => entry.overlay),
    ];

    return { overlays };
  },

  describeChartOverlays(output: PluginComputedResult): readonly ChartOverlayPrimitive[] {
    return output.overlays ?? [];
  },
};

export const plugin = fvgPlugin;
export default fvgPlugin;
