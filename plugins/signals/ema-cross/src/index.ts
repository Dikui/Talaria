import { Decimal } from "decimal.js";
import { assertDecimalStr, type DecimalStr } from "@talaria/types";
import type {
  PluginComputedResult,
  PluginManifest,
  PluginReadonlyContext,
  PluginSignalEmission,
  TalariaPlugin,
} from "@talaria/plugin-sdk";

export const PLUGIN_EMA_CROSS_ID = "signal.ema-cross" as const;

export interface EmaCrossParams {
  readonly fastPeriod?: number;
  readonly slowPeriod?: number;
}

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

type FinDec = InstanceType<typeof FinDecimal>;

const ZERO = new FinDecimal("0");
const ONE = new FinDecimal("1");
const TWO = new FinDecimal("2");

const DEFAULT_FAST_PERIOD = 9;
const DEFAULT_SLOW_PERIOD = 21;
const MIN_FAST_PERIOD = 2;
const MAX_FAST_PERIOD = 200;
const MIN_SLOW_PERIOD = 3;
const MAX_SLOW_PERIOD = 500;

function formatDecimal(value: FinDec): DecimalStr {
  if (!value.isFinite()) {
    throw new RangeError(`Non-finite EMA Cross result: ${value.toString()}`);
  }
  return assertDecimalStr(value.isZero() ? "0" : value.toFixed());
}

function validateIntRange(name: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(
      `EMA Cross ${name} must be an integer between ${min} and ${max}, got: ${value}`,
    );
  }
}

function resolveAndValidateParams(params: EmaCrossParams = {}): {
  readonly fastPeriod: number;
  readonly slowPeriod: number;
} {
  const fastPeriod = params.fastPeriod ?? DEFAULT_FAST_PERIOD;
  const slowPeriod = params.slowPeriod ?? DEFAULT_SLOW_PERIOD;

  validateIntRange("fastPeriod", fastPeriod, MIN_FAST_PERIOD, MAX_FAST_PERIOD);
  validateIntRange("slowPeriod", slowPeriod, MIN_SLOW_PERIOD, MAX_SLOW_PERIOD);

  if (fastPeriod >= slowPeriod) {
    throw new RangeError(
      `EMA Cross fastPeriod (${fastPeriod}) must be strictly less than slowPeriod (${slowPeriod})`,
    );
  }

  return { fastPeriod, slowPeriod };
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

export const EMA_CROSS_MANIFEST: PluginManifest = {
  id: PLUGIN_EMA_CROSS_ID,
  version: "0.1.0",
  kind: "signal",
  displayName: "EMA Cross",
  description:
    "Emits bullish or bearish crossover signals when fast EMA crosses slow EMA on the latest closed bar.",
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
  },
  signalsSchema: {
    ema_cross_bullish: {
      label: "Bullish EMA Cross",
      direction: "bullish",
      description: "Fast EMA crosses above slow EMA on the latest closed bar.",
    },
    ema_cross_bearish: {
      label: "Bearish EMA Cross",
      direction: "bearish",
      description: "Fast EMA crosses below slow EMA on the latest closed bar.",
    },
  },
};

export const emaCrossPlugin: TalariaPlugin<EmaCrossParams, PluginComputedResult> = {
  manifest: EMA_CROSS_MANIFEST,

  validateParams(params: EmaCrossParams = {}): void {
    resolveAndValidateParams(params);
  },

  compute(ctx: PluginReadonlyContext, params: EmaCrossParams = {}): PluginComputedResult {
    const { fastPeriod, slowPeriod } = resolveAndValidateParams(params);

    const bars = ctx.bars
      .filter((bar) => bar.isClosed && bar.tsAvailable <= ctx.cutoffTs)
      .slice()
      .sort((a, b) => a.tsEvent - b.tsEvent);

    if (bars.length < slowPeriod + 1) {
      return { signals: [] };
    }

    const stepFast = createEmaStepper(fastPeriod);
    const stepSlow = createEmaStepper(slowPeriod);

    let prevFast: FinDec | null = null;
    let prevSlow: FinDec | null = null;
    let currFast: FinDec | null = null;
    let currSlow: FinDec | null = null;

    for (const bar of bars) {
      prevFast = currFast;
      prevSlow = currSlow;
      const closeDec = new FinDecimal(assertDecimalStr(bar.close));
      currFast = stepFast(closeDec);
      currSlow = stepSlow(closeDec);
    }

    if (prevFast === null || prevSlow === null || currFast === null || currSlow === null) {
      return { signals: [] };
    }

    const lastBar = bars[bars.length - 1]!;
    const lastClose = assertDecimalStr(lastBar.close);
    const signals: PluginSignalEmission[] = [];

    if (prevFast.lte(prevSlow) && currFast.gt(currSlow)) {
      signals.push({
        signalName: "ema_cross_bullish",
        tsEvent: lastBar.tsEvent,
        price: lastClose,
        direction: "bullish",
        metadata: {
          fastValue: formatDecimal(currFast),
          slowValue: formatDecimal(currSlow),
          fastPeriod: String(fastPeriod),
          slowPeriod: String(slowPeriod),
        },
      });
    } else if (prevFast.gte(prevSlow) && currFast.lt(currSlow)) {
      signals.push({
        signalName: "ema_cross_bearish",
        tsEvent: lastBar.tsEvent,
        price: lastClose,
        direction: "bearish",
        metadata: {
          fastValue: formatDecimal(currFast),
          slowValue: formatDecimal(currSlow),
          fastPeriod: String(fastPeriod),
          slowPeriod: String(slowPeriod),
        },
      });
    }

    return { signals };
  },
};

export const plugin = emaCrossPlugin;
export default emaCrossPlugin;
