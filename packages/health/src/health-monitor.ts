import {
  ALERT_PAUSE_ANOMALY_CATEGORIES,
  ANOMALY_CATEGORIES,
  ANOMALY_SEVERITIES,
  buildAnomalyFingerprint,
  isSharedMarketFeedAnomaly,
  type AnomalyCategory,
  type AnomalyListFilter,
  type AnomalyReportInput,
  type AnomalyResolveInput,
  type AnomalySeverity,
  type AnomalySourceLayer,
  type ComponentHealthCheck,
  type ComponentHealthCheckInput,
  type HealthReader,
  type HealthReporter,
  type HealthState,
  type InstrumentHealthStatus,
  type SystemAnomalyAction,
  type SystemAnomalyRecord,
  type SystemHealthCounts,
  type SystemHealthEvent,
  type SystemHealthSummary,
} from "@talaria/types";
import { HealthStore } from "./health-store.js";

export const DEFAULT_JITTER_SUPPRESSION_MS = 10_000;
export const DEFAULT_AUTO_RESOLVE_MS = 30_000;
export const DEFAULT_BROADCAST_THROTTLE_MS = 250;
export const DEFAULT_MAX_ROWS = 5_000;
export const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_VENUE_OUTAGE_THRESHOLD = 2;

const VENUE_UNREACHABLE_CODE = "NET_VENUE_UNREACHABLE";
const SEVERITY_RANK: Readonly<Record<AnomalySeverity, number>> = {
  info: 0,
  warn: 1,
  error: 2,
  critical: 3,
};

const ALERT_PAUSE_CATEGORIES = new Set<AnomalyCategory>(ALERT_PAUSE_ANOMALY_CATEGORIES);

const IMMEDIATE_ANOMALY_CODES = new Set<string>([
  "RATE_LIMIT_IP_BANNED",
  "RATE_LIMIT_EXCEEDED",
  "EXCHANGE_GEO_BLOCKED",
  "EXCHANGE_ACCESS_FORBIDDEN",
  VENUE_UNREACHABLE_CODE,
  "NET_WS_RECONNECT_STORM",
  "PLUGIN_COMPUTE_ERROR",
  "STORAGE_FLUSH_FAILED",
  "STORAGE_HOT_BACKLOG",
  "DATA_BAR_OHLC_INVALID",
  "DATA_FUTURE_EVENT_TS",
]);

const TRANSIENT_CODE_PATTERN = /RECONNECT(?!_STORM)|BLIP|JITTER|TRANSIENT/;

export interface SystemHealthMonitorOptions {
  readonly now?: () => number;
  readonly dbPath?: string;
  readonly jitterSuppressionMs?: number;
  readonly autoResolveMs?: number;
  readonly broadcastThrottleMs?: number;
  readonly maxRows?: number;
  readonly retentionMs?: number;
  readonly venueOutageThreshold?: number;
}

interface InternalEntry {
  record: SystemAnomalyRecord;
  state: "pending_suppression" | "active" | "resolved";
  suppressTransientMs: number;
  autoResolveMs: number;
  resolveWindowStartTs?: number;
  pendingResolutionReason?: string;
  lastBroadcastTs: number;
}

function extractVenuePrefix(instrumentId: string): string {
  const colonIdx = instrumentId.indexOf(":");
  if (colonIdx <= 0) {
    return "";
  }
  return instrumentId.slice(0, colonIdx).toLowerCase();
}

function isConnectivityRollupCandidate(record: SystemAnomalyRecord): boolean {
  if (record.venue === undefined || record.venue.length === 0) {
    return false;
  }
  if (record.code === VENUE_UNREACHABLE_CODE) {
    return false;
  }
  return (
    record.category === "network" ||
    (record.category === "data_freshness" &&
      (record.severity === "error" || record.severity === "critical"))
  );
}

function resolveSuppressionWindowMs(
  input: AnomalyReportInput,
  defaultJitterMs: number,
): number {
  if (input.suppressTransientMs !== undefined) {
    return Math.max(0, input.suppressTransientMs);
  }
  if (input.transient === true) {
    return defaultJitterMs;
  }
  if (input.transient === false) {
    return 0;
  }
  if (input.severity === "critical") {
    return 0;
  }
  if (IMMEDIATE_ANOMALY_CODES.has(input.code)) {
    return 0;
  }
  if (input.category === "data_integrity" && input.severity === "error") {
    return 0;
  }
  if (TRANSIENT_CODE_PATTERN.test(input.code)) {
    return defaultJitterMs;
  }
  return 0;
}

function cloneRecord(record: SystemAnomalyRecord): SystemAnomalyRecord {
  return {
    ...record,
    ...(record.metadata !== undefined ? { metadata: { ...record.metadata } } : {}),
  };
}

function formatDegradedNotice(anomalies: readonly SystemAnomalyRecord[]): string | null {
  if (anomalies.length === 0) {
    return null;
  }
  let top = anomalies[0]!;
  for (let i = 1; i < anomalies.length; i += 1) {
    const candidate = anomalies[i]!;
    const rankDiff = SEVERITY_RANK[candidate.severity] - SEVERITY_RANK[top.severity];
    if (rankDiff > 0 || (rankDiff === 0 && candidate.lastSeenTs > top.lastSeenTs)) {
      top = candidate;
    }
  }
  const prefix = `[${top.severity.toUpperCase()}] ${top.code}: ${top.message}`;
  const suffix = anomalies.length > 1 ? ` (+${anomalies.length - 1} more)` : "";
  const full = `${prefix}${suffix}`;
  if (full.length <= 240) {
    return full;
  }
  const budget = Math.max(20, 240 - suffix.length - 3);
  return `${prefix.slice(0, budget)}...${suffix}`;
}

