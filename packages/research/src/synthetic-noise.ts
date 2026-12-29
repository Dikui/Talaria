import {
  assertDecimalStr,
  cmpDec,
  type BarRecord,
  type DataFoundationPort,
  type DecimalStr,
  type EvidenceSnapshot,
  type FreezeEvidenceSnapshotOptions,
  type HistoricalScanReport,
  type IndicatorAlertCondition,
  type Instrument,
  type InstrumentCatalog,
  type MarketTickEvent,
  type PitQueryOptions,
  type PointInTimeView,
  type ReactionMetricsSummary,
  type ScanHitRecord,
  type SnapshotReason,
  type Timeframe,
} from "@talaria/types";
import { PluginRegistry } from "@talaria/core";
import { barCloseTs, timeframeToMs } from "@talaria/data-foundation";
import {
  FinDecimal,
  ZERO_DECIMAL,
  computeMean,
  computeRatio,
  formatFinDecimal,
  toFinDecimal,
} from "./decimal-stats.js";
import { summarizeHits } from "./evaluator.js";
import { ResearchScanner } from "./scanner.js";

const SYNTHETIC_PREFIX = "SYNTHETIC:";
const DEFAULT_INSTRUMENT_ID = "SYNTHETIC:NOISE-USDT-PERP";

function assertSyntheticInstrumentId(instrumentId: string, context: string): string {
  if (!instrumentId.startsWith(SYNTHETIC_PREFIX)) {
    throw new RangeError(
      `${context} requires a ${SYNTHETIC_PREFIX}* instrumentId, got: ${instrumentId}`,
    );
  }
  return instrumentId;
}

function toSyntheticInstrumentId(instrumentId: string): string {
  return instrumentId.startsWith(SYNTHETIC_PREFIX)
    ? instrumentId
    : `${SYNTHETIC_PREFIX}${instrumentId}`;
}
const DEFAULT_TIMEFRAME: Timeframe = "15m";
const DEFAULT_START_TS = 1_700_006_400_000;
const DEFAULT_INITIAL_PRICE = 10_000;
const DEFAULT_VOLATILITY_PER_BAR = 0.008;
const DEFAULT_WICK_VOLATILITY = 0.004;
const DEFAULT_PRICE_DECIMALS = 2;
const DEFAULT_VOLUME_MEAN = 500;
const DEFAULT_BAR_COUNT = 360;
const DEFAULT_WARMUP_BARS = 60;
const DEFAULT_HORIZON_BARS = 8;

export interface SeededPrng {
  /** Uniform pseudo-random value in [0, 1). */
  next(): number;
  /** Standard normal N(0, 1) sample via Box-Muller transform. */
  nextGaussian(): number;
}

/**
 * Deterministic Mulberry32 PRNG paired with a Box-Muller standard normal sampler.
 */
export function createSeededPrng(seed: number): SeededPrng {
  if (!Number.isFinite(seed)) {
    throw new RangeError(`PRNG seed must be finite, got: ${seed}`);
  }
  let state = seed >>> 0;
  let spare: number | null = null;

  const next = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };

  const nextGaussian = (): number => {
    if (spare !== null) {
      const cached = spare;
      spare = null;
      return cached;
    }
    const u1 = Math.max(next(), 1e-12);
    const u2 = next();
    const radius = Math.sqrt(-2 * Math.log(u1));
    const theta = 2 * Math.PI * u2;
    spare = radius * Math.sin(theta);
    return radius * Math.cos(theta);
  };

  return { next, nextGaussian };
}

export interface SyntheticRandomWalkOptions {
  readonly seed: number;
  readonly barCount: number;
  readonly instrumentId?: string;
  readonly timeframe?: Timeframe;
  readonly startTs?: number;
  readonly initialPrice?: number;
  readonly volatilityPerBar?: number;
  readonly wickVolatility?: number;
  readonly priceDecimals?: number;
  readonly volumeMean?: number;
  readonly invertReturns?: boolean;
}

function validatePriceDecimals(priceDecimals: number): void {
  if (!Number.isInteger(priceDecimals) || priceDecimals < 0 || priceDecimals > 8) {
    throw new RangeError(`priceDecimals must be an integer in [0, 8], got: ${priceDecimals}`);
  }
}

function makePriceRounder(priceDecimals: number): {
  readonly minTick: number;
  readonly roundPrice: (value: number) => number;
  readonly formatPrice: (value: number) => DecimalStr;
} {
  validatePriceDecimals(priceDecimals);
  const scale = Math.pow(10, priceDecimals);
  const minTick = Math.pow(10, -priceDecimals);
  const roundPrice = (value: number): number => Math.max(minTick, Math.round(value * scale) / scale);
  const formatPrice = (value: number): DecimalStr => assertDecimalStr(value.toFixed(priceDecimals));
  return { minTick, roundPrice, formatPrice };
}

/**
 * Generates zero-drift geometric random-walk OHLCV bars for null/placebo benchmarking.
 * Setting `invertReturns: true` with the same `seed` yields the exact antithetic mirror path.
 */
