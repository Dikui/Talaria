import { Decimal } from "decimal.js";
import {
  addDec,
  assertDecimalStr,
  cmpDec,
  subDec,
  type BarRecord,
  type DecimalStr,
} from "@talaria/types";
import type {
  PluginComputedResult,
  PluginManifest,
  PluginReadonlyContext,
  PluginSignalEmission,
  TalariaPlugin,
} from "@talaria/plugin-sdk";

export const PLUGIN_STRUCTURE_TOUCH_ID = "signal.structure-touch" as const;

export interface StructureTouchParams {
  readonly confirmBars?: number;
  readonly tolerancePct?: DecimalStr;
  readonly minGapPct?: DecimalStr;
}

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

const DEFAULT_CONFIRM_BARS = 3;
const MIN_CONFIRM_BARS = 1;
const MAX_CONFIRM_BARS = 50;
const DEFAULT_TOLERANCE_PCT = assertDecimalStr("0.05");
const MAX_TOLERANCE_PCT = assertDecimalStr("10");
const DEFAULT_MIN_GAP_PCT = assertDecimalStr("0");
const MAX_MIN_GAP_PCT = assertDecimalStr("100");

export const STRUCTURE_TOUCH_MANIFEST: PluginManifest = {
  id: PLUGIN_STRUCTURE_TOUCH_ID,
  version: "0.2.0",
  kind: "signal",
  displayName: "Structure Touch & Break",
  description:
    "Evaluates latest closed bar interaction (touch or break) against confirmed swing key levels and unfilled FVGs.",
  paramsSchema: {
    confirmBars: {
      type: "integer",
      label: "Confirmation Bars",
      description: "Number of closed bars on each side required to confirm a swing pivot.",
      defaultValue: DEFAULT_CONFIRM_BARS,
      min: MIN_CONFIRM_BARS,
      max: MAX_CONFIRM_BARS,
    },
    tolerancePct: {
      type: "decimal",
      label: "Tolerance %",
      description: "Price proximity tolerance percentage for structure touches and breaks.",
      defaultValue: DEFAULT_TOLERANCE_PCT,
      min: DEFAULT_MIN_GAP_PCT,
      max: MAX_TOLERANCE_PCT,
    },
    minGapPct: {
      type: "decimal",
      label: "Minimum FVG Gap %",
      description: "Minimum FVG width percentage considered active for touch/break signals.",
      defaultValue: DEFAULT_MIN_GAP_PCT,
      min: DEFAULT_MIN_GAP_PCT,
      max: MAX_MIN_GAP_PCT,
    },
  },
  signalsSchema: {
    structure_break_up: {
      label: "Structure Break Up",
      direction: "bullish",
      description: "Latest closed bar breaks and closes above a confirmed swing high resistance.",
    },
    structure_touch_resistance: {
      label: "Structure Touch Resistance",
      direction: "bearish",
      description: "Latest closed bar tests a confirmed swing high resistance without closing above.",
    },
    structure_break_down: {
      label: "Structure Break Down",
      direction: "bearish",
      description: "Latest closed bar breaks and closes below a confirmed swing low support.",
    },
    structure_touch_support: {
      label: "Structure Touch Support",
      direction: "bullish",
      description: "Latest closed bar tests a confirmed swing low support without closing below.",
    },
    fvg_break_bearish: {
      label: "FVG Break Bearish",
      direction: "bearish",
      description: "Latest closed bar breaks and closes below an unfilled bullish FVG.",
    },
    fvg_touch_bullish: {
      label: "FVG Touch Bullish",
      direction: "bullish",
      description: "Latest closed bar tests an unfilled bullish FVG zone.",
    },
    fvg_break_bullish: {
      label: "FVG Break Bullish",
      direction: "bullish",
      description: "Latest closed bar breaks and closes above an unfilled bearish FVG.",
    },
    fvg_touch_bearish: {
      label: "FVG Touch Bearish",
      direction: "bearish",
      description: "Latest closed bar tests an unfilled bearish FVG zone.",
    },
  },
  dataRequirements: {},
};

