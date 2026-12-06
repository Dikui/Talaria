import { Decimal } from "decimal.js";
import { assertDecimalStr, type DecimalStr } from "@talaria/types";
import type {
  PluginComputedResult,
  PluginManifest,
  PluginReadonlyContext,
  PluginSignalEmission,
  TalariaPlugin,
} from "@talaria/plugin-sdk";

export const PLUGIN_MACD_CROSS_ID = "signal.macd-cross" as const;

export interface MacdCrossParams {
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

const DEFAULT_FAST_PERIOD = 12;
const DEFAULT_SLOW_PERIOD = 26;
const DEFAULT_SIGNAL_PERIOD = 9;
const MIN_FAST_PERIOD = 2;
const MAX_FAST_PERIOD = 200;
const MIN_SLOW_PERIOD = 3;
const MAX_SLOW_PERIOD = 500;
const MIN_SIGNAL_PERIOD = 1;
const MAX_SIGNAL_PERIOD = 200;

function formatDecimal(value: FinDec): DecimalStr {
  if (!value.isFinite()) {
    throw new RangeError(`Non-finite MACD Cross result: ${value.toString()}`);
  }
  return assertDecimalStr(value.isZero() ? "0" : value.toFixed());
}

function validateIntRange(name: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(
      `MACD Cross ${name} must be an integer between ${min} and ${max}, got: ${value}`,
    );
  }
}

function resolveAndValidateParams(params: MacdCrossParams = {}): {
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
      `MACD Cross fastPeriod (${fastPeriod}) must be strictly less than slowPeriod (${slowPeriod})`,
    );
  }

  return { fastPeriod, slowPeriod, signalPeriod };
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

export const MACD_CROSS_MANIFEST: PluginManifest = {
  id: PLUGIN_MACD_CROSS_ID,
  version: "0.1.0",
  kind: "signal",
  displayName: "MACD Cross",
  description:
    "Emits bullish or bearish crossover signals when the MACD line crosses the signal line on the latest closed bar.",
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
  signalsSchema: {
    macd_cross_bullish: {
      label: "Bullish MACD Cross",
      direction: "bullish",
      description: "MACD line crosses above the signal line on the latest closed bar.",
    },
    macd_cross_bearish: {
      label: "Bearish MACD Cross",
      direction: "bearish",
      description: "MACD line crosses below the signal line on the latest closed bar.",
    },
  },
};

export const macdCrossPlugin: TalariaPlugin<MacdCrossParams, PluginComputedResult> = {
  manifest: MACD_CROSS_MANIFEST,

  validateParams(params: MacdCrossParams = {}): void {
    resolveAndValidateParams(params);
  },

  compute(ctx: PluginReadonlyContext, params: MacdCrossParams = {}): PluginComputedResult {
    const { fastPeriod, slowPeriod, signalPeriod } = resolveAndValidateParams(params);

    const bars = ctx.bars
      .filter((bar) => bar.isClosed && bar.tsAvailable <= ctx.cutoffTs)
      .slice()
      .sort((a, b) => a.tsEvent - b.tsEvent);

    if (bars.length < slowPeriod + signalPeriod) {
      return { signals: [] };
    }

    const stepFast = createEmaStepper(fastPeriod);
    const stepSlow = createEmaStepper(slowPeriod);
    const stepSignal = createEmaStepper(signalPeriod);

    let prevMacd: FinDec | null = null;
    let prevSignal: FinDec | null = null;
    let currMacd: FinDec | null = null;
    let currSignal: FinDec | null = null;

    for (const bar of bars) {
      prevMacd = currMacd;
      prevSignal = currSignal;

      const closeDec = new FinDecimal(assertDecimalStr(bar.close));
      const fastVal = stepFast(closeDec);
      const slowVal = stepSlow(closeDec);

      if (fastVal === null || slowVal === null) {
        currMacd = null;
        currSignal = null;
        continue;
      }

      currMacd = fastVal.minus(slowVal);
      currSignal = stepSignal(currMacd);
    }

    if (
      prevMacd === null ||
      prevSignal === null ||
      currMacd === null ||
      currSignal === null
    ) {
      return { signals: [] };
    }

    const lastBar = bars[bars.length - 1]!;
    const lastClose = assertDecimalStr(lastBar.close);
    const currHist = currMacd.minus(currSignal);
    const signals: PluginSignalEmission[] = [];

    if (prevMacd.lte(prevSignal) && currMacd.gt(currSignal)) {
      signals.push({
        signalName: "macd_cross_bullish",
        tsEvent: lastBar.tsEvent,
        price: lastClose,
        direction: "bullish",
        metadata: {
          macd: formatDecimal(currMacd),
          signal: formatDecimal(currSignal),
          histogram: formatDecimal(currHist),
        },
      });
    } else if (prevMacd.gte(prevSignal) && currMacd.lt(currSignal)) {
      signals.push({
        signalName: "macd_cross_bearish",
        tsEvent: lastBar.tsEvent,
        price: lastClose,
        direction: "bearish",
        metadata: {
          macd: formatDecimal(currMacd),
          signal: formatDecimal(currSignal),
          histogram: formatDecimal(currHist),
        },
      });
    }

    return { signals };
  },
};

export const plugin = macdCrossPlugin;
export default macdCrossPlugin;
