import { Decimal } from "decimal.js";
import {
  assertDecimalStr,
  type BarRecord,
  type DecimalStr,
  type Timeframe,
} from "@talaria/types";
import {
  getContextRecordAvailableTs,
  isBarVisibleInContext,
  type ChartOverlayPrimitive,
  type PluginComputedResult,
  type PluginManifest,
  type PluginReadonlyContext,
  type PluginSignalEmission,
  type TalariaPlugin,
} from "@talaria/plugin-sdk";

export const PLUGIN_AUTO_FIBONACCI_ID = "structure.auto-fibonacci" as const;

export type AutoFibonacciDirectionParam = "auto" | "bullish" | "bearish";
export type AutoFibonacciPriceScaleMode = "linear" | "log";
export type AutoFibonacciGoldenPocketMode = "classic_618_65" | "wide_618_786";
export type AutoFibonacciOverlayRole = "retracement" | "extension" | "golden_pocket";

export interface AutoFibonacciParams {
  readonly swingLeft?: number;
  readonly swingRight?: number;
  readonly minSwingAtrMult?: DecimalStr;
  readonly lookbackBars?: number;
  readonly direction?: AutoFibonacciDirectionParam;
  readonly priceScaleMode?: AutoFibonacciPriceScaleMode;
  readonly enableExtensions?: boolean;
  readonly goldenPocketMode?: AutoFibonacciGoldenPocketMode;
  readonly touchToleranceBps?: DecimalStr;
}

export interface AutoFibonacciOverlayMetadata {
  readonly role: AutoFibonacciOverlayRole;
  readonly ratio: string;
  readonly direction: "bullish" | "bearish";
  readonly priceScaleMode: AutoFibonacciPriceScaleMode;
  readonly anchorStartTs: number;
  readonly anchorEndTs: number;
  readonly anchorLowPrice: DecimalStr;
  readonly anchorHighPrice: DecimalStr;
  readonly sampleStartTs: number;
  readonly sampleEndTs: number;
}

export interface AutoFibonacciOverlayPrimitive extends ChartOverlayPrimitive {
  readonly metadata?: AutoFibonacciOverlayMetadata;
}

export interface AutoFibonacciComputedResult extends PluginComputedResult {
  readonly overlays?: readonly AutoFibonacciOverlayPrimitive[];
}

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

type FinDec = InstanceType<typeof FinDecimal>;

const ZERO = new FinDecimal("0");
const ONE = new FinDecimal("1");
const QUARTER = new FinDecimal("0.25");
const INVALIDATED_IMPULSE_WEIGHT = new FinDecimal("0.15");
const TEN_THOUSAND = new FinDecimal("10000");
const LOG_ABS_LIMIT = new FinDecimal("500");
const ATR_LENGTH = 14;
const GP_COOLDOWN_BARS = 3;
const MAX_LN_CACHE = 8192;
const LN_CACHE = new Map<string, FinDec>();

const RETRACEMENT_RATIOS: readonly string[] = [
  "0",
  "0.236",
  "0.382",
  "0.5",
  "0.618",
  "0.786",
  "1",
];

const BOUNCE_RATIOS: readonly string[] = [
  "0.236",
  "0.382",
  "0.5",
  "0.618",
  "0.786",
];

const EXTENSION_RATIOS: readonly string[] = ["1.272", "1.618", "2", "2.618"];
const RATIO_0618 = assertDecimalStr("0.618");
const RATIO_065 = assertDecimalStr("0.65");
const RATIO_0786 = assertDecimalStr("0.786");

const DEFAULT_SWING_LEFT = 3;
const DEFAULT_SWING_RIGHT = 3;
const MIN_SWING = 1;
const MAX_SWING = 25;

const DEFAULT_MIN_SWING_ATR_MULT = assertDecimalStr("2.5");
const MIN_MIN_SWING_ATR_MULT = assertDecimalStr("0");
const MAX_MIN_SWING_ATR_MULT = assertDecimalStr("20");

const DEFAULT_LOOKBACK_BARS = 120;
const MIN_LOOKBACK_BARS = 10;
const MAX_LOOKBACK_BARS = 500;

const DEFAULT_DIRECTION: AutoFibonacciDirectionParam = "auto";
const DEFAULT_PRICE_SCALE_MODE: AutoFibonacciPriceScaleMode = "linear";
const DEFAULT_ENABLE_EXTENSIONS = true;
const DEFAULT_GOLDEN_POCKET_MODE: AutoFibonacciGoldenPocketMode = "classic_618_65";

const DEFAULT_TOUCH_TOLERANCE_BPS = assertDecimalStr("15");
const MIN_TOUCH_TOLERANCE_BPS = assertDecimalStr("0");
const MAX_TOUCH_TOLERANCE_BPS = assertDecimalStr("500");

interface ResolvedParams {
  readonly swingLeft: number;
  readonly swingRight: number;
  readonly minSwingAtrMult: FinDec;
  readonly lookbackBars: number;
  readonly direction: AutoFibonacciDirectionParam;
  readonly priceScaleMode: AutoFibonacciPriceScaleMode;
  readonly enableExtensions: boolean;
  readonly goldenPocketMode: AutoFibonacciGoldenPocketMode;
  readonly touchToleranceBps: FinDec;
}

interface FibBarFeature {
  readonly bar: BarRecord;
  readonly tsEvent: number;
  readonly tsAvailable: number;
  readonly openDec: FinDec;
  readonly highDec: FinDec;
  readonly lowDec: FinDec;
  readonly closeDec: FinDec;
  readonly atrDec: FinDec;
}

