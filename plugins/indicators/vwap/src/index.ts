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

export const PLUGIN_VWAP_ID = "indicator.vwap" as const;

export type VwapResetMode = "utc_day" | "none";

export interface VwapParams {
  readonly resetMode?: VwapResetMode;
}

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

type FinDec = InstanceType<typeof FinDecimal>;

const ZERO = new FinDecimal("0");
const THREE = new FinDecimal("3");
const UTC_DAY_MS = 86_400_000;
const RESET_MODES: readonly VwapResetMode[] = ["utc_day", "none"];
const DEFAULT_RESET_MODE: VwapResetMode = "utc_day";

function formatDecimal(value: FinDec): DecimalStr {
  if (!value.isFinite()) {
    throw new RangeError(`Non-finite VWAP result: ${value.toString()}`);
  }
  return assertDecimalStr(value.isZero() ? "0" : value.toFixed());
}

export const VWAP_MANIFEST: PluginManifest = {
  id: PLUGIN_VWAP_ID,
  version: "0.1.0",
  kind: "indicator",
  displayName: "Volume Weighted Average Price",
  description:
    "Lookahead-free cumulative Volume Weighted Average Price over closed bars with optional UTC day reset.",
  paramsSchema: {
    resetMode: {
      type: "enum",
      label: "Reset Mode",
      description: "Whether cumulative volume and value reset at UTC midnight.",
      defaultValue: DEFAULT_RESET_MODE,
      options: RESET_MODES,
    },
  },
  seriesSchema: {
    vwap: {
      label: "VWAP",
      pane: "price",
      style: "line",
    },
  },
};

export const vwapPlugin: TalariaPlugin<VwapParams, PluginComputedResult> = {
  manifest: VWAP_MANIFEST,

  compute(ctx: PluginReadonlyContext, params: VwapParams = {}): PluginComputedResult {
    const resetMode = params.resetMode ?? DEFAULT_RESET_MODE;
    if (!RESET_MODES.includes(resetMode)) {
      throw new RangeError(
        `VWAP resetMode must be one of [${RESET_MODES.join(", ")}], got: ${String(resetMode)}`,
      );
    }

    const bars = ctx.bars
      .filter((bar) => bar.isClosed && bar.tsAvailable <= ctx.cutoffTs)
      .slice()
      .sort((a, b) => a.tsEvent - b.tsEvent);

    const points: PluginSeriesPoint[] = [];
    let sumTpVol = ZERO;
    let sumVol = ZERO;
    let prevDayBucket: number | null = null;

    for (const bar of bars) {
      if (resetMode === "utc_day") {
        const dayBucket = Math.floor(bar.tsEvent / UTC_DAY_MS);
        if (prevDayBucket !== null && dayBucket !== prevDayBucket) {
          sumTpVol = ZERO;
          sumVol = ZERO;
        }
        prevDayBucket = dayBucket;
      }

      const highDec = new FinDecimal(assertDecimalStr(bar.high));
      const lowDec = new FinDecimal(assertDecimalStr(bar.low));
      const closeDec = new FinDecimal(assertDecimalStr(bar.close));
      const volumeDec = new FinDecimal(assertDecimalStr(bar.volume));

      const typicalPrice = highDec.plus(lowDec).plus(closeDec).dividedBy(THREE);
      sumTpVol = sumTpVol.plus(typicalPrice.times(volumeDec));
      sumVol = sumVol.plus(volumeDec);

      if (sumVol.isZero()) {
        points.push({ tsEvent: bar.tsEvent, value: null });
        continue;
      }

      points.push({
        tsEvent: bar.tsEvent,
        value: formatDecimal(sumTpVol.dividedBy(sumVol)),
      });
    }

    return {
      series: { vwap: points },
      overlays: [],
    };
  },

  describeChartOverlays(output: PluginComputedResult): readonly ChartOverlayPrimitive[] {
    return output.overlays ?? [];
  },
};

export const plugin = vwapPlugin;
export default vwapPlugin;
