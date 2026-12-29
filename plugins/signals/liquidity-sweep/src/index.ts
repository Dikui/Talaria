import { Decimal } from "decimal.js";
import { assertDecimalStr, type BarRecord, type DecimalStr } from "@talaria/types";
import {
  detectMarketStructureBreaks,
  findConfirmedSwingPivots,
  isBarVisibleInContext,
  type ConfirmedSwingPivot,
  type MarketStructureBreak,
  type PluginComputedResult,
  type PluginManifest,
  type PluginReadonlyContext,
  type PluginSignalEmission,
  type TalariaPlugin,
} from "@talaria/plugin-sdk";

export const PLUGIN_LIQUIDITY_SWEEP_ID = "signal.liquidity-sweep" as const;

export interface LiquiditySweepParams {
  readonly confirmBars?: number;
  readonly maxReclaimBars?: number;
  readonly maxBreakAtrMult?: DecimalStr;
  readonly atrLength?: number;
  readonly chochWindowBars?: number;
  readonly requireChochOnly?: boolean;
}

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

const DEFAULT_CONFIRM_BARS = 3;
const MIN_CONFIRM_BARS = 1;
const MAX_CONFIRM_BARS = 50;

const DEFAULT_MAX_RECLAIM_BARS = 3;
const MIN_MAX_RECLAIM_BARS = 1;
const MAX_MAX_RECLAIM_BARS = 10;

const DEFAULT_MAX_BREAK_ATR_MULT = assertDecimalStr("0.5");
const MIN_MAX_BREAK_ATR_MULT = assertDecimalStr("0");
const MAX_MAX_BREAK_ATR_MULT = assertDecimalStr("3");

const DEFAULT_ATR_LENGTH = 14;
const MIN_ATR_LENGTH = 5;
const MAX_ATR_LENGTH = 50;

const DEFAULT_CHOCH_WINDOW_BARS = 6;
const MIN_CHOCH_WINDOW_BARS = 1;
const MAX_CHOCH_WINDOW_BARS = 30;

const DEFAULT_REQUIRE_CHOCH_ONLY = false;

interface ResolvedParams {
  readonly confirmBars: number;
  readonly maxReclaimBars: number;
  readonly maxBreakAtrMult: InstanceType<typeof FinDecimal>;
  readonly atrLength: number;
  readonly chochWindowBars: number;
  readonly requireChochOnly: boolean;
}

interface TrackedLevel {
  readonly pivot: ConfirmedSwingPivot;
  readonly priceDec: InstanceType<typeof FinDecimal>;
  breachStartIdx: number | null;
  sweepExtreme: InstanceType<typeof FinDecimal> | null;
  sweepExtremeStr: DecimalStr | null;
  consumed: boolean;
}

interface SweepReclaimEvent {
  readonly side: "low" | "high";
  readonly expectedBias: "bullish" | "bearish";
  readonly levelPrice: DecimalStr;
  readonly sweepExtremePrice: DecimalStr;
  readonly reclaimBars: number;
  readonly reclaimIndex: number;
}

export const LIQUIDITY_SWEEP_MANIFEST: PluginManifest = {
  id: PLUGIN_LIQUIDITY_SWEEP_ID,
  version: "0.1.0",
  kind: "signal",
  displayName: "Liquidity Sweep Reclaim & CHoCH",
  description:
    "Detects liquidity sweeps beyond confirmed swing levels that reclaim back inside range within N bars (neutral wake-up event), followed by directional structure-break confirmation.",
  paramsSchema: {
    confirmBars: {
      type: "integer",
      label: "Confirmation Bars",
      description: "Number of closed bars required on each side of a swing pivot.",
      defaultValue: DEFAULT_CONFIRM_BARS,
      min: MIN_CONFIRM_BARS,
      max: MAX_CONFIRM_BARS,
    },
    maxReclaimBars: {
      type: "integer",
      label: "Max Reclaim Bars",
      description: "Maximum closed bars allowed to reclaim inside the swept swing level.",
      defaultValue: DEFAULT_MAX_RECLAIM_BARS,
      min: MIN_MAX_RECLAIM_BARS,
      max: MAX_MAX_RECLAIM_BARS,
    },
    maxBreakAtrMult: {
      type: "decimal",
      label: "Max Breach (ATR Mult)",
      description: "Maximum closed breach beyond the swept level in ATR multiples while awaiting reclaim.",
      defaultValue: DEFAULT_MAX_BREAK_ATR_MULT,
      min: MIN_MAX_BREAK_ATR_MULT,
      max: MAX_MAX_BREAK_ATR_MULT,
    },
    atrLength: {
      type: "integer",
      label: "ATR Length",
      description: "Lookback length for causal ATR volatility normalization.",
      defaultValue: DEFAULT_ATR_LENGTH,
      min: MIN_ATR_LENGTH,
      max: MAX_ATR_LENGTH,
    },
    chochWindowBars: {
      type: "integer",
      label: "CHoCH Window Bars",
      description: "Maximum closed bars after a sweep reclaim for a directional structure break confirmation.",
      defaultValue: DEFAULT_CHOCH_WINDOW_BARS,
      min: MIN_CHOCH_WINDOW_BARS,
      max: MAX_CHOCH_WINDOW_BARS,
    },
    requireChochOnly: {
      type: "boolean",
      label: "Require Reversal CHoCH Only",
      description:
        "When false, any opposing swing structure break (BOS pullback sweep or reversal CHoCH) confirms sweep_choch_*; when true, requires strict breakKind === 'choch'.",
      defaultValue: DEFAULT_REQUIRE_CHOCH_ONLY,
    },
  },
  signalsSchema: {
    sweep_reclaim: {
      label: "Sweep Reclaim (Wake-up)",
      direction: "neutral",
      description:
        "Price pierced a confirmed swing high/low and reclaimed back inside on close within maxReclaimBars.",
    },
    sweep_choch_bullish: {
      label: "Bullish Sweep + CHoCH",
      direction: "bullish",
      description:
        "After sweeping and reclaiming a swing low, price closes above a confirmed swing high within chochWindowBars.",
    },
    sweep_choch_bearish: {
      label: "Bearish Sweep + CHoCH",
      direction: "bearish",
      description:
        "After sweeping and reclaiming a swing high, price closes below a confirmed swing low within chochWindowBars.",
    },
  },
  dataRequirements: {},
};

