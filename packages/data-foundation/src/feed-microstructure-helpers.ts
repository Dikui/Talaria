import type {
  DerivativeKind,
  DerivativeRecord,
  HealthReporter,
} from "@talaria/types";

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
          details: { advisory: true, auxiliaryDerivativePoll: true },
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