interface ConfirmedExtreme {
  readonly kind: "high" | "low";
  readonly idx: number;
  readonly confirmIdx: number;
  readonly tsEvent: number;
  readonly confirmTs: number;
  readonly confirmEventTs: number;
  readonly valDec: FinDec;
}

interface DominantImpulse {
  readonly direction: "bullish" | "bearish";
  readonly startPivot: ConfirmedExtreme;
  readonly endPivot: ConfirmedExtreme;
  readonly anchorLowDec: FinDec;
  readonly anchorHighDec: FinDec;
  readonly anchorLowStr: DecimalStr;
  readonly anchorHighStr: DecimalStr;
  readonly ampDec: FinDec;
}

interface ComputedFibLevel {
  readonly ratio: string;
  readonly role: "retracement" | "extension";
  readonly valDec: FinDec;
  readonly valStr: DecimalStr;
  readonly key: string;
}

interface ComputedFibPlan {
  readonly impulse: DominantImpulse;
  readonly sampleStartTs: number;
  readonly sampleEndTs: number;
  readonly retracements: readonly ComputedFibLevel[];
  readonly extensions: readonly ComputedFibLevel[];
  readonly gpLowerDec: FinDec;
  readonly gpUpperDec: FinDec;
  readonly gpLowerStr: DecimalStr;
  readonly gpUpperStr: DecimalStr;
  readonly gpKey: string;
  readonly gpRatioLabel: string;
}

export const AUTO_FIBONACCI_MANIFEST: PluginManifest = {
  id: PLUGIN_AUTO_FIBONACCI_ID,
  version: "0.1.0",
  kind: "structure",
  displayName: "Auto Fibonacci Retracement & Extensions",
  description:
    "Lookahead-free automatic Fibonacci retracements, extensions, and Golden Pocket zones anchored on confirmed ATR-filtered dominant swing impulses in linear or logarithmic coordinates.",
  paramsSchema: {
    swingLeft: {
      type: "integer",
      label: "Swing Left Bars",
      description: "Closed bars required to the left of a swing high/low anchor.",
      defaultValue: DEFAULT_SWING_LEFT,
      min: MIN_SWING,
      max: MAX_SWING,
    },
    swingRight: {
      type: "integer",
      label: "Swing Right Bars",
      description: "Closed bars required to the right before a swing anchor is confirmed.",
      defaultValue: DEFAULT_SWING_RIGHT,
      min: MIN_SWING,
      max: MAX_SWING,
    },
    minSwingAtrMult: {
      type: "decimal",
      label: "Min Swing Amplitude (ATR Mult)",
      description: "Minimum swing height in ATR(14) multiples required for dominant impulse selection.",
      defaultValue: DEFAULT_MIN_SWING_ATR_MULT,
      min: MIN_MIN_SWING_ATR_MULT,
      max: MAX_MIN_SWING_ATR_MULT,
    },
    lookbackBars: {
      type: "integer",
      label: "Lookback Bars",
      description: "Trailing closed bars inspected to locate the latest dominant impulse leg.",
      defaultValue: DEFAULT_LOOKBACK_BARS,
      min: MIN_LOOKBACK_BARS,
      max: MAX_LOOKBACK_BARS,
    },
    direction: {
      type: "enum",
      label: "Impulse Direction",
      description: "Select auto (latest confirmed leg), bullish only, or bearish only.",
      defaultValue: DEFAULT_DIRECTION,
      options: ["auto", "bullish", "bearish"],
    },
    priceScaleMode: {
      type: "enum",
      label: "Price Scale Mode",
      description: "Compute Fibonacci projections in linear price or logarithmic ln(price) scale.",
      defaultValue: DEFAULT_PRICE_SCALE_MODE,
      options: ["linear", "log"],
    },
    enableExtensions: {
      type: "boolean",
      label: "Enable Extensions",
      description: "Include Fibonacci extension targets (1.272, 1.618, 2.0, 2.618).",
      defaultValue: DEFAULT_ENABLE_EXTENSIONS,
    },
    goldenPocketMode: {
      type: "enum",
      label: "Golden Pocket Zone",
      description: "Select classic 0.618-0.65 or wide 0.618-0.786 Golden Pocket zone.",
      defaultValue: DEFAULT_GOLDEN_POCKET_MODE,
      options: ["classic_618_65", "wide_618_786"],
    },
    touchToleranceBps: {
      type: "decimal",
      label: "Touch Tolerance (bps)",
      description: "Basis-point tolerance for Fibonacci level touch, bounce, and extension triggers.",
      defaultValue: DEFAULT_TOUCH_TOLERANCE_BPS,
      min: MIN_TOUCH_TOLERANCE_BPS,
      max: MAX_TOUCH_TOLERANCE_BPS,
    },
  },
  signalsSchema: {
    fib_golden_pocket_touch_bullish: {
      label: "Bullish Golden Pocket Touch",
      direction: "bullish",
      description: "Latest closed bar tests a bullish Fibonacci Golden Pocket and holds on close.",
    },
    fib_golden_pocket_touch_bearish: {
      label: "Bearish Golden Pocket Touch",
      direction: "bearish",
      description: "Latest closed bar tests a bearish Fibonacci Golden Pocket and holds on close.",
    },
    fib_level_bounce_bullish: {
      label: "Bullish Fib Retracement Bounce",
      direction: "bullish",
      description: "Latest closed bar wicks a bullish retracement level and closes bullishly above it.",
    },
    fib_level_bounce_bearish: {
      label: "Bearish Fib Retracement Rejection",
      direction: "bearish",
      description: "Latest closed bar wicks a bearish retracement level and closes bearishly below it.",
    },
    fib_extension_reached_bullish: {
      label: "Bullish Fib Extension Reached",
      direction: "bullish",
      description: "Latest closed bar reaches a bullish Fibonacci extension target for the first time.",
    },
    fib_extension_reached_bearish: {
      label: "Bearish Fib Extension Reached",
      direction: "bearish",
      description: "Latest closed bar reaches a bearish Fibonacci extension target for the first time.",
    },
  },
  dataRequirements: {},
};

