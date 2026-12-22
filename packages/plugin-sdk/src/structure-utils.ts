import { assertDecimalStr, cmpDec, divDec, subDec, type BarRecord, type DecimalStr } from "@talaria/types";
import { computeBarCloseTs } from "./context.js";

export type SwingPivotKind = "high" | "low";

export interface ConfirmedSwingPivot {
  readonly kind: SwingPivotKind;
  readonly price: DecimalStr;
  readonly tsEvent: number;
  readonly confirmTs: number;
  readonly pivotIndex: number;
  readonly confirmIndex: number;
}

export type MarketStructureTrend = "bullish" | "bearish" | "neutral";
export type MarketStructureBreakKind = "bos" | "choch";
export type MarketStructureBreakDirection = "bullish" | "bearish";

export interface MarketStructureBreak {
  readonly breakKind: MarketStructureBreakKind;
  readonly direction: MarketStructureBreakDirection;
  readonly priorTrend: MarketStructureTrend;
  readonly nextTrend: MarketStructureBreakDirection;
  readonly levelPrice: DecimalStr;
  readonly pivotTs: number;
  readonly confirmTs: number;
  readonly breakTs: number;
  readonly breakClose: DecimalStr;
  readonly breakBarIndex: number;
}

function validateConfirmBars(confirmBars: number): void {
  if (!Number.isInteger(confirmBars) || confirmBars < 1) {
    throw new RangeError(`confirmBars must be a positive integer >= 1, got: ${confirmBars}`);
  }
}

function normalizeClosedBars(bars: readonly BarRecord[]): readonly BarRecord[] {
  return bars
    .filter((bar) => bar.isClosed)
    .slice()
    .sort((a, b) => a.tsEvent - b.tsEvent);
}

function findConfirmedSwingPivotsFromNormalized(
  closedBars: readonly BarRecord[],
  confirmBars: number,
): readonly ConfirmedSwingPivot[] {
  const pivots: ConfirmedSwingPivot[] = [];

  for (let i = confirmBars; i + confirmBars < closedBars.length; i += 1) {
    const pivot = closedBars[i]!;
    const confirmBar = closedBars[i + confirmBars]!;
    const pivotHigh = assertDecimalStr(pivot.high);
    const pivotLow = assertDecimalStr(pivot.low);

    let isSwingHigh = true;
    let isSwingLow = true;

    for (let offset = -confirmBars; offset <= confirmBars; offset += 1) {
      if (offset === 0) continue;
      const neighbor = closedBars[i + offset]!;
      if (isSwingHigh && cmpDec(pivotHigh, assertDecimalStr(neighbor.high)) <= 0) {
        isSwingHigh = false;
      }
      if (isSwingLow && cmpDec(pivotLow, assertDecimalStr(neighbor.low)) >= 0) {
        isSwingLow = false;
      }
      if (!isSwingHigh && !isSwingLow) {
        break;
      }
    }

    if (isSwingHigh) {
      pivots.push({
        kind: "high",
        price: pivotHigh,
        tsEvent: pivot.tsEvent,
        confirmTs: confirmBar.tsEvent,
        pivotIndex: i,
        confirmIndex: i + confirmBars,
      });
    }

    if (isSwingLow) {
      pivots.push({
        kind: "low",
        price: pivotLow,
        tsEvent: pivot.tsEvent,
        confirmTs: confirmBar.tsEvent,
        pivotIndex: i,
        confirmIndex: i + confirmBars,
      });
    }
  }

  return pivots;
}

/**
 * Identifies lookahead-free swing highs and swing lows confirmed by `confirmBars` closed bars
 * on both sides. `confirmTs` is the `tsEvent` of the right-side confirmation bar.
 */
export function findConfirmedSwingPivots(
  bars: readonly BarRecord[],
  confirmBars: number,
): readonly ConfirmedSwingPivot[] {
  validateConfirmBars(confirmBars);
  return findConfirmedSwingPivotsFromNormalized(normalizeClosedBars(bars), confirmBars);
}

interface TrackedPivotState {
  readonly pivot: ConfirmedSwingPivot;
  broken: boolean;
}

/**
 * Sequentially detects Break of Structure (BOS) and Change of Character (CHoCH) events
 * using only swing pivots confirmed strictly prior to each closed bar.
 * Each swing pivot can trigger at most one structure break, guaranteeing zero repainting.
 */
