interface CacheEntry<T> {
  readonly value: T;
  readonly expiresAt: number;
}

/**
 * Bounded short-TTL cache with single-flight request coalescing to shield
 * upstream exchange REST endpoints from duplicate concurrent lookups.
 */
export class ShortTtlCache {
  private readonly entries = new Map<string, CacheEntry<unknown>>();
  private readonly inflight = new Map<string, Promise<unknown>>();
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options?: { readonly maxEntries?: number; readonly now?: () => number }) {
    this.maxEntries = Math.max(16, options?.maxEntries ?? 1_024);
    this.now = options?.now ?? (() => Date.now());
  }

  async getOrLoad<T>(key: string, ttlMs: number, loader: () => Promise<T>): Promise<T> {
    const nowTs = this.now();
    if (ttlMs > 0) {
      const cached = this.entries.get(key);
      if (cached && cached.expiresAt > nowTs) {
        return cached.value as T;
      }
      if (cached) {
        this.entries.delete(key);
      }
    }

    const pending = this.inflight.get(key);
    if (pending) {
      return (await pending) as T;
    }

    const promise = loader()
      .then((value) => {
        if (ttlMs > 0) {
          this.set(key, value, ttlMs);
        }
        return value;
      })
      .finally(() => {
        this.inflight.delete(key);
      });

    this.inflight.set(key, promise);
    return await promise;
  }

  private set<T>(key: string, value: T, ttlMs: number): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    }
    this.entries.set(key, {
      value,
      expiresAt: this.now() + ttlMs,
    });
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
  }

  clear(): void {
    this.entries.clear();
  }
}

/**
 * Simple fixed-window inbound request limiter protecting the Hub and upstream venues.
 */
export class FixedWindowRateLimiter {
  private readonly maxPerWindow: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private windowStartTs = 0;
  private count = 0;

  constructor(options: {
    readonly maxPerWindow: number;
    readonly windowMs?: number;
    readonly now?: () => number;
  }) {
    this.maxPerWindow = Math.max(1, options.maxPerWindow);
    this.windowMs = Math.max(1_000, options.windowMs ?? 60_000);
    this.now = options.now ?? (() => Date.now());
  }

  allow(): { readonly allowed: boolean; readonly retryAfterSec: number } {
    const nowTs = this.now();
    if (nowTs - this.windowStartTs >= this.windowMs) {
      this.windowStartTs = nowTs;
      this.count = 0;
    }
    if (this.count >= this.maxPerWindow) {
      const remainingMs = Math.max(1_000, this.windowStartTs + this.windowMs - nowTs);
      return {
        allowed: false,
        retryAfterSec: Math.ceil(remainingMs / 1_000),
      };
    }
    this.count += 1;
    return { allowed: true, retryAfterSec: 0 };
  }
}
