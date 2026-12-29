import { Decimal } from "decimal.js";
import {
  addDec,
  assertDecimalStr,
  cmpDec,
  subDec,
  type BarRecord,
  type DecimalStr,
} from "@talaria/types";
import {
  detectMarketStructureBreaks,
  isBarVisibleInContext,
  type MarketStructureBreakDirection,
  type PluginComputedResult,
  type PluginManifest,
  type PluginReadonlyContext,
  type PluginSignalEmission,
  type TalariaPlugin,
} from "@talaria/plugin-sdk";

export const PLUGIN_BOS_PULLBACK_ID = "signal.bos-pullback" as const;

export interface BosPullbackParams {
  readonly confirmBars?: number;
  readonly maxPullbackBars?: number;
  readonly tolerancePct?: DecimalStr;
}

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

const HUNDRED = new FinDecimal("100");

const DEFAULT_CONFIRM_BARS = 3;
const MIN_CONFIRM_BARS = 1;
const MAX_CONFIRM_BARS = 50;

const DEFAULT_MAX_PULLBACK_BARS = 12;
const MIN_MAX_PULLBACK_BARS = 1;
const MAX_MAX_PULLBACK_BARS = 100;

const DEFAULT_TOLERANCE_PCT = assertDecimalStr("0.25");
const MIN_TOLERANCE_PCT = assertDecimalStr("0");
const MAX_TOLERANCE_PCT = assertDecimalStr("5");

function validateIntRange(name: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(
      `BOS Pullback ${name} must be an integer between ${min} and ${max}, got: ${value}`,
    );
  }
}

function resolveAndValidateParams(params: BosPullbackParams = {}): {
  readonly confirmBars: number;
  readonly maxPullbackBars: number;
  readonly tolerancePctStr: DecimalStr;
  readonly tolerancePctDec: InstanceType<typeof FinDecimal>;
} {
  const confirmBars = params.confirmBars ?? DEFAULT_CONFIRM_BARS;
  const maxPullbackBars = params.maxPullbackBars ?? DEFAULT_MAX_PULLBACK_BARS;
  validateIntRange("confirmBars", confirmBars, MIN_CONFIRM_BARS, MAX_CONFIRM_BARS);
  validateIntRange("maxPullbackBars", maxPullbackBars, MIN_MAX_PULLBACK_BARS, MAX_MAX_PULLBACK_BARS);

  const tolerancePctStr = assertDecimalStr(params.tolerancePct ?? DEFAULT_TOLERANCE_PCT);
  const tolerancePctDec = new FinDecimal(tolerancePctStr);
  if (tolerancePctDec.lt(MIN_TOLERANCE_PCT) || tolerancePctDec.gt(MAX_TOLERANCE_PCT)) {
    throw new RangeError(
      `BOS Pullback tolerancePct must be between ${MIN_TOLERANCE_PCT} and ${MAX_TOLERANCE_PCT}, got: ${tolerancePctStr}`,
    );
  }

  return { confirmBars, maxPullbackBars, tolerancePctStr, tolerancePctDec };
}

function isPullbackHold(
  bar: BarRecord,
  direction: MarketStructureBreakDirection,
  lowerBand: DecimalStr,
  upperBand: DecimalStr,
): boolean {
  const barClose = assertDecimalStr(bar.close);
  if (direction === "bullish") {
    const barLow = assertDecimalStr(bar.low);
    return cmpDec(barLow, upperBand) <= 0 && cmpDec(barClose, lowerBand) >= 0;
  }
  const barHigh = assertDecimalStr(bar.high);
  return cmpDec(barHigh, lowerBand) >= 0 && cmpDec(barClose, upperBand) <= 0;
}

