import { Decimal } from "decimal.js";
import {
  LiquidationRecordSchema,
  NOOP_HEALTH_REPORTER,
  assertDecimalStr,
  cmpDec,
  liquidationDedupKey,
  normalizeDecimalStr,
  type DecimalStr,
  type DerivativeKind,
  type DerivativeRecord,
  type HealthReporter,
  type Instrument,
  type LiquidationRecord,
  type LiquidationSide,
  type LiquidationSource,
  type OrderBookSummaryRecord,
} from "@talaria/types";
import {
  alignPriceToTick,
  alignQtyToStep,
  barQuoteScale,
  multiplyExchangeDecimal,
  normalizeExchangeDecimal,
} from "./decimal-normalize.js";
import type { OrderBookIntegrityTracker } from "./data-integrity.js";
import type { RawLiquidationEntry, RawOrderBookSnapshot } from "./market-feed.js";
import { extractOrderBookSummaryWithReason } from "./orderbook-summary.js";

const SafeDecimal = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_UP,
});

const ZERO_DEC = new SafeDecimal("0");
const ZERO_DEC_STR = assertDecimalStr("0");

export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export const STALE_STREAM_ABORT_REASON = "STALE_BAR_STREAM";

export function isStaleStreamAbort(signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted && signal.reason === STALE_STREAM_ABORT_REASON);
}

