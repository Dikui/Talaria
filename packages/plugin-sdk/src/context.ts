import type {
  BarRecord,
  DerivativeKind,
  DerivativeRecord,
  PointInTimeView,
} from "@talaria/types";
import type { PluginReadonlyContext } from "./contracts.js";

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

  return Object.freeze({
    instrument,
    timeframe: view.timeframe,
    cutoffTs: view.cutoffTs,
    bars,
    derivatives,
    getDerivatives(kind: DerivativeKind): readonly DerivativeRecord[] {
      const cached = derivativesByKind.get(kind);
      if (cached) {
        return cached;
      }
      const filtered = Object.freeze(derivatives.filter((item) => item.kind === kind));
      derivativesByKind.set(kind, filtered);
      return filtered;
    },
  });
}
