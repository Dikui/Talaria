import { Decimal } from "decimal.js";
import {
  assertDecimalStr,
  type BarRecord,
  type DecimalStr,
} from "@talaria/types";
import {
  isBarVisibleInContext,
  type PluginComputedResult,
  type PluginManifest,
  type PluginReadonlyContext,
  type PluginSignalEmission,
  type TalariaPlugin,
} from "@talaria/plugin-sdk";

export const PLUGIN_PA_PULLBACK_ID = "signal.pa-pullback" as const;

export interface PaPullbackParams {
  readonly emaLength?: number;
  readonly atrLength?: number;
  readonly maxTrendBars?: number;
  readonly maxEmaCrosses?: number;
  readonly emaZoneAtr?: DecimalStr;
}

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

type Dec = InstanceType<typeof FinDecimal>;

const ZERO = new FinDecimal("0");
const ONE = new FinDecimal("1");
const TWO = new FinDecimal("2");
const DEEP_BREAK_ATR = new FinDecimal("0.60");
const ARMED_MIN_RANGE_ATR = new FinDecimal("0.35");
const ARMED_BULL_CLOSE_POS = new FinDecimal("0.62");
const ARMED_BEAR_CLOSE_POS = new FinDecimal("0.38");
const CONFIRMED_MIN_BODY_RATIO = new FinDecimal("0.45");
const CONFIRMED_BULL_CLOSE_POS = new FinDecimal("0.60");
const CONFIRMED_BEAR_CLOSE_POS = new FinDecimal("0.40");

const DEFAULT_EMA_LENGTH = 20;
const MIN_EMA_LENGTH = 5;
const MAX_EMA_LENGTH = 200;

const DEFAULT_ATR_LENGTH = 14;
const MIN_ATR_LENGTH = 5;
const MAX_ATR_LENGTH = 100;

const DEFAULT_MAX_TREND_BARS = 16;
const MIN_MAX_TREND_BARS = 5;
const MAX_MAX_TREND_BARS = 60;

const DEFAULT_MAX_EMA_CROSSES = 3;
const MIN_MAX_EMA_CROSSES = 1;
const MAX_MAX_EMA_CROSSES = 12;

const DEFAULT_EMA_ZONE_ATR = assertDecimalStr("0.85");
const MIN_EMA_ZONE_ATR = assertDecimalStr("0.1");
const MAX_EMA_ZONE_ATR = assertDecimalStr("3");

const CONTEXT_WINDOW_BARS = 12;
const MIN_ALIGNED_CLOSE_BARS = 7;
const SLOPE_LOOKBACK_BARS = 3;

function validateIntRange(name: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(
      `PA Pullback ${name} must be an integer between ${min} and ${max}, got: ${value}`,
    );
  }
}

function resolveAndValidateParams(params: PaPullbackParams = {}): {
  readonly emaLength: number;
  readonly atrLength: number;
  readonly maxTrendBars: number;
  readonly maxEmaCrosses: number;
  readonly emaZoneAtrDec: Dec;
} {
  const emaLength = params.emaLength ?? DEFAULT_EMA_LENGTH;
  const atrLength = params.atrLength ?? DEFAULT_ATR_LENGTH;
  const maxTrendBars = params.maxTrendBars ?? DEFAULT_MAX_TREND_BARS;
  const maxEmaCrosses = params.maxEmaCrosses ?? DEFAULT_MAX_EMA_CROSSES;

  validateIntRange("emaLength", emaLength, MIN_EMA_LENGTH, MAX_EMA_LENGTH);
  validateIntRange("atrLength", atrLength, MIN_ATR_LENGTH, MAX_ATR_LENGTH);
  validateIntRange("maxTrendBars", maxTrendBars, MIN_MAX_TREND_BARS, MAX_MAX_TREND_BARS);
  validateIntRange("maxEmaCrosses", maxEmaCrosses, MIN_MAX_EMA_CROSSES, MAX_MAX_EMA_CROSSES);

  const emaZoneAtrStr = assertDecimalStr(params.emaZoneAtr ?? DEFAULT_EMA_ZONE_ATR);
  const emaZoneAtrDec = new FinDecimal(emaZoneAtrStr);
  if (emaZoneAtrDec.lt(MIN_EMA_ZONE_ATR) || emaZoneAtrDec.gt(MAX_EMA_ZONE_ATR)) {
    throw new RangeError(
      `PA Pullback emaZoneAtr must be between ${MIN_EMA_ZONE_ATR} and ${MAX_EMA_ZONE_ATR}, got: ${emaZoneAtrStr}`,
    );
  }

  return { emaLength, atrLength, maxTrendBars, maxEmaCrosses, emaZoneAtrDec };
}

