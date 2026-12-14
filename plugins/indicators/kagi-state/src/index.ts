import { Decimal } from "decimal.js";
import { assertDecimalStr, type BarRecord, type DecimalStr } from "@talaria/types";
import type {
  ChartOverlayPrimitive,
  PluginComputedResult,
  PluginManifest,
  PluginReadonlyContext,
  PluginSeriesPoint,
  PluginSignalEmission,
  TalariaPlugin,
} from "@talaria/plugin-sdk";

export const PLUGIN_KAGI_STATE_ID = "indicator.kagi-state" as const;

export type KagiReversalMode = "percent" | "atr" | "fixed";

export interface KagiStateParams {
  readonly reversalMode?: KagiReversalMode;
  readonly reversalPct?: DecimalStr;
  readonly atrLength?: number;
  readonly atrMult?: DecimalStr;
  readonly reversalFixed?: DecimalStr;
  readonly breakoutLevel?: number;
  readonly extremePivotCount?: number;
}

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

const TWO = new FinDecimal("2");
const HUNDRED = new FinDecimal("100");
const FALLBACK_PCT = new FinDecimal("0.03");

const DEFAULT_REVERSAL_MODE: KagiReversalMode = "percent";
const DEFAULT_REVERSAL_PCT = assertDecimalStr("3.0");
const DEFAULT_ATR_LENGTH = 14;
const DEFAULT_ATR_MULT = assertDecimalStr("1.5");
const DEFAULT_REVERSAL_FIXED = assertDecimalStr("100");
const DEFAULT_BREAKOUT_LEVEL = 1;
const DEFAULT_EXTREME_PIVOT_COUNT = 9;

interface ResolvedKagiParams {
  readonly reversalMode: KagiReversalMode;
  readonly reversalPct: InstanceType<typeof FinDecimal>;
  readonly atrLength: number;
  readonly atrMult: InstanceType<typeof FinDecimal>;
  readonly reversalFixed: InstanceType<typeof FinDecimal>;
  readonly breakoutLevel: number;
  readonly extremePivotCount: number;
}

interface KagiPivot {
  readonly kind: "shoulder" | "waist";
  readonly price: InstanceType<typeof FinDecimal>;
  readonly tsEvent: number;
}

