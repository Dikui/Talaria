import { Decimal } from "decimal.js";
import {
  assertDecimalStr,
  normalizeDecimalStr,
  type BarRecord,
  type DecimalStr,
  type DerivativeKind,
  type DerivativeRecord,
  type HealthReporter,
  type Instrument,
  type LiquidationRecord,
  type MarketTickEvent,
  type OrderBookSummaryRecord,
  type Timeframe,
} from "@talaria/types";
import { barCloseTs } from "./decimal-normalize.js";
import { extractVenueFromInstrumentId } from "./health-probes.js";
import type {
  OrderBookRejectionDetail,
  OrderBookSummaryResult,
} from "./orderbook-summary.js";

const SafeDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

const ZERO_DEC = new SafeDecimal("0");

export const DEFAULT_FUTURE_EVENT_TS_TOLERANCE_MS = 60_000;
export const DEFAULT_CLEAN_RECORDS_TO_RESOLVE_HARD = 5;
export const DEFAULT_CLEAN_RECORDS_TO_RESOLVE_SOFT = 3;
export const DEFAULT_SPIKE_MOVE_THRESHOLD_PCT: DecimalStr = assertDecimalStr("0.10");
export const DEFAULT_SPIKE_MARK_DIVERGENCE_PCT: DecimalStr = assertDecimalStr("0.05");
export const DEFAULT_INGEST_LAG_WARN_MS = 15_000;
export const DEFAULT_INGEST_LAG_CONSECUTIVE_COUNT = 3;
export const DEFAULT_MARK_REF_MAX_AGE_MS = 24 * 3_600_000;

const PERIODIC_DERIVATIVE_KINDS = new Set<DerivativeKind>([
  "top_long_short_position_ratio",
  "top_long_short_account_ratio",
  "global_long_short_ratio",
  "taker_buy_volume",
  "taker_sell_volume",
]);

function isPeriodicBucketDerivative(record: DerivativeRecord): boolean {
  return (
    (record.granularity !== undefined && record.granularity.length > 0) ||
    PERIODIC_DERIVATIVE_KINDS.has(record.kind)
  );
}

export interface DataIntegrityThresholds {
  readonly futureEventTsToleranceMs?: number;
  readonly cleanRecordsToResolveHard?: number;
  readonly cleanRecordsToResolveSoft?: number;
  readonly spikeMoveThresholdPct?: DecimalStr;
  readonly spikeMarkDivergencePct?: DecimalStr;
  readonly ingestLagWarnMs?: number;
  readonly ingestLagConsecutiveCount?: number;
  readonly markRefMaxAgeMs?: number;
}

export interface PriceSpikeCheckResult {
  readonly message: string;
  readonly moveRatio: DecimalStr;
  readonly extremePrice: DecimalStr;
  readonly prevClose: DecimalStr;
  readonly markPrice?: DecimalStr;
  readonly indexPrice?: DecimalStr;
  readonly divergenceRatio?: DecimalStr;
}

function parseSafeDecimal(raw: string): InstanceType<typeof SafeDecimal> | null {
  try {
    const dec = new SafeDecimal(raw);
    return dec.isFinite() ? dec : null;
  } catch {
    return null;
  }
}

function toRatioDecimalStr(value: InstanceType<typeof SafeDecimal>): DecimalStr {
  if (value.isZero()) {
    return assertDecimalStr("0");
  }
  return normalizeDecimalStr(
    assertDecimalStr(value.toDecimalPlaces(6, Decimal.ROUND_HALF_UP).toFixed()),
  );
}

/**
 * Checks hard OHLCV mathematical and geometric invariants using `decimal.js`.
 * Returns a human-readable rejection reason, or `null` if valid.
 */
export function checkBarHardOhlcInvariants(bar: BarRecord): string | null {
  const open = parseSafeDecimal(bar.open);
  const high = parseSafeDecimal(bar.high);
  const low = parseSafeDecimal(bar.low);
  const close = parseSafeDecimal(bar.close);
  const volume = parseSafeDecimal(bar.volume);
  if (!open || !high || !low || !close || !volume) {
    return `Non-finite OHLCV decimal value on ${bar.instrumentId} (${bar.timeframe})`;
  }
  if (open.lte(ZERO_DEC) || high.lte(ZERO_DEC) || low.lte(ZERO_DEC) || close.lte(ZERO_DEC)) {
    return `Non-positive OHLC price on ${bar.instrumentId} (${bar.timeframe}): o=${bar.open}, h=${bar.high}, l=${bar.low}, c=${bar.close}`;
  }
  if (volume.lt(ZERO_DEC)) {
    return `Negative bar volume (${bar.volume}) on ${bar.instrumentId} (${bar.timeframe})`;
  }
  const maxOc = SafeDecimal.max(open, close);
  const minOc = SafeDecimal.min(open, close);
  if (high.lt(maxOc)) {
    return `Broken OHLC geometry on ${bar.instrumentId} (${bar.timeframe}): high (${bar.high}) < max(open, close) (${maxOc.toFixed()})`;
  }
  if (low.gt(minOc)) {
    return `Broken OHLC geometry on ${bar.instrumentId} (${bar.timeframe}): low (${bar.low}) > min(open, close) (${minOc.toFixed()})`;
  }
  return null;
}

