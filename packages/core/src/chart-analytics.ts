import { Decimal } from "decimal.js";
import {
  assertDecimalStr,
  type AggregatedSignalAlertCategory,
  type AggregatedSignalCluster,
  type AggregatedSignalItem,
  type BarRecord,
  type ClimateCode,
  type ClimateFlowDriver,
  type ClimateSummaryProjection,
  type ClimateTimeframeSummary,
  type ClimateVolatilityState,
  type CoreIndicatorPoint,
  type DecimalStr,
  type DerivativeKind,
  type DerivativeRecord,
  type Instrument,
  type MarketDataCvdMode,
  type MarketDataSeriesPoint,
  type MarketDataSeriesProjection,
  type PluginSignalDirection,
  type SignalTier,
  type Timeframe,
} from "@talaria/types";

const AnalyticsDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

type AnalyticsDec = InstanceType<typeof AnalyticsDecimal>;

const ZERO = new AnalyticsDecimal("0");
const ONE = new AnalyticsDecimal("1");
const TWO = new AnalyticsDecimal("2");
const HUNDRED = new AnalyticsDecimal("100");
const BPS_FACTOR = new AnalyticsDecimal("10000");

const USD_STABLE_QUOTES: ReadonlySet<string> = new Set([
  "USDT",
  "USDC",
  "USD",
  "FDUSD",
  "BUSD",
]);

export const CLIMATE_HUD_TIMEFRAMES: readonly Timeframe[] = ["1d", "4h", "1h"] as const;

const FLOW_WINDOW_BARS = 20;
const DRIVER_DOMINANCE_THRESHOLD = new AnalyticsDecimal("0.58");
const SPREAD_BULL_THRESHOLD = new AnalyticsDecimal("0.6");
const SPREAD_BEAR_THRESHOLD = new AnalyticsDecimal("-0.6");
const VOL_RATIO_COMPRESSED = new AnalyticsDecimal("0.85");
const VOL_RATIO_EXPANDED = new AnalyticsDecimal("1.25");
const SPREAD_COMPRESSED = new AnalyticsDecimal("0.35");
const SPREAD_EXPANDED = new AnalyticsDecimal("1.8");

const FIXED_TIMEFRAME_MS: Readonly<Record<Exclude<Timeframe, "1M">, number>> = {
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
};

function tryParseDec(raw: unknown): AnalyticsDec | null {
  if (raw === null || raw === undefined || raw === "") {
    return null;
  }
  if (typeof raw !== "string") {
    return null;
  }
  try {
    const validated = assertDecimalStr(raw);
    const val = new AnalyticsDecimal(validated);
    return val.isFinite() ? val : null;
  } catch {
    return null;
  }
}

function fmtExactDec(value: AnalyticsDec): DecimalStr | null {
  if (!value.isFinite()) return null;
  return assertDecimalStr(value.isZero() ? "0" : value.toFixed());
}

function fmtFixedDec(value: AnalyticsDec, maxDecimals = 4): DecimalStr | null {
  if (!value.isFinite()) return null;
  const rounded = value.toDecimalPlaces(maxDecimals, Decimal.ROUND_HALF_UP);
  return assertDecimalStr(rounded.isZero() ? "0" : rounded.toFixed());
}

export function expectedBarCloseTs(tsOpen: number, timeframe: Timeframe): number {
  if (timeframe === "1M") {
    const d = new Date(tsOpen);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  }
  return tsOpen + FIXED_TIMEFRAME_MS[timeframe];
}

function ensureSortedByTsEvent<T extends { readonly tsEvent: number }>(
  records: readonly T[],
): readonly T[] {
  for (let i = 1; i < records.length; i += 1) {
    if (records[i]!.tsEvent < records[i - 1]!.tsEvent) {
      return [...records].sort((a, b) => a.tsEvent - b.tsEvent);
    }
  }
  return records;
}

