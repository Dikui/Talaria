import type { BarRecord, Timeframe } from "@talaria/types";
import { barCloseTs, timeframeToMs } from "./decimal-normalize.js";

const DAY_MS = 86_400_000;
const THREE_DAYS_MS = 3 * DAY_MS;
const WEEK_MS = 7 * DAY_MS;
const BINANCE_3D_EPOCH_OFFSET_MS = 86_400_000;
const BINANCE_1W_EPOCH_OFFSET_MS = 345_600_000;

/**
 * Half-open UTC timestamp coverage interval `[startTs, endTs)`.
 */
export interface BarCoverageInterval {
  readonly startTs: number;
  readonly endTs: number;
}

/**
 * Normalizes and merges overlapping or adjacent `[startTs, endTs)` intervals.
 */
export function mergeCoverageIntervals(
  intervals: readonly BarCoverageInterval[],
): BarCoverageInterval[] {
  const valid: BarCoverageInterval[] = [];
  for (const item of intervals) {
    if (
      Number.isFinite(item.startTs) &&
      Number.isFinite(item.endTs) &&
      item.startTs < item.endTs
    ) {
      valid.push({ startTs: item.startTs, endTs: item.endTs });
    }
  }
  if (valid.length <= 1) {
    return valid;
  }
  valid.sort((a, b) => a.startTs - b.startTs || a.endTs - b.endTs);
  const merged: BarCoverageInterval[] = [valid[0]!];
  for (let i = 1; i < valid.length; i += 1) {
    const next = valid[i]!;
    const current = merged[merged.length - 1]!;
    if (next.startTs <= current.endTs) {
      if (next.endTs > current.endTs) {
        merged[merged.length - 1] = { startTs: current.startTs, endTs: next.endTs };
      }
    } else {
      merged.push(next);
    }
  }
  return merged;
}

/**
 * Computes `target \ merge(covered)` in ascending order.
 */
export function subtractCoverageIntervals(
  target: BarCoverageInterval,
  covered: readonly BarCoverageInterval[],
): BarCoverageInterval[] {
  if (
    !Number.isFinite(target.startTs) ||
    !Number.isFinite(target.endTs) ||
    target.startTs >= target.endTs
  ) {
    return [];
  }
  const mergedCovered = mergeCoverageIntervals(covered);
  const missing: BarCoverageInterval[] = [];
  let cursor = target.startTs;
  for (const cov of mergedCovered) {
    if (cov.endTs <= cursor) {
      continue;
    }
    if (cov.startTs >= target.endTs) {
      break;
    }
    if (cov.startTs > cursor) {
      missing.push({ startTs: cursor, endTs: Math.min(cov.startTs, target.endTs) });
    }
    cursor = Math.max(cursor, cov.endTs);
    if (cursor >= target.endTs) {
      break;
    }
  }
  if (cursor < target.endTs) {
    missing.push({ startTs: cursor, endTs: target.endTs });
  }
  return missing;
}

/**
 * Clips intervals to `[minStartTs, +inf)`, discarding intervals ending at or before `minStartTs`.
 */
export function clipCoverageIntervalsLower(
  intervals: readonly BarCoverageInterval[],
  minStartTs: number,
): BarCoverageInterval[] {
  if (!Number.isFinite(minStartTs) || minStartTs <= 0) {
    return mergeCoverageIntervals(intervals);
  }
  const clipped: BarCoverageInterval[] = [];
  for (const item of intervals) {
    if (item.endTs <= minStartTs) {
      continue;
    }
    const startTs = Math.max(item.startTs, minStartTs);
    if (startTs < item.endTs) {
      clipped.push({ startTs, endTs: item.endTs });
    }
  }
  return mergeCoverageIntervals(clipped);
}

/**
 * Derives contiguous `[tsEvent, barCloseTs)` coverage intervals from closed bars.
 */
export function deriveCoverageFromBars(
  bars: readonly Pick<BarRecord, "tsEvent" | "timeframe" | "isClosed">[],
): BarCoverageInterval[] {
  const intervals: BarCoverageInterval[] = [];
  for (const bar of bars) {
    if (!bar.isClosed) {
      continue;
    }
    const endTs = barCloseTs(bar.tsEvent, bar.timeframe);
    if (bar.tsEvent < endTs) {
      intervals.push({ startTs: bar.tsEvent, endTs });
    }
  }
  return mergeCoverageIntervals(intervals);
}

/**
 * Floors `ts` to the UTC bar open timestamp for `timeframe` (clamped at 0).
 */
