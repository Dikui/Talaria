import type {
  BarRecord,
  DerivativeKind,
  DerivativeRecord,
  PointInTimeView,
  Timeframe,
} from "@talaria/types";
import type { PluginReadonlyContext } from "./contracts.js";

const TIMEFRAME_MS_MAP: Record<Timeframe, number> = {
  "1m": 60_000,
  "3m": 180_000,
  "5m": 300_000,
  "15m": 900_000,
  "30m": 1_800_000,
  "1h": 3_600_000,
  "2h": 7_200_000,
  "4h": 14_400_000,
  "6h": 21_600_000,
  "8h": 28_800_000,
  "12h": 43_200_000,
  "1d": 86_400_000,
  "3d": 259_200_000,
  "1w": 604_800_000,
  "1M": 2_592_000_000,
};

function computeBarCloseTs(tsOpen: number, timeframe: Timeframe): number {
  if (timeframe === "1M") {
    const d = new Date(tsOpen);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  }
  return tsOpen + TIMEFRAME_MS_MAP[timeframe];
}

function binarySearchLatestAtOrBefore(
  records: readonly DerivativeRecord[],
  targetTs: number,
): DerivativeRecord | null {
  let lo = 0;
  let hi = records.length - 1;
  let match: DerivativeRecord | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const item = records[mid]!;
    if (item.tsEvent <= targetTs) {
      match = item;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return match;
}

function latestVisibleByKey<T extends { readonly tsEvent: number; readonly tsAvailable: number; readonly revision?: number }>(
  records: readonly T[],
  cutoffTs: number,
  keyFn: (record: T) => string,
  predicate: (record: T) => boolean,
): readonly T[] {
  const byKey = new Map<string, T>();
  for (const record of records) {
    if (record.tsAvailable > cutoffTs || !predicate(record)) {
      continue;
    }
    const key = keyFn(record);
    const existing = byKey.get(key);
    if (
      !existing ||
      record.tsAvailable > existing.tsAvailable ||
      (record.tsAvailable === existing.tsAvailable && (record.revision ?? 0) >= (existing.revision ?? 0))
    ) {
      byKey.set(key, Object.freeze({ ...record }));
    }
  }
  const sorted = Array.from(byKey.values()).sort((a, b) => a.tsEvent - b.tsEvent);
  return Object.freeze(sorted);
}

/**
 * Pure helper building an immutable, lookahead-free PluginReadonlyContext from a PointInTimeView.
 * Filters to closed bars and records with tsAvailable <= cutoffTs, selecting the latest visible
 * revision per event timestamp.
 */
export function createPluginReadonlyContext(view: PointInTimeView): PluginReadonlyContext {
  if (!Number.isInteger(view.cutoffTs) || view.cutoffTs < 0) {
    throw new RangeError(`Invalid PointInTimeView cutoffTs: ${view.cutoffTs}`);
  }

  const instrument = Object.freeze({ ...view.instrument });
  const bars: readonly BarRecord[] = latestVisibleByKey(
    view.bars,
    view.cutoffTs,
    (bar) => `${bar.instrumentId}:${bar.timeframe}:${bar.tsEvent}`,
    (bar) => bar.isClosed,
  );
  const derivatives: readonly DerivativeRecord[] = latestVisibleByKey(
    view.derivatives,
    view.cutoffTs,
    (item) => `${item.instrumentId}:${item.kind}:${item.tsEvent}`,
    () => true,
  );

  const derivativesByKind = new Map<DerivativeKind, readonly DerivativeRecord[]>();
  const alignedByKind = new Map<DerivativeKind, readonly (DerivativeRecord | null)[]>();

  const getDerivatives = (kind: DerivativeKind): readonly DerivativeRecord[] => {
    const cached = derivativesByKind.get(kind);
    if (cached) {
      return cached;
    }
    const filtered = Object.freeze(derivatives.filter((item) => item.kind === kind));
    derivativesByKind.set(kind, filtered);
    return filtered;
  };

  return Object.freeze({
    instrument,
    timeframe: view.timeframe,
    cutoffTs: view.cutoffTs,
    bars,
    derivatives,
    getDerivatives,
    getAlignedDerivative(kind: DerivativeKind, targetTs: number): DerivativeRecord | null {
      const effectiveTs = targetTs <= view.cutoffTs ? targetTs : view.cutoffTs;
      return binarySearchLatestAtOrBefore(getDerivatives(kind), effectiveTs);
    },
    alignDerivativesToBars(kind: DerivativeKind): readonly (DerivativeRecord | null)[] {
      const cached = alignedByKind.get(kind);
      if (cached) {
        return cached;
      }
      const series = getDerivatives(kind);
      const aligned = Object.freeze(
        bars.map((bar) => {
          const closeExclusive = computeBarCloseTs(bar.tsEvent, view.timeframe) - 1;
          const effectiveTs = closeExclusive <= view.cutoffTs ? closeExclusive : view.cutoffTs;
          return binarySearchLatestAtOrBefore(series, effectiveTs);
        }),
      );
      alignedByKind.set(kind, aligned);
      return aligned;
    },
  });
}