/**
 * Checks soft bar volume consistency invariants (`takerBuyVolume <= volume` and non-negative
 * `quoteVolume` / `takerBuyQuoteVolume` / `takerBuyVolume`) using `decimal.js`.
 */
export function checkBarVolumeInconsistent(bar: BarRecord): string | null {
  const volume = parseSafeDecimal(bar.volume);
  if (!volume) {
    return null;
  }
  if (bar.quoteVolume !== undefined) {
    const qv = parseSafeDecimal(bar.quoteVolume);
    if (!qv || qv.lt(ZERO_DEC)) {
      return `Negative quoteVolume (${bar.quoteVolume}) on ${bar.instrumentId} (${bar.timeframe})`;
    }
  }
  if (bar.takerBuyQuoteVolume !== undefined) {
    const tbqv = parseSafeDecimal(bar.takerBuyQuoteVolume);
    if (!tbqv || tbqv.lt(ZERO_DEC)) {
      return `Negative takerBuyQuoteVolume (${bar.takerBuyQuoteVolume}) on ${bar.instrumentId} (${bar.timeframe})`;
    }
  }
  if (bar.takerBuyVolume !== undefined) {
    const tbv = parseSafeDecimal(bar.takerBuyVolume);
    if (!tbv || tbv.lt(ZERO_DEC)) {
      return `Negative takerBuyVolume (${bar.takerBuyVolume}) on ${bar.instrumentId} (${bar.timeframe})`;
    }
    if (tbv.gt(volume)) {
      return `takerBuyVolume (${bar.takerBuyVolume}) exceeds bar volume (${bar.volume}) on ${bar.instrumentId} (${bar.timeframe})`;
    }
  }
  return null;
}

/**
 * Checks hard OrderBookSummary invariants (`bestBid > 0`, `bestAsk > 0`, `bestAsk >= bestBid`)
 * using `decimal.js`.
 */
export function checkOrderBookHardInvariants(record: OrderBookSummaryRecord): string | null {
  const bestBid = parseSafeDecimal(record.bestBid);
  const bestAsk = parseSafeDecimal(record.bestAsk);
  if (!bestBid || !bestAsk) {
    return `Non-finite BBO in orderbook summary for ${record.instrumentId}`;
  }
  if (bestBid.lte(ZERO_DEC) || bestAsk.lte(ZERO_DEC)) {
    return `Non-positive BBO in orderbook summary for ${record.instrumentId} (bestBid=${record.bestBid}, bestAsk=${record.bestAsk})`;
  }
  if (bestAsk.lt(bestBid)) {
    return `Crossed order book for ${record.instrumentId}: bestAsk (${record.bestAsk}) < bestBid (${record.bestBid})`;
  }
  return null;
}

/**
 * Checks whether an event timestamp exceeds `nowTs + toleranceMs`.
 */
export function checkFutureEventTs(
  tsEvent: number,
  nowTs: number,
  toleranceMs = DEFAULT_FUTURE_EVENT_TS_TOLERANCE_MS,
): string | null {
  if (tsEvent > nowTs + toleranceMs) {
    return `Future event timestamp tsEvent=${tsEvent} exceeds now=${nowTs} + ${toleranceMs}ms`;
  }
  return null;
}

/**
 * Evaluates whether a closed bar exhibits an extreme single-bar move or wick from the prior
 * closed bar's close without `mark_price` / `index_price` confirmation.
 */
