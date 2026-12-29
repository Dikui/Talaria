import { Decimal } from "decimal.js";
import { assertDecimalStr, type DecimalStr } from "@talaria/types";
import {
  computeBarCloseTs,
  isBarVisibleInContext,
  type ChartOverlayPrimitive,
  type PluginComputedResult,
  type PluginManifest,
  type PluginReadonlyContext,
  type PluginSeriesPoint,
  type TalariaPlugin,
} from "@talaria/plugin-sdk";

export const PLUGIN_ORDERFLOW_CVD_ID = "indicator.orderflow-cvd" as const;

export interface OrderflowCvdParams {
  readonly resetWindowBars?: number;
}

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

function formatDecimal(value: InstanceType<typeof FinDecimal>): DecimalStr {
  if (!value.isFinite()) {
    throw new RangeError(`Non-finite CVD result: ${value.toString()}`);
  }
  return assertDecimalStr(value.isZero() ? "0" : value.toFixed());
}

export const ORDERFLOW_CVD_MANIFEST: PluginManifest = {
  id: PLUGIN_ORDERFLOW_CVD_ID,
  version: "0.1.0",
  kind: "indicator",
  displayName: "Orderflow Delta & CVD",
  description:
    "Computes per-bar taker delta and cumulative volume delta from bar taker buy volume or aligned taker statistics.",
  paramsSchema: {
    resetWindowBars: {
      type: "integer",
      label: "Reset Window (Bars, 0=Cumulative)",
      description: "Rolling window size in bars; 0 computes full cumulative volume delta.",
      defaultValue: 0,
      min: 0,
      max: 2000,
    },
  },
  seriesSchema: {
    delta: {
      label: "Volume Delta",
      pane: "subpane",
      style: "histogram",
    },
    cvd: {
      label: "CVD",
      pane: "subpane",
      style: "line",
    },
  },
  dataRequirements: {
    prefersBarTakerBuyVolume: true,
    derivativeKinds: ["taker_buy_volume", "taker_sell_volume"],
  },
};