/**
 * Resolves the same-venue Spot (for perpetual) or Perpetual (for spot) counterpart instrument
 * used for USD aggressive taker-flow comparison and perp-spot basis computation.
 */
export function resolvePairedCounterpartInstrument(
  activeInstrument: Instrument,
  instruments: readonly Instrument[],
): {
  readonly peer: Instrument | null;
  readonly activeIsSpot: boolean;
  readonly pairedSpotInstrumentId?: string;
} {
  const activeIsSpot = activeInstrument.contractType === "spot";
  const targetContractType = activeIsSpot ? "perpetual" : "spot";
  const activeVenueUpper = activeInstrument.venue.toUpperCase();
  const activeBaseUpper = activeInstrument.baseAsset.toUpperCase();
  const activeQuoteUpper = activeInstrument.quoteAsset.toUpperCase();

  const compatibleCandidates = instruments.filter((inst) => {
    if (
      inst.venue.toUpperCase() !== activeVenueUpper ||
      inst.baseAsset.toUpperCase() !== activeBaseUpper ||
      inst.contractType !== targetContractType
    ) {
      return false;
    }
    const candQuote = inst.quoteAsset.toUpperCase();
    return (
      candQuote === activeQuoteUpper ||
      (USD_STABLE_QUOTES.has(activeQuoteUpper) && USD_STABLE_QUOTES.has(candQuote))
    );
  });

  const peer =
    compatibleCandidates.find(
      (inst) => inst.quoteAsset.toUpperCase() === activeQuoteUpper && inst.active,
    ) ??
    compatibleCandidates.find((inst) => inst.quoteAsset.toUpperCase() === activeQuoteUpper) ??
    compatibleCandidates.find((inst) => inst.active) ??
    compatibleCandidates[0] ??
    null;

  const pairedSpotInstrumentId = activeIsSpot
    ? activeInstrument.instrumentId
    : peer?.instrumentId;

  return {
    peer,
    activeIsSpot,
    ...(pairedSpotInstrumentId !== undefined ? { pairedSpotInstrumentId } : {}),
  };
}

function filterCausalClosedBars(
  bars: readonly BarRecord[],
  cutoffTs: number,
): readonly BarRecord[] {
  const filtered = bars.filter((bar) => bar.isClosed && bar.tsAvailable <= cutoffTs);
  return ensureSortedByTsEvent(filtered);
}

function computeEmaLast(values: readonly AnalyticsDec[], period: number): AnalyticsDec | null {
  if (values.length === 0 || period <= 0) {
    return null;
  }
  const k = TWO.dividedBy(new AnalyticsDecimal(String(period + 1)));
  const oneMinusK = ONE.minus(k);
  let ema = values[0]!;
  for (let i = 1; i < values.length; i += 1) {
    ema = values[i]!.times(k).plus(ema.times(oneMinusK));
  }
  return ema.isFinite() ? ema : null;
}

function computeBarDeltaUsd(bar: BarRecord): AnalyticsDec | null {
  const buyVol = tryParseDec(bar.takerBuyVolume);
  const totalVol = tryParseDec(bar.volume);
  const close = tryParseDec(bar.close);
  if (buyVol !== null && totalVol !== null && close !== null) {
    return TWO.times(buyVol).minus(totalVol).times(close);
  }
  const buyQuote = tryParseDec(bar.takerBuyQuoteVolume);
  const totalQuote = tryParseDec(bar.quoteVolume);
  if (buyQuote !== null && totalQuote !== null) {
    return TWO.times(buyQuote).minus(totalQuote);
  }
  return null;
}

function computeUsdTakerFlowByTs(bars: readonly BarRecord[]): Map<number, AnalyticsDec> {
  const flow = new Map<number, AnalyticsDec>();
  for (const bar of bars) {
    const delta = computeBarDeltaUsd(bar);
    if (delta !== null && delta.isFinite()) {
      flow.set(bar.tsEvent, delta);
    }
  }
  return flow;
}

