import { Decimal } from "decimal.js";
import { assertDecimalStr, type BarRecord, type DecimalStr } from "@talaria/types";
import {
  findConfirmedSwingPivots,
  isBarVisibleInContext,
  type PluginComputedResult,
  type PluginManifest,
  type PluginReadonlyContext,
  type PluginSeriesPoint,
  type PluginSignalEmission,
  type TalariaPlugin,
} from "@talaria/plugin-sdk";

export const PLUGIN_MARKET_REGIME_ID = "indicator.market-regime" as const;

export interface MarketRegimeParams {
  readonly erLength?: number;
  readonly overlapLength?: number;
  readonly chopLength?: number;
  readonly adxLength?: number;
  readonly atrShort?: number;
  readonly atrLong?: number;
  readonly bftrSwingConfirm?: number;
  readonly bftrHorizon?: number;
  readonly bftrWindow?: number;
  readonly confirmPersist?: number;
}

const FinDecimal = Decimal.clone({
  precision: 24,
  rounding: Decimal.ROUND_HALF_UP,
});

type Dec = InstanceType<typeof FinDecimal>;

const ZERO = new FinDecimal("0");
const ONE = new FinDecimal("1");
const HALF = new FinDecimal("0.5");
const QUARTER = new FinDecimal("0.25");
const FIFTY = new FinDecimal("50");
const HUNDRED = new FinDecimal("100");
const BFTR_FOLLOW = new FinDecimal("0.35");
const BFTR_BREAK_BUF = new FinDecimal("0.25");
const COMP_VOL_TH = new FinDecimal("0.72");
const OV_EXP_TH = new FinDecimal("0.50");
const OV_MOD_TH = new FinDecimal("0.55");
const CHOP_EXP_TH = new FinDecimal("50");
const CHOP_MOD_TH = new FinDecimal("55");
const CHOP_HARD_TH = new FinDecimal("61.8");
const ER_EXP_TH = new FinDecimal("0.26");
const ER_MOD_TH = new FinDecimal("0.16");
const ER_DEAD_TH = new FinDecimal("0.12");
const ADX_EXP_TH = new FinDecimal("26");
const ADX_MOD_TH = new FinDecimal("20");
const BFTR_LOW_TH = new FinDecimal("0.38");
const BFTR_EXP_TH = new FinDecimal("0.45");
const CLEAN_OV_TOP = new FinDecimal("0.60");
const CLEAN_OV_SPAN = new FinDecimal("0.25");
const CLEAN_CH_TOP = new FinDecimal("65");
const CLEAN_CH_SPAN = new FinDecimal("30");
const CLEAN_ER_SPAN = new FinDecimal("0.40");
const CLEAN_BF_BASE = new FinDecimal("0.20");
const CLEAN_BF_SPAN = new FinDecimal("0.50");

const DEFAULT_ER_LENGTH = 20;
const DEFAULT_OVERLAP_LENGTH = 10;
const DEFAULT_CHOP_LENGTH = 14;
const DEFAULT_ADX_LENGTH = 14;
const DEFAULT_ATR_SHORT = 14;
const DEFAULT_ATR_LONG = 60;
const DEFAULT_BFTR_SWING_CONFIRM = 3;
const DEFAULT_BFTR_HORIZON = 8;
const DEFAULT_BFTR_WINDOW = 10;
const DEFAULT_CONFIRM_PERSIST = 3;

interface ResolvedRegimeParams {
  readonly erLength: number;
  readonly overlapLength: number;
  readonly chopLength: number;
  readonly adxLength: number;
  readonly atrShort: number;
  readonly atrLong: number;
  readonly bftrSwingConfirm: number;
  readonly bftrHorizon: number;
  readonly bftrWindow: number;
  readonly confirmPersist: number;
}

interface PendingBreak {
  readonly dir: 1 | -1;
  readonly barIdx: number;
  readonly refLevel: Dec;
  readonly unitAtr: Dec;
}

interface TrackedSwing {
  readonly level: Dec;
  broken: boolean;
}

function validateIntParam(value: unknown, name: string, minVal: number, maxVal: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < minVal || value > maxVal) {
    throw new RangeError(`${name} must be an integer between ${minVal} and ${maxVal}`);
  }
  return value;
}

