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

export const PLUGIN_RSI_ID = "indicator.rsi" as const;

export interface RsiParams {
  readonly period?: number;
}

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

type FinDec = InstanceType<typeof FinDecimal>;

const ZERO = new FinDecimal("0");
const ONE = new FinDecimal("1");
const FIFTY_STR = assertDecimalStr("50");
const HUNDRED = new FinDecimal("100");
const HUNDRED_STR = assertDecimalStr("100");
const ZERO_STR = assertDecimalStr("0");

function formatDecimal(value: FinDec): DecimalStr {
  if (!value.isFinite()) {
    throw new RangeError(`Non-finite RSI result: ${value.toString()}`);
  }
  return assertDecimalStr(value.isZero() ? "0" : value.toFixed());
}

function computeRsiValue(avgGain: FinDec, avgLoss: FinDec): DecimalStr {
  if (avgGain.isZero() && avgLoss.isZero()) {
    return FIFTY_STR;
  }
  if (avgLoss.isZero()) {
    return HUNDRED_STR;
  }
  if (avgGain.isZero()) {
    return ZERO_STR;
  }
  const rs = avgGain.dividedBy(avgLoss);
  const rsi = HUNDRED.minus(HUNDRED.dividedBy(ONE.plus(rs)));
  return formatDecimal(rsi);
}

const DEFAULT_PERIOD = 14;
const MIN_PERIOD = 2;
const MAX_PERIOD = 200;

export const RSI_MANIFEST: PluginManifest = {
  id: PLUGIN_RSI_ID,
  version: "0.1.0",
  kind: "indicator",
  displayName: "Relative Strength Index",
  description: "Lookahead-free Wilder-smoothed Relative Strength Index over closed bar closes.",
  paramsSchema: {
    period: {
      type: "integer",
      label: "Period",
      description: "Number of price changes in the Wilder smoothing window.",
      defaultValue: DEFAULT_PERIOD,
      min: MIN_PERIOD,
      max: MAX_PERIOD,
    },
  },
  seriesSchema: {
    rsi: {
      label: "RSI",
      pane: "subpane",
      style: "line",
    },
  },
};

export const rsiPlugin: TalariaPlugin<RsiParams, PluginComputedResult> = {
  manifest: RSI_MANIFEST,

  compute(ctx: PluginReadonlyContext, params: RsiParams = {}): PluginComputedResult {
    const period = params.period ?? DEFAULT_PERIOD;
    if (!Number.isInteger(period) || period < MIN_PERIOD || period > MAX_PERIOD) {
      throw new RangeError(
        `RSI period must be an integer between ${MIN_PERIOD} and ${MAX_PERIOD}, got: ${period}`,
      );
    }

    const bars = ctx.bars
      .filter((bar) => bar.isClosed && bar.tsAvailable <= ctx.cutoffTs)
      .slice()
      .sort((a, b) => a.tsEvent - b.tsEvent);

    const points: PluginSeriesPoint[] = [];
    if (bars.length === 0) {
      return { series: { rsi: points }, overlays: [] };
    }

    const periodDec = new FinDecimal(String(period));
    const prevWeightDec = new FinDecimal(String(period - 1));

    let prevClose = new FinDecimal(assertDecimalStr(bars[0]!.close));
    points.push({ tsEvent: bars[0]!.tsEvent, value: null });

    let sumGain = ZERO;
    let sumLoss = ZERO;
    let avgGain = ZERO;
    let avgLoss = ZERO;

    for (let i = 1; i < bars.length; i += 1) {
      const bar = bars[i]!;
      const closeDec = new FinDecimal(assertDecimalStr(bar.close));
      const delta = closeDec.minus(prevClose);
      prevClose = closeDec;

      const gain = delta.gt("0") ? delta : ZERO;
      const loss = delta.lt("0") ? delta.abs() : ZERO;

      if (i < period) {
        sumGain = sumGain.plus(gain);
        sumLoss = sumLoss.plus(loss);
        points.push({ tsEvent: bar.tsEvent, value: null });
        continue;
      }

      if (i === period) {
        sumGain = sumGain.plus(gain);
        sumLoss = sumLoss.plus(loss);
        avgGain = sumGain.dividedBy(periodDec);
        avgLoss = sumLoss.dividedBy(periodDec);
        points.push({ tsEvent: bar.tsEvent, value: computeRsiValue(avgGain, avgLoss) });
        continue;
      }

      avgGain = avgGain.times(prevWeightDec).plus(gain).dividedBy(periodDec);
      avgLoss = avgLoss.times(prevWeightDec).plus(loss).dividedBy(periodDec);
      points.push({ tsEvent: bar.tsEvent, value: computeRsiValue(avgGain, avgLoss) });
    }

    return {
      series: { rsi: points },
      overlays: [],
    };
  },

  describeChartOverlays(output: PluginComputedResult): readonly ChartOverlayPrimitive[] {
    return output.overlays ?? [];
  },
};

export const plugin = rsiPlugin;
export default rsiPlugin;