function matchesResolveFilter(
  record: SystemAnomalyRecord,
  input: AnomalyResolveInput,
): boolean {
  if (input.code !== undefined && record.code !== input.code) {
    return false;
  }
  if (
    input.venue !== undefined &&
    (record.venue === undefined || record.venue.toLowerCase() !== input.venue.toLowerCase())
  ) {
    return false;
  }
  if (input.instrumentId !== undefined && record.instrumentId !== input.instrumentId) {
    return false;
  }
  if (input.streamKey !== undefined && record.streamKey !== input.streamKey) {
    return false;
  }
  if (input.pluginId !== undefined && record.pluginId !== input.pluginId) {
    return false;
  }
  return true;
}

function matchesComponentCheckScope(
  record: SystemAnomalyRecord,
  check: ComponentHealthCheck,
): boolean {
  if (record.code === VENUE_UNREACHABLE_CODE) {
    return false;
  }
  if (record.metadata?.componentId === check.componentId) {
    return true;
  }
  if (check.streamKey !== undefined) {
    return record.streamKey === check.streamKey && record.category !== "data_integrity";
  }
  if (check.instrumentId !== undefined) {
    return (
      record.instrumentId === check.instrumentId &&
      (record.category === "network" || record.category === "data_freshness")
    );
  }
  if (check.venue !== undefined) {
    return (
      record.venue !== undefined &&
      record.venue.toLowerCase() === check.venue.toLowerCase() &&
      record.category === "network" &&
      record.instrumentId === undefined &&
      record.streamKey === undefined
    );
  }
  return false;
}

function isAdvisoryAnomaly(record: SystemAnomalyRecord): boolean {
  return (
    record.metadata?.advisory === true &&
    record.severity !== "error" &&
    record.severity !== "critical"
  );
}

function isAdvisoryCheck(check: ComponentHealthCheck): boolean {
  return check.details?.advisory === true && check.status !== "fail";
}

/**
 * Standalone L1 global System Health Monitor implementing HealthReporter and HealthReader.
 * Maintains O(1) in-memory state for hot-path reporting/queries and asynchronously
 * persists state transitions to single-writer `health.sqlite`.
 */
export class SystemHealthMonitor implements HealthReporter, HealthReader {
  private readonly now: () => number;
  private readonly jitterSuppressionMs: number;
  private readonly autoResolveMs: number;
  private readonly broadcastThrottleMs: number;
  private readonly maxRows: number;
  private readonly retentionMs: number;
  private readonly venueOutageThreshold: number;
  private readonly store: HealthStore | null;

  private readonly pendingByFingerprint = new Map<string, InternalEntry>();
  private readonly activeByFingerprint = new Map<string, InternalEntry>();
  private readonly activeByInstrument = new Map<string, Set<string>>();
  private readonly activeVenueWideByVenue = new Map<string, Set<string>>();
  private readonly activeSharedFeed = new Set<string>();
  private resolvedRecords: SystemAnomalyRecord[] = [];
  private readonly checksByComponent = new Map<string, ComponentHealthCheck>();
  private readonly listeners = new Set<(event: SystemHealthEvent) => void>();

  private idSeq = 0;
  private lastUpdatedTs = 0;
  private lastHealthBroadcastTs = 0;
  private healthThrottleTimer: ReturnType<typeof setTimeout> | null = null;
  private nextDueTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(options: SystemHealthMonitorOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.jitterSuppressionMs = Math.max(
      0,
      options.jitterSuppressionMs ?? DEFAULT_JITTER_SUPPRESSION_MS,
    );
    this.autoResolveMs = Math.max(0, options.autoResolveMs ?? DEFAULT_AUTO_RESOLVE_MS);
    this.broadcastThrottleMs = Math.max(
      0,
      options.broadcastThrottleMs ?? DEFAULT_BROADCAST_THROTTLE_MS,
    );
    this.maxRows = Math.max(1, options.maxRows ?? DEFAULT_MAX_ROWS);
    this.retentionMs = Math.max(1, options.retentionMs ?? DEFAULT_RETENTION_MS);
    this.venueOutageThreshold = Math.max(
      1,
      options.venueOutageThreshold ?? DEFAULT_VENUE_OUTAGE_THRESHOLD,
    );

    if (options.dbPath !== undefined && options.dbPath.length > 0) {
      this.store = new HealthStore({
        dbPath: options.dbPath,
        maxRows: this.maxRows,
        retentionMs: this.retentionMs,
        now: this.now,
      });
      this.restoreFromStore();
    } else {
      this.store = null;
    }
  }

  get journalMode(): string | null {
    return this.store?.journalMode ?? null;
  }

  private restoreFromStore(): void {
    if (this.store === null) {
      return;
    }
    const restartTs = this.safeNow();
    const persisted = this.store.loadAll();
    for (const record of persisted) {
      this.idSeq += 1;
      if (record.status === "active") {
        const archivedTs = Math.max(record.lastSeenTs, restartTs);
        const archived: SystemAnomalyRecord = {
          ...cloneRecord(record),
          status: "resolved",
          lastSeenTs: archivedTs,
          resolvedTs: archivedTs,
          resolutionReason: "process_restarted",
        };
        this.lastUpdatedTs = Math.max(this.lastUpdatedTs, archived.lastSeenTs);
        this.resolvedRecords.push(archived);
        this.store.enqueue(cloneRecord(archived));
      } else {
        this.lastUpdatedTs = Math.max(this.lastUpdatedTs, record.lastSeenTs);
        this.resolvedRecords.push(cloneRecord(record));
      }
    }
    this.resolvedRecords.sort((a, b) => b.lastSeenTs - a.lastSeenTs);
    if (this.resolvedRecords.length > this.maxRows) {
      this.resolvedRecords.length = this.maxRows;
    }
  }