function resolveParams(params: MarketRegimeParams = {}): ResolvedRegimeParams {
  return {
    erLength: validateIntParam(params.erLength ?? DEFAULT_ER_LENGTH, "erLength", 5, 100),
    overlapLength: validateIntParam(params.overlapLength ?? DEFAULT_OVERLAP_LENGTH, "overlapLength", 3, 50),
    chopLength: validateIntParam(params.chopLength ?? DEFAULT_CHOP_LENGTH, "chopLength", 5, 60),
    adxLength: validateIntParam(params.adxLength ?? DEFAULT_ADX_LENGTH, "adxLength", 5, 60),
    atrShort: validateIntParam(params.atrShort ?? DEFAULT_ATR_SHORT, "atrShort", 5, 50),
    atrLong: validateIntParam(params.atrLong ?? DEFAULT_ATR_LONG, "atrLong", 20, 200),
    bftrSwingConfirm: validateIntParam(
      params.bftrSwingConfirm ?? DEFAULT_BFTR_SWING_CONFIRM,
      "bftrSwingConfirm",
      1,
      10,
    ),
    bftrHorizon: validateIntParam(params.bftrHorizon ?? DEFAULT_BFTR_HORIZON, "bftrHorizon", 3, 30),
    bftrWindow: validateIntParam(params.bftrWindow ?? DEFAULT_BFTR_WINDOW, "bftrWindow", 3, 30),
    confirmPersist: validateIntParam(params.confirmPersist ?? DEFAULT_CONFIRM_PERSIST, "confirmPersist", 1, 10),
  };
}

function clampDec(val: Dec, lo: Dec, hi: Dec): Dec {
  if (val.lt(lo)) return lo;
  if (val.gt(hi)) return hi;
  return val;
}

function formatDec(val: Dec, decimals = 4): DecimalStr {
  return assertDecimalStr(val.toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP).toFixed());
}

function wilderRma(arr: readonly (Dec | null)[], len: number, firstValidIdx: number): readonly (Dec | null)[] {
  const n = arr.length;
  const out: (Dec | null)[] = new Array<Dec | null>(n).fill(null);
  const seedEnd = firstValidIdx + len - 1;
  if (seedEnd >= n || len < 1) return out;
  let sum = ZERO;
  for (let i = firstValidIdx; i <= seedEnd; i += 1) {
    const cur = arr[i];
    if (cur === null || cur === undefined) return out;
    sum = sum.plus(cur);
  }
  const lenDec = new FinDecimal(String(len));
  const prevWeight = new FinDecimal(String(len - 1));
  out[seedEnd] = sum.dividedBy(lenDec);
  for (let i = seedEnd + 1; i < n; i += 1) {
    const prev = out[i - 1]!;
    const x = arr[i] ?? prev;
    out[i] = prevWeight.times(prev).plus(x).dividedBy(lenDec);
  }
  return out;
}

function regimeLabelForCode(code: number): string {
  switch (code) {
    case 2:
      return "TREND_EXPANSION";
    case 1:
      return "TREND_MODERATE";
    case -1:
      return "COMPRESSION";
    case -2:
      return "WHIPSAW_CHOP";
    default:
      return "WIDE_RANGE";
  }
}

