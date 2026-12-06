import { Decimal } from "decimal.js";
import {
  assertDecimalStr,
  liquidationDedupKey,
  normalizeDecimalStr,
  type BarRecord,
  type DecimalStr,
  type DerivativeKind,
  type DerivativeRecord,
  type LiquidationRecord,
  type LiquidationSide,
  type OrderBookSummaryRecord,
  type PointInTimeView,
  type Timeframe,
} from "@talaria/types";
import type {
  BarLiquidationSummary,
  PluginComputedResult,
  PluginDataRequirements,
  PluginReadonlyContext,
  TalariaPlugin,
} from "./contracts.js";

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

const ZERO_DEC_STR: DecimalStr = assertDecimalStr("0");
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
    (item) => `${item.instrumentId}:${item.kind}:${item.granularity ?? ""}:${item.tsEvent}`,
    () => true,
  );
  const liquidations: readonly LiquidationRecord[] = latestVisibleByKey(
    view.liquidations ?? [],
    view.cutoffTs,
    (item) => liquidationDedupKey(item),
    () => true,
  );
  const orderBookSummaries: readonly OrderBookSummaryRecord[] = latestVisibleByKey(
    view.orderBookSummaries ?? [],
    view.cutoffTs,
    (item) => `${item.instrumentId}|${item.tsEvent}`,
    () => true,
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
      );
      extraTimeframeBarsByTf.set(tf, filtered);
    }
  }

  const derivativesByKind = new Map<DerivativeKind, readonly DerivativeRecord[]>();
  const alignedByKind = new Map<DerivativeKind, readonly (DerivativeRecord | null)[]>();
  const barWindowsByKind = new Map<DerivativeKind, readonly (readonly DerivativeRecord[])[]>();
  let cachedBarLiquidations: readonly BarLiquidationSummary[] | null = null;
  let cachedAlignedOrderBooks: readonly (OrderBookSummaryRecord | null)[] | null = null;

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
    bars,
    derivatives,
    liquidations,
    orderBookSummaries,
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
    getLiquidations(filter?: {
      readonly side?: LiquidationSide;
      readonly minNotional?: DecimalStr;
    }): readonly LiquidationRecord[] {
      if (!filter || (filter.side === undefined && filter.minNotional === undefined)) {
        return liquidations;
      }
      const minNotionalDec =
        filter.minNotional !== undefined
          ? new FinDecimal(assertDecimalStr(filter.minNotional))
          : null;
      const filtered = liquidations.filter((item) => {
        if (filter.side !== undefined && item.side !== filter.side) {
          return false;
        }
        if (minNotionalDec !== null && new FinDecimal(item.notional).lessThan(minNotionalDec)) {
          return false;
        }
        return true;
      });
      return Object.freeze(filtered);
    },
    aggregateLiquidationsToBars(): readonly BarLiquidationSummary[] {
      if (cachedBarLiquidations) {
        return cachedBarLiquidations;
      }
      let liqCursor = 0;
      const summaries = bars.map((bar) => {
        const barOpen = bar.tsEvent;
        const barClose = computeBarCloseTs(barOpen, view.timeframe);
        while (liqCursor < liquidations.length && liquidations[liqCursor]!.tsEvent < barOpen) {
          liqCursor += 1;
        }

        let longNotional = new FinDecimal("0");
        let shortNotional = new FinDecimal("0");
        let longQty = new FinDecimal("0");
        let shortQty = new FinDecimal("0");
        let maxSingleNotional = new FinDecimal("0");
        let longCount = 0;
        let shortCount = 0;

        for (let idx = liqCursor; idx < liquidations.length; idx += 1) {
          const ev = liquidations[idx]!;
          if (ev.tsEvent >= barClose || ev.tsEvent > view.cutoffTs) {
            break;
          }
          const evNotional = new FinDecimal(ev.notional);
          const evQty = new FinDecimal(ev.qty);
          if (evNotional.greaterThan(maxSingleNotional)) {
            maxSingleNotional = evNotional;
          }
          if (ev.side === "long") {
            longNotional = longNotional.plus(evNotional);
            longQty = longQty.plus(evQty);
            longCount += 1;
          } else {
            shortNotional = shortNotional.plus(evNotional);
            shortQty = shortQty.plus(evQty);
            shortCount += 1;
          }
        }

        if (longCount === 0 && shortCount === 0) {
          return Object.freeze({
            barTsEvent: barOpen,
            longNotional: ZERO_DEC_STR,
            shortNotional: ZERO_DEC_STR,
            longQty: ZERO_DEC_STR,
            shortQty: ZERO_DEC_STR,
            longCount: 0,
            shortCount: 0,
            maxSingleNotional: ZERO_DEC_STR,
          });
        }

        return Object.freeze({
          barTsEvent: barOpen,
          longNotional: formatFinDecimal(longNotional),
          shortNotional: formatFinDecimal(shortNotional),
          longQty: formatFinDecimal(longQty),
          shortQty: formatFinDecimal(shortQty),
          longCount,
          shortCount,
          maxSingleNotional: formatFinDecimal(maxSingleNotional),
        });
      });

      cachedBarLiquidations = Object.freeze(summaries);
      return cachedBarLiquidations;
    },
    getOrderBookSummaries(): readonly OrderBookSummaryRecord[] {
      return orderBookSummaries;
    },
    alignOrderBookSummariesToBars(): readonly (OrderBookSummaryRecord | null)[] {
      if (cachedAlignedOrderBooks) {
        return cachedAlignedOrderBooks;
      }
      cachedAlignedOrderBooks = alignSeriesToBars(orderBookSummaries);
      return cachedAlignedOrderBooks;
    },
  });
}