export function raceWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<{ readonly aborted: false; readonly value: T } | { readonly aborted: true }> {
  if (signal?.aborted) {
    void promise.catch(() => {});
    return Promise.resolve({ aborted: true });
  }
  if (!signal) {
    return promise.then((value) => ({ aborted: false as const, value }));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      void promise.catch(() => {});
      resolve({ aborted: true });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve({ aborted: false, value });
      },
      (error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export class BoundedDedupSet {
  private readonly keys = new Set<string>();
  private readonly maxSize: number;

  constructor(maxSize = 5_000) {
    this.maxSize = maxSize;
  }

  has(key: string): boolean {
    return this.keys.has(key);
  }

  add(key: string): boolean {
    if (this.keys.has(key)) {
      return false;
    }
    this.keys.add(key);
    while (this.keys.size > this.maxSize) {
      const oldest = this.keys.values().next().value;
      if (oldest === undefined) break;
      this.keys.delete(oldest);
    }
    return true;
  }
}

export function computeLiquidationNotional(
  price: DecimalStr,
  qty: DecimalStr,
  instrument: Instrument,
): DecimalStr {
  const raw = new SafeDecimal(price)
    .times(new SafeDecimal(qty))
    .toDecimalPlaces(barQuoteScale(instrument), Decimal.ROUND_HALF_UP);
  return raw.isZero()
    ? ZERO_DEC_STR
    : normalizeDecimalStr(assertDecimalStr(raw.toFixed()));
}

export function mapLiquidationPositionSide(
  posSide?: string,
  orderSide?: string,
): LiquidationSide | null {
  const pos = posSide?.trim().toLowerCase();
  if (pos === "long") return "long";
  if (pos === "short") return "short";
  const ord = orderSide?.trim().toLowerCase();
  if (ord === "sell") return "long";
  if (ord === "buy") return "short";
  return null;
}

function parseSafeTimestamp(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const parsed = Number.parseInt(raw.trim(), 10);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

export type LiquidationEventIdBuilder = (ctx: {
  readonly entry: RawLiquidationEntry;
  readonly tsEvent: number;
  readonly side: LiquidationSide;
  readonly price: DecimalStr;
  readonly qty: DecimalStr;
}) => string | undefined;

export function normalizeRawLiquidationEntry(params: {
  readonly instrument: Instrument;
  readonly entry: RawLiquidationEntry;
  readonly tsAvailable: number;
  readonly source: LiquidationSource;
  readonly convertContractSize: boolean;
  readonly buildEventId?: LiquidationEventIdBuilder;
}): LiquidationRecord | null {
  const { instrument, entry, tsAvailable, source, convertContractSize, buildEventId } = params;
  const side = mapLiquidationPositionSide(entry.posSide, entry.side);
  const rawQtyInput = entry.qty ?? entry.amount ?? entry.contracts;
  if (!side || entry.price === undefined || rawQtyInput === undefined) {
    return null;
  }

  let price: DecimalStr;
  let qty: DecimalStr;
  try {
    price = alignPriceToTick(entry.price, instrument.priceTick);
    const baseQty =
      convertContractSize &&
      instrument.contractType === "perpetual" &&
      instrument.contractSize !== undefined
        ? multiplyExchangeDecimal(rawQtyInput, instrument.contractSize)
        : normalizeExchangeDecimal(rawQtyInput);
    qty = alignQtyToStep(baseQty, instrument.qtyStep);
  } catch {
    return null;
  }

  if (cmpDec(price, ZERO_DEC_STR) <= 0 || cmpDec(qty, ZERO_DEC_STR) <= 0) {
    return null;
  }

  let notional: DecimalStr | null = null;
  if (entry.notional !== undefined) {
    try {
      const normalized = normalizeExchangeDecimal(entry.notional);
      const dec = new SafeDecimal(normalized).toDecimalPlaces(8, Decimal.ROUND_HALF_UP);
      if (dec.gt(ZERO_DEC)) {
        notional = normalizeDecimalStr(assertDecimalStr(dec.toFixed()));
      }
    } catch {
      notional = null;
    }
  }
  if (notional === null) {
    notional = computeLiquidationNotional(price, qty, instrument);
  }

  const tsEvent =
    typeof entry.timestamp === "number" && Number.isSafeInteger(entry.timestamp) && entry.timestamp >= 0
      ? entry.timestamp
      : tsAvailable;
  const eventId =
    entry.id ?? buildEventId?.({ entry, tsEvent, side, price, qty });

  return LiquidationRecordSchema.parse({
    instrumentId: instrument.instrumentId,
    tsEvent,
    tsAvailable,
    side,
    price,
    qty,
    notional,
    source,
    ...(eventId ? { eventId } : {}),
  });
}

function expandCcxtLiquidationEntries(
  entry: RawLiquidationEntry,
  expectedOkxInstId?: string,
): readonly RawLiquidationEntry[] {
  const info = entry.info;
  if (info && typeof info === "object") {
    const okxEnvelope = info as { instId?: unknown; details?: unknown };
    if (Array.isArray(okxEnvelope.details)) {
      if (
        expectedOkxInstId &&
        typeof okxEnvelope.instId === "string" &&
        okxEnvelope.instId !== expectedOkxInstId
      ) {
        return [];
      }
      const expanded: RawLiquidationEntry[] = [];
      for (const rawDetail of okxEnvelope.details) {
        if (!rawDetail || typeof rawDetail !== "object") continue;
        const d = rawDetail as {
          instId?: unknown;
          bkPx?: string | number;
          sz?: string | number;
          side?: string;
          posSide?: string;
          ts?: string | number;
        };
        if (
          expectedOkxInstId &&
          typeof d.instId === "string" &&
          d.instId !== expectedOkxInstId
        ) {
          continue;
        }
        expanded.push({
          ...(entry.id ? { id: entry.id } : {}),
          timestamp: parseSafeTimestamp(d.ts) ?? entry.timestamp,
          ...(d.side !== undefined ? { side: d.side } : {}),
          ...(d.posSide !== undefined ? { posSide: d.posSide } : {}),
          ...(d.bkPx !== undefined ? { price: d.bkPx } : {}),
          ...(d.sz !== undefined ? { qty: d.sz } : {}),
        });
      }
      if (expanded.length > 0) {
        return expanded;
      }
    }
  }
  return [entry];
}

export async function* streamWatchLiquidations(params: {
  readonly instrument: Instrument;
  readonly signal?: AbortSignal;
  readonly watchLiquidations: (symbol: string) => Promise<readonly RawLiquidationEntry[]>;
  readonly now: () => number;
  readonly convertContractSize: boolean;
  readonly seen: BoundedDedupSet;
  readonly expectedOkxInstId?: string;
  readonly buildEventId?: LiquidationEventIdBuilder;
}): AsyncIterable<LiquidationRecord> {
  const {
    instrument,
    signal,
    watchLiquidations,
    now,
    convertContractSize,
    seen,
    expectedOkxInstId,
    buildEventId,
  } = params;

  while (!signal?.aborted) {
    const entries = await watchLiquidations(instrument.symbol);
    if (signal?.aborted) break;
    const tsAvailable = now();
    for (const rawEntry of entries) {
      for (const entry of expandCcxtLiquidationEntries(rawEntry, expectedOkxInstId)) {
        const rec = normalizeRawLiquidationEntry({
          instrument,
          entry,
          tsAvailable,
          source: "ws",
          convertContractSize,
          buildEventId,
        });
        if (!rec) continue;
        if (seen.add(liquidationDedupKey(rec))) {
          yield rec;
          if (signal?.aborted) return;
        }
      }
    }
  }
}

export async function* streamOrderBookSummariesWithFallback(params: {
  readonly instrument: Instrument;
  readonly signal?: AbortSignal;
  readonly intervalMs: number;
  readonly now: () => number;
  readonly convertContractSize: boolean;
  readonly limit: number;
  readonly health?: HealthReporter;
  readonly orderBookIntegrity?: OrderBookIntegrityTracker;
  readonly watchOrderBook?: (symbol: string, limit: number) => Promise<RawOrderBookSnapshot>;
  readonly onStaleAbort?: () => Promise<void> | void;
  readonly fetchSummary: (
    instrument: Instrument,
    signal?: AbortSignal,
  ) => Promise<OrderBookSummaryRecord | null>;
}): AsyncIterable<OrderBookSummaryRecord> {
  const {
    instrument,
    signal,
    intervalMs,
    now,
    convertContractSize,
    limit,
    health,
    orderBookIntegrity,
    watchOrderBook,
    onStaleAbort,
    fetchSummary,
  } = params;

  while (!signal?.aborted) {
    let summary: OrderBookSummaryRecord | null = null;
    if (watchOrderBook) {
      const raced = await raceWithAbort(watchOrderBook(instrument.symbol, limit), signal);
      if (raced.aborted) {
        if (isStaleStreamAbort(signal)) {
          await onStaleAbort?.();
        }
        break;
      }
      const snap = raced.value;
      if (signal?.aborted) break;
      const tsAvailable = now();
      const tsEvent =
        typeof snap.timestamp === "number" && Number.isSafeInteger(snap.timestamp) && snap.timestamp >= 0
          ? snap.timestamp
          : tsAvailable;
      const result = extractOrderBookSummaryWithReason({
        instrument,
        bids: snap.bids ?? [],
        asks: snap.asks ?? [],
        tsEvent,
        tsAvailable,
        convertContractSize,
        ...(health && !orderBookIntegrity ? { health } : {}),
      });
      summary = orderBookIntegrity
        ? orderBookIntegrity.handleExtractionResult(
            result,
            instrument,
            health ?? NOOP_HEALTH_REPORTER,
            tsAvailable,
          )
        : result.ok
          ? result.summary
          : null;
    } else {
      summary = await fetchSummary(instrument, signal);
      if (signal?.aborted) break;
    }

    if (summary !== null) {
      yield summary;
    }
    if (signal?.aborted) break;
    await sleepWithAbort(intervalMs, signal);
  }
}

export const PERIODIC_DERIV_BUCKET_MS = 5 * 60_000;
export const PERIODIC_DERIV_SETTLE_DELAY_MS = 15_000;
export const PERIODIC_DERIV_RETRY_DELAY_MS = 15_000;
export const PERIODIC_DERIV_MAX_RETRIES = 2;

export function computePeriodicDerivNextPollDelayMs(
  nowTs: number,
  options?: { readonly bucketMs?: number; readonly settleDelayMs?: number },
): number {
  const bucketMs = Math.max(1, options?.bucketMs ?? PERIODIC_DERIV_BUCKET_MS);
  const settleDelayMs = Math.max(0, options?.settleDelayMs ?? PERIODIC_DERIV_SETTLE_DELAY_MS);
  const currentBucketStart = Math.floor(nowTs / bucketMs) * bucketMs;
  const currentSettleTarget = currentBucketStart + settleDelayMs;
  if (nowTs < currentSettleTarget) {
    return currentSettleTarget - nowTs;
  }
  return Math.max(1, currentBucketStart + bucketMs + settleDelayMs - nowTs);
}

/**
 * Shared 5m-aligned periodic derivative REST poller used by Binance and OKX feeds.
 * Fetches immediately on start, deduplicates already-emitted bucket timestamps per kind,
 * retries up to `PERIODIC_DERIV_MAX_RETRIES` times if the newly closed bucket isn't ready yet,
 * and then sleeps until the next aligned bucket close + settle buffer.
 */
export async function runPeriodicDerivPoller(params: {
  readonly instrumentId: string;
  readonly venue: string;
  readonly componentId: string;
  readonly errorPrefix: string;
  readonly periodicKinds: readonly DerivativeKind[];
  readonly signal: AbortSignal;
  readonly now: () => number;
  readonly health: HealthReporter;
  readonly bucketMs: number;
  readonly settleDelayMs: number;
  readonly canPoll?: (pollStartTs: number) => boolean;
  readonly fetchRecent: (sinceTs: number, untilTs: number) => Promise<readonly DerivativeRecord[]>;
  readonly onItem: (item: DerivativeRecord) => void;
  readonly onBatchComplete?: (pushedCount: number) => Promise<void>;
}): Promise<void> {
  const {
    instrumentId,
    venue,
    componentId,
    errorPrefix,
    periodicKinds,
    signal,
    now,
    health,
    bucketMs,
    settleDelayMs,
    canPoll,
    fetchRecent,
    onItem,
    onBatchComplete,
  } = params;

  if (periodicKinds.length === 0) {
    return;
  }

  const lastEmittedTsByKind = new Map<DerivativeKind, number>();
  let periodicWarned = false;
  let lastCheckedBucketStart = -1;
  let retriesForBucket = 0;

  while (!signal.aborted) {
    const pollStartTs = now();
    if (!canPoll || canPoll(pollStartTs)) {
      try {
        const recent = await fetchRecent(pollStartTs - 3 * bucketMs, pollStartTs);
        const ordered = [...recent].sort((a, b) => a.tsEvent - b.tsEvent);
        let pushedCount = 0;
        for (const item of ordered) {
          const prevTs = lastEmittedTsByKind.get(item.kind) ?? -1;
          if (item.tsEvent > prevTs) {
            lastEmittedTsByKind.set(item.kind, item.tsEvent);
            onItem(item);
            pushedCount += 1;
          }
        }
        if (pushedCount > 0 && onBatchComplete) {
          await onBatchComplete(pushedCount);
        }
        if (periodicWarned) {
          periodicWarned = false;
          health.recordComponentCheck({
            componentId,
            sourceLayer: "data-foundation",
            status: "pass",
            venue,
            instrumentId,
            streamKey: `deriv:${instrumentId}`,
            checkedTs: now(),
          });
        }
      } catch (err) {
        if (signal.aborted) {
          break;
        }
        periodicWarned = true;
        const detail = err instanceof Error ? err.message : String(err);
        health.recordComponentCheck({
          componentId,
          sourceLayer: "data-foundation",
          status: "warn",
          venue,
          instrumentId,
          streamKey: `deriv:${instrumentId}`,
          checkedTs: now(),
          message: `${errorPrefix} periodic derivative REST poll failed: ${detail}`,
        });
      }
    }

    if (signal.aborted) {
      break;
    }

    const doneTs = now();
    const currentBucketStart = Math.floor(doneTs / bucketMs) * bucketMs;
    const isPastSettle = doneTs >= currentBucketStart + settleDelayMs;
    const missingCurrentBucket =
      isPastSettle &&
      periodicKinds.some((k) => (lastEmittedTsByKind.get(k) ?? -1) < currentBucketStart);

    let delayMs: number;
    if (missingCurrentBucket) {
      if (currentBucketStart !== lastCheckedBucketStart) {
        lastCheckedBucketStart = currentBucketStart;
        retriesForBucket = 0;
      }
      if (retriesForBucket < PERIODIC_DERIV_MAX_RETRIES) {
        retriesForBucket += 1;
        delayMs = Math.min(PERIODIC_DERIV_RETRY_DELAY_MS, bucketMs);
      } else {
        delayMs = computePeriodicDerivNextPollDelayMs(doneTs, { bucketMs, settleDelayMs });
      }
    } else {
      delayMs = computePeriodicDerivNextPollDelayMs(doneTs, { bucketMs, settleDelayMs });
    }

    await sleepWithAbort(delayMs, signal);
  }
}