export const MARKET_REGIME_MANIFEST: PluginManifest = {
  id: PLUGIN_MARKET_REGIME_ID,
  version: "0.1.0",
  kind: "indicator",
  displayName: "Market Regime & BFTR",
  description:
    "Strictly causal multi-feature market regime sensor classifying bars into +2 Trend Expansion, +1 Moderate Trend, 0 Wide Range, -1 Volatility Compression, or -2 Whipsaw Chop, alongside Breakout Follow-Through Rate (BFTR) and cleanliness score.",
  paramsSchema: {
    erLength: {
      type: "integer",
      label: "Efficiency Ratio Length",
      description: "Lookback length for Kaufman Efficiency Ratio (ER).",
      defaultValue: DEFAULT_ER_LENGTH,
      min: 5,
      max: 100,
    },
    overlapLength: {
      type: "integer",
      label: "Overlap Length",
      description: "Lookback bars for adjacent bar overlap ratio.",
      defaultValue: DEFAULT_OVERLAP_LENGTH,
      min: 3,
      max: 50,
    },
    chopLength: {
      type: "integer",
      label: "Choppiness Length",
      description: "Lookback length for Choppiness Index (CHOP).",
      defaultValue: DEFAULT_CHOP_LENGTH,
      min: 5,
      max: 60,
    },
    adxLength: {
      type: "integer",
      label: "ADX Length",
      description: "Wilder ADX smoothing period.",
      defaultValue: DEFAULT_ADX_LENGTH,
      min: 5,
      max: 60,
    },
    atrShort: {
      type: "integer",
      label: "Short ATR Length",
      description: "Short Wilder ATR window for volatility compression ratio.",
      defaultValue: DEFAULT_ATR_SHORT,
      min: 5,
      max: 50,
    },
    atrLong: {
      type: "integer",
      label: "Long ATR Length",
      description: "Long Wilder ATR baseline window for volatility compression ratio.",
      defaultValue: DEFAULT_ATR_LONG,
      min: 20,
      max: 200,
    },
    bftrSwingConfirm: {
      type: "integer",
      label: "BFTR Swing Confirm Bars",
      description: "Swing pivot confirmation bars used to seed causal swing breaks.",
      defaultValue: DEFAULT_BFTR_SWING_CONFIRM,
      min: 1,
      max: 10,
    },
    bftrHorizon: {
      type: "integer",
      label: "BFTR Follow-Through Horizon",
      description: "Maximum closed bars to resolve a breakout follow-through outcome.",
      defaultValue: DEFAULT_BFTR_HORIZON,
      min: 3,
      max: 30,
    },
    bftrWindow: {
      type: "integer",
      label: "BFTR Rolling Outcomes Window",
      description: "Rolling count of resolved breakouts included in BFTR.",
      defaultValue: DEFAULT_BFTR_WINDOW,
      min: 3,
      max: 30,
    },
    confirmPersist: {
      type: "integer",
      label: "Regime Hysteresis Confirm Bars",
      description: "Consecutive closed bars required before confirming a discrete regime switch.",
      defaultValue: DEFAULT_CONFIRM_PERSIST,
      min: 1,
      max: 10,
    },
  },
  seriesSchema: {
    regimeCode: {
      label: "Regime Code (+2..-2)",
      pane: "subpane",
      style: "histogram",
    },
    bftr: {
      label: "Breakout Follow-Through Rate (0..1)",
      pane: "subpane",
      style: "line",
    },
    cleanScore: {
      label: "Market Cleanliness Score (0..1)",
      pane: "subpane",
      style: "line",
    },
    volRatio: {
      label: "ATR Volatility Ratio (Short/Long)",
      pane: "subpane",
      style: "line",
    },
  },
  signalsSchema: {
    regime_trend_expansion: {
      label: "Regime -> Trend Expansion (+2)",
      direction: "neutral",
      description: "Confirmed hysteresis switch into clean +2 Trend Expansion.",
    },
    regime_trend_moderate: {
      label: "Regime -> Moderate Trend (+1)",
      direction: "neutral",
      description: "Confirmed hysteresis switch into +1 Moderate Trend.",
    },
    regime_wide_range: {
      label: "Regime -> Wide Range (0)",
      direction: "neutral",
      description: "Confirmed hysteresis switch into 0 Wide Range.",
    },
    regime_whipsaw_chop: {
      label: "Regime -> Whipsaw Chop (-2)",
      direction: "neutral",
      description: "Confirmed hysteresis switch into -2 Whipsaw Chop; throttle raw breakout chasing.",
    },
    regime_compression: {
      label: "Regime -> Volatility Compression (-1)",
      direction: "neutral",
      description: "Confirmed hysteresis switch into -1 Volatility Compression.",
    },
    regime_bftr_low: {
      label: "BFTR Dropped Below 0.38",
      direction: "neutral",
      description: "Causal breakout follow-through dropped below 0.38; favor range/level-retest setups.",
    },
    regime_bftr_healthy: {
      label: "BFTR Recovered >= 0.45",
      direction: "neutral",
      description: "Causal breakout follow-through recovered to healthy >= 0.45.",
    },
  },
};

