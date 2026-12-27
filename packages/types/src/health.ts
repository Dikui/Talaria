import { z } from "zod";

export const ANOMALY_CATEGORIES = [
  "network",
  "rate_limit",
  "data_freshness",
  "data_integrity",
  "storage",
  "plugin",
  "gateway",
] as const;
export const AnomalyCategorySchema = z.enum(ANOMALY_CATEGORIES);
export type AnomalyCategory = z.infer<typeof AnomalyCategorySchema>;

export const ANOMALY_SEVERITIES = ["info", "warn", "error", "critical"] as const;
export const AnomalySeveritySchema = z.enum(ANOMALY_SEVERITIES);
export type AnomalySeverity = z.infer<typeof AnomalySeveritySchema>;

export const ANOMALY_STATUSES = ["active", "resolved"] as const;
export const AnomalyStatusSchema = z.enum(ANOMALY_STATUSES);
export type AnomalyStatus = z.infer<typeof AnomalyStatusSchema>;

export const HEALTH_STATES = ["healthy", "degraded", "unhealthy"] as const;
export const HealthStateSchema = z.enum(HEALTH_STATES);
export type HealthState = z.infer<typeof HealthStateSchema>;

export const ANOMALY_SOURCE_LAYERS = [
  "data-foundation",
  "core",
  "gateway",
  "research",
  "desktop",
] as const;
export const AnomalySourceLayerSchema = z.enum(ANOMALY_SOURCE_LAYERS);
export type AnomalySourceLayer = z.infer<typeof AnomalySourceLayerSchema>;

export const COMPONENT_CHECK_STATUSES = ["pass", "warn", "fail"] as const;
export const ComponentCheckStatusSchema = z.enum(COMPONENT_CHECK_STATUSES);
export type ComponentCheckStatus = z.infer<typeof ComponentCheckStatusSchema>;

export const SYSTEM_ANOMALY_ACTIONS = ["opened", "updated", "resolved"] as const;
export const SystemAnomalyActionSchema = z.enum(SYSTEM_ANOMALY_ACTIONS);
export type SystemAnomalyAction = z.infer<typeof SystemAnomalyActionSchema>;

export interface AnomalyFingerprintParts {
  readonly code: string;
  readonly venue?: string;
  readonly instrumentId?: string;
  readonly streamKey?: string;
  readonly pluginId?: string;
}

export const ALERT_PAUSE_ANOMALY_CATEGORIES = [
  "data_freshness",
  "network",
  "data_integrity",
] as const satisfies readonly AnomalyCategory[];

const ALERT_PAUSE_CATEGORY_SET = new Set<AnomalyCategory>(ALERT_PAUSE_ANOMALY_CATEGORIES);

/**
 * Returns true if an active SystemAnomaly pauses alert evaluation on affected instruments.
 */
export function isAlertPauseAnomaly(anomaly: SystemAnomalyRecord): boolean {
  if (anomaly.status !== "active") {
    return false;
  }
  if (anomaly.severity !== "error" && anomaly.severity !== "critical") {
    return false;
  }
  return ALERT_PAUSE_CATEGORY_SET.has(anomaly.category);
}

/** In Hub mode every venue uses the same authenticated market-data connection. */
export function isSharedMarketFeedAnomaly(anomaly: SystemAnomalyRecord): boolean {
  return (
    anomaly.sourceLayer === "data-foundation" &&
    anomaly.category === "network" &&
    !anomaly.venue &&
    !anomaly.instrumentId &&
    (anomaly.code === "HUB_CONNECTION_LOST" || anomaly.code === "HUB_AUTH_FAILED")
  );
}

/**
 * Returns true if alert evaluation for `instrumentId` is currently paused by any active severe
 * freshness, connectivity, or hard data-integrity anomaly affecting its feed.
 */
