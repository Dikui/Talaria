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

export const PLUGIN_AUTO_TRENDLINES_ID = "structure.auto-trendlines" as const;

export type AutoTrendlinesEngine = "pivot_clustered" | "rolling_envelope" | "both";
export type AutoTrendlinesFitMode = "wick" | "body";
export type AutoTrendlinesPriceScaleMode = "linear" | "log";
export type AutoTrendlineRole =
  | "support"
  | "resistance"
  | "channel_upper"
  | "channel_lower";

export interface AutoTrendlinesParams {
  readonly engine?: AutoTrendlinesEngine;
  readonly lookbackBars?: number;
  readonly envelopeLookbackBars?: number;
  readonly swingLeft?: number;
  readonly swingRight?: number;
  readonly fitMode?: AutoTrendlinesFitMode;
  readonly priceScaleMode?: AutoTrendlinesPriceScaleMode;
  readonly islandAtrMult?: DecimalStr;
  readonly toleranceAtrMult?: DecimalStr;
  readonly toleranceBps?: DecimalStr;
  readonly onlyActive?: boolean;
  readonly maxTrendlines?: number;
  readonly enableChannels?: boolean;
  readonly clusterSlopeTol?: DecimalStr;
  readonly clusterPriceTolPct?: DecimalStr;
}

export interface AutoTrendlineOverlayMetadata {
  readonly engine: "pivot_clustered" | "rolling_envelope";
  readonly role: AutoTrendlineRole;
  readonly direction: "bullish" | "bearish";
  readonly priceScaleMode: AutoTrendlinesPriceScaleMode;
  readonly fitMode: AutoTrendlinesFitMode;
  readonly slopePerBar: DecimalStr;
  readonly currentPrice: DecimalStr;
  readonly score: DecimalStr;
  readonly hits: number;
  readonly spanBars: number;
  readonly active: boolean;
  readonly brokenTs?: number;
  readonly parentKey?: string;
  readonly sampleStartTs: number;
  readonly sampleEndTs: number;
}

export interface AutoTrendlineOverlayPrimitive extends ChartOverlayPrimitive {
  readonly metadata?: AutoTrendlineOverlayMetadata;
}

export interface AutoTrendlinesComputedResult extends PluginComputedResult {
  readonly overlays?: readonly AutoTrendlineOverlayPrimitive[];
}

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

type FinDec = InstanceType<typeof FinDecimal>;

const ZERO = new FinDecimal("0");
const ONE = new FinDecimal("1");
const TWO = new FinDecimal("2");
const FOUR = new FinDecimal("4");
const TEN = new FinDecimal("10");
const FIFTEEN = new FinDecimal("15");
const TWENTY = new FinDecimal("20");
const TWENTY_FIVE = new FinDecimal("25");
const FORTY = new FinDecimal("40");
const HUNDRED = new FinDecimal("100");
const TEN_THOUSAND = new FinDecimal("10000");
const HALF = new FinDecimal("0.5");
const THREE_QUARTERS = new FinDecimal("0.75");
const ONE_POINT_FIVE = new FinDecimal("1.5");
const EXTRAP_PENALTY = new FinDecimal("0.65");
const RELEVANCE_ATR_MULT = new FinDecimal("12");
const RELEVANCE_PCT = new FinDecimal("0.30");
const CHANNEL_MIN_WIDTH_RATIO = new FinDecimal("0.002");
const CHANNEL_MAX_WIDTH_RATIO = new FinDecimal("0.25");
const ENVELOPE_EPS_RATIO = new FinDecimal("0.000000001");
const LOG_ABS_LIMIT = new FinDecimal("500");
const ATR_LENGTH = 14;
const MAX_CANDIDATE_PIVOTS_PER_SIDE = 24;
const MAX_CHANNELS_EMITTED = 2;
const TOUCH_COOLDOWN_BARS = 3;
const MAX_LN_CACHE = 8192;
const LN_CACHE = new Map<string, FinDec>();

const DEFAULT_ENGINE: AutoTrendlinesEngine = "pivot_clustered";
const DEFAULT_LOOKBACK_BARS = 120;
const MIN_LOOKBACK_BARS = 10;
const MAX_LOOKBACK_BARS = 500;

const DEFAULT_ENVELOPE_LOOKBACK_BARS = 30;
const MIN_ENVELOPE_LOOKBACK_BARS = 5;
const MAX_ENVELOPE_LOOKBACK_BARS = 200;

const DEFAULT_SWING_LEFT = 3;
const DEFAULT_SWING_RIGHT = 3;
const MIN_SWING = 1;
const MAX_SWING = 25;

const DEFAULT_FIT_MODE: AutoTrendlinesFitMode = "wick";
const DEFAULT_PRICE_SCALE_MODE: AutoTrendlinesPriceScaleMode = "linear";

const DEFAULT_ISLAND_ATR_MULT = assertDecimalStr("3");
const MIN_ISLAND_ATR_MULT = assertDecimalStr("0");
const MAX_ISLAND_ATR_MULT = assertDecimalStr("20");

const DEFAULT_TOLERANCE_ATR_MULT = assertDecimalStr("0.25");
const MIN_TOLERANCE_ATR_MULT = assertDecimalStr("0");
const MAX_TOLERANCE_ATR_MULT = assertDecimalStr("3");

const DEFAULT_TOLERANCE_BPS = assertDecimalStr("15");
const MIN_TOLERANCE_BPS = assertDecimalStr("0");
const MAX_TOLERANCE_BPS = assertDecimalStr("500");

const DEFAULT_ONLY_ACTIVE = true;

const DEFAULT_MAX_TRENDLINES = 4;
const MIN_MAX_TRENDLINES = 1;
const MAX_MAX_TRENDLINES = 12;

const DEFAULT_ENABLE_CHANNELS = true;

const DEFAULT_CLUSTER_SLOPE_TOL = assertDecimalStr("0.0015");
const MIN_CLUSTER_SLOPE_TOL = assertDecimalStr("0");
const MAX_CLUSTER_SLOPE_TOL = assertDecimalStr("0.5");

const DEFAULT_CLUSTER_PRICE_TOL_PCT = assertDecimalStr("1");
const MIN_CLUSTER_PRICE_TOL_PCT = assertDecimalStr("0");
const MAX_CLUSTER_PRICE_TOL_PCT = assertDecimalStr("10");

interface ResolvedParams {
  readonly engine: AutoTrendlinesEngine;
  readonly lookbackBars: number;
  readonly envelopeLookbackBars: number;
  readonly swingLeft: number;
  readonly swingRight: number;
  readonly fitMode: AutoTrendlinesFitMode;
  readonly priceScaleMode: AutoTrendlinesPriceScaleMode;
  readonly islandAtrMult: FinDec;
  readonly toleranceAtrMult: FinDec;
  readonly toleranceBps: FinDec;
  readonly onlyActive: boolean;
  readonly maxTrendlines: number;
  readonly enableChannels: boolean;
  readonly clusterSlopeTol: FinDec;
  readonly clusterPriceTolPct: FinDec;
}

interface BarFeature {
  readonly bar: BarRecord;
  readonly tsEvent: number;
  readonly tsAvailable: number;
  readonly upperDec: FinDec;
  readonly lowerDec: FinDec;
  readonly closeDec: FinDec;
  readonly openDec: FinDec;
  readonly midDec: FinDec;
  readonly atrDec: FinDec;
  readonly tolDec: FinDec;
  readonly islandId: number;
}

interface WindowBarCoord {
  readonly feat: BarFeature;
  readonly tsOffsetDec: FinDec;
  readonly upperCoord: FinDec | null;
  readonly lowerCoord: FinDec | null;
  readonly midCoord: FinDec | null;
  readonly closeCoord: FinDec | null;
  readonly lowerMinusTolCoord: FinDec | null;
  readonly lowerPlusTolCoord: FinDec | null;
  readonly lowerPlusTouchCapCoord: FinDec | null;
  readonly lowerPlusDeepTolCoord: FinDec | null;
  readonly upperMinusTolCoord: FinDec | null;
  readonly upperPlusTolCoord: FinDec | null;
  readonly upperMinusTouchCapCoord: FinDec | null;
  readonly upperMinusDeepTolCoord: FinDec | null;
  readonly closeMinusTolCoord: FinDec | null;
  readonly closePlusTolCoord: FinDec | null;
}

interface PivotAnchor {
  readonly kind: "high" | "low";
  readonly idx: number;
  readonly confirmIdx: number;
  readonly tsEvent: number;
  readonly tsOffsetDec: FinDec;
  readonly confirmTs: number;
  readonly confirmEventTs: number;
  readonly anchorDec: FinDec;
  readonly coordDec: FinDec;
  readonly islandId: number;
}

interface PivotLineCandidate {
  readonly role: "support" | "resistance";
  readonly p1: PivotAnchor;
  readonly p2: PivotAnchor;
  readonly slopePerMs: FinDec;
  readonly slopePerBar: FinDec;
  readonly normSlope: FinDec;
  readonly currentVal: FinDec;
  readonly currentValStr: DecimalStr;
  readonly validEndIdx: number;
  readonly brokenIdx: number | null;
  readonly brokenTs: number | undefined;
  readonly hits: number;
  readonly spanBars: number;
  readonly scoreDec: FinDec;
  readonly key: string;
}

interface ActiveLineEvaluator {
  readonly key: string;
  readonly engine: "pivot_clustered" | "rolling_envelope";
  readonly role: AutoTrendlineRole;
  readonly startTs: number;
  readonly anchorEndTs: number;
  readonly confirmEventTs: number;
  readonly startCoord: FinDec;
  readonly slopePerMs: FinDec;
  readonly normSlope: FinDec;
  readonly currentVal: FinDec;
  readonly slopePerBarStr: DecimalStr;
  readonly scoreStr: DecimalStr;
  readonly hits: number;
  readonly sampleStartTs: number;
  readonly sampleEndTs: number;
  readonly priceScaleMode: AutoTrendlinesPriceScaleMode;
}

