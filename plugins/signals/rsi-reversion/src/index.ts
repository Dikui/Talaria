import { Decimal } from "decimal.js";
import { assertDecimalStr, type DecimalStr } from "@talaria/types";
import type {
  PluginComputedResult,
  PluginManifest,
  PluginReadonlyContext,
  PluginSignalEmission,
  TalariaPlugin,
} from "@talaria/plugin-sdk";

export const PLUGIN_RSI_REVERSION_ID = "signal.rsi-reversion" as const;

export interface RsiReversionParams {
  readonly period?: number;
  readonly oversold?: DecimalStr;
  readonly overbought?: DecimalStr;
}

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

type FinDec = InstanceType<typeof FinDecimal>;

const ZERO = new FinDecimal("0");
const ONE = new FinDecimal("1");
const FIFTY = new FinDecimal("50");
const HUNDRED = new FinDecimal("100");

const DEFAULT_PERIOD = 14;
const MIN_PERIOD = 2;
const MAX_PERIOD = 200;

const DEFAULT_OVERSOLD = assertDecimalStr("30");
const MIN_OVERSOLD = assertDecimalStr("1");
const MAX_OVERSOLD = assertDecimalStr("49");

const DEFAULT_OVERBOUGHT = assertDecimalStr("70");
const MIN_OVERBOUGHT = assertDecimalStr("51");
const MAX_OVERBOUGHT = assertDecimalStr("99");

function formatDecimal(value: FinDec): DecimalStr {
  if (!value.isFinite()) {
    throw new RangeError(`Non-finite RSI Reversion result: ${value.toString()}`);
  }
  return assertDecimalStr(value.isZero() ? "0" : value.toFixed());
}

function computeRsiDecimal(avgGain: FinDec, avgLoss: FinDec): FinDec {
  if (avgGain.isZero() && avgLoss.isZero()) {
    return FIFTY;
  }
  if (avgLoss.isZero()) {
    return HUNDRED;
  }
  if (avgGain.isZero()) {
    return ZERO;
  }
  const rs = avgGain.dividedBy(avgLoss);
  return HUNDRED.minus(HUNDRED.dividedBy(ONE.plus(rs)));
}

function resolveAndValidateParams(params: RsiReversionParams = {}): {
  readonly period: number;
  readonly oversoldStr: DecimalStr;
  readonly overboughtStr: DecimalStr;
  readonly oversoldDec: FinDec;
  readonly overboughtDec: FinDec;
} {
  const period = params.period ?? DEFAULT_PERIOD;
  if (!Number.isInteger(period) || period < MIN_PERIOD || period > MAX_PERIOD) {
    throw new RangeError(
      `RSI Reversion period must be an integer between ${MIN_PERIOD} and ${MAX_PERIOD}, got: ${period}`,
    );
  }

  const oversoldStr = assertDecimalStr(params.oversold ?? DEFAULT_OVERSOLD);
  const overboughtStr = assertDecimalStr(params.overbought ?? DEFAULT_OVERBOUGHT);
  const oversoldDec = new FinDecimal(oversoldStr);
  const overboughtDec = new FinDecimal(overboughtStr);

  if (oversoldDec.lt(MIN_OVERSOLD) || oversoldDec.gt(MAX_OVERSOLD)) {
    throw new RangeError(
      `RSI Reversion oversold must be between ${MIN_OVERSOLD} and ${MAX_OVERSOLD}, got: ${oversoldStr}`,
    );
  }
  if (overboughtDec.lt(MIN_OVERBOUGHT) || overboughtDec.gt(MAX_OVERBOUGHT)) {
    throw new RangeError(
      `RSI Reversion overbought must be between ${MIN_OVERBOUGHT} and ${MAX_OVERBOUGHT}, got: ${overboughtStr}`,
    );
  }
  if (oversoldDec.gte(overboughtDec)) {
    throw new RangeError(
      `RSI Reversion oversold (${oversoldStr}) must be strictly less than overbought (${overboughtStr})`,
    );
  }

  return { period, oversoldStr, overboughtStr, oversoldDec, overboughtDec };
}