export function checkBarUnconfirmedPriceSpike(params: {
  readonly bar: BarRecord;
  readonly prevClose?: DecimalStr;
  readonly preSpikeClose?: DecimalStr;
  readonly markPrice?: { readonly value: DecimalStr; readonly tsEvent: number };
  readonly indexPrice?: { readonly value: DecimalStr; readonly tsEvent: number };
  readonly spikeMoveThresholdPct?: DecimalStr;
  readonly spikeMarkDivergencePct?: DecimalStr;
  readonly markRefMaxAgeMs?: number;
}): PriceSpikeCheckResult | null {
  const { bar, prevClose, preSpikeClose, markPrice, indexPrice } = params;
  if (prevClose === undefined) {
    return null;
  }
  const prevDec = parseSafeDecimal(prevClose);
  const highDec = parseSafeDecimal(bar.high);
  const lowDec = parseSafeDecimal(bar.low);
  const closeDec = parseSafeDecimal(bar.close);
  if (!prevDec || prevDec.lte(ZERO_DEC) || !highDec || !lowDec || !closeDec) {
    return null;
  }

  const moveThreshold = new SafeDecimal(
    params.spikeMoveThresholdPct ?? DEFAULT_SPIKE_MOVE_THRESHOLD_PCT,
  );
  const divThreshold = new SafeDecimal(
    params.spikeMarkDivergencePct ?? DEFAULT_SPIKE_MARK_DIVERGENCE_PCT,
  );

  // If the prior bar was an unconfirmed close spike and this bar snaps right back to preSpikeClose
  // without extreme wicks, treat the snap-back as recovery rather than a new spike.
  if (preSpikeClose !== undefined) {
    const preDec = parseSafeDecimal(preSpikeClose);
    if (preDec && preDec.gt(ZERO_DEC)) {
      const snapCloseDiff = closeDec.minus(preDec).abs().dividedBy(preDec);
      const snapHighDiff = highDec.minus(preDec).abs().dividedBy(preDec);
      const snapLowDiff = lowDec.minus(preDec).abs().dividedBy(preDec);
      if (
        snapCloseDiff.lte(divThreshold) &&
        snapHighDiff.lte(moveThreshold) &&
        snapLowDiff.lte(moveThreshold)
      ) {
        return null;
      }
    }
  }

  const closeMove = closeDec.minus(prevDec).abs().dividedBy(prevDec);
  const highMove = highDec.minus(prevDec).abs().dividedBy(prevDec);
  const lowMove = lowDec.minus(prevDec).abs().dividedBy(prevDec);

  let maxMove = closeMove;
  let extremeDec = closeDec;
  let extremeStr = bar.close;
  if (highMove.gt(maxMove)) {
    maxMove = highMove;
    extremeDec = highDec;
    extremeStr = bar.high;
  }
  if (lowMove.gt(maxMove)) {
    maxMove = lowMove;
    extremeDec = lowDec;
    extremeStr = bar.low;
  }

  if (maxMove.lte(moveThreshold)) {
    return null;
  }

  const barRefTs = barCloseTs(bar.tsEvent, bar.timeframe);
  const maxAgeMs = params.markRefMaxAgeMs ?? DEFAULT_MARK_REF_MAX_AGE_MS;
  const applicableRefs: Array<{
    readonly kind: "mark_price" | "index_price";
    readonly str: DecimalStr;
    readonly dec: InstanceType<typeof SafeDecimal>;
  }> = [];

  for (const candidate of [
    markPrice ? { kind: "mark_price" as const, entry: markPrice } : null,
    indexPrice ? { kind: "index_price" as const, entry: indexPrice } : null,
  ]) {
    if (!candidate) continue;
    const refDec = parseSafeDecimal(candidate.entry.value);
    if (!refDec || refDec.lte(ZERO_DEC)) continue;
    if (Math.abs(barRefTs - candidate.entry.tsEvent) > maxAgeMs) continue;
    applicableRefs.push({
      kind: candidate.kind,
      str: candidate.entry.value,
      dec: refDec,
    });
  }

  let maxDivergence: InstanceType<typeof SafeDecimal> | undefined;
  if (applicableRefs.length > 0) {
    for (const ref of applicableRefs) {
      const div = extremeDec.minus(ref.dec).abs().dividedBy(ref.dec);
      if (div.lte(divThreshold)) {
        // Confirmed by mark_price or index_price
        return null;
      }
      if (!maxDivergence || div.gt(maxDivergence)) {
        maxDivergence = div;
      }
    }
  }

  const moveStr = toRatioDecimalStr(maxMove);
  const divStr = maxDivergence ? toRatioDecimalStr(maxDivergence) : undefined;
  const markStr = applicableRefs.find((r) => r.kind === "mark_price")?.str;
  const indexStr = applicableRefs.find((r) => r.kind === "index_price")?.str;

  const refDesc =
    applicableRefs.length > 0
      ? `diverging ${divStr ?? ""} from ${applicableRefs.map((r) => `${r.kind}=${r.str}`).join(", ")}`
      : "without mark/index confirmation";

  return {
    message: `Unconfirmed price spike on ${bar.instrumentId} (${bar.timeframe}): extreme=${extremeStr} vs prevClose=${prevClose} (move=${moveStr}), ${refDesc}`,
    moveRatio: moveStr,
    extremePrice: extremeStr,
    prevClose,
    ...(markStr !== undefined ? { markPrice: markStr } : {}),
    ...(indexStr !== undefined ? { indexPrice: indexStr } : {}),
    ...(divStr !== undefined ? { divergenceRatio: divStr } : {}),
  };
}

interface StreakState {
  active: boolean;
  cleanStreak: number;
}

interface SpikeStreakState {
  active: boolean;
  cleanStreak: number;
  lastClose?: DecimalStr;
  preSpikeClose?: DecimalStr;
}

interface LagStreakState {
  active: boolean;
  highLagStreak: number;
  lastHighLagEventRefTs?: number;
  lastHighLagSubKeys?: Set<string>;
}

/**
 * Stateful per-stream tracker for raw L2 order book extraction rejections and recovery
 * (`DATA_BOOK_CROSSED_OR_EMPTY`) used by exchange feed adapters.
 */
export class OrderBookIntegrityTracker {
  private readonly states = new Map<string, StreakState>();
  private readonly cleanRecordsToResolve: number;

  constructor(cleanRecordsToResolve = DEFAULT_CLEAN_RECORDS_TO_RESOLVE_HARD) {
    this.cleanRecordsToResolve = Math.max(1, cleanRecordsToResolve);
  }