function fmtDec(value: Dec): DecimalStr {
  return assertDecimalStr(value.isZero() ? "0" : value.toFixed());
}

function maxDec(a: Dec, b: Dec): Dec {
  return a.gte(b) ? a : b;
}

function minDec(a: Dec, b: Dec): Dec {
  return a.lte(b) ? a : b;
}

function computeCausalEma(closes: readonly Dec[], length: number): Array<Dec | null> {
  const out: Array<Dec | null> = Array.from({ length: closes.length }, () => null);
  if (closes.length < length) {
    return out;
  }
  let sum = ZERO;
  for (let i = 0; i < length; i += 1) {
    sum = sum.plus(closes[i]!);
  }
  const lenDec = new FinDecimal(length);
  let prev = sum.dividedBy(lenDec);
  out[length - 1] = prev;
  const k = TWO.dividedBy(new FinDecimal(length + 1));
  const oneMinusK = ONE.minus(k);
  for (let i = length; i < closes.length; i += 1) {
    prev = closes[i]!.times(k).plus(prev.times(oneMinusK));
    out[i] = prev;
  }
  return out;
}

function computeCausalWilderAtr(
  highs: readonly Dec[],
  lows: readonly Dec[],
  closes: readonly Dec[],
  length: number,
): Array<Dec | null> {
  const n = closes.length;
  const out: Array<Dec | null> = Array.from({ length: n }, () => null);
  if (n < length) {
    return out;
  }
  const trs: Dec[] = [];
  for (let i = 0; i < n; i += 1) {
    const hl = highs[i]!.minus(lows[i]!).abs();
    if (i === 0) {
      trs.push(hl);
    } else {
      const hc = highs[i]!.minus(closes[i - 1]!).abs();
      const lc = lows[i]!.minus(closes[i - 1]!).abs();
      trs.push(maxDec(hl, maxDec(hc, lc)));
    }
  }
  let sum = ZERO;
  for (let i = 0; i < length; i += 1) {
    sum = sum.plus(trs[i]!);
  }
  const lenDec = new FinDecimal(length);
  const lenMinusOne = new FinDecimal(length - 1);
  let prev = sum.dividedBy(lenDec);
  out[length - 1] = prev;
  for (let i = length; i < n; i += 1) {
    prev = prev.times(lenMinusOne).plus(trs[i]!).dividedBy(lenDec);
    out[i] = prev;
  }
  return out;
}

function countEmaCrosses(closes: readonly Dec[], ema: readonly (Dec | null)[], endIdx: number): number {
  let crosses = 0;
  let lastSign = 0;
  const start = Math.max(0, endIdx - CONTEXT_WINDOW_BARS + 1);
  for (let j = start; j <= endIdx; j += 1) {
    const e = ema[j];
    if (!e) continue;
    const diff = closes[j]!.minus(e);
    const sign = diff.gt(ZERO) ? 1 : diff.lt(ZERO) ? -1 : 0;
    if (sign !== 0) {
      if (lastSign !== 0 && sign !== lastSign) {
        crosses += 1;
      }
      lastSign = sign;
    }
  }
  return crosses;
}

