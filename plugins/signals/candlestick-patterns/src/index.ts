import { Decimal } from "decimal.js";
import { assertDecimalStr, cmpDec, type BarRecord, type DecimalStr } from "@talaria/types";
import {
  isBarVisibleInContext,
  type ChartOverlayPrimitive,
  type PluginComputedResult,
  type PluginManifest,
  type PluginReadonlyContext,
  type PluginSignalEmission,
  type TalariaPlugin,
} from "@talaria/plugin-sdk";

export const PLUGIN_CANDLESTICK_PATTERNS_ID = "signal.candlestick-patterns" as const;

export type CandlestickMarketMode = "continuous_24x7" | "strict_gap";

export interface CandlestickPatternsParams {
  readonly marketMode?: CandlestickMarketMode;
  readonly requireTrend?: boolean;
  readonly emitCandidateSignals?: boolean;
  readonly emitPatternLevels?: boolean;
  readonly enableSinglePatterns?: boolean;
  readonly enableDoublePatterns?: boolean;
  readonly enableTriplePatterns?: boolean;
  readonly enableVolumeSpinningTop?: boolean;
  readonly enableGapOnlyPatterns?: boolean;
  readonly gapTolerancePct?: DecimalStr;
  readonly trendEmaLength?: number;
  readonly trendLookback?: number;
  readonly bodyLookback?: number;
  readonly atrLength?: number;
  readonly volumeLookback?: number;
  readonly highVolumeMult?: DecimalStr;
}

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

const ZERO = new FinDecimal("0");
const ONE = new FinDecimal("1");
const TWO = new FinDecimal("2");
const THREE = new FinDecimal("3");
const HUNDRED = new FinDecimal("100");
const LONG_BODY_MULT = new FinDecimal("2.2");
const MIN_LONG_BODY_RATIO = new FinDecimal("0.55");
const SMALL_BODY_RATIO = new FinDecimal("0.5");
const SMALL_BODY_RANGE_CAP = new FinDecimal("0.28");
const DOJI_BODY_RATIO = new FinDecimal("0.08");
const HIGH_WAVE_ATR_MULT = new FinDecimal("1.5");
const HIGH_WAVE_BODY_CAP = new FinDecimal("0.2");
const HIGH_WAVE_SHADOW_MIN = new FinDecimal("0.35");
const HAMMER_SHADOW_RATIO = new FinDecimal("0.65");
const HAMMER_OPP_SHADOW_CAP = new FinDecimal("0.12");
const ENGULF_SIDEWAYS_RATIO = new FinDecimal("1.3");
const POS_UP = new FinDecimal("0.6");
const POS_DOWN = new FinDecimal("0.4");
const POS_HIGH = new FinDecimal("0.7");
const POS_LOW = new FinDecimal("0.3");
const POS_MID = new FinDecimal("0.5");
const MIN_WARMUP = 5;
const TREND_SLOPE_BARS = 3;
const MAX_PATTERN_LEVELS = 6;

const DEFAULT_MARKET_MODE: CandlestickMarketMode = "continuous_24x7";
const DEFAULT_REQUIRE_TREND = true;
const DEFAULT_EMIT_CANDIDATE_SIGNALS = false;
const DEFAULT_EMIT_PATTERN_LEVELS = true;
const DEFAULT_ENABLE_SINGLE = true;
const DEFAULT_ENABLE_DOUBLE = true;
const DEFAULT_ENABLE_TRIPLE = true;
const DEFAULT_ENABLE_VOLUME_SPINNING = true;
const DEFAULT_ENABLE_GAP_ONLY = false;
const DEFAULT_GAP_TOLERANCE_PCT = assertDecimalStr("0.05");
const DEFAULT_TREND_EMA_LENGTH = 20;
const DEFAULT_TREND_LOOKBACK = 10;
const DEFAULT_BODY_LOOKBACK = 20;
const DEFAULT_ATR_LENGTH = 14;
const DEFAULT_VOLUME_LOOKBACK = 20;
const DEFAULT_HIGH_VOLUME_MULT = assertDecimalStr("1.8");

interface ResolvedCandleParams {
  readonly marketMode: CandlestickMarketMode;
  readonly requireTrend: boolean;
  readonly emitCandidateSignals: boolean;
  readonly emitPatternLevels: boolean;
  readonly enableSinglePatterns: boolean;
  readonly enableDoublePatterns: boolean;
  readonly enableTriplePatterns: boolean;
  readonly enableVolumeSpinningTop: boolean;
  readonly enableGapOnlyPatterns: boolean;
  readonly gapToleranceRatio: InstanceType<typeof FinDecimal>;
  readonly trendEmaLength: number;
  readonly trendLookback: number;
  readonly bodyLookback: number;
  readonly atrLength: number;
  readonly volumeLookback: number;
  readonly highVolumeMult: InstanceType<typeof FinDecimal>;
}

interface BarGeom {
  readonly tsEvent: number;
  readonly o: InstanceType<typeof FinDecimal>;
  readonly h: InstanceType<typeof FinDecimal>;
  readonly l: InstanceType<typeof FinDecimal>;
  readonly c: InstanceType<typeof FinDecimal>;
  readonly vol: InstanceType<typeof FinDecimal>;
  readonly body: InstanceType<typeof FinDecimal>;
  readonly range: InstanceType<typeof FinDecimal>;
  readonly bodyTop: InstanceType<typeof FinDecimal>;
  readonly bodyBottom: InstanceType<typeof FinDecimal>;
  readonly bodyMid: InstanceType<typeof FinDecimal>;
  readonly upperShadow: InstanceType<typeof FinDecimal>;
  readonly lowerShadow: InstanceType<typeof FinDecimal>;
  readonly isWhite: boolean;
  readonly isBlack: boolean;
  readonly closeStr: DecimalStr;
  readonly highStr: DecimalStr;
  readonly lowStr: DecimalStr;
}

interface ActiveLevel {
  readonly key: string;
  readonly title: string;
  readonly price: DecimalStr;
  readonly startTs: number;
  readonly side: "support" | "resistance";
  broken: boolean;
}