  /**
   * Advances time-driven transitions (10s jitter promotion and 30s stable-window auto-resolve)
   * without blocking. Safe to call manually in deterministic tests or automatically on reads.
   */
  tick(ts?: number): void {
    if (this.closed) {
      return;
    }
    const nowTs = ts ?? this.safeNow();
    this.evaluateTimeTransitions(nowTs);
  }

  reportAnomaly(input: AnomalyReportInput): void {
    if (this.closed) {
      return;
    }
    try {
      if (!input || typeof input.code !== "string" || input.code.length === 0) {
        return;
      }
      const ts = input.ts ?? this.safeNow();
      this.evaluateTimeTransitions(ts);

      const fingerprint =
        input.fingerprint ??
        buildAnomalyFingerprint({
          code: input.code,
          venue: input.venue,
          instrumentId: input.instrumentId,
          streamKey: input.streamKey,
          pluginId: input.pluginId,
        });

      const activeExisting = this.activeByFingerprint.get(fingerprint);
      if (activeExisting !== undefined) {
        const wasAdvisory = isAdvisoryAnomaly(activeExisting.record);
        const escalated =
          SEVERITY_RANK[input.severity] > SEVERITY_RANK[activeExisting.record.severity];
        const nextSeverity = escalated ? input.severity : activeExisting.record.severity;
        const nextMetadata =
          input.metadata !== undefined
            ? { ...(activeExisting.record.metadata ?? {}), ...input.metadata }
            : activeExisting.record.metadata;

        activeExisting.record = {
          ...activeExisting.record,
          severity: nextSeverity,
          message: input.message,
          occurrenceCount: activeExisting.record.occurrenceCount + 1,
          lastSeenTs: Math.max(activeExisting.record.lastSeenTs, ts),
          ...(nextMetadata !== undefined ? { metadata: nextMetadata } : {}),
        };
        const advisoryChanged = wasAdvisory !== isAdvisoryAnomaly(activeExisting.record);
        activeExisting.resolveWindowStartTs = undefined;
        activeExisting.pendingResolutionReason = undefined;
        this.lastUpdatedTs = Math.max(this.lastUpdatedTs, ts);

        if (escalated || advisoryChanged) {
          this.store?.enqueue(cloneRecord(activeExisting.record));
          this.emitAnomalyEvent("updated", activeExisting.record, ts);
          activeExisting.lastBroadcastTs = ts;
          this.notifyHealthChanged(ts);
        } else if (
          this.broadcastThrottleMs <= 0 ||
          ts - activeExisting.lastBroadcastTs >= this.broadcastThrottleMs
        ) {
          this.emitAnomalyEvent("updated", activeExisting.record, ts);
          activeExisting.lastBroadcastTs = ts;
        }
        this.rescheduleNextDueTimer(ts);
        return;
      }

      const pendingExisting = this.pendingByFingerprint.get(fingerprint);
      if (pendingExisting !== undefined) {
        const escalated =
          SEVERITY_RANK[input.severity] > SEVERITY_RANK[pendingExisting.record.severity];
        const nextSeverity = escalated ? input.severity : pendingExisting.record.severity;
        const nextMetadata =
          input.metadata !== undefined
            ? { ...(pendingExisting.record.metadata ?? {}), ...input.metadata }
            : pendingExisting.record.metadata;
        const overrideSuppress =
          input.suppressTransientMs !== undefined
            ? Math.max(0, input.suppressTransientMs)
            : input.severity === "critical" || input.transient === false
              ? 0
              : pendingExisting.suppressTransientMs;

        pendingExisting.suppressTransientMs = Math.min(
          pendingExisting.suppressTransientMs,
          overrideSuppress,
        );
        pendingExisting.record = {
          ...pendingExisting.record,
          severity: nextSeverity,
          message: input.message,
          occurrenceCount: pendingExisting.record.occurrenceCount + 1,
          lastSeenTs: Math.max(pendingExisting.record.lastSeenTs, ts),
          ...(nextMetadata !== undefined ? { metadata: nextMetadata } : {}),
        };

        if (ts - pendingExisting.record.firstSeenTs >= pendingExisting.suppressTransientMs) {
          this.pendingByFingerprint.delete(fingerprint);
          this.activateEntry(pendingExisting, ts);
        } else {
          this.rescheduleNextDueTimer(ts);
        }
        return;
      }

      const suppressMs = resolveSuppressionWindowMs(input, this.jitterSuppressionMs);
      const autoResolveMs =
        input.autoResolveMs !== undefined ? Math.max(0, input.autoResolveMs) : this.autoResolveMs;

      this.idSeq += 1;
      const record: SystemAnomalyRecord = {
        anomalyId: `anom-${this.idSeq}-${ts}`,
        fingerprint,
        code: input.code,
        category: input.category,
        severity: input.severity,
        status: "active",
        sourceLayer: input.sourceLayer,
        message: input.message,
        ...(input.venue !== undefined ? { venue: input.venue } : {}),
        ...(input.instrumentId !== undefined ? { instrumentId: input.instrumentId } : {}),
        ...(input.streamKey !== undefined ? { streamKey: input.streamKey } : {}),
        ...(input.pluginId !== undefined ? { pluginId: input.pluginId } : {}),
        occurrenceCount: 1,
        firstSeenTs: ts,
        lastSeenTs: ts,
        ...(input.metadata !== undefined ? { metadata: { ...input.metadata } } : {}),
      };

      const entry: InternalEntry = {
        record,
        state: suppressMs > 0 ? "pending_suppression" : "active",
        suppressTransientMs: suppressMs,
        autoResolveMs,
        lastBroadcastTs: ts,
      };

      if (suppressMs > 0) {
        this.pendingByFingerprint.set(fingerprint, entry);
        this.rescheduleNextDueTimer(ts);
      } else {
        this.activateEntry(entry, ts);
      }
    } catch {
      // Hot-path reporting never throws.
    }
  }

