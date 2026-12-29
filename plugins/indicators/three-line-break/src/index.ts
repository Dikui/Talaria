import { Decimal } from "decimal.js";
import { assertDecimalStr, type DecimalStr } from "@talaria/types";
import {
  isBarVisibleInContext,
  type ChartOverlayPrimitive,
  type PluginComputedResult,
  type PluginManifest,
  type PluginReadonlyContext,
  type PluginSeriesPoint,
  type PluginSignalEmission,
  type TalariaPlugin,
} from "@talaria/plugin-sdk";

export const PLUGIN_THREE_LINE_BREAK_ID = "indicator.three-line-break" as const;

export interface ThreeLineBreakParams {
  readonly breakLines?: number;
  readonly extremeStreak?: number;
  readonly requireConfirmLine?: boolean;
}

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

const DEFAULT_BREAK_LINES = 3;
const DEFAULT_EXTREME_STREAK = 8;
const DEFAULT_REQUIRE_CONFIRM_LINE = false;

interface TlbBlock {
  readonly color: "white" | "black";
  readonly openPrice: InstanceType<typeof FinDecimal>;
  readonly closePrice: InstanceType<typeof FinDecimal>;
  readonly tsEvent: number;
  readonly isTurnaround: boolean;
}

function validateInt(name: string, val: number, min: number, max: number): void {
  if (!Number.isInteger(val) || val < min || val > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}, got: ${val}`);
  }
}

function resolveParams(params: ThreeLineBreakParams = {}): {
  readonly breakLines: number;
  readonly extremeStreak: number;
  readonly requireConfirmLine: boolean;
} {
  const breakLines = params.breakLines ?? DEFAULT_BREAK_LINES;
  const extremeStreak = params.extremeStreak ?? DEFAULT_EXTREME_STREAK;
  const requireConfirmLine = params.requireConfirmLine ?? DEFAULT_REQUIRE_CONFIRM_LINE;

  validateInt("breakLines", breakLines, 2, 10);
  validateInt("extremeStreak", extremeStreak, 5, 15);

  return { breakLines, extremeStreak, requireConfirmLine };
}

function formatDec(val: InstanceType<typeof FinDecimal>): DecimalStr {
  return assertDecimalStr(val.isZero() ? "0" : val.toFixed());
}

function computeReversalLevel(
  blocks: readonly TlbBlock[],
  breakLines: number,
): InstanceType<typeof FinDecimal> {
  const last = blocks[blocks.length - 1]!;
  let sameCount = 0;
  for (let k = blocks.length - 1; k >= 0; k -= 1) {
    if (blocks[k]!.color === last.color) {
      sameCount += 1;
    } else {
      break;
    }
  }
  const windowCount = Math.min(breakLines, sameCount);
  let threshold = blocks[blocks.length - 1]!.openPrice;
  for (let k = blocks.length - windowCount; k < blocks.length; k += 1) {
    const candidate = blocks[k]!.openPrice;
    if (last.color === "white") {
      if (candidate.lt(threshold)) threshold = candidate;
    } else {
      if (candidate.gt(threshold)) threshold = candidate;
    }
  }
  return threshold;
}

function blockLength(block: TlbBlock): InstanceType<typeof FinDecimal> {
  return block.closePrice.minus(block.openPrice).abs();
}

export const THREE_LINE_BREAK_MANIFEST: PluginManifest = {
  id: PLUGIN_THREE_LINE_BREAK_ID,
  version: "0.1.0",
  kind: "indicator",
  displayName: "Three-Line Break State",
  description:
    "Close-only N-Line Break trend state machine projecting the active reversal threshold and classic turnaround signals onto the price chart.",
  paramsSchema: {
    breakLines: {
      type: "integer",
      label: "Break Lines (N)",
      description: "Number of consecutive same-color lines that must be broken to draw a reversal line (2-10).",
      defaultValue: DEFAULT_BREAK_LINES,
      min: 2,
      max: 10,
    },
    extremeStreak: {
      type: "integer",
      label: "Extreme Streak Alert",
      description: "Consecutive same-color blocks triggering an overbought/oversold extreme caution signal.",
      defaultValue: DEFAULT_EXTREME_STREAK,
      min: 5,
      max: 15,
    },
    requireConfirmLine: {
      type: "boolean",
      label: "Require Confirm Line",
      description: "Wait for one additional same-color block after turnaround before emitting tlb_turn_* signals.",
      defaultValue: DEFAULT_REQUIRE_CONFIRM_LINE,
    },
  },
  seriesSchema: {
    tlbTrend: {
      label: "TLB Trend (+1/-1)",
      pane: "subpane",
      style: "histogram",
    },
    tlbStreak: {
      label: "TLB Streak",
      pane: "subpane",
      style: "line",
    },
    tlbReversalLevel: {
      label: "TLB Reversal Level",
      pane: "price",
      style: "line",
    },
  },
  signalsSchema: {
    tlb_turn_bullish: {
      label: "TLB Turn Bullish (White)",
      direction: "bullish",
      description: "Three-Line Break turned bullish (or confirmed after turnaround).",
    },
    tlb_turn_bearish: {
      label: "TLB Turn Bearish (Black)",
      direction: "bearish",
      description: "Three-Line Break turned bearish (or confirmed after turnaround).",
    },
    tlb_black_shoe_white_suit_neck_buy: {
      label: "Black Shoe + White Suit + Neck",
      direction: "bullish",
      description: "Short black shoe followed by white turnaround suit and higher white neck.",
    },
    tlb_neck_black_suit_black_shoe_sell: {
      label: "Neck + Black Suit + Black Shoe",
      direction: "bearish",
      description: "Short white neck followed by black turnaround suit and lower black shoe.",
    },
    tlb_extreme_overbought: {
      label: "TLB Extreme White Streak",
      direction: "bearish",
      description: "Consecutive white TLB blocks reached extreme count; avoid chasing.",
    },
    tlb_extreme_oversold: {
      label: "TLB Extreme Black Streak",
      direction: "bullish",
      description: "Consecutive black TLB blocks reached extreme count; avoid panic selling.",
    },
  },
  dataRequirements: {},
};

export const threeLineBreakPlugin: TalariaPlugin<ThreeLineBreakParams, PluginComputedResult> = {
  manifest: THREE_LINE_BREAK_MANIFEST,

  validateParams(params: ThreeLineBreakParams = {}): void {
    resolveParams(params);
  },

  compute(ctx: PluginReadonlyContext, params: ThreeLineBreakParams = {}): PluginComputedResult {
    const resolved = resolveParams(params);

    const bars = ctx.bars
      .filter((bar) => isBarVisibleInContext(bar, ctx))
      .slice()
      .sort((a, b) => a.tsEvent - b.tsEvent);

    if (bars.length < 2) {
      return {
        series: { tlbTrend: [], tlbStreak: [], tlbReversalLevel: [] },
        overlays: [],
        signals: [],
      };
    }

    const trendPoints: PluginSeriesPoint[] = [];
    const streakPoints: PluginSeriesPoint[] = [];
    const levelPoints: PluginSeriesPoint[] = [];
    const signals: PluginSignalEmission[] = [];

    const blocks: TlbBlock[] = [];
    let anchorClose = new FinDecimal(assertDecimalStr(bars[0]!.close));
    let currentStreak = 0;
    let extremeAlerted = false;

    for (let i = 0; i < bars.length; i += 1) {
      const bar = bars[i]!;
      const closeStr = assertDecimalStr(bar.close);
      const closeDec = new FinDecimal(closeStr);

      if (blocks.length === 0) {
        if (i === 0 || closeDec.eq(anchorClose)) {
          trendPoints.push({ tsEvent: bar.tsEvent, value: null });
          streakPoints.push({ tsEvent: bar.tsEvent, value: null });
          levelPoints.push({ tsEvent: bar.tsEvent, value: null });
          continue;
        }
        const initialColor = closeDec.gt(anchorClose) ? "white" : "black";
        blocks.push({
          color: initialColor,
          openPrice: anchorClose,
          closePrice: closeDec,
          tsEvent: bar.tsEvent,
          isTurnaround: false,
        });
        currentStreak = 1;
        const rev = computeReversalLevel(blocks, resolved.breakLines);
        trendPoints.push({
          tsEvent: bar.tsEvent,
          value: assertDecimalStr(initialColor === "white" ? "1" : "-1"),
        });
        streakPoints.push({
          tsEvent: bar.tsEvent,
          value: assertDecimalStr(String(initialColor === "white" ? 1 : -1)),
        });
        levelPoints.push({ tsEvent: bar.tsEvent, value: formatDec(rev) });
        continue;
      }

      const lastBlock = blocks[blocks.length - 1]!;
      const prevRev = computeReversalLevel(blocks, resolved.breakLines);

      if (lastBlock.color === "white") {
        if (closeDec.gt(lastBlock.closePrice)) {
          blocks.push({
            color: "white",
            openPrice: lastBlock.closePrice,
            closePrice: closeDec,
            tsEvent: bar.tsEvent,
            isTurnaround: false,
          });
          currentStreak += 1;

          if (resolved.requireConfirmLine && lastBlock.isTurnaround) {
            const newRev = computeReversalLevel(blocks, resolved.breakLines);
            signals.push({
              signalName: "tlb_turn_bullish",
              tsEvent: bar.tsEvent,
              price: closeStr,
              direction: "bullish",
              metadata: {
                patternFamily: "tlb",
                confirmationState: "confirmed",
                invalidationPrice: formatDec(newRev),
                trendContext: "uptrend",
              },
            });
          }

          // Check Black Shoe + White Suit + Neck
          if (blocks.length >= 3) {
            const shoe = blocks[blocks.length - 3]!;
            const suit = blocks[blocks.length - 2]!;
            const neck = blocks[blocks.length - 1]!;
            if (
              shoe.color === "black" &&
              suit.color === "white" &&
              suit.isTurnaround &&
              neck.color === "white" &&
              blockLength(shoe).lte(blockLength(suit))
            ) {
              const newRev = computeReversalLevel(blocks, resolved.breakLines);
              signals.push({
                signalName: "tlb_black_shoe_white_suit_neck_buy",
                tsEvent: bar.tsEvent,
                price: closeStr,
                direction: "bullish",
                metadata: {
                  patternFamily: "tlb",
                  confirmationState: "confirmed",
                  invalidationPrice: formatDec(newRev),
                  trendContext: "uptrend",
                },
              });
            }
          }

          if (!extremeAlerted && currentStreak >= resolved.extremeStreak) {
            extremeAlerted = true;
            const newRev = computeReversalLevel(blocks, resolved.breakLines);
            signals.push({
              signalName: "tlb_extreme_overbought",
              tsEvent: bar.tsEvent,
              price: closeStr,
              direction: "bearish",
              metadata: {
                patternFamily: "tlb",
                confirmationState: "confirmed",
                invalidationPrice: formatDec(newRev),
                trendContext: "uptrend",
                streak: String(currentStreak),
              },
            });
          }
        } else if (closeDec.lt(prevRev)) {
          blocks.push({
            color: "black",
            openPrice: lastBlock.openPrice,
            closePrice: closeDec,
            tsEvent: bar.tsEvent,
            isTurnaround: true,
          });
          currentStreak = 1;
          extremeAlerted = false;

          if (!resolved.requireConfirmLine) {
            const newRev = computeReversalLevel(blocks, resolved.breakLines);
            signals.push({
              signalName: "tlb_turn_bearish",
              tsEvent: bar.tsEvent,
              price: closeStr,
              direction: "bearish",
              metadata: {
                patternFamily: "tlb",
                confirmationState: "confirmed",
                invalidationPrice: formatDec(newRev),
                trendContext: "downtrend",
              },
            });
          }
        }
      } else {
        if (closeDec.lt(lastBlock.closePrice)) {
          blocks.push({
            color: "black",
            openPrice: lastBlock.closePrice,
            closePrice: closeDec,
            tsEvent: bar.tsEvent,
            isTurnaround: false,
          });
          currentStreak += 1;

          if (resolved.requireConfirmLine && lastBlock.isTurnaround) {
            const newRev = computeReversalLevel(blocks, resolved.breakLines);
            signals.push({
              signalName: "tlb_turn_bearish",
              tsEvent: bar.tsEvent,
              price: closeStr,
              direction: "bearish",
              metadata: {
                patternFamily: "tlb",
                confirmationState: "confirmed",
                invalidationPrice: formatDec(newRev),
                trendContext: "downtrend",
              },
            });
          }

          // Check Neck + Black Suit + Black Shoe
          if (blocks.length >= 3) {
            const neck = blocks[blocks.length - 3]!;
            const suit = blocks[blocks.length - 2]!;
            const shoe = blocks[blocks.length - 1]!;
            if (
              neck.color === "white" &&
              suit.color === "black" &&
              suit.isTurnaround &&
              shoe.color === "black" &&
              blockLength(neck).lte(blockLength(suit))
            ) {
              const newRev = computeReversalLevel(blocks, resolved.breakLines);
              signals.push({
                signalName: "tlb_neck_black_suit_black_shoe_sell",
                tsEvent: bar.tsEvent,
                price: closeStr,
                direction: "bearish",
                metadata: {
                  patternFamily: "tlb",
                  confirmationState: "confirmed",
                  invalidationPrice: formatDec(newRev),
                  trendContext: "downtrend",
                },
              });
            }
          }

          if (!extremeAlerted && currentStreak >= resolved.extremeStreak) {
            extremeAlerted = true;
            const newRev = computeReversalLevel(blocks, resolved.breakLines);
            signals.push({
              signalName: "tlb_extreme_oversold",
              tsEvent: bar.tsEvent,
              price: closeStr,
              direction: "bullish",
              metadata: {
                patternFamily: "tlb",
                confirmationState: "confirmed",
                invalidationPrice: formatDec(newRev),
                trendContext: "downtrend",
                streak: String(currentStreak),
              },
            });
          }
        } else if (closeDec.gt(prevRev)) {
          blocks.push({
            color: "white",
            openPrice: lastBlock.openPrice,
            closePrice: closeDec,
            tsEvent: bar.tsEvent,
            isTurnaround: true,
          });
          currentStreak = 1;
          extremeAlerted = false;

          if (!resolved.requireConfirmLine) {
            const newRev = computeReversalLevel(blocks, resolved.breakLines);
            signals.push({
              signalName: "tlb_turn_bullish",
              tsEvent: bar.tsEvent,
              price: closeStr,
              direction: "bullish",
              metadata: {
                patternFamily: "tlb",
                confirmationState: "confirmed",
                invalidationPrice: formatDec(newRev),
                trendContext: "uptrend",
              },
            });
          }
        }
      }

      const activeBlock = blocks[blocks.length - 1]!;
      const rev = computeReversalLevel(blocks, resolved.breakLines);
      const sign = activeBlock.color === "white" ? 1 : -1;
      trendPoints.push({ tsEvent: bar.tsEvent, value: assertDecimalStr(String(sign)) });
      streakPoints.push({
        tsEvent: bar.tsEvent,
        value: assertDecimalStr(String(sign * currentStreak)),
      });
      levelPoints.push({ tsEvent: bar.tsEvent, value: formatDec(rev) });
    }

    const overlays: ChartOverlayPrimitive[] = [];
    if (blocks.length > 0) {
      const latestRev = formatDec(computeReversalLevel(blocks, resolved.breakLines));
      const latestBlock = blocks[blocks.length - 1]!;
      overlays.push({
        key: `tlb-reversal:${ctx.instrument.instrumentId}:${ctx.timeframe}`,
        kind: "key_level",
        title: `TLB ${resolved.breakLines}-Line Reversal (${latestRev})`,
        timeframe: ctx.timeframe,
        geometry: {
          kind: "key_level",
          price: latestRev,
          startTs: latestBlock.tsEvent,
        },
      });
    }

    return {
      series: {
        tlbTrend: trendPoints,
        tlbStreak: streakPoints,
        tlbReversalLevel: levelPoints,
      },
      overlays,
      signals,
    };
  },

  describeChartOverlays(output: PluginComputedResult): readonly ChartOverlayPrimitive[] {
    return output.overlays ?? [];
  },
};

export const plugin = threeLineBreakPlugin;