function validateInt(name: string, val: number, minVal: number, maxVal: number): void {
  if (!Number.isInteger(val) || val < minVal || val > maxVal) {
    throw new RangeError(`${name} must be an integer between ${minVal} and ${maxVal}, got: ${val}`);
  }
}

function validateEnum<T extends string>(
  name: string,
  val: string,
  allowed: readonly T[],
): T {
  if (!(allowed as readonly string[]).includes(val)) {
    throw new RangeError(`${name} must be one of [${allowed.join(", ")}], got: ${val}`);
  }
  return val as T;
}

function validateBool(name: string, val: boolean): void {
  if (typeof val !== "boolean") {
    throw new RangeError(`${name} must be a boolean, got: ${String(val)}`);
  }
}

function validateDec(
  name: string,
  raw: DecimalStr,
  minStr: DecimalStr,
  maxStr: DecimalStr,
): FinDec {
  const normalized = assertDecimalStr(raw);
  const dec = new FinDecimal(normalized);
  if (dec.lt(minStr) || dec.gt(maxStr)) {
    throw new RangeError(`${name} must be between ${minStr} and ${maxStr}, got: ${normalized}`);
  }
  return dec;
}

function resolveAndValidateParams(params: AutoFibonacciParams = {}): ResolvedParams {
  const swingLeft = params.swingLeft ?? DEFAULT_SWING_LEFT;
  const swingRight = params.swingRight ?? DEFAULT_SWING_RIGHT;
  const lookbackBars = params.lookbackBars ?? DEFAULT_LOOKBACK_BARS;
  const direction = validateEnum(
    "direction",
    params.direction ?? DEFAULT_DIRECTION,
    ["auto", "bullish", "bearish"],
  );
  const priceScaleMode = validateEnum(
    "priceScaleMode",
    params.priceScaleMode ?? DEFAULT_PRICE_SCALE_MODE,
    ["linear", "log"],
  );
  const enableExtensions = params.enableExtensions ?? DEFAULT_ENABLE_EXTENSIONS;
  const goldenPocketMode = validateEnum(
    "goldenPocketMode",
    params.goldenPocketMode ?? DEFAULT_GOLDEN_POCKET_MODE,
    ["classic_618_65", "wide_618_786"],
  );

  validateInt("swingLeft", swingLeft, MIN_SWING, MAX_SWING);
  validateInt("swingRight", swingRight, MIN_SWING, MAX_SWING);
  validateInt("lookbackBars", lookbackBars, MIN_LOOKBACK_BARS, MAX_LOOKBACK_BARS);
  validateBool("enableExtensions", enableExtensions);

  return {
    swingLeft,
    swingRight,
    minSwingAtrMult: validateDec(
      "minSwingAtrMult",
      params.minSwingAtrMult ?? DEFAULT_MIN_SWING_ATR_MULT,
      MIN_MIN_SWING_ATR_MULT,
      MAX_MIN_SWING_ATR_MULT,
    ),
    lookbackBars,
    direction,
    priceScaleMode,
    enableExtensions,
    goldenPocketMode,
    touchToleranceBps: validateDec(
      "touchToleranceBps",
      params.touchToleranceBps ?? DEFAULT_TOUCH_TOLERANCE_BPS,
      MIN_TOUCH_TOLERANCE_BPS,
      MAX_TOUCH_TOLERANCE_BPS,
    ),
  };
}

function formatDec(dec: FinDec): DecimalStr {
  if (!dec.isFinite()) {
    throw new RangeError(`Non-finite decimal computation: ${dec.toString()}`);
  }
  const rounded = dec.toDecimalPlaces(8, FinDecimal.ROUND_HALF_UP);
  return assertDecimalStr(rounded.isZero() ? "0" : rounded.toFixed());
}

function formatDisplayVal(dec: FinDec, displayScale: number): string {
  const safeDecimals = Math.max(0, Math.min(6, Math.trunc(displayScale)));
  const rounded = dec.toDecimalPlaces(safeDecimals, FinDecimal.ROUND_HALF_UP);
  return rounded.isZero() ? "0" : rounded.toFixed(safeDecimals);
}

function cachedLn(val: FinDec): FinDec | null {
  if (!val.isFinite() || val.lte(ZERO)) {
    return null;
  }
  const key = val.toString();
  const cached = LN_CACHE.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const computed = val.ln();
  if (!computed.isFinite() || computed.abs().gt(LOG_ABS_LIMIT)) {
    return null;
  }
  if (LN_CACHE.size >= MAX_LN_CACHE) {
    const oldest = LN_CACHE.keys().next().value;
    if (oldest !== undefined) {
      LN_CACHE.delete(oldest);
    }
  }
  LN_CACHE.set(key, computed);
  return computed;
}