  resolveAnomaly(input: AnomalyResolveInput): void {
    if (this.closed) {
      return;
    }
    try {
      if (!input) {
        return;
      }
      const ts = input.ts ?? this.safeNow();
      this.evaluateTimeTransitions(ts);

      const immediate = input.immediate === true;
      const reason = input.reason ?? "resolved";

      const exactFingerprint =
        input.fingerprint ??
        (input.code !== undefined
          ? buildAnomalyFingerprint({
              code: input.code,
              venue: input.venue,
              instrumentId: input.instrumentId,
              streamKey: input.streamKey,
              pluginId: input.pluginId,
            })
          : undefined);

      let matchedAnyExact = false;

      if (exactFingerprint !== undefined) {
        if (this.pendingByFingerprint.delete(exactFingerprint)) {
          matchedAnyExact = true;
        }
        const activeEntry = this.activeByFingerprint.get(exactFingerprint);
        if (activeEntry !== undefined) {
          matchedAnyExact = true;
          this.applyResolveToEntry(activeEntry, ts, immediate, reason);
        }
      }

      // Fallback filter match when exact fingerprint wasn't found and caller supplied partial criteria
      if (!matchedAnyExact && input.fingerprint === undefined) {
        const hasCriteria =
          input.code !== undefined ||
          input.venue !== undefined ||
          input.instrumentId !== undefined ||
          input.streamKey !== undefined ||
          input.pluginId !== undefined;
        if (hasCriteria) {
          for (const [fp, pending] of this.pendingByFingerprint) {
            if (matchesResolveFilter(pending.record, input)) {
              this.pendingByFingerprint.delete(fp);
            }
          }
          const activeMatches: InternalEntry[] = [];
          for (const entry of this.activeByFingerprint.values()) {
            if (matchesResolveFilter(entry.record, input)) {
              activeMatches.push(entry);
            }
          }
          for (const entry of activeMatches) {
            this.applyResolveToEntry(entry, ts, immediate, reason);
          }
        }
      }

      this.rescheduleNextDueTimer(ts);
    } catch {
      // Hot-path resolution never throws.
    }
  }

  recordComponentCheck(check: ComponentHealthCheckInput): void {
    if (this.closed) {
      return;
    }
    try {
      if (!check || typeof check.componentId !== "string" || check.componentId.length === 0) {
        return;
      }
      const ts = check.checkedTs ?? this.safeNow();
      this.evaluateTimeTransitions(ts);

      const normalized: ComponentHealthCheck = {
        componentId: check.componentId,
        sourceLayer: check.sourceLayer,
        status: check.status,
        checkedTs: ts,
        ...(check.message !== undefined ? { message: check.message } : {}),
        ...(check.venue !== undefined ? { venue: check.venue } : {}),
        ...(check.instrumentId !== undefined ? { instrumentId: check.instrumentId } : {}),
        ...(check.streamKey !== undefined ? { streamKey: check.streamKey } : {}),
        ...(check.details !== undefined ? { details: { ...check.details } } : {}),
      };

      const prev = this.checksByComponent.get(normalized.componentId);
      this.checksByComponent.set(normalized.componentId, normalized);
      this.lastUpdatedTs = Math.max(this.lastUpdatedTs, ts);

      if (normalized.status === "pass") {
        for (const [fp, pending] of this.pendingByFingerprint) {
          if (matchesComponentCheckScope(pending.record, normalized)) {
            this.pendingByFingerprint.delete(fp);
          }
        }
        for (const entry of this.activeByFingerprint.values()) {
          if (matchesComponentCheckScope(entry.record, normalized)) {
            this.startResolveWindow(entry, ts, "component_healthy");
          }
        }
      } else {
        for (const entry of this.activeByFingerprint.values()) {
          if (matchesComponentCheckScope(entry.record, normalized)) {
            entry.resolveWindowStartTs = undefined;
            entry.pendingResolutionReason = undefined;
          }
        }
      }

      if (normalized.venue !== undefined) {
        this.evaluateVenueRollup(normalized.venue, ts, {
          sourceLayer: normalized.sourceLayer,
          resolveImmediatelyIfBelow: false,
        });
      }

      const statusChanged =
        prev === undefined ||
        prev.status !== normalized.status ||
        isAdvisoryCheck(prev) !== isAdvisoryCheck(normalized);
      if (statusChanged) {
        this.notifyHealthChanged(ts);
      }
      this.rescheduleNextDueTimer(ts);
    } catch {
      // Hot-path check recording never throws.
    }
  }

  getSummary(): SystemHealthSummary {
    const nowTs = this.safeNow();
    if (!this.closed) {
      this.evaluateTimeTransitions(nowTs);
    }
    return this.buildSummary(nowTs);
  }

  listAnomalies(filter?: AnomalyListFilter): readonly SystemAnomalyRecord[] {
    const nowTs = this.safeNow();
    if (!this.closed) {
      this.evaluateTimeTransitions(nowTs);
    }

    const combined: SystemAnomalyRecord[] = [];
    const wantStatus = filter?.status;

    if (wantStatus === undefined || wantStatus === "active") {
      for (const entry of this.activeByFingerprint.values()) {
        if (this.matchesListFilter(entry.record, filter)) {
          combined.push(cloneRecord(entry.record));
        }
      }
    }

    if (wantStatus === undefined || wantStatus === "resolved") {
      for (const rec of this.resolvedRecords) {
        if (this.matchesListFilter(rec, filter)) {
          combined.push(cloneRecord(rec));
        }
      }
    }

    combined.sort((a, b) => b.lastSeenTs - a.lastSeenTs);

    if (filter?.limit !== undefined && filter.limit > 0 && combined.length > filter.limit) {
      return combined.slice(0, filter.limit);
    }
    return combined;
  }