  handleExtractionResult(
    result: OrderBookSummaryResult,
    instrument: Instrument,
    health: HealthReporter,
    nowTs: number,
  ): OrderBookSummaryRecord | null {
    const streamKey = `ob:${instrument.instrumentId}`;
    let state = this.states.get(streamKey);
    if (!state) {
      state = { active: false, cleanStreak: 0 };
      this.states.set(streamKey, state);
    }

    if (!result.ok) {
      state.active = true;
      state.cleanStreak = 0;
      this.reportRejection(result.rejection, instrument.venue, health, nowTs);
      return null;
    }

    if (state.active) {
      state.cleanStreak += 1;
      if (state.cleanStreak >= this.cleanRecordsToResolve) {
        state.active = false;
        state.cleanStreak = 0;
        health.resolveAnomaly({
          code: "DATA_BOOK_CROSSED_OR_EMPTY",
          venue: instrument.venue,
          instrumentId: instrument.instrumentId,
          streamKey,
          immediate: true,
          ts: nowTs,
          reason: "consecutive_valid_orderbooks",
        });
      }
    }
    return result.summary;
  }

  reportRejection(
    rejection: OrderBookRejectionDetail,
    venue: string | undefined,
    health: HealthReporter,
    nowTs: number,
  ): void {
    const resolvedVenue = venue ?? extractVenueFromInstrumentId(rejection.instrumentId);
    const streamKey = `ob:${rejection.instrumentId}`;
    let state = this.states.get(streamKey);
    if (!state) {
      state = { active: true, cleanStreak: 0 };
      this.states.set(streamKey, state);
    } else {
      state.active = true;
      state.cleanStreak = 0;
    }
    health.reportAnomaly({
      code: "DATA_BOOK_CROSSED_OR_EMPTY",
      category: "data_integrity",
      severity: "error",
      sourceLayer: "data-foundation",
      ...(resolvedVenue !== undefined ? { venue: resolvedVenue } : {}),
      instrumentId: rejection.instrumentId,
      streamKey,
      ts: nowTs,
      message: rejection.message,
      metadata: {
        reason: rejection.reason,
        tsEvent: rejection.tsEvent,
        tsAvailable: rejection.tsAvailable,
        ...(rejection.bestBid !== undefined ? { bestBid: rejection.bestBid } : {}),
        ...(rejection.bestAsk !== undefined ? { bestAsk: rejection.bestAsk } : {}),
      },
    });
  }
}

export interface DataIntegrityGuardOptions extends DataIntegrityThresholds {
  readonly health: HealthReporter;
  readonly now: () => number;
  readonly getLatestDerivatives?: (
    instrumentId: string,
  ) => ReadonlyMap<DerivativeKind, DerivativeRecord> | undefined;
}

/**
 * Deterministic `decimal.js`-backed data integrity guard enforcing hard-invariant rejection
 * (drop before hot/cold storage) and soft-anomaly flagging (preserve genuine record) across
 * all `Data Foundation` ingest and live stream paths.
 */
export class DataIntegrityGuard {
  private readonly health: HealthReporter;
  private readonly now: () => number;
  private readonly getLatestDerivatives?: (
    instrumentId: string,
  ) => ReadonlyMap<DerivativeKind, DerivativeRecord> | undefined;

  private readonly futureEventTsToleranceMs: number;
  private readonly cleanRecordsToResolveHard: number;
  private readonly cleanRecordsToResolveSoft: number;
  private readonly spikeMoveThresholdPct: DecimalStr;
  private readonly spikeMarkDivergencePct: DecimalStr;
  private readonly ingestLagWarnMs: number;
  private readonly ingestLagConsecutiveCount: number;
  private readonly markRefMaxAgeMs: number;

  private readonly ohlcStates = new Map<string, StreakState>();
  private readonly bookStates = new Map<string, StreakState>();
  private readonly futureTsStates = new Map<string, StreakState>();
  private readonly spikeStates = new Map<string, SpikeStreakState>();
  private readonly volumeStates = new Map<string, StreakState>();
  private readonly lagStates = new Map<string, LagStreakState>();

  constructor(options: DataIntegrityGuardOptions) {
    this.health = options.health;
    this.now = options.now;
    this.getLatestDerivatives = options.getLatestDerivatives;
    this.futureEventTsToleranceMs = Math.max(
      0,
      options.futureEventTsToleranceMs ?? DEFAULT_FUTURE_EVENT_TS_TOLERANCE_MS,
    );
    this.cleanRecordsToResolveHard = Math.max(
      1,
      options.cleanRecordsToResolveHard ?? DEFAULT_CLEAN_RECORDS_TO_RESOLVE_HARD,
    );
    this.cleanRecordsToResolveSoft = Math.max(
      1,
      options.cleanRecordsToResolveSoft ?? DEFAULT_CLEAN_RECORDS_TO_RESOLVE_SOFT,
    );
    this.spikeMoveThresholdPct =
      options.spikeMoveThresholdPct !== undefined
        ? assertDecimalStr(options.spikeMoveThresholdPct)
        : DEFAULT_SPIKE_MOVE_THRESHOLD_PCT;
    this.spikeMarkDivergencePct =
      options.spikeMarkDivergencePct !== undefined
        ? assertDecimalStr(options.spikeMarkDivergencePct)
        : DEFAULT_SPIKE_MARK_DIVERGENCE_PCT;
    this.ingestLagWarnMs = Math.max(
      0,
      options.ingestLagWarnMs ?? DEFAULT_INGEST_LAG_WARN_MS,
    );
    this.ingestLagConsecutiveCount = Math.max(
      1,
      options.ingestLagConsecutiveCount ?? DEFAULT_INGEST_LAG_CONSECUTIVE_COUNT,
    );
    this.markRefMaxAgeMs = Math.max(
      0,
      options.markRefMaxAgeMs ?? DEFAULT_MARK_REF_MAX_AGE_MS,
    );
  }