function computeDriverDominance(
  spotBars: readonly BarRecord[],
  perpBars: readonly BarRecord[],
): ClimateFlowDriver {
  if (spotBars.length === 0 || perpBars.length === 0) {
    return "unavailable";
  }
  const spotFlow = computeUsdTakerFlowByTs(spotBars);
  const perpFlow = computeUsdTakerFlowByTs(perpBars);
  if (spotFlow.size === 0 || perpFlow.size === 0) {
    return "unavailable";
  }
  const commonTs: number[] = [];
  for (const ts of spotFlow.keys()) {
    if (perpFlow.has(ts)) {
      commonTs.push(ts);
    }
  }
  if (commonTs.length === 0) {
    return "unavailable";
  }
  commonTs.sort((a, b) => a - b);
  const recent = commonTs.slice(-FLOW_WINDOW_BARS);
  let spotAbsSum = ZERO;
  let perpAbsSum = ZERO;
  for (const ts of recent) {
    spotAbsSum = spotAbsSum.plus((spotFlow.get(ts) ?? ZERO).abs());
    perpAbsSum = perpAbsSum.plus((perpFlow.get(ts) ?? ZERO).abs());
  }
  const total = spotAbsSum.plus(perpAbsSum);
  if (total.isZero()) {
    return "balanced";
  }
  const spotShare = spotAbsSum.dividedBy(total);
  const perpShare = perpAbsSum.dividedBy(total);
  if (spotShare.gte(DRIVER_DOMINANCE_THRESHOLD)) return "spot";
  if (perpShare.gte(DRIVER_DOMINANCE_THRESHOLD)) return "perp";
  return "balanced";
}

function getLatestPointAtOrBefore(
  points: readonly CoreIndicatorPoint[] | undefined,
  cutoffTs: number,
): CoreIndicatorPoint | null {
  if (!points || points.length === 0) return null;
  let latest: CoreIndicatorPoint | null = null;
  for (const pt of points) {
    if (pt.tsEvent > cutoffTs) continue;
    if (!latest || pt.tsEvent >= latest.tsEvent) {
      latest = pt;
    }
  }
  return latest;
}

function resolveVolatilityState(
  volRatio: AnalyticsDec | null,
  maSpreadPct: AnalyticsDec | null,
): ClimateVolatilityState {
  if (volRatio !== null) {
    if (volRatio.lt(VOL_RATIO_COMPRESSED)) return "compressed";
    if (volRatio.gt(VOL_RATIO_EXPANDED)) return "expanded";
    return "normal";
  }
  if (maSpreadPct !== null) {
    const absSpread = maSpreadPct.abs();
    if (absSpread.lt(SPREAD_COMPRESSED)) return "compressed";
    if (absSpread.gt(SPREAD_EXPANDED)) return "expanded";
    return "normal";
  }
  return "unknown";
}

export interface ClimateTimeframeInput {
  readonly timeframe: Timeframe;
  readonly activeBars: readonly BarRecord[];
  readonly spotBars?: readonly BarRecord[];
  readonly perpBars?: readonly BarRecord[];
  readonly regimePoints?: readonly CoreIndicatorPoint[];
}

/**
 * Computes multi-timeframe climate HUD projection deterministically using `decimal.js`.
 */