  getInstrumentHealth(instrumentId: string): InstrumentHealthStatus {
    try {
      if (!instrumentId || typeof instrumentId !== "string") {
        return {
          instrumentId: instrumentId ?? "",
          status: "healthy",
          pauseAlerts: false,
          degradedNotice: null,
          activeAnomalyCount: 0,
          activeAnomalies: [],
        };
      }
      const nowTs = this.safeNow();
      if (!this.closed) {
        this.evaluateTimeTransitions(nowTs);
      }

      const matched: SystemAnomalyRecord[] = [];
      const seenFingerprints = new Set<string>();

      for (const fp of this.activeSharedFeed) {
        const record = this.activeByFingerprint.get(fp)?.record;
        // A REST-only warning does not interrupt the live multiplexed feed.
        if (record && (record.severity === "error" || record.severity === "critical")) {
          matched.push(cloneRecord(record));
        }
      }

      const directSet = this.activeByInstrument.get(instrumentId);
      if (directSet !== undefined) {
        for (const fp of directSet) {
          const entry = this.activeByFingerprint.get(fp);
          if (entry !== undefined && !seenFingerprints.has(fp)) {
            seenFingerprints.add(fp);
            matched.push(cloneRecord(entry.record));
          }
        }
      }

      const venuePrefix = extractVenuePrefix(instrumentId);
      if (venuePrefix.length > 0) {
        const venueSet = this.activeVenueWideByVenue.get(venuePrefix);
        if (venueSet !== undefined) {
          for (const fp of venueSet) {
            const entry = this.activeByFingerprint.get(fp);
            if (entry !== undefined && !seenFingerprints.has(fp)) {
              seenFingerprints.add(fp);
              matched.push(cloneRecord(entry.record));
            }
          }
        }
      }

      if (matched.length === 0) {
        return {
          instrumentId,
          status: "healthy",
          pauseAlerts: false,
          degradedNotice: null,
          activeAnomalyCount: 0,
          activeAnomalies: [],
        };
      }

      const degradingMatched = matched.filter((a) => !isAdvisoryAnomaly(a));
      if (degradingMatched.length === 0) {
        return {
          instrumentId,
          status: "healthy",
          pauseAlerts: false,
          degradedNotice: null,
          activeAnomalyCount: matched.length,
          activeAnomalies: matched,
        };
      }

      let hasSevere = false;
      let pauseAlerts = false;
      for (const anomaly of degradingMatched) {
        const isSevere = anomaly.severity === "error" || anomaly.severity === "critical";
        if (isSevere) {
          hasSevere = true;
          if (ALERT_PAUSE_CATEGORIES.has(anomaly.category)) {
            pauseAlerts = true;
          }
        }
      }

      const status: HealthState = hasSevere ? "unhealthy" : "degraded";
      return {
        instrumentId,
        status,
        pauseAlerts,
        degradedNotice: formatDegradedNotice(degradingMatched),
        activeAnomalyCount: matched.length,
        activeAnomalies: matched,
      };
    } catch {
      return {
        instrumentId: instrumentId ?? "",
        status: "healthy",
        pauseAlerts: false,
        degradedNotice: null,
        activeAnomalyCount: 0,
        activeAnomalies: [],
      };
    }
  }

