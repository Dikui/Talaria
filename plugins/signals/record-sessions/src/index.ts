import { Decimal } from "decimal.js";
import { assertDecimalStr, type BarRecord, type DecimalStr } from "@talaria/types";
import {
  isBarVisibleInContext,
  type PluginComputedResult,
  type PluginManifest,
  type PluginReadonlyContext,
  type PluginSeriesPoint,
  type PluginSignalEmission,
  type TalariaPlugin,
} from "@talaria/plugin-sdk";

export const PLUGIN_RECORD_SESSIONS_ID = "signal.record-sessions" as const;

export interface RecordSessionsParams {
  readonly threshold?: number;
  readonly maxThreshold?: number;
  readonly maxSidewaysBars?: number;
  readonly resetPullbackAtrMult?: DecimalStr;
  readonly atrLength?: number;
}

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

const DEFAULT_THRESHOLD = 8;
const DEFAULT_MAX_THRESHOLD = 10;
const DEFAULT_MAX_SIDEWAYS_BARS = 3;
const DEFAULT_RESET_PULLBACK_ATR_MULT = assertDecimalStr("1.5");
const DEFAULT_ATR_LENGTH = 14;

interface ResolvedRecordParams {
  readonly threshold: number;
  readonly maxThreshold: number;
  readonly maxSidewaysBars: number;
  readonly resetPullbackAtrMult: InstanceType<typeof FinDecimal>;
  readonly atrLength: number;
}