function validateInt(name: string, val: number, min: number, max: number): void {
  if (!Number.isInteger(val) || val < min || val > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}, got: ${val}`);
  }
}

function validateDec(
  name: string,
  raw: DecimalStr,
  minStr: DecimalStr,
  maxStr: DecimalStr,
): InstanceType<typeof FinDecimal> {
  const normalized = assertDecimalStr(raw);
  const val = new FinDecimal(normalized);
  if (val.lt(minStr) || val.gt(maxStr)) {
    throw new RangeError(`${name} must be between ${minStr} and ${maxStr}, got: ${normalized}`);
  }
  return val;
}

function resolveAndValidateParams(params: LiquiditySweepParams = {}): ResolvedParams {
  const confirmBars = params.confirmBars ?? DEFAULT_CONFIRM_BARS;
  const maxReclaimBars = params.maxReclaimBars ?? DEFAULT_MAX_RECLAIM_BARS;
  const atrLength = params.atrLength ?? DEFAULT_ATR_LENGTH;
  const chochWindowBars = params.chochWindowBars ?? DEFAULT_CHOCH_WINDOW_BARS;
  const requireChochOnly = params.requireChochOnly ?? DEFAULT_REQUIRE_CHOCH_ONLY;

  validateInt("confirmBars", confirmBars, MIN_CONFIRM_BARS, MAX_CONFIRM_BARS);
  validateInt("maxReclaimBars", maxReclaimBars, MIN_MAX_RECLAIM_BARS, MAX_MAX_RECLAIM_BARS);
  validateInt("atrLength", atrLength, MIN_ATR_LENGTH, MAX_ATR_LENGTH);
  validateInt("chochWindowBars", chochWindowBars, MIN_CHOCH_WINDOW_BARS, MAX_CHOCH_WINDOW_BARS);
  if (typeof requireChochOnly !== "boolean") {
    throw new RangeError(`requireChochOnly must be a boolean, got: ${String(requireChochOnly)}`);
  }

  const maxBreakAtrMult = validateDec(
    "maxBreakAtrMult",
    params.maxBreakAtrMult ?? DEFAULT_MAX_BREAK_ATR_MULT,
    MIN_MAX_BREAK_ATR_MULT,
    MAX_MAX_BREAK_ATR_MULT,
  );

  return {
    confirmBars,
    maxReclaimBars,
    maxBreakAtrMult,
    atrLength,
    chochWindowBars,
    requireChochOnly,
  };
}

function computeCausalAtr(
  bars: readonly BarRecord[],
  atrLength: number,
): readonly InstanceType<typeof FinDecimal>[] {
  const trueRanges: InstanceType<typeof FinDecimal>[] = [];
  const atrs: InstanceType<typeof FinDecimal>[] = [];

  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i]!;
    const h = new FinDecimal(assertDecimalStr(bar.high));
    const l = new FinDecimal(assertDecimalStr(bar.low));
    const hl = h.minus(l);
    let tr: InstanceType<typeof FinDecimal>;
    if (i === 0) {
      tr = hl;
    } else {
      const pc = new FinDecimal(assertDecimalStr(bars[i - 1]!.close));
      tr = FinDecimal.max(hl, h.minus(pc).abs(), l.minus(pc).abs());
    }
    trueRanges.push(tr);

    const start = Math.max(0, i - atrLength + 1);
    const count = i - start + 1;
    let sumTr = new FinDecimal("0");
    for (let k = start; k <= i; k += 1) {
      sumTr = sumTr.plus(trueRanges[k]!);
    }
    atrs.push(sumTr.dividedBy(String(count)));
  }
  return atrs;
}

export const liquiditySweepPlugin: TalariaPlugin<LiquiditySweepParams, PluginComputedResult> = {
  manifest: LIQUIDITY_SWEEP_MANIFEST,

  validateParams(params: LiquiditySweepParams = {}): void {
    resolveAndValidateParams(params);
  },

  compute(ctx: PluginReadonlyContext, params: LiquiditySweepParams = {}): PluginComputedResult {
    const resolved = resolveAndValidateParams(params);

    const bars = ctx.bars
      .filter((bar) => isBarVisibleInContext(bar, ctx))
      .slice()
      .sort((a, b) => a.tsEvent - b.tsEvent);

    if (bars.length < 2) {
      return { signals: [] };
    }

    const atrs = computeCausalAtr(bars, resolved.atrLength);
    const pivots = findConfirmedSwingPivots(bars, resolved.confirmBars);
    const breaks = detectMarketStructureBreaks(bars, resolved.confirmBars);

    const breaksByBar = new Map<number, MarketStructureBreak[]>();
    for (const brk of breaks) {
      const arr = breaksByBar.get(brk.breakBarIndex);
      if (arr) arr.push(brk);
      else breaksByBar.set(brk.breakBarIndex, [brk]);
    }

    let lowLevels: TrackedLevel[] = [];
    let highLevels: TrackedLevel[] = [];
    let pivotCursor = 0;

    let pendingBullishSweep: SweepReclaimEvent | null = null;
    let pendingBearishSweep: SweepReclaimEvent | null = null;

    const signals: PluginSignalEmission[] = [];

    for (let i = 0; i < bars.length; i += 1) {
      const bar = bars[i]!;
      const barHighStr = assertDecimalStr(bar.high);
      const barLowStr = assertDecimalStr(bar.low);
      const barCloseStr = assertDecimalStr(bar.close);
      const barHigh = new FinDecimal(barHighStr);
      const barLow = new FinDecimal(barLowStr);
      const barClose = new FinDecimal(barCloseStr);
      const maxBreachDist = atrs[i]!.times(resolved.maxBreakAtrMult);

      let barBullishReclaim: SweepReclaimEvent | null = null;
      let barBearishReclaim: SweepReclaimEvent | null = null;

      for (const lvl of lowLevels) {
        if (lvl.consumed) continue;
        if (lvl.breachStartIdx === null) {
          if (barLow.lt(lvl.priceDec)) {
            if (barClose.gt(lvl.priceDec)) {
              lvl.consumed = true;
              barBullishReclaim = {
                side: "low",
                expectedBias: "bullish",
                levelPrice: lvl.pivot.price,
                sweepExtremePrice: barLowStr,
                reclaimBars: 1,
                reclaimIndex: i,
              };
            } else {
              const breachDist = lvl.priceDec.minus(barClose);
              if (resolved.maxReclaimBars > 1 && breachDist.lte(maxBreachDist)) {
                lvl.breachStartIdx = i;
                lvl.sweepExtreme = barLow;
                lvl.sweepExtremeStr = barLowStr;
              } else {
                lvl.consumed = true;
              }
            }
          }
        } else {
          if (barLow.lt(lvl.sweepExtreme!)) {
            lvl.sweepExtreme = barLow;
            lvl.sweepExtremeStr = barLowStr;
          }
          const elapsed = i - lvl.breachStartIdx + 1;
          if (elapsed <= resolved.maxReclaimBars && barClose.gt(lvl.priceDec)) {
            lvl.consumed = true;
            barBullishReclaim = {
              side: "low",
              expectedBias: "bullish",
              levelPrice: lvl.pivot.price,
              sweepExtremePrice: lvl.sweepExtremeStr!,
              reclaimBars: elapsed,
              reclaimIndex: i,
            };
          } else if (
            elapsed >= resolved.maxReclaimBars ||
            lvl.priceDec.minus(barClose).gt(maxBreachDist)
          ) {
            lvl.consumed = true;
          }
        }
      }

      for (const lvl of highLevels) {
        if (lvl.consumed) continue;
        if (lvl.breachStartIdx === null) {
          if (barHigh.gt(lvl.priceDec)) {
            if (barClose.lt(lvl.priceDec)) {
              lvl.consumed = true;
              barBearishReclaim = {
                side: "high",
                expectedBias: "bearish",
                levelPrice: lvl.pivot.price,
                sweepExtremePrice: barHighStr,
                reclaimBars: 1,
                reclaimIndex: i,
              };
            } else {
              const breachDist = barClose.minus(lvl.priceDec);
              if (resolved.maxReclaimBars > 1 && breachDist.lte(maxBreachDist)) {
                lvl.breachStartIdx = i;
                lvl.sweepExtreme = barHigh;
                lvl.sweepExtremeStr = barHighStr;
              } else {
                lvl.consumed = true;
              }
            }
          }
        } else {
          if (barHigh.gt(lvl.sweepExtreme!)) {
            lvl.sweepExtreme = barHigh;
            lvl.sweepExtremeStr = barHighStr;
          }
          const elapsed = i - lvl.breachStartIdx + 1;
          if (elapsed <= resolved.maxReclaimBars && barClose.lt(lvl.priceDec)) {
            lvl.consumed = true;
            barBearishReclaim = {
              side: "high",
              expectedBias: "bearish",
              levelPrice: lvl.pivot.price,
              sweepExtremePrice: lvl.sweepExtremeStr!,
              reclaimBars: elapsed,
              reclaimIndex: i,
            };
          } else if (
            elapsed >= resolved.maxReclaimBars ||
            barClose.minus(lvl.priceDec).gt(maxBreachDist)
          ) {
            lvl.consumed = true;
          }
        }
      }

      lowLevels = lowLevels.filter((l) => !l.consumed);
      highLevels = highLevels.filter((l) => !l.consumed);

      if (barBullishReclaim !== null) {
        pendingBullishSweep = barBullishReclaim;
        signals.push({
          signalName: "sweep_reclaim",
          tsEvent: bar.tsEvent,
          price: barCloseStr,
          direction: "neutral",
          metadata: {
            sweptSide: barBullishReclaim.side,
            expectedBias: barBullishReclaim.expectedBias,
            levelPrice: barBullishReclaim.levelPrice,
            sweepExtremePrice: barBullishReclaim.sweepExtremePrice,
            reclaimBars: String(barBullishReclaim.reclaimBars),
          },
        });
      }

      if (barBearishReclaim !== null) {
        pendingBearishSweep = barBearishReclaim;
        signals.push({
          signalName: "sweep_reclaim",
          tsEvent: bar.tsEvent,
          price: barCloseStr,
          direction: "neutral",
          metadata: {
            sweptSide: barBearishReclaim.side,
            expectedBias: barBearishReclaim.expectedBias,
            levelPrice: barBearishReclaim.levelPrice,
            sweepExtremePrice: barBearishReclaim.sweepExtremePrice,
            reclaimBars: String(barBearishReclaim.reclaimBars),
          },
        });
      }

      const barBreaks = breaksByBar.get(i);
      if (barBreaks) {
        for (const brk of barBreaks) {
          if (resolved.requireChochOnly && brk.breakKind !== "choch") {
            continue;
          }
          if (brk.direction === "bullish" && pendingBullishSweep !== null) {
            const dist = i - pendingBullishSweep.reclaimIndex;
            if (dist >= 1 && dist <= resolved.chochWindowBars) {
              signals.push({
                signalName: "sweep_choch_bullish",
                tsEvent: bar.tsEvent,
                price: barCloseStr,
                direction: "bullish",
                metadata: {
                  breakKind: brk.breakKind,
                  levelPrice: brk.levelPrice,
                  sweepLevelPrice: pendingBullishSweep.levelPrice,
                  sweepExtremePrice: pendingBullishSweep.sweepExtremePrice,
                },
              });
              pendingBullishSweep = null;
            }
          } else if (brk.direction === "bearish" && pendingBearishSweep !== null) {
            const dist = i - pendingBearishSweep.reclaimIndex;
            if (dist >= 1 && dist <= resolved.chochWindowBars) {
              signals.push({
                signalName: "sweep_choch_bearish",
                tsEvent: bar.tsEvent,
                price: barCloseStr,
                direction: "bearish",
                metadata: {
                  breakKind: brk.breakKind,
                  levelPrice: brk.levelPrice,
                  sweepLevelPrice: pendingBearishSweep.levelPrice,
                  sweepExtremePrice: pendingBearishSweep.sweepExtremePrice,
                },
              });
              pendingBearishSweep = null;
            }
          }
        }
      }

      while (pivotCursor < pivots.length && pivots[pivotCursor]!.confirmIndex <= i) {
        const pivot = pivots[pivotCursor]!;
        pivotCursor += 1;
        const entry: TrackedLevel = {
          pivot,
          priceDec: new FinDecimal(pivot.price),
          breachStartIdx: null,
          sweepExtreme: null,
          sweepExtremeStr: null,
          consumed: false,
        };
        if (pivot.kind === "low") lowLevels.push(entry);
        else highLevels.push(entry);
      }
    }

    return { signals };
  },
};

export const plugin = liquiditySweepPlugin;
export default liquiditySweepPlugin;
