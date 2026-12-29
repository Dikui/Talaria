import { Decimal } from "decimal.js";
import {
  assertDecimalStr,
  normalizeDecimalStr,
  type BarRecord,
  type DecimalStr,
  type DerivativeKind,
  type DerivativeRecord,
  type PointInTimeView,
  type Timeframe,
} from "@talaria/types";
import type {
  PluginComputedResult,
  PluginDataRequirements,
  PluginReadonlyContext,
  TalariaPlugin,
} from "./contracts.js";

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

const EMPTY_BARS: readonly BarRecord[] = Object.freeze([]);

export function resolveEffectivePluginDataRequirements<TParams>(
  plugin: Pick<
    TalariaPlugin<TParams, PluginComputedResult>,
    "manifest" | "resolveDataRequirements"
  >,
  params: TParams,
  primaryTimeframe: Timeframe,
): PluginDataRequirements | undefined {
  return plugin.resolveDataRequirements
    ? plugin.resolveDataRequirements(params, primaryTimeframe)
    : plugin.manifest.dataRequirements;
}

function formatFinDecimal(value: InstanceType<typeof FinDecimal>): DecimalStr {
  if (!value.isFinite()) {
    throw new RangeError(`Non-finite decimal computation result: ${value.toString()}`);
  }
  return normalizeDecimalStr(assertDecimalStr(value.isZero() ? "0" : value.toFixed()));
}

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

export function computeBarCloseTs(tsOpen: number, timeframe: Timeframe): number {
  if (timeframe === "1M") {
    const d = new Date(tsOpen);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  }
  return tsOpen + TIMEFRAME_MS_MAP[timeframe];
}

function trimFixedZeros(raw: string): string {
  return raw.includes(".") ? raw.replace(/\.?0+$/, "") : raw;
}

/**
 * Formats a positive USD DecimalStr into compact display form (`$1.5M`, `$250K`, `$850`).
 */
export function formatCompactUsd(valueStr: DecimalStr): string {
  const val = new FinDecimal(assertDecimalStr(valueStr));
  if (val.gte("1000000000")) {
    return `${trimFixedZeros(val.dividedBy("1000000000").toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2))}B`;
  }
  if (val.gte("1000000")) {
    return `${trimFixedZeros(val.dividedBy("1000000").toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2))}M`;
  }
  if (val.gte("1000")) {
    return `${trimFixedZeros(val.dividedBy("1000").toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1))}K`;
  }
  return val.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
}

function binarySearchLatestAtOrBefore<T extends { readonly tsEvent: number }>(
  records: readonly T[],
  targetTs: number,
): T | null {
  let lo = 0;
  let hi = records.length - 1;
  let match: T | null = null;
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

export function getContextRecordAvailableTs(
  record: { readonly tsAvailable: number; readonly sourceTsAvailable?: number },
  ctx: { readonly useSourceTsAvailable?: boolean },
): number {
  return ctx.useSourceTsAvailable === true
    ? (record.sourceTsAvailable ?? record.tsAvailable)
    : record.tsAvailable;
}

export function isBarVisibleInContext(
  bar: BarRecord,
  ctx: { readonly cutoffTs: number; readonly useSourceTsAvailable?: boolean },
): boolean {
  return bar.isClosed && getContextRecordAvailableTs(bar, ctx) <= ctx.cutoffTs;
}

export function isDerivativeVisibleInContext(
  record: DerivativeRecord,
  ctx: { readonly cutoffTs: number; readonly useSourceTsAvailable?: boolean },
): boolean {
  return getContextRecordAvailableTs(record, ctx) <= ctx.cutoffTs;
}

function latestVisibleByKey<
  T extends {
    readonly tsEvent: number;
    readonly tsAvailable: number;
    readonly sourceTsAvailable?: number;
    readonly revision?: number;
  },
>(
  records: readonly T[],
  cutoffTs: number,
  keyFn: (record: T) => string,
  predicate: (record: T) => boolean,
  useSourceTsAvailable = false,
): readonly T[] {
  const ctxFlag = { useSourceTsAvailable };
  const byKey = new Map<string, T>();
  for (const record of records) {
    const effAvail = getContextRecordAvailableTs(record, ctxFlag);
    if (effAvail > cutoffTs || !predicate(record)) {
      continue;
    }
    const key = keyFn(record);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, Object.freeze({ ...record }));
      continue;
    }
    const existingEffAvail = getContextRecordAvailableTs(existing, ctxFlag);
    const rev = record.revision ?? 0;
    const existingRev = existing.revision ?? 0;
    if (
      effAvail > existingEffAvail ||
      (effAvail === existingEffAvail && rev > existingRev) ||
      (effAvail === existingEffAvail &&
        rev === existingRev &&
        record.tsAvailable >= existing.tsAvailable)
    ) {
      byKey.set(key, Object.freeze({ ...record }));
    }
  }
  const sorted = Array.from(byKey.values()).sort((a, b) => a.tsEvent - b.tsEvent);
  return Object.freeze(sorted);
}