function validateInt(name: string, val: number, min: number, max: number): void {
  if (!Number.isInteger(val) || val < min || val > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}, got: ${val}`);
  }
}

function resolveParams(params: RecordSessionsParams = {}): ResolvedRecordParams {
  const threshold = params.threshold ?? DEFAULT_THRESHOLD;
  const maxThreshold = params.maxThreshold ?? DEFAULT_MAX_THRESHOLD;
  const maxSidewaysBars = params.maxSidewaysBars ?? DEFAULT_MAX_SIDEWAYS_BARS;
  const atrLength = params.atrLength ?? DEFAULT_ATR_LENGTH;

  validateInt("threshold", threshold, 5, 20);
  validateInt("maxThreshold", maxThreshold, 6, 25);
  if (maxThreshold < threshold) {
    throw new RangeError(`maxThreshold (${maxThreshold}) must be >= threshold (${threshold})`);
  }
  validateInt("maxSidewaysBars", maxSidewaysBars, 0, 6);
  validateInt("atrLength", atrLength, 5, 50);

  const multStr = assertDecimalStr(
    params.resetPullbackAtrMult ?? DEFAULT_RESET_PULLBACK_ATR_MULT,
  );
  const resetPullbackAtrMult = new FinDecimal(multStr);
  if (resetPullbackAtrMult.lt("0.5") || resetPullbackAtrMult.gt("5")) {
    throw new RangeError(`resetPullbackAtrMult must be between 0.5 and 5, got: ${multStr}`);
  }

  return {
    threshold,
    maxThreshold,
    maxSidewaysBars,
    resetPullbackAtrMult,
    atrLength,
  };
}

function computeTrueRanges(bars: readonly BarRecord[]): readonly InstanceType<typeof FinDecimal>[] {
  const trs: InstanceType<typeof FinDecimal>[] = [];
  for (let i = 0; i < bars.length; i += 1) {
    const cur = bars[i]!;
    const h = new FinDecimal(assertDecimalStr(cur.high));
    const l = new FinDecimal(assertDecimalStr(cur.low));
    const hl = h.minus(l);
    if (i === 0) {
      trs.push(hl);
    } else {
      const prevClose = new FinDecimal(assertDecimalStr(bars[i - 1]!.close));
      trs.push(Decimal.max(hl, h.minus(prevClose).abs(), l.minus(prevClose).abs()));
    }
  }
  return trs;
}

function priorAtr(
  trs: readonly InstanceType<typeof FinDecimal>[],
  index: number,
  atrLength: number,
): InstanceType<typeof FinDecimal> {
  if (index === 0) {
    return trs[0]!;
  }
  const start = Math.max(0, index - atrLength);
  const count = index - start;
  let sum = new FinDecimal("0");
  for (let k = start; k < index; k += 1) {
    sum = sum.plus(trs[k]!);
  }
  return sum.dividedBy(String(count));
}

export const RECORD_SESSIONS_MANIFEST: PluginManifest = {
  id: PLUGIN_RECORD_SESSIONS_ID,
  version: "0.1.0",
  kind: "signal",
  displayName: "Record Sessions (Sakata Count)",
  description:
    "Counts consecutive record highs/lows (Sakata 8-10 rule) allowing small sideways pauses while resetting on deep counter-moves.",
  paramsSchema: {
    threshold: {
      type: "integer",
      label: "Extreme Threshold",
      description: "Consecutive record highs/lows count at which extreme overbought/oversold alerts begin.",
      defaultValue: DEFAULT_THRESHOLD,
      min: 5,
      max: 20,
    },
    maxThreshold: {
      type: "integer",
      label: "Max Threshold",
      description: "Upper bound of the Sakata extreme count window (e.g., 8 to 10).",
      defaultValue: DEFAULT_MAX_THRESHOLD,
      min: 6,
      max: 25,
    },
    maxSidewaysBars: {
      type: "integer",
      label: "Max Sideways Bars",
      description: "Maximum non-record bars tolerated before resetting the count.",
      defaultValue: DEFAULT_MAX_SIDEWAYS_BARS,
      min: 0,
      max: 6,
    },
    resetPullbackAtrMult: {
      type: "decimal",
      label: "Reset Pullback (ATR Mult)",
      description: "Counter-move exceeding this multiple of ATR relieves the extreme and resets the count.",
      defaultValue: DEFAULT_RESET_PULLBACK_ATR_MULT,
      min: assertDecimalStr("0.5"),
      max: assertDecimalStr("5"),
    },
    atrLength: {
      type: "integer",
      label: "ATR Length",
      description: "Lookback length used to compute ATR for pullback reset evaluation.",
      defaultValue: DEFAULT_ATR_LENGTH,
      min: 5,
      max: 50,
    },
  },
  seriesSchema: {
    recordHighCount: {
      label: "Record High Count",
      pane: "subpane",
      style: "histogram",
    },
    recordLowCount: {
      label: "Record Low Count",
      pane: "subpane",
      style: "histogram",
    },
  },
  signalsSchema: {
    record_highs_extreme: {
      label: "Record Highs Extreme (8-10)",
      direction: "bearish",
      description: "Consecutive record highs reached extreme count; avoid chasing longs and watch for reversal.",
    },
    record_lows_extreme: {
      label: "Record Lows Extreme (8-10)",
      direction: "bullish",
      description: "Consecutive record lows reached extreme count; avoid panic selling and watch for reversal.",
    },
  },
  dataRequirements: {},
};

export const recordSessionsPlugin: TalariaPlugin<RecordSessionsParams, PluginComputedResult> = {
  manifest: RECORD_SESSIONS_MANIFEST,

  validateParams(params: RecordSessionsParams = {}): void {
    resolveParams(params);
  },

  compute(ctx: PluginReadonlyContext, params: RecordSessionsParams = {}): PluginComputedResult {
    const resolved = resolveParams(params);

    const bars = ctx.bars
      .filter((bar) => isBarVisibleInContext(bar, ctx))
      .slice()
      .sort((a, b) => a.tsEvent - b.tsEvent);

    if (bars.length === 0) {
      return {
        series: { recordHighCount: [], recordLowCount: [] },
        signals: [],
      };
    }

    const trs = computeTrueRanges(bars);
    const highPoints: PluginSeriesPoint[] = [];
    const lowPoints: PluginSeriesPoint[] = [];
    const signals: PluginSignalEmission[] = [];

    let highCount = 1;
    let peakHigh = new FinDecimal(assertDecimalStr(bars[0]!.high));
    let pullbackLowDuringHigh = new FinDecimal(assertDecimalStr(bars[0]!.low));
    let sidewaysHighBars = 0;
    let highAlertEmittedInCycle = false;

    let lowCount = 1;
    let troughLow = new FinDecimal(assertDecimalStr(bars[0]!.low));
    let bounceHighDuringLow = new FinDecimal(assertDecimalStr(bars[0]!.high));
    let sidewaysLowBars = 0;
    let lowAlertEmittedInCycle = false;

    highPoints.push({ tsEvent: bars[0]!.tsEvent, value: assertDecimalStr("1") });
    lowPoints.push({ tsEvent: bars[0]!.tsEvent, value: assertDecimalStr("-1") });

    for (let i = 1; i < bars.length; i += 1) {
      const bar = bars[i]!;
      const barHigh = new FinDecimal(assertDecimalStr(bar.high));
      const barLow = new FinDecimal(assertDecimalStr(bar.low));
      const closeStr = assertDecimalStr(bar.close);
      const atr = priorAtr(trs, i, resolved.atrLength);
      const resetDistance = resolved.resetPullbackAtrMult.times(atr);

      // Update record-high state
      if (barHigh.gt(peakHigh)) {
        highCount += 1;
        peakHigh = barHigh;
        pullbackLowDuringHigh = barLow;
        sidewaysHighBars = 0;

        if (
          !highAlertEmittedInCycle &&
          highCount >= resolved.threshold &&
          highCount <= resolved.maxThreshold
        ) {
          highAlertEmittedInCycle = true;
          signals.push({
            signalName: "record_highs_extreme",
            tsEvent: bar.tsEvent,
            price: closeStr,
            direction: "bearish",
            metadata: {
              patternFamily: "record_session",
              confirmationState: "confirmed",
              invalidationPrice: assertDecimalStr(peakHigh.toFixed()),
              trendContext: "uptrend",
              count: String(highCount),
            },
          });
        }
      } else {
        if (barLow.lt(pullbackLowDuringHigh)) {
          pullbackLowDuringHigh = barLow;
        }
        const pullback = peakHigh.minus(pullbackLowDuringHigh);
        const deepPullback = atr.gt("0") && pullback.gt(resetDistance);
        const tooManySideways = sidewaysHighBars + 1 > resolved.maxSidewaysBars;

        if (deepPullback || tooManySideways) {
          highCount = 1;
          peakHigh = barHigh;
          pullbackLowDuringHigh = barLow;
          sidewaysHighBars = 0;
          highAlertEmittedInCycle = false;
        } else {
          sidewaysHighBars += 1;
        }
      }

      // Update record-low state
      if (barLow.lt(troughLow)) {
        lowCount += 1;
        troughLow = barLow;
        bounceHighDuringLow = barHigh;
        sidewaysLowBars = 0;

        if (
          !lowAlertEmittedInCycle &&
          lowCount >= resolved.threshold &&
          lowCount <= resolved.maxThreshold
        ) {
          lowAlertEmittedInCycle = true;
          signals.push({
            signalName: "record_lows_extreme",
            tsEvent: bar.tsEvent,
            price: closeStr,
            direction: "bullish",
            metadata: {
              patternFamily: "record_session",
              confirmationState: "confirmed",
              invalidationPrice: assertDecimalStr(troughLow.toFixed()),
              trendContext: "downtrend",
              count: String(lowCount),
            },
          });
        }
      } else {
        if (barHigh.gt(bounceHighDuringLow)) {
          bounceHighDuringLow = barHigh;
        }
        const bounce = bounceHighDuringLow.minus(troughLow);
        const deepBounce = atr.gt("0") && bounce.gt(resetDistance);
        const tooManySideways = sidewaysLowBars + 1 > resolved.maxSidewaysBars;

        if (deepBounce || tooManySideways) {
          lowCount = 1;
          troughLow = barLow;
          bounceHighDuringLow = barHigh;
          sidewaysLowBars = 0;
          lowAlertEmittedInCycle = false;
        } else {
          sidewaysLowBars += 1;
        }
      }

      highPoints.push({
        tsEvent: bar.tsEvent,
        value: assertDecimalStr(String(highCount)),
      });
      lowPoints.push({
        tsEvent: bar.tsEvent,
        value: assertDecimalStr(String(-lowCount)),
      });
    }

    return {
      series: {
        recordHighCount: highPoints,
        recordLowCount: lowPoints,
      },
      signals,
    };
  },
};

export const plugin = recordSessionsPlugin;