export const orderflowCvdPlugin: TalariaPlugin<OrderflowCvdParams, PluginComputedResult> = {
  manifest: ORDERFLOW_CVD_MANIFEST,

  compute(ctx: PluginReadonlyContext, params: OrderflowCvdParams = {}): PluginComputedResult {
    const resetWindow = params.resetWindowBars ?? 0;
    if (!Number.isInteger(resetWindow) || resetWindow < 0 || resetWindow > 2000) {
      throw new RangeError(`resetWindowBars must be an integer between 0 and 2000, got: ${resetWindow}`);
    }

    const bars = ctx.bars
      .filter((bar) => isBarVisibleInContext(bar, ctx))
      .slice()
      .sort((a, b) => a.tsEvent - b.tsEvent);

    const alignedBuy = ctx.alignDerivativesToBars("taker_buy_volume");
    const alignedSell = ctx.alignDerivativesToBars("taker_sell_volume");
    const buyWindows = ctx.getDerivativesInBarWindows("taker_buy_volume");
    const sellWindows = ctx.getDerivativesInBarWindows("taker_sell_volume");

    const deltaPoints: PluginSeriesPoint[] = [];
    const cvdPoints: PluginSeriesPoint[] = [];
    const barDeltas: Array<InstanceType<typeof FinDecimal> | null> = [];
    let runningCvd = new FinDecimal("0");
    let prevTakerTsEvent = -1;

    for (let i = 0; i < bars.length; i += 1) {
      const bar = bars[i]!;
      let barDelta: InstanceType<typeof FinDecimal> | null = null;

      if (bar.takerBuyVolume !== undefined) {
        const buyVol = new FinDecimal(assertDecimalStr(bar.takerBuyVolume));
        const totalVol = new FinDecimal(assertDecimalStr(bar.volume));
        barDelta = buyVol.times("2").minus(totalVol);
        const barWindowEndTs = computeBarCloseTs(bar.tsEvent, ctx.timeframe) - 1;
        if (barWindowEndTs > prevTakerTsEvent) {
          prevTakerTsEvent = barWindowEndTs;
        }
      } else {
        const barBuys = buyWindows[i] ?? [];
        const barSells = sellWindows[i] ?? [];
        const exactBuy = barBuys.find((b) => b.granularity === ctx.timeframe);
        const exactSell = exactBuy
          ? barSells.find(
              (s) => s.granularity === ctx.timeframe && s.tsEvent === exactBuy.tsEvent,
            )
          : undefined;
        if (exactBuy && exactSell && exactBuy.tsEvent > prevTakerTsEvent) {
          prevTakerTsEvent = exactBuy.tsEvent;
          barDelta = new FinDecimal(assertDecimalStr(exactBuy.value)).minus(
            new FinDecimal(assertDecimalStr(exactSell.value)),
          );
        } else if (barBuys.length > 0 && barSells.length > 0) {
          const sellByKey = new Map<string, (typeof barSells)[number]>();
          for (const s of barSells) {
            sellByKey.set(`${s.granularity ?? ""}|${s.tsEvent}`, s);
          }
          let sumDelta = new FinDecimal("0");
          let matchedAny = false;
          let maxMatchedTs = prevTakerTsEvent;
          for (const b of barBuys) {
            if (b.tsEvent <= prevTakerTsEvent) {
              continue;
            }
            const s =
              sellByKey.get(`${b.granularity ?? ""}|${b.tsEvent}`) ??
              barSells.find((item) => item.tsEvent === b.tsEvent);
            if (!s) {
              continue;
            }
            sumDelta = sumDelta.plus(
              new FinDecimal(assertDecimalStr(b.value)).minus(
                new FinDecimal(assertDecimalStr(s.value)),
              ),
            );
            matchedAny = true;
            if (b.tsEvent > maxMatchedTs) {
              maxMatchedTs = b.tsEvent;
            }
          }
          if (matchedAny) {
            prevTakerTsEvent = maxMatchedTs;
            barDelta = sumDelta;
          }
        } else {
          const buyDeriv = alignedBuy[i] ?? null;
          const sellDeriv = alignedSell[i] ?? null;
          if (
            buyDeriv &&
            sellDeriv &&
            buyDeriv.tsEvent === sellDeriv.tsEvent &&
            buyDeriv.tsEvent >= bar.tsEvent &&
            buyDeriv.tsEvent > prevTakerTsEvent
          ) {
            prevTakerTsEvent = buyDeriv.tsEvent;
            barDelta = new FinDecimal(assertDecimalStr(buyDeriv.value)).minus(
              new FinDecimal(assertDecimalStr(sellDeriv.value)),
            );
          }
        }
      }

      barDeltas.push(barDelta);
      if (barDelta === null) {
        deltaPoints.push({ tsEvent: bar.tsEvent, value: null });
        cvdPoints.push({
          tsEvent: bar.tsEvent,
          value: i > 0 && cvdPoints[i - 1]?.value !== null ? formatDecimal(runningCvd) : null,
        });
        continue;
      }

      if (resetWindow > 0) {
        let winSum = new FinDecimal("0");
        const startIdx = Math.max(0, i - resetWindow + 1);
        for (let k = startIdx; k <= i; k += 1) {
          const d = barDeltas[k];
          if (d !== null && d !== undefined) {
            winSum = winSum.plus(d);
          }
        }
        runningCvd = winSum;
      } else {
        runningCvd = runningCvd.plus(barDelta);
      }

      deltaPoints.push({ tsEvent: bar.tsEvent, value: formatDecimal(barDelta) });
      cvdPoints.push({ tsEvent: bar.tsEvent, value: formatDecimal(runningCvd) });
    }

    return {
      series: {
        delta: deltaPoints,
        cvd: cvdPoints,
      },
      overlays: [],
    };
  },

  describeChartOverlays(output: PluginComputedResult): readonly ChartOverlayPrimitive[] {
    return output.overlays ?? [];
  },
};

export const plugin = orderflowCvdPlugin;
export default orderflowCvdPlugin;