export function generateRandomWalkBars(options: SyntheticRandomWalkOptions): readonly BarRecord[] {
  const {
    seed,
    barCount,
    instrumentId = DEFAULT_INSTRUMENT_ID,
    timeframe = DEFAULT_TIMEFRAME,
    startTs = DEFAULT_START_TS,
    initialPrice = DEFAULT_INITIAL_PRICE,
    volatilityPerBar = DEFAULT_VOLATILITY_PER_BAR,
    wickVolatility = DEFAULT_WICK_VOLATILITY,
    priceDecimals = DEFAULT_PRICE_DECIMALS,
    volumeMean = DEFAULT_VOLUME_MEAN,
    invertReturns = false,
  } = options;

  if (!Number.isInteger(barCount) || barCount < 1) {
    throw new RangeError(`barCount must be an integer >= 1, got: ${barCount}`);
  }
  if (!Number.isSafeInteger(startTs) || startTs < 0) {
    throw new RangeError(`startTs must be a non-negative safe integer, got: ${startTs}`);
  }
  if (!Number.isFinite(initialPrice) || initialPrice <= 0) {
    throw new RangeError(`initialPrice must be > 0, got: ${initialPrice}`);
  }
  if (!Number.isFinite(volatilityPerBar) || volatilityPerBar < 0) {
    throw new RangeError(`volatilityPerBar must be >= 0, got: ${volatilityPerBar}`);
  }
  if (!Number.isFinite(wickVolatility) || wickVolatility < 0) {
    throw new RangeError(`wickVolatility must be >= 0, got: ${wickVolatility}`);
  }
  if (!Number.isFinite(volumeMean) || volumeMean <= 0) {
    throw new RangeError(`volumeMean must be > 0, got: ${volumeMean}`);
  }
  assertSyntheticInstrumentId(instrumentId, "generateRandomWalkBars");

  const rng = createSeededPrng(seed);
  const { minTick, roundPrice, formatPrice } = makePriceRounder(priceDecimals);

  const bars: BarRecord[] = [];
  let prevClose = roundPrice(initialPrice);
  let tsEvent = startTs;

  for (let i = 0; i < barCount; i += 1) {
    // Fixed draw order preserves exact pairing between (seed, false) and (seed, true).
    const rawZRet = rng.nextGaussian();
    const rawZUp = rng.nextGaussian();
    const rawZDown = rng.nextGaussian();
    const zVol = rng.nextGaussian();
    const zBuy = rng.nextGaussian();

    const zRet = invertReturns ? -rawZRet : rawZRet;
    const zUp = invertReturns ? rawZDown : rawZUp;
    const zDown = invertReturns ? rawZUp : rawZDown;

    const open = prevClose;
    const close = roundPrice(open * Math.exp(zRet * volatilityPerBar));
    const bodyTop = Math.max(open, close);
    const bodyBottom = Math.min(open, close);
    const high = Math.max(bodyTop, roundPrice(bodyTop * Math.exp(Math.abs(zUp) * wickVolatility)));
    const low = Math.max(
      minTick,
      Math.min(bodyBottom, roundPrice(bodyBottom * Math.exp(-Math.abs(zDown) * wickVolatility))),
    );

    const volumeNum = Math.max(
      0.001,
      Math.round(volumeMean * Math.exp(Math.max(-3, Math.min(3, zVol * 0.35))) * 1000) / 1000,
    );
    const buyRatio = Math.max(0.05, Math.min(0.95, 0.5 + zBuy * 0.12));
    const takerBuyNum = Math.min(
      volumeNum,
      Math.max(0, Math.round(volumeNum * buyRatio * 1000) / 1000),
    );
    const typicalPrice = (open + high + low + close) / 4;
    const quoteVolNum = Math.max(0.01, Math.round(volumeNum * typicalPrice * 100) / 100);

    const tsAvailable = barCloseTs(tsEvent, timeframe);
    bars.push({
      instrumentId,
      timeframe,
      tsEvent,
      tsAvailable,
      open: formatPrice(open),
      high: formatPrice(high),
      low: formatPrice(low),
      close: formatPrice(close),
      volume: assertDecimalStr(volumeNum.toFixed(3)),
      quoteVolume: assertDecimalStr(quoteVolNum.toFixed(2)),
      takerBuyVolume: assertDecimalStr(takerBuyNum.toFixed(3)),
      isClosed: true,
    });

    prevClose = close;
    tsEvent = tsAvailable;
  }

  return bars;
}

export interface PermuteBarsOptions {
  readonly seed: number;
  readonly priceDecimals?: number;
  readonly instrumentId?: string;
}

interface BarLogShape {
  readonly gapLog: number;
  readonly bodyLog: number;
  readonly upWickLog: number;
  readonly downWickLog: number;
  readonly volume: DecimalStr;
  readonly takerBuyVolume?: DecimalStr;
  readonly quoteVolume?: DecimalStr;
}

function inferPriceDecimals(bars: readonly BarRecord[]): number {
  let maxDecimals = 0;
  for (const bar of bars) {
    for (const field of [bar.open, bar.high, bar.low, bar.close]) {
      const dotIdx = field.indexOf(".");
      if (dotIdx >= 0) {
        maxDecimals = Math.max(maxDecimals, field.length - dotIdx - 1);
      }
    }
  }
  return Math.min(8, Math.max(DEFAULT_PRICE_DECIMALS, maxDecimals));
}