interface ConfirmedSwing {
  readonly kind: "high" | "low";
  readonly key: string;
  readonly price: DecimalStr;
}

interface ActiveFvg {
  readonly direction: "bullish" | "bearish";
  readonly key: string;
  readonly lowerPrice: DecimalStr;
  readonly upperPrice: DecimalStr;
}

function findConfirmedSwings(
  priorBars: readonly BarRecord[],
  instrumentId: string,
  timeframe: string,
  confirmBars: number,
): ConfirmedSwing[] {
  const swings: ConfirmedSwing[] = [];
  for (let i = confirmBars; i + confirmBars < priorBars.length; i += 1) {
    const pivot = priorBars[i]!;
    const pivotHigh = assertDecimalStr(pivot.high);
    const pivotLow = assertDecimalStr(pivot.low);
    let isHigh = true;
    let isLow = true;

    for (let offset = -confirmBars; offset <= confirmBars; offset += 1) {
      if (offset === 0) continue;
      const neighbor = priorBars[i + offset]!;
      if (isHigh && cmpDec(pivotHigh, assertDecimalStr(neighbor.high)) <= 0) {
        isHigh = false;
      }
      if (isLow && cmpDec(pivotLow, assertDecimalStr(neighbor.low)) >= 0) {
        isLow = false;
      }
      if (!isHigh && !isLow) break;
    }

    if (isHigh) {
      let broken = false;
      for (let k = i + 1; k < priorBars.length; k += 1) {
        if (cmpDec(assertDecimalStr(priorBars[k]!.close), pivotHigh) > 0) {
          broken = true;
          break;
        }
      }
      if (!broken) {
        swings.push({
          kind: "high",
          key: `swing-high:${instrumentId}:${timeframe}:${pivot.tsEvent}`,
          price: pivotHigh,
        });
      }
    }
    if (isLow) {
      let broken = false;
      for (let k = i + 1; k < priorBars.length; k += 1) {
        if (cmpDec(assertDecimalStr(priorBars[k]!.close), pivotLow) < 0) {
          broken = true;
          break;
        }
      }
      if (!broken) {
        swings.push({
          kind: "low",
          key: `swing-low:${instrumentId}:${timeframe}:${pivot.tsEvent}`,
          price: pivotLow,
        });
      }
    }
  }
  return swings;
}

function findUnfilledFvgs(
  priorBars: readonly BarRecord[],
  instrumentId: string,
  timeframe: string,
  minGapPct: InstanceType<typeof FinDecimal>,
): ActiveFvg[] {
  const fvgs: ActiveFvg[] = [];
  for (let i = 2; i < priorBars.length; i += 1) {
    const b0 = priorBars[i - 2]!;
    const b1 = priorBars[i - 1]!;
    const b2 = priorBars[i]!;

    const b0High = assertDecimalStr(b0.high);
    const b0Low = assertDecimalStr(b0.low);
    const b2High = assertDecimalStr(b2.high);
    const b2Low = assertDecimalStr(b2.low);

    if (cmpDec(b2Low, b0High) > 0) {
      const ref = new FinDecimal(b0High);
      const pct = ref.lte("0")
        ? new FinDecimal("0")
        : new FinDecimal(b2Low).minus(b0High).dividedBy(ref).times("100");
      if (pct.gte(minGapPct)) {
        let filled = false;
        for (let k = i + 1; k < priorBars.length; k += 1) {
          if (cmpDec(assertDecimalStr(priorBars[k]!.low), b0High) <= 0) {
            filled = true;
            break;
          }
        }
        if (!filled) {
          fvgs.push({
            direction: "bullish",
            key: `fvg-bullish:${instrumentId}:${timeframe}:${b1.tsEvent}`,
            lowerPrice: b0High,
            upperPrice: b2Low,
          });
        }
      }
    } else if (cmpDec(b2High, b0Low) < 0) {
      const ref = new FinDecimal(b0Low);
      const pct = ref.lte("0")
        ? new FinDecimal("0")
        : new FinDecimal(b0Low).minus(b2High).dividedBy(ref).times("100");
      if (pct.gte(minGapPct)) {
        let filled = false;
        for (let k = i + 1; k < priorBars.length; k += 1) {
          if (cmpDec(assertDecimalStr(priorBars[k]!.high), b0Low) >= 0) {
            filled = true;
            break;
          }
        }
        if (!filled) {
          fvgs.push({
            direction: "bearish",
            key: `fvg-bearish:${instrumentId}:${timeframe}:${b1.tsEvent}`,
            lowerPrice: b2High,
            upperPrice: b0Low,
          });
        }
      }
    }
  }
  return fvgs;
}

