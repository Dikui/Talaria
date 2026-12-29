import { Decimal } from "decimal.js";
import { assertDecimalStr, type BarRecord, type DecimalStr } from "@talaria/types";
import {
  findConfirmedSwingPivots,
  isBarVisibleInContext,
  type ChartOverlayPrimitive,
  type ConfirmedSwingPivot,
  type PluginComputedResult,
  type PluginManifest,
  type PluginReadonlyContext,
  type TalariaPlugin,
} from "@talaria/plugin-sdk";

export const PLUGIN_TRADING_RANGE_ID = "structure.trading-range" as const;

export interface TradingRangeParams {
  readonly confirmBars?: number;
  readonly tolerancePct?: DecimalStr;
  readonly minTouchesPerSide?: number;
  readonly minRangePct?: DecimalStr;
  readonly maxBreakPct?: DecimalStr;
  readonly onlyActive?: boolean;
  readonly maxRanges?: number;
}

const FinDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

const ZERO = new FinDecimal("0");
const ONE = new FinDecimal("1");
const TWO = new FinDecimal("2");
const HUNDRED = new FinDecimal("100");

const DEFAULT_CONFIRM_BARS = 3;
const MIN_CONFIRM_BARS = 1;
const MAX_CONFIRM_BARS = 50;

const DEFAULT_TOLERANCE_PCT = assertDecimalStr("0.4");
const MIN_TOLERANCE_PCT = assertDecimalStr("0.05");
const MAX_TOLERANCE_PCT = assertDecimalStr("5");

const DEFAULT_MIN_TOUCHES_PER_SIDE = 2;
const MIN_MIN_TOUCHES_PER_SIDE = 2;
const MAX_MIN_TOUCHES_PER_SIDE = 10;

const DEFAULT_MIN_RANGE_PCT = assertDecimalStr("0.5");
const MIN_MIN_RANGE_PCT = assertDecimalStr("0.1");
const MAX_MIN_RANGE_PCT = assertDecimalStr("50");

const DEFAULT_MAX_BREAK_PCT = assertDecimalStr("0.5");
const MIN_MAX_BREAK_PCT = assertDecimalStr("0");
const MAX_MAX_BREAK_PCT = assertDecimalStr("10");

const DEFAULT_ONLY_ACTIVE = true;

const DEFAULT_MAX_RANGES = 4;
const MIN_MAX_RANGES = 1;
const MAX_MAX_RANGES = 20;

interface ResolvedParams {
  readonly confirmBars: number;
  readonly toleranceRatio: InstanceType<typeof FinDecimal>;
  readonly minTouchesPerSide: number;
  readonly minRangeRatio: InstanceType<typeof FinDecimal>;
  readonly maxBreakRatio: InstanceType<typeof FinDecimal>;
  readonly onlyActive: boolean;
  readonly maxRanges: number;
}

interface PivotCluster {
  readonly kind: "high" | "low";
  readonly anchorPrice: InstanceType<typeof FinDecimal>;
  minPrice: InstanceType<typeof FinDecimal>;
  maxPrice: InstanceType<typeof FinDecimal>;
  readonly firstPivotIndex: number;
  lastPivotIndex: number;
  touches: number;
  readyConfirmIndex: number | null;
  breakLimit: InstanceType<typeof FinDecimal>;
}

interface LockedTradingRange {
  readonly lowerStr: DecimalStr;
  readonly upperStr: DecimalStr;
  readonly midStr: DecimalStr;
  readonly startTs: number;
  readonly formedTs: number;
  readonly upperBreak: InstanceType<typeof FinDecimal>;
  readonly lowerBreak: InstanceType<typeof FinDecimal>;
  endTs?: number;
}

