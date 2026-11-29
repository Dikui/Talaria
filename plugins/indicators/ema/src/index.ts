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

export const PLUGIN_EMA_ID = "indicator.ema" as const;

export interface EmaParams {
  readonly period?: number;
}

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

function formatDecimal(value: InstanceType<typeof FinDecimal>): DecimalStr {
  if (!value.isFinite()) {
    throw new RangeError(`Non-finite EMA result: ${value.toString()}`);
  }
  return assertDecimalStr(value.isZero() ? "0" : value.toFixed());
}

const DEFAULT_PERIOD = 20;
const MIN_PERIOD = 1;
const MAX_PERIOD = 500;

export const EMA_MANIFEST: PluginManifest = {
  id: PLUGIN_EMA_ID,
  version: "0.1.0",
  kind: "indicator",
  displayName: "Exponential Moving Average",
  description: "Lookahead-free exponential moving average over closed bar closes.",
  paramsSchema: {
    period: {
      type: "integer",
      label: "Period",
      description: "Number of closed bars in the EMA window.",
      defaultValue: DEFAULT_PERIOD,
      min: MIN_PERIOD,
      max: MAX_PERIOD,
    },
  },
};

export const emaPlugin: TalariaPlugin<EmaParams, PluginComputedResult> = {
  manifest: EMA_MANIFEST,

  compute(ctx: PluginReadonlyContext, params: EmaParams = {}): PluginComputedResult {
    const period = params.period ?? DEFAULT_PERIOD;
    if (!Number.isInteger(period) || period < MIN_PERIOD || period > MAX_PERIOD) {
      throw new RangeError(
        `EMA period must be an integer between ${MIN_PERIOD} and ${MAX_PERIOD}, got: ${period}`,
      );
    }

    const bars = ctx.bars
      .filter((bar) => bar.isClosed && bar.tsAvailable <= ctx.cutoffTs)
      .slice()
      .sort((a, b) => a.tsEvent - b.tsEvent);

    const periodDec = new FinDecimal(String(period));
    const alpha = new FinDecimal("2").dividedBy(periodDec.plus("1"));
    const oneMinusAlpha = new FinDecimal("1").minus(alpha);

    const points: PluginSeriesPoint[] = [];
    let sum = new FinDecimal("0");
    let prevEma: InstanceType<typeof FinDecimal> | null = null;

    for (let i = 0; i < bars.length; i += 1) {
      const bar = bars[i]!;
      const closeDec = new FinDecimal(assertDecimalStr(bar.close));

      if (i < period - 1) {
        sum = sum.plus(closeDec);
        points.push({ tsEvent: bar.tsEvent, value: null });
        continue;
      }

      if (i === period - 1) {
        sum = sum.plus(closeDec);
        prevEma = sum.dividedBy(periodDec);
        points.push({ tsEvent: bar.tsEvent, value: formatDecimal(prevEma) });
        continue;
      }

      prevEma = closeDec.times(alpha).plus(prevEma!.times(oneMinusAlpha));
      points.push({ tsEvent: bar.tsEvent, value: formatDecimal(prevEma) });
    }

    return {
      series: { ema: points },
      overlays: [],
    };
  },

  describeChartOverlays(output: PluginComputedResult): readonly ChartOverlayPrimitive[] {
    return output.overlays ?? [];
  },
};

export const plugin = emaPlugin;
export default emaPlugin;