function computeFibFeatures(
  bars: readonly BarRecord[],
  ctx: Pick<PluginReadonlyContext, "useSourceTsAvailable">,
): FibBarFeature[] {
  const features: FibBarFeature[] = [];
  const atrLenDec = new FinDecimal(String(ATR_LENGTH));
  const atrDecayDec = new FinDecimal(String(ATR_LENGTH - 1));
  let trSum = ZERO;
  let prevAtr = ZERO;
  let prevClose = ZERO;

  for (let idx = 0; idx < bars.length; idx += 1) {
    const bar = bars[idx]!;
    const openDec = new FinDecimal(assertDecimalStr(bar.open));
    const highDec = new FinDecimal(assertDecimalStr(bar.high));
    const lowDec = new FinDecimal(assertDecimalStr(bar.low));
    const closeDec = new FinDecimal(assertDecimalStr(bar.close));

    const hlSpan = highDec.minus(lowDec).abs();
    let tr = hlSpan;
    if (idx > 0) {
      const hcSpan = highDec.minus(prevClose).abs();
      const lcSpan = lowDec.minus(prevClose).abs();
      tr = FinDecimal.max(hlSpan, hcSpan, lcSpan);
    }

    let atrDec: FinDec;
    if (idx < ATR_LENGTH) {
      trSum = trSum.plus(tr);
      atrDec = trSum.dividedBy(new FinDecimal(String(idx + 1)));
      if (idx === ATR_LENGTH - 1) {
        prevAtr = atrDec;
      }
    } else {
      prevAtr = prevAtr.times(atrDecayDec).plus(tr).dividedBy(atrLenDec);
      atrDec = prevAtr;
    }

    features.push({
      bar,
      tsEvent: bar.tsEvent,
      tsAvailable: getContextRecordAvailableTs(bar, ctx),
      openDec,
      highDec,
      lowDec,
      closeDec,
      atrDec,
    });
    prevClose = closeDec;
  }

  return features;
}

function extractConfirmedExtremes(
  win: readonly FibBarFeature[],
  swingLeft: number,
  swingRight: number,
): ConfirmedExtreme[] {
  const out: ConfirmedExtreme[] = [];
  const lastCenter = win.length - 1 - swingRight;

  for (let idx = swingLeft; idx <= lastCenter; idx += 1) {
    const cur = win[idx]!;
    const confirmIdx = idx + swingRight;
    const confirmBar = win[confirmIdx]!;
    let isSwingHigh = true;
    let isSwingLow = true;

    for (let offset = -swingLeft; offset <= swingRight; offset += 1) {
      if (offset === 0) continue;
      const neighbor = win[idx + offset]!;
      if (isSwingHigh && cur.highDec.lte(neighbor.highDec)) {
        isSwingHigh = false;
      }
      if (isSwingLow && cur.lowDec.gte(neighbor.lowDec)) {
        isSwingLow = false;
      }
      if (!isSwingHigh && !isSwingLow) {
        break;
      }
    }

    if (isSwingHigh) {
      out.push({
        kind: "high",
        idx,
        confirmIdx,
        tsEvent: cur.tsEvent,
        confirmTs: confirmBar.tsAvailable,
        confirmEventTs: confirmBar.tsEvent,
        valDec: cur.highDec,
      });
    }
    if (isSwingLow) {
      out.push({
        kind: "low",
        idx,
        confirmIdx,
        tsEvent: cur.tsEvent,
        confirmTs: confirmBar.tsAvailable,
        confirmEventTs: confirmBar.tsEvent,
        valDec: cur.lowDec,
      });
    }
  }

  return out;
}

interface ScoredImpulse {
  readonly impulse: DominantImpulse;
  readonly invalidated: boolean;
  readonly scoreDec: FinDec;
}

function scoreImpulseCandidate(
  win: readonly FibBarFeature[],
  impulse: DominantImpulse,
  recencyDenom: FinDec,
): ScoredImpulse {
  const lastIdx = win.length - 1;
  let invalidated = false;
  for (let k = impulse.endPivot.idx + 1; k <= lastIdx; k += 1) {
    const feat = win[k]!;
    const invTol = feat.atrDec.times(QUARTER);
    if (impulse.direction === "bullish") {
      if (feat.closeDec.lt(impulse.anchorLowDec.minus(invTol))) {
        invalidated = true;
        break;
      }
    } else if (feat.closeDec.gt(impulse.anchorHighDec.plus(invTol))) {
      invalidated = true;
      break;
    }
  }

  const ageBars = new FinDecimal(String(Math.max(0, lastIdx - impulse.endPivot.idx)));
  const recencyWeight = ONE.dividedBy(ONE.plus(ageBars.dividedBy(recencyDenom)));
  const activeFactor = invalidated ? INVALIDATED_IMPULSE_WEIGHT : ONE;
  const scoreDec = impulse.ampDec.times(recencyWeight).times(activeFactor);
  return { impulse, invalidated, scoreDec };
}

function pickHigherScoredImpulse(
  a: ScoredImpulse | null,
  b: ScoredImpulse | null,
): ScoredImpulse | null {
  if (a === null) return b;
  if (b === null) return a;
  const cmp = a.scoreDec.comparedTo(b.scoreDec);
  if (cmp !== 0) return cmp > 0 ? a : b;
  if (a.impulse.endPivot.idx !== b.impulse.endPivot.idx) {
    return a.impulse.endPivot.idx > b.impulse.endPivot.idx ? a : b;
  }
  return a.impulse.ampDec.gte(b.impulse.ampDec) ? a : b;
}