/**
 * Permutes scale-invariant bar return/wick shapes across `sourceBars[1..n-1]` while preserving
 * bar count, timestamps, and heavy-tail amplitude characteristics.
 */
export function permuteBars(
  sourceBars: readonly BarRecord[],
  options: PermuteBarsOptions,
): readonly BarRecord[] {
  if (sourceBars.length === 0) {
    throw new RangeError("permuteBars requires at least 1 source bar");
  }
  if (options.instrumentId !== undefined) {
    assertSyntheticInstrumentId(options.instrumentId, "permuteBars");
  }
  const mapOutputInstrumentId = (origInstrumentId: string): string =>
    options.instrumentId ?? toSyntheticInstrumentId(origInstrumentId);
  const ordered = [...sourceBars].sort((a, b) => a.tsEvent - b.tsEvent);
  if (ordered.length === 1) {
    const only = ordered[0]!;
    return [{ ...only, instrumentId: mapOutputInstrumentId(only.instrumentId), isClosed: true }];
  }

  const priceDecimals = options.priceDecimals ?? inferPriceDecimals(ordered);
  const { minTick, roundPrice, formatPrice } = makePriceRounder(priceDecimals);

  const shapes: BarLogShape[] = [];
  for (let i = 1; i < ordered.length; i += 1) {
    const prev = ordered[i - 1]!;
    const cur = ordered[i]!;
    const prevClose = Number(prev.close);
    const open = Number(cur.open);
    const high = Number(cur.high);
    const low = Number(cur.low);
    const close = Number(cur.close);
    if (
      !Number.isFinite(prevClose) ||
      !Number.isFinite(open) ||
      !Number.isFinite(high) ||
      !Number.isFinite(low) ||
      !Number.isFinite(close) ||
      prevClose <= 0 ||
      open <= 0 ||
      high <= 0 ||
      low <= 0 ||
      close <= 0
    ) {
      throw new RangeError(`Non-positive or non-finite OHLC price at bar index ${i}`);
    }
    const bodyTop = Math.max(open, close);
    const bodyBottom = Math.min(open, close);
    shapes.push({
      gapLog: Math.log(open / prevClose),
      bodyLog: Math.log(close / open),
      upWickLog: Math.max(0, Math.log(high / bodyTop)),
      downWickLog: Math.max(0, Math.log(bodyBottom / low)),
      volume: cur.volume,
      ...(cur.takerBuyVolume !== undefined ? { takerBuyVolume: cur.takerBuyVolume } : {}),
      ...(cur.quoteVolume !== undefined ? { quoteVolume: cur.quoteVolume } : {}),
    });
  }

  const rng = createSeededPrng(options.seed);
  for (let i = shapes.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng.next() * (i + 1));
    const tmp = shapes[i]!;
    shapes[i] = shapes[j]!;
    shapes[j] = tmp;
  }

  const first = ordered[0]!;
  const result: BarRecord[] = [
    { ...first, instrumentId: mapOutputInstrumentId(first.instrumentId), isClosed: true },
  ];
  let prevClose = roundPrice(Number(first.close));

  for (let i = 1; i < ordered.length; i += 1) {
    const orig = ordered[i]!;
    const shape = shapes[i - 1]!;
    const open = roundPrice(prevClose * Math.exp(shape.gapLog));
    const close = roundPrice(open * Math.exp(shape.bodyLog));
    const bodyTop = Math.max(open, close);
    const bodyBottom = Math.min(open, close);
    const high = Math.max(bodyTop, roundPrice(bodyTop * Math.exp(shape.upWickLog)));
    const low = Math.max(
      minTick,
      Math.min(bodyBottom, roundPrice(bodyBottom * Math.exp(-shape.downWickLog))),
    );

    result.push({
      instrumentId: mapOutputInstrumentId(orig.instrumentId),
      timeframe: orig.timeframe,
      tsEvent: orig.tsEvent,
      tsAvailable: orig.tsAvailable,
      open: formatPrice(open),
      high: formatPrice(high),
      low: formatPrice(low),
      close: formatPrice(close),
      volume: shape.volume,
      ...(shape.quoteVolume !== undefined ? { quoteVolume: shape.quoteVolume } : {}),
      ...(shape.takerBuyVolume !== undefined ? { takerBuyVolume: shape.takerBuyVolume } : {}),
      isClosed: true,
    });
    prevClose = close;
  }

  return result;
}

/**
 * Aggregates closed base-timeframe synthetic bars into complete higher-timeframe bars.
 */
