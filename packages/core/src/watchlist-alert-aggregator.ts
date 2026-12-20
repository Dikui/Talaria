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

interface PendingBatch {
  readonly watchlistAlertId: string;
  readonly watchlistAlertName: string;
  readonly target: WatchlistAlertTarget;
  readonly timeframe: Timeframe;
  readonly source: OutputSource;
  windowStartedTs: number;
  lastHitTs: number;
  readonly hits: WatchlistAlertHit[];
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

  tryConsumeRateLimit(rule: WatchlistAlertRule, tsAvailable: number): boolean {
    const ruleId = rule.watchlistAlertId;
    const cutoff = tsAvailable - rule.rateLimitWindowMs;
    const existing = this.rateWindowTimestampsByRule.get(ruleId) ?? [];
    const active = existing.filter((ts) => ts > cutoff);
    if (active.length >= rule.maxTriggersPerWindow) {
      this.rateWindowTimestampsByRule.set(ruleId, active);
      const pending = this.pendingByRule.get(ruleId);
      if (pending) {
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

  getSuppressedCount(watchlistAlertId: string): number {
    return this.totalSuppressedByRule.get(watchlistAlertId) ?? 0;
  }

  enqueueHit(rule: WatchlistAlertRule, hit: WatchlistAlertHit): WatchlistAlertBatchEvent | null {
    const ruleId = rule.watchlistAlertId;
    const key = cooldownKey(ruleId, hit.instrumentId);
    const prev = this.lastTriggerTsByRuleInstrument.get(key);
    if (prev === undefined || hit.tsTriggered > prev) {
      this.lastTriggerTsByRuleInstrument.set(key, hit.tsTriggered);
    }
    if (this.closed) {
      return null;
    }
    if (rule.batchWindowMs === 0) {
      const carried = this.takeCarriedSuppressed(ruleId);
      const batch = WatchlistAlertBatchEventSchema.parse({
        batchId: `wbatch-${randomUUID()}`,
        watchlistAlertId: ruleId,
        watchlistAlertName: rule.name,
        target: rule.target,
        timeframe: rule.timeframe,
        source: resolveWatchlistAlertSource(rule),
        windowStartedTs: hit.tsTriggered,
        windowEndedTs: Math.max(this.now(), hit.tsTriggered),
        hits: [hit],
        suppressedCount: carried,
        summaryMessage: buildSummaryMessage(rule.name, [hit], carried),
      });
      this.onFlushBatch(batch);
      return batch;
    }

    const existing = this.pendingByRule.get(ruleId);
    if (existing) {
      const nextStart = Math.min(existing.windowStartedTs, hit.tsTriggered);
      const nextEnd = Math.max(existing.lastHitTs, hit.tsTriggered);
      if (nextEnd - nextStart < rule.batchWindowMs) {
        existing.windowStartedTs = nextStart;
        existing.lastHitTs = nextEnd;
        const dupIdx = existing.hits.findIndex((h) => h.instrumentId === hit.instrumentId);
        if (dupIdx >= 0) {
          existing.hits[dupIdx] = hit;
        } else {
          existing.hits.push(hit);
        }
        return null;
      }
      this.flushRule(ruleId);
    }

    const carried = this.takeCarriedSuppressed(ruleId);
    const pending: PendingBatch = {
      watchlistAlertId: ruleId,
      watchlistAlertName: rule.name,
      target: rule.target,
      timeframe: rule.timeframe,
      source: resolveWatchlistAlertSource(rule),
      windowStartedTs: hit.tsTriggered,
      lastHitTs: hit.tsTriggered,
      hits: [hit],
      suppressedCount: carried,
      timer: null,
    };
    const delayMs = Math.max(
      0,
      Math.min(rule.batchWindowMs, hit.tsTriggered + rule.batchWindowMs - this.now()),
    );
    const timer = setTimeout(() => {
      this.flushRule(ruleId);
    }, delayMs);
    timer.unref?.();
    pending.timer = timer;
    this.pendingByRule.set(ruleId, pending);
    return null;
  }

  flushRule(watchlistAlertId: string): WatchlistAlertBatchEvent | null {
    const pending = this.pendingByRule.get(watchlistAlertId);
    if (!pending) {
      return null;
    }
    this.pendingByRule.delete(watchlistAlertId);
    if (pending.timer !== null) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    if (this.closed || pending.hits.length === 0) {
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

  flushAll(): readonly WatchlistAlertBatchEvent[] {
    const ids = Array.from(this.pendingByRule.keys());
    const emitted: WatchlistAlertBatchEvent[] = [];
    for (const id of ids) {
      const batch = this.flushRule(id);
      if (batch) {
        emitted.push(batch);
      }
    }
    return emitted;
  }

  clearRule(watchlistAlertId: string): void {
    const pending = this.pendingByRule.get(watchlistAlertId);
    if (pending) {
      if (pending.timer !== null) {
        clearTimeout(pending.timer);
        pending.timer = null;
      }
      this.pendingByRule.delete(watchlistAlertId);
    }
  }

  close(): void {
    this.closed = true;
    for (const pending of this.pendingByRule.values()) {
      if (pending.timer !== null) {
        clearTimeout(pending.timer);
        pending.timer = null;
      }
    }
    this.pendingByRule.clear();
  }

  private takeCarriedSuppressed(watchlistAlertId: string): number {
    const count = this.carriedSuppressedByRule.get(watchlistAlertId) ?? 0;
    if (count > 0) {
      this.carriedSuppressedByRule.delete(watchlistAlertId);
    }
    return count;
  }
}