export function computeClimateSummary(input: {
  readonly instrumentId: string;
  readonly cutoffTs: number;
  readonly pairedSpotInstrumentId?: string;
  readonly timeframes: readonly ClimateTimeframeInput[];
}): ClimateSummaryProjection {
  const rows: ClimateTimeframeSummary[] = input.timeframes.map((tfInput) => {
    const closedBars = filterCausalClosedBars(tfInput.activeBars, input.cutoffTs);
    const closes: AnalyticsDec[] = [];
    for (const bar of closedBars) {
      const c = tryParseDec(bar.close);
      if (c !== null) {
        closes.push(c);
      }
    }

    const ema20Dec = closes.length >= 20 ? computeEmaLast(closes, 20) : null;
    const ema50Dec = closes.length >= 50 ? computeEmaLast(closes, 50) : null;
    const emaSlowDec =
      closes.length >= 20
        ? (ema50Dec ?? computeEmaLast(closes, Math.min(50, closes.length)))
        : null;
    const maSpreadPctDec =
      ema20Dec !== null && emaSlowDec !== null && !emaSlowDec.isZero()
        ? ema20Dec.minus(emaSlowDec).dividedBy(emaSlowDec).times(HUNDRED)
        : null;

    const latestRegime = getLatestPointAtOrBefore(tfInput.regimePoints, input.cutoffTs);
    const regimeCodeDec = tryParseDec(latestRegime?.values.regimeCode);
    const regimeCode =
      regimeCodeDec !== null ? regimeCodeDec.trunc().toNumber() : null;
    const bftrDec = tryParseDec(latestRegime?.values.bftr);
    const volRatioDec = tryParseDec(latestRegime?.values.volRatio);

    let climate: ClimateCode = "unknown";
    if (regimeCode !== null) {
      if (regimeCode >= 2) {
        climate = "expansion";
      } else if (regimeCode >= 1) {
        climate =
          maSpreadPctDec !== null && maSpreadPctDec.lt(ZERO) ? "bearish" : "bullish";
      } else if (regimeCode === 0) {
        climate = "range";
      } else if (regimeCode === -1) {
        climate = "squeeze";
      } else {
        climate = "chop";
      }
    } else if (maSpreadPctDec !== null) {
      if (maSpreadPctDec.gte(SPREAD_BULL_THRESHOLD)) {
        climate = "bullish";
      } else if (maSpreadPctDec.lte(SPREAD_BEAR_THRESHOLD)) {
        climate = "bearish";
      } else {
        climate = "range";
      }
    }

    const spotClosed = tfInput.spotBars
      ? filterCausalClosedBars(tfInput.spotBars, input.cutoffTs)
      : [];
    const perpClosed = tfInput.perpBars
      ? filterCausalClosedBars(tfInput.perpBars, input.cutoffTs)
      : [];
    const lastBar = closedBars[closedBars.length - 1];

    return {
      timeframe: tfInput.timeframe,
      ema20: ema20Dec !== null ? fmtFixedDec(ema20Dec, 6) : null,
      ema50: ema50Dec !== null ? fmtFixedDec(ema50Dec, 6) : null,
      maSpreadPct: maSpreadPctDec !== null ? fmtFixedDec(maSpreadPctDec, 6) : null,
      bftr: bftrDec !== null ? fmtFixedDec(bftrDec, 6) : null,
      volRatio: volRatioDec !== null ? fmtFixedDec(volRatioDec, 6) : null,
      regimeCode,
      climate,
      volState: resolveVolatilityState(volRatioDec, maSpreadPctDec),
      driver: computeDriverDominance(spotClosed, perpClosed),
      asOfTs: lastBar ? lastBar.tsEvent : null,
    };
  });

  return {
    instrumentId: input.instrumentId,
    cutoffTs: input.cutoffTs,
    ...(input.pairedSpotInstrumentId !== undefined
      ? { pairedSpotInstrumentId: input.pairedSpotInstrumentId }
      : {}),
    rows,
  };
}

function resolveSignalFamily(pluginId: string): string {
  switch (pluginId) {
    case "structure.fvg":
      return "imbalance";
    case "structure.bos-choch":
    case "signal.bos-pullback":
    case "signal.structure-touch":
    case "structure.trading-range":
      return "structure";
    case "structure.confluence-band":
      return "mtf-confluence";
    case "structure.liquidation-clusters":
    case "signal.liquidity-sweep":
      return "liquidity";
    case "signal.pa-pullback":
      return "price-action";
    case "indicator.market-regime":
      return "regime";
    case "structure.nison-zones":
    case "signal.candlestick-patterns":
    case "signal.record-sessions":
    case "indicator.three-line-break":
    case "indicator.renko-state":
    case "indicator.kagi-state":
      return "nison";
    case "indicator.orderflow-cvd":
    case "indicator.perp-derivatives":
      return "orderflow";
    case "structure.auto-trendlines":
    case "structure.auto-fibonacci":
      return "geometry";
    default:
      return pluginId;
  }
}

