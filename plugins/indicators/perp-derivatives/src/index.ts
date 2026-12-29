import { Decimal } from "decimal.js";
import { assertDecimalStr, type DecimalStr } from "@talaria/types";
import {
  isBarVisibleInContext,
  type ChartOverlayPrimitive,
  type PluginComputedResult,
  type PluginManifest,
  type PluginReadonlyContext,
  type PluginSeriesPoint,
  type PluginSignalEmission,
  type TalariaPlugin,
} from "@talaria/plugin-sdk";

export const PLUGIN_PERP_DERIVATIVES_ID = "indicator.perp-derivatives" as const;

export interface PerpDerivativesParams {
  readonly oiSurgePct?: DecimalStr;
  readonly fundingExtremeBps?: DecimalStr;
}

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

function formatDecimal(value: InstanceType<typeof FinDecimal>): DecimalStr {
  if (!value.isFinite()) {
    throw new RangeError(`Non-finite perp derivatives result: ${value.toString()}`);
  }
  return assertDecimalStr(value.isZero() ? "0" : value.toFixed());
}

const DEFAULT_OI_SURGE_PCT = assertDecimalStr("2");
const MIN_OI_SURGE_PCT = assertDecimalStr("0.1");
const MAX_OI_SURGE_PCT = assertDecimalStr("100");
const DEFAULT_FUNDING_EXTREME_BPS = assertDecimalStr("5");
const MIN_FUNDING_EXTREME_BPS = assertDecimalStr("0.5");
const MAX_FUNDING_EXTREME_BPS = assertDecimalStr("500");

function validateDecParam(
  name: string,
  raw: DecimalStr,
  minStr: DecimalStr,
  maxStr: DecimalStr,
): InstanceType<typeof FinDecimal> {
  const normalized = assertDecimalStr(raw);
  const dec = new FinDecimal(normalized);
  if (dec.lt(minStr) || dec.gt(maxStr)) {
    throw new RangeError(`${name} must be between ${minStr} and ${maxStr}, got: ${normalized}`);
  }
  return dec;
}

function resolveAndValidateParams(params: PerpDerivativesParams = {}): {
  readonly oiSurgePct: InstanceType<typeof FinDecimal>;
  readonly fundingExtremeBps: InstanceType<typeof FinDecimal>;
} {
  return {
    oiSurgePct: validateDecParam(
      "oiSurgePct",
      params.oiSurgePct ?? DEFAULT_OI_SURGE_PCT,
      MIN_OI_SURGE_PCT,
      MAX_OI_SURGE_PCT,
    ),
    fundingExtremeBps: validateDecParam(
      "fundingExtremeBps",
      params.fundingExtremeBps ?? DEFAULT_FUNDING_EXTREME_BPS,
      MIN_FUNDING_EXTREME_BPS,
      MAX_FUNDING_EXTREME_BPS,
    ),
  };
}