export function alignBarOpenFloor(ts: number, timeframe: Timeframe): number {
  if (!Number.isFinite(ts) || ts <= 0) {
    return 0;
  }
  if (timeframe === "1M") {
    const d = new Date(ts);
    return Math.max(0, Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
  }
  if (timeframe === "1w") {
    return Math.max(
      0,
      Math.floor((ts - BINANCE_1W_EPOCH_OFFSET_MS) / WEEK_MS) * WEEK_MS +
        BINANCE_1W_EPOCH_OFFSET_MS,
    );
  }
  if (timeframe === "3d") {
    return Math.max(
      0,
      Math.floor((ts - BINANCE_3D_EPOCH_OFFSET_MS) / THREE_DAYS_MS) * THREE_DAYS_MS +
        BINANCE_3D_EPOCH_OFFSET_MS,
    );
  }
  const tfMs = timeframeToMs(timeframe);
  return Math.max(0, Math.floor(ts / tfMs) * tfMs);
}

/**
 * Exclusive upper bound (`barCloseTs`) of the latest closed bar at `cutoffTs`.
 */
export function latestClosedBarEndTs(cutoffTs: number, timeframe: Timeframe): number {
  return alignBarOpenFloor(cutoffTs, timeframe);
}

/**
 * Computes the exclusive upper bound of closed bars eligible under `(untilTs, fetchTs)`.
 */
export function computeEligibleClosedEndTs(
  untilTs: number,
  fetchTs: number,
  timeframe: Timeframe,
): number {
  if (!Number.isFinite(untilTs) || untilTs < 0 || !Number.isFinite(fetchTs) || fetchTs <= 0) {
    return 0;
  }
  const fetchClosedEnd = latestClosedBarEndTs(fetchTs, timeframe);
  const untilClosedEnd = barCloseTs(alignBarOpenFloor(untilTs, timeframe), timeframe);
  return Math.max(0, Math.min(fetchClosedEnd, untilClosedEnd));
}

/**
 * Computes a window start `barCount` bars before `endTs` (clamped at 0).
 */
export function stepBarWindowStart(
  endTs: number,
  timeframe: Timeframe,
  barCount: number,
): number {
  if (!Number.isFinite(endTs) || endTs <= 0) {
    return 0;
  }
  if (barCount <= 0) {
    return endTs;
  }
  if (timeframe === "1M") {
    const d = new Date(endTs);
    return Math.max(0, Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - barCount, 1));
  }
  return Math.max(0, endTs - barCount * timeframeToMs(timeframe));
}

/**
 * Estimates the number of bars spanned by `interval`.
 */
export function estimateBarsInInterval(
  interval: BarCoverageInterval,
  timeframe: Timeframe,
): number {
  if (interval.endTs <= interval.startTs) {
    return 0;
  }
  if (timeframe === "1M") {
    return Math.max(1, Math.ceil((interval.endTs - interval.startTs) / (28 * DAY_MS)));
  }
  return Math.max(1, Math.ceil((interval.endTs - interval.startTs) / timeframeToMs(timeframe)));
}

/**
 * Scans bars in chronological order and returns any missing `[prevClose, nextOpen)` gaps.
 */
export function findBarGaps(
  bars: readonly Pick<BarRecord, "tsEvent" | "timeframe">[],
): BarCoverageInterval[] {
  if (bars.length <= 1) {
    return [];
  }
  const sorted = [...bars].sort((a, b) => a.tsEvent - b.tsEvent);
  const gaps: BarCoverageInterval[] = [];
  for (let i = 0; i < sorted.length - 1; i += 1) {
    const prev = sorted[i]!;
    const next = sorted[i + 1]!;
    const prevClose = barCloseTs(prev.tsEvent, prev.timeframe);
    if (next.tsEvent > prevClose) {
      gaps.push({ startTs: prevClose, endTs: next.tsEvent });
    }
  }
  return gaps;
}

/**
 * Filters detected `[startTs, endTs]` (inclusive open-timestamp) bar gap windows against
 * verified exchange coverage `[startTs, endTs)` intervals, removing windows already confirmed
 * empty by a non-degraded exchange response and trimming partially covered ones.
 */
export function subtractVerifiedGapWindows(
  gapWindows: readonly { readonly startTs: number; readonly endTs: number }[],
  verifiedCoverage: readonly BarCoverageInterval[],
  timeframe: Timeframe,
): Array<{ readonly startTs: number; readonly endTs: number }> {
  if (gapWindows.length === 0 || verifiedCoverage.length === 0) {
    return gapWindows.map((g) => ({ startTs: g.startTs, endTs: g.endTs }));
  }
  const merged = mergeCoverageIntervals(verifiedCoverage);
  if (merged.length === 0) {
    return gapWindows.map((g) => ({ startTs: g.startTs, endTs: g.endTs }));
  }
  const remainingGaps: Array<{ readonly startTs: number; readonly endTs: number }> = [];
  for (const gap of gapWindows) {
    const remaining = subtractCoverageIntervals(
      { startTs: gap.startTs, endTs: gap.endTs + 1 },
      merged,
    );
    for (const rem of remaining) {
      const endTs =
        rem.endTs >= gap.endTs + 1
          ? gap.endTs
          : Math.max(
              rem.startTs,
              Math.min(gap.endTs, alignBarOpenFloor(rem.endTs - 1, timeframe)),
            );
      remainingGaps.push({ startTs: rem.startTs, endTs });
    }
  }
  return remainingGaps;
}