  private getOrCreateStreak(map: Map<string, StreakState>, key: string): StreakState {
    let state = map.get(key);
    if (!state) {
      state = { active: false, cleanStreak: 0 };
      map.set(key, state);
    }
    return state;
  }

  private recordHardCheck(params: {
    readonly stateMap: Map<string, StreakState>;
    readonly code: string;
    readonly venue: string | undefined;
    readonly instrumentId: string;
    readonly streamKey: string;
    readonly errorMessage: string | null;
    readonly countTowardResolve: boolean;
    readonly nowTs: number;
    readonly resolveReason: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
  }): boolean {
    const state = this.getOrCreateStreak(params.stateMap, params.streamKey);
    if (params.errorMessage !== null) {
      state.active = true;
      state.cleanStreak = 0;
      this.health.reportAnomaly({
        code: params.code,
        category: "data_integrity",
        severity: "error",
        sourceLayer: "data-foundation",
        ...(params.venue !== undefined ? { venue: params.venue } : {}),
        instrumentId: params.instrumentId,
        streamKey: params.streamKey,
        ts: params.nowTs,
        message: params.errorMessage,
        ...(params.metadata !== undefined ? { metadata: params.metadata } : {}),
      });
      return false;
    }

    if (params.countTowardResolve && state.active) {
      state.cleanStreak += 1;
      if (state.cleanStreak >= this.cleanRecordsToResolveHard) {
        state.active = false;
        state.cleanStreak = 0;
        this.health.resolveAnomaly({
          code: params.code,
          ...(params.venue !== undefined ? { venue: params.venue } : {}),
          instrumentId: params.instrumentId,
          streamKey: params.streamKey,
          immediate: true,
          ts: params.nowTs,
          reason: params.resolveReason,
        });
      }
    }
    return true;
  }

  private recordSoftCheck(params: {
    readonly stateMap: Map<string, StreakState>;
    readonly code: string;
    readonly venue: string | undefined;
    readonly instrumentId: string;
    readonly streamKey: string;
    readonly warnMessage: string | null;
    readonly nowTs: number;
    readonly resolveReason: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
  }): void {
    const state = this.getOrCreateStreak(params.stateMap, params.streamKey);
    if (params.warnMessage !== null) {
      state.active = true;
      state.cleanStreak = 0;
      this.health.reportAnomaly({
        code: params.code,
        category: "data_integrity",
        severity: "warn",
        sourceLayer: "data-foundation",
        ...(params.venue !== undefined ? { venue: params.venue } : {}),
        instrumentId: params.instrumentId,
        streamKey: params.streamKey,
        ts: params.nowTs,
        message: params.warnMessage,
        ...(params.metadata !== undefined ? { metadata: params.metadata } : {}),
      });
      return;
    }

    if (state.active) {
      state.cleanStreak += 1;
      if (state.cleanStreak >= this.cleanRecordsToResolveSoft) {
        state.active = false;
        state.cleanStreak = 0;
        this.health.resolveAnomaly({
          code: params.code,
          ...(params.venue !== undefined ? { venue: params.venue } : {}),
          instrumentId: params.instrumentId,
          streamKey: params.streamKey,
          immediate: true,
          ts: params.nowTs,
          reason: params.resolveReason,
        });
      }
    }
  }

