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
  readonly onFlushBatch: (
    batch: WatchlistAlertBatchEvent,
    remainingSuppressedCarry: number,
  ) => void;
  readonly hasPendingQueuedTickInWindow?: (
    windowStartedTs: number,
    lastHitTs: number,
    batchWindowMs: number,
  ) => boolean;
  readonly onCarriedSuppressedChanged?: (watchlistAlertId: string, persistedCount: number) => void;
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
  readonly batchWindowMs: number;
  readonly target: WatchlistAlertTarget;
  readonly timeframe: Timeframe;
  readonly source: OutputSource;
  windowStartedTs: number;
  lastHitTs: number;
  readonly hits: WatchlistAlertHit[];
  readonly reservedInstruments: Map<string, number>;
  readonly activeReservations: Set<WatchlistHitReservation>;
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
  private readonly onFlushBatch: (
    batch: WatchlistAlertBatchEvent,
    remainingSuppressedCarry: number,
  ) => void;
  private readonly hasPendingQueuedTickInWindow?: (
    windowStartedTs: number,
    lastHitTs: number,
    batchWindowMs: number,
  ) => boolean;
  private readonly onCarriedSuppressedChanged?: (
    watchlistAlertId: string,
    persistedCount: number,
  ) => void;
  private readonly lastTriggerTsByRuleInstrument = new Map<string, number>();
  private readonly rateWindowTimestampsByRule = new Map<string, number[]>();
  private readonly pendingByRule = new Map<string, PendingBatch[]>();
  private readonly drainingBatches = new Set<PendingBatch>();
  private readonly carriedSuppressedByRule = new Map<string, number>();
  private readonly totalSuppressedByRule = new Map<string, number>();
  private closed = false;

  constructor(options: WatchlistAlertAggregatorOptions) {
    this.now = options.now;
    this.onFlushBatch = options.onFlushBatch;
    this.hasPendingQueuedTickInWindow = options.hasPendingQueuedTickInWindow;
    this.onCarriedSuppressedChanged = options.onCarriedSuppressedChanged;
  }

  loadInitialCooldowns(cooldowns: ReadonlyMap<string, number>): void {
    for (const [key, ts] of cooldowns.entries()) {
      const prev = this.lastTriggerTsByRuleInstrument.get(key);
      if (prev === undefined || ts > prev) {
        this.lastTriggerTsByRuleInstrument.set(key, ts);
      }
    }
  }

  loadInitialCarriedSuppressed(carried: ReadonlyMap<string, number>): void {
    for (const [ruleId, count] of carried.entries()) {
      if (count <= 0) continue;
      const next = (this.carriedSuppressedByRule.get(ruleId) ?? 0) + count;
      this.carriedSuppressedByRule.set(ruleId, next);
      this.totalSuppressedByRule.set(ruleId, (this.totalSuppressedByRule.get(ruleId) ?? 0) + count);
    }
  }

  private removePendingBatch(batch: PendingBatch): void {
    const list = this.pendingByRule.get(batch.watchlistAlertId);
    if (!list) return;
    const idx = list.indexOf(batch);
    if (idx >= 0) {
      list.splice(idx, 1);
    }
    if (list.length === 0) {
      this.pendingByRule.delete(batch.watchlistAlertId);
    }
  }

  onQueuedTickSettled(): void {
    if (this.closed) return;
    const snapshot: PendingBatch[] = [];
    for (const list of this.pendingByRule.values()) {
      for (const batch of list) {
        snapshot.push(batch);
      }
    }
    for (const batch of snapshot) {
      if (batch.cancelled) continue;
      if (batch.timerExpired && batch.inFlightCount === 0 && !this.hasQueuedInWindow(batch)) {
        this.flushBatch(batch);
      }
    }
  }

  private hasQueuedInWindow(batch: PendingBatch): boolean {
    if (batch.batchWindowMs <= 0 || !this.hasPendingQueuedTickInWindow) {
      return false;
    }
    return this.hasPendingQueuedTickInWindow(
      batch.windowStartedTs,
      batch.lastHitTs,
      batch.batchWindowMs,
    );
  }

  private computePersistedSuppressed(watchlistAlertId: string): number {
    let total = this.carriedSuppressedByRule.get(watchlistAlertId) ?? 0;
    const pendingList = this.pendingByRule.get(watchlistAlertId);
    if (pendingList) {
      for (const pending of pendingList) {
        if (!pending.cancelled) {
          total += pending.suppressedCount;
        }
      }
    }
    for (const batch of this.drainingBatches) {
      if (batch.watchlistAlertId === watchlistAlertId && !batch.cancelled) {
        total += batch.suppressedCount;
      }
    }
    return total;
  }

  private notifyPersistedSuppressed(watchlistAlertId: string): void {
    if (this.closed || !this.onCarriedSuppressedChanged) {
      return;
    }
    this.onCarriedSuppressedChanged(
      watchlistAlertId,
      this.computePersistedSuppressed(watchlistAlertId),
    );
  }

  private armBatchTimer(batch: PendingBatch): void {
    if (batch.timer !== null) {
      clearTimeout(batch.timer);
      batch.timer = null;
    }
    if (batch.cancelled || batch.timerExpired || this.closed || batch.batchWindowMs <= 0) {
      return;
    }
    const delayMs = Math.max(
      0,
      Math.min(batch.batchWindowMs, batch.windowStartedTs + batch.batchWindowMs - this.now()),
    );
    const timer = setTimeout(() => {
      batch.timer = null;
      batch.timerExpired = true;
      if (batch.batchWindowMs > 0 && this.hasQueuedInWindow(batch)) {
        return;
      }
      this.retireActiveBatch(batch);
    }, delayMs);
    timer.unref?.();
    batch.timer = timer;
  }

  private carryBackSuppressedFromBatch(batch: PendingBatch): void {
    if (!batch.cancelled && batch.suppressedCount > 0) {
      const ruleId = batch.watchlistAlertId;
      this.carriedSuppressedByRule.set(
        ruleId,
        (this.carriedSuppressedByRule.get(ruleId) ?? 0) + batch.suppressedCount,
      );
      batch.suppressedCount = 0;
    }
  }

  private discardEmptyBatch(batch: PendingBatch): void {
    this.removePendingBatch(batch);
    this.drainingBatches.delete(batch);
    if (batch.timer !== null) {
      clearTimeout(batch.timer);
      batch.timer = null;
    }
    this.carryBackSuppressedFromBatch(batch);
    this.notifyPersistedSuppressed(batch.watchlistAlertId);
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
      const pending =
        targetBatch ?? this.pendingByRule.get(ruleId)?.find((b) => !b.cancelled);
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
      this.notifyPersistedSuppressed(ruleId);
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
        batchWindowMs: 0,
        target: rule.target,
        timeframe: rule.timeframe,
        source: resolveWatchlistAlertSource(rule),
        windowStartedTs: tsTriggered,
        lastHitTs: tsTriggered,
        hits: [],
        reservedInstruments: new Map([[instrumentId, 1]]),
        activeReservations: new Set(),
        inFlightCount: 1,
        timerExpired: true,
        cancelled: false,
        suppressedCount: carried,
        timer: null,
      };
      const reservation: WatchlistHitReservation = {
        watchlistAlertId: ruleId,
        instrumentId,
        tsTriggered,
        batch,
      };
      batch.activeReservations.add(reservation);
      this.drainingBatches.add(batch);
      return reservation;
    }

    const existingList = this.pendingByRule.get(ruleId) ?? [];
    for (const existing of existingList) {
      if (existing.cancelled || existing.ruleVersion !== rule.updatedTs) {
        continue;
      }
      const nextStart = Math.min(existing.windowStartedTs, tsTriggered);
      const nextEnd = Math.max(existing.lastHitTs, tsTriggered);
      if (nextEnd - nextStart < rule.batchWindowMs) {
        existing.windowStartedTs = nextStart;
        existing.lastHitTs = nextEnd;
        existing.inFlightCount += 1;
        existing.reservedInstruments.set(
          instrumentId,
          (existing.reservedInstruments.get(instrumentId) ?? 0) + 1,
        );
        const reservation: WatchlistHitReservation = {
          watchlistAlertId: ruleId,
          instrumentId,
          tsTriggered,
          batch: existing,
        };
        existing.activeReservations.add(reservation);
        return reservation;
      }
    }
    for (const existing of Array.from(existingList)) {
      if (existing.ruleVersion !== rule.updatedTs) {
        this.retireActiveBatch(existing);
      } else if (
        !this.hasQueuedInWindow(existing) &&
        (existing.timerExpired || tsTriggered >= existing.windowStartedTs + existing.batchWindowMs)
      ) {
        this.retireActiveBatch(existing);
      }
    }

    const carried = this.takeCarriedSuppressed(ruleId);
    const pending: PendingBatch = {
      watchlistAlertId: ruleId,
      watchlistAlertName: rule.name,
      ruleVersion: rule.updatedTs,
      batchWindowMs: rule.batchWindowMs,
      target: rule.target,
      timeframe: rule.timeframe,
      source: resolveWatchlistAlertSource(rule),
      windowStartedTs: tsTriggered,
      lastHitTs: tsTriggered,
      hits: [],
      reservedInstruments: new Map([[instrumentId, 1]]),
      activeReservations: new Set(),
      inFlightCount: 1,
      timerExpired: false,
      cancelled: false,
      suppressedCount: carried,
      timer: null,
    };
    const reservation: WatchlistHitReservation = {
      watchlistAlertId: ruleId,
      instrumentId,
      tsTriggered,
      batch: pending,
    };
    pending.activeReservations.add(reservation);
    const nextList = this.pendingByRule.get(ruleId);
    if (nextList) {
      nextList.push(pending);
    } else {
      this.pendingByRule.set(ruleId, [pending]);
    }
    this.armBatchTimer(pending);
    return reservation;
  }

  commitHit(
    reservation: WatchlistHitReservation,
    latestRule: WatchlistAlertRule,
    hit: WatchlistAlertHit,
    options?: { readonly consumeRateLimit?: boolean },
  ): WatchlistAlertBatchEvent | null {
    const batch = reservation.batch;
    this.decrementReservation(batch, reservation);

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

    if (batch.hits.length === 0 && batch.inFlightCount === 0) {
      this.discardEmptyBatch(batch);
      return null;
    }

    if (batch.inFlightCount === 0 && batch.timerExpired && !this.hasQueuedInWindow(batch)) {
      return this.flushBatch(batch);
    }
    return null;
  }

  cancelReservation(reservation: WatchlistHitReservation): void {
    const batch = reservation.batch;
    this.decrementReservation(batch, reservation);
    if (batch.hits.length === 0 && batch.inFlightCount === 0) {
      this.discardEmptyBatch(batch);
      return;
    }
    if (batch.hits.length === 0 && batch.activeReservations.size > 0) {
      let minTs = Number.POSITIVE_INFINITY;
      let maxTs = Number.NEGATIVE_INFINITY;
      for (const active of batch.activeReservations) {
        if (active.tsTriggered < minTs) minTs = active.tsTriggered;
        if (active.tsTriggered > maxTs) maxTs = active.tsTriggered;
      }
      if (Number.isFinite(minTs) && Number.isFinite(maxTs)) {
        const startChanged = minTs !== batch.windowStartedTs;
        batch.windowStartedTs = minTs;
        batch.lastHitTs = maxTs;
        if (startChanged && !batch.timerExpired && !batch.cancelled) {
          this.armBatchTimer(batch);
        }
      }
    }
    if (batch.inFlightCount === 0 && batch.timerExpired && !this.hasQueuedInWindow(batch)) {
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
    const list = this.pendingByRule.get(watchlistAlertId);
    if (!list || list.length === 0) {
      return null;
    }
    let last: WatchlistAlertBatchEvent | null = null;
    for (const pending of Array.from(list)) {
      const emitted = this.flushBatch(pending);
      if (emitted) {
        last = emitted;
      }
    }
    return last;
  }

  flushAll(): readonly WatchlistAlertBatchEvent[] {
    const pendingSnapshot: PendingBatch[] = [];
    for (const list of this.pendingByRule.values()) {
      for (const pending of list) {
        pendingSnapshot.push(pending);
      }
    }
    const draining = Array.from(this.drainingBatches);
    const emitted: WatchlistAlertBatchEvent[] = [];
    for (const pending of pendingSnapshot) {
      const batch = this.flushBatch(pending);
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
    const list = this.pendingByRule.get(watchlistAlertId);
    if (list) {
      for (const pending of list) {
        this.carryBackSuppressedFromBatch(pending);
        pending.cancelled = true;
        if (pending.timer !== null) {
          clearTimeout(pending.timer);
          pending.timer = null;
        }
      }
      this.pendingByRule.delete(watchlistAlertId);
    }
    for (const batch of Array.from(this.drainingBatches)) {
      if (batch.watchlistAlertId === watchlistAlertId) {
        this.carryBackSuppressedFromBatch(batch);
        batch.cancelled = true;
        if (batch.timer !== null) {
          clearTimeout(batch.timer);
          batch.timer = null;
        }
        this.drainingBatches.delete(batch);
      }
    }
    this.notifyPersistedSuppressed(watchlistAlertId);
  }

  close(): void {
    this.closed = true;
    for (const list of this.pendingByRule.values()) {
      for (const pending of list) {
        pending.cancelled = true;
        if (pending.timer !== null) {
          clearTimeout(pending.timer);
          pending.timer = null;
        }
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

  private decrementReservation(batch: PendingBatch, reservation: WatchlistHitReservation): void {
    if (!batch.activeReservations.delete(reservation)) {
      return;
    }
    batch.inFlightCount = Math.max(0, batch.inFlightCount - 1);
    const prevCount = batch.reservedInstruments.get(reservation.instrumentId) ?? 0;
    if (prevCount <= 1) {
      batch.reservedInstruments.delete(reservation.instrumentId);
    } else {
      batch.reservedInstruments.set(reservation.instrumentId, prevCount - 1);
    }
  }

  private retireActiveBatch(batch: PendingBatch): void {
    this.removePendingBatch(batch);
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
    this.removePendingBatch(pending);
    this.drainingBatches.delete(pending);
    if (pending.timer !== null) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    if (this.closed || pending.cancelled || pending.hits.length === 0) {
      this.carryBackSuppressedFromBatch(pending);
      this.notifyPersistedSuppressed(pending.watchlistAlertId);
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
    const remainingCarry = this.computePersistedSuppressed(pending.watchlistAlertId);
    this.onFlushBatch(batch, remainingCarry);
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