export function isInstrumentAlertsPaused(
  instrumentId: string,
  anomalies: readonly SystemAnomalyRecord[],
): boolean {
  if (!instrumentId) {
    return false;
  }
  const colonIdx = instrumentId.indexOf(":");
  const venuePrefix = colonIdx > 0 ? instrumentId.slice(0, colonIdx).toLowerCase() : "";
  for (const anomaly of anomalies) {
    if (!isAlertPauseAnomaly(anomaly)) {
      continue;
    }
    if (anomaly.instrumentId === instrumentId || isSharedMarketFeedAnomaly(anomaly)) {
      return true;
    }
    if (
      !anomaly.instrumentId &&
      venuePrefix.length > 0 &&
      anomaly.venue?.toLowerCase() === venuePrefix
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Computes the canonical deduplication fingerprint for a System Anomaly.
 */
export function buildAnomalyFingerprint(parts: AnomalyFingerprintParts): string {
  return `${parts.code}|${parts.venue ?? ""}|${parts.instrumentId ?? ""}|${parts.streamKey ?? ""}|${parts.pluginId ?? ""}`;
}

export const SystemAnomalyRecordSchema = z.object({
  anomalyId: z.string().min(1),
  fingerprint: z.string().min(1),
  code: z.string().min(1),
  category: AnomalyCategorySchema,
  severity: AnomalySeveritySchema,
  status: AnomalyStatusSchema,
  sourceLayer: AnomalySourceLayerSchema,
  message: z.string().min(1),
  venue: z.string().min(1).optional(),
  instrumentId: z.string().min(1).optional(),
  streamKey: z.string().min(1).optional(),
  pluginId: z.string().min(1).optional(),
  occurrenceCount: z.number().int().positive(),
  firstSeenTs: z.number().int().nonnegative(),
  lastSeenTs: z.number().int().nonnegative(),
  resolvedTs: z.number().int().nonnegative().optional(),
  resolutionReason: z.string().min(1).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type SystemAnomalyRecord = z.infer<typeof SystemAnomalyRecordSchema>;

export const AnomalyReportInputSchema = z.object({
  code: z.string().min(1),
  category: AnomalyCategorySchema,
  severity: AnomalySeveritySchema,
  sourceLayer: AnomalySourceLayerSchema,
  message: z.string().min(1),
  fingerprint: z.string().min(1).optional(),
  venue: z.string().min(1).optional(),
  instrumentId: z.string().min(1).optional(),
  streamKey: z.string().min(1).optional(),
  pluginId: z.string().min(1).optional(),
  ts: z.number().int().nonnegative().optional(),
  transient: z.boolean().optional(),
  suppressTransientMs: z.number().int().nonnegative().optional(),
  autoResolveMs: z.number().int().nonnegative().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type AnomalyReportInput = z.infer<typeof AnomalyReportInputSchema>;

export const AnomalyResolveInputSchema = z.object({
  fingerprint: z.string().min(1).optional(),
  code: z.string().min(1).optional(),
  venue: z.string().min(1).optional(),
  instrumentId: z.string().min(1).optional(),
  streamKey: z.string().min(1).optional(),
  pluginId: z.string().min(1).optional(),
  immediate: z.boolean().optional(),
  reason: z.string().min(1).optional(),
  ts: z.number().int().nonnegative().optional(),
});
export type AnomalyResolveInput = z.infer<typeof AnomalyResolveInputSchema>;

export const ComponentHealthCheckSchema = z.object({
  componentId: z.string().min(1),
  sourceLayer: AnomalySourceLayerSchema,
  status: ComponentCheckStatusSchema,
  checkedTs: z.number().int().nonnegative(),
  message: z.string().optional(),
  venue: z.string().min(1).optional(),
  instrumentId: z.string().min(1).optional(),
  streamKey: z.string().min(1).optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type ComponentHealthCheck = z.infer<typeof ComponentHealthCheckSchema>;

export const ComponentHealthCheckInputSchema = ComponentHealthCheckSchema.extend({
  checkedTs: z.number().int().nonnegative().optional(),
});
export type ComponentHealthCheckInput = z.infer<typeof ComponentHealthCheckInputSchema>;

export const InstrumentHealthStatusSchema = z.object({
  instrumentId: z.string().min(1),
  status: HealthStateSchema,
  pauseAlerts: z.boolean(),
  degradedNotice: z.string().min(1).nullable(),
  activeAnomalyCount: z.number().int().nonnegative(),
  activeAnomalies: z.array(SystemAnomalyRecordSchema),
});
export type InstrumentHealthStatus = z.infer<typeof InstrumentHealthStatusSchema>;

export const SystemHealthCountsSchema = z.object({
  activeTotal: z.number().int().nonnegative(),
  resolvedTotal: z.number().int().nonnegative(),
  bySeverity: z.object({
    info: z.number().int().nonnegative(),
    warn: z.number().int().nonnegative(),
    error: z.number().int().nonnegative(),
    critical: z.number().int().nonnegative(),
  }),
  byCategory: z.object({
    network: z.number().int().nonnegative(),
    rate_limit: z.number().int().nonnegative(),
    data_freshness: z.number().int().nonnegative(),
    data_integrity: z.number().int().nonnegative(),
    storage: z.number().int().nonnegative(),
    plugin: z.number().int().nonnegative(),
    gateway: z.number().int().nonnegative(),
  }),
});
export type SystemHealthCounts = z.infer<typeof SystemHealthCountsSchema>;

export const SystemHealthSummarySchema = z.object({
  status: HealthStateSchema,
  updatedTs: z.number().int().nonnegative(),
  counts: SystemHealthCountsSchema,
  checks: z.array(ComponentHealthCheckSchema),
  affectedInstruments: z.array(z.string().min(1)),
  summaryNotice: z.string().min(1).nullable(),
});
export type SystemHealthSummary = z.infer<typeof SystemHealthSummarySchema>;

export const AnomalyListFilterSchema = z.object({
  status: AnomalyStatusSchema.optional(),
  category: AnomalyCategorySchema.optional(),
  severity: AnomalySeveritySchema.optional(),
  sourceLayer: AnomalySourceLayerSchema.optional(),
  venue: z.string().min(1).optional(),
  instrumentId: z.string().min(1).optional(),
  code: z.string().min(1).optional(),
  limit: z.number().int().positive().optional(),
});
export type AnomalyListFilter = z.infer<typeof AnomalyListFilterSchema>;

export type SystemHealthEvent =
  | {
      readonly type: "system.anomaly";
      readonly tsUtc: number;
      readonly action: SystemAnomalyAction;
      readonly anomaly: SystemAnomalyRecord;
    }
  | {
      readonly type: "system.health";
      readonly tsUtc: number;
      readonly summary: SystemHealthSummary;
    };

export interface HealthReporter {
  reportAnomaly(input: AnomalyReportInput): void;
  resolveAnomaly(input: AnomalyResolveInput): void;
  recordComponentCheck(check: ComponentHealthCheckInput): void;
}

export interface HealthReader {
  getSummary(): SystemHealthSummary;
  listAnomalies(filter?: AnomalyListFilter): readonly SystemAnomalyRecord[];
  getInstrumentHealth(instrumentId: string): InstrumentHealthStatus;
  subscribe(listener: (event: SystemHealthEvent) => void): () => void;
}

/**
 * Zero-side-effect default HealthReporter used when no SystemHealthMonitor is injected.
 */
export const NOOP_HEALTH_REPORTER: HealthReporter = {
  reportAnomaly() {},
  resolveAnomaly() {},
  recordComponentCheck() {},
};

/**
 * Zero-side-effect default HealthReader returning healthy empty state without wall-clock access.
 */
export const NOOP_HEALTH_READER: HealthReader = {
  getSummary(): SystemHealthSummary {
    return {
      status: "healthy",
      updatedTs: 0,
      counts: {
        activeTotal: 0,
        resolvedTotal: 0,
        bySeverity: { info: 0, warn: 0, error: 0, critical: 0 },
        byCategory: {
          network: 0,
          rate_limit: 0,
          data_freshness: 0,
          data_integrity: 0,
          storage: 0,
          plugin: 0,
          gateway: 0,
        },
      },
      checks: [],
      affectedInstruments: [],
      summaryNotice: null,
    };
  },
  listAnomalies(): readonly SystemAnomalyRecord[] {
    return [];
  },
  getInstrumentHealth(instrumentId: string): InstrumentHealthStatus {
    return {
      instrumentId,
      status: "healthy",
      pauseAlerts: false,
      degradedNotice: null,
      activeAnomalyCount: 0,
      activeAnomalies: [],
    };
  },
  subscribe(): () => void {
    return () => {};
  },
};
