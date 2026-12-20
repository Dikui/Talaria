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
  readonly getMinPendingQueuedTickTs?: () => number | null;
  readonly onCarriedSuppressedChanged?: (watchlistAlertId: string, persistedCount: number) => void;
}

export interface WatchlistHitReservation {
  readonly watchlistAlertId: string;
  readonly instrumentId: string;
  readonly tsTriggered: number;
  readonly ruleVersion: number;
  readonly batchWindowMs: number;
  readonly immediate: boolean;
}

interface CommittedHitEntry {
  readonly rule: WatchlistAlertRule;
  readonly ruleVersion: number;
  readonly batchWindowMs: number;
  readonly hit: WatchlistAlertHit;
  readonly consumeRateLimit: boolean;
  readonly enforceCooldown: boolean;
  readonly seq: number;
}

interface RuleEventBuffer {
  readonly watchlistAlertId: string;
  readonly pendingReservations: Set<WatchlistHitReservation>;
  readonly committedHits: CommittedHitEntry[];
  latestRuleVersion: number;
  timer: ReturnType<typeof setTimeout> | null;
  armedWindowEndTs: number | null;
  expiredUntilTs: number | null;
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
  private readonly getMinPendingQueuedTickTs?: () => number | null;
  private readonly onCarriedSuppressedChanged?: (
    watchlistAlertId: string,
    persistedCount: number,
  ) => void;
  private readonly lastTriggerTsByRuleInstrument = new Map<string, number>();
  private readonly rateWindowTimestampsByRule = new Map<string, number[]>();
  private readonly buffersByRule = new Map<string, RuleEventBuffer>();
  private readonly carriedSuppressedByRule = new Map<string, number>();
  private readonly totalSuppressedByRule = new Map<string, number>();
  private nextCommitSeq = 0;
  private closed = false;