export function aggregateSyntheticBars(
  baseBars: readonly BarRecord[],
  targetTimeframe: Timeframe,
): readonly BarRecord[] {
  if (baseBars.length === 0) {
    return [];
  }
  for (const bar of baseBars) {
    if (!bar.instrumentId.startsWith("SYNTHETIC:")) {
      throw new RangeError(
        `aggregateSyntheticBars only accepts SYNTHETIC:* instruments, got: ${bar.instrumentId}`,
      );
    }
  }
  if (targetTimeframe === "1M") {
    throw new RangeError("aggregateSyntheticBars does not support targetTimeframe '1M'");
  }
  const baseTimeframe = baseBars[0]!.timeframe;
  if (baseTimeframe === "1M") {
    throw new RangeError("aggregateSyntheticBars does not support baseTimeframe '1M'");
  }
  const baseTfMs = timeframeToMs(baseTimeframe);
  const targetTfMs = timeframeToMs(targetTimeframe);
  if (targetTfMs <= baseTfMs || targetTfMs % baseTfMs !== 0) {
    throw new RangeError(
      `targetTimeframe (${targetTimeframe}) must be a strict integer multiple of baseTimeframe (${baseTimeframe})`,
    );
  }

  const ordered = baseBars
    .filter((bar) => bar.isClosed)
    .slice()
    .sort((a, b) => a.tsEvent - b.tsEvent);

  const buckets = new Map<number, BarRecord[]>();
  for (const bar of ordered) {
    const bucketTs = Math.floor(bar.tsEvent / targetTfMs) * targetTfMs;
    const list = buckets.get(bucketTs);
    if (list) {
      list.push(bar);
    } else {
      buckets.set(bucketTs, [bar]);
    }
  }

  const expectedCount = targetTfMs / baseTfMs;
  const aggregated: BarRecord[] = [];
  const sortedBuckets = Array.from(buckets.entries()).sort(([a], [b]) => a - b);

  for (const [bucketTs, list] of sortedBuckets) {
    if (list.length !== expectedCount) {
      continue;
    }
    const first = list[0]!;
    const last = list[list.length - 1]!;
    let high = first.high;
    let low = first.low;
    let totalVol = new FinDecimal("0");
    let totalTakerBuy = new FinDecimal("0");
    let totalQuoteVol = new FinDecimal("0");
    let allHaveTakerBuy = true;
    let allHaveQuoteVol = true;

    for (const item of list) {
      if (cmpDec(item.high, high) > 0) high = item.high;
      if (cmpDec(item.low, low) < 0) low = item.low;
      totalVol = totalVol.plus(toFinDecimal(item.volume));
      if (item.takerBuyVolume !== undefined) {
        totalTakerBuy = totalTakerBuy.plus(toFinDecimal(item.takerBuyVolume));
      } else {
        allHaveTakerBuy = false;
      }
      if (item.quoteVolume !== undefined) {
        totalQuoteVol = totalQuoteVol.plus(toFinDecimal(item.quoteVolume));
      } else {
        allHaveQuoteVol = false;
      }
    }

    aggregated.push({
      instrumentId: first.instrumentId,
      timeframe: targetTimeframe,
      tsEvent: bucketTs,
      tsAvailable: barCloseTs(bucketTs, targetTimeframe),
      open: first.open,
      high,
      low,
      close: last.close,
      volume: formatFinDecimal(totalVol),
      ...(allHaveQuoteVol ? { quoteVolume: formatFinDecimal(totalQuoteVol) } : {}),
      ...(allHaveTakerBuy ? { takerBuyVolume: formatFinDecimal(totalTakerBuy) } : {}),
      isClosed: true,
    });
  }

  return aggregated;
}

/**
 * Creates an Instrument descriptor compatible with synthetic bars and ResearchScanner.
 */
export function createSyntheticInstrument(
  instrumentId = DEFAULT_INSTRUMENT_ID,
  priceDecimals = DEFAULT_PRICE_DECIMALS,
): Instrument {
  assertSyntheticInstrumentId(instrumentId, "createSyntheticInstrument");
  validatePriceDecimals(priceDecimals);
  const colonIdx = instrumentId.indexOf(":");
  const venue = colonIdx > 0 ? instrumentId.slice(0, colonIdx) : "synthetic";
  const symbol = colonIdx > 0 ? instrumentId.slice(colonIdx + 1) : instrumentId;
  const segments = symbol.split(":");
  const pairPart = segments[segments.length - 1] ?? symbol;
  const [baseAsset = "NOISE", quoteAsset = "USDT"] = pairPart.split(/[-/]/);
  const priceTick = assertDecimalStr(
    priceDecimals === 0 ? "1" : `0.${"0".repeat(priceDecimals - 1)}1`,
  );

  return {
    instrumentId,
    venue,
    symbol,
    baseAsset: baseAsset || "NOISE",
    quoteAsset: quoteAsset || "USDT",
    contractType: "perpetual",
    priceTick,
    qtyStep: assertDecimalStr("0.001"),
    priceScale: priceDecimals,
    qtyScale: 3,
    active: true,
  };
}

export interface InMemorySyntheticDataFoundationOptions {
  readonly instrument?: Instrument;
  readonly bars: readonly BarRecord[];
  readonly extraTimeframeBars?: Readonly<Partial<Record<Timeframe, readonly BarRecord[]>>>;
}

/**
 * Lightweight in-memory DataFoundationPort enforcing strict PIT cutoff and closed-bar filtering.
 */