/**
 * Pure helper building an immutable, lookahead-free PluginReadonlyContext from a PointInTimeView.
 * Filters to closed bars and records with effective availability <= cutoffTs (local tsAvailable
 * by default, or sourceTsAvailable ?? tsAvailable when options.useSourceTsAvailable is true),
 * selecting the latest visible revision per event timestamp.
 */
export function createPluginReadonlyContext(
  view: PointInTimeView,
  options?: { readonly useSourceTsAvailable?: boolean },
): PluginReadonlyContext {
  if (!Number.isInteger(view.cutoffTs) || view.cutoffTs < 0) {
    throw new RangeError(`Invalid PointInTimeView cutoffTs: ${view.cutoffTs}`);
  }
  const useSourceTsAvailable = options?.useSourceTsAvailable === true;

  const instrument = Object.freeze({ ...view.instrument });
  const bars: readonly BarRecord[] = latestVisibleByKey(
    view.bars,
    view.cutoffTs,
    (bar) => `${bar.instrumentId}:${bar.timeframe}:${bar.tsEvent}`,
    (bar) => bar.isClosed,
    useSourceTsAvailable,
  );
  const derivatives: readonly DerivativeRecord[] = latestVisibleByKey(
    view.derivatives,
    view.cutoffTs,
    (item) => `${item.instrumentId}:${item.kind}:${item.granularity ?? ""}:${item.tsEvent}`,
    () => true,
    useSourceTsAvailable,
  );
  const extraTimeframeBarsByTf = new Map<Timeframe, readonly BarRecord[]>();
  if (view.extraTimeframeBars) {
    for (const [tfKey, rawBars] of Object.entries(view.extraTimeframeBars)) {
      if (!rawBars || tfKey === view.timeframe) {
        continue;
      }
      const tf = tfKey as Timeframe;
      const filtered = latestVisibleByKey(
        rawBars,
        view.cutoffTs,
        (bar) => `${bar.instrumentId}:${tf}:${bar.tsEvent}`,
        (bar) =>
          bar.timeframe === tf &&
          bar.isClosed &&
          computeBarCloseTs(bar.tsEvent, tf) <= view.cutoffTs,
        useSourceTsAvailable,
      );
      extraTimeframeBarsByTf.set(tf, filtered);
    }
  }

  const derivativesByKind = new Map<DerivativeKind, readonly DerivativeRecord[]>();
  const alignedByKind = new Map<DerivativeKind, readonly (DerivativeRecord | null)[]>();
  const barWindowsByKind = new Map<DerivativeKind, readonly (readonly DerivativeRecord[])[]>();

  const getDerivatives = (kind: DerivativeKind): readonly DerivativeRecord[] => {
    const cached = derivativesByKind.get(kind);
    if (cached) {
      return cached;
    }
    const filtered = Object.freeze(derivatives.filter((item) => item.kind === kind));
    derivativesByKind.set(kind, filtered);
    return filtered;
  };

  const alignSeriesToBars = <T extends { readonly tsEvent: number }>(
    series: readonly T[],
  ): readonly (T | null)[] =>
    Object.freeze(
      bars.map((bar) => {
        const closeExclusive = computeBarCloseTs(bar.tsEvent, view.timeframe) - 1;
        const effectiveTs = closeExclusive <= view.cutoffTs ? closeExclusive : view.cutoffTs;
        return binarySearchLatestAtOrBefore(series, effectiveTs);
      }),
    );

  return Object.freeze({
    instrument,
    timeframe: view.timeframe,
    cutoffTs: view.cutoffTs,
    ...(useSourceTsAvailable ? { useSourceTsAvailable: true } : {}),
    bars,
    derivatives,
    getTimeframeBars(timeframe: Timeframe): readonly BarRecord[] {
      if (timeframe === view.timeframe) {
        return bars;
      }
      return extraTimeframeBarsByTf.get(timeframe) ?? EMPTY_BARS;
    },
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
      const aligned = alignSeriesToBars(getDerivatives(kind));
      alignedByKind.set(kind, aligned);
      return aligned;
    },
    getDerivativesInBarWindows(kind: DerivativeKind): readonly (readonly DerivativeRecord[])[] {
      const cached = barWindowsByKind.get(kind);
      if (cached) {
        return cached;
      }
      const series = getDerivatives(kind);
      let cursor = 0;
      const windows = bars.map((bar) => {
        const barOpen = bar.tsEvent;
        const barClose = computeBarCloseTs(barOpen, view.timeframe);
        const effectiveClose = barClose <= view.cutoffTs + 1 ? barClose : view.cutoffTs + 1;
        while (cursor < series.length && series[cursor]!.tsEvent < barOpen) {
          cursor += 1;
        }
        const inWindow: DerivativeRecord[] = [];
        for (let idx = cursor; idx < series.length; idx += 1) {
          const rec = series[idx]!;
          if (rec.tsEvent >= effectiveClose) {
            break;
          }
          inWindow.push(rec);
        }
        return Object.freeze(inWindow);
      });
      const frozen = Object.freeze(windows);
      barWindowsByKind.set(kind, frozen);
      return frozen;
    },
  });
}