  subscribe(listener: (event: SystemHealthEvent) => void): () => void {
    if (this.closed) {
      return () => {};
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async flush(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.evaluateTimeTransitions(this.safeNow());
    if (this.store !== null) {
      await this.store.flush();
    }
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.clearTimers();
    this.closed = true;
    this.listeners.clear();
    if (this.store !== null) {
      await this.store.close();
    }
  }

  private safeNow(): number {
    const val = this.now();
    return Number.isFinite(val) && val >= 0 ? Math.trunc(val) : 0;
  }

  private activateEntry(entry: InternalEntry, ts: number): void {
    entry.state = "active";
    entry.record = {
      ...entry.record,
      status: "active",
      lastSeenTs: Math.max(entry.record.lastSeenTs, ts),
    };
    entry.lastBroadcastTs = ts;

    this.activeByFingerprint.set(entry.record.fingerprint, entry);
    this.indexActiveEntry(entry.record);
    this.lastUpdatedTs = Math.max(this.lastUpdatedTs, ts);

    this.store?.enqueue(cloneRecord(entry.record));
    this.emitAnomalyEvent("opened", entry.record, ts);

    if (isConnectivityRollupCandidate(entry.record) && entry.record.venue !== undefined) {
      this.evaluateVenueRollup(entry.record.venue, ts, {
        sourceLayer: entry.record.sourceLayer,
        resolveImmediatelyIfBelow: false,
      });
    }

    this.notifyHealthChanged(ts);
    this.rescheduleNextDueTimer(ts);
  }

  private applyResolveToEntry(
    entry: InternalEntry,
    ts: number,
    immediate: boolean,
    reason: string,
  ): void {
    if (immediate || entry.autoResolveMs <= 0) {
      this.finalizeResolve(entry, ts, reason, true);
    } else {
      this.startResolveWindow(entry, ts, reason);
    }
  }

  private startResolveWindow(entry: InternalEntry, ts: number, reason: string): void {
    if (entry.state !== "active") {
      return;
    }
    if (entry.autoResolveMs <= 0) {
      this.finalizeResolve(entry, ts, reason, false);
      return;
    }
    if (entry.resolveWindowStartTs === undefined) {
      entry.resolveWindowStartTs = ts;
      entry.pendingResolutionReason = reason;
    }
  }

  private finalizeResolve(
    entry: InternalEntry,
    resolvedTs: number,
    reason: string,
    immediateOrigin: boolean,
  ): void {
    const fp = entry.record.fingerprint;
    if (!this.activeByFingerprint.delete(fp)) {
      return;
    }
    this.unindexActiveEntry(entry.record);

    entry.state = "resolved";
    entry.resolveWindowStartTs = undefined;
    entry.pendingResolutionReason = undefined;
    entry.record = {
      ...entry.record,
      status: "resolved",
      lastSeenTs: Math.max(entry.record.lastSeenTs, resolvedTs),
      resolvedTs,
      resolutionReason: reason,
    };

    this.resolvedRecords.unshift(cloneRecord(entry.record));
    if (this.resolvedRecords.length > this.maxRows) {
      this.resolvedRecords.length = this.maxRows;
    }
    this.lastUpdatedTs = Math.max(this.lastUpdatedTs, resolvedTs);

    this.store?.enqueue(cloneRecord(entry.record));
    this.emitAnomalyEvent("resolved", entry.record, resolvedTs);

    if (isConnectivityRollupCandidate(entry.record) && entry.record.venue !== undefined) {
      this.evaluateVenueRollup(entry.record.venue, resolvedTs, {
        sourceLayer: entry.record.sourceLayer,
        resolveImmediatelyIfBelow: true,
        reason: immediateOrigin ? reason : "underlying_streams_recovered",
      });
    }

    this.notifyHealthChanged(resolvedTs);
  }

  private evaluateTimeTransitions(nowTs: number): void {
    let anyExpiredResolved = false;

    if (this.pendingByFingerprint.size > 0) {
      const toActivate: InternalEntry[] = [];
      for (const [fp, entry] of this.pendingByFingerprint) {
        if (nowTs - entry.record.firstSeenTs >= entry.suppressTransientMs) {
          this.pendingByFingerprint.delete(fp);
          toActivate.push(entry);
        }
      }
      for (const entry of toActivate) {
        const activateTs = Math.min(nowTs, entry.record.firstSeenTs + entry.suppressTransientMs);
        this.activateEntry(entry, activateTs);
      }
    }

    if (this.activeByFingerprint.size > 0) {
      const toResolve: Array<{ entry: InternalEntry; resolvedTs: number; reason: string }> = [];
      for (const entry of this.activeByFingerprint.values()) {
        if (
          entry.resolveWindowStartTs !== undefined &&
          nowTs - entry.resolveWindowStartTs >= entry.autoResolveMs
        ) {
          const resolvedTs = Math.min(nowTs, entry.resolveWindowStartTs + entry.autoResolveMs);
          toResolve.push({
            entry,
            resolvedTs,
            reason: entry.pendingResolutionReason ?? "stable_window_elapsed",
          });
        }
      }
      for (const item of toResolve) {
        this.finalizeResolve(item.entry, item.resolvedTs, item.reason, false);
        anyExpiredResolved = true;
      }
    }

    if (this.resolvedRecords.length > 0 && nowTs > this.retentionMs) {
      const cutoffTs = nowTs - this.retentionMs;
      const before = this.resolvedRecords.length;
      this.resolvedRecords = this.resolvedRecords.filter(
        (rec) => (rec.resolvedTs ?? rec.lastSeenTs) >= cutoffTs,
      );
      if (this.resolvedRecords.length !== before && anyExpiredResolved) {
        this.lastUpdatedTs = Math.max(this.lastUpdatedTs, nowTs);
      }
    }

    this.rescheduleNextDueTimer(nowTs);
  }

  private evaluateVenueRollup(
    venue: string,
    ts: number,
    opts: {
      readonly sourceLayer: AnomalySourceLayer;
      readonly resolveImmediatelyIfBelow: boolean;
      readonly reason?: string;
    },
  ): void {
    const venueLower = venue.toLowerCase();
    const failingKeys = new Set<string>();

    for (const entry of this.activeByFingerprint.values()) {
      if (
        entry.record.venue !== undefined &&
        entry.record.venue.toLowerCase() === venueLower &&
        isConnectivityRollupCandidate(entry.record)
      ) {
        const componentId =
          typeof entry.record.metadata?.componentId === "string" &&
          entry.record.metadata.componentId.length > 0
            ? entry.record.metadata.componentId
            : undefined;
        const key =
          entry.record.streamKey !== undefined && entry.record.streamKey.length > 0
            ? `stream:${entry.record.streamKey}`
            : componentId !== undefined
              ? `component:${componentId}`
              : entry.record.instrumentId !== undefined && entry.record.instrumentId.length > 0
                ? `instrument:${entry.record.instrumentId}`
                : `anom:${entry.record.fingerprint}`;
        failingKeys.add(key);
      }
    }

    for (const check of this.checksByComponent.values()) {
      if (
        check.status === "fail" &&
        check.venue !== undefined &&
        check.venue.toLowerCase() === venueLower
      ) {
        const key =
          check.streamKey !== undefined && check.streamKey.length > 0
            ? `stream:${check.streamKey}`
            : `component:${check.componentId}`;
        failingKeys.add(key);
      }
    }

    const rollupFingerprint = buildAnomalyFingerprint({
      code: VENUE_UNREACHABLE_CODE,
      venue,
    });
    const existingRollup = this.activeByFingerprint.get(rollupFingerprint);

    if (failingKeys.size >= this.venueOutageThreshold) {
      const affectedStreams = Array.from(failingKeys).sort();
      const message = `Venue '${venue}' has ${failingKeys.size} concurrent connectivity failures`;
      if (existingRollup !== undefined) {
        existingRollup.resolveWindowStartTs = undefined;
        existingRollup.pendingResolutionReason = undefined;
        // One outage lasts until stable recovery. Rechecking the same streams
        // must neither count another outage nor write/broadcast another event.
        const previous = existingRollup.record.metadata?.affectedStreams;
        if (
          Array.isArray(previous) &&
          previous.length === affectedStreams.length &&
          affectedStreams.every((key, index) => previous[index] === key)
        ) {
          return;
        }
        existingRollup.record = {
          ...existingRollup.record,
          message,
          lastSeenTs: Math.max(existingRollup.record.lastSeenTs, ts),
          metadata: {
            ...(existingRollup.record.metadata ?? {}),
            failureCount: failingKeys.size,
            affectedStreams,
          },
        };
        this.store?.enqueue(cloneRecord(existingRollup.record));
        if (
          this.broadcastThrottleMs <= 0 ||
          ts - existingRollup.lastBroadcastTs >= this.broadcastThrottleMs
        ) {
          this.emitAnomalyEvent("updated", existingRollup.record, ts);
          existingRollup.lastBroadcastTs = ts;
        }
      } else {
        this.idSeq += 1;
        const rollupRecord: SystemAnomalyRecord = {
          anomalyId: `anom-${this.idSeq}-${ts}`,
          fingerprint: rollupFingerprint,
          code: VENUE_UNREACHABLE_CODE,
          category: "network",
          severity: "error",
          status: "active",
          sourceLayer: opts.sourceLayer,
          message,
          venue,
          occurrenceCount: 1,
          firstSeenTs: ts,
          lastSeenTs: ts,
          metadata: {
            failureCount: failingKeys.size,
            affectedStreams,
          },
        };
        const rollupEntry: InternalEntry = {
          record: rollupRecord,
          state: "active",
          suppressTransientMs: 0,
          autoResolveMs: this.autoResolveMs,
          lastBroadcastTs: ts,
        };
        this.activeByFingerprint.set(rollupFingerprint, rollupEntry);
        this.indexActiveEntry(rollupRecord);
        this.store?.enqueue(cloneRecord(rollupRecord));
        this.emitAnomalyEvent("opened", rollupRecord, ts);
      }
      return;
    }

    if (existingRollup !== undefined) {
      if (opts.resolveImmediatelyIfBelow || existingRollup.autoResolveMs <= 0) {
        this.finalizeResolve(
          existingRollup,
          ts,
          opts.reason ?? "venue_connectivity_restored",
          false,
        );
      } else {
        this.startResolveWindow(
          existingRollup,
          ts,
          opts.reason ?? "venue_connectivity_restored",
        );
      }
    }
  }

  private indexActiveEntry(record: SystemAnomalyRecord): void {
    if (isSharedMarketFeedAnomaly(record)) {
      this.activeSharedFeed.add(record.fingerprint);
      return;
    }
    if (record.instrumentId !== undefined) {
      let set = this.activeByInstrument.get(record.instrumentId);
      if (set === undefined) {
        set = new Set<string>();
        this.activeByInstrument.set(record.instrumentId, set);
      }
      set.add(record.fingerprint);
      return;
    }
    if (record.venue !== undefined) {
      const venueKey = record.venue.toLowerCase();
      let set = this.activeVenueWideByVenue.get(venueKey);
      if (set === undefined) {
        set = new Set<string>();
        this.activeVenueWideByVenue.set(venueKey, set);
      }
      set.add(record.fingerprint);
    }
  }

  private unindexActiveEntry(record: SystemAnomalyRecord): void {
    this.activeSharedFeed.delete(record.fingerprint);
    if (record.instrumentId !== undefined) {
      const set = this.activeByInstrument.get(record.instrumentId);
      if (set !== undefined) {
        set.delete(record.fingerprint);
        if (set.size === 0) {
          this.activeByInstrument.delete(record.instrumentId);
        }
      }
      return;
    }
    if (record.venue !== undefined) {
      const venueKey = record.venue.toLowerCase();
      const set = this.activeVenueWideByVenue.get(venueKey);
      if (set !== undefined) {
        set.delete(record.fingerprint);
        if (set.size === 0) {
          this.activeVenueWideByVenue.delete(venueKey);
        }
      }
    }
  }

  private matchesListFilter(
    record: SystemAnomalyRecord,
    filter?: AnomalyListFilter,
  ): boolean {
    if (filter === undefined) {
      return true;
    }
    if (filter.status !== undefined && record.status !== filter.status) {
      return false;
    }
    if (filter.category !== undefined && record.category !== filter.category) {
      return false;
    }
    if (filter.severity !== undefined && record.severity !== filter.severity) {
      return false;
    }
    if (filter.sourceLayer !== undefined && record.sourceLayer !== filter.sourceLayer) {
      return false;
    }
    if (
      filter.venue !== undefined &&
      (record.venue === undefined || record.venue.toLowerCase() !== filter.venue.toLowerCase())
    ) {
      return false;
    }
    if (filter.instrumentId !== undefined && record.instrumentId !== filter.instrumentId) {
      return false;
    }
    if (filter.code !== undefined && record.code !== filter.code) {
      return false;
    }
    return true;
  }

  private buildSummary(nowTs: number): SystemHealthSummary {
    const bySeverity: Record<AnomalySeverity, number> = {
      info: 0,
      warn: 0,
      error: 0,
      critical: 0,
    };
    const byCategory: Record<AnomalyCategory, number> = {
      network: 0,
      rate_limit: 0,
      data_freshness: 0,
      data_integrity: 0,
      storage: 0,
      plugin: 0,
      gateway: 0,
    };

    const affectedSet = new Set<string>();
    const activeList: SystemAnomalyRecord[] = [];

    for (const entry of this.activeByFingerprint.values()) {
      const rec = entry.record;
      activeList.push(rec);
      bySeverity[rec.severity] += 1;
      byCategory[rec.category] += 1;
      if (rec.instrumentId !== undefined && !isAdvisoryAnomaly(rec)) {
        affectedSet.add(rec.instrumentId);
      }
    }

    const checks: ComponentHealthCheck[] = [];
    let hasCheckFail = false;
    let hasCheckWarn = false;
    for (const check of this.checksByComponent.values()) {
      checks.push({
        ...check,
        ...(check.details !== undefined ? { details: { ...check.details } } : {}),
      });
      if (check.status === "fail") {
        hasCheckFail = true;
      } else if (check.status === "warn" && !isAdvisoryCheck(check)) {
        hasCheckWarn = true;
      }
    }
    checks.sort((a, b) => a.componentId.localeCompare(b.componentId));

    const counts: SystemHealthCounts = {
      activeTotal: activeList.length,
      resolvedTotal: this.resolvedRecords.length,
      bySeverity: {
        info: bySeverity[ANOMALY_SEVERITIES[0]],
        warn: bySeverity[ANOMALY_SEVERITIES[1]],
        error: bySeverity[ANOMALY_SEVERITIES[2]],
        critical: bySeverity[ANOMALY_SEVERITIES[3]],
      },
      byCategory: {
        network: byCategory[ANOMALY_CATEGORIES[0]],
        rate_limit: byCategory[ANOMALY_CATEGORIES[1]],
        data_freshness: byCategory[ANOMALY_CATEGORIES[2]],
        data_integrity: byCategory[ANOMALY_CATEGORIES[3]],
        storage: byCategory[ANOMALY_CATEGORIES[4]],
        plugin: byCategory[ANOMALY_CATEGORIES[5]],
        gateway: byCategory[ANOMALY_CATEGORIES[6]],
      },
    };

    const degradingActiveList = activeList.filter((a) => !isAdvisoryAnomaly(a));
    let status: HealthState = "healthy";
    if (bySeverity.error > 0 || bySeverity.critical > 0 || hasCheckFail) {
      status = "unhealthy";
    } else if (degradingActiveList.length > 0 || hasCheckWarn) {
      status = "degraded";
    }

    return {
      status,
      updatedTs: this.lastUpdatedTs > 0 ? this.lastUpdatedTs : nowTs,
      counts,
      checks,
      affectedInstruments: Array.from(affectedSet).sort(),
      summaryNotice: formatDegradedNotice(degradingActiveList),
    };
  }

  private emitAnomalyEvent(
    action: SystemAnomalyAction,
    anomaly: SystemAnomalyRecord,
    tsUtc: number,
  ): void {
    if (this.listeners.size === 0) {
      return;
    }
    const event: SystemHealthEvent = {
      type: "system.anomaly",
      tsUtc,
      action,
      anomaly: cloneRecord(anomaly),
    };
    this.dispatchEvent(event);
  }

  private notifyHealthChanged(tsUtc: number): void {
    if (this.listeners.size === 0) {
      return;
    }
    if (
      this.broadcastThrottleMs <= 0 ||
      tsUtc - this.lastHealthBroadcastTs >= this.broadcastThrottleMs
    ) {
      if (this.healthThrottleTimer !== null) {
        clearTimeout(this.healthThrottleTimer);
        this.healthThrottleTimer = null;
      }
      this.lastHealthBroadcastTs = tsUtc;
      this.dispatchEvent({
        type: "system.health",
        tsUtc,
        summary: this.buildSummary(tsUtc),
      });
      return;
    }

    if (this.healthThrottleTimer === null) {
      const waitMs = Math.max(1, this.broadcastThrottleMs - (tsUtc - this.lastHealthBroadcastTs));
      this.healthThrottleTimer = setTimeout(() => {
        this.healthThrottleTimer = null;
        if (this.closed || this.listeners.size === 0) {
          return;
        }
        const nowTs = this.safeNow();
        this.evaluateTimeTransitions(nowTs);
        this.lastHealthBroadcastTs = nowTs;
        this.dispatchEvent({
          type: "system.health",
          tsUtc: nowTs,
          summary: this.buildSummary(nowTs),
        });
      }, waitMs);
      this.healthThrottleTimer.unref();
    }
  }

  private dispatchEvent(event: SystemHealthEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Subscriber errors must never disrupt monitor state transitions.
      }
    }
  }