export function createInMemorySyntheticDataFoundation(
  options: InMemorySyntheticDataFoundationOptions,
): DataFoundationPort {
  const inferredId = options.bars[0]?.instrumentId ?? DEFAULT_INSTRUMENT_ID;
  const instrument =
    options.instrument ??
    createSyntheticInstrument(inferredId, inferPriceDecimals(options.bars));
  assertSyntheticInstrumentId(instrument.instrumentId, "createInMemorySyntheticDataFoundation");

  const assertBarInstrument = (bar: BarRecord): void => {
    assertSyntheticInstrumentId(bar.instrumentId, "createInMemorySyntheticDataFoundation");
    if (bar.instrumentId !== instrument.instrumentId) {
      throw new RangeError(
        `createInMemorySyntheticDataFoundation cannot mix instruments: expected ${instrument.instrumentId}, got ${bar.instrumentId}`,
      );
    }
  };

  const barsByTimeframe = new Map<Timeframe, BarRecord[]>();
  const appendSorted = (tf: Timeframe, source: readonly BarRecord[]): void => {
    const existing = barsByTimeframe.get(tf) ?? [];
    for (const bar of source) {
      assertBarInstrument(bar);
      if (bar.timeframe === tf) {
        existing.push(bar);
      }
    }
    existing.sort((a, b) => a.tsEvent - b.tsEvent);
    barsByTimeframe.set(tf, existing);
  };

  const baseGrouped = new Map<Timeframe, BarRecord[]>();
  for (const bar of options.bars) {
    assertBarInstrument(bar);
    const list = baseGrouped.get(bar.timeframe);
    if (list) {
      list.push(bar);
    } else {
      baseGrouped.set(bar.timeframe, [bar]);
    }
  }
  for (const [tf, list] of baseGrouped.entries()) {
    appendSorted(tf, list);
  }
  if (options.extraTimeframeBars) {
    for (const [tfKey, list] of Object.entries(options.extraTimeframeBars)) {
      if (list) {
        appendSorted(tfKey as Timeframe, list);
      }
    }
  }

  const instruments: InstrumentCatalog = {
    get(instrumentId: string): Instrument | null {
      return instrumentId === instrument.instrumentId ? instrument : null;
    },
    list(filter?: { readonly venue?: string; readonly activeOnly?: boolean }): readonly Instrument[] {
      if (filter?.venue !== undefined && filter.venue !== instrument.venue) {
        return [];
      }
      if (filter?.activeOnly && !instrument.active) {
        return [];
      }
      return [instrument];
    },
    findBySymbol(venue: string, symbol: string): Instrument | null {
      return venue === instrument.venue && symbol === instrument.symbol ? instrument : null;
    },
  };

  return {
    instruments,
    async *subscribeRealtime(): AsyncIterable<MarketTickEvent> {
      throw new Error("In-memory synthetic DataFoundation does not support realtime subscriptions");
    },
    async queryPit(queryOpts: PitQueryOptions): Promise<PointInTimeView> {
      if (queryOpts.instrumentId !== instrument.instrumentId) {
        throw new Error(`Unknown instrumentId: ${queryOpts.instrumentId}`);
      }
      const all = barsByTimeframe.get(queryOpts.timeframe) ?? [];
      const filtered: BarRecord[] = [];
      for (const bar of all) {
        if (!bar.isClosed) continue;
        if (bar.tsAvailable > queryOpts.cutoffTs) continue;
        if (queryOpts.beforeTs !== undefined && bar.tsEvent >= queryOpts.beforeTs) continue;
        if (queryOpts.maxEventTs !== undefined && bar.tsEvent > queryOpts.maxEventTs) continue;
        filtered.push(bar);
      }
      const sliced =
        filtered.length > queryOpts.limitBars
          ? filtered.slice(filtered.length - queryOpts.limitBars)
          : filtered;

      return {
        instrument,
        timeframe: queryOpts.timeframe,
        cutoffTs: queryOpts.cutoffTs,
        bars: sliced,
        derivatives: [],
      };
    },
    async freezeEvidenceSnapshot(
      _queryOpts: PitQueryOptions,
      _reason: SnapshotReason,
      _freezeOptions?: FreezeEvidenceSnapshotOptions,
    ): Promise<EvidenceSnapshot> {
      throw new Error("In-memory synthetic DataFoundation is read-only and cannot freeze snapshots");
    },
    async getEvidenceSnapshot(): Promise<EvidenceSnapshot | null> {
      return null;
    },
  };
}

export type SyntheticNoiseBenchmarkMode = "random_walk" | "permutation";