function findDominantImpulse(
  win: readonly FibBarFeature[],
  extremes: readonly ConfirmedExtreme[],
  resolved: ResolvedParams,
): DominantImpulse | null {
  let bestBullish: ScoredImpulse | null = null;
  let bestBearish: ScoredImpulse | null = null;
  const recencyDenom = new FinDecimal(String(Math.max(15, Math.floor(win.length / 3))));

  for (let i = 0; i < extremes.length; i += 1) {
    const endPivot = extremes[i]!;
    const confirmAtr = win[endPivot.confirmIdx]!.atrDec;
    const minAmp = confirmAtr.times(resolved.minSwingAtrMult);

    if (endPivot.kind === "high") {
      if (resolved.direction === "bearish") continue;
      let bestStart: ConfirmedExtreme | null = null;
      for (let j = i - 1; j >= 0; j -= 1) {
        const cand = extremes[j]!;
        if (cand.idx >= endPivot.idx) continue;
        if (cand.kind === "high" && cand.valDec.gte(endPivot.valDec)) {
          break;
        }
        if (cand.kind === "low") {
          let brokenBelow = false;
          for (let k = j + 1; k < i; k += 1) {
            const mid = extremes[k]!;
            if (mid.kind === "low" && mid.valDec.lt(cand.valDec)) {
              brokenBelow = true;
              break;
            }
          }
          if (!brokenBelow && cand.valDec.lt(endPivot.valDec)) {
            if (bestStart === null || cand.valDec.lt(bestStart.valDec)) {
              bestStart = cand;
            }
          }
        }
      }

      if (bestStart !== null) {
        if (
          resolved.priceScaleMode === "log" &&
          (bestStart.valDec.lte(ZERO) || endPivot.valDec.lte(ZERO))
        ) {
          continue;
        }
        const ampDec = endPivot.valDec.minus(bestStart.valDec);
        const meetsMin =
          confirmAtr.gt(ZERO)
            ? ampDec.gte(minAmp)
            : resolved.minSwingAtrMult.isZero() && ampDec.gt(ZERO);
        if (meetsMin) {
          const scored = scoreImpulseCandidate(
            win,
            {
              direction: "bullish",
              startPivot: bestStart,
              endPivot,
              anchorLowDec: bestStart.valDec,
              anchorHighDec: endPivot.valDec,
              anchorLowStr: formatDec(bestStart.valDec),
              anchorHighStr: formatDec(endPivot.valDec),
              ampDec,
            },
            recencyDenom,
          );
          bestBullish = pickHigherScoredImpulse(bestBullish, scored);
        }
      }
    } else {
      if (resolved.direction === "bullish") continue;
      let bestStart: ConfirmedExtreme | null = null;
      for (let j = i - 1; j >= 0; j -= 1) {
        const cand = extremes[j]!;
        if (cand.idx >= endPivot.idx) continue;
        if (cand.kind === "low" && cand.valDec.lte(endPivot.valDec)) {
          break;
        }
        if (cand.kind === "high") {
          let brokenAbove = false;
          for (let k = j + 1; k < i; k += 1) {
            const mid = extremes[k]!;
            if (mid.kind === "high" && mid.valDec.gt(cand.valDec)) {
              brokenAbove = true;
              break;
            }
          }
          if (!brokenAbove && cand.valDec.gt(endPivot.valDec)) {
            if (bestStart === null || cand.valDec.gt(bestStart.valDec)) {
              bestStart = cand;
            }
          }
        }
      }

      if (bestStart !== null) {
        if (
          resolved.priceScaleMode === "log" &&
          (endPivot.valDec.lte(ZERO) || bestStart.valDec.lte(ZERO))
        ) {
          continue;
        }
        const ampDec = bestStart.valDec.minus(endPivot.valDec);
        const meetsMin =
          confirmAtr.gt(ZERO)
            ? ampDec.gte(minAmp)
            : resolved.minSwingAtrMult.isZero() && ampDec.gt(ZERO);
        if (meetsMin) {
          const scored = scoreImpulseCandidate(
            win,
            {
              direction: "bearish",
              startPivot: bestStart,
              endPivot,
              anchorLowDec: endPivot.valDec,
              anchorHighDec: bestStart.valDec,
              anchorLowStr: formatDec(endPivot.valDec),
              anchorHighStr: formatDec(bestStart.valDec),
              ampDec,
            },
            recencyDenom,
          );
          bestBearish = pickHigherScoredImpulse(bestBearish, scored);
        }
      }
    }
  }

  if (resolved.direction === "bullish") {
    return bestBullish?.impulse ?? null;
  }
  if (resolved.direction === "bearish") {
    return bestBearish?.impulse ?? null;
  }
  return pickHigherScoredImpulse(bestBullish, bestBearish)?.impulse ?? null;
}

interface LogBounds {
  readonly lnLow: FinDec;
  readonly lnHigh: FinDec;
  readonly lnSpan: FinDec;
}

function projectFibRatioPrice(
  impulse: DominantImpulse,
  ratioStr: string,
  role: "retracement" | "extension",
  scaleMode: AutoFibonacciPriceScaleMode,
  logBounds: LogBounds | null,
): FinDec | null {
  const ratioDec = new FinDecimal(assertDecimalStr(ratioStr));
  if (scaleMode === "linear") {
    const span = impulse.anchorHighDec.minus(impulse.anchorLowDec);
    let val: FinDec;
    if (role === "retracement") {
      val =
        impulse.direction === "bullish"
          ? impulse.anchorHighDec.minus(span.times(ratioDec))
          : impulse.anchorLowDec.plus(span.times(ratioDec));
    } else {
      val =
        impulse.direction === "bullish"
          ? impulse.anchorLowDec.plus(span.times(ratioDec))
          : impulse.anchorHighDec.minus(span.times(ratioDec));
    }
    if (!val.isFinite() || val.lte(ZERO)) {
      return null;
    }
    return val;
  }

  if (logBounds === null) {
    return null;
  }
  let lnTarget: FinDec;
  if (role === "retracement") {
    lnTarget =
      impulse.direction === "bullish"
        ? logBounds.lnHigh.minus(logBounds.lnSpan.times(ratioDec))
        : logBounds.lnLow.plus(logBounds.lnSpan.times(ratioDec));
  } else {
    lnTarget =
      impulse.direction === "bullish"
        ? logBounds.lnLow.plus(logBounds.lnSpan.times(ratioDec))
        : logBounds.lnHigh.minus(logBounds.lnSpan.times(ratioDec));
  }
  if (!lnTarget.isFinite() || lnTarget.abs().gt(LOG_ABS_LIMIT)) {
    return null;
  }
  const res = lnTarget.exp();
  if (!res.isFinite() || res.lte(ZERO)) {
    return null;
  }
  return res;
}