  private recordRealtimeLag(params: {
    readonly venue: string | undefined;
    readonly instrumentId: string;
    readonly streamKey: string;
    readonly subKey?: string;
    readonly eventRefTs: number;
    readonly tsAvailable: number;
    readonly nowTs: number;
  }): void {
    const lagMs = params.tsAvailable - params.eventRefTs;
    let state = this.lagStates.get(params.streamKey);
    if (!state) {
      state = { active: false, highLagStreak: 0 };
      this.lagStates.set(params.streamKey, state);
    }

    if (lagMs > this.ingestLagWarnMs) {
      if (
        params.subKey !== undefined &&
        state.lastHighLagEventRefTs === params.eventRefTs &&
        state.lastHighLagSubKeys !== undefined &&
        !state.lastHighLagSubKeys.has(params.subKey)
      ) {
        state.lastHighLagSubKeys.add(params.subKey);
        return;
      }

      state.lastHighLagEventRefTs = params.eventRefTs;
      state.lastHighLagSubKeys =
        params.subKey !== undefined ? new Set([params.subKey]) : undefined;
      state.highLagStreak += 1;
      if (state.highLagStreak >= this.ingestLagConsecutiveCount) {
        state.active = true;
        this.health.reportAnomaly({
          code: "DATA_INGEST_LAG_HIGH",
          category: "data_integrity",
          severity: "warn",
          transient: true,
          sourceLayer: "data-foundation",
          ...(params.venue !== undefined ? { venue: params.venue } : {}),
          instrumentId: params.instrumentId,
          streamKey: params.streamKey,
          ts: params.nowTs,
          message: `Sustained high ingest lag on ${params.streamKey}: ${lagMs}ms > ${this.ingestLagWarnMs}ms (${state.highLagStreak} consecutive updates)`,
          metadata: {
            lagMs,
            thresholdMs: this.ingestLagWarnMs,
            consecutiveCount: state.highLagStreak,
            eventRefTs: params.eventRefTs,
            tsAvailable: params.tsAvailable,
          },
        });
      }
      return;
    }

    state.highLagStreak = 0;
    state.lastHighLagEventRefTs = undefined;
    state.lastHighLagSubKeys = undefined;
    if (state.active) {
      state.active = false;
      this.health.resolveAnomaly({
        code: "DATA_INGEST_LAG_HIGH",
        ...(params.venue !== undefined ? { venue: params.venue } : {}),
        instrumentId: params.instrumentId,
        streamKey: params.streamKey,
        immediate: true,
        ts: params.nowTs,
        reason: "ingest_lag_within_threshold",
      });
    }
  }

  private evaluateBarPriceSpike(
    bar: BarRecord,
    venue: string | undefined,
    streamKey: string,
    nowTs: number,
  ): void {
    let state = this.spikeStates.get(streamKey);
    if (!state) {
      state = { active: false, cleanStreak: 0 };
      this.spikeStates.set(streamKey, state);
    }

    const latestDerivs = this.getLatestDerivatives?.(bar.instrumentId);
    const mark = latestDerivs?.get("mark_price");
    const index = latestDerivs?.get("index_price");

    const spike = checkBarUnconfirmedPriceSpike({
      bar,
      prevClose: state.lastClose,
      preSpikeClose: state.preSpikeClose,
      ...(mark !== undefined ? { markPrice: { value: mark.value, tsEvent: mark.tsEvent } } : {}),
      ...(index !== undefined
        ? { indexPrice: { value: index.value, tsEvent: index.tsEvent } }
        : {}),
      spikeMoveThresholdPct: this.spikeMoveThresholdPct,
      spikeMarkDivergencePct: this.spikeMarkDivergencePct,
      markRefMaxAgeMs: this.markRefMaxAgeMs,
    });

    if (spike !== null) {
      state.active = true;
      state.cleanStreak = 0;
      state.preSpikeClose = state.lastClose;
      state.lastClose = bar.close;
      this.health.reportAnomaly({
        code: "DATA_PRICE_SPIKE_UNCONFIRMED",
        category: "data_integrity",
        severity: "warn",
        sourceLayer: "data-foundation",
        ...(venue !== undefined ? { venue } : {}),
        instrumentId: bar.instrumentId,
        streamKey,
        ts: nowTs,
        message: spike.message,
        metadata: {
          timeframe: bar.timeframe,
          tsEvent: bar.tsEvent,
          moveRatio: spike.moveRatio,
          extremePrice: spike.extremePrice,
          prevClose: spike.prevClose,
          ...(spike.markPrice !== undefined ? { markPrice: spike.markPrice } : {}),
          ...(spike.indexPrice !== undefined ? { indexPrice: spike.indexPrice } : {}),
          ...(spike.divergenceRatio !== undefined
            ? { divergenceRatio: spike.divergenceRatio }
            : {}),
        },
      });
      return;
    }

    state.preSpikeClose = undefined;
    state.lastClose = bar.close;
    if (state.active) {
      state.cleanStreak += 1;
      if (state.cleanStreak >= this.cleanRecordsToResolveSoft) {
        state.active = false;
        state.cleanStreak = 0;
        this.health.resolveAnomaly({
          code: "DATA_PRICE_SPIKE_UNCONFIRMED",
          ...(venue !== undefined ? { venue } : {}),
          instrumentId: bar.instrumentId,
          streamKey,
          immediate: true,
          ts: nowTs,
          reason: "consecutive_clean_bars",
        });
      }
    }
  }

  /**
   * Seeds the latest known close price for spike detection from historical/backfilled bars
   * without emitting spike warnings on historical archives.
   */
  seedLatestBarClose(bar: BarRecord): void {
    if (!bar.isClosed) {
      return;
    }
    const streamKey = `${bar.instrumentId}:${bar.timeframe}`;
    let state = this.spikeStates.get(streamKey);
    if (!state) {
      state = { active: false, cleanStreak: 0 };
      this.spikeStates.set(streamKey, state);
    }
    state.lastClose = bar.close;
  }