export interface SyntheticNoiseBenchmarkOptions {
  readonly mode?: SyntheticNoiseBenchmarkMode;
  readonly seeds: readonly number[];
  readonly antithetic?: boolean;
  readonly barCount?: number;
  readonly sourceBars?: readonly BarRecord[];
  readonly instrumentId?: string;
  readonly timeframe?: Timeframe;
  readonly startTs?: number;
  readonly initialPrice?: number;
  readonly volatilityPerBar?: number;
  readonly wickVolatility?: number;
  readonly priceDecimals?: number;
  readonly volumeMean?: number;
  readonly extraTimeframes?: readonly Timeframe[];
  readonly warmupBars?: number;
  readonly horizonBars?: number;
  readonly touchTolerancePct?: DecimalStr;
  readonly pluginsDir?: string;
  readonly registry?: PluginRegistry;
  readonly registryFactory?: (bars: readonly BarRecord[]) => PluginRegistry | Promise<PluginRegistry>;
  readonly includeClassicIndicators?: boolean;
  readonly pluginIds?: readonly string[];
  readonly pluginParams?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly indicatorConditions?: readonly IndicatorAlertCondition[];
}

export interface SyntheticNoiseTrialSummary {
  readonly seed: number;
  readonly invertReturns: boolean;
  readonly totalHits: number;
  readonly directionalEvaluatedCount: number;
  readonly directionalWinRate: DecimalStr;
  readonly meanDirectionalReturnPct: DecimalStr;
  readonly report: HistoricalScanReport;
}

export interface SyntheticNoiseBenchmarkReport {
  readonly mode: SyntheticNoiseBenchmarkMode;
  readonly instrumentId: string;
  readonly sourceInstrumentId?: string;
  readonly trialCount: number;
  readonly totalBarsScanned: number;
  readonly overallSummary: ReactionMetricsSummary;
  readonly directionalEvaluatedCount: number;
  readonly bullishCount: number;
  readonly bearishCount: number;
  readonly neutralCount: number;
  readonly directionalWinRate: DecimalStr;
  readonly meanDirectionalReturnPct: DecimalStr;
  readonly meanDirectionalMfePct: DecimalStr;
  readonly meanDirectionalMaePct: DecimalStr;
  readonly directionalMfeMinusMaePct: DecimalStr;
  readonly trials: readonly SyntheticNoiseTrialSummary[];
}

interface EvaluatedDirectionalRecord {
  readonly hit: ScanHitRecord;
  readonly isWin: boolean;
  readonly directionalReturnPct: DecimalStr;
}

function resolveHitHorizonBar(
  hit: ScanHitRecord,
  bars: readonly BarRecord[],
  barIndexByTs: ReadonlyMap<number, number>,
): BarRecord | undefined {
  if (hit.evaluatedForwardBars <= 0 || bars.length === 0) {
    return undefined;
  }
  if (hit.hitKind === "structure" && hit.touchTs !== undefined) {
    const touchPos = barIndexByTs.get(hit.touchTs);
    if (touchPos === undefined) {
      return undefined;
    }
    return bars[Math.min(bars.length - 1, touchPos + hit.evaluatedForwardBars - 1)];
  }
  const pos = barIndexByTs.get(hit.touchTs ?? hit.activationTs);
  if (pos === undefined) {
    return undefined;
  }
  return bars[Math.min(bars.length - 1, pos + hit.evaluatedForwardBars)];
}

function evaluateDirectionalHits(
  hits: readonly ScanHitRecord[],
  bars: readonly BarRecord[],
): {
  readonly records: EvaluatedDirectionalRecord[];
  readonly bullishCount: number;
  readonly bearishCount: number;
  readonly neutralCount: number;
} {
  const barIndexByTs = new Map<number, number>();
  for (let i = 0; i < bars.length; i += 1) {
    barIndexByTs.set(bars[i]!.tsEvent, i);
  }

  let bullishCount = 0;
  let bearishCount = 0;
  let neutralCount = 0;
  const records: EvaluatedDirectionalRecord[] = [];

  for (const hit of hits) {
    if (hit.direction === "bullish") {
      bullishCount += 1;
    } else if (hit.direction === "bearish") {
      bearishCount += 1;
    } else {
      neutralCount += 1;
    }

    if (
      (hit.direction !== "bullish" && hit.direction !== "bearish") ||
      hit.evaluatedForwardBars <= 0
    ) {
      continue;
    }

    const horizonBar = resolveHitHorizonBar(hit, bars, barIndexByTs);
    if (!horizonBar) {
      continue;
    }
    const refDec = toFinDecimal(hit.referencePrice);
    if (refDec.lte("0")) {
      continue;
    }
    const closeDec = toFinDecimal(assertDecimalStr(horizonBar.close));
    const diff =
      hit.direction === "bullish" ? closeDec.minus(refDec) : refDec.minus(closeDec);
    const retDec = diff.dividedBy(refDec).times("100");
    records.push({
      hit,
      isWin: retDec.gt("0"),
      directionalReturnPct: formatFinDecimal(retDec),
    });
  }

  return { records, bullishCount, bearishCount, neutralCount };
}

