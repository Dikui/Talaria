/**
 * Contract tests for L0 System Health Monitor & Anomaly schemas and NOOP defaults.
 * Provenance: Ticket 01, ADR-0010, docs/architecture.md §4.5.
 */
import { describe, expect, it } from "vitest";
import {
  ANOMALY_CATEGORIES,
  ANOMALY_SEVERITIES,
  ANOMALY_SOURCE_LAYERS,
  ANOMALY_STATUSES,
  AnomalyListFilterSchema,
  AnomalyReportInputSchema,
  AnomalyResolveInputSchema,
  buildAnomalyFingerprint,
  ComponentHealthCheckSchema,
  HEALTH_STATES,
  InstrumentHealthStatusSchema,
  NOOP_HEALTH_READER,
  NOOP_HEALTH_REPORTER,
  SystemAnomalyRecordSchema,
  SystemHealthSummarySchema,
  type CoreEvent,
  type HealthReader,
  type HealthReporter,
} from "../src/index.js";

describe("@talaria/types health contracts", () => {
  it("exposes exhaustive health enums and canonical fingerprint builder", () => {
    expect(ANOMALY_CATEGORIES).toEqual([
      "network",
      "rate_limit",
      "data_freshness",
      "data_integrity",
      "storage",
      "plugin",
      "gateway",
    ]);
    expect(ANOMALY_SEVERITIES).toEqual(["info", "warn", "error", "critical"]);
    expect(ANOMALY_STATUSES).toEqual(["active", "resolved"]);
    expect(HEALTH_STATES).toEqual(["healthy", "degraded", "unhealthy"]);
    expect(ANOMALY_SOURCE_LAYERS).toEqual([
      "data-foundation",
      "core",
      "gateway",
      "research",
      "desktop",
    ]);

    expect(
      buildAnomalyFingerprint({
        code: "STREAM_STALE",
        venue: "binance",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        streamKey: "btcusdt@markPrice",
      }),
    ).toBe("STREAM_STALE|binance|BINANCE:BTC-USDT-PERP|btcusdt@markPrice|");
  });

  it("validates SystemAnomalyRecord, ComponentHealthCheck, InstrumentHealthStatus, and SystemHealthSummary", () => {
    const reportInput = AnomalyReportInputSchema.parse({
      code: "DATA_BAR_OHLC_INVALID",
      category: "data_integrity",
      severity: "error",
      sourceLayer: "data-foundation",
      message: "Bar high < open",
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      metadata: { barTs: 1_700_000_000_000 },
    });
    expect(reportInput.code).toBe("DATA_BAR_OHLC_INVALID");

    const resolveInput = AnomalyResolveInputSchema.parse({
      code: "DATA_BAR_OHLC_INVALID",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      immediate: true,
      reason: "5 consecutive valid bars",
    });
    expect(resolveInput.immediate).toBe(true);

    const anomaly = SystemAnomalyRecordSchema.parse({
      anomalyId: "anom-1-1700000000000",
      fingerprint: "DATA_BAR_OHLC_INVALID|binance|BINANCE:BTC-USDT-PERP||",
      code: "DATA_BAR_OHLC_INVALID",
      category: "data_integrity",
      severity: "error",
      status: "active",
      sourceLayer: "data-foundation",
      message: "Bar high < open",
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      occurrenceCount: 1,
      firstSeenTs: 1_700_000_000_000,
      lastSeenTs: 1_700_000_000_000,
    });

    const check = ComponentHealthCheckSchema.parse({
      componentId: "feed:binance:btcusdt",
      sourceLayer: "data-foundation",
      status: "fail",
      checkedTs: 1_700_000_000_000,
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
    });

    const instHealth = InstrumentHealthStatusSchema.parse({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      status: "unhealthy",
      pauseAlerts: true,
      degradedNotice: "[ERROR] DATA_BAR_OHLC_INVALID: Bar high < open",
      activeAnomalyCount: 1,
      activeAnomalies: [anomaly],
    });
    expect(instHealth.pauseAlerts).toBe(true);

    const summary = SystemHealthSummarySchema.parse({
      status: "unhealthy",
      updatedTs: 1_700_000_000_000,
      counts: {
        activeTotal: 1,
        resolvedTotal: 0,
        bySeverity: { info: 0, warn: 0, error: 1, critical: 0 },
        byCategory: {
          network: 0,
          rate_limit: 0,
          data_freshness: 0,
          data_integrity: 1,
          storage: 0,
          plugin: 0,
          gateway: 0,
        },
      },
      checks: [check],
      affectedInstruments: ["BINANCE:BTC-USDT-PERP"],
      summaryNotice: "[ERROR] DATA_BAR_OHLC_INVALID: Bar high < open",
    });
    expect(summary.counts.activeTotal).toBe(1);

    const filter = AnomalyListFilterSchema.parse({
      status: "active",
      category: "data_integrity",
      limit: 50,
    });
    expect(filter.limit).toBe(50);

    const events: CoreEvent[] = [
      {
        type: "system.anomaly",
        tsUtc: 1_700_000_000_000,
        action: "opened",
        anomaly,
      },
      {
        type: "system.health",
        tsUtc: 1_700_000_000_000,
        summary,
      },
    ];
    expect(events).toHaveLength(2);
  });

  it("provides zero-side-effect NOOP_HEALTH_REPORTER and NOOP_HEALTH_READER defaults", () => {
    const reporter: HealthReporter = NOOP_HEALTH_REPORTER;
    const reader: HealthReader = NOOP_HEALTH_READER;

    reporter.reportAnomaly({
      code: "STREAM_STALE",
      category: "data_freshness",
      severity: "error",
      sourceLayer: "data-foundation",
      message: "stale",
    });
    reporter.recordComponentCheck({
      componentId: "feed:test",
      sourceLayer: "data-foundation",
      status: "fail",
    });
    reporter.resolveAnomaly({ code: "STREAM_STALE", immediate: true });

    const summary = reader.getSummary();
    expect(summary.status).toBe("healthy");
    expect(summary.updatedTs).toBe(0);
    expect(summary.counts.activeTotal).toBe(0);
    expect(reader.listAnomalies()).toEqual([]);

    const inst = reader.getInstrumentHealth("BINANCE:BTC-USDT-PERP");
    expect(inst).toEqual({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      status: "healthy",
      pauseAlerts: false,
      degradedNotice: null,
      activeAnomalyCount: 0,
      activeAnomalies: [],
    });

    const unsub = reader.subscribe(() => {});
    expect(typeof unsub).toBe("function");
    unsub();
  });
});