function buildFibPlan(
  features: readonly FibBarFeature[],
  instrumentId: string,
  timeframe: Timeframe,
  resolved: ResolvedParams,
  reusePlan: ComputedFibPlan | null = null,
): ComputedFibPlan | null {
  if (features.length < resolved.swingLeft + resolved.swingRight + 2) {
    return null;
  }
  const winStart = Math.max(0, features.length - resolved.lookbackBars);
  const win = features.slice(winStart);
  const sampleStartTs = win[0]!.tsEvent;
  const sampleEndTs = win[win.length - 1]!.tsEvent;

  const extremes = extractConfirmedExtremes(
    win,
    resolved.swingLeft,
    resolved.swingRight,
  );
  const impulse = findDominantImpulse(win, extremes, resolved);
  if (impulse === null) {
    return null;
  }

  const anchorStartTs = impulse.startPivot.tsEvent;
  const anchorEndTs = impulse.endPivot.tsEvent;

  if (
    reusePlan !== null &&
    reusePlan.impulse.direction === impulse.direction &&
    reusePlan.impulse.startPivot.tsEvent === anchorStartTs &&
    reusePlan.impulse.endPivot.tsEvent === anchorEndTs &&
    reusePlan.impulse.anchorLowStr === impulse.anchorLowStr &&
    reusePlan.impulse.anchorHighStr === impulse.anchorHighStr
  ) {
    return {
      ...reusePlan,
      impulse,
      sampleStartTs,
      sampleEndTs,
    };
  }

  let logBounds: LogBounds | null = null;
  if (resolved.priceScaleMode === "log") {
    const lnLow = cachedLn(impulse.anchorLowDec);
    const lnHigh = cachedLn(impulse.anchorHighDec);
    if (lnLow === null || lnHigh === null) {
      return null;
    }
    logBounds = { lnLow, lnHigh, lnSpan: lnHigh.minus(lnLow) };
  }

  const retracements: ComputedFibLevel[] = [];
  const retByRatio = new Map<string, FinDec>();
  for (const ratio of RETRACEMENT_RATIOS) {
    const valDec = projectFibRatioPrice(
      impulse,
      ratio,
      "retracement",
      resolved.priceScaleMode,
      logBounds,
    );
    if (valDec === null) continue;
    retByRatio.set(ratio, valDec);
    retracements.push({
      ratio,
      role: "retracement",
      valDec,
      valStr: formatDec(valDec),
      key: `auto-fib:ret:${ratio}:${instrumentId}:${timeframe}:${impulse.direction}:${anchorStartTs}:${anchorEndTs}:${resolved.priceScaleMode}`,
    });
  }

  const extensions: ComputedFibLevel[] = [];
  if (resolved.enableExtensions) {
    for (const ratio of EXTENSION_RATIOS) {
      const valDec = projectFibRatioPrice(
        impulse,
        ratio,
        "extension",
        resolved.priceScaleMode,
        logBounds,
      );
      if (valDec === null) continue;
      extensions.push({
        ratio,
        role: "extension",
        valDec,
        valStr: formatDec(valDec),
        key: `auto-fib:ext:${ratio}:${instrumentId}:${timeframe}:${impulse.direction}:${anchorStartTs}:${anchorEndTs}:${resolved.priceScaleMode}`,
      });
    }
  }

  const gpUpperRatio =
    resolved.goldenPocketMode === "wide_618_786" ? RATIO_0786 : RATIO_065;
  const gpEdgeA =
    retByRatio.get(RATIO_0618) ??
    projectFibRatioPrice(
      impulse,
      RATIO_0618,
      "retracement",
      resolved.priceScaleMode,
      logBounds,
    );
  const gpEdgeB =
    retByRatio.get(gpUpperRatio) ??
    projectFibRatioPrice(
      impulse,
      gpUpperRatio,
      "retracement",
      resolved.priceScaleMode,
      logBounds,
    );
  if (gpEdgeA === null || gpEdgeB === null) {
    return null;
  }

  const gpLowerDec = FinDecimal.min(gpEdgeA, gpEdgeB);
  const gpUpperDec = FinDecimal.max(gpEdgeA, gpEdgeB);
  const gpRatioLabel =
    resolved.goldenPocketMode === "wide_618_786" ? "0.618-0.786" : "0.618-0.65";
  const gpKey = `auto-fib:gp:${instrumentId}:${timeframe}:${impulse.direction}:${anchorStartTs}:${anchorEndTs}:${resolved.priceScaleMode}:${resolved.goldenPocketMode}`;

  return {
    impulse,
    sampleStartTs,
    sampleEndTs,
    retracements,
    extensions,
    gpLowerDec,
    gpUpperDec,
    gpLowerStr: formatDec(gpLowerDec),
    gpUpperStr: formatDec(gpUpperDec),
    gpKey,
    gpRatioLabel,
  };
}