export const PERP_DERIVATIVES_MANIFEST: PluginManifest = {
  id: PLUGIN_PERP_DERIVATIVES_ID,
  version: "0.1.0",
  kind: "indicator",
  displayName: "Perpetual Derivatives & OI Signals",
  description:
    "Computes aligned basis (bps), open interest USD, funding rate (bps), top-trader L/S ratio, and OI regime signals.",
  paramsSchema: {
    oiSurgePct: {
      type: "decimal",
      label: "OI Surge Threshold (%)",
      description: "Minimum single-step OI expansion % to emit an OI breakout signal.",
      defaultValue: DEFAULT_OI_SURGE_PCT,
      min: MIN_OI_SURGE_PCT,
      max: MAX_OI_SURGE_PCT,
    },
    fundingExtremeBps: {
      type: "decimal",
      label: "Funding Extreme (bps)",
      description: "Absolute funding rate in bps triggering crowded_funding_warning.",
      defaultValue: DEFAULT_FUNDING_EXTREME_BPS,
      min: MIN_FUNDING_EXTREME_BPS,
      max: MAX_FUNDING_EXTREME_BPS,
    },
  },
  seriesSchema: {
    openInterestUsd: {
      label: "Open Interest (USDT)",
      pane: "subpane",
      style: "line",
      subpaneGroup: "oi",
    },
    basisBps: {
      label: "Basis (bps)",
      pane: "subpane",
      style: "histogram",
      subpaneGroup: "rates",
    },
    fundingBps: {
      label: "Funding (bps)",
      pane: "subpane",
      style: "line",
      subpaneGroup: "rates",
    },
    topTraderLsRatio: {
      label: "Top L/S Ratio",
      pane: "subpane",
      style: "line",
      subpaneGroup: "ratio",
    },
  },
  signalsSchema: {
    oi_breakout_long: {
      label: "OI Breakout Long",
      direction: "bullish",
      description:
        "Single-step open interest USD expansion meets or exceeds oiSurgePct% on a bullish or flat closed bar.",
    },
    oi_breakout_short: {
      label: "OI Breakout Short",
      direction: "bearish",
      description:
        "Single-step open interest USD expansion meets or exceeds oiSurgePct% on a bearish closed bar.",
    },
    crowded_funding_warning: {
      label: "Crowded Funding Warning",
      direction: "neutral",
      description:
        "Absolute funding rate in bps meets or exceeds fundingExtremeBps (emits bearish when positive, bullish when negative).",
    },
  },
  dataRequirements: {
    requiresPerpetual: true,
    derivativeKinds: [
      "mark_price",
      "index_price",
      "premium_index",
      "open_interest",
      "open_interest_value",
      "funding_rate",
      "top_long_short_position_ratio",
    ],
  },
};