function countConsecutiveSameSide(
  closes: readonly Dec[],
  ema: readonly (Dec | null)[],
  endIdx: number,
  isBull: boolean,
  cap: number,
): number {
  let count = 0;
  for (let j = endIdx; j >= 0 && count < cap; j -= 1) {
    const e = ema[j];
    if (!e) break;
    const onSide = isBull ? closes[j]!.gt(e) : closes[j]!.lt(e);
    if (!onSide) break;
    count += 1;
  }
  return count;
}

function countAlignedCloses(
  closes: readonly Dec[],
  ema: readonly (Dec | null)[],
  endIdx: number,
  isBull: boolean,
): number {
  let count = 0;
  const start = Math.max(0, endIdx - CONTEXT_WINDOW_BARS + 1);
  for (let j = start; j <= endIdx; j += 1) {
    const e = ema[j];
    if (!e) continue;
    if (isBull ? closes[j]!.gte(e) : closes[j]!.lte(e)) {
      count += 1;
    }
  }
  return count;
}

function passesTrendContext(params: {
  readonly closes: readonly Dec[];
  readonly highs: readonly Dec[];
  readonly lows: readonly Dec[];
  readonly ema: readonly (Dec | null)[];
  readonly atr: readonly (Dec | null)[];
  readonly index: number;
  readonly isBull: boolean;
  readonly maxTrendBars: number;
  readonly maxEmaCrosses: number;
  readonly emaZoneAtrDec: Dec;
}): boolean {
  const { closes, highs, lows, ema, atr, index, isBull, maxTrendBars, maxEmaCrosses, emaZoneAtrDec } =
    params;
  if (index < CONTEXT_WINDOW_BARS - 1 || index < SLOPE_LOOKBACK_BARS) {
    return false;
  }
  const curEma = ema[index];
  const prevEma = ema[index - SLOPE_LOOKBACK_BARS];
  const curAtr = atr[index];
  if (!curEma || !prevEma || !curAtr || curAtr.lte(ZERO)) {
    return false;
  }
  if (countEmaCrosses(closes, ema, index) > maxEmaCrosses) {
    return false;
  }
  const slopeOk = isBull ? curEma.gt(prevEma) : curEma.lt(prevEma);
  if (!slopeOk) {
    return false;
  }
  if (countAlignedCloses(closes, ema, index, isBull) < MIN_ALIGNED_CLOSE_BARS) {
    return false;
  }
  if (countConsecutiveSameSide(closes, ema, index, isBull, maxTrendBars) >= maxTrendBars) {
    return false;
  }
  const zoneDist = curAtr.times(emaZoneAtrDec);
  const deepBreakDist = curAtr.times(DEEP_BREAK_ATR);
  if (isBull) {
    const pullbackLow = minDec(lows[index]!, lows[index - 1]!);
    return (
      pullbackLow.lte(curEma.plus(zoneDist)) &&
      closes[index]!.gte(curEma.minus(deepBreakDist))
    );
  }
  const pullbackHigh = maxDec(highs[index]!, highs[index - 1]!);
  return (
    pullbackHigh.gte(curEma.minus(zoneDist)) &&
    closes[index]!.lte(curEma.plus(deepBreakDist))
  );
}

function isArmedSignalBar(
  open: Dec,
  high: Dec,
  low: Dec,
  close: Dec,
  atr: Dec,
  isBull: boolean,
): boolean {
  const range = high.minus(low);
  if (range.lte(ZERO) || atr.lte(ZERO)) {
    return false;
  }
  if (range.lt(atr.times(ARMED_MIN_RANGE_ATR))) {
    return false;
  }
  const closePos = close.minus(low).dividedBy(range);
  return isBull
    ? close.gt(open) && closePos.gte(ARMED_BULL_CLOSE_POS)
    : close.lt(open) && closePos.lte(ARMED_BEAR_CLOSE_POS);
}

function isConfirmedTriggerBar(
  open: Dec,
  high: Dec,
  low: Dec,
  close: Dec,
  isBull: boolean,
): boolean {
  const range = high.minus(low);
  if (range.lte(ZERO)) {
    return false;
  }
  const bodyRatio = close.minus(open).abs().dividedBy(range);
  if (bodyRatio.lt(CONFIRMED_MIN_BODY_RATIO)) {
    return false;
  }
  const closePos = close.minus(low).dividedBy(range);
  return isBull
    ? close.gt(open) && closePos.gte(CONFIRMED_BULL_CLOSE_POS)
    : close.lt(open) && closePos.lte(CONFIRMED_BEAR_CLOSE_POS);
}