function buildOverlaysFromPlan(
  plan: ComputedFibPlan,
  timeframe: Timeframe,
  resolved: ResolvedParams,
  displayScale: number,
): AutoFibonacciOverlayPrimitive[] {
  const { impulse, sampleStartTs, sampleEndTs } = plan;
  const anchorStartTs = impulse.startPivot.tsEvent;
  const anchorEndTs = impulse.endPivot.tsEvent;
  const isBull = impulse.direction === "bullish";
  const overlays: AutoFibonacciOverlayPrimitive[] = [];

  const commonMeta = (
    role: AutoFibonacciOverlayRole,
    ratio: string,
  ): AutoFibonacciOverlayMetadata => ({
    role,
    ratio,
    direction: impulse.direction,
    priceScaleMode: resolved.priceScaleMode,
    anchorStartTs,
    anchorEndTs,
    anchorLowPrice: impulse.anchorLowStr,
    anchorHighPrice: impulse.anchorHighStr,
    sampleStartTs,
    sampleEndTs,
  });

  overlays.push({
    key: plan.gpKey,
    kind: "zone",
    title: `GP ${plan.gpRatioLabel}`,
    timeframe,
    geometry: {
      kind: "zone",
      lowerPrice: plan.gpLowerStr,
      upperPrice: plan.gpUpperStr,
      startTs: anchorEndTs,
    },
    metadata: commonMeta("golden_pocket", plan.gpRatioLabel),
  });

  for (const level of plan.retracements) {
    const disp = formatDisplayVal(level.valDec, displayScale);
    const label =
      level.ratio === "0"
        ? `Fib 0 (${isBull ? "High" : "Low"}) · ${disp}`
        : level.ratio === "1"
          ? `Fib 1 (${isBull ? "Low" : "High"}) · ${disp}`
          : `Fib ${level.ratio} · ${disp}`;
    overlays.push({
      key: level.key,
      kind: "key_level",
      title: label,
      timeframe,
      geometry: {
        kind: "key_level",
        price: level.valStr,
        startTs: anchorEndTs,
      },
      metadata: commonMeta("retracement", level.ratio),
    });
  }

  for (const level of plan.extensions) {
    const disp = formatDisplayVal(level.valDec, displayScale);
    overlays.push({
      key: level.key,
      kind: "key_level",
      title: `Ext ${level.ratio} · ${disp}`,
      timeframe,
      geometry: {
        kind: "key_level",
        price: level.valStr,
        startTs: anchorEndTs,
      },
      metadata: commonMeta("extension", level.ratio),
    });
  }

  return overlays;
}