export const TRADING_RANGE_MANIFEST: PluginManifest = {
  id: PLUGIN_TRADING_RANGE_ID,
  version: "0.1.0",
  kind: "structure",
  displayName: "Trading Range (Double-Test Box)",
  description:
    "Lookahead-free horizontal trading range formed by double-tested swing highs and lows, tracking the 50% midline and closed-bar breakouts.",
  paramsSchema: {
    confirmBars: {
      type: "integer",
      label: "Confirmation Bars",
      description: "Number of closed bars required on each side of a swing pivot.",
      defaultValue: DEFAULT_CONFIRM_BARS,
      min: MIN_CONFIRM_BARS,
      max: MAX_CONFIRM_BARS,
    },
    tolerancePct: {
      type: "decimal",
      label: "Touch Tolerance %",
      description: "Maximum percentage distance from the first pivot to cluster boundary touches.",
      defaultValue: DEFAULT_TOLERANCE_PCT,
      min: MIN_TOLERANCE_PCT,
      max: MAX_TOLERANCE_PCT,
    },
    minTouchesPerSide: {
      type: "integer",
      label: "Min Touches Per Side",
      description: "Minimum confirmed swing touches required on both upper and lower boundaries.",
      defaultValue: DEFAULT_MIN_TOUCHES_PER_SIDE,
      min: MIN_MIN_TOUCHES_PER_SIDE,
      max: MAX_MIN_TOUCHES_PER_SIDE,
    },
    minRangePct: {
      type: "decimal",
      label: "Minimum Range Height %",
      description: "Minimum percentage span between lower and upper range boundaries.",
      defaultValue: DEFAULT_MIN_RANGE_PCT,
      min: MIN_MIN_RANGE_PCT,
      max: MAX_MIN_RANGE_PCT,
    },
    maxBreakPct: {
      type: "decimal",
      label: "Breakout Tolerance %",
      description: "Percentage buffer beyond a range boundary before a closed bar invalidates the box.",
      defaultValue: DEFAULT_MAX_BREAK_PCT,
      min: MIN_MAX_BREAK_PCT,
      max: MAX_MAX_BREAK_PCT,
    },
    onlyActive: {
      type: "boolean",
      label: "Only Active Ranges",
      description: "When true, excludes ranges already broken on a closed bar.",
      defaultValue: DEFAULT_ONLY_ACTIVE,
    },
    maxRanges: {
      type: "integer",
      label: "Max Ranges",
      description: "Maximum number of trading range overlays to emit.",
      defaultValue: DEFAULT_MAX_RANGES,
      min: MIN_MAX_RANGES,
      max: MAX_MAX_RANGES,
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

function resolveAndValidateParams(params: TradingRangeParams = {}): ResolvedParams {
  const confirmBars = params.confirmBars ?? DEFAULT_CONFIRM_BARS;
  const minTouchesPerSide = params.minTouchesPerSide ?? DEFAULT_MIN_TOUCHES_PER_SIDE;
  const maxRanges = params.maxRanges ?? DEFAULT_MAX_RANGES;
  validateInt("confirmBars", confirmBars, MIN_CONFIRM_BARS, MAX_CONFIRM_BARS);
  validateInt("minTouchesPerSide", minTouchesPerSide, MIN_MIN_TOUCHES_PER_SIDE, MAX_MIN_TOUCHES_PER_SIDE);
  validateInt("maxRanges", maxRanges, MIN_MAX_RANGES, MAX_MAX_RANGES);

  const tolPct = validateDec(
    "tolerancePct",
    params.tolerancePct ?? DEFAULT_TOLERANCE_PCT,
    MIN_TOLERANCE_PCT,
    MAX_TOLERANCE_PCT,
  );
  const minRangePct = validateDec(
    "minRangePct",
    params.minRangePct ?? DEFAULT_MIN_RANGE_PCT,
    MIN_MIN_RANGE_PCT,
    MAX_MIN_RANGE_PCT,
  );
  const maxBreakPct = validateDec(
    "maxBreakPct",
    params.maxBreakPct ?? DEFAULT_MAX_BREAK_PCT,
    MIN_MAX_BREAK_PCT,
    MAX_MAX_BREAK_PCT,
  );

  return {
    confirmBars,
    toleranceRatio: tolPct.dividedBy(HUNDRED),
    minTouchesPerSide,
    minRangeRatio: minRangePct.dividedBy(HUNDRED),
    maxBreakRatio: maxBreakPct.dividedBy(HUNDRED),
    onlyActive: params.onlyActive ?? DEFAULT_ONLY_ACTIVE,
    maxRanges,
  };
}

function formatDec(val: InstanceType<typeof FinDecimal>): DecimalStr {
  if (!val.isFinite()) {
    throw new RangeError(`Non-finite trading range decimal: ${val.toString()}`);
  }
  return assertDecimalStr(val.isZero() ? "0" : val.toFixed());
}

function computeBreakLimit(
  kind: "high" | "low",
  extreme: InstanceType<typeof FinDecimal>,
  maxBreakRatio: InstanceType<typeof FinDecimal>,
): InstanceType<typeof FinDecimal> {
  return kind === "high"
    ? extreme.times(ONE.plus(maxBreakRatio))
    : extreme.times(ONE.minus(maxBreakRatio));
}

function ingestPivotIntoClusters(
  clusters: PivotCluster[],
  pivot: ConfirmedSwingPivot,
  barIdx: number,
  resolved: ResolvedParams,
): void {
  const priceDec = new FinDecimal(pivot.price);
  for (let idx = clusters.length - 1; idx >= 0; idx -= 1) {
    const cluster = clusters[idx]!;
    if (cluster.anchorPrice.lte(ZERO)) continue;
    const distRatio = priceDec.minus(cluster.anchorPrice).abs().dividedBy(cluster.anchorPrice);
    if (distRatio.lte(resolved.toleranceRatio)) {
      cluster.minPrice = FinDecimal.min(cluster.minPrice, priceDec);
      cluster.maxPrice = FinDecimal.max(cluster.maxPrice, priceDec);
      cluster.lastPivotIndex = pivot.pivotIndex;
      cluster.touches += 1;
      if (cluster.touches >= resolved.minTouchesPerSide && cluster.readyConfirmIndex === null) {
        cluster.readyConfirmIndex = barIdx;
      }
      cluster.breakLimit = computeBreakLimit(
        cluster.kind,
        cluster.kind === "high" ? cluster.maxPrice : cluster.minPrice,
        resolved.maxBreakRatio,
      );
      return;
    }
  }

  clusters.push({
    kind: pivot.kind,
    anchorPrice: priceDec,
    minPrice: priceDec,
    maxPrice: priceDec,
    firstPivotIndex: pivot.pivotIndex,
    lastPivotIndex: pivot.pivotIndex,
    touches: 1,
    readyConfirmIndex: resolved.minTouchesPerSide <= 1 ? barIdx : null,
    breakLimit: computeBreakLimit(pivot.kind, priceDec, resolved.maxBreakRatio),
  });
}

function tryLockTradingRange(
  bars: readonly BarRecord[],
  highClusters: readonly PivotCluster[],
  lowClusters: readonly PivotCluster[],
  formedIndex: number,
  resolved: ResolvedParams,
): LockedTradingRange | null {
  for (let hi = highClusters.length - 1; hi >= 0; hi -= 1) {
    const upper = highClusters[hi]!;
    if (upper.readyConfirmIndex === null) continue;
    for (let li = lowClusters.length - 1; li >= 0; li -= 1) {
      const lower = lowClusters[li]!;
      if (lower.readyConfirmIndex === null) continue;

      const upperPrice = upper.maxPrice;
      const lowerPrice = lower.minPrice;
      if (!upperPrice.gt(lowerPrice) || lowerPrice.lte(ZERO)) {
        continue;
      }
      const heightRatio = upperPrice.minus(lowerPrice).dividedBy(lowerPrice);
      if (heightRatio.lt(resolved.minRangeRatio)) {
        continue;
      }

      const upperBreak = computeBreakLimit("high", upperPrice, resolved.maxBreakRatio);
      const lowerBreak = computeBreakLimit("low", lowerPrice, resolved.maxBreakRatio);
      const startIndex = Math.min(upper.firstPivotIndex, lower.firstPivotIndex);

      let brokenDuringFormation = false;
      for (let k = startIndex; k <= formedIndex; k += 1) {
        const closeDec = new FinDecimal(assertDecimalStr(bars[k]!.close));
        if (closeDec.gt(upperBreak) || closeDec.lt(lowerBreak)) {
          brokenDuringFormation = true;
          break;
        }
      }
      if (brokenDuringFormation) {
        continue;
      }

      const midPrice = upperPrice.plus(lowerPrice).dividedBy(TWO);
      return {
        lowerStr: formatDec(lowerPrice),
        upperStr: formatDec(upperPrice),
        midStr: formatDec(midPrice),
        startTs: bars[startIndex]!.tsEvent,
        formedTs: bars[formedIndex]!.tsEvent,
        upperBreak,
        lowerBreak,
      };
    }
  }
  return null;
}

export const tradingRangePlugin: TalariaPlugin<TradingRangeParams, PluginComputedResult> = {
  manifest: TRADING_RANGE_MANIFEST,

  validateParams(params: TradingRangeParams = {}): void {
    resolveAndValidateParams(params);
  },

  compute(ctx: PluginReadonlyContext, params: TradingRangeParams = {}): PluginComputedResult {
    const resolved = resolveAndValidateParams(params);

    const bars = ctx.bars
      .filter((bar) => isBarVisibleInContext(bar, ctx))
      .slice()
      .sort((a, b) => a.tsEvent - b.tsEvent);

    if (bars.length === 0) {
      return { overlays: [] };
    }

    const pivots = findConfirmedSwingPivots(bars, resolved.confirmBars);
    const ranges: LockedTradingRange[] = [];
    let activeRange: LockedTradingRange | null = null;
    let lastBreakBarIndex = -1;
    let highClusters: PivotCluster[] = [];
    let lowClusters: PivotCluster[] = [];
    let pivotCursor = 0;

    for (let barIdx = 0; barIdx < bars.length; barIdx += 1) {
      const bar = bars[barIdx]!;
      const barClose = new FinDecimal(assertDecimalStr(bar.close));

      if (activeRange !== null) {
        if (barClose.gt(activeRange.upperBreak) || barClose.lt(activeRange.lowerBreak)) {
          activeRange.endTs = bar.tsEvent;
          activeRange = null;
          lastBreakBarIndex = barIdx;
        }
      }

      if (activeRange === null) {
        highClusters = highClusters.filter(
          (cluster) => barIdx <= cluster.lastPivotIndex || barClose.lte(cluster.breakLimit),
        );
        lowClusters = lowClusters.filter(
          (cluster) => barIdx <= cluster.lastPivotIndex || barClose.gte(cluster.breakLimit),
        );
      }

      while (pivotCursor < pivots.length && pivots[pivotCursor]!.confirmIndex <= barIdx) {
        const pivot = pivots[pivotCursor]!;
        pivotCursor += 1;
        if (activeRange !== null || pivot.pivotIndex <= lastBreakBarIndex) {
          continue;
        }
        if (pivot.kind === "high") {
          ingestPivotIntoClusters(highClusters, pivot, barIdx, resolved);
        } else {
          ingestPivotIntoClusters(lowClusters, pivot, barIdx, resolved);
        }
      }

      if (activeRange === null) {
        const locked = tryLockTradingRange(bars, highClusters, lowClusters, barIdx, resolved);
        if (locked !== null) {
          ranges.push(locked);
          activeRange = locked;
          highClusters = [];
          lowClusters = [];
        }
      }
    }

    const filtered = resolved.onlyActive
      ? ranges.filter((r) => r.endTs === undefined)
      : ranges;
    const bounded = filtered.length > resolved.maxRanges ? filtered.slice(-resolved.maxRanges) : filtered;

    const overlays: ChartOverlayPrimitive[] = bounded.map((r) => ({
      key: `trading-range:${ctx.instrument.instrumentId}:${ctx.timeframe}:${r.startTs}:${r.formedTs}`,
      kind: "zone",
      title: `Trading Range (${r.lowerStr}-${r.upperStr} | Mid ${r.midStr})`,
      timeframe: ctx.timeframe,
      geometry: {
        kind: "zone",
        lowerPrice: r.lowerStr,
        upperPrice: r.upperStr,
        startTs: r.startTs,
        ...(r.endTs !== undefined ? { endTs: r.endTs } : {}),
      },
    }));

    return { overlays };
  },

  describeChartOverlays(output: PluginComputedResult): readonly ChartOverlayPrimitive[] {
    return output.overlays ?? [];
  },
};

export const plugin = tradingRangePlugin;
export default tradingRangePlugin;