export function detectMarketStructureBreaks(
  bars: readonly BarRecord[],
  confirmBars: number,
): readonly MarketStructureBreak[] {
  validateConfirmBars(confirmBars);
  const closedBars = normalizeClosedBars(bars);
  const pivots = findConfirmedSwingPivotsFromNormalized(closedBars, confirmBars);

  const breaks: MarketStructureBreak[] = [];
  let pivotCursor = 0;
  let latestHigh: TrackedPivotState | null = null;
  let latestLow: TrackedPivotState | null = null;
  let trend: MarketStructureTrend = "neutral";

  const recordBreak = (
    target: TrackedPivotState,
    direction: MarketStructureBreakDirection,
    breakTs: number,
    breakClose: DecimalStr,
    breakBarIndex: number,
  ): void => {
    const breakKind: MarketStructureBreakKind =
      trend !== "neutral" && trend !== direction ? "choch" : "bos";
    breaks.push({
      breakKind,
      direction,
      priorTrend: trend,
      nextTrend: direction,
      levelPrice: target.pivot.price,
      pivotTs: target.pivot.tsEvent,
      confirmTs: target.pivot.confirmTs,
      breakTs,
      breakClose,
      breakBarIndex,
    });
    target.broken = true;
    trend = direction;
  };

  for (let barIdx = 0; barIdx < closedBars.length; barIdx += 1) {
    const bar = closedBars[barIdx]!;
    const closePrice = assertDecimalStr(bar.close);
    const openPrice = assertDecimalStr(bar.open);

    const canBreakHigh =
      latestHigh !== null &&
      !latestHigh.broken &&
      latestHigh.pivot.confirmTs < bar.tsEvent &&
      cmpDec(closePrice, latestHigh.pivot.price) > 0;
    const canBreakLow =
      latestLow !== null &&
      !latestLow.broken &&
      latestLow.pivot.confirmTs < bar.tsEvent &&
      cmpDec(closePrice, latestLow.pivot.price) < 0;

    if (canBreakHigh && canBreakLow) {
      // Rare inverted-pivot edge case: resolve deterministically by candle polarity.
      if (cmpDec(closePrice, openPrice) >= 0) {
        recordBreak(latestHigh!, "bullish", bar.tsEvent, closePrice, barIdx);
      } else {
        recordBreak(latestLow!, "bearish", bar.tsEvent, closePrice, barIdx);
      }
    } else if (canBreakHigh) {
      recordBreak(latestHigh!, "bullish", bar.tsEvent, closePrice, barIdx);
    } else if (canBreakLow) {
      recordBreak(latestLow!, "bearish", bar.tsEvent, closePrice, barIdx);
    }

    while (pivotCursor < pivots.length && pivots[pivotCursor]!.confirmIndex <= barIdx) {
      const confirmed = pivots[pivotCursor]!;
      if (confirmed.kind === "high") {
        latestHigh = { pivot: confirmed, broken: false };
      } else {
        latestLow = { pivot: confirmed, broken: false };
      }
      pivotCursor += 1;
    }
  }

  return breaks;
}

export type FollowThroughState = "Advance" | "Hold" | "Inside" | "At level" | "Reclaim";

const ZERO = assertDecimalStr("0");

/** Input is the same ordered, closed, point-in-time series used to identify the break. */
export function observeBosFollowThrough(
  bars: readonly BarRecord[],
  event: MarketStructureBreak,
  priceTick: DecimalStr,
) {
  const observations = [];
  if (event.breakKind !== "bos") return [];
  const bullish = event.direction === "bullish";
  const distance = (to: DecimalStr, from: DecimalStr) =>
    bullish ? subDec(to, from) : subDec(from, to);
  let wasInside = false;
  for (let step = 1; step <= 3; step++) {
    const index = event.breakBarIndex + step;
    const prev = bars[index - 1];
    const bar = bars[index];
    if (!prev || !bar || !bar.isClosed) break;
    if (bar.tsEvent !== computeBarCloseTs(prev.tsEvent, prev.timeframe)) break;
    const boundary = distance(bar.close, event.levelPrice);
    const progress = distance(bar.close, prev.close);
    const side = cmpDec(boundary, ZERO);
    let state: FollowThroughState;
    if (side < 0) state = "Inside";
    else if (side === 0) state = "At level";
    else if (wasInside) state = "Reclaim";
    else state = cmpDec(progress, ZERO) > 0 ? "Advance" : "Hold";
    const extreme = bullish ? bar.low : bar.high;
    observations.push({
      step, state, tsEvent: bar.tsEvent, extreme, boundary, progress,
      body: distance(bar.close, bar.open),
      retestTicks: divDec(distance(extreme, event.levelPrice), priceTick),
    });
    // A touch alone does not undo a previous close back inside the range.
    if (side !== 0) wasInside = side < 0;
  }
  return observations;
}
