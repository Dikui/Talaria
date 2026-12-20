import { randomUUID } from "node:crypto";
import {
  WatchlistAlertBatchEventSchema,
  resolveWatchlistAlertSource,
  type OutputSource,
  type Timeframe,
  type WatchlistAlertBatchEvent,
  type WatchlistAlertHit,
  type WatchlistAlertRule,
  type WatchlistAlertTarget,
} from "@talaria/types";

export interface WatchlistAlertAggregatorOptions {
  readonly now: () => number;
  readonly onFlushBatch: (batch: WatchlistAlertBatchEvent) => void;
}

export interface WatchlistHitReservation {
  readonly watchlistAlertId: string;
  readonly instrumentId: string;
  readonly tsTriggered: number;
  readonly batch: PendingBatch;
}

interface PendingBatch {
  readonly watchlistAlertId: string;
  readonly watchlistAlertName: string;
  readonly ruleVersion: number;
  readonly target: WatchlistAlertTarget;
  readonly timeframe: Timeframe;
  readonly source: OutputSource;
  windowStartedTs: number;
  lastHitTs: number;
  readonly hits: WatchlistAlertHit[];
  readonly reservedInstruments: Map<string, number>;
  inFlightCount: number;
  timerExpired: boolean;
  cancelled: boolean;
  suppressedCount: number;
  timer: ReturnType<typeof setTimeout> | null;
}

function cooldownKey(watchlistAlertId: string, instrumentId: string): string {
  return `${watchlistAlertId}|${instrumentId}`;
}

function buildSummaryMessage(
  ruleName: string,
  hits: readonly WatchlistAlertHit[],
  suppressedCount: number,
): string {
  const suppressedSuffix = suppressedCount > 0 ? ` (${suppressedCount} suppressed)` : "";
  if (hits.length === 1) {
    const only = hits[0]!;
    return `${only.instrumentId}: ${only.message}${suppressedSuffix}`;
  }
  const preview = hits
    .slice(0, 5)
    .map((h) => h.instrumentId)
    .join(", ");
  const overflow = hits.length > 5 ? ` +${hits.length - 5} more` : "";
  return `${ruleName} matched ${hits.length} instruments (${preview}${overflow})${suppressedSuffix}`;
}

/**
 * In-memory anti-spam coordinator for `Watchlist Alert` rules (strict integer timestamps):
 * - Per-instrument cooldown (default 15m)
 * - Cross-instrument batch aggregation window (default 10s)
 * - Per-rule sliding rate-limit cap (default 30 triggers / 3m) tracking `suppressedCount`
 */
export class WatchlistAlertAggregator {
  private readonly now: () => number;
  private readonly onFlushBatch: (batch: WatchlistAlertBatchEvent) => void;
  private readonly lastTriggerTsByRuleInstrument = new Map<string, number>();
  private readonly rateWindowTimestampsByRule = new Map<string, number[]>();
  private readonly pendingByRule = new Map<string, PendingBatch>();
  private readonly drainingBatches = new Set<PendingBatch>();
  private readonly carriedSuppressedByRule = new Map<string, number>();
  private readonly totalSuppressedByRule = new Map<string, number>();
  private closed = false;

  constructor(options: WatchlistAlertAggregatorOptions) {
    this.now = options.now;
    this.onFlushBatch = options.onFlushBatch;
  }

  loadInitialCooldowns(cooldowns: ReadonlyMap<string, number>): void {
    for (const [key, ts] of cooldowns.entries()) {
      const prev = this.lastTriggerTsByRuleInstrument.get(key);
      if (prev === undefined || ts > prev) {
        this.lastTriggerTsByRuleInstrument.set(key, ts);
      }
    }
  }

  isInCooldown(rule: WatchlistAlertRule, instrumentId: string, tsAvailable: number): boolean {
    const lastTs = this.lastTriggerTsByRuleInstrument.get(
      cooldownKey(rule.watchlistAlertId, instrumentId),
    );
    return lastTs !== undefined && tsAvailable - lastTs < rule.perInstrumentCooldownMs;
  }