export const PA_PULLBACK_MANIFEST: PluginManifest = {
  id: PLUGIN_PA_PULLBACK_ID,
  version: "0.1.0",
  kind: "signal",
  displayName: "PA EMA20 Pullback (H1/H2 & L1/L2)",
  description:
    "Detects causal Al Brooks / FangFangTu H1/H2 bullish and L1/L2 bearish pullback signal or trigger bars near EMA20, excluding choppy ranges and extended late trends.",
  paramsSchema: {
    emaLength: {
      type: "integer",
      label: "EMA Length",
      description: "Primary trend moving average period (default 20).",
      defaultValue: DEFAULT_EMA_LENGTH,
      min: MIN_EMA_LENGTH,
      max: MAX_EMA_LENGTH,
    },
    atrLength: {
      type: "integer",
      label: "ATR Length",
      description: "Wilder ATR period used for EMA value zone and bar quality checks.",
      defaultValue: DEFAULT_ATR_LENGTH,
      min: MIN_ATR_LENGTH,
      max: MAX_ATR_LENGTH,
    },
    maxTrendBars: {
      type: "integer",
      label: "Max Consecutive Trend Bars",
      description: "Upper bound on consecutive closes strictly on one side of EMA to avoid late chases.",
      defaultValue: DEFAULT_MAX_TREND_BARS,
      min: MIN_MAX_TREND_BARS,
      max: MAX_MAX_TREND_BARS,
    },
    maxEmaCrosses: {
      type: "integer",
      label: "Max EMA Crosses (12 bars)",
      description: "Maximum close crossings across EMA within the last 12 closed bars.",
      defaultValue: DEFAULT_MAX_EMA_CROSSES,
      min: MIN_MAX_EMA_CROSSES,
      max: MAX_MAX_EMA_CROSSES,
    },
    emaZoneAtr: {
      type: "decimal",
      label: "EMA Value Zone (ATR)",
      description: "Distance around EMA in ATR units that qualifies as an active pullback value zone.",
      defaultValue: DEFAULT_EMA_ZONE_ATR,
      min: MIN_EMA_ZONE_ATR,
      max: MAX_EMA_ZONE_ATR,
    },
  },
  signalsSchema: {
    pa_h1_bullish: {
      label: "Bullish H1 EMA Pullback",
      direction: "bullish",
      description: "First pullback attempt (H1) signal or trigger bar near rising EMA20.",
    },
    pa_h2_bullish: {
      label: "Bullish H2 EMA Pullback",
      direction: "bullish",
      description: "Two-legged pullback (H2) signal or trigger bar near rising EMA20.",
    },
    pa_l1_bearish: {
      label: "Bearish L1 EMA Pullback",
      direction: "bearish",
      description: "First pullback attempt (L1) signal or trigger bar near falling EMA20.",
    },
    pa_l2_bearish: {
      label: "Bearish L2 EMA Pullback",
      direction: "bearish",
      description: "Two-legged pullback (L2) signal or trigger bar near falling EMA20.",
    },
  },
  dataRequirements: {},
};

interface SideEmission {
  readonly signalName: "pa_h1_bullish" | "pa_h2_bullish" | "pa_l1_bearish" | "pa_l2_bearish";
  readonly attemptLabel: "H1" | "H2" | "L1" | "L2";
  readonly phase: "armed" | "confirmed";
  readonly signalExtreme: Dec;
}