export const perpDerivativesPlugin: TalariaPlugin<PerpDerivativesParams, PluginComputedResult> = {
  manifest: PERP_DERIVATIVES_MANIFEST,

  validateParams(params: PerpDerivativesParams = {}): void {
    resolveAndValidateParams(params);
  },

  compute(
    ctx: PluginReadonlyContext,
    params: PerpDerivativesParams = {},
  ): PluginComputedResult {
    const { oiSurgePct, fundingExtremeBps } = resolveAndValidateParams(params);

    if (ctx.instrument.contractType === "spot") {
      return {
        series: {
          openInterestUsd: [],
          basisBps: [],
          fundingBps: [],
          topTraderLsRatio: [],
        },
        overlays: [],
        signals: [],
      };
    }

    const bars = ctx.bars
      .filter((bar) => isBarVisibleInContext(bar, ctx))
      .slice()
      .sort((a, b) => a.tsEvent - b.tsEvent);

    const marks = ctx.alignDerivativesToBars("mark_price");
    const indices = ctx.alignDerivativesToBars("index_price");
    const premiums = ctx.alignDerivativesToBars("premium_index");
    const ois = ctx.alignDerivativesToBars("open_interest");
    const oiValues = ctx.alignDerivativesToBars("open_interest_value");
    const fundings = ctx.alignDerivativesToBars("funding_rate");
    const ratios = ctx.alignDerivativesToBars("top_long_short_position_ratio");

    const basisBpsSeries: PluginSeriesPoint[] = [];
    const oiUsdSeries: PluginSeriesPoint[] = [];
    const fundingBpsSeries: PluginSeriesPoint[] = [];
    const lsRatioSeries: PluginSeriesPoint[] = [];
    const signals: PluginSignalEmission[] = [];

    let prevOiUsd: InstanceType<typeof FinDecimal> | null = null;
    let prevOiTs = -1;

    for (let i = 0; i < bars.length; i += 1) {
      const bar = bars[i]!;
      const mark = marks[i] ?? null;
      const idx = indices[i] ?? null;
      const prem = premiums[i] ?? null;
      const oi = ois[i] ?? null;
      const oiVal = oiValues[i] ?? null;
      const fr = fundings[i] ?? null;
      const ratio = ratios[i] ?? null;

      let basisVal: InstanceType<typeof FinDecimal> | null = null;
      if (prem) {
        basisVal = new FinDecimal(assertDecimalStr(prem.value)).times("10000");
      } else if (mark && idx) {
        const idxDec = new FinDecimal(assertDecimalStr(idx.value));
        if (idxDec.gt("0")) {
          basisVal = new FinDecimal(assertDecimalStr(mark.value))
            .minus(idxDec)
            .dividedBy(idxDec)
            .times("10000");
        }
      }
      basisBpsSeries.push({
        tsEvent: bar.tsEvent,
        value: basisVal ? formatDecimal(basisVal) : null,
      });

      let oiUsdDec: InstanceType<typeof FinDecimal> | null = null;
      let oiSourceTs = -1;
      if (oiVal) {
        oiUsdDec = new FinDecimal(assertDecimalStr(oiVal.value));
        oiSourceTs = oiVal.tsEvent;
      } else if (oi) {
        oiUsdDec = new FinDecimal(assertDecimalStr(oi.value)).times(
          new FinDecimal(assertDecimalStr(bar.close)),
        );
        oiSourceTs = oi.tsEvent;
      }
      oiUsdSeries.push({
        tsEvent: bar.tsEvent,
        value: oiUsdDec ? formatDecimal(oiUsdDec) : null,
      });

      const fundingBpsDec = fr
        ? new FinDecimal(assertDecimalStr(fr.value)).times("10000")
        : null;
      fundingBpsSeries.push({
        tsEvent: bar.tsEvent,
        value: fundingBpsDec ? formatDecimal(fundingBpsDec) : null,
      });

      lsRatioSeries.push({
        tsEvent: bar.tsEvent,
        value: ratio ? assertDecimalStr(ratio.value) : null,
      });

      if (oiUsdDec !== null && prevOiUsd !== null && prevOiUsd.gt("0") && oiSourceTs > prevOiTs) {
        const pctChange = oiUsdDec.minus(prevOiUsd).dividedBy(prevOiUsd).times("100");
        if (pctChange.gte(oiSurgePct)) {
          const barOpen = new FinDecimal(assertDecimalStr(bar.open));
          const barClose = new FinDecimal(assertDecimalStr(bar.close));
          const isUp = barClose.gte(barOpen);
          signals.push({
            signalName: isUp ? "oi_breakout_long" : "oi_breakout_short",
            tsEvent: bar.tsEvent,
            price: assertDecimalStr(bar.close),
            direction: isUp ? "bullish" : "bearish",
            metadata: {
              oiChangePct: formatDecimal(pctChange),
              openInterestUsd: formatDecimal(oiUsdDec),
            },
          });
        }
      }
      if (oiUsdDec !== null && oiSourceTs > prevOiTs) {
        prevOiUsd = oiUsdDec;
        prevOiTs = oiSourceTs;
      }

      if (fundingBpsDec !== null && fundingBpsDec.abs().gte(fundingExtremeBps)) {
        signals.push({
          signalName: "crowded_funding_warning",
          tsEvent: bar.tsEvent,
          price: assertDecimalStr(bar.close),
          direction: fundingBpsDec.gt("0") ? "bearish" : "bullish",
          metadata: {
            fundingBps: formatDecimal(fundingBpsDec),
          },
        });
      }
    }

    return {
      series: {
        openInterestUsd: oiUsdSeries,
        basisBps: basisBpsSeries,
        fundingBps: fundingBpsSeries,
        topTraderLsRatio: lsRatioSeries,
      },
      overlays: [],
      signals,
    };
  },

  describeChartOverlays(output: PluginComputedResult): readonly ChartOverlayPrimitive[] {
    return output.overlays ?? [];
  },
};

export const plugin = perpDerivativesPlugin;
export default perpDerivativesPlugin;