  private tryConsumeRateLimitIntoBatch(
    rule: WatchlistAlertRule,
    tsAvailable: number,
    targetBatch?: PendingBatch,
  ): boolean {
    const ruleId = rule.watchlistAlertId;
    const cutoff = tsAvailable - rule.rateLimitWindowMs;
    const existing = this.rateWindowTimestampsByRule.get(ruleId) ?? [];
    const active = existing.filter((ts) => ts > cutoff);
    if (active.length >= rule.maxTriggersPerWindow) {
      this.rateWindowTimestampsByRule.set(ruleId, active);
      const pending = targetBatch ?? this.pendingByRule.get(ruleId);
      if (pending && !pending.cancelled) {
        pending.suppressedCount += 1;
      } else {
        this.carriedSuppressedByRule.set(
          ruleId,
          (this.carriedSuppressedByRule.get(ruleId) ?? 0) + 1,
        );
      }
      this.totalSuppressedByRule.set(
        ruleId,
        (this.totalSuppressedByRule.get(ruleId) ?? 0) + 1,
      );
      return false;
    }
    active.push(tsAvailable);
    this.rateWindowTimestampsByRule.set(ruleId, active);
    return true;
  }

  tryConsumeRateLimit(rule: WatchlistAlertRule, tsAvailable: number): boolean {
    return this.tryConsumeRateLimitIntoBatch(rule, tsAvailable);
  }

  getSuppressedCount(watchlistAlertId: string): number {
    return this.totalSuppressedByRule.get(watchlistAlertId) ?? 0;
  }

  reserveHit(
    rule: WatchlistAlertRule,
    instrumentId: string,
    tsTriggered: number,
  ): WatchlistHitReservation | null {
    if (this.closed || this.isInCooldown(rule, instrumentId, tsTriggered)) {
      return null;
    }
    const ruleId = rule.watchlistAlertId;
    if (rule.batchWindowMs === 0) {
      const carried = this.takeCarriedSuppressed(ruleId);
      const batch: PendingBatch = {
        watchlistAlertId: ruleId,
        watchlistAlertName: rule.name,
        ruleVersion: rule.updatedTs,
        target: rule.target,
        timeframe: rule.timeframe,
        source: resolveWatchlistAlertSource(rule),
        windowStartedTs: tsTriggered,
        lastHitTs: tsTriggered,
        hits: [],
        reservedInstruments: new Map([[instrumentId, 1]]),
        inFlightCount: 1,
        timerExpired: true,
        cancelled: false,
        suppressedCount: carried,
        timer: null,
      };
      this.drainingBatches.add(batch);
      return { watchlistAlertId: ruleId, instrumentId, tsTriggered, batch };
    }

    const existing = this.pendingByRule.get(ruleId);
    if (existing) {
      const nextStart = Math.min(existing.windowStartedTs, tsTriggered);
      const nextEnd = Math.max(existing.lastHitTs, tsTriggered);
      if (
        !existing.cancelled &&
        existing.ruleVersion === rule.updatedTs &&
        nextEnd - nextStart < rule.batchWindowMs
      ) {
        existing.windowStartedTs = nextStart;
        existing.lastHitTs = nextEnd;
        existing.inFlightCount += 1;
        existing.reservedInstruments.set(
          instrumentId,
          (existing.reservedInstruments.get(instrumentId) ?? 0) + 1,
        );
        return { watchlistAlertId: ruleId, instrumentId, tsTriggered, batch: existing };
      }
      this.retireActiveBatch(existing);
    }

    const carried = this.takeCarriedSuppressed(ruleId);
    const pending: PendingBatch = {
      watchlistAlertId: ruleId,
      watchlistAlertName: rule.name,
      ruleVersion: rule.updatedTs,
      target: rule.target,
      timeframe: rule.timeframe,
      source: resolveWatchlistAlertSource(rule),
      windowStartedTs: tsTriggered,
      lastHitTs: tsTriggered,
      hits: [],
      reservedInstruments: new Map([[instrumentId, 1]]),
      inFlightCount: 1,
      timerExpired: false,
      cancelled: false,
      suppressedCount: carried,
      timer: null,
    };
    const delayMs = Math.max(
      0,
      Math.min(rule.batchWindowMs, tsTriggered + rule.batchWindowMs - this.now()),
    );
    const timer = setTimeout(() => {
      pending.timer = null;
      this.retireActiveBatch(pending);
    }, delayMs);
    timer.unref?.();
    pending.timer = timer;
    this.pendingByRule.set(ruleId, pending);
    return { watchlistAlertId: ruleId, instrumentId, tsTriggered, batch: pending };
  }