export const paPullbackPlugin: TalariaPlugin<PaPullbackParams, PluginComputedResult> = {
  manifest: PA_PULLBACK_MANIFEST,

  validateParams(params: PaPullbackParams = {}): void {
    resolveAndValidateParams(params);
  },

  compute(ctx: PluginReadonlyContext, params: PaPullbackParams = {}): PluginComputedResult {
    const { emaLength, atrLength, maxTrendBars, maxEmaCrosses, emaZoneAtrDec } =
      resolveAndValidateParams(params);

    const bars: readonly BarRecord[] = ctx.bars
      .filter((bar) => isBarVisibleInContext(bar, ctx))
      .slice()
      .sort((a, b) => a.tsEvent - b.tsEvent);

    const warmup = emaLength > atrLength ? emaLength : atrLength;
    const minBars = warmup + CONTEXT_WINDOW_BARS;
    if (bars.length < minBars) {
      return { signals: [] };
    }

    const opens = bars.map((b) => new FinDecimal(b.open));
    const highs = bars.map((b) => new FinDecimal(b.high));
    const lows = bars.map((b) => new FinDecimal(b.low));
    const closes = bars.map((b) => new FinDecimal(b.close));

    const ema = computeCausalEma(closes, emaLength);
    const atr = computeCausalWilderAtr(highs, lows, closes, atrLength);

    let bullExtreme = highs[0]!;
    let bullCount = 0;
    let bullReady = false;
    let bullEmittedAttempt = 0;

    let bearExtreme = lows[0]!;
    let bearCount = 0;
    let bearReady = false;
    let bearEmittedAttempt = 0;

    const lastIndex = bars.length - 1;
    const signals: PluginSignalEmission[] = [];

    for (let i = 1; i <= lastIndex; i += 1) {
      const high = highs[i]!;
      const low = lows[i]!;
      const prevHigh = highs[i - 1]!;
      const prevLow = lows[i - 1]!;
      const open = opens[i]!;
      const close = closes[i]!;

      const bullAdvance = high.gt(prevHigh);
      const bullRetreat = low.lt(prevLow);
      let bullTriggeredAttempt = 0;

      if (bullAdvance && bullRetreat) {
        bullReady = false;
        bullCount = 0;
        bullEmittedAttempt = 0;
        if (high.gt(bullExtreme)) {
          bullExtreme = high;
        }
      } else {
        if (bullRetreat) {
          bullReady = true;
        }
        if (bullReady && bullAdvance) {
          bullCount += 1;
          bullReady = false;
          bullTriggeredAttempt = bullCount;
        }
        if (high.gt(bullExtreme)) {
          bullExtreme = high;
          bullCount = 0;
          bullReady = false;
          bullEmittedAttempt = 0;
          bullTriggeredAttempt = 0;
        }
      }

      const bearAdvance = low.lt(prevLow);
      const bearRetreat = high.gt(prevHigh);
      let bearTriggeredAttempt = 0;

      if (bearAdvance && bearRetreat) {
        bearReady = false;
        bearCount = 0;
        bearEmittedAttempt = 0;
        if (low.lt(bearExtreme)) {
          bearExtreme = low;
        }
      } else {
        if (bearRetreat) {
          bearReady = true;
        }
        if (bearReady && bearAdvance) {
          bearCount += 1;
          bearReady = false;
          bearTriggeredAttempt = bearCount;
        }
        if (low.lt(bearExtreme)) {
          bearExtreme = low;
          bearCount = 0;
          bearReady = false;
          bearEmittedAttempt = 0;
          bearTriggeredAttempt = 0;
        }
      }

      const curEma = ema[i];
      const curAtr = atr[i];
      if (i < warmup - 1 || !curEma || !curAtr || curAtr.lte(ZERO)) {
        continue;
      }

      const bullEmission = ((): SideEmission | null => {
        const ctxOk = passesTrendContext({
          closes,
          highs,
          lows,
          ema,
          atr,
          index: i,
          isBull: true,
          maxTrendBars,
          maxEmaCrosses,
          emaZoneAtrDec,
        });
        if (!ctxOk) return null;

        const nextAttempt = bullCount + 1;
        if (
          bullReady &&
          (nextAttempt === 1 || nextAttempt === 2) &&
          bullEmittedAttempt !== nextAttempt &&
          isArmedSignalBar(open, high, low, close, curAtr, true)
        ) {
          bullEmittedAttempt = nextAttempt;
          return {
            signalName: nextAttempt === 1 ? "pa_h1_bullish" : "pa_h2_bullish",
            attemptLabel: nextAttempt === 1 ? "H1" : "H2",
            phase: "armed",
            signalExtreme: high,
          };
        }
        if (
          (bullTriggeredAttempt === 1 || bullTriggeredAttempt === 2) &&
          bullEmittedAttempt !== bullTriggeredAttempt &&
          isConfirmedTriggerBar(open, high, low, close, true)
        ) {
          bullEmittedAttempt = bullTriggeredAttempt;
          return {
            signalName: bullTriggeredAttempt === 1 ? "pa_h1_bullish" : "pa_h2_bullish",
            attemptLabel: bullTriggeredAttempt === 1 ? "H1" : "H2",
            phase: "confirmed",
            signalExtreme: high,
          };
        }
        return null;
      })();

      const bearEmission = ((): SideEmission | null => {
        const ctxOk = passesTrendContext({
          closes,
          highs,
          lows,
          ema,
          atr,
          index: i,
          isBull: false,
          maxTrendBars,
          maxEmaCrosses,
          emaZoneAtrDec,
        });
        if (!ctxOk) return null;

        const nextAttempt = bearCount + 1;
        if (
          bearReady &&
          (nextAttempt === 1 || nextAttempt === 2) &&
          bearEmittedAttempt !== nextAttempt &&
          isArmedSignalBar(open, high, low, close, curAtr, false)
        ) {
          bearEmittedAttempt = nextAttempt;
          return {
            signalName: nextAttempt === 1 ? "pa_l1_bearish" : "pa_l2_bearish",
            attemptLabel: nextAttempt === 1 ? "L1" : "L2",
            phase: "armed",
            signalExtreme: low,
          };
        }
        if (
          (bearTriggeredAttempt === 1 || bearTriggeredAttempt === 2) &&
          bearEmittedAttempt !== bearTriggeredAttempt &&
          isConfirmedTriggerBar(open, high, low, close, false)
        ) {
          bearEmittedAttempt = bearTriggeredAttempt;
          return {
            signalName: bearTriggeredAttempt === 1 ? "pa_l1_bearish" : "pa_l2_bearish",
            attemptLabel: bearTriggeredAttempt === 1 ? "L1" : "L2",
            phase: "confirmed",
            signalExtreme: low,
          };
        }
        return null;
      })();

      if (i === lastIndex) {
        const curBar = bars[i]!;
        if (bullEmission) {
          signals.push({
            signalName: bullEmission.signalName,
            tsEvent: curBar.tsEvent,
            price: assertDecimalStr(curBar.close),
            direction: "bullish",
            metadata: {
              attempt: bullEmission.attemptLabel,
              phase: bullEmission.phase,
              ema: fmtDec(curEma),
              atr: fmtDec(curAtr),
              signalExtreme: fmtDec(bullEmission.signalExtreme),
              structureKey: `pa-pullback:${bullEmission.attemptLabel}:${ctx.instrument.instrumentId}:${ctx.timeframe}:${curBar.tsEvent}`,
            },
          });
        }
        if (bearEmission) {
          signals.push({
            signalName: bearEmission.signalName,
            tsEvent: curBar.tsEvent,
            price: assertDecimalStr(curBar.close),
            direction: "bearish",
            metadata: {
              attempt: bearEmission.attemptLabel,
              phase: bearEmission.phase,
              ema: fmtDec(curEma),
              atr: fmtDec(curAtr),
              signalExtreme: fmtDec(bearEmission.signalExtreme),
              structureKey: `pa-pullback:${bearEmission.attemptLabel}:${ctx.instrument.instrumentId}:${ctx.timeframe}:${curBar.tsEvent}`,
            },
          });
        }
      }
    }

    return { signals };
  },
};

export const plugin = paPullbackPlugin;
export default paPullbackPlugin;