function validateInt(name: string, val: number, min: number, max: number): void {
  if (!Number.isInteger(val) || val < min || val > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}, got: ${val}`);
  }
}

function validateDec(
  name: string,
  raw: DecimalStr,
  minStr: string,
  maxStr: string,
): InstanceType<typeof FinDecimal> {
  const normalized = assertDecimalStr(raw);
  const val = new FinDecimal(normalized);
  if (val.lt(minStr) || val.gt(maxStr)) {
    throw new RangeError(`${name} must be between ${minStr} and ${maxStr}, got: ${normalized}`);
  }
  return val;
}

function resolveParams(params: CandlestickPatternsParams = {}): ResolvedCandleParams {
  const marketMode = params.marketMode ?? DEFAULT_MARKET_MODE;
  if (marketMode !== "continuous_24x7" && marketMode !== "strict_gap") {
    throw new RangeError(
      `marketMode must be continuous_24x7 or strict_gap, got: ${String(marketMode)}`,
    );
  }
  const trendEmaLength = params.trendEmaLength ?? DEFAULT_TREND_EMA_LENGTH;
  const trendLookback = params.trendLookback ?? DEFAULT_TREND_LOOKBACK;
  const bodyLookback = params.bodyLookback ?? DEFAULT_BODY_LOOKBACK;
  const atrLength = params.atrLength ?? DEFAULT_ATR_LENGTH;
  const volumeLookback = params.volumeLookback ?? DEFAULT_VOLUME_LOOKBACK;

  validateInt("trendEmaLength", trendEmaLength, 5, 100);
  validateInt("trendLookback", trendLookback, 5, 50);
  validateInt("bodyLookback", bodyLookback, 5, 100);
  validateInt("atrLength", atrLength, 5, 50);
  validateInt("volumeLookback", volumeLookback, 5, 100);

  const tolPct = validateDec(
    "gapTolerancePct",
    params.gapTolerancePct ?? DEFAULT_GAP_TOLERANCE_PCT,
    "0",
    "2",
  );
  const highVolumeMult = validateDec(
    "highVolumeMult",
    params.highVolumeMult ?? DEFAULT_HIGH_VOLUME_MULT,
    "1.0",
    "10",
  );

  return {
    marketMode,
    requireTrend: params.requireTrend ?? DEFAULT_REQUIRE_TREND,
    emitCandidateSignals: params.emitCandidateSignals ?? DEFAULT_EMIT_CANDIDATE_SIGNALS,
    emitPatternLevels: params.emitPatternLevels ?? DEFAULT_EMIT_PATTERN_LEVELS,
    enableSinglePatterns: params.enableSinglePatterns ?? DEFAULT_ENABLE_SINGLE,
    enableDoublePatterns: params.enableDoublePatterns ?? DEFAULT_ENABLE_DOUBLE,
    enableTriplePatterns: params.enableTriplePatterns ?? DEFAULT_ENABLE_TRIPLE,
    enableVolumeSpinningTop: params.enableVolumeSpinningTop ?? DEFAULT_ENABLE_VOLUME_SPINNING,
    enableGapOnlyPatterns: params.enableGapOnlyPatterns ?? DEFAULT_ENABLE_GAP_ONLY,
    gapToleranceRatio: tolPct.dividedBy(HUNDRED),
    trendEmaLength,
    trendLookback,
    bodyLookback,
    atrLength,
    volumeLookback,
    highVolumeMult,
  };
}

function formatDec(val: InstanceType<typeof FinDecimal>): DecimalStr {
  return assertDecimalStr(val.isZero() ? "0" : val.toFixed());
}

function buildGeom(bar: BarRecord): BarGeom {
  const o = new FinDecimal(assertDecimalStr(bar.open));
  const highStr = assertDecimalStr(bar.high);
  const lowStr = assertDecimalStr(bar.low);
  const closeStr = assertDecimalStr(bar.close);
  const h = new FinDecimal(highStr);
  const l = new FinDecimal(lowStr);
  const c = new FinDecimal(closeStr);
  const vol = new FinDecimal(assertDecimalStr(bar.volume));

  const body = c.minus(o).abs();
  const range = h.minus(l);
  const bodyTop = Decimal.max(o, c);
  const bodyBottom = Decimal.min(o, c);
  const bodyMid = o.plus(c).dividedBy(TWO);
  const upperShadow = h.minus(bodyTop);
  const lowerShadow = bodyBottom.minus(l);

  return {
    tsEvent: bar.tsEvent,
    o,
    h,
    l,
    c,
    vol,
    body,
    range,
    bodyTop,
    bodyBottom,
    bodyMid,
    upperShadow,
    lowerShadow,
    isWhite: c.gt(o),
    isBlack: c.lt(o),
    closeStr,
    highStr,
    lowStr,
  };
}

function computeTrueRanges(geoms: readonly BarGeom[]): readonly InstanceType<typeof FinDecimal>[] {
  const trs: InstanceType<typeof FinDecimal>[] = [];
  for (let i = 0; i < geoms.length; i += 1) {
    const g = geoms[i]!;
    if (i === 0) {
      trs.push(g.range);
    } else {
      const prevC = geoms[i - 1]!.c;
      trs.push(Decimal.max(g.range, g.h.minus(prevC).abs(), g.l.minus(prevC).abs()));
    }
  }
  return trs;
}

function computeEma(
  geoms: readonly BarGeom[],
  length: number,
): readonly (InstanceType<typeof FinDecimal> | null)[] {
  const out: Array<InstanceType<typeof FinDecimal> | null> = new Array(geoms.length).fill(null);
  if (geoms.length < length) {
    return out;
  }
  let sum = ZERO;
  for (let i = 0; i < length; i += 1) {
    sum = sum.plus(geoms[i]!.c);
  }
  let prev = sum.dividedBy(String(length));
  out[length - 1] = prev;
  const k = TWO.dividedBy(String(length + 1));
  const oneMinusK = ONE.minus(k);
  for (let i = length; i < geoms.length; i += 1) {
    prev = geoms[i]!.c.times(k).plus(prev.times(oneMinusK));
    out[i] = prev;
  }
  return out;
}

function priorMean(
  values: readonly InstanceType<typeof FinDecimal>[],
  index: number,
  lookback: number,
): InstanceType<typeof FinDecimal> | null {
  if (index < MIN_WARMUP) {
    return null;
  }
  const start = Math.max(0, index - lookback);
  const count = index - start;
  if (count < MIN_WARMUP) {
    return null;
  }
  let acc = ZERO;
  for (let k = start; k < index; k += 1) {
    acc = acc.plus(values[k]!);
  }
  return acc.dividedBy(String(count));
}

function computePriorContext(
  geoms: readonly BarGeom[],
  emas: readonly (InstanceType<typeof FinDecimal> | null)[],
  index: number,
  trendEmaLength: number,
  trendLookback: number,
): {
  readonly trend: "uptrend" | "downtrend" | "neutral";
  readonly pos: InstanceType<typeof FinDecimal>;
} {
  const lookStart = Math.max(0, index - trendLookback);
  let pos = POS_MID;
  if (index > lookStart) {
    let winHi = geoms[lookStart]!.h;
    let winLo = geoms[lookStart]!.l;
    for (let k = lookStart + 1; k < index; k += 1) {
      if (geoms[k]!.h.gt(winHi)) winHi = geoms[k]!.h;
      if (geoms[k]!.l.lt(winLo)) winLo = geoms[k]!.l;
    }
    const span = winHi.minus(winLo);
    if (span.gt("0")) {
      pos = geoms[index - 1]!.c.minus(winLo).dividedBy(span);
    }
  }

  const emaIdx = index - 1;
  const slopeIdx = index - 1 - TREND_SLOPE_BARS;
  if (index < trendEmaLength + TREND_SLOPE_BARS || slopeIdx < 0) {
    return { trend: "neutral", pos };
  }
  const curEma = emas[emaIdx];
  const prevEma = emas[slopeIdx];
  if (!curEma || !prevEma) {
    return { trend: "neutral", pos };
  }
  const prevC = geoms[emaIdx]!.c;
  if (prevC.gt(curEma) && curEma.gt(prevEma) && pos.gte(POS_UP)) {
    return { trend: "uptrend", pos };
  }
  if (prevC.lt(curEma) && curEma.lt(prevEma) && pos.lte(POS_DOWN)) {
    return { trend: "downtrend", pos };
  }
  return { trend: "neutral", pos };
}

function isDoji(g: BarGeom): boolean {
  return g.range.gt("0") && g.body.dividedBy(g.range).lte(DOJI_BODY_RATIO);
}

function isSmallBody(g: BarGeom, avgBody: InstanceType<typeof FinDecimal>): boolean {
  if (g.range.lte("0")) return false;
  const ratio = g.body.dividedBy(g.range);
  return (avgBody.gt("0") && g.body.lte(avgBody.times(SMALL_BODY_RATIO))) || ratio.lte(SMALL_BODY_RANGE_CAP);
}

function isLongBody(g: BarGeom, avgBody: InstanceType<typeof FinDecimal>): boolean {
  if (g.range.lte("0") || avgBody.lte("0")) return false;
  return (
    g.body.gte(avgBody.times(LONG_BODY_MULT)) &&
    g.body.dividedBy(g.range).gte(MIN_LONG_BODY_RATIO)
  );
}

function isHammerShape(g: BarGeom, avgBody: InstanceType<typeof FinDecimal>): boolean {
  if (g.range.lte("0") || !isSmallBody(g, avgBody)) return false;
  const upperOk = g.upperShadow.lte(g.range.times(HAMMER_OPP_SHADOW_CAP));
  const lowerRatioOk = g.lowerShadow.gte(g.range.times(HAMMER_SHADOW_RATIO));
  const lowerBodyOk = g.body.gt("0")
    ? g.lowerShadow.gte(g.body.times(THREE))
    : lowerRatioOk;
  return upperOk && lowerRatioOk && lowerBodyOk;
}

function isShootingStarShape(g: BarGeom, avgBody: InstanceType<typeof FinDecimal>): boolean {
  if (g.range.lte("0") || !isSmallBody(g, avgBody)) return false;
  const lowerOk = g.lowerShadow.lte(g.range.times(HAMMER_OPP_SHADOW_CAP));
  const upperRatioOk = g.upperShadow.gte(g.range.times(HAMMER_SHADOW_RATIO));
  const upperBodyOk = g.body.gt("0")
    ? g.upperShadow.gte(g.body.times(THREE))
    : upperRatioOk;
  return lowerOk && upperRatioOk && upperBodyOk;
}

export const CANDLESTICK_PATTERNS_MANIFEST: PluginManifest = {
  id: PLUGIN_CANDLESTICK_PATTERNS_ID,
  version: "0.1.0",
  kind: "signal",
  displayName: "Nison Candlestick Patterns",
  description:
    "Steve Nison single, double, triple, and volume spinning-top patterns with prior-trend filtering, continuous 24/7 vs strict-gap modes, and non-repainting confirmations.",
  paramsSchema: {
    marketMode: {
      type: "enum",
      label: "Market Mode",
      description: "continuous_24x7 relaxes overnight gap requirements; strict_gap enforces traditional session gaps.",
      defaultValue: DEFAULT_MARKET_MODE,
      options: ["continuous_24x7", "strict_gap"],
    },
    requireTrend: {
      type: "boolean",
      label: "Require Prior Trend",
      description: "Filter out reversal signals appearing in sideways mid-ranges.",
      defaultValue: DEFAULT_REQUIRE_TREND,
    },
    emitCandidateSignals: {
      type: "boolean",
      label: "Show Candidate Signals",
      description: "Off by default; when enabled, emits unconfirmed candidate cues (hanging man, doji, harami, last engulfing).",
      defaultValue: DEFAULT_EMIT_CANDIDATE_SIGNALS,
    },
    emitPatternLevels: {
      type: "boolean",
      label: "Plot Invalidation Levels",
      description: "Keep up to 6 active unbroken pattern stop/invalidation lines on the price chart.",
      defaultValue: DEFAULT_EMIT_PATTERN_LEVELS,
    },
    enableSinglePatterns: {
      type: "boolean",
      label: "Single Candle Patterns",
      description: "Hammer, Hanging Man, Shooting Star, Gravestone Doji, High Wave, Doji.",
      defaultValue: DEFAULT_ENABLE_SINGLE,
    },
    enableDoublePatterns: {
      type: "boolean",
      label: "Double Candle Patterns",
      description: "Dark Cloud Cover, Piercing, Engulfing, Last Engulfing, Harami / Harami Cross.",
      defaultValue: DEFAULT_ENABLE_DOUBLE,
    },
    enableTriplePatterns: {
      type: "boolean",
      label: "Triple Candle Patterns",
      description: "Morning/Evening Star, Doji Star, Collapsing Doji Star, Abandoned Baby.",
      defaultValue: DEFAULT_ENABLE_TRIPLE,
    },
    enableVolumeSpinningTop: {
      type: "boolean",
      label: "Volume Spinning Tops",
      description: "Detect high-volume spinning tops for accumulation (low zone) and distribution (high zone).",
      defaultValue: DEFAULT_ENABLE_VOLUME_SPINNING,
    },
    enableGapOnlyPatterns: {
      type: "boolean",
      label: "Gap-Only Patterns",
      description: "Enable opening vs prior midpoint, Two Black Gapping, and Gapping Doji (recommended for stocks/futures).",
      defaultValue: DEFAULT_ENABLE_GAP_ONLY,
    },
    gapTolerancePct: {
      type: "decimal",
      label: "24/7 Open Gap Tolerance %",
      description: "Tolerance around previous close in continuous_24x7 mode for dark cloud, piercing, and engulfing.",
      defaultValue: DEFAULT_GAP_TOLERANCE_PCT,
      min: assertDecimalStr("0"),
      max: assertDecimalStr("2"),
    },
    trendEmaLength: {
      type: "integer",
      label: "Trend EMA Length",
      description: "EMA length used for prior-trend context filtering.",
      defaultValue: DEFAULT_TREND_EMA_LENGTH,
      min: 5,
      max: 100,
    },
    trendLookback: {
      type: "integer",
      label: "Trend Range Lookback",
      description: "Prior bars used to gauge upper/lower range positioning.",
      defaultValue: DEFAULT_TREND_LOOKBACK,
      min: 5,
      max: 50,
    },
    bodyLookback: {
      type: "integer",
      label: "Body Lookback Bars",
      description: "Prior closed bars used to compute average candle body size.",
      defaultValue: DEFAULT_BODY_LOOKBACK,
      min: 5,
      max: 100,
    },
    atrLength: {
      type: "integer",
      label: "ATR Length",
      description: "Lookback length for ATR range filtering (e.g. high-wave candles).",
      defaultValue: DEFAULT_ATR_LENGTH,
      min: 5,
      max: 50,
    },
    volumeLookback: {
      type: "integer",
      label: "Volume Lookback Bars",
      description: "Prior bars used to compute baseline average volume.",
      defaultValue: DEFAULT_VOLUME_LOOKBACK,
      min: 5,
      max: 100,
    },
    highVolumeMult: {
      type: "decimal",
      label: "High Volume Multiplier",
      description: "Minimum volume multiple for spinning-top accumulation/distribution detection.",
      defaultValue: DEFAULT_HIGH_VOLUME_MULT,
      min: assertDecimalStr("1.0"),
      max: assertDecimalStr("10"),
    },
  },
  signalsSchema: {
    spinning_top_accumulation: { label: "Spinning Top Accumulation", direction: "bullish", description: "High-volume spinning top at low zone." },
    spinning_top_distribution: { label: "Spinning Top Distribution", direction: "bearish", description: "High-volume spinning top at high zone." },
    hammer_bullish: { label: "Hammer", direction: "bullish", description: "Bullish hammer after downtrend." },
    hanging_man_candidate: { label: "Hanging Man (Candidate)", direction: "bearish", description: "Hanging man in uptrend awaiting lower close." },
    hanging_man_confirmed_bearish: { label: "Hanging Man (Confirmed)", direction: "bearish", description: "Hanging man confirmed by next closed bar below its body." },
    shooting_star_bearish: { label: "Shooting Star", direction: "bearish", description: "Bearish shooting star after uptrend." },
    gravestone_doji_bearish: { label: "Gravestone Doji", direction: "bearish", description: "High gravestone doji with long upper shadow." },
    high_wave_caution: { label: "High Wave / Long-Legged Doji", direction: "neutral", description: "Extreme upper/lower shadows indicating trend fatigue." },
    doji_caution: { label: "Doji Caution (Candidate)", direction: "neutral", description: "Doji after trend or long body awaiting confirmation." },
    dark_cloud_cover_bearish: { label: "Dark Cloud Cover", direction: "bearish", description: "Bearish dark cloud cover cutting below prior white midpoint." },
    piercing_bullish: { label: "Piercing Pattern", direction: "bullish", description: "Bullish piercing candle cutting above prior black midpoint." },
    bullish_engulfing: { label: "Bullish Engulfing", direction: "bullish", description: "White body engulfs prior black body in downtrend." },
    bearish_engulfing: { label: "Bearish Engulfing", direction: "bearish", description: "Black body engulfs prior white body in uptrend." },
    last_engulfing_bottom_candidate: { label: "Last Engulfing Bottom (Candidate)", direction: "bullish", description: "Long black engulfs small white in downtrend; awaits higher close." },
    last_engulfing_bottom_confirmed_bullish: { label: "Last Engulfing Bottom (Confirmed)", direction: "bullish", description: "Last engulfing bottom confirmed by next close above black body." },
    last_engulfing_top_candidate: { label: "Last Engulfing Top (Candidate)", direction: "bearish", description: "Long white engulfs small black in uptrend; awaits lower close." },
    last_engulfing_top_confirmed_bearish: { label: "Last Engulfing Top (Confirmed)", direction: "bearish", description: "Last engulfing top confirmed by next close below white close." },
    harami_bullish_candidate: { label: "Bullish Harami (Candidate)", direction: "neutral", description: "Transitional harami after downtrend." },
    harami_bearish_candidate: { label: "Bearish Harami (Candidate)", direction: "neutral", description: "Transitional harami after uptrend." },
    morning_star_bullish: { label: "Morning Star", direction: "bullish", description: "Three-candle morning star bottom reversal." },
    morning_doji_star_bullish: { label: "Morning Doji Star", direction: "bullish", description: "Morning star with middle doji." },
    abandoned_baby_bullish: { label: "Bullish Abandoned Baby", direction: "bullish", description: "Morning doji star with shadow gaps on both sides." },
    evening_star_bearish: { label: "Evening Star", direction: "bearish", description: "Three-candle evening star top reversal." },
    evening_doji_star_bearish: { label: "Evening Doji Star", direction: "bearish", description: "Evening star with middle doji." },
    collapsing_doji_star_bearish: { label: "Collapsing Doji Star", direction: "bearish", description: "Long white followed by downward gapping doji and downward gapping black." },
    opening_vs_prev_mid_bullish: { label: "Open Above Prior Black Midpoint", direction: "bullish", description: "Gap-mode open above prior black body midpoint." },
    opening_vs_prev_mid_bearish: { label: "Open Below Prior White Midpoint", direction: "bearish", description: "Gap-mode open below prior white body midpoint." },
    two_black_gapping_bearish: { label: "Two Black Gapping", direction: "bearish", description: "Downward gap followed by two black candles." },
    gapping_doji_candidate: { label: "Gapping Doji (Candidate)", direction: "neutral", description: "Gapping doji continuation cue awaiting confirmation." },
    gapping_doji_confirmed_bullish: { label: "Upward Gapping Doji (Confirmed)", direction: "bullish", description: "Upward gapping doji confirmed by higher close." },
    gapping_doji_confirmed_bearish: { label: "Downward Gapping Doji (Confirmed)", direction: "bearish", description: "Downward gapping doji confirmed by lower close." },
  },
  dataRequirements: {},
};

export const candlestickPatternsPlugin: TalariaPlugin<
  CandlestickPatternsParams,
  PluginComputedResult
> = {
  manifest: CANDLESTICK_PATTERNS_MANIFEST,

  validateParams(params: CandlestickPatternsParams = {}): void {
    resolveParams(params);
  },

  compute(
    ctx: PluginReadonlyContext,
    params: CandlestickPatternsParams = {},
  ): PluginComputedResult {
    const resolved = resolveParams(params);

    const bars = ctx.bars
      .filter((bar) => isBarVisibleInContext(bar, ctx))
      .slice()
      .sort((a, b) => a.tsEvent - b.tsEvent);

    if (bars.length < MIN_WARMUP + 1) {
      return { overlays: [], signals: [] };
    }

    const geoms = bars.map(buildGeom);
    const bodies = geoms.map((g) => g.body);
    const volumes = geoms.map((g) => g.vol);
    const trs = computeTrueRanges(geoms);
    const emas = computeEma(geoms, resolved.trendEmaLength);

    const signals: PluginSignalEmission[] = [];
    const levels: ActiveLevel[] = [];

    let pendingHanging: { readonly bodyBottom: InstanceType<typeof FinDecimal>; readonly highStr: DecimalStr; readonly trend: "uptrend" } | null = null;
    let pendingLastBottom: { readonly bodyTop: InstanceType<typeof FinDecimal>; readonly invLow: DecimalStr } | null = null;
    let pendingLastTop: { readonly whiteClose: InstanceType<typeof FinDecimal>; readonly invHigh: DecimalStr } | null = null;
    let pendingGapDoji: { readonly dir: "up" | "down"; readonly high: InstanceType<typeof FinDecimal>; readonly low: InstanceType<typeof FinDecimal> } | null = null;

    const pushLevel = (
      key: string,
      title: string,
      price: DecimalStr,
      startTs: number,
      side: "support" | "resistance",
    ) => {
      if (!resolved.emitPatternLevels) return;
      levels.push({ key, title, price, startTs, side, broken: false });
    };

    for (let i = 0; i < geoms.length; i += 1) {
      const g = geoms[i]!;

      // Invalidate previously emitted levels on closed-bar breach
      for (const lv of levels) {
        if (lv.broken) continue;
        if (lv.side === "support" && cmpDec(g.closeStr, lv.price) < 0) {
          lv.broken = true;
        } else if (lv.side === "resistance" && cmpDec(g.closeStr, lv.price) > 0) {
          lv.broken = true;
        }
      }

      // Check next-bar confirmations from bar i - 1
      if (pendingHanging !== null) {
        if (g.c.lt(pendingHanging.bodyBottom)) {
          signals.push({
            signalName: "hanging_man_confirmed_bearish",
            tsEvent: g.tsEvent,
            price: g.closeStr,
            direction: "bearish",
            metadata: {
              patternFamily: "single_candle",
              confirmationState: "confirmed",
              invalidationPrice: pendingHanging.highStr,
              trendContext: pendingHanging.trend,
            },
          });
          pushLevel(
            `candle-hm:${ctx.instrument.instrumentId}:${g.tsEvent}`,
            "Hanging Man Stop",
            pendingHanging.highStr,
            g.tsEvent,
            "resistance",
          );
        }
        pendingHanging = null;
      }

      if (pendingLastBottom !== null) {
        if (g.c.gt(pendingLastBottom.bodyTop)) {
          signals.push({
            signalName: "last_engulfing_bottom_confirmed_bullish",
            tsEvent: g.tsEvent,
            price: g.closeStr,
            direction: "bullish",
            metadata: {
              patternFamily: "double_candle",
              confirmationState: "confirmed",
              invalidationPrice: pendingLastBottom.invLow,
              trendContext: "downtrend",
            },
          });
          pushLevel(
            `candle-leb:${ctx.instrument.instrumentId}:${g.tsEvent}`,
            "Last Engulfing Bottom Stop",
            pendingLastBottom.invLow,
            g.tsEvent,
            "support",
          );
        }
        pendingLastBottom = null;
      }

      if (pendingLastTop !== null) {
        if (g.c.lt(pendingLastTop.whiteClose)) {
          signals.push({
            signalName: "last_engulfing_top_confirmed_bearish",
            tsEvent: g.tsEvent,
            price: g.closeStr,
            direction: "bearish",
            metadata: {
              patternFamily: "double_candle",
              confirmationState: "confirmed",
              invalidationPrice: pendingLastTop.invHigh,
              trendContext: "uptrend",
            },
          });
          pushLevel(
            `candle-let:${ctx.instrument.instrumentId}:${g.tsEvent}`,
            "Last Engulfing Top Stop",
            pendingLastTop.invHigh,
            g.tsEvent,
            "resistance",
          );
        }
        pendingLastTop = null;
      }

      if (pendingGapDoji !== null) {
        if (pendingGapDoji.dir === "up" && g.c.gt(pendingGapDoji.high)) {
          signals.push({
            signalName: "gapping_doji_confirmed_bullish",
            tsEvent: g.tsEvent,
            price: g.closeStr,
            direction: "bullish",
            metadata: {
              patternFamily: "gap",
              confirmationState: "confirmed",
              invalidationPrice: formatDec(pendingGapDoji.low),
              trendContext: "uptrend",
            },
          });
        } else if (pendingGapDoji.dir === "down" && g.c.lt(pendingGapDoji.low)) {
          signals.push({
            signalName: "gapping_doji_confirmed_bearish",
            tsEvent: g.tsEvent,
            price: g.closeStr,
            direction: "bearish",
            metadata: {
              patternFamily: "gap",
              confirmationState: "confirmed",
              invalidationPrice: formatDec(pendingGapDoji.high),
              trendContext: "downtrend",
            },
          });
        }
        pendingGapDoji = null;
      }

      const avgBody = priorMean(bodies, i, resolved.bodyLookback);
      const atrVal = priorMean(trs, i, resolved.atrLength);
      const avgVol = priorMean(volumes, i, resolved.volumeLookback);
      if (avgBody === null || atrVal === null) {
        continue;
      }

      const priorCtx = computePriorContext(
        geoms,
        emas,
        i,
        resolved.trendEmaLength,
        resolved.trendLookback,
      );
      const upOk = !resolved.requireTrend || priorCtx.trend === "uptrend";
      const downOk = !resolved.requireTrend || priorCtx.trend === "downtrend";
      const dojiCur = isDoji(g);

      // A. Volume Spinning Tops
      if (
        resolved.enableVolumeSpinningTop &&
        avgVol !== null &&
        avgVol.gt("0") &&
        isSmallBody(g, avgBody) &&
        !dojiCur &&
        g.vol.gte(avgVol.times(resolved.highVolumeMult))
      ) {
        if (priorCtx.trend === "downtrend" || priorCtx.pos.lte(POS_LOW)) {
          signals.push({
            signalName: "spinning_top_accumulation",
            tsEvent: g.tsEvent,
            price: g.closeStr,
            direction: "bullish",
            metadata: {
              patternFamily: "spinning_top",
              confirmationState: "confirmed",
              invalidationPrice: g.lowStr,
              trendContext: priorCtx.trend,
            },
          });
        } else if (priorCtx.trend === "uptrend" || priorCtx.pos.gte(POS_HIGH)) {
          signals.push({
            signalName: "spinning_top_distribution",
            tsEvent: g.tsEvent,
            price: g.closeStr,
            direction: "bearish",
            metadata: {
              patternFamily: "spinning_top",
              confirmationState: "confirmed",
              invalidationPrice: g.highStr,
              trendContext: priorCtx.trend,
            },
          });
        }
      }

      // B. Single Candle Patterns
      if (resolved.enableSinglePatterns) {
        if (downOk && isHammerShape(g, avgBody)) {
          signals.push({
            signalName: "hammer_bullish",
            tsEvent: g.tsEvent,
            price: g.closeStr,
            direction: "bullish",
            metadata: {
              patternFamily: "single_candle",
              confirmationState: "confirmed",
              invalidationPrice: g.lowStr,
              trendContext: priorCtx.trend,
            },
          });
          pushLevel(
            `candle-hammer:${ctx.instrument.instrumentId}:${g.tsEvent}`,
            "Hammer Stop",
            g.lowStr,
            g.tsEvent,
            "support",
          );
        }

        if (upOk && isHammerShape(g, avgBody)) {
          pendingHanging = {
            bodyBottom: g.bodyBottom,
            highStr: g.highStr,
            trend: "uptrend",
          };
          if (resolved.emitCandidateSignals) {
            signals.push({
              signalName: "hanging_man_candidate",
              tsEvent: g.tsEvent,
              price: g.closeStr,
              direction: "bearish",
              metadata: {
                patternFamily: "single_candle",
                confirmationState: "candidate",
                invalidationPrice: g.highStr,
                trendContext: priorCtx.trend,
              },
            });
          }
        }

        if (upOk && dojiCur && g.lowerShadow.lte(g.range.times(HAMMER_OPP_SHADOW_CAP)) && g.upperShadow.gte(g.range.times(HAMMER_SHADOW_RATIO))) {
          signals.push({
            signalName: "gravestone_doji_bearish",
            tsEvent: g.tsEvent,
            price: g.closeStr,
            direction: "bearish",
            metadata: {
              patternFamily: "single_candle",
              confirmationState: "confirmed",
              invalidationPrice: g.highStr,
              trendContext: priorCtx.trend,
            },
          });
          pushLevel(
            `candle-gravestone:${ctx.instrument.instrumentId}:${g.tsEvent}`,
            "Gravestone Doji Stop",
            g.highStr,
            g.tsEvent,
            "resistance",
          );
        } else if (upOk && isShootingStarShape(g, avgBody)) {
          signals.push({
            signalName: "shooting_star_bearish",
            tsEvent: g.tsEvent,
            price: g.closeStr,
            direction: "bearish",
            metadata: {
              patternFamily: "single_candle",
              confirmationState: "confirmed",
              invalidationPrice: g.highStr,
              trendContext: priorCtx.trend,
            },
          });
          pushLevel(
            `candle-star:${ctx.instrument.instrumentId}:${g.tsEvent}`,
            "Shooting Star Stop",
            g.highStr,
            g.tsEvent,
            "resistance",
          );
        }

        if (
          (upOk || downOk) &&
          atrVal.gt("0") &&
          g.range.gte(atrVal.times(HIGH_WAVE_ATR_MULT)) &&
          g.body.dividedBy(g.range).lte(HIGH_WAVE_BODY_CAP) &&
          g.upperShadow.gte(g.range.times(HIGH_WAVE_SHADOW_MIN)) &&
          g.lowerShadow.gte(g.range.times(HIGH_WAVE_SHADOW_MIN))
        ) {
          signals.push({
            signalName: "high_wave_caution",
            tsEvent: g.tsEvent,
            price: g.closeStr,
            direction: "neutral",
            metadata: {
              patternFamily: "single_candle",
              confirmationState: "confirmed",
              invalidationPrice: priorCtx.trend === "uptrend" ? g.highStr : g.lowStr,
              trendContext: priorCtx.trend,
            },
          });
        } else if (
          resolved.emitCandidateSignals &&
          dojiCur &&
          (priorCtx.trend !== "neutral" || (i > 0 && isLongBody(geoms[i - 1]!, avgBody)))
        ) {
          signals.push({
            signalName: "doji_caution",
            tsEvent: g.tsEvent,
            price: g.closeStr,
            direction: "neutral",
            metadata: {
              patternFamily: "single_candle",
              confirmationState: "candidate",
              invalidationPrice: g.highStr,
              trendContext: priorCtx.trend,
            },
          });
        }
      }

      // C. Double Candle Patterns
      if (resolved.enableDoublePatterns && i >= 1) {
        const prev = geoms[i - 1]!;
        const tol = prev.c.times(resolved.gapToleranceRatio);
        const strictGap = resolved.marketMode === "strict_gap";
        const prevTrendCtx = computePriorContext(
          geoms,
          emas,
          i - 1,
          resolved.trendEmaLength,
          resolved.trendLookback,
        );
        const prevUpOk = !resolved.requireTrend || prevTrendCtx.trend === "uptrend";
        const prevDownOk = !resolved.requireTrend || prevTrendCtx.trend === "downtrend";

        // Dark Cloud Cover
        const dccOpenOk = strictGap ? g.o.gt(prev.h) : g.o.gte(prev.c.minus(tol));
        if (
          prevUpOk &&
          prev.isWhite &&
          isLongBody(prev, avgBody) &&
          g.isBlack &&
          dccOpenOk &&
          g.c.lte(prev.bodyMid) &&
          g.c.gt(prev.o)
        ) {
          const maxHigh = formatDec(Decimal.max(prev.h, g.h));
          signals.push({
            signalName: "dark_cloud_cover_bearish",
            tsEvent: g.tsEvent,
            price: g.closeStr,
            direction: "bearish",
            metadata: {
              patternFamily: "double_candle",
              confirmationState: "confirmed",
              invalidationPrice: maxHigh,
              trendContext: prevTrendCtx.trend,
            },
          });
          pushLevel(
            `candle-dcc:${ctx.instrument.instrumentId}:${g.tsEvent}`,
            "Dark Cloud Stop",
            maxHigh,
            g.tsEvent,
            "resistance",
          );
        }

        // Piercing Pattern
        const pierceOpenOk = strictGap ? g.o.lt(prev.l) : g.o.lte(prev.c.plus(tol));
        if (
          prevDownOk &&
          prev.isBlack &&
          isLongBody(prev, avgBody) &&
          g.isWhite &&
          pierceOpenOk &&
          g.c.gte(prev.bodyMid) &&
          g.c.lt(prev.o)
        ) {
          const minLow = formatDec(Decimal.min(prev.l, g.l));
          signals.push({
            signalName: "piercing_bullish",
            tsEvent: g.tsEvent,
            price: g.closeStr,
            direction: "bullish",
            metadata: {
              patternFamily: "double_candle",
              confirmationState: "confirmed",
              invalidationPrice: minLow,
              trendContext: prevTrendCtx.trend,
            },
          });
          pushLevel(
            `candle-pierce:${ctx.instrument.instrumentId}:${g.tsEvent}`,
            "Piercing Stop",
            minLow,
            g.tsEvent,
            "support",
          );
        }

        // Bullish Engulfing
        const bullEngulfOpenOk = strictGap ? g.o.lt(prev.bodyBottom) : g.o.lte(prev.bodyBottom.plus(tol));
        if (
          prevDownOk &&
          prev.isBlack &&
          g.isWhite &&
          bullEngulfOpenOk &&
          g.c.gt(prev.bodyTop)
        ) {
          const minLow = formatDec(Decimal.min(prev.l, g.l));
          const sidewaysRisk = prev.body.gt("0") && g.body.lt(prev.body.times(ENGULF_SIDEWAYS_RATIO));
          const extraNote = isDoji(prev)
            ? "after_doji"
            : sidewaysRisk
            ? "sideways_risk"
            : undefined;
          signals.push({
            signalName: "bullish_engulfing",
            tsEvent: g.tsEvent,
            price: g.closeStr,
            direction: "bullish",
            metadata: {
              patternFamily: "double_candle",
              confirmationState: "confirmed",
              invalidationPrice: minLow,
              trendContext: prevTrendCtx.trend,
              ...(extraNote ? { extraNote } : {}),
            },
          });
          pushLevel(
            `candle-be:${ctx.instrument.instrumentId}:${g.tsEvent}`,
            "Bullish Engulfing Stop",
            minLow,
            g.tsEvent,
            "support",
          );
        }

        // Bearish Engulfing
        const bearEngulfOpenOk = strictGap ? g.o.gt(prev.bodyTop) : g.o.gte(prev.bodyTop.minus(tol));
        if (
          prevUpOk &&
          prev.isWhite &&
          g.isBlack &&
          bearEngulfOpenOk &&
          g.c.lt(prev.bodyBottom)
        ) {
          const maxHigh = formatDec(Decimal.max(prev.h, g.h));
          const sidewaysRisk = prev.body.gt("0") && g.body.lt(prev.body.times(ENGULF_SIDEWAYS_RATIO));
          const extraNote = isDoji(prev)
            ? "after_doji"
            : sidewaysRisk
            ? "sideways_risk"
            : undefined;
          signals.push({
            signalName: "bearish_engulfing",
            tsEvent: g.tsEvent,
            price: g.closeStr,
            direction: "bearish",
            metadata: {
              patternFamily: "double_candle",
              confirmationState: "confirmed",
              invalidationPrice: maxHigh,
              trendContext: prevTrendCtx.trend,
              ...(extraNote ? { extraNote } : {}),
            },
          });
          pushLevel(
            `candle-se:${ctx.instrument.instrumentId}:${g.tsEvent}`,
            "Bearish Engulfing Stop",
            maxHigh,
            g.tsEvent,
            "resistance",
          );
        }

        // Last Engulfing Bottom (downtrend: small white engulfed by long black)
        if (
          prevDownOk &&
          prev.isWhite &&
          isSmallBody(prev, avgBody) &&
          g.isBlack &&
          isLongBody(g, avgBody) &&
          g.bodyTop.gte(prev.bodyTop.minus(tol)) &&
          g.bodyBottom.lt(prev.bodyBottom)
        ) {
          const minLow = formatDec(Decimal.min(prev.l, g.l));
          pendingLastBottom = { bodyTop: g.bodyTop, invLow: minLow };
          if (resolved.emitCandidateSignals) {
            signals.push({
              signalName: "last_engulfing_bottom_candidate",
              tsEvent: g.tsEvent,
              price: g.closeStr,
              direction: "bullish",
              metadata: {
                patternFamily: "double_candle",
                confirmationState: "candidate",
                invalidationPrice: minLow,
                trendContext: prevTrendCtx.trend,
              },
            });
          }
        }

        // Last Engulfing Top (uptrend: small black engulfed by long white)
        if (
          prevUpOk &&
          prev.isBlack &&
          isSmallBody(prev, avgBody) &&
          g.isWhite &&
          isLongBody(g, avgBody) &&
          g.bodyTop.gt(prev.bodyTop) &&
          g.bodyBottom.lte(prev.bodyBottom.plus(tol))
        ) {
          const maxHigh = formatDec(Decimal.max(prev.h, g.h));
          pendingLastTop = { whiteClose: g.c, invHigh: maxHigh };
          if (resolved.emitCandidateSignals) {
            signals.push({
              signalName: "last_engulfing_top_candidate",
              tsEvent: g.tsEvent,
              price: g.closeStr,
              direction: "bearish",
              metadata: {
                patternFamily: "double_candle",
                confirmationState: "candidate",
                invalidationPrice: maxHigh,
                trendContext: prevTrendCtx.trend,
              },
            });
          }
        }

        // Harami / Harami Cross (candidate transition state)
        if (
          resolved.emitCandidateSignals &&
          isLongBody(prev, avgBody) &&
          (isSmallBody(g, avgBody) || dojiCur) &&
          g.bodyTop.lt(prev.bodyTop) &&
          g.bodyBottom.gt(prev.bodyBottom)
        ) {
          const relPos = prev.body.gt("0")
            ? g.bodyMid.minus(prev.bodyBottom).dividedBy(prev.body)
            : POS_MID;
          const posNote = relPos.gte(POS_HIGH)
            ? "harami_high"
            : relPos.lte(POS_LOW)
            ? "harami_low"
            : "harami_mid";
          if (prevDownOk && prev.isBlack) {
            signals.push({
              signalName: "harami_bullish_candidate",
              tsEvent: g.tsEvent,
              price: g.closeStr,
              direction: "neutral",
              metadata: {
                patternFamily: "double_candle",
                confirmationState: "candidate",
                invalidationPrice: prev.lowStr,
                trendContext: prevTrendCtx.trend,
                is_harami_cross: dojiCur,
                extraNote: posNote,
              },
            });
          } else if (prevUpOk && prev.isWhite) {
            signals.push({
              signalName: "harami_bearish_candidate",
              tsEvent: g.tsEvent,
              price: g.closeStr,
              direction: "neutral",
              metadata: {
                patternFamily: "double_candle",
                confirmationState: "candidate",
                invalidationPrice: prev.highStr,
                trendContext: prevTrendCtx.trend,
                is_harami_cross: dojiCur,
                extraNote: posNote,
              },
            });
          }
        }
      }

      // D. Triple Candle Patterns (Morning/Evening Star, Doji Star, Collapsing Doji Star, Abandoned Baby)
      if (resolved.enableTriplePatterns && i >= 2) {
        const b0 = geoms[i - 2]!;
        const b1 = geoms[i - 1]!;
        const b2 = geoms[i]!;
        const strictGap = resolved.marketMode === "strict_gap";
        const b0TrendCtx = computePriorContext(
          geoms,
          emas,
          i - 2,
          resolved.trendEmaLength,
          resolved.trendLookback,
        );
        const b0UpOk = !resolved.requireTrend || b0TrendCtx.trend === "uptrend";
        const b0DownOk = !resolved.requireTrend || b0TrendCtx.trend === "downtrend";
        const b1Doji = isDoji(b1);
        const b1Small = isSmallBody(b1, avgBody) || b1Doji;

        // Morning Star family
        const mGapOk = !strictGap || b1.bodyTop.lt(b0.bodyBottom);
        if (
          b0DownOk &&
          b0.isBlack &&
          isLongBody(b0, avgBody) &&
          b1Small &&
          mGapOk &&
          b2.isWhite &&
          b2.c.gte(b0.bodyMid)
        ) {
          const minLow = formatDec(Decimal.min(b0.l, b1.l, b2.l));
          const shadowGapBoth = b1.h.lt(b0.l) && b1.h.lt(b2.l);
          const signalName =
            b1Doji && shadowGapBoth
              ? "abandoned_baby_bullish"
              : b1Doji
              ? "morning_doji_star_bullish"
              : "morning_star_bullish";
          signals.push({
            signalName,
            tsEvent: g.tsEvent,
            price: g.closeStr,
            direction: "bullish",
            metadata: {
              patternFamily: "triple_candle",
              confirmationState: "confirmed",
              invalidationPrice: minLow,
              trendContext: b0TrendCtx.trend,
            },
          });
          pushLevel(
            `candle-mstar:${ctx.instrument.instrumentId}:${g.tsEvent}`,
            "Morning Star Stop",
            minLow,
            g.tsEvent,
            "support",
          );
        }

        // Evening Star / Collapsing Doji Star family
        const eGapOk = !strictGap || b1.bodyBottom.gt(b0.bodyTop);
        const collapsingDown =
          b0UpOk &&
          b0.isWhite &&
          isLongBody(b0, avgBody) &&
          b1Doji &&
          b1.h.lt(b0.l) &&
          b2.isBlack &&
          b2.h.lt(b1.l);
        if (collapsingDown) {
          const maxHigh = formatDec(Decimal.max(b0.h, b1.h, b2.h));
          signals.push({
            signalName: "collapsing_doji_star_bearish",
            tsEvent: g.tsEvent,
            price: g.closeStr,
            direction: "bearish",
            metadata: {
              patternFamily: "triple_candle",
              confirmationState: "confirmed",
              invalidationPrice: maxHigh,
              trendContext: b0TrendCtx.trend,
            },
          });
          pushLevel(
            `candle-cstar:${ctx.instrument.instrumentId}:${g.tsEvent}`,
            "Collapsing Doji Stop",
            maxHigh,
            g.tsEvent,
            "resistance",
          );
        } else if (
          b0UpOk &&
          b0.isWhite &&
          isLongBody(b0, avgBody) &&
          b1Small &&
          eGapOk &&
          b2.isBlack &&
          b2.c.lte(b0.bodyMid)
        ) {
          const maxHigh = formatDec(Decimal.max(b0.h, b1.h, b2.h));
          const signalName = b1Doji ? "evening_doji_star_bearish" : "evening_star_bearish";
          signals.push({
            signalName,
            tsEvent: g.tsEvent,
            price: g.closeStr,
            direction: "bearish",
            metadata: {
              patternFamily: "triple_candle",
              confirmationState: "confirmed",
              invalidationPrice: maxHigh,
              trendContext: b0TrendCtx.trend,
            },
          });
          pushLevel(
            `candle-estar:${ctx.instrument.instrumentId}:${g.tsEvent}`,
            "Evening Star Stop",
            maxHigh,
            g.tsEvent,
            "resistance",
          );
        }
      }

      // E. Optional Gap-Only Patterns
      if (resolved.enableGapOnlyPatterns && i >= 1) {
        const prev = geoms[i - 1]!;
        if (prev.isWhite && isLongBody(prev, avgBody) && g.o.lt(prev.bodyMid)) {
          signals.push({
            signalName: "opening_vs_prev_mid_bearish",
            tsEvent: g.tsEvent,
            price: g.closeStr,
            direction: "bearish",
            metadata: {
              patternFamily: "gap",
              confirmationState: "candidate",
              invalidationPrice: prev.highStr,
              trendContext: priorCtx.trend,
            },
          });
        } else if (prev.isBlack && isLongBody(prev, avgBody) && g.o.gt(prev.bodyMid)) {
          signals.push({
            signalName: "opening_vs_prev_mid_bullish",
            tsEvent: g.tsEvent,
            price: g.closeStr,
            direction: "bullish",
            metadata: {
              patternFamily: "gap",
              confirmationState: "candidate",
              invalidationPrice: prev.lowStr,
              trendContext: priorCtx.trend,
            },
          });
        }

        if (dojiCur && g.l.gt(prev.h)) {
          pendingGapDoji = { dir: "up", high: g.h, low: g.l };
          if (resolved.emitCandidateSignals) {
            signals.push({
              signalName: "gapping_doji_candidate",
              tsEvent: g.tsEvent,
              price: g.closeStr,
              direction: "neutral",
              metadata: {
                patternFamily: "gap",
                confirmationState: "candidate",
                invalidationPrice: prev.highStr,
                trendContext: "uptrend",
              },
            });
          }
        } else if (dojiCur && g.h.lt(prev.l)) {
          pendingGapDoji = { dir: "down", high: g.h, low: g.l };
          if (resolved.emitCandidateSignals) {
            signals.push({
              signalName: "gapping_doji_candidate",
              tsEvent: g.tsEvent,
              price: g.closeStr,
              direction: "neutral",
              metadata: {
                patternFamily: "gap",
                confirmationState: "candidate",
                invalidationPrice: prev.lowStr,
                trendContext: "downtrend",
              },
            });
          }
        }

        if (i >= 2) {
          const b0 = geoms[i - 2]!;
          const b1 = geoms[i - 1]!;
          if (b1.h.lt(b0.l) && b1.isBlack && g.isBlack) {
            signals.push({
              signalName: "two_black_gapping_bearish",
              tsEvent: g.tsEvent,
              price: g.closeStr,
              direction: "bearish",
              metadata: {
                patternFamily: "gap",
                confirmationState: "confirmed",
                invalidationPrice: b0.lowStr,
                trendContext: "downtrend",
              },
            });
          }
        }
      }
    }

    const activeLevels = resolved.emitPatternLevels
      ? levels.filter((lv) => !lv.broken).slice(-MAX_PATTERN_LEVELS)
      : [];

    const overlays: ChartOverlayPrimitive[] = activeLevels.map((lv) => ({
      key: lv.key,
      kind: "key_level",
      title: `${lv.title} (${lv.price})`,
      timeframe: ctx.timeframe,
      geometry: {
        kind: "key_level",
        price: lv.price,
        startTs: lv.startTs,
      },
    }));

    return { overlays, signals };
  },

  describeChartOverlays(output: PluginComputedResult): readonly ChartOverlayPrimitive[] {
    return output.overlays ?? [];
  },
};

export const plugin = candlestickPatternsPlugin;