export const BOS_PULLBACK_MANIFEST: PluginManifest = {
  id: PLUGIN_BOS_PULLBACK_ID,
  version: "0.1.0",
  kind: "signal",
  displayName: "BOS Pullback",
  description:
    "Emits bullish or bearish signals when price pulls back to retest and hold a recent Break of Structure (BOS) level.",
  paramsSchema: {
    confirmBars: {
      type: "integer",
      label: "Confirmation Bars",
      description: "Number of closed bars required on each side of a swing pivot.",
      defaultValue: DEFAULT_CONFIRM_BARS,
      min: MIN_CONFIRM_BARS,
      max: MAX_CONFIRM_BARS,
    },
    maxPullbackBars: {
      type: "integer",
      label: "Max Pullback Bars",
      description: "Maximum number of closed bars after the BOS within which a pullback is valid.",
      defaultValue: DEFAULT_MAX_PULLBACK_BARS,
      min: MIN_MAX_PULLBACK_BARS,
      max: MAX_MAX_PULLBACK_BARS,
    },
    tolerancePct: {
      type: "decimal",
      label: "Tolerance %",
      description: "Price band percentage around the broken BOS level for pullback and hold checks.",
      defaultValue: DEFAULT_TOLERANCE_PCT,
      min: MIN_TOLERANCE_PCT,
      max: MAX_TOLERANCE_PCT,
    },
  },
  signalsSchema: {
    bos_pullback_bullish: {
      label: "Bullish BOS Pullback",
      direction: "bullish",
      description:
        "Latest closed bar retests and holds above a recent bullish Break of Structure level.",
    },
    bos_pullback_bearish: {
      label: "Bearish BOS Pullback",
      direction: "bearish",
      description:
        "Latest closed bar retests and holds below a recent bearish Break of Structure level.",
    },
  },
  dataRequirements: {},
};

export const bosPullbackPlugin: TalariaPlugin<BosPullbackParams, PluginComputedResult> = {
  manifest: BOS_PULLBACK_MANIFEST,

  validateParams(params: BosPullbackParams = {}): void {
    resolveAndValidateParams(params);
  },

  compute(ctx: PluginReadonlyContext, params: BosPullbackParams = {}): PluginComputedResult {
    const { confirmBars, maxPullbackBars, tolerancePctDec } = resolveAndValidateParams(params);

    const bars = ctx.bars
      .filter((bar) => isBarVisibleInContext(bar, ctx))
      .slice()
      .sort((a, b) => a.tsEvent - b.tsEvent);

    if (bars.length < 2) {
      return { signals: [] };
    }

    const priorBars = bars.slice(0, -1);
    const breaks = detectMarketStructureBreaks(priorBars, confirmBars);
    if (breaks.length === 0) {
      return { signals: [] };
    }

    const latestBreak = breaks[breaks.length - 1]!;
    if (latestBreak.breakKind !== "bos") {
      return { signals: [] };
    }

    const lastBarIndex = bars.length - 1;
    const distance = lastBarIndex - latestBreak.breakBarIndex;
    if (distance < 1 || distance > maxPullbackBars) {
      return { signals: [] };
    }

    const tolDec = new FinDecimal(latestBreak.levelPrice).times(tolerancePctDec).dividedBy(HUNDRED);
    const tolStr = assertDecimalStr(tolDec.isZero() ? "0" : tolDec.toFixed());
    const upperBand = addDec(latestBreak.levelPrice, tolStr);
    const lowerBand = subDec(latestBreak.levelPrice, tolStr);

    const lastBar = bars[lastBarIndex]!;
    if (!isPullbackHold(lastBar, latestBreak.direction, lowerBand, upperBand)) {
      return { signals: [] };
    }

    for (let k = latestBreak.breakBarIndex + 1; k <= bars.length - 2; k += 1) {
      if (isPullbackHold(bars[k]!, latestBreak.direction, lowerBand, upperBand)) {
        return { signals: [] };
      }
    }

    const structureKey = `bos-choch:bos-${latestBreak.direction}:${ctx.instrument.instrumentId}:${ctx.timeframe}:${latestBreak.pivotTs}:${latestBreak.breakTs}`;
    const signalName =
      latestBreak.direction === "bullish" ? "bos_pullback_bullish" : "bos_pullback_bearish";

    const signals: PluginSignalEmission[] = [
      {
        signalName,
        tsEvent: lastBar.tsEvent,
        price: assertDecimalStr(lastBar.close),
        direction: latestBreak.direction,
        metadata: {
          structureKey,
          levelPrice: latestBreak.levelPrice,
          breakTs: String(latestBreak.breakTs),
          breakKind: "bos",
        },
      },
    ];

    return { signals };
  },
};

export const plugin = bosPullbackPlugin;
export default bosPullbackPlugin;