export const marketRegimePlugin: TalariaPlugin<MarketRegimeParams> = {
  manifest: MARKET_REGIME_MANIFEST,

  validateParams(params: MarketRegimeParams): MarketRegimeParams {
    return resolveParams(params);
  },

  compute(ctx: PluginReadonlyContext, params: MarketRegimeParams = {}): PluginComputedResult {
    const resolved = resolveParams(params);

    const closedBars: readonly BarRecord[] = ctx.bars
      .filter((bar) => isBarVisibleInContext(bar, ctx))
      .slice()
      .sort((a, b) => a.tsEvent - b.tsEvent);

    const n = closedBars.length;
    if (n === 0) {
      return {
        series: { regimeCode: [], bftr: [], cleanScore: [], volRatio: [] },
        overlays: [],
        signals: [],
      };
    }

    const barHighs: Dec[] = new Array<Dec>(n);
    const barLows: Dec[] = new Array<Dec>(n);
    const barCloses: Dec[] = new Array<Dec>(n);
    const trArr: Dec[] = new Array<Dec>(n);
    const plusDmArr: (Dec | null)[] = new Array<Dec | null>(n).fill(null);
    const minusDmArr: (Dec | null)[] = new Array<Dec | null>(n).fill(null);
    const adjOvArr: (Dec | null)[] = new Array<Dec | null>(n).fill(null);
    const absChgArr: Dec[] = new Array<Dec>(n).fill(ZERO);

    for (let i = 0; i < n; i += 1) {
      const cur = closedBars[i]!;
      const hVal = new FinDecimal(assertDecimalStr(cur.high));
      const lVal = new FinDecimal(assertDecimalStr(cur.low));
      const cVal = new FinDecimal(assertDecimalStr(cur.close));
      barHighs[i] = hVal;
      barLows[i] = lVal;
      barCloses[i] = cVal;

      const hl = hVal.minus(lVal);
      if (i === 0) {
        trArr[i] = hl;
      } else {
        const prevH = barHighs[i - 1]!;
        const prevL = barLows[i - 1]!;
        const prevC = barCloses[i - 1]!;
        trArr[i] = Decimal.max(hl, hVal.minus(prevC).abs(), lVal.minus(prevC).abs());
        absChgArr[i] = cVal.minus(prevC).abs();

        const upMove = hVal.minus(prevH);
        const dnMove = prevL.minus(lVal);
        plusDmArr[i] = upMove.gt(dnMove) && upMove.gt(ZERO) ? upMove : ZERO;
        minusDmArr[i] = dnMove.gt(upMove) && dnMove.gt(ZERO) ? dnMove : ZERO;

        const ovTop = Decimal.min(hVal, prevH);
        const ovBot = Decimal.max(lVal, prevL);
        const ovSpan = Decimal.max(ZERO, ovTop.minus(ovBot));
        const unSpan = Decimal.max(hVal, prevH).minus(Decimal.min(lVal, prevL));
        adjOvArr[i] = unSpan.gt(ZERO) ? ovSpan.dividedBy(unSpan) : ONE;
      }
    }

    const atrShortArr = wilderRma(trArr, resolved.atrShort, 1);
    const atrLongArr = wilderRma(trArr, resolved.atrLong, 1);
    const atrAdxArr = wilderRma(trArr, resolved.adxLength, 1);
    const rmaPlusArr = wilderRma(plusDmArr, resolved.adxLength, 1);
    const rmaMinusArr = wilderRma(minusDmArr, resolved.adxLength, 1);

    const dxArr: (Dec | null)[] = new Array<Dec | null>(n).fill(null);
    for (let i = resolved.adxLength; i < n; i += 1) {
      const aAdx = atrAdxArr[i];
      const rp = rmaPlusArr[i];
      const rm = rmaMinusArr[i];
      if (aAdx && aAdx.gt(ZERO) && rp && rm) {
        const pDi = HUNDRED.times(rp).dividedBy(aAdx);
        const mDi = HUNDRED.times(rm).dividedBy(aAdx);
        const diSum = pDi.plus(mDi);
        dxArr[i] = diSum.gt(ZERO) ? HUNDRED.times(pDi.minus(mDi).abs()).dividedBy(diSum) : ZERO;
      }
    }
    const adxArr = wilderRma(dxArr, resolved.adxLength, resolved.adxLength);

    const chopDenom = FinDecimal.log10(new FinDecimal(String(resolved.chopLength)));
    const erArr: (Dec | null)[] = new Array<Dec | null>(n).fill(null);
    const ovArr: (Dec | null)[] = new Array<Dec | null>(n).fill(null);
    const chopArr: (Dec | null)[] = new Array<Dec | null>(n).fill(null);
    const volRatioArr: (Dec | null)[] = new Array<Dec | null>(n).fill(null);

    let erPathSum = ZERO;
    let ovRunSum = ZERO;
    let ovValidCount = 0;
    let chopTrSum = ZERO;

    for (let i = 0; i < n; i += 1) {
      if (i >= 1) {
        erPathSum = erPathSum.plus(absChgArr[i]!);
      }
      if (i > resolved.erLength) {
        erPathSum = erPathSum.minus(absChgArr[i - resolved.erLength]!);
      }
      if (i >= resolved.erLength) {
        const netMove = barCloses[i]!.minus(barCloses[i - resolved.erLength]!).abs();
        erArr[i] = erPathSum.gt(ZERO) ? netMove.dividedBy(erPathSum) : ZERO;
      }

      const adj = adjOvArr[i];
      if (adj !== null && adj !== undefined) {
        ovRunSum = ovRunSum.plus(adj);
        ovValidCount += 1;
      }
      if (i > resolved.overlapLength) {
        const dropAdj = adjOvArr[i - resolved.overlapLength];
        if (dropAdj !== null && dropAdj !== undefined) {
          ovRunSum = ovRunSum.minus(dropAdj);
          ovValidCount -= 1;
        }
      }
      if (i >= resolved.overlapLength && ovValidCount === resolved.overlapLength) {
        ovArr[i] = ovRunSum.dividedBy(new FinDecimal(String(resolved.overlapLength)));
      }

      chopTrSum = chopTrSum.plus(trArr[i]!);
      if (i >= resolved.chopLength) {
        chopTrSum = chopTrSum.minus(trArr[i - resolved.chopLength]!);
      }
      if (i >= resolved.chopLength) {
        const startIdx = i - resolved.chopLength + 1;
        let hh = barHighs[startIdx]!;
        let ll = barLows[startIdx]!;
        for (let k = startIdx + 1; k <= i; k += 1) {
          if (barHighs[k]!.gt(hh)) hh = barHighs[k]!;
          if (barLows[k]!.lt(ll)) ll = barLows[k]!;
        }
        const hlSpan = hh.minus(ll);
        if (hlSpan.gt(ZERO) && chopTrSum.gt(ZERO) && chopDenom.gt(ZERO)) {
          const rawChop = HUNDRED.times(FinDecimal.log10(chopTrSum.dividedBy(hlSpan))).dividedBy(chopDenom);
          chopArr[i] = clampDec(rawChop, ZERO, HUNDRED);
        } else {
          chopArr[i] = FIFTY;
        }
      }

      const aS = atrShortArr[i];
      const aL = atrLongArr[i];
      if (aS && aL && aL.gt(ZERO)) {
        volRatioArr[i] = aS.dividedBy(aL);
      }
    }

    // Causal rolling BFTR
    const pivots =
      n >= resolved.bftrSwingConfirm * 2 + 1
        ? findConfirmedSwingPivots(closedBars, resolved.bftrSwingConfirm)
        : [];
    const pivByConfirm = new Map<number, typeof pivots[number][]>();
    for (const piv of pivots) {
      const bucket = pivByConfirm.get(piv.confirmIndex);
      if (bucket) bucket.push(piv);
      else pivByConfirm.set(piv.confirmIndex, [piv]);
    }

    const bftrArr: Dec[] = new Array<Dec>(n).fill(HALF);
    const bftrResolvedCount: number[] = new Array<number>(n).fill(0);
    const pendingBreaks: PendingBreak[] = [];
    const resolvedOutcomes: number[] = [];
    let activeSwingHigh: TrackedSwing | null = null;
    let activeSwingLow: TrackedSwing | null = null;

    for (let i = 0; i < n; i += 1) {
      const curH = barHighs[i]!;
      const curL = barLows[i]!;
      const curC = barCloses[i]!;

      for (let j = pendingBreaks.length - 1; j >= 0; j -= 1) {
        const pb = pendingBreaks[j]!;
        const deadline = pb.barIdx + resolved.bftrHorizon;
        let outcome: number | null = null;
        if (pb.dir === 1) {
          if (curL.lte(pb.refLevel.minus(pb.unitAtr))) outcome = 0;
          else if (curH.gte(pb.refLevel.plus(pb.unitAtr))) outcome = 1;
          else if (i >= deadline) outcome = curC.gte(pb.refLevel.plus(pb.unitAtr.times(BFTR_FOLLOW))) ? 1 : 0;
        } else {
          if (curH.gte(pb.refLevel.plus(pb.unitAtr))) outcome = 0;
          else if (curL.lte(pb.refLevel.minus(pb.unitAtr))) outcome = 1;
          else if (i >= deadline) outcome = curC.lte(pb.refLevel.minus(pb.unitAtr.times(BFTR_FOLLOW))) ? 1 : 0;
        }
        if (outcome !== null) {
          resolvedOutcomes.push(outcome);
          if (resolvedOutcomes.length > resolved.bftrWindow) resolvedOutcomes.shift();
          pendingBreaks.splice(j, 1);
        }
      }

      bftrResolvedCount[i] = resolvedOutcomes.length;
      if (resolvedOutcomes.length >= 3) {
        let winSum = 0;
        for (const v of resolvedOutcomes) winSum += v;
        bftrArr[i] = new FinDecimal(String(winSum)).dividedBy(new FinDecimal(String(resolvedOutcomes.length)));
      } else {
        bftrArr[i] = HALF;
      }

      const newPivs = pivByConfirm.get(i);
      if (newPivs) {
        for (const piv of newPivs) {
          const pivDec = new FinDecimal(assertDecimalStr(piv.price));
          if (piv.kind === "high") activeSwingHigh = { level: pivDec, broken: false };
          else activeSwingLow = { level: pivDec, broken: false };
        }
      }

      const curAtr = atrShortArr[i];
      if (curAtr && curAtr.gt(ZERO)) {
        const breakBuf = curAtr.times(BFTR_BREAK_BUF);
        if (activeSwingHigh && !activeSwingHigh.broken && curC.gte(activeSwingHigh.level.plus(breakBuf))) {
          activeSwingHigh.broken = true;
          pendingBreaks.push({ dir: 1, barIdx: i, refLevel: curC, unitAtr: curAtr });
        }
        if (activeSwingLow && !activeSwingLow.broken && curC.lte(activeSwingLow.level.minus(breakBuf))) {
          activeSwingLow.broken = true;
          pendingBreaks.push({ dir: -1, barIdx: i, refLevel: curC, unitAtr: curAtr });
        }
      }
    }

    const regimePoints: PluginSeriesPoint[] = [];
    const bftrPoints: PluginSeriesPoint[] = [];
    const cleanPoints: PluginSeriesPoint[] = [];
    const volRatioPoints: PluginSeriesPoint[] = [];
    const signals: PluginSignalEmission[] = [];

    let curReg = 0;
    let candReg: number | null = null;
    let candCount = 0;
    let prevBftrBand: "low" | "mid" | "healthy" = "healthy";

    for (let i = 0; i < n; i += 1) {
      const bar = closedBars[i]!;
      const closeStr = assertDecimalStr(bar.close);
      const ov = ovArr[i];
      const ch = chopArr[i];
      const erVal = erArr[i];
      const bf = bftrArr[i]!;
      const vr = volRatioArr[i] ?? ONE;

      let rawReg = 0;
      let cleanDec = HALF;

      if (ov && ch && erVal) {
        const aVal = adxArr[i] ?? ZERO;
        if (ov.gte(OV_MOD_TH) || ch.gte(CHOP_HARD_TH) || (erVal.lt(ER_DEAD_TH) && bf.lt(BFTR_LOW_TH))) {
          rawReg = -2;
        } else if (vr.lt(COMP_VOL_TH)) {
          rawReg = -1;
        } else if (ov.lt(OV_EXP_TH) && ch.lt(CHOP_EXP_TH) && (erVal.gte(ER_EXP_TH) || aVal.gte(ADX_EXP_TH)) && bf.gte(BFTR_EXP_TH)) {
          rawReg = 2;
        } else if (ov.lt(OV_MOD_TH) && ch.lt(CHOP_MOD_TH) && (erVal.gte(ER_MOD_TH) || aVal.gte(ADX_MOD_TH)) && bf.gte(BFTR_LOW_TH)) {
          rawReg = 1;
        } else {
          rawReg = 0;
        }

        const ovTerm = clampDec(CLEAN_OV_TOP.minus(ov).dividedBy(CLEAN_OV_SPAN), ZERO, ONE);
        const chTerm = clampDec(CLEAN_CH_TOP.minus(ch).dividedBy(CLEAN_CH_SPAN), ZERO, ONE);
        const erTerm = clampDec(erVal.dividedBy(CLEAN_ER_SPAN), ZERO, ONE);
        const bfTerm = clampDec(bf.minus(CLEAN_BF_BASE).dividedBy(CLEAN_BF_SPAN), ZERO, ONE);
        cleanDec = ovTerm.plus(chTerm).plus(erTerm).plus(bfTerm).times(QUARTER);
      }

      const prevReg = curReg;
      if (rawReg === curReg) {
        candReg = null;
        candCount = 0;
      } else if (rawReg === candReg) {
        candCount += 1;
      } else {
        candReg = rawReg;
        candCount = 1;
      }
      if (candCount >= resolved.confirmPersist && candReg !== null) {
        curReg = candReg;
        candReg = null;
        candCount = 0;
      }

      const bfStr = formatDec(bf);
      const cleanStr = formatDec(cleanDec);
      const vrStr = formatDec(vr);

      regimePoints.push({ tsEvent: bar.tsEvent, value: assertDecimalStr(String(curReg)) });
      bftrPoints.push({ tsEvent: bar.tsEvent, value: bfStr });
      cleanPoints.push({ tsEvent: bar.tsEvent, value: cleanStr });
      volRatioPoints.push({ tsEvent: bar.tsEvent, value: vrStr });

      const meta = {
        regimeCode: String(curReg),
        regimeLabel: regimeLabelForCode(curReg),
        bftr: bfStr,
        cleanScore: cleanStr,
        volRatio: vrStr,
      };

      if (curReg !== prevReg) {
        if (curReg === 2) {
          signals.push({
            signalName: "regime_trend_expansion",
            tsEvent: bar.tsEvent,
            price: closeStr,
            direction: "neutral",
            metadata: meta,
          });
        } else if (curReg === 1) {
          signals.push({
            signalName: "regime_trend_moderate",
            tsEvent: bar.tsEvent,
            price: closeStr,
            direction: "neutral",
            metadata: meta,
          });
        } else if (curReg === 0) {
          signals.push({
            signalName: "regime_wide_range",
            tsEvent: bar.tsEvent,
            price: closeStr,
            direction: "neutral",
            metadata: meta,
          });
        } else if (curReg === -2) {
          signals.push({
            signalName: "regime_whipsaw_chop",
            tsEvent: bar.tsEvent,
            price: closeStr,
            direction: "neutral",
            metadata: meta,
          });
        } else if (curReg === -1) {
          signals.push({
            signalName: "regime_compression",
            tsEvent: bar.tsEvent,
            price: closeStr,
            direction: "neutral",
            metadata: meta,
          });
        }
      }

      if (bftrResolvedCount[i]! >= 3) {
        const curBand: "low" | "mid" | "healthy" = bf.lt(BFTR_LOW_TH)
          ? "low"
          : bf.gte(BFTR_EXP_TH)
            ? "healthy"
            : "mid";
        if (curBand !== prevBftrBand) {
          if (curBand === "low") {
            signals.push({
              signalName: "regime_bftr_low",
              tsEvent: bar.tsEvent,
              price: closeStr,
              direction: "neutral",
              metadata: meta,
            });
          } else if (curBand === "healthy" && prevBftrBand === "low") {
            signals.push({
              signalName: "regime_bftr_healthy",
              tsEvent: bar.tsEvent,
              price: closeStr,
              direction: "neutral",
              metadata: meta,
            });
          }
          prevBftrBand = curBand;
        }
      }
    }

    return {
      series: {
        regimeCode: regimePoints,
        bftr: bftrPoints,
        cleanScore: cleanPoints,
        volRatio: volRatioPoints,
      },
      overlays: [],
      signals,
    };
  },
};

export const plugin = marketRegimePlugin;
export default marketRegimePlugin;
