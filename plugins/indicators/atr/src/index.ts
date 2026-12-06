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

export const PLUGIN_ATR_ID = "indicator.atr" as const;

export interface AtrParams {
  readonly period?: number;
}

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

type FinDec = InstanceType<typeof FinDecimal>;

const ZERO = new FinDecimal("0");

function formatDecimal(value: FinDec): DecimalStr {
  if (!value.isFinite()) {
    throw new RangeError(`Non-finite ATR result: ${value.toString()}`);
  }
  return assertDecimalStr(value.isZero() ? "0" : value.toFixed());
}

const DEFAULT_PERIOD = 14;
const MIN_PERIOD = 1;
const MAX_PERIOD = 200;

export const ATR_MANIFEST: PluginManifest = {
  id: PLUGIN_ATR_ID,
  version: "0.1.0",
  kind: "indicator",
  displayName: "Average True Range",
  description: "Lookahead-free Wilder-smoothed Average True Range over closed bars.",
  paramsSchema: {
    period: {
      type: "integer",
      label: "Period",
      description: "Number of closed bars in the ATR Wilder smoothing window.",
      defaultValue: DEFAULT_PERIOD,
      min: MIN_PERIOD,
      max: MAX_PERIOD,
    },
  },
  seriesSchema: {
    atr: {
      label: "ATR",
      pane: "subpane",
      style: "line",
    },
  },
};

export const atrPlugin: TalariaPlugin<AtrParams, PluginComputedResult> = {
  manifest: ATR_MANIFEST,

  compute(ctx: PluginReadonlyContext, params: AtrParams = {}): PluginComputedResult {
    const period = params.period ?? DEFAULT_PERIOD;
    if (!Number.isInteger(period) || period < MIN_PERIOD || period > MAX_PERIOD) {
      throw new RangeError(
        `ATR period must be an integer between ${MIN_PERIOD} and ${MAX_PERIOD}, got: ${period}`,
      );
    }

    const bars = ctx.bars
      .filter((bar) => bar.isClosed && bar.tsAvailable <= ctx.cutoffTs)
      .slice()
      .sort((a, b) => a.tsEvent - b.tsEvent);

    const points: PluginSeriesPoint[] = [];
    if (bars.length === 0) {
      return { series: { atr: points }, overlays: [] };
    }

    const periodDec = new FinDecimal(String(period));
    const prevWeightDec = new FinDecimal(String(period - 1));

    let sumTr = ZERO;
    let prevClose: FinDec | null = null;
    let prevAtr: FinDec | null = null;

    for (let i = 0; i < bars.length; i += 1) {
      const bar = bars[i]!;
      const highDec = new FinDecimal(assertDecimalStr(bar.high));
      const lowDec = new FinDecimal(assertDecimalStr(bar.low));
      const closeDec = new FinDecimal(assertDecimalStr(bar.close));

      const highMinusLow = highDec.minus(lowDec);
      const tr =
        prevClose === null
          ? highMinusLow
          : FinDecimal.max(
              highMinusLow,
              highDec.minus(prevClose).abs(),
              lowDec.minus(prevClose).abs(),
            );
      prevClose = closeDec;

      if (i < period - 1) {
        sumTr = sumTr.plus(tr);
        points.push({ tsEvent: bar.tsEvent, value: null });
        continue;
      }

      if (i === period - 1) {
        sumTr = sumTr.plus(tr);
        prevAtr = sumTr.dividedBy(periodDec);
        points.push({ tsEvent: bar.tsEvent, value: formatDecimal(prevAtr) });
        continue;
      }

      prevAtr = prevAtr!.times(prevWeightDec).plus(tr).dividedBy(periodDec);
      points.push({ tsEvent: bar.tsEvent, value: formatDecimal(prevAtr) });
    }

    return {
      series: { atr: points },
      overlays: [],
    };
  },

  describeChartOverlays(output: PluginComputedResult): readonly ChartOverlayPrimitive[] {
    return output.overlays ?? [];
  },
};

export const plugin = atrPlugin;
export default atrPlugin;