  commitHit(
    reservation: WatchlistHitReservation,
    latestRule: WatchlistAlertRule,
    hit: WatchlistAlertHit,
    options?: { readonly consumeRateLimit?: boolean },
  ): WatchlistAlertBatchEvent | null {
    const batch = reservation.batch;
    this.decrementReservation(batch, reservation.instrumentId);

    if (!this.closed && !batch.cancelled && batch.ruleVersion === latestRule.updatedTs) {
      const dupIdx = batch.hits.findIndex((h) => h.instrumentId === hit.instrumentId);
      if (dupIdx >= 0) {
        batch.hits[dupIdx] = hit;
        const key = cooldownKey(latestRule.watchlistAlertId, hit.instrumentId);
        const prev = this.lastTriggerTsByRuleInstrument.get(key);
        if (prev === undefined || hit.tsTriggered > prev) {
          this.lastTriggerTsByRuleInstrument.set(key, hit.tsTriggered);
        }
      } else {
        const shouldConsume = options?.consumeRateLimit !== false;
        const allowed = shouldConsume
          ? this.tryConsumeRateLimitIntoBatch(latestRule, hit.tsTriggered, batch)
          : true;
        if (allowed) {
          batch.hits.push(hit);
          const key = cooldownKey(latestRule.watchlistAlertId, hit.instrumentId);
          const prev = this.lastTriggerTsByRuleInstrument.get(key);
          if (prev === undefined || hit.tsTriggered > prev) {
            this.lastTriggerTsByRuleInstrument.set(key, hit.tsTriggered);
          }
        }
      }
    }

    if (batch.inFlightCount === 0 && batch.timerExpired) {
      return this.flushBatch(batch);
    }
    return null;
  }

  cancelReservation(reservation: WatchlistHitReservation): void {
    const batch = reservation.batch;
    this.decrementReservation(batch, reservation.instrumentId);
    if (batch.inFlightCount === 0 && batch.timerExpired) {
      this.flushBatch(batch);
    }
  }

  enqueueHit(rule: WatchlistAlertRule, hit: WatchlistAlertHit): WatchlistAlertBatchEvent | null {
    const key = cooldownKey(rule.watchlistAlertId, hit.instrumentId);
    const prev = this.lastTriggerTsByRuleInstrument.get(key);
    if (prev === undefined || hit.tsTriggered > prev) {
      this.lastTriggerTsByRuleInstrument.set(key, hit.tsTriggered);
    }
    if (this.closed) {
      return null;
    }
    const reservation = this.reserveHit({ ...rule, perInstrumentCooldownMs: 0 }, hit.instrumentId, hit.tsTriggered);
    if (!reservation) {
      return null;
    }
    return this.commitHit(reservation, rule, hit, { consumeRateLimit: false });
  }

  flushRule(watchlistAlertId: string): WatchlistAlertBatchEvent | null {
    const pending = this.pendingByRule.get(watchlistAlertId);
    if (!pending) {
      return null;
    }
    return this.flushBatch(pending);
  }

