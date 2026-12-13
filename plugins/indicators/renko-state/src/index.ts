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

export const PLUGIN_RENKO_STATE_ID = "indicator.renko-state" as const;

export type RenkoBrickMode = "percent" | "atr" | "fixed";

export interface RenkoStateParams {
  readonly brickMode?: RenkoBrickMode;
  readonly brickPct?: DecimalStr;
  readonly atrLength?: number;
  readonly atrMult?: DecimalStr;
  readonly brickFixed?: DecimalStr;
}

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

const HUNDRED = new FinDecimal("100");
const FALLBACK_PCT = new FinDecimal("0.01");

const DEFAULT_BRICK_MODE: RenkoBrickMode = "percent";
const DEFAULT_BRICK_PCT = assertDecimalStr("1.0");
const DEFAULT_ATR_LENGTH = 14;
const DEFAULT_ATR_MULT = assertDecimalStr("1.0");
const DEFAULT_BRICK_FIXED = assertDecimalStr("100");

interface ResolvedRenkoParams {
  readonly brickMode: RenkoBrickMode;
  readonly brickPct: InstanceType<typeof FinDecimal>;
  readonly atrLength: number;
  readonly atrMult: InstanceType<typeof FinDecimal>;
  readonly brickFixed: InstanceType<typeof FinDecimal>;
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

function resolveParams(params: RenkoStateParams = {}): ResolvedRenkoParams {
  const brickMode = params.brickMode ?? DEFAULT_BRICK_MODE;
  if (brickMode !== "percent" && brickMode !== "atr" && brickMode !== "fixed") {
    throw new RangeError(`brickMode must be percent, atr, or fixed, got: ${String(brickMode)}`);
  }
  const atrLength = params.atrLength ?? DEFAULT_ATR_LENGTH;
  if (!Number.isInteger(atrLength) || atrLength < 5 || atrLength > 50) {
    throw new RangeError(`atrLength must be an integer between 5 and 50, got: ${atrLength}`);
  }

  const brickPct = validateDec("brickPct", params.brickPct ?? DEFAULT_BRICK_PCT, "0.05", "20");
  const atrMult = validateDec("atrMult", params.atrMult ?? DEFAULT_ATR_MULT, "0.2", "5");
  const brickFixedStr = assertDecimalStr(params.brickFixed ?? DEFAULT_BRICK_FIXED);
  const brickFixed = new FinDecimal(brickFixedStr);
  if (brickFixed.lte("0")) {
    throw new RangeError(`brickFixed must be > 0, got: ${brickFixedStr}`);
  }

  return { brickMode, brickPct, atrLength, atrMult, brickFixed };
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

function resolveBrickSize(
  resolved: ResolvedRenkoParams,
  refPrice: InstanceType<typeof FinDecimal>,
  atrVal: InstanceType<typeof FinDecimal>,
): InstanceType<typeof FinDecimal> {
  if (resolved.brickMode === "fixed") {
    return resolved.brickFixed;
  }
  if (resolved.brickMode === "atr") {
    if (atrVal.gt("0")) {
      return atrVal.times(resolved.atrMult);
    }
    const fallback = refPrice.times(FALLBACK_PCT);
    return fallback.gt("0") ? fallback : new FinDecimal("1");
  }
  const pctSize = refPrice.times(resolved.brickPct).dividedBy(HUNDRED);
  return pctSize.gt("0") ? pctSize : new FinDecimal("1");
}

export const RENKO_STATE_MANIFEST: PluginManifest = {
  id: PLUGIN_RENKO_STATE_ID,
  version: "0.1.0",
  kind: "indicator",
  displayName: "Renko State",
  description:
    "Non-repainting close-only Renko brick state machine (percent, ATR, or fixed brick size) projecting the active 2-brick flip level and reversal signals.",
  paramsSchema: {
    brickMode: {
      type: "enum",
      label: "Brick Mode",
      description: "percent uses percentage of reference brick edge; atr locks prior ATR; fixed uses absolute points.",
      defaultValue: DEFAULT_BRICK_MODE,
      options: ["percent", "atr", "fixed"],
    },
    brickPct: {
      type: "decimal",
      label: "Brick % (percent mode)",
      description: "Percentage brick size used when brickMode is percent.",
      defaultValue: DEFAULT_BRICK_PCT,
      min: assertDecimalStr("0.05"),
      max: assertDecimalStr("20"),
    },
    atrLength: {
      type: "integer",
      label: "ATR Length (atr mode)",
      description: "Lookback length used to compute ATR when brickMode is atr.",
      defaultValue: DEFAULT_ATR_LENGTH,
      min: 5,
      max: 50,
    },
    atrMult: {
      type: "decimal",
      label: "ATR Multiplier (atr mode)",
      description: "ATR multiplier for brick size when brickMode is atr.",
      defaultValue: DEFAULT_ATR_MULT,
      min: assertDecimalStr("0.2"),
      max: assertDecimalStr("5"),
    },
    brickFixed: {
      type: "decimal",
      label: "Fixed Brick Size (fixed mode)",
      description: "Fixed price unit per brick when brickMode is fixed.",
      defaultValue: DEFAULT_BRICK_FIXED,
      min: assertDecimalStr("0.000001"),
      max: assertDecimalStr("1000000"),
    },
  },
  seriesSchema: {
    renkoTrend: {
      label: "Renko Trend (+1/-1)",
      pane: "subpane",
      style: "histogram",
    },
    renkoStreak: {
      label: "Renko Streak",
      pane: "subpane",
      style: "line",
    },
    renkoReversalLevel: {
      label: "Renko Flip Level",
      pane: "price",
      style: "line",
    },
  },
  signalsSchema: {
    renko_white_brick_buy: {
      label: "Renko White Brick Flip (Buy)",
      direction: "bullish",
      description: "Renko flipped from black bricks to white bricks (price rose >= 2 bricks from trough).",
    },
    renko_black_brick_sell: {
      label: "Renko Black Brick Flip (Sell)",
      direction: "bearish",
      description: "Renko flipped from white bricks to black bricks (price dropped >= 2 bricks from peak).",
    },
  },
  dataRequirements: {},
};

export const renkoStatePlugin: TalariaPlugin<RenkoStateParams, PluginComputedResult> = {
  manifest: RENKO_STATE_MANIFEST,

  validateParams(params: RenkoStateParams = {}): void {
    resolveParams(params);
  },

  compute(ctx: PluginReadonlyContext, params: RenkoStateParams = {}): PluginComputedResult {
    const resolved = resolveParams(params);

    const bars = ctx.bars
      .filter((bar) => bar.isClosed && bar.tsAvailable <= ctx.cutoffTs)
      .slice()
      .sort((a, b) => a.tsEvent - b.tsEvent);

    if (bars.length < 2) {
      return {
        series: { renkoTrend: [], renkoStreak: [], renkoReversalLevel: [] },
        overlays: [],
        signals: [],
      };
    }

    const trs = computeTrueRanges(bars);
    const trendPoints: PluginSeriesPoint[] = [];
    const streakPoints: PluginSeriesPoint[] = [];
    const levelPoints: PluginSeriesPoint[] = [];
    const signals: PluginSignalEmission[] = [];

    const anchor = new FinDecimal(assertDecimalStr(bars[0]!.close));
    let direction: "white" | "black" | null = null;
    let brickLow = anchor;
    let brickHigh = anchor;
    let activeBrickSize = resolveBrickSize(resolved, anchor, trs[0]!);
    let streak = 0;
    let lastTransitionTs = bars[0]!.tsEvent;

    for (let i = 0; i < bars.length; i += 1) {
      const bar = bars[i]!;
      const closeStr = assertDecimalStr(bar.close);
      const closeDec = new FinDecimal(closeStr);
      const atrVal = priorAtr(trs, i, resolved.atrLength);

      if (i === 0) {
        trendPoints.push({ tsEvent: bar.tsEvent, value: null });
        streakPoints.push({ tsEvent: bar.tsEvent, value: null });
        levelPoints.push({ tsEvent: bar.tsEvent, value: null });
        continue;
      }

      if (direction === null) {
        if (closeDec.gte(anchor.plus(activeBrickSize))) {
          direction = "white";
          while (closeDec.gte(brickHigh.plus(activeBrickSize))) {
            brickLow = brickHigh;
            brickHigh = brickHigh.plus(activeBrickSize);
            streak += 1;
            activeBrickSize = resolveBrickSize(resolved, brickHigh, atrVal);
          }
          lastTransitionTs = bar.tsEvent;
        } else if (closeDec.lte(anchor.minus(activeBrickSize))) {
          direction = "black";
          while (closeDec.lte(brickLow.minus(activeBrickSize))) {
            brickHigh = brickLow;
            brickLow = brickLow.minus(activeBrickSize);
            streak += 1;
            activeBrickSize = resolveBrickSize(resolved, brickLow, atrVal);
          }
          lastTransitionTs = bar.tsEvent;
        }
      } else if (direction === "white") {
        if (closeDec.gte(brickHigh.plus(activeBrickSize))) {
          while (closeDec.gte(brickHigh.plus(activeBrickSize))) {
            brickLow = brickHigh;
            brickHigh = brickHigh.plus(activeBrickSize);
            streak += 1;
            activeBrickSize = resolveBrickSize(resolved, brickHigh, atrVal);
          }
          lastTransitionTs = bar.tsEvent;
        } else if (closeDec.lte(brickLow.minus(activeBrickSize))) {
          direction = "black";
          streak = 0;
          while (closeDec.lte(brickLow.minus(activeBrickSize))) {
            brickHigh = brickLow;
            brickLow = brickLow.minus(activeBrickSize);
            streak += 1;
            activeBrickSize = resolveBrickSize(resolved, brickLow, atrVal);
          }
          lastTransitionTs = bar.tsEvent;
          const flipLevel = brickHigh.plus(activeBrickSize);
          signals.push({
            signalName: "renko_black_brick_sell",
            tsEvent: bar.tsEvent,
            price: closeStr,
            direction: "bearish",
            metadata: {
              patternFamily: "renko",
              confirmationState: "confirmed",
              invalidationPrice: formatDec(flipLevel),
              trendContext: "downtrend",
              brickSize: formatDec(activeBrickSize),
            },
          });
        }
      } else {
        if (closeDec.lte(brickLow.minus(activeBrickSize))) {
          while (closeDec.lte(brickLow.minus(activeBrickSize))) {
            brickHigh = brickLow;
            brickLow = brickLow.minus(activeBrickSize);
            streak += 1;
            activeBrickSize = resolveBrickSize(resolved, brickLow, atrVal);
          }
          lastTransitionTs = bar.tsEvent;
        } else if (closeDec.gte(brickHigh.plus(activeBrickSize))) {
          direction = "white";
          streak = 0;
          while (closeDec.gte(brickHigh.plus(activeBrickSize))) {
            brickLow = brickHigh;
            brickHigh = brickHigh.plus(activeBrickSize);
            streak += 1;
            activeBrickSize = resolveBrickSize(resolved, brickHigh, atrVal);
          }
          lastTransitionTs = bar.tsEvent;
          const flipLevel = brickLow.minus(activeBrickSize);
          signals.push({
            signalName: "renko_white_brick_buy",
            tsEvent: bar.tsEvent,
            price: closeStr,
            direction: "bullish",
            metadata: {
              patternFamily: "renko",
              confirmationState: "confirmed",
              invalidationPrice: formatDec(flipLevel),
              trendContext: "uptrend",
              brickSize: formatDec(activeBrickSize),
            },
          });
        }
      }

      if (direction === null) {
        trendPoints.push({ tsEvent: bar.tsEvent, value: null });
        streakPoints.push({ tsEvent: bar.tsEvent, value: null });
        levelPoints.push({ tsEvent: bar.tsEvent, value: null });
      } else {
        const sign = direction === "white" ? 1 : -1;
        const flipLevel =
          direction === "white"
            ? brickLow.minus(activeBrickSize)
            : brickHigh.plus(activeBrickSize);
        trendPoints.push({ tsEvent: bar.tsEvent, value: assertDecimalStr(String(sign)) });
        streakPoints.push({
          tsEvent: bar.tsEvent,
          value: assertDecimalStr(String(sign * streak)),
        });
        levelPoints.push({ tsEvent: bar.tsEvent, value: formatDec(flipLevel) });
      }
    }

    const overlays: ChartOverlayPrimitive[] = [];
    if (direction !== null) {
      const flipPrice = formatDec(
        direction === "white"
          ? brickLow.minus(activeBrickSize)
          : brickHigh.plus(activeBrickSize),
      );
      overlays.push({
        key: `renko-flip:${ctx.instrument.instrumentId}:${ctx.timeframe}`,
        kind: "key_level",
        title: `Renko Flip Level (${flipPrice})`,
        timeframe: ctx.timeframe,
        geometry: {
          kind: "key_level",
          price: flipPrice,
          startTs: lastTransitionTs,
        },
      });
    }

    return {
      series: {
        renkoTrend: trendPoints,
        renkoStreak: streakPoints,
        renkoReversalLevel: levelPoints,
      },
      overlays,
      signals,
    };
  },

  describeChartOverlays(output: PluginComputedResult): readonly ChartOverlayPrimitive[] {
    return output.overlays ?? [];
  },
};

export const plugin = renkoStatePlugin;