  /**
   * Validates a bar (`ingestBar`, `subscribeRealtime`, `ingestTick`, or backfill).
   * Returns `true` if the bar passes all hard invariants (safe to persist/emit), or `false` if dropped.
   */
  validateBar(
    bar: BarRecord,
    instrument: Instrument | undefined,
    options: {
      readonly isRealtime: boolean;
      readonly evaluateSpike: boolean;
      readonly tickTsEvent?: number;
      readonly tickTsAvailable?: number;
    },
  ): boolean {
    const nowTs = this.now();
    const venue = instrument?.venue ?? extractVenueFromInstrumentId(bar.instrumentId);
    const streamKey = `${bar.instrumentId}:${bar.timeframe}`;
    const countTowardResolve = bar.isClosed;

    const ohlcErr = checkBarHardOhlcInvariants(bar);
    const ohlcOk = this.recordHardCheck({
      stateMap: this.ohlcStates,
      code: "DATA_BAR_OHLC_INVALID",
      venue,
      instrumentId: bar.instrumentId,
      streamKey,
      errorMessage: ohlcErr,
      countTowardResolve,
      nowTs,
      resolveReason: "consecutive_valid_bars",
      metadata: {
        timeframe: bar.timeframe,
        tsEvent: bar.tsEvent,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: bar.volume,
      },
    });
    if (!ohlcOk) {
      return false;
    }

    const effectiveTsEvent =
      options.tickTsEvent !== undefined ? Math.max(options.tickTsEvent, bar.tsEvent) : bar.tsEvent;
    const futureErr = checkFutureEventTs(
      effectiveTsEvent,
      nowTs,
      this.futureEventTsToleranceMs,
    );
    const futureOk = this.recordHardCheck({
      stateMap: this.futureTsStates,
      code: "DATA_FUTURE_EVENT_TS",
      venue,
      instrumentId: bar.instrumentId,
      streamKey,
      errorMessage: futureErr,
      countTowardResolve,
      nowTs,
      resolveReason: "consecutive_valid_timestamps",
      metadata: {
        kind: "bars",
        timeframe: bar.timeframe,
        tsEvent: effectiveTsEvent,
        nowTs,
        toleranceMs: this.futureEventTsToleranceMs,
      },
    });
    if (!futureOk) {
      return false;
    }

    // Soft anomalies: preserve genuine market record in storage
    const volWarn = checkBarVolumeInconsistent(bar);
    if (bar.isClosed || volWarn !== null) {
      this.recordSoftCheck({
        stateMap: this.volumeStates,
        code: "DATA_VOLUME_INCONSISTENT",
        venue,
        instrumentId: bar.instrumentId,
        streamKey,
        warnMessage: volWarn,
        nowTs,
        resolveReason: "consecutive_clean_bars",
        metadata: {
          timeframe: bar.timeframe,
          tsEvent: bar.tsEvent,
          volume: bar.volume,
          ...(bar.quoteVolume !== undefined ? { quoteVolume: bar.quoteVolume } : {}),
          ...(bar.takerBuyVolume !== undefined ? { takerBuyVolume: bar.takerBuyVolume } : {}),
          ...(bar.takerBuyQuoteVolume !== undefined
            ? { takerBuyQuoteVolume: bar.takerBuyQuoteVolume }
            : {}),
        },
      });
    }

    if (options.evaluateSpike && bar.isClosed) {
      this.evaluateBarPriceSpike(bar, venue, streamKey, nowTs);
    }

    if (options.isRealtime && bar.isClosed) {
      const tsAvail = options.tickTsAvailable ?? bar.tsAvailable;
      this.recordRealtimeLag({
        venue,
        instrumentId: bar.instrumentId,
        streamKey,
        eventRefTs: barCloseTs(bar.tsEvent, bar.timeframe),
        tsAvailable: tsAvail,
        nowTs,
      });
    }

    return true;
  }

  validateBarTick(
    tick: MarketTickEvent,
    instrument: Instrument | undefined,
  ): boolean {
    const isClosed = tick.isBarClosed && tick.bar.isClosed;
    return this.validateBar(tick.bar, instrument, {
      isRealtime: true,
      evaluateSpike: isClosed,
      tickTsEvent: tick.tsEvent,
      tickTsAvailable: tick.tsAvailable,
    });
  }

  validateDerivative(
    record: DerivativeRecord,
    instrument: Instrument | undefined,
    options: { readonly isRealtime: boolean },
  ): boolean {
    const nowTs = this.now();
    const venue = instrument?.venue ?? extractVenueFromInstrumentId(record.instrumentId);
    const streamKey = `deriv:${record.instrumentId}`;

    const futureErr = checkFutureEventTs(
      record.tsEvent,
      nowTs,
      this.futureEventTsToleranceMs,
    );
    const futureOk = this.recordHardCheck({
      stateMap: this.futureTsStates,
      code: "DATA_FUTURE_EVENT_TS",
      venue,
      instrumentId: record.instrumentId,
      streamKey,
      errorMessage: futureErr,
      countTowardResolve: true,
      nowTs,
      resolveReason: "consecutive_valid_timestamps",
      metadata: {
        kind: "derivatives",
        derivativeKind: record.kind,
        tsEvent: record.tsEvent,
        nowTs,
        toleranceMs: this.futureEventTsToleranceMs,
      },
    });
    if (!futureOk) {
      return false;
    }

    if (options.isRealtime && !isPeriodicBucketDerivative(record)) {
      this.recordRealtimeLag({
        venue,
        instrumentId: record.instrumentId,
        streamKey,
        subKey: record.kind,
        eventRefTs: record.tsEvent,
        tsAvailable: record.tsAvailable,
        nowTs,
      });
    }

    return true;
  }