  flushAll(): readonly WatchlistAlertBatchEvent[] {
    const ids = Array.from(this.pendingByRule.keys());
    const draining = Array.from(this.drainingBatches);
    const emitted: WatchlistAlertBatchEvent[] = [];
    for (const id of ids) {
      const batch = this.flushRule(id);
      if (batch) {
        emitted.push(batch);
      }
    }
    for (const pending of draining) {
      const batch = this.flushBatch(pending);
      if (batch) {
        emitted.push(batch);
      }
    }
    return emitted;
  }

  clearRule(watchlistAlertId: string): void {
    const pending = this.pendingByRule.get(watchlistAlertId);
    if (pending) {
      pending.cancelled = true;
      if (pending.timer !== null) {
        clearTimeout(pending.timer);
        pending.timer = null;
      }
      this.pendingByRule.delete(watchlistAlertId);
    }
    for (const batch of Array.from(this.drainingBatches)) {
      if (batch.watchlistAlertId === watchlistAlertId) {
        batch.cancelled = true;
        if (batch.timer !== null) {
          clearTimeout(batch.timer);
          batch.timer = null;
        }
        this.drainingBatches.delete(batch);
      }
    }
  }

  close(): void {
    this.closed = true;
    for (const pending of this.pendingByRule.values()) {
      pending.cancelled = true;
      if (pending.timer !== null) {
        clearTimeout(pending.timer);
        pending.timer = null;
      }
    }
    this.pendingByRule.clear();
    for (const batch of this.drainingBatches) {
      batch.cancelled = true;
      if (batch.timer !== null) {
        clearTimeout(batch.timer);
        batch.timer = null;
      }
    }
    this.drainingBatches.clear();
  }

  private decrementReservation(batch: PendingBatch, instrumentId: string): void {
    batch.inFlightCount = Math.max(0, batch.inFlightCount - 1);
    const prevCount = batch.reservedInstruments.get(instrumentId) ?? 0;
    if (prevCount <= 1) {
      batch.reservedInstruments.delete(instrumentId);
    } else {
      batch.reservedInstruments.set(instrumentId, prevCount - 1);
    }
  }

  private retireActiveBatch(batch: PendingBatch): void {
    if (this.pendingByRule.get(batch.watchlistAlertId) === batch) {
      this.pendingByRule.delete(batch.watchlistAlertId);
    }
    if (batch.timer !== null) {
      clearTimeout(batch.timer);
      batch.timer = null;
    }
    batch.timerExpired = true;
    if (batch.inFlightCount > 0 && !batch.cancelled && !this.closed) {
      this.drainingBatches.add(batch);
      return;
    }
    this.flushBatch(batch);
  }

  private flushBatch(pending: PendingBatch): WatchlistAlertBatchEvent | null {
    if (this.pendingByRule.get(pending.watchlistAlertId) === pending) {
      this.pendingByRule.delete(pending.watchlistAlertId);
    }
    this.drainingBatches.delete(pending);
    if (pending.timer !== null) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    if (this.closed || pending.cancelled || pending.hits.length === 0) {
      return null;
    }
    const batch = WatchlistAlertBatchEventSchema.parse({
      batchId: `wbatch-${randomUUID()}`,
      watchlistAlertId: pending.watchlistAlertId,
      watchlistAlertName: pending.watchlistAlertName,
      target: pending.target,
      timeframe: pending.timeframe,
      source: pending.source,
      windowStartedTs: pending.windowStartedTs,
      windowEndedTs: Math.max(this.now(), pending.lastHitTs),
      hits: pending.hits,
      suppressedCount: pending.suppressedCount,
      summaryMessage: buildSummaryMessage(
        pending.watchlistAlertName,
        pending.hits,
        pending.suppressedCount,
      ),
    });
    this.onFlushBatch(batch);
    return batch;
  }

  private takeCarriedSuppressed(watchlistAlertId: string): number {
    const count = this.carriedSuppressedByRule.get(watchlistAlertId) ?? 0;
    if (count > 0) {
      this.carriedSuppressedByRule.delete(watchlistAlertId);
    }
    return count;
  }
}
