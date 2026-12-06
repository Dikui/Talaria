import { Decimal } from "decimal.js";
import { assertDecimalStr, type DecimalStr } from "@talaria/types";
import type {
  ChartOverlayPrimitive,
  PluginComputedResult,
  PluginManifest,
  PluginReadonlyContext,
  PluginSeriesPoint,
  TalariaPlugin,
} from "@talaria/plugin-sdk";

export const PLUGIN_MACD_ID = "indicator.macd" as const;

export interface MacdParams {
  readonly fastPeriod?: number;
  readonly slowPeriod?: number;
  readonly signalPeriod?: number;
}

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

type FinDec = InstanceType<typeof FinDecimal>;

const ZERO = new FinDecimal("0");
const ONE = new FinDecimal("1");
const TWO = new FinDecimal("2");

function formatDecimal(value: FinDec): DecimalStr {
  if (!value.isFinite()) {
    throw new RangeError(`Non-finite MACD result: ${value.toString()}`);
  }
  return assertDecimalStr(value.isZero() ? "0" : value.toFixed());
}

function validateIntRange(name: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(
      `MACD ${name} must be an integer between ${min} and ${max}, got: ${value}`,
    );
  }
}

function createEmaStepper(period: number): (input: FinDec) => FinDec | null {
  const periodDec = new FinDecimal(String(period));
  const alpha = TWO.dividedBy(periodDec.plus(ONE));
  const oneMinusAlpha = ONE.minus(alpha);
  let count = 0;
  let sum = ZERO;
  let prevEma: FinDec | null = null;

  return (input: FinDec): FinDec | null => {
    count += 1;
    if (count < period) {
      sum = sum.plus(input);
      return null;
    }
    if (count === period) {
      sum = sum.plus(input);
      prevEma = sum.dividedBy(periodDec);
      return prevEma;
    }
    prevEma = input.times(alpha).plus(prevEma!.times(oneMinusAlpha));
    return prevEma;
  };
}

const DEFAULT_FAST_PERIOD = 12;
const DEFAULT_SLOW_PERIOD = 26;
const DEFAULT_SIGNAL_PERIOD = 9;
const MIN_FAST_PERIOD = 2;
const MAX_FAST_PERIOD = 200;
const MIN_SLOW_PERIOD = 2;
const MAX_SLOW_PERIOD = 500;
const MIN_SIGNAL_PERIOD = 1;
const MAX_SIGNAL_PERIOD = 200;

export const MACD_MANIFEST: PluginManifest = {
  id: PLUGIN_MACD_ID,
  version: "0.1.0",
  kind: "indicator",
  displayName: "Moving Average Convergence Divergence",
  description:
    "Lookahead-free MACD line, signal EMA, and histogram computed over closed bar closes.",
  paramsSchema: {
    fastPeriod: {
      type: "integer",
      label: "Fast Period",
      description: "Fast EMA period.",
      defaultValue: DEFAULT_FAST_PERIOD,
      min: MIN_FAST_PERIOD,
      max: MAX_FAST_PERIOD,
    },
    slowPeriod: {
      type: "integer",
      label: "Slow Period",
      description: "Slow EMA period (must exceed fastPeriod).",
      defaultValue: DEFAULT_SLOW_PERIOD,
      min: MIN_SLOW_PERIOD,
      max: MAX_SLOW_PERIOD,
    },
    signalPeriod: {
      type: "integer",
      label: "Signal Period",
      description: "EMA smoothing period applied to the MACD line.",
      defaultValue: DEFAULT_SIGNAL_PERIOD,
      min: MIN_SIGNAL_PERIOD,
      max: MAX_SIGNAL_PERIOD,
    },
  },
  seriesSchema: {
    macd: {
      label: "MACD",
      pane: "subpane",
      style: "line",
    },
    signal: {
      label: "Signal",
      pane: "subpane",
      style: "line",
    },
    histogram: {
      label: "Histogram",
      pane: "subpane",
      style: "histogram",
    },
  },
};

function resolveAndValidateMacdParams(params: MacdParams = {}): {
  readonly fastPeriod: number;
  readonly slowPeriod: number;
  readonly signalPeriod: number;
} {
  const fastPeriod = params.fastPeriod ?? DEFAULT_FAST_PERIOD;
  const slowPeriod = params.slowPeriod ?? DEFAULT_SLOW_PERIOD;
  const signalPeriod = params.signalPeriod ?? DEFAULT_SIGNAL_PERIOD;

  validateIntRange("fastPeriod", fastPeriod, MIN_FAST_PERIOD, MAX_FAST_PERIOD);
  validateIntRange("slowPeriod", slowPeriod, MIN_SLOW_PERIOD, MAX_SLOW_PERIOD);
  validateIntRange("signalPeriod", signalPeriod, MIN_SIGNAL_PERIOD, MAX_SIGNAL_PERIOD);

  if (fastPeriod >= slowPeriod) {
    throw new RangeError(
      `MACD fastPeriod (${fastPeriod}) must be strictly less than slowPeriod (${slowPeriod})`,
    );
  }

  return { fastPeriod, slowPeriod, signalPeriod };
}

export const macdPlugin: TalariaPlugin<MacdParams, PluginComputedResult> = {
  manifest: MACD_MANIFEST,

  validateParams(params: MacdParams = {}): void {
    resolveAndValidateMacdParams(params);
  },

  compute(ctx: PluginReadonlyContext, params: MacdParams = {}): PluginComputedResult {
    const { fastPeriod, slowPeriod, signalPeriod } = resolveAndValidateMacdParams(params);

    const bars = ctx.bars
      .filter((bar) => bar.isClosed && bar.tsAvailable <= ctx.cutoffTs)
      .slice()
      .sort((a, b) => a.tsEvent - b.tsEvent);

    const stepFast = createEmaStepper(fastPeriod);
    const stepSlow = createEmaStepper(slowPeriod);
    const stepSignal = createEmaStepper(signalPeriod);

    const macdPoints: PluginSeriesPoint[] = [];
    const signalPoints: PluginSeriesPoint[] = [];
    const histogramPoints: PluginSeriesPoint[] = [];

    for (const bar of bars) {
      const closeDec = new FinDecimal(assertDecimalStr(bar.close));
      const fastVal = stepFast(closeDec);
      const slowVal = stepSlow(closeDec);

      if (fastVal === null || slowVal === null) {
        macdPoints.push({ tsEvent: bar.tsEvent, value: null });
        signalPoints.push({ tsEvent: bar.tsEvent, value: null });
        histogramPoints.push({ tsEvent: bar.tsEvent, value: null });
        continue;
      }

      const macdVal = fastVal.minus(slowVal);
      macdPoints.push({ tsEvent: bar.tsEvent, value: formatDecimal(macdVal) });

      const signalVal = stepSignal(macdVal);
      if (signalVal === null) {
        signalPoints.push({ tsEvent: bar.tsEvent, value: null });
        histogramPoints.push({ tsEvent: bar.tsEvent, value: null });
        continue;
      }

      const histVal = macdVal.minus(signalVal);
      signalPoints.push({ tsEvent: bar.tsEvent, value: formatDecimal(signalVal) });
      histogramPoints.push({ tsEvent: bar.tsEvent, value: formatDecimal(histVal) });
    }

    return {
      series: {
        macd: macdPoints,
        signal: signalPoints,
        histogram: histogramPoints,
      },
      overlays: [],
    };
  },

  describeChartOverlays(output: PluginComputedResult): readonly ChartOverlayPrimitive[] {
    return output.overlays ?? [];
  },
};

export const plugin = macdPlugin;
export default macdPlugin;