interface KagiSegment {
  readonly dir: "up" | "down";
  readonly startPrice: InstanceType<typeof FinDecimal>;
  readonly endPrice: InstanceType<typeof FinDecimal>;
  readonly thickness: "yang" | "yin";
  readonly tsEvent: number;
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

function resolveParams(params: KagiStateParams = {}): ResolvedKagiParams {
  const reversalMode = params.reversalMode ?? DEFAULT_REVERSAL_MODE;
  if (reversalMode !== "percent" && reversalMode !== "atr" && reversalMode !== "fixed") {
    throw new RangeError(
      `reversalMode must be percent, atr, or fixed, got: ${String(reversalMode)}`,
    );
  }
  const atrLength = params.atrLength ?? DEFAULT_ATR_LENGTH;
  if (!Number.isInteger(atrLength) || atrLength < 5 || atrLength > 50) {
    throw new RangeError(`atrLength must be an integer between 5 and 50, got: ${atrLength}`);
  }
  const breakoutLevel = params.breakoutLevel ?? DEFAULT_BREAKOUT_LEVEL;
  if (!Number.isInteger(breakoutLevel) || breakoutLevel < 1 || breakoutLevel > 3) {
    throw new RangeError(`breakoutLevel must be an integer between 1 and 3, got: ${breakoutLevel}`);
  }
  const extremePivotCount = params.extremePivotCount ?? DEFAULT_EXTREME_PIVOT_COUNT;
  if (!Number.isInteger(extremePivotCount) || extremePivotCount < 5 || extremePivotCount > 15) {
    throw new RangeError(
      `extremePivotCount must be an integer between 5 and 15, got: ${extremePivotCount}`,
    );
  }

  const reversalPct = validateDec(
    "reversalPct",
    params.reversalPct ?? DEFAULT_REVERSAL_PCT,
    "0.1",
    "30",
  );
  const atrMult = validateDec("atrMult", params.atrMult ?? DEFAULT_ATR_MULT, "0.3", "5");
  const fixedStr = assertDecimalStr(params.reversalFixed ?? DEFAULT_REVERSAL_FIXED);
  const reversalFixed = new FinDecimal(fixedStr);
  if (reversalFixed.lte("0")) {
    throw new RangeError(`reversalFixed must be > 0, got: ${fixedStr}`);
  }

  return {
    reversalMode,
    reversalPct,
    atrLength,
    atrMult,
    reversalFixed,
    breakoutLevel,
    extremePivotCount,
  };
}

function formatDec(val: InstanceType<typeof FinDecimal>): DecimalStr {
  return assertDecimalStr(val.isZero() ? "0" : val.toFixed());
}

function computeTrueRanges(bars: readonly BarRecord[]): readonly InstanceType<typeof FinDecimal>[] {
  const trs: InstanceType<typeof FinDecimal>[] = [];
  for (let i = 0; i < bars.length; i += 1) {
    const cur = bars[i]!;
    const h = new FinDecimal(assertDecimalStr(cur.high));
    const l = new FinDecimal(assertDecimalStr(cur.low));
    const hl = h.minus(l);
    if (i === 0) {
      trs.push(hl);
    } else {
      const prevClose = new FinDecimal(assertDecimalStr(bars[i - 1]!.close));
      trs.push(Decimal.max(hl, h.minus(prevClose).abs(), l.minus(prevClose).abs()));
    }
  }
  return trs;
}

function priorAtr(
  trs: readonly InstanceType<typeof FinDecimal>[],
  index: number,
  atrLength: number,
): InstanceType<typeof FinDecimal> {
  if (index <= 0) {
    return trs[0] ?? new FinDecimal("0");
  }
  const start = Math.max(0, index - atrLength);
  const count = index - start;
  let sum = new FinDecimal("0");
  for (let k = start; k < index; k += 1) {
    sum = sum.plus(trs[k]!);
  }
  return sum.dividedBy(String(count));
}

function resolveReversalAmount(
  resolved: ResolvedKagiParams,
  refPrice: InstanceType<typeof FinDecimal>,
  atrVal: InstanceType<typeof FinDecimal>,
): InstanceType<typeof FinDecimal> {
  if (resolved.reversalMode === "fixed") {
    return resolved.reversalFixed;
  }
  if (resolved.reversalMode === "atr") {
    if (atrVal.gt("0")) {
      return atrVal.times(resolved.atrMult);
    }
    const fallback = refPrice.times(FALLBACK_PCT);
    return fallback.gt("0") ? fallback : new FinDecimal("1");
  }
  const pctAmt = refPrice.times(resolved.reversalPct).dividedBy(HUNDRED);
  return pctAmt.gt("0") ? pctAmt : new FinDecimal("1");
}

function computePriorLongMidpointFromSum(
  segments: readonly KagiSegment[],
  totalLen: InstanceType<typeof FinDecimal>,
): { readonly price: InstanceType<typeof FinDecimal>; readonly tsEvent: number } | null {
  if (segments.length === 0) {
    return null;
  }
  const avgLen = totalLen.dividedBy(String(segments.length));
  for (let k = segments.length - 1; k >= 0; k -= 1) {
    const seg = segments[k]!;
    const segLen = seg.endPrice.minus(seg.startPrice).abs();
    if (segLen.gte(avgLen) && segLen.gt("0")) {
      return {
        price: seg.startPrice.plus(seg.endPrice).dividedBy(TWO),
        tsEvent: seg.tsEvent,
      };
    }
  }
  return null;
}

function computeYangYinRatio(segments: readonly KagiSegment[]): DecimalStr {
  const recent = segments.slice(-6);
  let yangLen = new FinDecimal("0");
  let yinLen = new FinDecimal("0");
  for (const seg of recent) {
    const len = seg.endPrice.minus(seg.startPrice).abs();
    if (seg.thickness === "yang") {
      yangLen = yangLen.plus(len);
    } else {
      yinLen = yinLen.plus(len);
    }
  }
  if (yinLen.lte("0")) {
    return assertDecimalStr(yangLen.gt("0") ? "2" : "1");
  }
  return formatDec(yangLen.dividedBy(yinLen));
}

function detectDoubleWindowBottom(pivots: readonly KagiPivot[]): boolean {
  // Nison Ch.8 Double Window Bottom: W1 -> S_left -> [inner basin: W_low, S1, ...] -> S_right -> W2
  // where W1 > maxInnerShoulder and W2 > maxInnerShoulder (and inner waists stay below W1 and W2).
  const n = pivots.length;
  if (n < 5) return false;
  const w2 = pivots[n - 1]!;
  if (w2.kind !== "waist") return false;
  let maxInnerShoulder: InstanceType<typeof FinDecimal> | null = null;
  let minInnerWaist: InstanceType<typeof FinDecimal> | null = null;
  for (let i = n - 5; i >= 0; i -= 1) {
    const innerNew = pivots[i + 2]!;
    if (innerNew.kind === "shoulder") {
      maxInnerShoulder =
        maxInnerShoulder === null || innerNew.price.gt(maxInnerShoulder)
          ? innerNew.price
          : maxInnerShoulder;
      if (!w2.price.gt(maxInnerShoulder)) {
        return false;
      }
    } else {
      minInnerWaist =
        minInnerWaist === null || innerNew.price.lt(minInnerWaist) ? innerNew.price : minInnerWaist;
    }
    const w1 = pivots[i]!;
    if (
      w1.kind === "waist" &&
      maxInnerShoulder !== null &&
      w1.price.gt(maxInnerShoulder) &&
      w2.price.gt(maxInnerShoulder) &&
      (minInnerWaist === null || (minInnerWaist.lt(w1.price) && minInnerWaist.lt(w2.price)))
    ) {
      return true;
    }
  }
  return false;
}

function detectDoubleWindowTop(pivots: readonly KagiPivot[]): boolean {
  // Nison Ch.8 Double Window Top: S1 -> W_left -> [inner top basin: S_high, W1, ...] -> W_right -> S2
  // where S1 < minInnerWaist and S2 < minInnerWaist (and inner shoulders stay above S1 and S2).
  const n = pivots.length;
  if (n < 5) return false;
  const s2 = pivots[n - 1]!;
  if (s2.kind !== "shoulder") return false;
  let minInnerWaist: InstanceType<typeof FinDecimal> | null = null;
  let maxInnerShoulder: InstanceType<typeof FinDecimal> | null = null;
  for (let i = n - 5; i >= 0; i -= 1) {
    const innerNew = pivots[i + 2]!;
    if (innerNew.kind === "waist") {
      minInnerWaist =
        minInnerWaist === null || innerNew.price.lt(minInnerWaist) ? innerNew.price : minInnerWaist;
      if (!s2.price.lt(minInnerWaist)) {
        return false;
      }
    } else {
      maxInnerShoulder =
        maxInnerShoulder === null || innerNew.price.gt(maxInnerShoulder)
          ? innerNew.price
          : maxInnerShoulder;
    }
    const s1 = pivots[i]!;
    if (
      s1.kind === "shoulder" &&
      minInnerWaist !== null &&
      s1.price.lt(minInnerWaist) &&
      s2.price.lt(minInnerWaist) &&
      (maxInnerShoulder === null || (maxInnerShoulder.gt(s1.price) && maxInnerShoulder.gt(s2.price)))
    ) {
      return true;
    }
  }
  return false;
}

export const KAGI_STATE_MANIFEST: PluginManifest = {
  id: PLUGIN_KAGI_STATE_ID,
  version: "0.1.0",
  kind: "indicator",
  displayName: "Kagi State",
  description:
    "Close-only Kagi state machine tracking thick Yang / thin Yin transitions, shoulders, waists, prior long-line midpoints, and double-window patterns.",
  paramsSchema: {
    reversalMode: {
      type: "enum",
      label: "Reversal Mode",
      description: "percent adapts to price scale; atr uses prior ATR; fixed uses absolute points.",
      defaultValue: DEFAULT_REVERSAL_MODE,
      options: ["percent", "atr", "fixed"],
    },
    reversalPct: {
      type: "decimal",
      label: "Reversal % (percent mode)",
      description: "Percentage reversal threshold when reversalMode is percent.",
      defaultValue: DEFAULT_REVERSAL_PCT,
      min: assertDecimalStr("0.1"),
      max: assertDecimalStr("30"),
    },
    atrLength: {
      type: "integer",
      label: "ATR Length (atr mode)",
      description: "Lookback length used for ATR when reversalMode is atr.",
      defaultValue: DEFAULT_ATR_LENGTH,
      min: 5,
      max: 50,
    },
    atrMult: {
      type: "decimal",
      label: "ATR Multiplier (atr mode)",
      description: "ATR multiplier when reversalMode is atr.",
      defaultValue: DEFAULT_ATR_MULT,
      min: assertDecimalStr("0.3"),
      max: assertDecimalStr("5"),
    },
    reversalFixed: {
      type: "decimal",
      label: "Fixed Reversal (fixed mode)",
      description: "Fixed price reversal unit when reversalMode is fixed.",
      defaultValue: DEFAULT_REVERSAL_FIXED,
      min: assertDecimalStr("0.000001"),
      max: assertDecimalStr("1000000"),
    },
    breakoutLevel: {
      type: "integer",
      label: "Breakout Level (1-3)",
      description: "Number of consecutive prior shoulders/waists to break for multi-level confirmation.",
      defaultValue: DEFAULT_BREAKOUT_LEVEL,
      min: 1,
      max: 3,
    },
    extremePivotCount: {
      type: "integer",
      label: "Extreme Shoulder/Waist Count",
      description: "Consecutive rising shoulders or falling waists triggering caution (Nison 9-pivot rule).",
      defaultValue: DEFAULT_EXTREME_PIVOT_COUNT,
      min: 5,
      max: 15,
    },
  },
  seriesSchema: {
    kagiState: {
      label: "Kagi Yang/Yin (+1/-1)",
      pane: "subpane",
      style: "histogram",
    },
    kagiPivotTrendCount: {
      label: "Shoulder/Waist Trend Count",
      pane: "subpane",
      style: "line",
    },
    kagiYangYinRatio: {
      label: "Yang / Yin Length Ratio",
      pane: "subpane",
      style: "line",
    },
  },
  signalsSchema: {
    kagi_yang_buy: {
      label: "Kagi Turn Yang (Buy)",
      direction: "bullish",
      description: "Line broke above prior shoulder and shifted from thin Yin to thick Yang.",
    },
    kagi_yin_sell: {
      label: "Kagi Turn Yin (Sell)",
      direction: "bearish",
      description: "Line broke below prior waist and shifted from thick Yang to thin Yin.",
    },
    kagi_multi_level_breakout_bullish: {
      label: "Kagi Multi-Level Breakout Buy",
      direction: "bullish",
      description: "Line broke above 2 or 3 consecutive prior shoulders.",
    },
    kagi_multi_level_breakout_bearish: {
      label: "Kagi Multi-Level Breakout Sell",
      direction: "bearish",
      description: "Line broke below 2 or 3 consecutive prior waists.",
    },
    kagi_midpoint_hold_buy: {
      label: "Kagi Midpoint Hold Buy",
      direction: "bullish",
      description: "Pullback held above prior long Kagi midpoint before breaking a shoulder.",
    },
    kagi_midpoint_hold_sell: {
      label: "Kagi Midpoint Hold Sell",
      direction: "bearish",
      description: "Bounce stalled below prior long Kagi midpoint before breaking a waist.",
    },
    kagi_double_window_bottom_bullish: {
      label: "Kagi Double Window Bottom",
      direction: "bullish",
      description: "Two waists W1 and W2 sit above middle shoulder S1 (bullish reversal pattern).",
    },
    kagi_double_window_top_bearish: {
      label: "Kagi Double Window Top",
      direction: "bearish",
      description: "Two shoulders S1 and S2 sit below middle waist W1 (bearish reversal pattern).",
    },
    kagi_extreme_shoulders_overbought: {
      label: "Kagi Rising Shoulders Extreme",
      direction: "bearish",
      description: "Consecutive rising shoulders reached Nison caution count.",
    },
    kagi_extreme_waists_oversold: {
      label: "Kagi Falling Waists Extreme",
      direction: "bullish",
      description: "Consecutive falling waists reached Nison caution count.",
    },
  },
  dataRequirements: {},
};

export const kagiStatePlugin: TalariaPlugin<KagiStateParams, PluginComputedResult> = {
  manifest: KAGI_STATE_MANIFEST,

  validateParams(params: KagiStateParams = {}): void {
    resolveParams(params);
  },

  compute(ctx: PluginReadonlyContext, params: KagiStateParams = {}): PluginComputedResult {
    const resolved = resolveParams(params);

    const bars = ctx.bars
      .filter((bar) => bar.isClosed && bar.tsAvailable <= ctx.cutoffTs)
      .slice()
      .sort((a, b) => a.tsEvent - b.tsEvent);

    if (bars.length < 2) {
      return {
        series: { kagiState: [], kagiPivotTrendCount: [], kagiYangYinRatio: [] },
        overlays: [],
        signals: [],
      };
    }

    const trs = computeTrueRanges(bars);
    const statePoints: PluginSeriesPoint[] = [];
    const pivotPoints: PluginSeriesPoint[] = [];
    const ratioPoints: PluginSeriesPoint[] = [];
    const signals: PluginSignalEmission[] = [];

    const anchor = new FinDecimal(assertDecimalStr(bars[0]!.close));
    let curDir: "up" | "down" | null = null;
    let curStart = anchor;
    let curExtreme = anchor;
    let curThickness: "yang" | "yin" = "yang";
    let reversalThreshold = resolveReversalAmount(resolved, anchor, trs[0]!);

    const pivots: KagiPivot[] = [];
    const shoulders: KagiPivot[] = [];
    const waists: KagiPivot[] = [];
    const segments: KagiSegment[] = [];
    let totalSegmentLen = new FinDecimal("0");
    let cachedPriorMid: { readonly price: InstanceType<typeof FinDecimal>; readonly tsEvent: number } | null = null;

    let risingShoulders = 0;
    let fallingWaists = 0;
    let midpointHoldUsedForUp = false;
    let midpointHoldUsedForDown = false;
    let multiBreakEmittedUp = false;
    let multiBreakEmittedDown = false;

    for (let i = 0; i < bars.length; i += 1) {
      const bar = bars[i]!;
      const closeStr = assertDecimalStr(bar.close);
      const closeDec = new FinDecimal(closeStr);
      const atrVal = priorAtr(trs, i, resolved.atrLength);

      if (i === 0) {
        statePoints.push({ tsEvent: bar.tsEvent, value: null });
        pivotPoints.push({ tsEvent: bar.tsEvent, value: null });
        ratioPoints.push({ tsEvent: bar.tsEvent, value: null });
        continue;
      }

      if (curDir === null) {
        if (closeDec.gte(anchor.plus(reversalThreshold))) {
          curDir = "up";
          curStart = anchor;
          curExtreme = closeDec;
          curThickness = "yang";
          reversalThreshold = resolveReversalAmount(resolved, curExtreme, atrVal);
        } else if (closeDec.lte(anchor.minus(reversalThreshold))) {
          curDir = "down";
          curStart = anchor;
          curExtreme = closeDec;
          curThickness = "yin";
          reversalThreshold = resolveReversalAmount(resolved, curExtreme, atrVal);
        }
      } else if (curDir === "up") {
        if (closeDec.gt(curExtreme)) {
          curExtreme = closeDec;
          reversalThreshold = resolveReversalAmount(resolved, curExtreme, atrVal);

          const latestShoulder = shoulders[shoulders.length - 1];
          const latestWaist = waists[waists.length - 1];
          const priorMid = cachedPriorMid;

          if (latestShoulder !== undefined && closeDec.gt(latestShoulder.price)) {
            if (curThickness === "yin") {
              curThickness = "yang";
              signals.push({
                signalName: "kagi_yang_buy",
                tsEvent: bar.tsEvent,
                price: closeStr,
                direction: "bullish",
                metadata: {
                  patternFamily: "kagi",
                  confirmationState: "confirmed",
                  invalidationPrice: latestWaist ? formatDec(latestWaist.price) : formatDec(curStart),
                  trendContext: "uptrend",
                },
              });
            }

            if (
              !midpointHoldUsedForUp &&
              priorMid !== null &&
              latestWaist !== undefined &&
              latestWaist.price.gt(priorMid.price)
            ) {
              midpointHoldUsedForUp = true;
              signals.push({
                signalName: "kagi_midpoint_hold_buy",
                tsEvent: bar.tsEvent,
                price: closeStr,
                direction: "bullish",
                metadata: {
                  patternFamily: "kagi",
                  confirmationState: "confirmed",
                  invalidationPrice: formatDec(priorMid.price),
                  trendContext: "uptrend",
                },
              });
            }

            if (
              !multiBreakEmittedUp &&
              resolved.breakoutLevel >= 2 &&
              shoulders.length >= resolved.breakoutLevel
            ) {
              const required = shoulders.slice(-resolved.breakoutLevel);
              if (required.every((s) => closeDec.gt(s.price))) {
                multiBreakEmittedUp = true;
                signals.push({
                  signalName: "kagi_multi_level_breakout_bullish",
                  tsEvent: bar.tsEvent,
                  price: closeStr,
                  direction: "bullish",
                  metadata: {
                    patternFamily: "kagi",
                    confirmationState: "confirmed",
                    invalidationPrice: latestWaist ? formatDec(latestWaist.price) : formatDec(curStart),
                    trendContext: "uptrend",
                    breakoutLevel: String(resolved.breakoutLevel),
                  },
                });
              }
            }
          }
        } else if (closeDec.lte(curExtreme.minus(reversalThreshold))) {
          // Record shoulder and reverse downward
          const shoulder: KagiPivot = { kind: "shoulder", price: curExtreme, tsEvent: bar.tsEvent };
          const seg: KagiSegment = {
            dir: "up",
            startPrice: curStart,
            endPrice: curExtreme,
            thickness: curThickness,
            tsEvent: bar.tsEvent,
          };
          segments.push(seg);
          totalSegmentLen = totalSegmentLen.plus(seg.endPrice.minus(seg.startPrice).abs());
          cachedPriorMid = computePriorLongMidpointFromSum(segments, totalSegmentLen);
          const prevShoulder = shoulders[shoulders.length - 1];
          shoulders.push(shoulder);
          pivots.push(shoulder);

          if (prevShoulder === undefined || shoulder.price.gt(prevShoulder.price)) {
            risingShoulders += 1;
            if (risingShoulders === resolved.extremePivotCount) {
              signals.push({
                signalName: "kagi_extreme_shoulders_overbought",
                tsEvent: bar.tsEvent,
                price: closeStr,
                direction: "bearish",
                metadata: {
                  patternFamily: "kagi",
                  confirmationState: "confirmed",
                  invalidationPrice: formatDec(shoulder.price),
                  trendContext: "uptrend",
                  count: String(risingShoulders),
                },
              });
            }
          } else {
            risingShoulders = 1;
          }

          if (detectDoubleWindowTop(pivots)) {
            signals.push({
              signalName: "kagi_double_window_top_bearish",
              tsEvent: bar.tsEvent,
              price: closeStr,
              direction: "bearish",
              metadata: {
                patternFamily: "kagi",
                confirmationState: "confirmed",
                invalidationPrice: formatDec(shoulder.price),
                trendContext: "uptrend",
              },
            });
          }

          curDir = "down";
          curStart = curExtreme;
          curExtreme = closeDec;
          reversalThreshold = resolveReversalAmount(resolved, curExtreme, atrVal);
          midpointHoldUsedForDown = false;
          multiBreakEmittedDown = false;

          const latestWaist = waists[waists.length - 1];
          if (latestWaist !== undefined && closeDec.lt(latestWaist.price) && curThickness === "yang") {
            curThickness = "yin";
            signals.push({
              signalName: "kagi_yin_sell",
              tsEvent: bar.tsEvent,
              price: closeStr,
              direction: "bearish",
              metadata: {
                patternFamily: "kagi",
                confirmationState: "confirmed",
                invalidationPrice: formatDec(shoulder.price),
                trendContext: "downtrend",
              },
            });
          }
        }
      } else {
        if (closeDec.lt(curExtreme)) {
          curExtreme = closeDec;
          reversalThreshold = resolveReversalAmount(resolved, curExtreme, atrVal);

          const latestWaist = waists[waists.length - 1];
          const latestShoulder = shoulders[shoulders.length - 1];
          const priorMid = cachedPriorMid;

          if (latestWaist !== undefined && closeDec.lt(latestWaist.price)) {
            if (curThickness === "yang") {
              curThickness = "yin";
              signals.push({
                signalName: "kagi_yin_sell",
                tsEvent: bar.tsEvent,
                price: closeStr,
                direction: "bearish",
                metadata: {
                  patternFamily: "kagi",
                  confirmationState: "confirmed",
                  invalidationPrice: latestShoulder
                    ? formatDec(latestShoulder.price)
                    : formatDec(curStart),
                  trendContext: "downtrend",
                },
              });
            }

            if (
              !midpointHoldUsedForDown &&
              priorMid !== null &&
              latestShoulder !== undefined &&
              latestShoulder.price.lt(priorMid.price)
            ) {
              midpointHoldUsedForDown = true;
              signals.push({
                signalName: "kagi_midpoint_hold_sell",
                tsEvent: bar.tsEvent,
                price: closeStr,
                direction: "bearish",
                metadata: {
                  patternFamily: "kagi",
                  confirmationState: "confirmed",
                  invalidationPrice: formatDec(priorMid.price),
                  trendContext: "downtrend",
                },
              });
            }

            if (
              !multiBreakEmittedDown &&
              resolved.breakoutLevel >= 2 &&
              waists.length >= resolved.breakoutLevel
            ) {
              const required = waists.slice(-resolved.breakoutLevel);
              if (required.every((w) => closeDec.lt(w.price))) {
                multiBreakEmittedDown = true;
                signals.push({
                  signalName: "kagi_multi_level_breakout_bearish",
                  tsEvent: bar.tsEvent,
                  price: closeStr,
                  direction: "bearish",
                  metadata: {
                    patternFamily: "kagi",
                    confirmationState: "confirmed",
                    invalidationPrice: latestShoulder
                      ? formatDec(latestShoulder.price)
                      : formatDec(curStart),
                    trendContext: "downtrend",
                    breakoutLevel: String(resolved.breakoutLevel),
                  },
                });
              }
            }
          }
        } else if (closeDec.gte(curExtreme.plus(reversalThreshold))) {
          // Record waist and reverse upward
          const waist: KagiPivot = { kind: "waist", price: curExtreme, tsEvent: bar.tsEvent };
          const seg: KagiSegment = {
            dir: "down",
            startPrice: curStart,
            endPrice: curExtreme,
            thickness: curThickness,
            tsEvent: bar.tsEvent,
          };
          segments.push(seg);
          totalSegmentLen = totalSegmentLen.plus(seg.endPrice.minus(seg.startPrice).abs());
          cachedPriorMid = computePriorLongMidpointFromSum(segments, totalSegmentLen);
          const prevWaist = waists[waists.length - 1];
          waists.push(waist);
          pivots.push(waist);

          if (prevWaist === undefined || waist.price.lt(prevWaist.price)) {
            fallingWaists += 1;
            if (fallingWaists === resolved.extremePivotCount) {
              signals.push({
                signalName: "kagi_extreme_waists_oversold",
                tsEvent: bar.tsEvent,
                price: closeStr,
                direction: "bullish",
                metadata: {
                  patternFamily: "kagi",
                  confirmationState: "confirmed",
                  invalidationPrice: formatDec(waist.price),
                  trendContext: "downtrend",
                  count: String(fallingWaists),
                },
              });
            }
          } else {
            fallingWaists = 1;
          }

          if (detectDoubleWindowBottom(pivots)) {
            signals.push({
              signalName: "kagi_double_window_bottom_bullish",
              tsEvent: bar.tsEvent,
              price: closeStr,
              direction: "bullish",
              metadata: {
                patternFamily: "kagi",
                confirmationState: "confirmed",
                invalidationPrice: formatDec(waist.price),
                trendContext: "downtrend",
              },
            });
          }

          curDir = "up";
          curStart = curExtreme;
          curExtreme = closeDec;
          reversalThreshold = resolveReversalAmount(resolved, curExtreme, atrVal);
          midpointHoldUsedForUp = false;
          multiBreakEmittedUp = false;

          const latestShoulder = shoulders[shoulders.length - 1];
          if (latestShoulder !== undefined && closeDec.gt(latestShoulder.price) && curThickness === "yin") {
            curThickness = "yang";
            signals.push({
              signalName: "kagi_yang_buy",
              tsEvent: bar.tsEvent,
              price: closeStr,
              direction: "bullish",
              metadata: {
                patternFamily: "kagi",
                confirmationState: "confirmed",
                invalidationPrice: formatDec(waist.price),
                trendContext: "uptrend",
              },
            });
          }
        }
      }

      if (curDir === null) {
        statePoints.push({ tsEvent: bar.tsEvent, value: null });
        pivotPoints.push({ tsEvent: bar.tsEvent, value: null });
        ratioPoints.push({ tsEvent: bar.tsEvent, value: null });
      } else {
        const stateVal = curThickness === "yang" ? "1" : "-1";
        const pivotCount = curDir === "up" ? risingShoulders : -fallingWaists;
        statePoints.push({ tsEvent: bar.tsEvent, value: assertDecimalStr(stateVal) });
        pivotPoints.push({ tsEvent: bar.tsEvent, value: assertDecimalStr(String(pivotCount)) });
        ratioPoints.push({ tsEvent: bar.tsEvent, value: computeYangYinRatio(segments) });
      }
    }

    const overlays: ChartOverlayPrimitive[] = [];
    const latestShoulder = shoulders[shoulders.length - 1];
    const latestWaist = waists[waists.length - 1];
    const priorMid = cachedPriorMid;

    if (latestShoulder !== undefined) {
      const sPrice = formatDec(latestShoulder.price);
      overlays.push({
        key: `kagi-shoulder:${ctx.instrument.instrumentId}:${ctx.timeframe}`,
        kind: "key_level",
        title: `Kagi Latest Shoulder (${sPrice})`,
        timeframe: ctx.timeframe,
        geometry: {
          kind: "key_level",
          price: sPrice,
          startTs: latestShoulder.tsEvent,
        },
      });
    }
    if (latestWaist !== undefined) {
      const wPrice = formatDec(latestWaist.price);
      overlays.push({
        key: `kagi-waist:${ctx.instrument.instrumentId}:${ctx.timeframe}`,
        kind: "key_level",
        title: `Kagi Latest Waist (${wPrice})`,
        timeframe: ctx.timeframe,
        geometry: {
          kind: "key_level",
          price: wPrice,
          startTs: latestWaist.tsEvent,
        },
      });
    }
    if (priorMid !== null) {
      const mPrice = formatDec(priorMid.price);
      overlays.push({
        key: `kagi-midpoint:${ctx.instrument.instrumentId}:${ctx.timeframe}`,
        kind: "key_level",
        title: `Prior Long Kagi Midpoint (${mPrice})`,
        timeframe: ctx.timeframe,
        geometry: {
          kind: "key_level",
          price: mPrice,
          startTs: priorMid.tsEvent,
        },
      });
    }

    return {
      series: {
        kagiState: statePoints,
        kagiPivotTrendCount: pivotPoints,
        kagiYangYinRatio: ratioPoints,
      },
      overlays,
      signals,
    };
  },

  describeChartOverlays(output: PluginComputedResult): readonly ChartOverlayPrimitive[] {
    return output.overlays ?? [];
  },
};

export const plugin = kagiStatePlugin;