function summarizeDirectionalRecords(records: readonly EvaluatedDirectionalRecord[]): {
  readonly directionalEvaluatedCount: number;
  readonly directionalWinRate: DecimalStr;
  readonly meanDirectionalReturnPct: DecimalStr;
  readonly meanDirectionalMfePct: DecimalStr;
  readonly meanDirectionalMaePct: DecimalStr;
  readonly directionalMfeMinusMaePct: DecimalStr;
} {
  const directionalEvaluatedCount = records.length;
  if (directionalEvaluatedCount === 0) {
    return {
      directionalEvaluatedCount: 0,
      directionalWinRate: ZERO_DECIMAL,
      meanDirectionalReturnPct: ZERO_DECIMAL,
      meanDirectionalMfePct: ZERO_DECIMAL,
      meanDirectionalMaePct: ZERO_DECIMAL,
      directionalMfeMinusMaePct: ZERO_DECIMAL,
    };
  }

  let wins = 0;
  const returnPcts: DecimalStr[] = [];
  const mfePcts: DecimalStr[] = [];
  const maePcts: DecimalStr[] = [];
  for (const rec of records) {
    if (rec.isWin) wins += 1;
    returnPcts.push(rec.directionalReturnPct);
    mfePcts.push(rec.hit.mfePct);
    maePcts.push(rec.hit.maePct);
  }

  const meanDirectionalReturnPct = computeMean(returnPcts);
  const meanDirectionalMfePct = computeMean(mfePcts);
  const meanDirectionalMaePct = computeMean(maePcts);
  const directionalMfeMinusMaePct = formatFinDecimal(
    toFinDecimal(meanDirectionalMfePct).minus(toFinDecimal(meanDirectionalMaePct)),
  );

  return {
    directionalEvaluatedCount,
    directionalWinRate: computeRatio(wins, directionalEvaluatedCount),
    meanDirectionalReturnPct,
    meanDirectionalMfePct,
    meanDirectionalMaePct,
    directionalMfeMinusMaePct,
  };
}

async function cloneRegistryWithoutReload(
  source: PluginRegistry,
  includeClassicIndicators: boolean | undefined,
): Promise<PluginRegistry> {
  if (source.getPluginsDir() && source.list().length === 0) {
    await source.reload();
  }
  const cloned = new PluginRegistry({
    includeClassic: includeClassicIndicators === true,
  });
  for (const { plugin, origin } of source.listWithMetadata()) {
    cloned.registerPlugin(plugin, origin);
  }
  return cloned;
}

async function createPreloadedSharedRegistry(
  pluginsDir: string | undefined,
  includeClassicIndicators: boolean,
): Promise<PluginRegistry> {
  if (!pluginsDir) {
    return new PluginRegistry({ includeClassic: includeClassicIndicators });
  }
  const loader = new PluginRegistry({ pluginsDir, includeClassic: false });
  return cloneRegistryWithoutReload(loader, includeClassicIndicators);
}

/**
 * Runs multi-seed synthetic noise scans (zero-drift random walk or bar permutation) through
 * ResearchScanner to detect look-ahead bias, evaluator asymmetry, or repainting hit inflation.
 */