  constructor(options: WatchlistAlertAggregatorOptions) {
    this.now = options.now;
    this.onFlushBatch = options.onFlushBatch;
    this.getMinPendingQueuedTickTs = options.getMinPendingQueuedTickTs;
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

  private getOrCreateBuffer(watchlistAlertId: string, ruleVersion: number): RuleEventBuffer {
    const existing = this.buffersByRule.get(watchlistAlertId);
    if (existing) {
      if (ruleVersion > existing.latestRuleVersion) {
        existing.latestRuleVersion = ruleVersion;
      }
      return existing;
    }
    const created: RuleEventBuffer = {
      watchlistAlertId,
      pendingReservations: new Set(),
      committedHits: [],
      latestRuleVersion: ruleVersion,
      timer: null,
      armedWindowEndTs: null,
      expiredUntilTs: null,
    };
    this.buffersByRule.set(watchlistAlertId, created);
    return created;
  }

  private clearBufferTimer(buffer: RuleEventBuffer): void {
    if (buffer.timer !== null) {
      clearTimeout(buffer.timer);
      buffer.timer = null;
    }
    buffer.armedWindowEndTs = null;
  }

  private deleteBufferIfIdle(buffer: RuleEventBuffer): void {
    if (buffer.committedHits.length === 0 && buffer.pendingReservations.size === 0) {
      this.clearBufferTimer(buffer);
      buffer.expiredUntilTs = null;
      this.buffersByRule.delete(buffer.watchlistAlertId);
    }
  }

  onQueuedTickSettled(): void {
    if (this.closed) return;
    for (const buffer of Array.from(this.buffersByRule.values())) {
      this.drainRuleBuffer(buffer, false);
    }
  }

  private computePersistedSuppressed(watchlistAlertId: string): number {
    return this.carriedSuppressedByRule.get(watchlistAlertId) ?? 0;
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

  private recordTriggerCooldown(watchlistAlertId: string, instrumentId: string, ts: number): void {
    const key = cooldownKey(watchlistAlertId, instrumentId);
    const prev = this.lastTriggerTsByRuleInstrument.get(key);
    if (prev === undefined || ts > prev) {
      this.lastTriggerTsByRuleInstrument.set(key, ts);
    }
  }

  private isInEmittedCooldown(
    rule: WatchlistAlertRule,
    instrumentId: string,
    tsAvailable: number,
  ): boolean {
    const lastTs = this.lastTriggerTsByRuleInstrument.get(
      cooldownKey(rule.watchlistAlertId, instrumentId),
    );
    return lastTs !== undefined && tsAvailable - lastTs < rule.perInstrumentCooldownMs;
  }

  isInCooldown(rule: WatchlistAlertRule, instrumentId: string, tsAvailable: number): boolean {
    if (this.isInEmittedCooldown(rule, instrumentId, tsAvailable)) {
      return true;
    }
    if (rule.perInstrumentCooldownMs <= 0) {
      return false;
    }
    const buffer = this.buffersByRule.get(rule.watchlistAlertId);
    if (!buffer) {
      return false;
    }
    for (const entry of buffer.committedHits) {
      if (
        entry.hit.instrumentId === instrumentId &&
        tsAvailable >= entry.hit.tsTriggered &&
        tsAvailable - entry.hit.tsTriggered < rule.perInstrumentCooldownMs
      ) {
        return true;
      }
    }
    return false;
  }

  private tryConsumeRateLimitDirect(rule: WatchlistAlertRule, tsAvailable: number): boolean {
    const ruleId = rule.watchlistAlertId;
    const cutoff = tsAvailable - rule.rateLimitWindowMs;
    const existing = this.rateWindowTimestampsByRule.get(ruleId) ?? [];
    const active = existing.filter((ts) => ts > cutoff);
    if (active.length >= rule.maxTriggersPerWindow) {
      this.rateWindowTimestampsByRule.set(ruleId, active);
      return false;
    }
    active.push(tsAvailable);
    this.rateWindowTimestampsByRule.set(ruleId, active);
    return true;
  }

  tryConsumeRateLimit(rule: WatchlistAlertRule, tsAvailable: number): boolean {
    const allowed = this.tryConsumeRateLimitDirect(rule, tsAvailable);
    if (!allowed) {
      const ruleId = rule.watchlistAlertId;
      this.carriedSuppressedByRule.set(
        ruleId,
        (this.carriedSuppressedByRule.get(ruleId) ?? 0) + 1,
      );
      this.totalSuppressedByRule.set(
        ruleId,
        (this.totalSuppressedByRule.get(ruleId) ?? 0) + 1,
      );
      this.notifyPersistedSuppressed(ruleId);
    }
    return allowed;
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
    const buffer = this.getOrCreateBuffer(ruleId, rule.updatedTs);
    const reservation: WatchlistHitReservation = {
      watchlistAlertId: ruleId,
      instrumentId,
      tsTriggered,
      ruleVersion: rule.updatedTs,
      batchWindowMs: rule.batchWindowMs,
      immediate: rule.batchWindowMs === 0,
    };
    buffer.pendingReservations.add(reservation);
    if (!reservation.immediate) {
      this.syncBufferTimer(buffer);
    }
    return reservation;
  }

  commitHit(
    reservation: WatchlistHitReservation,
    latestRule: WatchlistAlertRule,
    hit: WatchlistAlertHit,
    options?: { readonly consumeRateLimit?: boolean; readonly enforceCooldown?: boolean },
  ): WatchlistAlertBatchEvent | null {
    const buffer = this.buffersByRule.get(reservation.watchlistAlertId);
    if (!buffer || !buffer.pendingReservations.delete(reservation)) {
      return null;
    }
    if (latestRule.updatedTs > buffer.latestRuleVersion) {
      buffer.latestRuleVersion = latestRule.updatedTs;
    }
    if (this.closed || reservation.ruleVersion !== latestRule.updatedTs) {
      this.drainRuleBuffer(buffer, false);
      return null;
    }

    const consumeRateLimit = options?.consumeRateLimit !== false;
    const enforceCooldown = options?.enforceCooldown !== false;
    if (reservation.immediate) {
      if (
        enforceCooldown &&
        this.isInEmittedCooldown(latestRule, hit.instrumentId, hit.tsTriggered)
      ) {
        this.deleteBufferIfIdle(buffer);
        return null;
      }
      if (consumeRateLimit && !this.tryConsumeRateLimit(latestRule, hit.tsTriggered)) {
        this.deleteBufferIfIdle(buffer);
        return null;
      }
      this.recordTriggerCooldown(latestRule.watchlistAlertId, hit.instrumentId, hit.tsTriggered);
      const carried = this.takeCarriedSuppressed(latestRule.watchlistAlertId);
      const batch = WatchlistAlertBatchEventSchema.parse({
        batchId: `wbatch-${randomUUID()}`,
        watchlistAlertId: latestRule.watchlistAlertId,
        watchlistAlertName: latestRule.name,
        target: latestRule.target,
        timeframe: latestRule.timeframe,
        source: resolveWatchlistAlertSource(latestRule),
        windowStartedTs: hit.tsTriggered,
        windowEndedTs: Math.max(this.now(), hit.tsTriggered),
        hits: [hit],
        suppressedCount: carried,
        summaryMessage: buildSummaryMessage(latestRule.name, [hit], carried),
      });
      const remainingCarry = this.computePersistedSuppressed(latestRule.watchlistAlertId);
      this.onFlushBatch(batch, remainingCarry);
      this.deleteBufferIfIdle(buffer);
      return batch;
    }

    buffer.committedHits.push({
      rule: latestRule,
      ruleVersion: latestRule.updatedTs,
      batchWindowMs: latestRule.batchWindowMs,
      hit,
      consumeRateLimit,
      enforceCooldown,
      seq: ++this.nextCommitSeq,
    });
    return this.drainRuleBuffer(buffer, false);
  }

  cancelReservation(reservation: WatchlistHitReservation): void {
    const buffer = this.buffersByRule.get(reservation.watchlistAlertId);
    if (!buffer || !buffer.pendingReservations.delete(reservation)) {
      return;
    }
    if (buffer.committedHits.length === 0 && buffer.pendingReservations.size === 0) {
      this.deleteBufferIfIdle(buffer);
      return;
    }
    this.drainRuleBuffer(buffer, false);
  }

  enqueueHit(rule: WatchlistAlertRule, hit: WatchlistAlertHit): WatchlistAlertBatchEvent | null {
    if (this.closed) {
      return null;
    }
    const reservation = this.reserveHit(
      { ...rule, perInstrumentCooldownMs: 0 },
      hit.instrumentId,
      hit.tsTriggered,
    );
    if (!reservation) {
      return null;
    }
    return this.commitHit(reservation, rule, hit, {
      consumeRateLimit: false,
      enforceCooldown: false,
    });
  }

  flushRule(watchlistAlertId: string): WatchlistAlertBatchEvent | null {
    const buffer = this.buffersByRule.get(watchlistAlertId);
    if (!buffer) {
      return null;
    }
    return this.drainRuleBuffer(buffer, true);
  }

  flushAll(): readonly WatchlistAlertBatchEvent[] {
    const emitted: WatchlistAlertBatchEvent[] = [];
    for (const buffer of Array.from(this.buffersByRule.values())) {
      const batches = this.drainRuleBufferAll(buffer, true);
      for (const batch of batches) {
        emitted.push(batch);
      }
    }
    return emitted;
  }

  clearRule(watchlistAlertId: string): void {
    const buffer = this.buffersByRule.get(watchlistAlertId);
    if (buffer) {
      this.clearBufferTimer(buffer);
      buffer.expiredUntilTs = null;
      this.buffersByRule.delete(watchlistAlertId);
    }
    this.notifyPersistedSuppressed(watchlistAlertId);
  }

  close(): void {
    this.closed = true;
    for (const buffer of this.buffersByRule.values()) {
      this.clearBufferTimer(buffer);
    }
    this.buffersByRule.clear();
  }

  private getMinPendingTsForRuleVersion(buffer: RuleEventBuffer, ruleVersion: number): number | null {
    let minTs: number | null = null;
    for (const reservation of buffer.pendingReservations) {
      if (!reservation.immediate && reservation.ruleVersion === ruleVersion) {
        if (minTs === null || reservation.tsTriggered < minTs) {
          minTs = reservation.tsTriggered;
        }
      }
    }
    if (ruleVersion === buffer.latestRuleVersion && this.getMinPendingQueuedTickTs) {
      const minQueuedTs = this.getMinPendingQueuedTickTs();
      if (minQueuedTs !== null && (minTs === null || minQueuedTs < minTs)) {
        minTs = minQueuedTs;
      }
    }
    return minTs;
  }

  private syncBufferTimer(buffer: RuleEventBuffer): void {
    if (this.closed) {
      this.clearBufferTimer(buffer);
      return;
    }
    let earliestVersion = Number.POSITIVE_INFINITY;
    let earliestTs = Number.POSITIVE_INFINITY;
    let earliestWindowMs = 0;

    for (const entry of buffer.committedHits) {
      if (
        entry.ruleVersion < earliestVersion ||
        (entry.ruleVersion === earliestVersion && entry.hit.tsTriggered < earliestTs)
      ) {
        earliestVersion = entry.ruleVersion;
        earliestTs = entry.hit.tsTriggered;
        earliestWindowMs = entry.batchWindowMs;
      }
    }
    for (const reservation of buffer.pendingReservations) {
      if (reservation.immediate) {
        continue;
      }
      if (
        reservation.ruleVersion < earliestVersion ||
        (reservation.ruleVersion === earliestVersion && reservation.tsTriggered < earliestTs)
      ) {
        earliestVersion = reservation.ruleVersion;
        earliestTs = reservation.tsTriggered;
        earliestWindowMs = reservation.batchWindowMs;
      }
    }

    if (!Number.isFinite(earliestTs)) {
      this.clearBufferTimer(buffer);
      buffer.expiredUntilTs = null;
      this.deleteBufferIfIdle(buffer);
      return;
    }

    const desiredWindowEndTs = earliestTs + earliestWindowMs;
    if (buffer.expiredUntilTs !== null && buffer.expiredUntilTs >= desiredWindowEndTs) {
      this.clearBufferTimer(buffer);
      return;
    }
    if (buffer.timer !== null && buffer.armedWindowEndTs === desiredWindowEndTs) {
      return;
    }

    this.clearBufferTimer(buffer);
    const delayMs = Math.max(0, Math.min(earliestWindowMs, desiredWindowEndTs - this.now()));
    buffer.armedWindowEndTs = desiredWindowEndTs;
    const timer = setTimeout(() => {
      buffer.timer = null;
      buffer.armedWindowEndTs = null;
      buffer.expiredUntilTs =
        buffer.expiredUntilTs === null
          ? desiredWindowEndTs
          : Math.max(buffer.expiredUntilTs, desiredWindowEndTs);
      this.drainRuleBuffer(buffer, false);
    }, delayMs);
    timer.unref?.();
    buffer.timer = timer;
  }

  private drainRuleBuffer(
    buffer: RuleEventBuffer,
    forceFlush: boolean,
  ): WatchlistAlertBatchEvent | null {
    const emitted = this.drainRuleBufferAll(buffer, forceFlush);
    return emitted.length > 0 ? emitted[emitted.length - 1]! : null;
  }

  private drainRuleBufferAll(
    buffer: RuleEventBuffer,
    forceFlush: boolean,
  ): WatchlistAlertBatchEvent[] {
    if (this.closed) {
      this.clearBufferTimer(buffer);
      this.buffersByRule.delete(buffer.watchlistAlertId);
      return [];
    }
    buffer.committedHits.sort(
      (a, b) =>
        a.ruleVersion - b.ruleVersion ||
        a.hit.tsTriggered - b.hit.tsTriggered ||
        a.seq - b.seq,
    );

    const emitted: WatchlistAlertBatchEvent[] = [];
    while (buffer.committedHits.length > 0) {
      const front = buffer.committedHits[0]!;
      const wStart = front.hit.tsTriggered;
      const wEnd = wStart + front.batchWindowMs;

      if (!forceFlush) {
        const minPendingTs = this.getMinPendingTsForRuleVersion(buffer, front.ruleVersion);
        if (minPendingTs !== null && minPendingTs < wEnd) {
          break;
        }
        const timerExpired = buffer.expiredUntilTs !== null && buffer.expiredUntilTs >= wEnd;
        const hasLaterWindowOrVersion = buffer.committedHits.some(
          (e) => e.ruleVersion !== front.ruleVersion || e.hit.tsTriggered >= wEnd,
        );
        if (!timerExpired && !hasLaterWindowOrVersion) {
          break;
        }
      }

      let extractCount = 0;
      while (
        extractCount < buffer.committedHits.length &&
        buffer.committedHits[extractCount]!.ruleVersion === front.ruleVersion &&
        buffer.committedHits[extractCount]!.hit.tsTriggered < wEnd
      ) {
        extractCount += 1;
      }
      const extracted = buffer.committedHits.splice(0, extractCount);
      const deduped: CommittedHitEntry[] = [];
      const idxByInstrument = new Map<string, number>();
      let windowMaxTs = wStart;
      for (const entry of extracted) {
        if (entry.hit.tsTriggered > windowMaxTs) {
          windowMaxTs = entry.hit.tsTriggered;
        }
        const existingIdx = idxByInstrument.get(entry.hit.instrumentId);
        if (existingIdx !== undefined) {
          deduped[existingIdx] = entry;
        } else {
          idxByInstrument.set(entry.hit.instrumentId, deduped.length);
          deduped.push(entry);
        }
      }

      const emittedHits: WatchlistAlertHit[] = [];
      let windowSuppressed = 0;
      for (const entry of deduped) {
        if (
          entry.enforceCooldown &&
          this.isInEmittedCooldown(entry.rule, entry.hit.instrumentId, entry.hit.tsTriggered)
        ) {
          continue;
        }
        if (
          entry.consumeRateLimit &&
          !this.tryConsumeRateLimitDirect(entry.rule, entry.hit.tsTriggered)
        ) {
          windowSuppressed += 1;
          this.totalSuppressedByRule.set(
            buffer.watchlistAlertId,
            (this.totalSuppressedByRule.get(buffer.watchlistAlertId) ?? 0) + 1,
          );
          continue;
        }
        emittedHits.push(entry.hit);
        this.recordTriggerCooldown(
          buffer.watchlistAlertId,
          entry.hit.instrumentId,
          entry.hit.tsTriggered,
        );
      }

      const carried = this.takeCarriedSuppressed(buffer.watchlistAlertId);
      const totalWindowSuppressed = carried + windowSuppressed;
      if (emittedHits.length === 0) {
        if (totalWindowSuppressed > 0) {
          this.carriedSuppressedByRule.set(buffer.watchlistAlertId, totalWindowSuppressed);
          this.notifyPersistedSuppressed(buffer.watchlistAlertId);
        }
        continue;
      }

      const batch = WatchlistAlertBatchEventSchema.parse({
        batchId: `wbatch-${randomUUID()}`,
        watchlistAlertId: front.rule.watchlistAlertId,
        watchlistAlertName: front.rule.name,
        target: front.rule.target,
        timeframe: front.rule.timeframe,
        source: resolveWatchlistAlertSource(front.rule),
        windowStartedTs: wStart,
        windowEndedTs: Math.max(this.now(), windowMaxTs),
        hits: emittedHits,
        suppressedCount: totalWindowSuppressed,
        summaryMessage: buildSummaryMessage(front.rule.name, emittedHits, totalWindowSuppressed),
      });
      const remainingCarry = this.computePersistedSuppressed(buffer.watchlistAlertId);
      this.onFlushBatch(batch, remainingCarry);
      emitted.push(batch);
    }

    this.syncBufferTimer(buffer);
    return emitted;
  }

  private takeCarriedSuppressed(watchlistAlertId: string): number {
    const count = this.carriedSuppressedByRule.get(watchlistAlertId) ?? 0;
    if (count > 0) {
      this.carriedSuppressedByRule.delete(watchlistAlertId);
    }
    return count;
  }
}