  validateLiquidation(
    record: LiquidationRecord,
    instrument: Instrument | undefined,
    options: { readonly isRealtime: boolean },
  ): boolean {
    const nowTs = this.now();
    const venue = instrument?.venue ?? extractVenueFromInstrumentId(record.instrumentId);
    const streamKey = `liq:${record.instrumentId}`;

    const futureErr = checkFutureEventTs(
      record.tsEvent,
      nowTs,
      this.futureEventTsToleranceMs,
    );
    const futureOk = this.recordHardCheck({
      stateMap: this.futureTsStates,
      code: "DATA_FUTURE_EVENT_TS",
      venue,
      instrumentId: record.instrumentId,
      streamKey,
      errorMessage: futureErr,
      countTowardResolve: true,
      nowTs,
      resolveReason: "consecutive_valid_timestamps",
      metadata: {
        kind: "liquidations",
        tsEvent: record.tsEvent,
        nowTs,
        toleranceMs: this.futureEventTsToleranceMs,
      },
    });
    if (!futureOk) {
      return false;
    }

    if (options.isRealtime) {
      this.recordRealtimeLag({
        venue,
        instrumentId: record.instrumentId,
        streamKey,
        eventRefTs: record.tsEvent,
        tsAvailable: record.tsAvailable,
        nowTs,
      });
    }

    return true;
  }

  validateOrderBookSummary(
    record: OrderBookSummaryRecord,
    instrument: Instrument | undefined,
    options: { readonly isRealtime: boolean },
  ): boolean {
    const nowTs = this.now();
    const venue = instrument?.venue ?? extractVenueFromInstrumentId(record.instrumentId);
    const streamKey = `ob:${record.instrumentId}`;

    const bookErr = checkOrderBookHardInvariants(record);
    const bookOk = this.recordHardCheck({
      stateMap: this.bookStates,
      code: "DATA_BOOK_CROSSED_OR_EMPTY",
      venue,
      instrumentId: record.instrumentId,
      streamKey,
      errorMessage: bookErr,
      countTowardResolve: true,
      nowTs,
      resolveReason: "consecutive_valid_orderbooks",
      metadata: {
        tsEvent: record.tsEvent,
        bestBid: record.bestBid,
        bestAsk: record.bestAsk,
      },
    });
    if (!bookOk) {
      return false;
    }

    const futureErr = checkFutureEventTs(
      record.tsEvent,
      nowTs,
      this.futureEventTsToleranceMs,
    );
    const futureOk = this.recordHardCheck({
      stateMap: this.futureTsStates,
      code: "DATA_FUTURE_EVENT_TS",
      venue,
      instrumentId: record.instrumentId,
      streamKey,
      errorMessage: futureErr,
      countTowardResolve: true,
      nowTs,
      resolveReason: "consecutive_valid_timestamps",
      metadata: {
        kind: "orderbook_summary",
        tsEvent: record.tsEvent,
        nowTs,
        toleranceMs: this.futureEventTsToleranceMs,
      },
    });
    if (!futureOk) {
      return false;
    }

    if (options.isRealtime) {
      this.recordRealtimeLag({
        venue,
        instrumentId: record.instrumentId,
        streamKey,
        eventRefTs: record.tsEvent,
        tsAvailable: record.tsAvailable,
        nowTs,
      });
    }

    return true;
  }

  filterValidBarsForBatch(
    bars: readonly BarRecord[],
    instrument: Instrument | undefined,
    options: { readonly seedLatestClose?: boolean } = {},
  ): readonly BarRecord[] {
    if (bars.length === 0) {
      return bars;
    }
    const sorted = [...bars].sort((a, b) => a.tsEvent - b.tsEvent || a.tsAvailable - b.tsAvailable);
    const accepted: BarRecord[] = [];
    for (const bar of sorted) {
      if (
        this.validateBar(bar, instrument, {
          isRealtime: false,
          evaluateSpike: false,
        })
      ) {
        accepted.push(bar);
        if (options.seedLatestClose && bar.isClosed) {
          this.seedLatestBarClose(bar);
        }
      }
    }
    return accepted;
  }

  filterValidDerivativesForBatch(
    records: readonly DerivativeRecord[],
    instrument: Instrument | undefined,
  ): readonly DerivativeRecord[] {
    if (records.length === 0) {
      return records;
    }
    const accepted: DerivativeRecord[] = [];
    for (const rec of records) {
      if (this.validateDerivative(rec, instrument, { isRealtime: false })) {
        accepted.push(rec);
      }
    }
    return accepted;
  }
}