export async function runSyntheticNoiseBenchmark(
  options: SyntheticNoiseBenchmarkOptions,
): Promise<SyntheticNoiseBenchmarkReport> {
  const mode: SyntheticNoiseBenchmarkMode = options.mode ?? "random_walk";
  if (options.seeds.length === 0) {
    throw new RangeError("runSyntheticNoiseBenchmark requires at least one seed");
  }
  if (mode === "permutation") {
    if (!options.sourceBars || options.sourceBars.length < 2) {
      throw new RangeError("permutation mode requires sourceBars with at least 2 bars");
    }
    if (options.antithetic === true) {
      throw new RangeError("antithetic mode is only supported for random_walk mode");
    }
  }

  const antithetic = options.antithetic ?? mode === "random_walk";
  const barCount = options.barCount ?? DEFAULT_BAR_COUNT;
  const timeframe: Timeframe =
    options.timeframe ??
    (mode === "permutation" ? options.sourceBars![0]!.timeframe : DEFAULT_TIMEFRAME);
  const rawSourceInstrumentId =
    mode === "permutation" ? options.sourceBars![0]!.instrumentId : undefined;
  const sourceInstrumentId =
    rawSourceInstrumentId !== undefined && !rawSourceInstrumentId.startsWith(SYNTHETIC_PREFIX)
      ? rawSourceInstrumentId
      : undefined;
  const instrumentId =
    options.instrumentId !== undefined
      ? assertSyntheticInstrumentId(options.instrumentId, "runSyntheticNoiseBenchmark")
      : rawSourceInstrumentId !== undefined
        ? toSyntheticInstrumentId(rawSourceInstrumentId)
        : DEFAULT_INSTRUMENT_ID;
  const warmupBars = options.warmupBars ?? DEFAULT_WARMUP_BARS;
  const horizonBars = options.horizonBars ?? DEFAULT_HORIZON_BARS;

  const trialSpecs: Array<{ readonly seed: number; readonly invertReturns: boolean }> = [];
  for (const seed of options.seeds) {
    trialSpecs.push({ seed, invertReturns: false });
    if (mode === "random_walk" && antithetic) {
      trialSpecs.push({ seed, invertReturns: true });
    }
  }

  const sharedRegistry = options.registryFactory
    ? undefined
    : options.registry
      ? await cloneRegistryWithoutReload(options.registry, options.includeClassicIndicators)
      : await createPreloadedSharedRegistry(
          options.pluginsDir,
          options.includeClassicIndicators !== false,
        );

  const trials: SyntheticNoiseTrialSummary[] = [];
  const allHits: ScanHitRecord[] = [];
  const allDirectionalRecords: EvaluatedDirectionalRecord[] = [];
  let totalBarsScanned = 0;
  let totalBullish = 0;
  let totalBearish = 0;
  let totalNeutral = 0;

  for (const trial of trialSpecs) {
    const bars =
      mode === "random_walk"
        ? generateRandomWalkBars({
            seed: trial.seed,
            barCount,
            instrumentId,
            timeframe,
            ...(options.startTs !== undefined ? { startTs: options.startTs } : {}),
            ...(options.initialPrice !== undefined ? { initialPrice: options.initialPrice } : {}),
            ...(options.volatilityPerBar !== undefined
              ? { volatilityPerBar: options.volatilityPerBar }
              : {}),
            ...(options.wickVolatility !== undefined
              ? { wickVolatility: options.wickVolatility }
              : {}),
            ...(options.priceDecimals !== undefined
              ? { priceDecimals: options.priceDecimals }
              : {}),
            ...(options.volumeMean !== undefined ? { volumeMean: options.volumeMean } : {}),
            invertReturns: trial.invertReturns,
          })
        : permuteBars(options.sourceBars!, {
            seed: trial.seed,
            instrumentId,
            ...(options.priceDecimals !== undefined ? { priceDecimals: options.priceDecimals } : {}),
          });

    const extraTimeframeBars: Partial<Record<Timeframe, readonly BarRecord[]>> = {};
    if (options.extraTimeframes) {
      for (const extraTf of options.extraTimeframes) {
        if (extraTf !== timeframe) {
          extraTimeframeBars[extraTf] = aggregateSyntheticBars(bars, extraTf);
        }
      }
    }

    const priceScale = options.priceDecimals ?? inferPriceDecimals(bars);
    const instrument = createSyntheticInstrument(instrumentId, priceScale);
    const dataFoundation = createInMemorySyntheticDataFoundation({
      instrument,
      bars,
      ...(Object.keys(extraTimeframeBars).length > 0 ? { extraTimeframeBars } : {}),
    });

    const registry = options.registryFactory
      ? await options.registryFactory(bars)
      : sharedRegistry!;

    const scanner = new ResearchScanner({
      dataFoundation,
      registry,
      ...(options.includeClassicIndicators !== undefined
        ? { includeClassicIndicators: options.includeClassicIndicators }
        : {}),
    });

    const startIdx = Math.min(warmupBars, Math.max(0, bars.length - 1));
    const endIdx = Math.max(startIdx, bars.length - 1 - horizonBars);

    const report = await scanner.scan({
      instrumentId: instrument.instrumentId,
      timeframe,
      startTs: bars[startIdx]!.tsEvent,
      endTs: bars[endIdx]!.tsEvent,
      warmupBars,
      horizonBars,
      ...(options.touchTolerancePct !== undefined
        ? { touchTolerancePct: options.touchTolerancePct }
        : {}),
      ...(options.pluginIds !== undefined ? { pluginIds: options.pluginIds } : {}),
      ...(options.pluginParams !== undefined ? { pluginParams: options.pluginParams } : {}),
      ...(options.indicatorConditions !== undefined
        ? { indicatorConditions: options.indicatorConditions }
        : {}),
    });

    totalBarsScanned += report.barsScanned;
    allHits.push(...report.hits);

    const { records, bullishCount, bearishCount, neutralCount } = evaluateDirectionalHits(
      report.hits,
      bars,
    );
    totalBullish += bullishCount;
    totalBearish += bearishCount;
    totalNeutral += neutralCount;
    allDirectionalRecords.push(...records);

    const trialDirectional = summarizeDirectionalRecords(records);
    trials.push({
      seed: trial.seed,
      invertReturns: trial.invertReturns,
      totalHits: report.hits.length,
      directionalEvaluatedCount: trialDirectional.directionalEvaluatedCount,
      directionalWinRate: trialDirectional.directionalWinRate,
      meanDirectionalReturnPct: trialDirectional.meanDirectionalReturnPct,
      report,
    });
  }

  const pooledDirectional = summarizeDirectionalRecords(allDirectionalRecords);

  return {
    mode,
    instrumentId,
    ...(sourceInstrumentId !== undefined ? { sourceInstrumentId } : {}),
    trialCount: trials.length,
    totalBarsScanned,
    overallSummary: summarizeHits(allHits),
    directionalEvaluatedCount: pooledDirectional.directionalEvaluatedCount,
    bullishCount: totalBullish,
    bearishCount: totalBearish,
    neutralCount: totalNeutral,
    directionalWinRate: pooledDirectional.directionalWinRate,
    meanDirectionalReturnPct: pooledDirectional.meanDirectionalReturnPct,
    meanDirectionalMfePct: pooledDirectional.meanDirectionalMfePct,
    meanDirectionalMaePct: pooledDirectional.meanDirectionalMaePct,
    directionalMfeMinusMaePct: pooledDirectional.directionalMfeMinusMaePct,
    trials,
  };
}