function classifyAlertSignalCategory(signalName: string): AggregatedSignalAlertCategory | null {
  if (/overheat|exhaust|climax|overbought/i.test(signalName)) return "overheat";
  if (/whipsaw|chop/i.test(signalName)) return "whipsaw";
  if (/oversold|compression|squeeze/i.test(signalName)) return "compression";
  return null;
}

function isCoreTier2Signal(pluginId: string, signalName: string): boolean {
  if (
    pluginId === "structure.bos-choch" ||
    pluginId === "structure.fvg" ||
    pluginId === "structure.confluence-band" ||
    pluginId === "structure.trading-range" ||
    pluginId === "signal.bos-pullback" ||
    pluginId === "signal.pa-pullback" ||
    pluginId === "signal.structure-touch" ||
    pluginId === "signal.liquidity-sweep"
  ) {
    return true;
  }
  return /\b(bos|choch|sweep|fvg|ob|order.?block|h1|h2|l1|l2|reclaim|golden.?pocket|breakout)\b|_h1|_h2|_l1|_l2/i.test(
    signalName,
  );
}

export interface RawCoreSignalEmission {
  readonly pluginId: string;
  readonly instanceId?: string;
  readonly signal: {
    readonly signalName: string;
    readonly tsEvent: number;
    readonly price: DecimalStr;
    readonly direction: PluginSignalDirection;
    readonly metadata?: Readonly<Record<string, string | boolean | DecimalStr>>;
  };
}

/**
 * Aggregates plugin signals per `(tsEvent, direction)` into deterministic Tier 1/2/3 clusters.
 * Tier-3 (`★A+` confluence): `>= 3` signals or `>= 2` distinct plugin families.
 */
export function computeAggregatedSignals(
  signals: readonly RawCoreSignalEmission[],
): readonly AggregatedSignalCluster[] {
  if (signals.length === 0) {
    return [];
  }

  const buckets = new Map<string, AggregatedSignalItem[]>();
  const bucketMeta = new Map<
    string,
    { readonly tsEvent: number; readonly direction: PluginSignalDirection }
  >();

  for (const emission of signals) {
    const key = `${emission.signal.tsEvent}:${emission.signal.direction}`;
    const item: AggregatedSignalItem = {
      pluginId: emission.pluginId,
      ...(emission.instanceId !== undefined ? { instanceId: emission.instanceId } : {}),
      signalName: emission.signal.signalName,
      direction: emission.signal.direction,
      family: resolveSignalFamily(emission.pluginId),
      price: emission.signal.price,
      ...(emission.signal.metadata !== undefined ? { metadata: emission.signal.metadata } : {}),
    };
    const existing = buckets.get(key);
    if (existing) {
      existing.push(item);
    } else {
      buckets.set(key, [item]);
      bucketMeta.set(key, {
        tsEvent: emission.signal.tsEvent,
        direction: emission.signal.direction,
      });
    }
  }

  const sortedEntries = Array.from(buckets.entries()).sort(([keyA], [keyB]) => {
    const metaA = bucketMeta.get(keyA)!;
    const metaB = bucketMeta.get(keyB)!;
    if (metaA.tsEvent !== metaB.tsEvent) {
      return metaA.tsEvent - metaB.tsEvent;
    }
    return metaA.direction.localeCompare(metaB.direction);
  });

  const clusters: AggregatedSignalCluster[] = [];
  for (const [key, items] of sortedEntries) {
    const { tsEvent, direction } = bucketMeta.get(key)!;
    const families = Array.from(new Set(items.map((item) => item.family))).sort();

    let alertCategory: AggregatedSignalAlertCategory | null = null;
    for (const item of items) {
      const cat = classifyAlertSignalCategory(item.signalName);
      if (cat === "overheat") {
        alertCategory = "overheat";
        break;
      }
      if (cat === "whipsaw") {
        alertCategory = "whipsaw";
      } else if (cat === "compression" && alertCategory === null) {
        alertCategory = "compression";
      }
    }
    const hasCoreSignal = items.some((item) =>
      isCoreTier2Signal(item.pluginId, item.signalName),
    );
    const tier: SignalTier =
      items.length >= 3 || families.length >= 2
        ? 3
        : items.length === 2 || alertCategory !== null || hasCoreSignal
          ? 2
          : 1;

    clusters.push({
      id: `agg-sig:${tsEvent}:${direction}`,
      tsEvent,
      direction,
      tier,
      signalCount: items.length,
      familyCount: families.length,
      families,
      anchorPrice: items[0]!.price,
      items,
      ...(alertCategory !== null ? { alertCategory } : {}),
      ...(hasCoreSignal ? { hasCoreSignal } : {}),
    });
  }

  return clusters;
}