export const structureTouchPlugin: TalariaPlugin<StructureTouchParams, PluginComputedResult> = {
  manifest: STRUCTURE_TOUCH_MANIFEST,

  compute(ctx: PluginReadonlyContext, params: StructureTouchParams = {}): PluginComputedResult {
    const confirmBars = params.confirmBars ?? DEFAULT_CONFIRM_BARS;
    if (!Number.isInteger(confirmBars) || confirmBars < MIN_CONFIRM_BARS || confirmBars > MAX_CONFIRM_BARS) {
      throw new RangeError(
        `confirmBars must be an integer between ${MIN_CONFIRM_BARS} and ${MAX_CONFIRM_BARS}, got: ${confirmBars}`,
      );
    }

    const tolPctStr = assertDecimalStr(params.tolerancePct ?? DEFAULT_TOLERANCE_PCT);
    const tolPctDec = new FinDecimal(tolPctStr);
    if (tolPctDec.lt("0") || tolPctDec.gt(MAX_TOLERANCE_PCT)) {
      throw new RangeError(`tolerancePct must be between 0 and 10, got: ${tolPctStr}`);
    }

    const minGapPctStr = assertDecimalStr(params.minGapPct ?? DEFAULT_MIN_GAP_PCT);
    const minGapPctDec = new FinDecimal(minGapPctStr);
    if (minGapPctDec.lt("0") || minGapPctDec.gt(MAX_MIN_GAP_PCT)) {
      throw new RangeError(`minGapPct must be between 0 and 100, got: ${minGapPctStr}`);
    }

    const bars = ctx.bars
      .filter((bar) => bar.isClosed && bar.tsAvailable <= ctx.cutoffTs)
      .slice()
      .sort((a, b) => a.tsEvent - b.tsEvent);

    if (bars.length < 2) {
      return { signals: [] };
    }

    const priorBars = bars.slice(0, -1);
    const prevBar = priorBars[priorBars.length - 1]!;
    const lastBar = bars[bars.length - 1]!;

    const lastHigh = assertDecimalStr(lastBar.high);
    const lastLow = assertDecimalStr(lastBar.low);
    const lastClose = assertDecimalStr(lastBar.close);
    const prevClose = assertDecimalStr(prevBar.close);

    const tolDec = new FinDecimal(lastClose).times(tolPctDec).dividedBy("100");
    const tolStr = assertDecimalStr(tolDec.isZero() ? "0" : tolDec.toFixed());

    const signals: PluginSignalEmission[] = [];

    const swings = findConfirmedSwings(
      priorBars,
      ctx.instrument.instrumentId,
      ctx.timeframe,
      confirmBars,
    );

    for (const swing of swings) {
      const upperBand = addDec(swing.price, tolStr);
      const lowerBand = subDec(swing.price, tolStr);

      if (swing.kind === "high") {
        if (cmpDec(prevClose, upperBand) <= 0 && cmpDec(lastClose, upperBand) > 0) {
          signals.push({
            signalName: "structure_break_up",
            tsEvent: lastBar.tsEvent,
            price: lastClose,
            direction: "bullish",
            metadata: {
              structureKind: "key_level",
              structureKey: swing.key,
              eventKind: "break",
              levelPrice: swing.price,
            },
          });
        } else if (
          cmpDec(prevClose, swing.price) <= 0 &&
          cmpDec(lastHigh, lowerBand) >= 0 &&
          cmpDec(lastLow, upperBand) <= 0 &&
          cmpDec(lastClose, upperBand) <= 0
        ) {
          signals.push({
            signalName: "structure_touch_resistance",
            tsEvent: lastBar.tsEvent,
            price: lastClose,
            direction: "bearish",
            metadata: {
              structureKind: "key_level",
              structureKey: swing.key,
              eventKind: "touch",
              levelPrice: swing.price,
            },
          });
        }
      } else {
        if (cmpDec(prevClose, lowerBand) >= 0 && cmpDec(lastClose, lowerBand) < 0) {
          signals.push({
            signalName: "structure_break_down",
            tsEvent: lastBar.tsEvent,
            price: lastClose,
            direction: "bearish",
            metadata: {
              structureKind: "key_level",
              structureKey: swing.key,
              eventKind: "break",
              levelPrice: swing.price,
            },
          });
        } else if (
          cmpDec(prevClose, swing.price) >= 0 &&
          cmpDec(lastLow, upperBand) <= 0 &&
          cmpDec(lastHigh, lowerBand) >= 0 &&
          cmpDec(lastClose, lowerBand) >= 0
        ) {
          signals.push({
            signalName: "structure_touch_support",
            tsEvent: lastBar.tsEvent,
            price: lastClose,
            direction: "bullish",
            metadata: {
              structureKind: "key_level",
              structureKey: swing.key,
              eventKind: "touch",
              levelPrice: swing.price,
            },
          });
        }
      }
    }

    const fvgs = findUnfilledFvgs(
      priorBars,
      ctx.instrument.instrumentId,
      ctx.timeframe,
      minGapPctDec,
    );

    for (const fvg of fvgs) {
      const upperBand = addDec(fvg.upperPrice, tolStr);
      const lowerBand = subDec(fvg.lowerPrice, tolStr);

      if (fvg.direction === "bullish") {
        if (cmpDec(prevClose, lowerBand) >= 0 && cmpDec(lastClose, lowerBand) < 0) {
          signals.push({
            signalName: "fvg_break_bearish",
            tsEvent: lastBar.tsEvent,
            price: lastClose,
            direction: "bearish",
            metadata: {
              structureKind: "zone",
              structureKey: fvg.key,
              eventKind: "break",
              zoneLower: fvg.lowerPrice,
              zoneUpper: fvg.upperPrice,
            },
          });
        } else if (cmpDec(lastLow, upperBand) <= 0 && cmpDec(lastHigh, lowerBand) >= 0) {
          signals.push({
            signalName: "fvg_touch_bullish",
            tsEvent: lastBar.tsEvent,
            price: lastClose,
            direction: "bullish",
            metadata: {
              structureKind: "zone",
              structureKey: fvg.key,
              eventKind: "touch",
              zoneLower: fvg.lowerPrice,
              zoneUpper: fvg.upperPrice,
            },
          });
        }
      } else {
        if (cmpDec(prevClose, upperBand) <= 0 && cmpDec(lastClose, upperBand) > 0) {
          signals.push({
            signalName: "fvg_break_bullish",
            tsEvent: lastBar.tsEvent,
            price: lastClose,
            direction: "bullish",
            metadata: {
              structureKind: "zone",
              structureKey: fvg.key,
              eventKind: "break",
              zoneLower: fvg.lowerPrice,
              zoneUpper: fvg.upperPrice,
            },
          });
        } else if (cmpDec(lastHigh, lowerBand) >= 0 && cmpDec(lastLow, upperBand) <= 0) {
          signals.push({
            signalName: "fvg_touch_bearish",
            tsEvent: lastBar.tsEvent,
            price: lastClose,
            direction: "bearish",
            metadata: {
              structureKind: "zone",
              structureKey: fvg.key,
              eventKind: "touch",
              zoneLower: fvg.lowerPrice,
              zoneUpper: fvg.upperPrice,
            },
          });
        }
      }
    }

    return { signals };
  },
};

export const plugin = structureTouchPlugin;
export default structureTouchPlugin;