export const AUTO_TRENDLINES_MANIFEST: PluginManifest = {
  id: PLUGIN_AUTO_TRENDLINES_ID,
  version: "0.1.0",
  kind: "structure",
  displayName: "Auto Trendlines & Channels",
  description:
    "Lookahead-free dual-engine diagonal trendlines and parallel channels: confirmed pivot pairs with ATR island isolation, TrendSpider-style scoring, 2D (slope, currentPrice) clustering deduplication, plus causal rolling envelope trendlines.",
  paramsSchema: {
    engine: {
      type: "enum",
      label: "Engine",
      description:
        "pivot_clustered for confirmed swing pairs + 2D clustering, rolling_envelope for causal zero-lag envelope lines, or both.",
      defaultValue: DEFAULT_ENGINE,
      options: ["pivot_clustered", "rolling_envelope", "both"],
    },
    lookbackBars: {
      type: "integer",
      label: "Lookback Bars",
      description: "Trailing closed bars evaluated by the confirmed-pivot trendline engine.",
      defaultValue: DEFAULT_LOOKBACK_BARS,
      min: MIN_LOOKBACK_BARS,
      max: MAX_LOOKBACK_BARS,
    },
    envelopeLookbackBars: {
      type: "integer",
      label: "Envelope Lookback Bars",
      description: "Rolling window length for the causal rolling envelope engine.",
      defaultValue: DEFAULT_ENVELOPE_LOOKBACK_BARS,
      min: MIN_ENVELOPE_LOOKBACK_BARS,
      max: MAX_ENVELOPE_LOOKBACK_BARS,
    },
    swingLeft: {
      type: "integer",
      label: "Swing Left Bars",
      description: "Closed bars required to the left of a pivot anchor.",
      defaultValue: DEFAULT_SWING_LEFT,
      min: MIN_SWING,
      max: MAX_SWING,
    },
    swingRight: {
      type: "integer",
      label: "Swing Right Bars",
      description: "Closed bars required to the right before a pivot anchor becomes available.",
      defaultValue: DEFAULT_SWING_RIGHT,
      min: MIN_SWING,
      max: MAX_SWING,
    },
    fitMode: {
      type: "enum",
      label: "Fit Mode",
      description: "Anchor lines on candle wicks (high/low) or candle bodies (open/close).",
      defaultValue: DEFAULT_FIT_MODE,
      options: ["wick", "body"],
    },
    priceScaleMode: {
      type: "enum",
      label: "Price Scale Mode",
      description: "Compute slope and projections in linear price or natural logarithmic coordinates.",
      defaultValue: DEFAULT_PRICE_SCALE_MODE,
      options: ["linear", "log"],
    },
    islandAtrMult: {
      type: "decimal",
      label: "Island Gap (ATR Mult)",
      description:
        "Forbid pivot trendlines across gaps exceeding N x ATR(14). Set to 0 to disable gap isolation.",
      defaultValue: DEFAULT_ISLAND_ATR_MULT,
      min: MIN_ISLAND_ATR_MULT,
      max: MAX_ISLAND_ATR_MULT,
    },
    toleranceAtrMult: {
      type: "decimal",
      label: "Tolerance (ATR Mult)",
      description: "ATR multiple allowance for touch detection and non-penetration checks.",
      defaultValue: DEFAULT_TOLERANCE_ATR_MULT,
      min: MIN_TOLERANCE_ATR_MULT,
      max: MAX_TOLERANCE_ATR_MULT,
    },
    toleranceBps: {
      type: "decimal",
      label: "Tolerance (bps)",
      description: "Basis-point floor allowance for touch detection and non-penetration checks.",
      defaultValue: DEFAULT_TOLERANCE_BPS,
      min: MIN_TOLERANCE_BPS,
      max: MAX_TOLERANCE_BPS,
    },
    onlyActive: {
      type: "boolean",
      label: "Only Active Lines",
      description: "Exclude pivot trendlines already invalidated by a subsequent closed bar.",
      defaultValue: DEFAULT_ONLY_ACTIVE,
    },
    maxTrendlines: {
      type: "integer",
      label: "Max Trendlines",
      description: "Maximum top-scored trendlines retained after 2D clustering deduplication.",
      defaultValue: DEFAULT_MAX_TRENDLINES,
      min: MIN_MAX_TRENDLINES,
      max: MAX_MAX_TRENDLINES,
    },
    enableChannels: {
      type: "boolean",
      label: "Enable Parallel Channels",
      description: "Project opposite parallel channel rails from validated top pivot trendlines.",
      defaultValue: DEFAULT_ENABLE_CHANNELS,
    },
    clusterSlopeTol: {
      type: "decimal",
      label: "Cluster Slope Tolerance",
      description: "Normalized per-bar slope proximity threshold for 2D clustering deduplication.",
      defaultValue: DEFAULT_CLUSTER_SLOPE_TOL,
      min: MIN_CLUSTER_SLOPE_TOL,
      max: MAX_CLUSTER_SLOPE_TOL,
    },
    clusterPriceTolPct: {
      type: "decimal",
      label: "Cluster Price Tolerance %",
      description: "Current projected price proximity (%) threshold for 2D clustering deduplication.",
      defaultValue: DEFAULT_CLUSTER_PRICE_TOL_PCT,
      min: MIN_CLUSTER_PRICE_TOL_PCT,
      max: MAX_CLUSTER_PRICE_TOL_PCT,
    },
  },
  signalsSchema: {
    trendline_breakout_bullish: {
      label: "Bullish Trendline Breakout",
      direction: "bullish",
      description: "Latest closed bar breaks and closes above an active resistance trendline.",
    },
    trendline_breakout_bearish: {
      label: "Bearish Trendline Breakdown",
      direction: "bearish",
      description: "Latest closed bar breaks and closes below an active support trendline.",
    },
    trendline_touch_support: {
      label: "Support Trendline Touch",
      direction: "bullish",
      description: "Latest closed bar tests an active support trendline without closing below.",
    },
    trendline_touch_resistance: {
      label: "Resistance Trendline Touch",
      direction: "bearish",
      description: "Latest closed bar tests an active resistance trendline without closing above.",
    },
    channel_breakout_bullish: {
      label: "Bullish Channel Breakout",
      direction: "bullish",
      description: "Latest closed bar breaks and closes above an active parallel channel upper rail.",
    },
    channel_breakout_bearish: {
      label: "Bearish Channel Breakdown",
      direction: "bearish",
      description: "Latest closed bar breaks and closes below an active parallel channel lower rail.",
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

function resolveAndValidateParams(params: AutoTrendlinesParams = {}): ResolvedParams {
  const engine = validateEnum(
    "engine",
    params.engine ?? DEFAULT_ENGINE,
    ["pivot_clustered", "rolling_envelope", "both"],
  );
  const lookbackBars = params.lookbackBars ?? DEFAULT_LOOKBACK_BARS;
  const envelopeLookbackBars = params.envelopeLookbackBars ?? DEFAULT_ENVELOPE_LOOKBACK_BARS;
  const swingLeft = params.swingLeft ?? DEFAULT_SWING_LEFT;
  const swingRight = params.swingRight ?? DEFAULT_SWING_RIGHT;
  const fitMode = validateEnum("fitMode", params.fitMode ?? DEFAULT_FIT_MODE, ["wick", "body"]);
  const priceScaleMode = validateEnum(
    "priceScaleMode",
    params.priceScaleMode ?? DEFAULT_PRICE_SCALE_MODE,
    ["linear", "log"],
  );
  const onlyActive = params.onlyActive ?? DEFAULT_ONLY_ACTIVE;
  const maxTrendlines = params.maxTrendlines ?? DEFAULT_MAX_TRENDLINES;
  const enableChannels = params.enableChannels ?? DEFAULT_ENABLE_CHANNELS;

  validateInt("lookbackBars", lookbackBars, MIN_LOOKBACK_BARS, MAX_LOOKBACK_BARS);
  validateInt(
    "envelopeLookbackBars",
    envelopeLookbackBars,
    MIN_ENVELOPE_LOOKBACK_BARS,
    MAX_ENVELOPE_LOOKBACK_BARS,
  );
  validateInt("swingLeft", swingLeft, MIN_SWING, MAX_SWING);
  validateInt("swingRight", swingRight, MIN_SWING, MAX_SWING);
  validateBool("onlyActive", onlyActive);
  validateInt("maxTrendlines", maxTrendlines, MIN_MAX_TRENDLINES, MAX_MAX_TRENDLINES);
  validateBool("enableChannels", enableChannels);

  return {
    engine,
    lookbackBars,
    envelopeLookbackBars,
    swingLeft,
    swingRight,
    fitMode,
    priceScaleMode,
    islandAtrMult: validateDec(
      "islandAtrMult",
      params.islandAtrMult ?? DEFAULT_ISLAND_ATR_MULT,
      MIN_ISLAND_ATR_MULT,
      MAX_ISLAND_ATR_MULT,
    ),
    toleranceAtrMult: validateDec(
      "toleranceAtrMult",
      params.toleranceAtrMult ?? DEFAULT_TOLERANCE_ATR_MULT,
      MIN_TOLERANCE_ATR_MULT,
      MAX_TOLERANCE_ATR_MULT,
    ),
    toleranceBps: validateDec(
      "toleranceBps",
      params.toleranceBps ?? DEFAULT_TOLERANCE_BPS,
      MIN_TOLERANCE_BPS,
      MAX_TOLERANCE_BPS,
    ),
    onlyActive,
    maxTrendlines,
    enableChannels,
    clusterSlopeTol: validateDec(
      "clusterSlopeTol",
      params.clusterSlopeTol ?? DEFAULT_CLUSTER_SLOPE_TOL,
      MIN_CLUSTER_SLOPE_TOL,
      MAX_CLUSTER_SLOPE_TOL,
    ),
    clusterPriceTolPct: validateDec(
      "clusterPriceTolPct",
      params.clusterPriceTolPct ?? DEFAULT_CLUSTER_PRICE_TOL_PCT,
      MIN_CLUSTER_PRICE_TOL_PCT,
      MAX_CLUSTER_PRICE_TOL_PCT,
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

function toCoord(val: FinDec, scaleMode: AutoTrendlinesPriceScaleMode): FinDec | null {
  if (scaleMode === "linear") {
    return val;
  }
  if (val.lte(ZERO)) {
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

function fromCoord(coord: FinDec, scaleMode: AutoTrendlinesPriceScaleMode): FinDec | null {
  if (!coord.isFinite()) {
    return null;
  }
  if (scaleMode === "linear") {
    return coord;
  }
  if (coord.abs().gt(LOG_ABS_LIMIT)) {
    return null;
  }
  const res = coord.exp();
  if (!res.isFinite() || res.lte(ZERO)) {
    return null;
  }
  return res;
}

function evalLineAtTs(
  startTs: number,
  startCoord: FinDec,
  slopePerMs: FinDec,
  targetTs: number,
  scaleMode: AutoTrendlinesPriceScaleMode,
): FinDec | null {
  const dt = new FinDecimal(String(targetTs - startTs));
  const coord = startCoord.plus(slopePerMs.times(dt));
  return fromCoord(coord, scaleMode);
}

function computeBarFeatures(
  bars: readonly BarRecord[],
  resolved: ResolvedParams,
  ctx: Pick<PluginReadonlyContext, "useSourceTsAvailable">,
): BarFeature[] {
  const features: BarFeature[] = [];
  const atrLenDec = new FinDecimal(String(ATR_LENGTH));
  const atrDecayDec = new FinDecimal(String(ATR_LENGTH - 1));

  let trSum = ZERO;
  let prevAtr = ZERO;
  let prevClose = ZERO;
  let prevHigh = ZERO;
  let prevLow = ZERO;
  let curIsland = 0;

  for (let idx = 0; idx < bars.length; idx += 1) {
    const bar = bars[idx]!;
    const hiDec = new FinDecimal(assertDecimalStr(bar.high));
    const loDec = new FinDecimal(assertDecimalStr(bar.low));
    const opDec = new FinDecimal(assertDecimalStr(bar.open));
    const clDec = new FinDecimal(assertDecimalStr(bar.close));

    const hlSpan = hiDec.minus(loDec).abs();
    let tr = hlSpan;
    if (idx > 0) {
      const hcSpan = hiDec.minus(prevClose).abs();
      const lcSpan = loDec.minus(prevClose).abs();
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

    if (idx > 0 && resolved.islandAtrMult.gt(ZERO)) {
      const upGap = loDec.gt(prevHigh) ? loDec.minus(prevHigh) : ZERO;
      const downGap = prevLow.gt(hiDec) ? prevLow.minus(hiDec) : ZERO;
      const wickGap = FinDecimal.max(upGap, downGap);
      const openGap = opDec.minus(prevClose).abs();
      const gapSize = FinDecimal.max(wickGap, openGap);
      const priorAtr = features[idx - 1]!.atrDec;
      const gapThreshold = priorAtr.times(resolved.islandAtrMult);
      const isIslandBreak = priorAtr.gt(ZERO)
        ? gapSize.gt(gapThreshold)
        : gapSize.gt(ZERO);
      if (isIslandBreak) {
        curIsland += 1;
      }
    }

    const upperDec =
      resolved.fitMode === "body" ? FinDecimal.max(opDec, clDec) : hiDec;
    const lowerDec =
      resolved.fitMode === "body" ? FinDecimal.min(opDec, clDec) : loDec;
    const midDec = hiDec.plus(loDec).dividedBy(TWO);
    const atrTol = atrDec.times(resolved.toleranceAtrMult);
    const bpsTol = clDec.abs().times(resolved.toleranceBps).dividedBy(TEN_THOUSAND);
    const tolDec = FinDecimal.max(atrTol, bpsTol);

    features.push({
      bar,
      tsEvent: bar.tsEvent,
      tsAvailable: getContextRecordAvailableTs(bar, ctx),
      upperDec,
      lowerDec,
      closeDec: clDec,
      openDec: opDec,
      midDec,
      atrDec,
      tolDec,
      islandId: curIsland,
    });

    prevClose = clDec;
    prevHigh = hiDec;
    prevLow = loDec;
  }

  return features;
}

function estimateAvgBarMs(features: readonly BarFeature[]): FinDec {
  if (features.length < 2) {
    return ONE;
  }
  const spanMs = features[features.length - 1]!.tsEvent - features[0]!.tsEvent;
  if (spanMs <= 0) {
    return ONE;
  }
  return new FinDecimal(String(spanMs)).dividedBy(new FinDecimal(String(features.length - 1)));
}

function computeMedianFin(values: readonly FinDec[]): FinDec {
  if (values.length === 0) {
    return ZERO;
  }
  const sorted = values.slice().sort((a, b) => a.comparedTo(b));
  const midIdx = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[midIdx]!;
  }
  return sorted[midIdx - 1]!.plus(sorted[midIdx]!).dividedBy(TWO);
}

function buildWindowCoords(
  win: readonly BarFeature[],
  scaleMode: AutoTrendlinesPriceScaleMode,
): WindowBarCoord[] {
  const baseTs = win[0]!.tsEvent;
  const coords: WindowBarCoord[] = [];
  for (const feat of win) {
    const touchCap = feat.tolDec.times(ONE_POINT_FIVE);
    const deepTol = FinDecimal.max(feat.atrDec, feat.tolDec.times(TWO));
    coords.push({
      feat,
      tsOffsetDec: new FinDecimal(String(feat.tsEvent - baseTs)),
      upperCoord: toCoord(feat.upperDec, scaleMode),
      lowerCoord: toCoord(feat.lowerDec, scaleMode),
      midCoord: toCoord(feat.midDec, scaleMode),
      closeCoord: toCoord(feat.closeDec, scaleMode),
      lowerMinusTolCoord: toCoord(feat.lowerDec.minus(feat.tolDec), scaleMode),
      lowerPlusTolCoord: toCoord(feat.lowerDec.plus(feat.tolDec), scaleMode),
      lowerPlusTouchCapCoord: toCoord(feat.lowerDec.plus(touchCap), scaleMode),
      lowerPlusDeepTolCoord: toCoord(feat.lowerDec.plus(deepTol), scaleMode),
      upperMinusTolCoord: toCoord(feat.upperDec.minus(feat.tolDec), scaleMode),
      upperPlusTolCoord: toCoord(feat.upperDec.plus(feat.tolDec), scaleMode),
      upperMinusTouchCapCoord: toCoord(feat.upperDec.minus(touchCap), scaleMode),
      upperMinusDeepTolCoord: toCoord(feat.upperDec.minus(deepTol), scaleMode),
      closeMinusTolCoord: toCoord(feat.closeDec.minus(feat.tolDec), scaleMode),
      closePlusTolCoord: toCoord(feat.closeDec.plus(feat.tolDec), scaleMode),
    });
  }
  return coords;
}

function isCoordValid(coord: FinDec, scaleMode: AutoTrendlinesPriceScaleMode): boolean {
  if (!coord.isFinite()) return false;
  if (scaleMode === "linear") return coord.gt(ZERO);
  return coord.abs().lte(LOG_ABS_LIMIT);
}

function extractWindowPivots(
  winCoords: readonly WindowBarCoord[],
  resolved: ResolvedParams,
): { readonly highs: PivotAnchor[]; readonly lows: PivotAnchor[] } {
  const highs: PivotAnchor[] = [];
  const lows: PivotAnchor[] = [];
  const lastValidCenter = winCoords.length - 1 - resolved.swingRight;

  for (let idx = resolved.swingLeft; idx <= lastValidCenter; idx += 1) {
    const curWrap = winCoords[idx]!;
    const cur = curWrap.feat;
    const confirmIdx = idx + resolved.swingRight;
    const confirmBar = winCoords[confirmIdx]!.feat;

    let isSwingHigh = true;
    let isSwingLow = true;

    for (let offset = -resolved.swingLeft; offset <= resolved.swingRight; offset += 1) {
      if (offset === 0) continue;
      const neighbor = winCoords[idx + offset]!.feat;
      if (isSwingHigh && cur.upperDec.lte(neighbor.upperDec)) {
        isSwingHigh = false;
      }
      if (isSwingLow && cur.lowerDec.gte(neighbor.lowerDec)) {
        isSwingLow = false;
      }
      if (!isSwingHigh && !isSwingLow) {
        break;
      }
    }

    if (isSwingHigh && curWrap.upperCoord !== null) {
      highs.push({
        kind: "high",
        idx,
        confirmIdx,
        tsEvent: cur.tsEvent,
        tsOffsetDec: curWrap.tsOffsetDec,
        confirmTs: confirmBar.tsAvailable,
        confirmEventTs: confirmBar.tsEvent,
        anchorDec: cur.upperDec,
        coordDec: curWrap.upperCoord,
        islandId: cur.islandId,
      });
    }

    if (isSwingLow && curWrap.lowerCoord !== null) {
      lows.push({
        kind: "low",
        idx,
        confirmIdx,
        tsEvent: cur.tsEvent,
        tsOffsetDec: curWrap.tsOffsetDec,
        confirmTs: confirmBar.tsAvailable,
        confirmEventTs: confirmBar.tsEvent,
        anchorDec: cur.lowerDec,
        coordDec: curWrap.lowerCoord,
        islandId: cur.islandId,
      });
    }
  }

  return {
    highs:
      highs.length > MAX_CANDIDATE_PIVOTS_PER_SIDE
        ? highs.slice(-MAX_CANDIDATE_PIVOTS_PER_SIDE)
        : highs,
    lows:
      lows.length > MAX_CANDIDATE_PIVOTS_PER_SIDE
        ? lows.slice(-MAX_CANDIDATE_PIVOTS_PER_SIDE)
        : lows,
  };
}

interface RelevanceBounds {
  readonly lastClose: FinDec;
  readonly maxDeviation: FinDec;
  readonly lowerWindowFloor: FinDec;
  readonly upperWindowCeil: FinDec;
}

function evaluatePivotPair(
  role: "support" | "resistance",
  p1: PivotAnchor,
  p2: PivotAnchor,
  winCoords: readonly WindowBarCoord[],
  avgBarMs: FinDec,
  relevance: RelevanceBounds,
  instrumentId: string,
  timeframe: Timeframe,
  resolved: ResolvedParams,
): PivotLineCandidate | null {
  const minBarSep = Math.max(4, resolved.swingLeft + resolved.swingRight);
  if (p2.idx - p1.idx < minBarSep || p2.tsEvent <= p1.tsEvent) {
    return null;
  }
  if (p1.islandId !== p2.islandId) {
    return null;
  }

  const scaleMode = resolved.priceScaleMode;
  const dtMs = p2.tsOffsetDec.minus(p1.tsOffsetDec);
  const slopePerMs = p2.coordDec.minus(p1.coordDec).dividedBy(dtMs);

  // Check intermediate bars strictly between anchors in coordinate space (zero .exp())
  for (let k = p1.idx + 1; k < p2.idx; k += 1) {
    const wc = winCoords[k]!;
    if (wc.feat.islandId !== p1.islandId) {
      return null;
    }
    const lineCoord = p1.coordDec.plus(
      slopePerMs.times(wc.tsOffsetDec.minus(p1.tsOffsetDec)),
    );
    if (!isCoordValid(lineCoord, scaleMode)) {
      return null;
    }
    if (role === "support") {
      if (wc.lowerPlusTolCoord === null || wc.lowerPlusTolCoord.lt(lineCoord)) {
        return null;
      }
    } else if (wc.upperMinusTolCoord !== null && wc.upperMinusTolCoord.gt(lineCoord)) {
      return null;
    }
  }

  const lastIdx = winCoords.length - 1;
  const currentCoord = p1.coordDec.plus(
    slopePerMs.times(winCoords[lastIdx]!.tsOffsetDec.minus(p1.tsOffsetDec)),
  );
  const currentVal = fromCoord(currentCoord, scaleMode);
  if (currentVal === null || currentVal.lte(ZERO)) {
    return null;
  }

  let brokenIdx: number | null = null;
  let brokenTs: number | undefined;
  let islandCutIdx: number | null = null;
  let hits = 2;
  let lastTouchIdx = p2.idx;

  for (let k = p2.idx + 1; k <= lastIdx; k += 1) {
    const wc = winCoords[k]!;
    const feat = wc.feat;
    if (islandCutIdx === null && feat.islandId !== p2.islandId) {
      islandCutIdx = k - 1;
    }
    const lineCoord = p1.coordDec.plus(
      slopePerMs.times(wc.tsOffsetDec.minus(p1.tsOffsetDec)),
    );
    if (!isCoordValid(lineCoord, scaleMode)) {
      if (k <= p2.confirmIdx || resolved.onlyActive) {
        return null;
      }
      brokenIdx = k;
      brokenTs = feat.tsEvent;
      break;
    }

    const closeBreached =
      role === "support"
        ? wc.closePlusTolCoord === null || wc.closePlusTolCoord.lt(lineCoord)
        : wc.closeMinusTolCoord !== null && wc.closeMinusTolCoord.gt(lineCoord);
    const wickBreached =
      role === "support"
        ? wc.lowerPlusDeepTolCoord === null || wc.lowerPlusDeepTolCoord.lt(lineCoord)
        : wc.upperMinusDeepTolCoord !== null && wc.upperMinusDeepTolCoord.gt(lineCoord);
    if (closeBreached || wickBreached) {
      if (k <= p2.confirmIdx || resolved.onlyActive) {
        return null;
      }
      brokenIdx = k;
      brokenTs = feat.tsEvent;
      break;
    }

    if (islandCutIdx === null && k - lastTouchIdx >= resolved.swingRight) {
      const touched =
        role === "support"
          ? (wc.lowerMinusTolCoord === null || wc.lowerMinusTolCoord.lte(lineCoord)) &&
            wc.lowerPlusTouchCapCoord !== null &&
            wc.lowerPlusTouchCapCoord.gte(lineCoord) &&
            wc.closePlusTolCoord !== null &&
            wc.closePlusTolCoord.gte(lineCoord)
          : wc.upperPlusTolCoord !== null &&
            wc.upperPlusTolCoord.gte(lineCoord) &&
            (wc.upperMinusTouchCapCoord === null || wc.upperMinusTouchCapCoord.lte(lineCoord)) &&
            (wc.closeMinusTolCoord === null || wc.closeMinusTolCoord.lte(lineCoord));
      if (touched) {
        hits += 1;
        lastTouchIdx = k;
      }
    }
  }

  // Reject active lines projected far outside relevant trading corridor
  if (brokenIdx === null) {
    const devFromClose = currentVal.minus(relevance.lastClose).abs();
    const outOfRange =
      currentVal.lt(relevance.lowerWindowFloor) || currentVal.gt(relevance.upperWindowCeil);
    if (devFromClose.gt(relevance.maxDeviation) && outOfRange) {
      return null;
    }
  }

  const validEndIdx =
    brokenIdx !== null
      ? brokenIdx
      : islandCutIdx !== null
        ? islandCutIdx
        : lastIdx;

  // Coordinate-space fit deviation (zero inner-loop .exp() calls!)
  const coordDevs: FinDec[] = [];
  for (let k = p1.idx; k <= validEndIdx; k += 1) {
    const wc = winCoords[k]!;
    const lineCoord = p1.coordDec.plus(
      slopePerMs.times(wc.tsOffsetDec.minus(p1.tsOffsetDec)),
    );
    if (scaleMode === "linear") {
      if (lineCoord.gt(ZERO)) {
        coordDevs.push(wc.feat.midDec.minus(lineCoord).abs().dividedBy(lineCoord));
      }
    } else if (wc.midCoord !== null) {
      coordDevs.push(wc.midCoord.minus(lineCoord).abs());
    }
  }
  const medCoordDev = computeMedianFin(coordDevs);
  const dev50 =
    scaleMode === "log" && medCoordDev.gt(ZERO) && medCoordDev.lte(LOG_ABS_LIMIT)
      ? medCoordDev.exp().minus(ONE)
      : medCoordDev;

  const spanBars = validEndIdx - p1.idx + 1;
  const spanRatio = new FinDecimal(String(spanBars)).dividedBy(
    new FinDecimal(String(winCoords.length)),
  );
  const hitsComponent = FinDecimal.min(
    ONE,
    new FinDecimal(String(Math.max(0, hits - 1))).dividedBy(FOUR),
  );
  const fitComponent = ONE.dividedBy(ONE.plus(dev50.times(TWENTY)));
  const recencyScale = new FinDecimal(String(Math.max(10, Math.floor(winCoords.length / 4))));
  const ageFromLastTouch = new FinDecimal(String(Math.max(0, lastIdx - lastTouchIdx)));
  const recencyWeight = ONE.dividedBy(ONE.plus(ageFromLastTouch.dividedBy(recencyScale)));

  let scoreDec = spanRatio
    .times(TWENTY_FIVE)
    .plus(hitsComponent.times(FORTY))
    .plus(fitComponent.times(TWENTY))
    .plus(recencyWeight.times(FIFTEEN));

  // Penalize long 2-touch extrapolations without a 3rd confirming touch
  const anchorSpan = p2.idx - p1.idx;
  if (hits === 2 && validEndIdx - p2.idx > anchorSpan * 5) {
    scoreDec = scoreDec.times(EXTRAP_PENALTY);
  }

  const slopePerBar = slopePerMs.times(avgBarMs);
  const normSlope =
    scaleMode === "log" ? slopePerBar : slopePerBar.dividedBy(currentVal);

  const key = `auto-tl:pivot:${role}:${instrumentId}:${timeframe}:${p1.tsEvent}:${p2.tsEvent}:${scaleMode}:${resolved.fitMode}`;

  return {
    role,
    p1,
    p2,
    slopePerMs,
    slopePerBar,
    normSlope,
    currentVal,
    currentValStr: formatDec(currentVal),
    validEndIdx,
    brokenIdx,
    brokenTs,
    hits,
    spanBars,
    scoreDec,
    key,
  };
}

function compareCandidates(a: PivotLineCandidate, b: PivotLineCandidate): number {
  const scoreCmp = b.scoreDec.comparedTo(a.scoreDec);
  if (scoreCmp !== 0) return scoreCmp;
  if (b.hits !== a.hits) return b.hits - a.hits;
  if (b.spanBars !== a.spanBars) return b.spanBars - a.spanBars;
  if (b.p2.tsEvent !== a.p2.tsEvent) return b.p2.tsEvent - a.p2.tsEvent;
  return b.p1.tsEvent - a.p1.tsEvent;
}

function clusterDeduplicateByRole(
  candidates: readonly PivotLineCandidate[],
  lastClose: FinDec,
  lastAtr: FinDec,
  resolved: ResolvedParams,
): PivotLineCandidate[] {
  const sorted = candidates.slice().sort(compareCandidates);
  const leaders: PivotLineCandidate[] = [];
  const basePriceTol = resolved.clusterPriceTolPct.dividedBy(HUNDRED);
  const atrPriceTol = lastClose.gt(ZERO)
    ? lastAtr.times(THREE_QUARTERS).dividedBy(lastClose)
    : ZERO;
  const effPriceTol = FinDecimal.max(basePriceTol, atrPriceTol);

  for (const cand of sorted) {
    let absorbed = false;
    for (const leader of leaders) {
      const sharesAnchor =
        cand.p2.tsEvent === leader.p2.tsEvent || cand.p1.tsEvent === leader.p1.tsEvent;
      const slopeLimit = sharesAnchor
        ? resolved.clusterSlopeTol.times(ONE_POINT_FIVE)
        : resolved.clusterSlopeTol;
      const priceLimit = sharesAnchor
        ? effPriceTol.times(ONE_POINT_FIVE)
        : effPriceTol;

      const slopeDiff = cand.normSlope.minus(leader.normSlope).abs();
      const maxCur = FinDecimal.max(cand.currentVal, leader.currentVal);
      const priceDiffRatio = maxCur.gt(ZERO)
        ? cand.currentVal.minus(leader.currentVal).abs().dividedBy(maxCur)
        : ZERO;
      if (slopeDiff.lte(slopeLimit) && priceDiffRatio.lte(priceLimit)) {
        absorbed = true;
        break;
      }
    }
    if (!absorbed) {
      leaders.push(cand);
    }
  }

  return leaders;
}

function computeRelevanceBounds(winCoords: readonly WindowBarCoord[]): RelevanceBounds {
  const lastFeat = winCoords[winCoords.length - 1]!.feat;
  let winMinLow = lastFeat.bar.low ? new FinDecimal(assertDecimalStr(lastFeat.bar.low)) : lastFeat.lowerDec;
  let winMaxHigh = lastFeat.bar.high ? new FinDecimal(assertDecimalStr(lastFeat.bar.high)) : lastFeat.upperDec;
  for (const wc of winCoords) {
    if (wc.feat.lowerDec.lt(winMinLow)) winMinLow = wc.feat.lowerDec;
    if (wc.feat.upperDec.gt(winMaxHigh)) winMaxHigh = wc.feat.upperDec;
  }
  const winRange = winMaxHigh.minus(winMinLow).abs();
  const halfRange = winRange.times(HALF);
  const maxDeviation = FinDecimal.max(
    lastFeat.atrDec.times(RELEVANCE_ATR_MULT),
    lastFeat.closeDec.abs().times(RELEVANCE_PCT),
  );
  return {
    lastClose: lastFeat.closeDec,
    maxDeviation,
    lowerWindowFloor: winMinLow.minus(halfRange),
    upperWindowCeil: winMaxHigh.plus(halfRange),
  };
}

function runPivotClusteredEngineFromCoords(
  winCoords: readonly WindowBarCoord[],
  instrumentId: string,
  timeframe: Timeframe,
  resolved: ResolvedParams,
): {
  readonly overlays: AutoTrendlineOverlayPrimitive[];
  readonly activeEvaluators: ActiveLineEvaluator[];
} {
  if (winCoords.length < resolved.swingLeft + resolved.swingRight + 3) {
    return { overlays: [], activeEvaluators: [] };
  }

  const firstFeat = winCoords[0]!.feat;
  const lastFeat = winCoords[winCoords.length - 1]!.feat;
  const sampleStartTs = firstFeat.tsEvent;
  const sampleEndTs = lastFeat.tsEvent;
  const spanMs = sampleEndTs - sampleStartTs;
  const avgBarMs =
    winCoords.length >= 2 && spanMs > 0
      ? new FinDecimal(String(spanMs)).dividedBy(new FinDecimal(String(winCoords.length - 1)))
      : ONE;
  const relevance = computeRelevanceBounds(winCoords);

  const { highs, lows } = extractWindowPivots(winCoords, resolved);
  const supportCandidates: PivotLineCandidate[] = [];
  const resistanceCandidates: PivotLineCandidate[] = [];

  for (let i = 0; i < lows.length; i += 1) {
    for (let j = i + 1; j < lows.length; j += 1) {
      const cand = evaluatePivotPair(
        "support",
        lows[i]!,
        lows[j]!,
        winCoords,
        avgBarMs,
        relevance,
        instrumentId,
        timeframe,
        resolved,
      );
      if (cand !== null && (!resolved.onlyActive || cand.brokenIdx === null)) {
        supportCandidates.push(cand);
      }
    }
  }

  for (let i = 0; i < highs.length; i += 1) {
    for (let j = i + 1; j < highs.length; j += 1) {
      const cand = evaluatePivotPair(
        "resistance",
        highs[i]!,
        highs[j]!,
        winCoords,
        avgBarMs,
        relevance,
        instrumentId,
        timeframe,
        resolved,
      );
      if (cand !== null && (!resolved.onlyActive || cand.brokenIdx === null)) {
        resistanceCandidates.push(cand);
      }
    }
  }

  const dedupedSupport = clusterDeduplicateByRole(
    supportCandidates,
    lastFeat.closeDec,
    lastFeat.atrDec,
    resolved,
  );
  const dedupedResistance = clusterDeduplicateByRole(
    resistanceCandidates,
    lastFeat.closeDec,
    lastFeat.atrDec,
    resolved,
  );
  const merged = [...dedupedSupport, ...dedupedResistance].sort(compareCandidates);
  const selected = merged.slice(0, resolved.maxTrendlines);

  const overlays: AutoTrendlineOverlayPrimitive[] = [];
  const activeEvaluators: ActiveLineEvaluator[] = [];
  let emittedChannels = 0;

  for (const item of selected) {
    const isActive = item.brokenIdx === null;
    const endBar = isActive ? item.p2 : winCoords[item.brokenIdx!]!.feat;
    const endVal = isActive
      ? item.p2.anchorDec
      : evalLineAtTs(
          item.p1.tsEvent,
          item.p1.coordDec,
          item.slopePerMs,
          endBar.tsEvent,
          resolved.priceScaleMode,
        ) ?? item.p2.anchorDec;

    const startStr = formatDec(item.p1.anchorDec);
    const endStr = formatDec(endVal);
    const scoreStr = formatDec(item.scoreDec);
    const scoreInt = item.scoreDec.toDecimalPlaces(0, FinDecimal.ROUND_HALF_UP).toFixed(0);
    const slopePerBarStr = formatDec(item.slopePerBar);
    const shortDir = item.role === "support" ? "Sup" : "Res";
    const direction: "bullish" | "bearish" = item.role === "support" ? "bullish" : "bearish";

    overlays.push({
      key: item.key,
      kind: "trendline",
      title: `TL ${shortDir} · ${item.hits}h · S${scoreInt}`,
      timeframe,
      geometry: {
        kind: "trendline",
        start: { ts: item.p1.tsEvent, price: startStr },
        end: { ts: endBar.tsEvent, price: endStr },
        extendRight: isActive,
        priceScaleMode: resolved.priceScaleMode,
      },
      metadata: {
        engine: "pivot_clustered",
        role: item.role,
        direction,
        priceScaleMode: resolved.priceScaleMode,
        fitMode: resolved.fitMode,
        slopePerBar: slopePerBarStr,
        currentPrice: item.currentValStr,
        score: scoreStr,
        hits: item.hits,
        spanBars: item.spanBars,
        active: isActive,
        ...(item.brokenTs !== undefined ? { brokenTs: item.brokenTs } : {}),
        sampleStartTs,
        sampleEndTs,
      },
    });

    if (isActive) {
      activeEvaluators.push({
        key: item.key,
        engine: "pivot_clustered",
        role: item.role,
        startTs: item.p1.tsEvent,
        anchorEndTs: item.p2.tsEvent,
        confirmEventTs: item.p2.confirmEventTs,
        startCoord: item.p1.coordDec,
        slopePerMs: item.slopePerMs,
        normSlope: item.normSlope,
        currentVal: item.currentVal,
        slopePerBarStr,
        scoreStr,
        hits: item.hits,
        sampleStartTs,
        sampleEndTs,
        priceScaleMode: resolved.priceScaleMode,
      });
    }

    if (resolved.enableChannels && emittedChannels < MAX_CHANNELS_EMITTED) {
      const channelRail = buildParallelChannelRail(
        item,
        winCoords,
        instrumentId,
        timeframe,
        resolved,
        sampleStartTs,
        sampleEndTs,
      );
      if (channelRail !== null) {
        emittedChannels += 1;
        overlays.push(channelRail.overlay);
        if (channelRail.evaluator !== null) {
          activeEvaluators.push(channelRail.evaluator);
        }
      }
    }
  }

  return { overlays, activeEvaluators };
}

function buildParallelChannelRail(
  primary: PivotLineCandidate,
  winCoords: readonly WindowBarCoord[],
  instrumentId: string,
  timeframe: Timeframe,
  resolved: ResolvedParams,
  sampleStartTs: number,
  sampleEndTs: number,
): {
  readonly overlay: AutoTrendlineOverlayPrimitive;
  readonly evaluator: ActiveLineEvaluator | null;
} | null {
  const isSupportPrimary = primary.role === "support";
  const channelRole: "channel_upper" | "channel_lower" = isSupportPrimary
    ? "channel_upper"
    : "channel_lower";

  let bestDelta: FinDec | null = null;
  let kMaxIdx = -1;

  for (let k = primary.p1.idx; k <= primary.validEndIdx; k += 1) {
    const wc = winCoords[k]!;
    if (wc.feat.islandId !== primary.p1.islandId) {
      break;
    }
    const baseCoord = primary.p1.coordDec.plus(
      primary.slopePerMs.times(wc.tsOffsetDec.minus(primary.p1.tsOffsetDec)),
    );
    const extremeCoord = isSupportPrimary ? wc.upperCoord : wc.lowerCoord;
    if (extremeCoord === null) {
      continue;
    }
    const delta = isSupportPrimary
      ? extremeCoord.minus(baseCoord)
      : baseCoord.minus(extremeCoord);
    if (delta.gt(ZERO) && (bestDelta === null || delta.gt(bestDelta))) {
      bestDelta = delta;
      kMaxIdx = k;
    }
  }

  if (bestDelta === null || kMaxIdx < 0) {
    return null;
  }

  const railStartCoord = isSupportPrimary
    ? primary.p1.coordDec.plus(bestDelta)
    : primary.p1.coordDec.minus(bestDelta);

  const kMaxWrap = winCoords[kMaxIdx]!;
  const kMaxFeat = kMaxWrap.feat;
  const baseAtKMax = evalLineAtTs(
    primary.p1.tsEvent,
    primary.p1.coordDec,
    primary.slopePerMs,
    kMaxFeat.tsEvent,
    resolved.priceScaleMode,
  );
  const railAtKMax = evalLineAtTs(
    primary.p1.tsEvent,
    railStartCoord,
    primary.slopePerMs,
    kMaxFeat.tsEvent,
    resolved.priceScaleMode,
  );
  if (baseAtKMax === null || railAtKMax === null || railAtKMax.lte(ZERO)) {
    return null;
  }

  const widthAtKMax = railAtKMax.minus(baseAtKMax).abs();
  const minChannelWidth = FinDecimal.max(
    kMaxFeat.atrDec,
    primary.currentVal.times(CHANNEL_MIN_WIDTH_RATIO),
  );
  if (minChannelWidth.gt(ZERO) && widthAtKMax.lt(minChannelWidth)) {
    return null;
  }
  const maxPctWidth = primary.currentVal.times(CHANNEL_MAX_WIDTH_RATIO);
  const maxChannelWidth = kMaxFeat.atrDec.gt(ZERO)
    ? FinDecimal.min(kMaxFeat.atrDec.times(TEN), maxPctWidth)
    : maxPctWidth;
  if (maxChannelWidth.gt(ZERO) && widthAtKMax.gt(maxChannelWidth)) {
    return null;
  }

  // Validate non-breach and count debounced opposite-rail touches in coordinate space (zero inner .exp())
  let railHits = 0;
  let firstRailTouchIdx = -1;
  let lastRailTouchIdx = -resolved.swingRight - 1;
  for (let k = primary.p1.idx; k <= primary.validEndIdx; k += 1) {
    const wc = winCoords[k]!;
    if (wc.feat.islandId !== primary.p1.islandId) {
      break;
    }
    const railCoord = railStartCoord.plus(
      primary.slopePerMs.times(wc.tsOffsetDec.minus(primary.p1.tsOffsetDec)),
    );
    if (!isCoordValid(railCoord, resolved.priceScaleMode)) {
      return null;
    }
    const adverseBreach = isSupportPrimary
      ? wc.upperMinusTolCoord !== null && wc.upperMinusTolCoord.gt(railCoord)
      : wc.lowerPlusTolCoord === null || wc.lowerPlusTolCoord.lt(railCoord);
    if (adverseBreach) {
      return null;
    }

    if (k - lastRailTouchIdx >= resolved.swingRight) {
      const touched = isSupportPrimary
        ? wc.upperPlusTolCoord !== null && wc.upperPlusTolCoord.gte(railCoord)
        : wc.lowerMinusTolCoord === null || wc.lowerMinusTolCoord.lte(railCoord);
      if (touched) {
        railHits += 1;
        if (firstRailTouchIdx < 0) firstRailTouchIdx = k;
        lastRailTouchIdx = k;
      }
    }
  }

  const minRailTouchSpan = Math.max(
    resolved.swingLeft + resolved.swingRight,
    Math.floor(primary.spanBars / 4),
  );
  if (
    railHits < 2 ||
    firstRailTouchIdx < 0 ||
    lastRailTouchIdx - firstRailTouchIdx < minRailTouchSpan
  ) {
    return null;
  }

  const isActive = primary.brokenIdx === null;
  const endTs = isActive ? primary.p2.tsEvent : winCoords[primary.brokenIdx!]!.feat.tsEvent;
  const railStartVal = evalLineAtTs(
    primary.p1.tsEvent,
    railStartCoord,
    primary.slopePerMs,
    primary.p1.tsEvent,
    resolved.priceScaleMode,
  );
  const railEndVal = evalLineAtTs(
    primary.p1.tsEvent,
    railStartCoord,
    primary.slopePerMs,
    endTs,
    resolved.priceScaleMode,
  );
  const railCurrentVal = evalLineAtTs(
    primary.p1.tsEvent,
    railStartCoord,
    primary.slopePerMs,
    winCoords[winCoords.length - 1]!.feat.tsEvent,
    resolved.priceScaleMode,
  );
  if (
    railStartVal === null ||
    railEndVal === null ||
    railCurrentVal === null ||
    railStartVal.lte(ZERO) ||
    railEndVal.lte(ZERO) ||
    railCurrentVal.lte(ZERO)
  ) {
    return null;
  }

  const railKey = `auto-tl:pivot:${channelRole}:${instrumentId}:${timeframe}:${primary.p1.tsEvent}:${primary.p2.tsEvent}:${kMaxFeat.tsEvent}:${resolved.priceScaleMode}:${resolved.fitMode}`;
  const scoreStr = formatDec(primary.scoreDec);
  const slopePerBarStr = formatDec(primary.slopePerBar);
  const railTitle =
    channelRole === "channel_upper"
      ? `Ch Upper · ${railHits}h`
      : `Ch Lower · ${railHits}h`;
  const direction: "bullish" | "bearish" =
    channelRole === "channel_lower" ? "bullish" : "bearish";

  const overlay: AutoTrendlineOverlayPrimitive = {
    key: railKey,
    kind: "trendline",
    title: railTitle,
    timeframe,
    geometry: {
      kind: "trendline",
      start: { ts: primary.p1.tsEvent, price: formatDec(railStartVal) },
      end: { ts: endTs, price: formatDec(railEndVal) },
      extendRight: isActive,
      priceScaleMode: resolved.priceScaleMode,
    },
    metadata: {
      engine: "pivot_clustered",
      role: channelRole,
      direction,
      priceScaleMode: resolved.priceScaleMode,
      fitMode: resolved.fitMode,
      slopePerBar: slopePerBarStr,
      currentPrice: formatDec(railCurrentVal),
      score: scoreStr,
      hits: railHits,
      spanBars: primary.spanBars,
      active: isActive,
      ...(primary.brokenTs !== undefined ? { brokenTs: primary.brokenTs } : {}),
      parentKey: primary.key,
      sampleStartTs,
      sampleEndTs,
    },
  };

  const evaluator: ActiveLineEvaluator | null = isActive
    ? {
        key: railKey,
        engine: "pivot_clustered",
        role: channelRole,
        startTs: primary.p1.tsEvent,
        anchorEndTs: primary.p2.tsEvent,
        confirmEventTs: primary.p2.confirmEventTs,
        startCoord: railStartCoord,
        slopePerMs: primary.slopePerMs,
        normSlope: primary.normSlope,
        currentVal: railCurrentVal,
        slopePerBarStr,
        scoreStr,
        hits: railHits,
        sampleStartTs,
        sampleEndTs,
        priceScaleMode: resolved.priceScaleMode,
      }
    : null;

  return { overlay, evaluator };
}

function optimizeEnvelopeSide(
  role: "support" | "resistance",
  xs: readonly FinDec[],
  ys: readonly FinDec[],
  olsSlope: FinDec,
  olsIntercept: FinDec,
  scaleMode: AutoTrendlinesPriceScaleMode,
): { readonly pivotIdx: number; readonly slopePerStep: FinDec; readonly sse: FinDec } {
  const n = xs.length;
  let pivotIdx = 0;
  let maxResidual = new FinDecimal("-1");

  for (let i = 0; i < n; i += 1) {
    const baseline = olsSlope.times(xs[i]!).plus(olsIntercept);
    const residual = role === "resistance" ? ys[i]!.minus(baseline) : baseline.minus(ys[i]!);
    if (i === 0 || residual.gt(maxResidual)) {
      maxResidual = residual;
      pivotIdx = i;
    }
  }

  const xp = xs[pivotIdx]!;
  const yp = ys[pivotIdx]!;
  let num = ZERO;
  let den = ZERO;
  let mMin: FinDec | null = null;
  let mMax: FinDec | null = null;

  for (let i = 0; i < n; i += 1) {
    if (i === pivotIdx) continue;
    const dx = xs[i]!.minus(xp);
    if (dx.isZero()) continue;
    const dy = ys[i]!.minus(yp);
    num = num.plus(dx.times(dy));
    den = den.plus(dx.times(dx));

    const eps =
      scaleMode === "log" ? ENVELOPE_EPS_RATIO : ys[i]!.abs().times(ENVELOPE_EPS_RATIO);
    if (role === "resistance") {
      const bound = dy.minus(eps).dividedBy(dx);
      if (dx.gt(ZERO)) {
        mMin = mMin === null ? bound : FinDecimal.max(mMin, bound);
      } else {
        mMax = mMax === null ? bound : FinDecimal.min(mMax, bound);
      }
    } else {
      const bound = dy.plus(eps).dividedBy(dx);
      if (dx.gt(ZERO)) {
        mMax = mMax === null ? bound : FinDecimal.min(mMax, bound);
      } else {
        mMin = mMin === null ? bound : FinDecimal.max(mMin, bound);
      }
    }
  }

  let slopePerStep = den.gt(ZERO) ? num.dividedBy(den) : olsSlope;
  if (mMin !== null && mMax !== null && mMin.gt(mMax)) {
    slopePerStep = olsSlope;
  } else {
    if (mMin !== null && slopePerStep.lt(mMin)) {
      slopePerStep = mMin;
    }
    if (mMax !== null && slopePerStep.gt(mMax)) {
      slopePerStep = mMax;
    }
  }

  let sse = ZERO;
  for (let i = 0; i < n; i += 1) {
    const err = yp.plus(slopePerStep.times(xs[i]!.minus(xp))).minus(ys[i]!);
    sse = sse.plus(err.times(err));
  }

  return { pivotIdx, slopePerStep, sse };
}

function runRollingEnvelopeEngine(
  features: readonly BarFeature[],
  instrumentId: string,
  timeframe: Timeframe,
  resolved: ResolvedParams,
): {
  readonly overlays: AutoTrendlineOverlayPrimitive[];
  readonly activeEvaluators: ActiveLineEvaluator[];
} {
  const winLen = resolved.envelopeLookbackBars;
  if (features.length < Math.max(5, winLen)) {
    return { overlays: [], activeEvaluators: [] };
  }

  const win = features.slice(-winLen);
  const sampleStartTs = win[0]!.tsEvent;
  const sampleEndTs = win[win.length - 1]!.tsEvent;
  const spanMs = sampleEndTs - sampleStartTs;
  if (spanMs <= 0) {
    return { overlays: [], activeEvaluators: [] };
  }

  const winCountDec = new FinDecimal(String(win.length));
  const avgBarMs = new FinDecimal(String(spanMs)).dividedBy(new FinDecimal(String(win.length - 1)));

  const xs: FinDec[] = [];
  const yCloses: FinDec[] = [];
  const yHighs: FinDec[] = [];
  const yLows: FinDec[] = [];

  for (const feat of win) {
    const xVal = new FinDecimal(String(feat.tsEvent - sampleStartTs)).dividedBy(avgBarMs);
    const yc = toCoord(feat.closeDec, resolved.priceScaleMode);
    const yh = toCoord(feat.upperDec, resolved.priceScaleMode);
    const yl = toCoord(feat.lowerDec, resolved.priceScaleMode);
    if (yc === null || yh === null || yl === null) {
      return { overlays: [], activeEvaluators: [] };
    }
    xs.push(xVal);
    yCloses.push(yc);
    yHighs.push(yh);
    yLows.push(yl);
  }

  let sumX = ZERO;
  let sumY = ZERO;
  for (let i = 0; i < win.length; i += 1) {
    sumX = sumX.plus(xs[i]!);
    sumY = sumY.plus(yCloses[i]!);
  }
  const meanX = sumX.dividedBy(winCountDec);
  const meanY = sumY.dividedBy(winCountDec);

  let covXY = ZERO;
  let varX = ZERO;
  for (let i = 0; i < win.length; i += 1) {
    const dx = xs[i]!.minus(meanX);
    const dy = yCloses[i]!.minus(meanY);
    covXY = covXY.plus(dx.times(dy));
    varX = varX.plus(dx.times(dx));
  }
  const olsSlope = varX.gt(ZERO) ? covXY.dividedBy(varX) : ZERO;
  const olsIntercept = meanY.minus(olsSlope.times(meanX));

  const resFit = optimizeEnvelopeSide(
    "resistance",
    xs,
    yHighs,
    olsSlope,
    olsIntercept,
    resolved.priceScaleMode,
  );
  const supFit = optimizeEnvelopeSide(
    "support",
    xs,
    yLows,
    olsSlope,
    olsIntercept,
    resolved.priceScaleMode,
  );

  const overlays: AutoTrendlineOverlayPrimitive[] = [];
  const activeEvaluators: ActiveLineEvaluator[] = [];

  const sides: Array<{
    readonly role: "resistance" | "support";
    readonly ys: readonly FinDec[];
    readonly fit: { readonly pivotIdx: number; readonly slopePerStep: FinDec; readonly sse: FinDec };
  }> = [
    { role: "resistance", ys: yHighs, fit: resFit },
    { role: "support", ys: yLows, fit: supFit },
  ];

  for (const side of sides) {
    const pivotFeat = win[side.fit.pivotIdx]!;
    const xp = xs[side.fit.pivotIdx]!;
    const yp = side.ys[side.fit.pivotIdx]!;
    const startCoord = yp.plus(side.fit.slopePerStep.times(xs[0]!.minus(xp)));
    const endCoord = yp.plus(side.fit.slopePerStep.times(xs[win.length - 1]!.minus(xp)));
    const startVal = fromCoord(startCoord, resolved.priceScaleMode);
    const endVal = fromCoord(endCoord, resolved.priceScaleMode);
    if (startVal === null || endVal === null || startVal.lte(ZERO) || endVal.lte(ZERO)) {
      continue;
    }

    const slopePerMs = side.fit.slopePerStep.dividedBy(avgBarMs);
    const slopePerBarStr = formatDec(side.fit.slopePerStep);
    const currentPriceStr = formatDec(endVal);

    let hits = 0;
    const relErrors: FinDec[] = [];
    for (let i = 0; i < win.length; i += 1) {
      const feat = win[i]!;
      const lineVal = evalLineAtTs(
        sampleStartTs,
        startCoord,
        slopePerMs,
        feat.tsEvent,
        resolved.priceScaleMode,
      );
      if (lineVal === null || lineVal.lte(ZERO)) continue;
      const targetExtreme = side.role === "resistance" ? feat.upperDec : feat.lowerDec;
      relErrors.push(targetExtreme.minus(lineVal).abs().dividedBy(lineVal));
      if (targetExtreme.minus(lineVal).abs().lte(feat.tolDec)) {
        hits += 1;
      }
    }
    const medRelErr = computeMedianFin(relErrors);
    const scoreDec = HUNDRED.dividedBy(ONE.plus(medRelErr.times(TWENTY)));
    const scoreStr = formatDec(scoreDec);

    const key = `auto-tl:envelope:${side.role}:${instrumentId}:${timeframe}:${pivotFeat.tsEvent}:${resolved.priceScaleMode}:${resolved.fitMode}`;
    const shortSide = side.role === "resistance" ? "Res" : "Sup";
    const direction: "bullish" | "bearish" = side.role === "support" ? "bullish" : "bearish";
    const normSlope =
      resolved.priceScaleMode === "log"
        ? side.fit.slopePerStep
        : side.fit.slopePerStep.dividedBy(endVal);

    overlays.push({
      key,
      kind: "trendline",
      title: `Env ${shortSide} · ${hits}h`,
      timeframe,
      geometry: {
        kind: "trendline",
        start: { ts: sampleStartTs, price: formatDec(startVal) },
        end: { ts: sampleEndTs, price: currentPriceStr },
        extendRight: true,
        priceScaleMode: resolved.priceScaleMode,
      },
      metadata: {
        engine: "rolling_envelope",
        role: side.role,
        direction,
        priceScaleMode: resolved.priceScaleMode,
        fitMode: resolved.fitMode,
        slopePerBar: slopePerBarStr,
        currentPrice: currentPriceStr,
        score: scoreStr,
        hits,
        spanBars: win.length,
        active: true,
        sampleStartTs,
        sampleEndTs,
      },
    });

    activeEvaluators.push({
      key,
      engine: "rolling_envelope",
      role: side.role,
      startTs: sampleStartTs,
      anchorEndTs: sampleStartTs,
      confirmEventTs: sampleStartTs,
      startCoord,
      slopePerMs,
      normSlope,
      currentVal: endVal,
      slopePerBarStr,
      scoreStr,
      hits,
      sampleStartTs,
      sampleEndTs,
      priceScaleMode: resolved.priceScaleMode,
    });
  }

  return { overlays, activeEvaluators };
}

function isEnvelopeRedundantAgainstPivot(
  envSlope: FinDec,
  envVal: FinDec,
  envRole: "support" | "resistance",
  pivotComparables: ReadonlyArray<{
    readonly role: AutoTrendlineRole;
    readonly normSlope: FinDec;
    readonly currentVal: FinDec;
  }>,
  lastClose: FinDec,
  lastAtr: FinDec,
  resolved: ResolvedParams,
): boolean {
  const slopeLimit = resolved.clusterSlopeTol;
  const basePriceTol = resolved.clusterPriceTolPct.dividedBy(HUNDRED);
  const atrPriceTol = lastClose.gt(ZERO)
    ? lastAtr.times(THREE_QUARTERS).dividedBy(lastClose)
    : ZERO;
  const priceLimit = FinDecimal.max(basePriceTol, atrPriceTol);

  for (const piv of pivotComparables) {
    const matchRole =
      envRole === "support"
        ? piv.role === "support" || piv.role === "channel_lower"
        : piv.role === "resistance" || piv.role === "channel_upper";
    if (!matchRole) continue;
    const slopeDiff = envSlope.minus(piv.normSlope).abs();
    const maxCur = FinDecimal.max(envVal, piv.currentVal);
    const priceDiffRatio = maxCur.gt(ZERO)
      ? envVal.minus(piv.currentVal).abs().dividedBy(maxCur)
      : ZERO;
    if (slopeDiff.lte(slopeLimit) && priceDiffRatio.lte(priceLimit)) {
      return true;
    }
  }
  return false;
}

type TrendlineSignalName =
  | "trendline_breakout_bullish"
  | "trendline_breakout_bearish"
  | "trendline_touch_support"
  | "trendline_touch_resistance"
  | "channel_breakout_bullish"
  | "channel_breakout_bearish";

interface CandidateSignal {
  readonly scoreVal: FinDec;
  readonly signal: PluginSignalEmission;
}

function isBarTouchOnEvaluator(line: ActiveLineEvaluator, feat: BarFeature): boolean {
  const lineVal = evalLineAtTs(
    line.startTs,
    line.startCoord,
    line.slopePerMs,
    feat.tsEvent,
    line.priceScaleMode,
  );
  if (lineVal === null || lineVal.lte(ZERO)) return false;
  if (line.role === "resistance" || line.role === "channel_upper") {
    return (
      feat.upperDec.gte(lineVal.minus(feat.tolDec)) &&
      feat.closeDec.lte(lineVal.plus(feat.tolDec))
    );
  }
  return (
    feat.lowerDec.lte(lineVal.plus(feat.tolDec)) &&
    feat.closeDec.gte(lineVal.minus(feat.tolDec))
  );
}

function evaluateSignalsOnLatestBar(
  evaluators: readonly ActiveLineEvaluator[],
  priorFeatures: readonly BarFeature[],
  lastFeat: BarFeature,
): PluginSignalEmission[] {
  const bestByBucket = new Map<string, CandidateSignal>();
  const prevFeat = priorFeatures[priorFeatures.length - 1]!;
  const cooldownStart = Math.max(0, priorFeatures.length - TOUCH_COOLDOWN_BARS);

  for (const line of evaluators) {
    const prevLineVal = evalLineAtTs(
      line.startTs,
      line.startCoord,
      line.slopePerMs,
      prevFeat.tsEvent,
      line.priceScaleMode,
    );
    const lastLineVal = evalLineAtTs(
      line.startTs,
      line.startCoord,
      line.slopePerMs,
      lastFeat.tsEvent,
      line.priceScaleMode,
    );
    if (
      prevLineVal === null ||
      lastLineVal === null ||
      prevLineVal.lte(ZERO) ||
      lastLineVal.lte(ZERO)
    ) {
      continue;
    }

    const hasMotion = lastFeat.upperDec.gt(lastFeat.lowerDec) || lastFeat.atrDec.gt(ZERO);

    let matchedName: TrendlineSignalName | null = null;
    let direction: "bullish" | "bearish" = "bullish";

    if (line.role === "resistance" || line.role === "channel_upper") {
      const prevUpperBound = prevLineVal.plus(prevFeat.tolDec);
      const lastUpperBound = lastLineVal.plus(lastFeat.tolDec);
      const lastTouchFloor = lastLineVal.minus(lastFeat.tolDec);

      if (
        prevFeat.closeDec.lte(prevUpperBound) &&
        lastFeat.closeDec.gt(lastUpperBound)
      ) {
        matchedName =
          line.role === "channel_upper"
            ? "channel_breakout_bullish"
            : "trendline_breakout_bullish";
        direction = "bullish";
      } else if (
        hasMotion &&
        prevFeat.closeDec.lte(prevUpperBound) &&
        lastFeat.upperDec.gte(lastTouchFloor) &&
        lastFeat.closeDec.lte(lastUpperBound)
      ) {
        let inCooldown = false;
        for (let k = cooldownStart; k < priorFeatures.length; k += 1) {
          const recent = priorFeatures[k]!;
          if (recent.tsEvent <= line.confirmEventTs) continue;
          if (isBarTouchOnEvaluator(line, recent)) {
            inCooldown = true;
            break;
          }
        }
        if (!inCooldown) {
          matchedName = "trendline_touch_resistance";
          direction = "bearish";
        }
      }
    } else {
      const prevLowerBound = prevLineVal.minus(prevFeat.tolDec);
      const lastLowerBound = lastLineVal.minus(lastFeat.tolDec);
      const lastTouchCeil = lastLineVal.plus(lastFeat.tolDec);

      if (
        prevFeat.closeDec.gte(prevLowerBound) &&
        lastFeat.closeDec.lt(lastLowerBound)
      ) {
        matchedName =
          line.role === "channel_lower"
            ? "channel_breakout_bearish"
            : "trendline_breakout_bearish";
        direction = "bearish";
      } else if (
        hasMotion &&
        prevFeat.closeDec.gte(prevLowerBound) &&
        lastFeat.lowerDec.lte(lastTouchCeil) &&
        lastFeat.closeDec.gte(lastLowerBound)
      ) {
        let inCooldown = false;
        for (let k = cooldownStart; k < priorFeatures.length; k += 1) {
          const recent = priorFeatures[k]!;
          if (recent.tsEvent <= line.confirmEventTs) continue;
          if (isBarTouchOnEvaluator(line, recent)) {
            inCooldown = true;
            break;
          }
        }
        if (!inCooldown) {
          matchedName = "trendline_touch_support";
          direction = "bullish";
        }
      }
    }

    if (matchedName === null) {
      continue;
    }

    // Deduplicate across engines per signal name on the same bar
    const bucketKey = matchedName;
    const scoreVal = new FinDecimal(line.scoreStr);
    const existing = bestByBucket.get(bucketKey);
    if (existing !== undefined && existing.scoreVal.gte(scoreVal)) {
      continue;
    }

    bestByBucket.set(bucketKey, {
      scoreVal,
      signal: {
        signalName: matchedName,
        tsEvent: lastFeat.tsEvent,
        price: formatDec(lastFeat.closeDec),
        direction,
        metadata: {
          structureKind: "trendline",
          structureKey: line.key,
          engine: line.engine,
          role: line.role,
          priceScaleMode: line.priceScaleMode,
          levelPrice: formatDec(lastLineVal),
          slopePerBar: line.slopePerBarStr,
          score: line.scoreStr,
          hits: String(line.hits),
          sampleStartTs: String(line.sampleStartTs),
          sampleEndTs: String(line.sampleEndTs),
        },
      },
    });
  }

  return Array.from(bestByBucket.values()).map((entry) => entry.signal);
}

export const autoTrendlinesPlugin: TalariaPlugin<
  AutoTrendlinesParams,
  AutoTrendlinesComputedResult
> = {
  manifest: AUTO_TRENDLINES_MANIFEST,

  validateParams(params: AutoTrendlinesParams = {}): void {
    resolveAndValidateParams(params);
  },

  compute(
    ctx: PluginReadonlyContext,
    params: AutoTrendlinesParams = {},
  ): AutoTrendlinesComputedResult {
    const resolved = resolveAndValidateParams(params);

    const bars = ctx.bars
      .filter((bar) => isBarVisibleInContext(bar, ctx))
      .slice()
      .sort((a, b) => a.tsEvent - b.tsEvent);

    if (bars.length < 2) {
      return { overlays: [], signals: [] };
    }

    const features = computeBarFeatures(bars, resolved, ctx);
    const overlays: AutoTrendlineOverlayPrimitive[] = [];
    const priorEvaluators: ActiveLineEvaluator[] = [];

    const runPivot =
      resolved.engine === "pivot_clustered" || resolved.engine === "both";
    const runEnvelope =
      resolved.engine === "rolling_envelope" || resolved.engine === "both";

    const priorFeatures = features.slice(0, -1);
    const prevFeat = priorFeatures[priorFeatures.length - 1]!;
    const lastFeat = features[features.length - 1]!;

    let currentPivotComparables: Array<{
      readonly role: AutoTrendlineRole;
      readonly normSlope: FinDec;
      readonly currentVal: FinDec;
    }> = [];
    let priorPivotComparables: readonly ActiveLineEvaluator[] = [];

    if (runPivot) {
      const sliceLen = Math.min(features.length, resolved.lookbackBars + 1);
      const sharedTail = features.slice(features.length - sliceLen);
      const sharedCoords = buildWindowCoords(sharedTail, resolved.priceScaleMode);

      const curCoords =
        sharedCoords.length > resolved.lookbackBars
          ? sharedCoords.slice(sharedCoords.length - resolved.lookbackBars)
          : sharedCoords;
      const priorCoords = sharedCoords.slice(0, -1);

      const pivotRes = runPivotClusteredEngineFromCoords(
        curCoords,
        ctx.instrument.instrumentId,
        ctx.timeframe,
        resolved,
      );
      overlays.push(...pivotRes.overlays);
      currentPivotComparables = pivotRes.activeEvaluators;

      const priorPivotRes = runPivotClusteredEngineFromCoords(
        priorCoords,
        ctx.instrument.instrumentId,
        ctx.timeframe,
        resolved,
      );
      priorPivotComparables = priorPivotRes.activeEvaluators;
      priorEvaluators.push(...priorPivotRes.activeEvaluators);
    }

    if (runEnvelope) {
      const envRes = runRollingEnvelopeEngine(
        features,
        ctx.instrument.instrumentId,
        ctx.timeframe,
        resolved,
      );
      for (const ov of envRes.overlays) {
        if (runPivot && ov.metadata) {
          const evMatch = envRes.activeEvaluators.find((e) => e.key === ov.key);
          if (
            evMatch &&
            isEnvelopeRedundantAgainstPivot(
              evMatch.normSlope,
              evMatch.currentVal,
              evMatch.role as "support" | "resistance",
              currentPivotComparables,
              lastFeat.closeDec,
              lastFeat.atrDec,
              resolved,
            )
          ) {
            continue;
          }
        }
        overlays.push(ov);
      }

      const priorEnvRes = runRollingEnvelopeEngine(
        priorFeatures,
        ctx.instrument.instrumentId,
        ctx.timeframe,
        resolved,
      );
      for (const ev of priorEnvRes.activeEvaluators) {
        if (
          runPivot &&
          isEnvelopeRedundantAgainstPivot(
            ev.normSlope,
            ev.currentVal,
            ev.role as "support" | "resistance",
            priorPivotComparables,
            prevFeat.closeDec,
            prevFeat.atrDec,
            resolved,
          )
        ) {
          continue;
        }
        priorEvaluators.push(ev);
      }
    }

    const signals = evaluateSignalsOnLatestBar(priorEvaluators, priorFeatures, lastFeat);

    return { overlays, signals };
  },

  describeChartOverlays(
    output: AutoTrendlinesComputedResult,
  ): readonly ChartOverlayPrimitive[] {
    return output.overlays ?? [];
  },
};

export const plugin = autoTrendlinesPlugin;
export default autoTrendlinesPlugin;