export const RSI_REVERSION_MANIFEST: PluginManifest = {
  id: PLUGIN_RSI_REVERSION_ID,
  version: "0.1.0",
  kind: "signal",
  displayName: "RSI Mean Reversion",
  description:
    "Emits bullish oversold or bearish overbought mean-reversion signals using Wilder-smoothed RSI on the latest closed bar.",
  paramsSchema: {
    period: {
      type: "integer",
      label: "Period",
      description: "Number of price changes in the Wilder smoothing window.",
      defaultValue: DEFAULT_PERIOD,
      min: MIN_PERIOD,
      max: MAX_PERIOD,
    },
    oversold: {
      type: "decimal",
      label: "Oversold Threshold",
      description: "RSI threshold below or equal to which oversold conditions begin.",
      defaultValue: DEFAULT_OVERSOLD,
      min: MIN_OVERSOLD,
      max: MAX_OVERSOLD,
    },
    overbought: {
      type: "decimal",
      label: "Overbought Threshold",
      description: "RSI threshold above or equal to which overbought conditions begin.",
      defaultValue: DEFAULT_OVERBOUGHT,
      min: MIN_OVERBOUGHT,
      max: MAX_OVERBOUGHT,
    },
  },
  signalsSchema: {
    rsi_oversold_reversion: {
      label: "RSI Oversold Reversion",
      direction: "bullish",
      description:
        "Previous closed bar RSI <= oversold and latest closed bar RSI crosses back above oversold.",
    },
    rsi_overbought_reversion: {
      label: "RSI Overbought Reversion",
      direction: "bearish",
      description:
        "Previous closed bar RSI >= overbought and latest closed bar RSI crosses back below overbought.",
    },
  },
};

export const rsiReversionPlugin: TalariaPlugin<RsiReversionParams, PluginComputedResult> = {
  manifest: RSI_REVERSION_MANIFEST,

  validateParams(params: RsiReversionParams = {}): void {
    resolveAndValidateParams(params);
  },

  compute(ctx: PluginReadonlyContext, params: RsiReversionParams = {}): PluginComputedResult {
    const { period, oversoldStr, overboughtStr, oversoldDec, overboughtDec } =
      resolveAndValidateParams(params);

    const bars = ctx.bars
      .filter((bar) => bar.isClosed && bar.tsAvailable <= ctx.cutoffTs)
      .slice()
      .sort((a, b) => a.tsEvent - b.tsEvent);

    if (bars.length < period + 2) {
      return { signals: [] };
    }

    const periodDec = new FinDecimal(String(period));
    const prevWeightDec = new FinDecimal(String(period - 1));

    let prevClose = new FinDecimal(assertDecimalStr(bars[0]!.close));
    let sumGain = ZERO;
    let sumLoss = ZERO;
    let avgGain = ZERO;
    let avgLoss = ZERO;

    let prevRsi: FinDec | null = null;
    let currRsi: FinDec | null = null;

    for (let i = 1; i < bars.length; i += 1) {
      prevRsi = currRsi;
      const closeDec = new FinDecimal(assertDecimalStr(bars[i]!.close));
      const delta = closeDec.minus(prevClose);
      prevClose = closeDec;

      const gain = delta.gt("0") ? delta : ZERO;
      const loss = delta.lt("0") ? delta.abs() : ZERO;

      if (i < period) {
        sumGain = sumGain.plus(gain);
        sumLoss = sumLoss.plus(loss);
        currRsi = null;
        continue;
      }

      if (i === period) {
        sumGain = sumGain.plus(gain);
        sumLoss = sumLoss.plus(loss);
        avgGain = sumGain.dividedBy(periodDec);
        avgLoss = sumLoss.dividedBy(periodDec);
        currRsi = computeRsiDecimal(avgGain, avgLoss);
        continue;
      }

      avgGain = avgGain.times(prevWeightDec).plus(gain).dividedBy(periodDec);
      avgLoss = avgLoss.times(prevWeightDec).plus(loss).dividedBy(periodDec);
      currRsi = computeRsiDecimal(avgGain, avgLoss);
    }

    if (prevRsi === null || currRsi === null) {
      return { signals: [] };
    }

    const lastBar = bars[bars.length - 1]!;
    const lastClose = assertDecimalStr(lastBar.close);
    const signals: PluginSignalEmission[] = [];

    if (prevRsi.lte(oversoldDec) && currRsi.gt(oversoldDec)) {
      signals.push({
        signalName: "rsi_oversold_reversion",
        tsEvent: lastBar.tsEvent,
        price: lastClose,
        direction: "bullish",
        metadata: {
          rsi: formatDecimal(currRsi),
          prevRsi: formatDecimal(prevRsi),
          threshold: oversoldStr,
        },
      });
    } else if (prevRsi.gte(overboughtDec) && currRsi.lt(overboughtDec)) {
      signals.push({
        signalName: "rsi_overbought_reversion",
        tsEvent: lastBar.tsEvent,
        price: lastClose,
        direction: "bearish",
        metadata: {
          rsi: formatDecimal(currRsi),
          prevRsi: formatDecimal(prevRsi),
          threshold: overboughtStr,
        },
      });
    }

    return { signals };
  },
};

export const plugin = rsiReversionPlugin;
export default rsiReversionPlugin;