function isNewerDerivativeRecord(candidate: DerivativeRecord, current: DerivativeRecord): boolean {
  if (candidate.tsAvailable !== current.tsAvailable) {
    return candidate.tsAvailable > current.tsAvailable;
  }
  return (candidate.revision ?? 0) >= (current.revision ?? 0);
}

function buildDerivativeIndex(
  derivatives: readonly DerivativeRecord[],
): ReadonlyMap<DerivativeKind, readonly DerivativeRecord[]> {
  const dedupedByKind = new Map<DerivativeKind, Map<number, DerivativeRecord>>();
  for (const rec of derivatives) {
    let byTs = dedupedByKind.get(rec.kind);
    if (!byTs) {
      byTs = new Map<number, DerivativeRecord>();
      dedupedByKind.set(rec.kind, byTs);
    }
    const existing = byTs.get(rec.tsEvent);
    if (!existing || isNewerDerivativeRecord(rec, existing)) {
      byTs.set(rec.tsEvent, rec);
    }
  }
  const index = new Map<DerivativeKind, readonly DerivativeRecord[]>();
  for (const [kind, byTs] of dedupedByKind.entries()) {
    index.set(kind, Array.from(byTs.values()).sort((a, b) => a.tsEvent - b.tsEvent));
  }
  return index;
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

function alignDerivativesToBar(
  index: ReadonlyMap<DerivativeKind, readonly DerivativeRecord[]>,
  bar: BarRecord,
  timeframe: Timeframe,
): Readonly<Partial<Record<DerivativeKind, DerivativeRecord>>> {
  const barCloseExclusive = expectedBarCloseTs(bar.tsEvent, timeframe) - 1;
  const aligned: Partial<Record<DerivativeKind, DerivativeRecord>> = {};
  for (const [kind, series] of index.entries()) {
    const match = binarySearchLatestAtOrBefore(series, barCloseExclusive);
    if (match) {
      aligned[kind] = match;
    }
  }
  return aligned;
}

/**
 * Computes exact `decimal.js` `cvdUsd` (paired spot/perp or single fallback),
 * perp-spot `basis`, `basisBps`, `fundingBps`, `openInterestUsd`, and `topTraderLsRatio`.
 */
export function computeMarketDataSeries(input: {
  readonly bars: readonly BarRecord[];
  readonly spotBars?: readonly BarRecord[];
  readonly pairedSpotInstrumentId?: string;
  readonly derivatives: readonly DerivativeRecord[];
  readonly timeframe: Timeframe;
  readonly contractType: Instrument["contractType"];
}): MarketDataSeriesProjection {
  if (input.bars.length === 0) {
    return {
      ...(input.pairedSpotInstrumentId !== undefined
        ? { pairedSpotInstrumentId: input.pairedSpotInstrumentId }
        : {}),
      cvdMode: "unavailable",
      points: [],
    };
  }

  const sortedBars = ensureSortedByTsEvent(input.bars);
  const sortedSpotBars =
    input.contractType === "perpetual" && input.spotBars && input.spotBars.length > 0
      ? ensureSortedByTsEvent(input.spotBars)
      : [];
  const spotCloseByTs = new Map<number, AnalyticsDec>();
  const spotDeltaByTs = new Map<number, AnalyticsDec>();
  for (const sBar of sortedSpotBars) {
    const sClose = tryParseDec(sBar.close);
    if (sClose !== null) {
      spotCloseByTs.set(sBar.tsEvent, sClose);
    }
    const sDelta = computeBarDeltaUsd(sBar);
    if (sDelta !== null && sDelta.isFinite()) {
      spotDeltaByTs.set(sBar.tsEvent, sDelta);
    }
  }

  const primaryDeltaByTs = new Map<number, AnalyticsDec>();
  const singleCvdByTs = new Map<number, DecimalStr | null>();
  let singleRunning = ZERO;
  let hasSingleCvd = false;
  for (const bar of sortedBars) {
    const delta = computeBarDeltaUsd(bar);
    if (delta !== null && delta.isFinite()) {
      primaryDeltaByTs.set(bar.tsEvent, delta);
      singleRunning = singleRunning.plus(delta);
      const formatted = fmtFixedDec(singleRunning, 4);
      if (formatted !== null) {
        hasSingleCvd = true;
      }
      singleCvdByTs.set(bar.tsEvent, formatted);
    } else {
      singleCvdByTs.set(bar.tsEvent, null);
    }
  }

  let cvdMode: MarketDataCvdMode = hasSingleCvd ? "single" : "unavailable";
  const pairedSpotCvdByTs = new Map<number, DecimalStr | null>();
  const pairedPerpCvdByTs = new Map<number, DecimalStr | null>();

  if (input.contractType === "perpetual" && spotDeltaByTs.size > 0) {
    let t0: number | null = null;
    for (const bar of sortedBars) {
      if (primaryDeltaByTs.has(bar.tsEvent) && spotDeltaByTs.has(bar.tsEvent)) {
        t0 = bar.tsEvent;
        break;
      }
    }
    if (t0 !== null) {
      const maxPrimaryTs = sortedBars[sortedBars.length - 1]!.tsEvent;
      const unionSet = new Set<number>();
      for (const ts of primaryDeltaByTs.keys()) {
        if (ts >= t0 && ts <= maxPrimaryTs) unionSet.add(ts);
      }
      for (const ts of spotDeltaByTs.keys()) {
        if (ts >= t0 && ts <= maxPrimaryTs) unionSet.add(ts);
      }
      const unionTimestamps = Array.from(unionSet).sort((a, b) => a - b);

      let spotRunning = ZERO;
      let perpRunning = ZERO;
      let lastSpot: DecimalStr | null = null;
      let lastPerp: DecimalStr | null = null;
      let uIdx = 0;

      for (const bar of sortedBars) {
        if (bar.tsEvent < t0) {
          pairedSpotCvdByTs.set(bar.tsEvent, null);
          pairedPerpCvdByTs.set(bar.tsEvent, null);
          continue;
        }
        while (uIdx < unionTimestamps.length && unionTimestamps[uIdx]! <= bar.tsEvent) {
          const uTs = unionTimestamps[uIdx]!;
          const sDelta = spotDeltaByTs.get(uTs);
          const pDelta = primaryDeltaByTs.get(uTs);
          if (sDelta !== undefined) {
            spotRunning = spotRunning.plus(sDelta);
            lastSpot = fmtFixedDec(spotRunning, 4) ?? lastSpot;
          }
          if (pDelta !== undefined) {
            perpRunning = perpRunning.plus(pDelta);
            lastPerp = fmtFixedDec(perpRunning, 4) ?? lastPerp;
          }
          uIdx += 1;
        }
        pairedSpotCvdByTs.set(bar.tsEvent, lastSpot);
        pairedPerpCvdByTs.set(bar.tsEvent, lastPerp);
      }
      cvdMode = "paired";
    }
  }

  const derivIndex =
    input.contractType === "perpetual" && input.derivatives.length > 0
      ? buildDerivativeIndex(input.derivatives)
      : null;

  const points: MarketDataSeriesPoint[] = sortedBars.map((bar) => {
    const aligned = derivIndex ? alignDerivativesToBar(derivIndex, bar, input.timeframe) : {};
    const barClose = tryParseDec(bar.close);
    const spotClose = spotCloseByTs.get(bar.tsEvent) ?? null;

    let basis: DecimalStr | null = null;
    let basisBps: DecimalStr | null = null;
    if (input.contractType === "perpetual") {
      if (barClose !== null && spotClose !== null) {
        basis = fmtExactDec(barClose.minus(spotClose));
        if (spotClose.gt(ZERO)) {
          basisBps = fmtFixedDec(
            barClose.minus(spotClose).dividedBy(spotClose).times(BPS_FACTOR),
            4,
          );
        }
      }
      const premDec = tryParseDec(aligned.premium_index?.value);
      const markDec = tryParseDec(aligned.mark_price?.value);
      const idxDec = tryParseDec(aligned.index_price?.value);
      if (basis === null && markDec !== null && idxDec !== null) {
        basis = fmtExactDec(markDec.minus(idxDec));
      }
      if (basisBps === null) {
        if (premDec !== null) {
          basisBps = fmtFixedDec(premDec.times(BPS_FACTOR), 4);
        } else if (markDec !== null && idxDec !== null && idxDec.gt(ZERO)) {
          basisBps = fmtFixedDec(
            markDec.minus(idxDec).dividedBy(idxDec).times(BPS_FACTOR),
            4,
          );
        }
      }
    }

    let fundingBps: DecimalStr | null = null;
    if (input.contractType === "perpetual") {
      const fundingDec = tryParseDec(aligned.funding_rate?.value);
      if (fundingDec !== null) {
        fundingBps = fmtFixedDec(fundingDec.times(BPS_FACTOR), 4);
      }
    }

    let openInterestUsd: DecimalStr | null = null;
    if (input.contractType === "perpetual") {
      if (aligned.open_interest_value) {
        openInterestUsd = assertDecimalStr(aligned.open_interest_value.value);
      } else if (aligned.open_interest && barClose !== null) {
        const oiDec = tryParseDec(aligned.open_interest.value);
        if (oiDec !== null) {
          openInterestUsd = fmtFixedDec(oiDec.times(barClose), 4);
        }
      }
    }

    const topTraderLsRatio =
      input.contractType === "perpetual" && aligned.top_long_short_position_ratio
        ? assertDecimalStr(aligned.top_long_short_position_ratio.value)
        : null;

    if (cvdMode === "paired") {
      const spotCvdUsd = pairedSpotCvdByTs.get(bar.tsEvent) ?? null;
      const perpCvdUsd = pairedPerpCvdByTs.get(bar.tsEvent) ?? null;
      return {
        tsEvent: bar.tsEvent,
        cvdUsd: perpCvdUsd,
        spotCvdUsd,
        perpCvdUsd,
        basis,
        basisBps,
        fundingBps,
        openInterestUsd,
        topTraderLsRatio,
      };
    }

    return {
      tsEvent: bar.tsEvent,
      cvdUsd: singleCvdByTs.get(bar.tsEvent) ?? null,
      basis,
      basisBps,
      fundingBps,
      openInterestUsd,
      topTraderLsRatio,
    };
  });

  return {
    ...(input.pairedSpotInstrumentId !== undefined
      ? { pairedSpotInstrumentId: input.pairedSpotInstrumentId }
      : {}),
    cvdMode,
    points,
  };
}