function evaluateFibSignalsOnLatestBar(
  priorFeatures: readonly FibBarFeature[],
  lastFeat: FibBarFeature,
  plan: ComputedFibPlan,
  resolved: ResolvedParams,
): PluginSignalEmission[] {
  const prevFeat = priorFeatures[priorFeatures.length - 1]!;
  const tol = lastFeat.closeDec.abs().times(resolved.touchToleranceBps).dividedBy(TEN_THOUSAND);
  const { impulse, sampleStartTs, sampleEndTs } = plan;
  const isBull = impulse.direction === "bullish";
  const signals: PluginSignalEmission[] = [];

  const makeMeta = (
    structureKind: "key_level" | "zone",
    structureKey: string,
    ratio: string,
    levelPrice: DecimalStr,
  ): Readonly<Record<string, string | boolean | DecimalStr>> => ({
    structureKind,
    structureKey,
    ratio,
    direction: impulse.direction,
    priceScaleMode: resolved.priceScaleMode,
    levelPrice,
    anchorStartTs: String(impulse.startPivot.tsEvent),
    anchorEndTs: String(impulse.endPivot.tsEvent),
    anchorLowPrice: impulse.anchorLowStr,
    anchorHighPrice: impulse.anchorHighStr,
    sampleStartTs: String(sampleStartTs),
    sampleEndTs: String(sampleEndTs),
  });

  const hasMotion = lastFeat.highDec.gt(lastFeat.lowDec) || lastFeat.atrDec.gt(ZERO);

  // 1. Golden Pocket touch & hold (with cooldown window to prevent multi-bar spam)
  let gpTriggered = false;
  if (hasMotion) {
    const gpLoTol = plan.gpLowerDec.minus(tol);
    const gpHiTol = plan.gpUpperDec.plus(tol);
    const touchesGp = lastFeat.lowDec.lte(gpHiTol) && lastFeat.highDec.gte(gpLoTol);
    const holdsGp = isBull
      ? prevFeat.closeDec.gte(gpLoTol) && lastFeat.closeDec.gte(gpLoTol)
      : prevFeat.closeDec.lte(gpHiTol) && lastFeat.closeDec.lte(gpHiTol);

    if (touchesGp && holdsGp) {
      let inGpCooldown = false;
      const coolStart = Math.max(0, priorFeatures.length - GP_COOLDOWN_BARS);
      for (let i = coolStart; i < priorFeatures.length; i += 1) {
        const recent = priorFeatures[i]!;
        if (recent.tsEvent <= impulse.endPivot.confirmEventTs) continue;
        const recentTol = recent.closeDec.abs().times(resolved.touchToleranceBps).dividedBy(TEN_THOUSAND);
        const recentGpLo = plan.gpLowerDec.minus(recentTol);
        const recentGpHi = plan.gpUpperDec.plus(recentTol);
        const recentTouches =
          recent.lowDec.lte(recentGpHi) && recent.highDec.gte(recentGpLo);
        const recentHolds = isBull
          ? recent.closeDec.gte(recentGpLo)
          : recent.closeDec.lte(recentGpHi);
        if (recentTouches && recentHolds) {
          inGpCooldown = true;
          break;
        }
      }

      if (!inGpCooldown) {
        gpTriggered = true;
        if (isBull) {
          signals.push({
            signalName: "fib_golden_pocket_touch_bullish",
            tsEvent: lastFeat.tsEvent,
            price: formatDec(lastFeat.closeDec),
            direction: "bullish",
            metadata: {
              ...makeMeta("zone", plan.gpKey, plan.gpRatioLabel, plan.gpLowerStr),
              zoneLower: plan.gpLowerStr,
              zoneUpper: plan.gpUpperStr,
            },
          });
        } else {
          signals.push({
            signalName: "fib_golden_pocket_touch_bearish",
            tsEvent: lastFeat.tsEvent,
            price: formatDec(lastFeat.closeDec),
            direction: "bearish",
            metadata: {
              ...makeMeta("zone", plan.gpKey, plan.gpRatioLabel, plan.gpUpperStr),
              zoneLower: plan.gpLowerStr,
              zoneUpper: plan.gpUpperStr,
            },
          });
        }
      }
    }
  }

  // 2. Retracement bounce (skip redundant 0.618/0.786 inside Golden Pocket on the same bar as GP trigger)
  if (hasMotion) {
    let bestBounce: ComputedFibLevel | null = null;
    for (const level of plan.retracements) {
      if (!BOUNCE_RATIOS.includes(level.ratio)) continue;
      if (
        gpTriggered &&
        (level.ratio === RATIO_0618 ||
          (resolved.goldenPocketMode === "wide_618_786" && level.ratio === RATIO_0786))
      ) {
        continue;
      }
      const lvlLo = level.valDec.minus(tol);
      const lvlHi = level.valDec.plus(tol);
      const wicksLevel = lastFeat.lowDec.lte(lvlHi) && lastFeat.highDec.gte(lvlLo);
      if (!wicksLevel) continue;

      if (
        isBull &&
        lastFeat.closeDec.gte(level.valDec) &&
        lastFeat.closeDec.gte(lastFeat.openDec)
      ) {
        bestBounce = level;
      } else if (
        !isBull &&
        lastFeat.closeDec.lte(level.valDec) &&
        lastFeat.closeDec.lte(lastFeat.openDec)
      ) {
        bestBounce = level;
      }
    }

    if (bestBounce !== null) {
      signals.push({
        signalName: isBull ? "fib_level_bounce_bullish" : "fib_level_bounce_bearish",
        tsEvent: lastFeat.tsEvent,
        price: formatDec(lastFeat.closeDec),
        direction: impulse.direction,
        metadata: makeMeta("key_level", bestBounce.key, bestBounce.ratio, bestBounce.valStr),
      });
    }
  }

  // 3. Extension first-time reached since impulse end (strictly tsEvent-based; max 1 farthest level/bar)
  if (resolved.enableExtensions) {
    const pivotEndEventTs = impulse.endPivot.tsEvent;
    let farthestExt: ComputedFibLevel | null = null;
    for (const ext of plan.extensions) {
      const targetLo = ext.valDec.minus(tol);
      const targetHi = ext.valDec.plus(tol);
      const reachedNow = isBull
        ? lastFeat.highDec.gte(targetLo)
        : lastFeat.lowDec.lte(targetHi);
      if (!reachedNow) continue;

      let reachedPreviously = false;
      for (const prior of priorFeatures) {
        if (prior.tsEvent <= pivotEndEventTs) continue;
        if (isBull ? prior.highDec.gte(targetLo) : prior.lowDec.lte(targetHi)) {
          reachedPreviously = true;
          break;
        }
      }
      if (reachedPreviously) continue;
      farthestExt = ext;
    }

    if (farthestExt !== null) {
      signals.push({
        signalName: isBull
          ? "fib_extension_reached_bullish"
          : "fib_extension_reached_bearish",
        tsEvent: lastFeat.tsEvent,
        price: formatDec(lastFeat.closeDec),
        direction: impulse.direction,
        metadata: makeMeta("key_level", farthestExt.key, farthestExt.ratio, farthestExt.valStr),
      });
    }
  }

  return signals;
}

export const autoFibonacciPlugin: TalariaPlugin<
  AutoFibonacciParams,
  AutoFibonacciComputedResult
> = {
  manifest: AUTO_FIBONACCI_MANIFEST,

  validateParams(params: AutoFibonacciParams = {}): void {
    resolveAndValidateParams(params);
  },

  compute(
    ctx: PluginReadonlyContext,
    params: AutoFibonacciParams = {},
  ): AutoFibonacciComputedResult {
    const resolved = resolveAndValidateParams(params);

    const bars = ctx.bars
      .filter((bar) => isBarVisibleInContext(bar, ctx))
      .slice()
      .sort((a, b) => a.tsEvent - b.tsEvent);

    if (bars.length < 2) {
      return { overlays: [], signals: [] };
    }

    const features = computeFibFeatures(bars, ctx);
    const displayScale = ctx.instrument.priceScale ?? 2;
    const currentPlan = buildFibPlan(
      features,
      ctx.instrument.instrumentId,
      ctx.timeframe,
      resolved,
    );
    const overlays =
      currentPlan !== null
        ? buildOverlaysFromPlan(currentPlan, ctx.timeframe, resolved, displayScale)
        : [];

    const priorFeatures = features.slice(0, -1);
    const priorPlan = buildFibPlan(
      priorFeatures,
      ctx.instrument.instrumentId,
      ctx.timeframe,
      resolved,
      currentPlan,
    );
    const lastFeat = features[features.length - 1]!;
    const signals =
      priorPlan !== null
        ? evaluateFibSignalsOnLatestBar(priorFeatures, lastFeat, priorPlan, resolved)
        : [];

    return { overlays, signals };
  },

  describeChartOverlays(
    output: AutoFibonacciComputedResult,
  ): readonly ChartOverlayPrimitive[] {
    return output.overlays ?? [];
  },
};

export const plugin = autoFibonacciPlugin;
export default autoFibonacciPlugin;