  private rescheduleNextDueTimer(nowTs: number): void {
    if (this.closed) {
      return;
    }
    if (this.nextDueTimer !== null) {
      clearTimeout(this.nextDueTimer);
      this.nextDueTimer = null;
    }

    let earliestDue: number | null = null;

    for (const entry of this.pendingByFingerprint.values()) {
      const due = entry.record.firstSeenTs + entry.suppressTransientMs;
      if (earliestDue === null || due < earliestDue) {
        earliestDue = due;
      }
    }

    for (const entry of this.activeByFingerprint.values()) {
      if (entry.resolveWindowStartTs !== undefined) {
        const due = entry.resolveWindowStartTs + entry.autoResolveMs;
        if (earliestDue === null || due < earliestDue) {
          earliestDue = due;
        }
      }
    }

    if (earliestDue === null) {
      return;
    }

    const delayMs = Math.max(1, earliestDue - nowTs);
    this.nextDueTimer = setTimeout(() => {
      this.nextDueTimer = null;
      if (!this.closed) {
        this.evaluateTimeTransitions(this.safeNow());
      }
    }, delayMs);
    this.nextDueTimer.unref();
  }

  private clearTimers(): void {
    if (this.healthThrottleTimer !== null) {
      clearTimeout(this.healthThrottleTimer);
      this.healthThrottleTimer = null;
    }
    if (this.nextDueTimer !== null) {
      clearTimeout(this.nextDueTimer);
      this.nextDueTimer = null;
    }
  }
}
