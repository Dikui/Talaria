/**
 * Unit & persistence tests for @talaria/health SystemHealthMonitor and HealthStore.
 * Provenance: Ticket 01, ADR-0010, docs/architecture.md §4.5.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildAnomalyFingerprint, isInstrumentAlertsPaused, type SystemHealthEvent } from "@talaria/types";
import { SystemHealthMonitor } from "../src/index.js";

const tempDirs: string[] = [];
const monitors: SystemHealthMonitor[] = [];

function makeTempDbPath(filename = "health.sqlite"): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-health-test-"));
  tempDirs.push(dir);
  return path.join(dir, filename);
}

function createMonitor(
  opts: ConstructorParameters<typeof SystemHealthMonitor>[0] = {},
): SystemHealthMonitor {
  const m = new SystemHealthMonitor(opts);
  monitors.push(m);
  return m;
}

afterEach(async () => {
  vi.useRealTimers();
  while (monitors.length > 0) {
    const m = monitors.pop();
    if (m) {
      await m.close();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("@talaria/health SystemHealthMonitor", () => {
  it("deduplicates active anomalies by fingerprint, escalates severity, and preserves history on re-open", () => {
    let clock = 1_700_000_000_000;
    const monitor = createMonitor({ now: () => clock });
    const events: SystemHealthEvent[] = [];
    monitor.subscribe((ev) => events.push(ev));

    monitor.reportAnomaly({
      code: "RATE_LIMIT_APPROACHING",
      category: "rate_limit",
      severity: "warn",
      sourceLayer: "data-foundation",
      message: "Weight at 82%",
      venue: "binance",
    });

    clock += 500;
    monitor.reportAnomaly({
      code: "RATE_LIMIT_APPROACHING",
      category: "rate_limit",
      severity: "error",
      sourceLayer: "data-foundation",
      message: "Weight at 98%",
      venue: "binance",
      metadata: { usedWeightPct: 98 },
    });

    clock += 500;
    // Lower severity report while active must NOT downgrade severity
    monitor.reportAnomaly({
      code: "RATE_LIMIT_APPROACHING",
      category: "rate_limit",
      severity: "info",
      sourceLayer: "data-foundation",
      message: "Weight still elevated",
      venue: "binance",
    });

    const active = monitor.listAnomalies({ status: "active" });
    expect(active).toHaveLength(1);
    expect(active[0]?.fingerprint).toBe("RATE_LIMIT_APPROACHING|binance|||");
    expect(active[0]?.occurrenceCount).toBe(3);
    expect(active[0]?.severity).toBe("error");
    expect(active[0]?.firstSeenTs).toBe(1_700_000_000_000);
    expect(active[0]?.lastSeenTs).toBe(1_700_000_001_000);
    expect(active[0]?.metadata).toEqual({ usedWeightPct: 98 });

    // Resolve immediately and re-open -> creates a distinct second record while keeping resolved history
    monitor.resolveAnomaly({
      code: "RATE_LIMIT_APPROACHING",
      venue: "binance",
      immediate: true,
      reason: "weight_dropped",
    });
    expect(monitor.listAnomalies({ status: "active" })).toHaveLength(0);
    expect(monitor.listAnomalies({ status: "resolved" })).toHaveLength(1);

    clock += 1_000;
    monitor.reportAnomaly({
      code: "RATE_LIMIT_APPROACHING",
      category: "rate_limit",
      severity: "warn",
      sourceLayer: "data-foundation",
      message: "Weight at 85%",
      venue: "binance",
    });

    expect(monitor.listAnomalies({ status: "active" })).toHaveLength(1);
    expect(monitor.listAnomalies({ status: "resolved" })).toHaveLength(1);
    expect(monitor.listAnomalies()).toHaveLength(2);
    expect(events.some((e) => e.type === "system.anomaly" && e.action === "opened")).toBe(true);
    expect(events.some((e) => e.type === "system.anomaly" && e.action === "resolved")).toBe(true);
  });

  it("suppresses transient <10s jitter from escalation while activating immediate severe faults and >10s persistent blips", () => {
    let clock = 1_700_000_000_000;
    const monitor = createMonitor({ now: () => clock, jitterSuppressionMs: 10_000 });
    const anomalyEvents: SystemHealthEvent[] = [];
    monitor.subscribe((ev) => {
      if (ev.type === "system.anomaly") {
        anomalyEvents.push(ev);
      }
    });

    // Routine 24h reconnect recovering within 4 seconds
    monitor.reportAnomaly({
      code: "NET_WS_RECONNECT",
      category: "network",
      severity: "warn",
      sourceLayer: "data-foundation",
      message: "Binance 24h WS reconnect",
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      streamKey: "btcusdt@kline_1m",
    });

    clock += 4_000;
    expect(monitor.getSummary().status).toBe("healthy");
    expect(monitor.listAnomalies()).toHaveLength(0);
    expect(monitor.getInstrumentHealth("BINANCE:BTC-USDT-PERP").pauseAlerts).toBe(false);

    monitor.resolveAnomaly({
      code: "NET_WS_RECONNECT",
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      streamKey: "btcusdt@kline_1m",
    });

    clock += 20_000;
    monitor.tick();
    expect(anomalyEvents).toHaveLength(0);
    expect(monitor.listAnomalies()).toHaveLength(0);
    expect(monitor.getSummary().status).toBe("healthy");

    // Transient STREAM_STALE recovering within <10s is suppressed silently; >=10s activates
    monitor.reportAnomaly({
      code: "STREAM_STALE",
      category: "data_freshness",
      severity: "error",
      transient: true,
      suppressTransientMs: 10_000,
      sourceLayer: "data-foundation",
      message: "Kline stream silent while mark price is updating; reconnecting",
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      streamKey: "BINANCE:BTC-USDT-PERP:1h",
    });
    clock += 2_000;
    expect(monitor.listAnomalies({ code: "STREAM_STALE" })).toHaveLength(0);
    expect(monitor.getSummary().status).toBe("healthy");
    expect(monitor.getInstrumentHealth("BINANCE:BTC-USDT-PERP").pauseAlerts).toBe(false);
    monitor.resolveAnomaly({
      code: "STREAM_STALE",
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      streamKey: "BINANCE:BTC-USDT-PERP:1h",
    });
    clock += 15_000;
    monitor.tick();
    expect(monitor.listAnomalies({ code: "STREAM_STALE" })).toHaveLength(0);

    // Transient anomaly persisting >= 10s must escalate to active
    monitor.reportAnomaly({
      code: "NET_WS_RECONNECT",
      category: "network",
      severity: "error",
      sourceLayer: "data-foundation",
      message: "WS reconnect stuck",
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      streamKey: "btcusdt@kline_1m",
    });
    expect(monitor.listAnomalies()).toHaveLength(0);

    clock += 10_000;
    const summaryAfter10s = monitor.getSummary();
    expect(summaryAfter10s.status).toBe("unhealthy");
    expect(summaryAfter10s.counts.activeTotal).toBe(1);
    expect(anomalyEvents).toHaveLength(1);
    expect(anomalyEvents[0]?.type === "system.anomaly" && anomalyEvents[0].action).toBe("opened");

    // Severe immediate faults (418 IP ban / hard data reject) activate at t=0
    monitor.reportAnomaly({
      code: "RATE_LIMIT_IP_BANNED",
      category: "rate_limit",
      severity: "critical",
      sourceLayer: "data-foundation",
      message: "HTTP 418 IP ban",
      venue: "binance",
    });
    monitor.reportAnomaly({
      code: "DATA_BAR_OHLC_INVALID",
      category: "data_integrity",
      severity: "error",
      sourceLayer: "data-foundation",
      message: "high < low",
      venue: "okx",
      instrumentId: "OKX:BTC-USDT-PERP",
    });
    expect(monitor.listAnomalies({ status: "active" })).toHaveLength(3);
  });

  it("pauses every venue only for a severe shared market feed failure and clears the pause on recovery", () => {
    const monitor = createMonitor();
    const report = {
      category: "network", sourceLayer: "data-foundation", severity: "error",
      streamKey: "feed:hub:connection", message: "shared connection", transient: false,
    } as const;
    const checkPause = (expected: boolean) => {
      for (const instrument of ["BINANCE:BTC-USDT-PERP", "OKX:BTC-USDT-PERP"]) {
        expect(monitor.getInstrumentHealth(instrument).pauseAlerts).toBe(expected);
        expect(isInstrumentAlertsPaused(instrument, monitor.listAnomalies())).toBe(expected);
      }
    };
    monitor.reportAnomaly({ ...report, code: "OTHER_NETWORK_ERROR" });
    monitor.reportAnomaly({ ...report, code: "HUB_CONNECTION_LOST", severity: "warn" });
    checkPause(false);
    monitor.reportAnomaly({ ...report, code: "HUB_CONNECTION_LOST" });
    checkPause(true);
    monitor.resolveAnomaly({ code: "HUB_CONNECTION_LOST", immediate: true });
    checkPause(false);
    monitor.reportAnomaly({ ...report, code: "HUB_AUTH_FAILED", severity: "critical" });
    checkPause(true);
    monitor.resolveAnomaly({ code: "HUB_AUTH_FAILED", immediate: true });
    checkPause(false);
  });

  it("aggregates >=2 concurrent venue connectivity failures into a single NET_VENUE_UNREACHABLE anomaly and recovers cleanly", () => {
    let clock = 1_700_000_000_000;
    const monitor = createMonitor({
      now: () => clock,
      autoResolveMs: 30_000,
      venueOutageThreshold: 2,
    });

    monitor.reportAnomaly({
      code: "STREAM_STALE",
      category: "data_freshness",
      severity: "error",
      sourceLayer: "data-foundation",
      message: "Kline stream stale",
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      streamKey: "btcusdt@kline_1m",
    });

    // Only 1 stream failing -> no venue-wide unreachable rollup yet
    expect(
      monitor.listAnomalies({ code: "NET_VENUE_UNREACHABLE", status: "active" }),
    ).toHaveLength(0);

    // 2nd distinct probe/stream fails on same venue -> triggers NET_VENUE_UNREACHABLE
    monitor.recordComponentCheck({
      componentId: "feed:binance:rest",
      sourceLayer: "data-foundation",
      status: "fail",
      venue: "binance",
      message: "REST timeout",
    });

    const venueOutages = monitor.listAnomalies({
      code: "NET_VENUE_UNREACHABLE",
      status: "active",
    });
    expect(venueOutages).toHaveLength(1);
    expect(venueOutages[0]?.venue).toBe("binance");

    // Another instrument on binance inherits pauseAlerts from NET_VENUE_UNREACHABLE
    const ethHealth = monitor.getInstrumentHealth("BINANCE:ETH-USDT-PERP");
    expect(ethHealth.status).toBe("unhealthy");
    expect(ethHealth.pauseAlerts).toBe(true);
    expect(ethHealth.degradedNotice).toContain("NET_VENUE_UNREACHABLE");

    // Instrument on OKX remains unaffected
    expect(monitor.getInstrumentHealth("OKX:BTC-USDT-PERP").status).toBe("healthy");
    expect(monitor.getInstrumentHealth("OKX:BTC-USDT-PERP").pauseAlerts).toBe(false);

    // Recover the component probe -> count drops below 2, enters 30s stable recovery window
    clock += 5_000;
    monitor.recordComponentCheck({
      componentId: "feed:binance:rest",
      sourceLayer: "data-foundation",
      status: "pass",
      venue: "binance",
    });
    expect(
      monitor.listAnomalies({ code: "NET_VENUE_UNREACHABLE", status: "active" }),
    ).toHaveLength(1);

    clock += 30_000;
    expect(
      monitor.listAnomalies({ code: "NET_VENUE_UNREACHABLE", status: "active" }),
    ).toHaveLength(0);
    expect(monitor.getInstrumentHealth("BINANCE:ETH-USDT-PERP").pauseAlerts).toBe(false);
  });

  it("counts a venue outage once across repeated checks, membership changes and a recovery flap", () => {
    let now = 1_700_000_000_000;
    const monitor = createMonitor({ now: () => now, autoResolveMs: 30_000 });
    const check = (componentId: string, status: "fail" | "pass") => {
      now += 100;
      monitor.recordComponentCheck({ componentId, status, venue: "binance", sourceLayer: "data-foundation" });
    };
    const active = () => monitor.listAnomalies({ code: "NET_VENUE_UNREACHABLE", status: "active" });
    check("a", "fail");
    check("b", "fail");
    const opened = active()[0]!;
    check("a", "fail");
    check("rest", "pass");
    expect(active()[0]).toEqual(opened);
    check("c", "fail");
    expect(active()[0]?.metadata?.failureCount).toBe(3);
    check("a", "pass");
    check("b", "pass");
    check("b", "fail");
    now += 31_000;
    expect(active()[0]).toMatchObject({
      anomalyId: opened.anomalyId, occurrenceCount: 1,
      metadata: { affectedStreams: ["component:b", "component:c"] },
    });
    check("b", "pass");
    now += 31_000;
    expect(active()).toHaveLength(0);
    check("b", "fail");
    expect(active()[0]?.anomalyId).not.toBe(opened.anomalyId);
    expect(active()[0]?.occurrenceCount).toBe(1);
  });

  it("does not double-count an anomaly and component check for the same stream or component in NET_VENUE_UNREACHABLE", () => {
    let clock = 1_700_000_000_000;
    const monitor = createMonitor({
      now: () => clock,
      jitterSuppressionMs: 10_000,
      autoResolveMs: 30_000,
      venueOutageThreshold: 2,
    });

    // 1. Single stream with BOTH active NET_WS_RECONNECT anomaly and failing component check sharing streamKey
    monitor.reportAnomaly({
      code: "NET_WS_RECONNECT",
      category: "network",
      severity: "warn",
      transient: true,
      suppressTransientMs: 10_000,
      sourceLayer: "data-foundation",
      message: "connection closed by remote server, closing code 1006",
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      streamKey: "liq:BINANCE:BTC-USDT-PERP",
      metadata: {
        componentId: "stream:liq:BINANCE:BTC-USDT-PERP",
        reconnectAttempt: 2,
      },
    });
    monitor.recordComponentCheck({
      componentId: "stream:liq:BINANCE:BTC-USDT-PERP",
      sourceLayer: "data-foundation",
      status: "fail",
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      streamKey: "liq:BINANCE:BTC-USDT-PERP",
      message: "connection closed by remote server, closing code 1006",
    });

    clock += 10_000;
    expect(
      monitor.listAnomalies({ code: "NET_WS_RECONNECT", status: "active" }),
    ).toHaveLength(1);
    expect(
      monitor.listAnomalies({ code: "NET_VENUE_UNREACHABLE", status: "active" }),
    ).toHaveLength(0);

    // Recover stream and verify single non-stream component deduplication by componentId
    monitor.resolveAnomaly({
      code: "NET_WS_RECONNECT",
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      streamKey: "liq:BINANCE:BTC-USDT-PERP",
      immediate: true,
    });
    monitor.recordComponentCheck({
      componentId: "stream:liq:BINANCE:BTC-USDT-PERP",
      sourceLayer: "data-foundation",
      status: "pass",
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      streamKey: "liq:BINANCE:BTC-USDT-PERP",
    });

    // 2. Single non-stream component with BOTH active network anomaly (metadata.componentId) and failing check
    monitor.reportAnomaly({
      code: "NET_STREAM_OFFLINE",
      category: "network",
      severity: "error",
      transient: false,
      sourceLayer: "data-foundation",
      message: "REST endpoint down",
      venue: "binance",
      metadata: { componentId: "feed:binance:rest" },
    });
    monitor.recordComponentCheck({
      componentId: "feed:binance:rest",
      sourceLayer: "data-foundation",
      status: "fail",
      venue: "binance",
      message: "REST endpoint down",
    });
    expect(
      monitor.listAnomalies({ code: "NET_VENUE_UNREACHABLE", status: "active" }),
    ).toHaveLength(0);

    // 3. Adding a second distinct failing stream on binance triggers NET_VENUE_UNREACHABLE with failureCount=2
    monitor.recordComponentCheck({
      componentId: "stream:BINANCE:BTC-USDT-PERP:1h",
      sourceLayer: "data-foundation",
      status: "fail",
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      streamKey: "BINANCE:BTC-USDT-PERP:1h",
      message: "Reconnecting",
    });
    const outages = monitor.listAnomalies({
      code: "NET_VENUE_UNREACHABLE",
      status: "active",
    });
    expect(outages).toHaveLength(1);
    expect(outages[0]?.metadata).toMatchObject({
      failureCount: 2,
      affectedStreams: ["component:feed:binance:rest", "stream:BINANCE:BTC-USDT-PERP:1h"],
    });
  });

  it("enforces 30s continuous stable-window auto-resolve and resets window on recurrence", () => {
    let clock = 1_700_000_000_000;
    const monitor = createMonitor({ now: () => clock, autoResolveMs: 30_000 });

    monitor.reportAnomaly({
      code: "STREAM_STALE",
      category: "data_freshness",
      severity: "error",
      sourceLayer: "data-foundation",
      message: "Mark price stalled",
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      streamKey: "btcusdt@markPrice",
    });

    // Signal recovery at t=5s
    clock += 5_000;
    monitor.resolveAnomaly({
      code: "STREAM_STALE",
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      streamKey: "btcusdt@markPrice",
    });

    // Still active at +20s (< 30s)
    clock += 20_000;
    expect(monitor.listAnomalies({ status: "active" })).toHaveLength(1);

    // Recurrence at +20s breaks stable window!
    monitor.reportAnomaly({
      code: "STREAM_STALE",
      category: "data_freshness",
      severity: "error",
      sourceLayer: "data-foundation",
      message: "Mark price stalled again",
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      streamKey: "btcusdt@markPrice",
    });

    // Advance 25s -> still active because stable window was cancelled
    clock += 25_000;
    expect(monitor.listAnomalies({ status: "active" })).toHaveLength(1);

    // Re-signal recovery and wait full 30s continuously
    monitor.resolveAnomaly({
      code: "STREAM_STALE",
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      streamKey: "btcusdt@markPrice",
    });
    clock += 29_999;
    expect(monitor.listAnomalies({ status: "active" })).toHaveLength(1);

    clock += 1;
    expect(monitor.listAnomalies({ status: "active" })).toHaveLength(0);
    const resolved = monitor.listAnomalies({ status: "resolved" });
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.resolvedTs).toBe(clock);
  });

  it("evaluates getInstrumentHealth pauseAlerts strictly for severe freshness/connectivity/hard-integrity anomalies", () => {
    let clock = 1_700_000_000_000;
    const monitor = createMonitor({ now: () => clock });

    // Warn-level rate limit approaching -> degraded, pauseAlerts: false
    monitor.reportAnomaly({
      code: "RATE_LIMIT_APPROACHING",
      category: "rate_limit",
      severity: "warn",
      sourceLayer: "data-foundation",
      message: "Binance weight at 82%",
      venue: "binance",
    });
    const warnStatus = monitor.getInstrumentHealth("BINANCE:BTC-USDT-PERP");
    expect(warnStatus.status).toBe("degraded");
    expect(warnStatus.pauseAlerts).toBe(false);
    expect(warnStatus.degradedNotice).toContain("RATE_LIMIT_APPROACHING");

    // Soft data integrity warn -> pauseAlerts: false
    monitor.reportAnomaly({
      code: "DATA_PRICE_SPIKE_UNCONFIRMED",
      category: "data_integrity",
      severity: "warn",
      sourceLayer: "data-foundation",
      message: "Unconfirmed spike vs mark_price",
      venue: "okx",
      instrumentId: "OKX:ETH-USDT-PERP",
    });
    expect(monitor.getInstrumentHealth("OKX:ETH-USDT-PERP").pauseAlerts).toBe(false);

    // Plugin error -> unhealthy, but NOT connectivity/freshness/hard-integrity -> pauseAlerts: false
    monitor.reportAnomaly({
      code: "PLUGIN_COMPUTE_ERROR",
      category: "plugin",
      severity: "error",
      sourceLayer: "core",
      message: "Plugin threw TypeError",
      instrumentId: "OKX:ETH-USDT-PERP",
      pluginId: "fvg",
    });
    const pluginErrStatus = monitor.getInstrumentHealth("OKX:ETH-USDT-PERP");
    expect(pluginErrStatus.status).toBe("unhealthy");
    expect(pluginErrStatus.pauseAlerts).toBe(false);
    expect(pluginErrStatus.activeAnomalyCount).toBe(2);

    // Hard data integrity error -> pauseAlerts: true
    monitor.reportAnomaly({
      code: "DATA_BAR_OHLC_INVALID",
      category: "data_integrity",
      severity: "error",
      sourceLayer: "data-foundation",
      message: "high < low",
      venue: "okx",
      instrumentId: "OKX:ETH-USDT-PERP",
    });
    expect(monitor.getInstrumentHealth("OKX:ETH-USDT-PERP").pauseAlerts).toBe(true);
  });

  it("throttles burst subscriber broadcasts and supports fake-timer promotion/auto-resolve", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(1_700_000_000_000));

    const monitor = createMonitor({
      jitterSuppressionMs: 10_000,
      autoResolveMs: 30_000,
      broadcastThrottleMs: 250,
    });

    const events: SystemHealthEvent[] = [];
    monitor.subscribe((ev) => events.push(ev));

    // Burst 100 updates for same active anomaly at t=0
    for (let i = 0; i < 100; i += 1) {
      monitor.reportAnomaly({
        code: "STREAM_STALE",
        category: "data_freshness",
        severity: "error",
        sourceLayer: "data-foundation",
        message: `Stale #${i}`,
        venue: "binance",
        instrumentId: "BINANCE:BTC-USDT-PERP",
      });
    }

    const updatedCount = events.filter(
      (e) => e.type === "system.anomaly" && e.action === "updated",
    ).length;
    expect(updatedCount).toBe(0);

    // Transient blip promoted by timer after 10s
    monitor.reportAnomaly({
      code: "NET_WS_BLIP",
      category: "network",
      severity: "warn",
      sourceLayer: "data-foundation",
      message: "Brief WS blip",
      venue: "okx",
    });
    expect(monitor.listAnomalies({ code: "NET_WS_BLIP" })).toHaveLength(0);

    vi.advanceTimersByTime(10_000);
    expect(monitor.listAnomalies({ code: "NET_WS_BLIP", status: "active" })).toHaveLength(1);
  });

  it("persists asynchronously to WAL health.sqlite, restores across restarts, and prunes by 7d retention and maxRows", async () => {
    let clock = 1_700_000_000_000;
    const dbPath = makeTempDbPath();

    const m1 = createMonitor({
      dbPath,
      now: () => clock,
      maxRows: 4,
      retentionMs: 7 * 24 * 60 * 60 * 1000,
    });
    expect(m1.journalMode).toBe("wal");

    // Hot-path reportAnomaly returns immediately without writing SQLite synchronously
    m1.reportAnomaly({
      code: "DATA_FUTURE_EVENT_TS",
      category: "data_integrity",
      severity: "error",
      sourceLayer: "data-foundation",
      message: "Future timestamp",
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
    });
    const inspectBeforeFlush = new DatabaseSync(dbPath, { readOnly: true });
    const countBeforeFlush = inspectBeforeFlush
      .prepare("SELECT COUNT(*) AS cnt FROM system_anomalies")
      .get() as { cnt: number };
    inspectBeforeFlush.close();
    expect(countBeforeFlush.cnt).toBe(0);

    // Let setImmediate / flush persist asynchronously
    await m1.flush();

    // Add an old resolved record (> 7 days before final clock) + 5 more records to test age & maxRows pruning
    m1.reportAnomaly({
      code: "OLD_ANOMALY",
      category: "storage",
      severity: "error",
      sourceLayer: "data-foundation",
      message: "Old fault",
      suppressTransientMs: 0,
    });
    m1.resolveAnomaly({ code: "OLD_ANOMALY", immediate: true });
    await m1.flush();

    // Advance 8 days -> OLD_ANOMALY is now older than 7 days
    clock += 8 * 24 * 60 * 60 * 1000;

    for (let i = 1; i <= 5; i += 1) {
      clock += 1_000;
      m1.reportAnomaly({
        code: `STORAGE_ERR_${i}`,
        category: "storage",
        severity: "error",
        sourceLayer: "data-foundation",
        message: `Disk err ${i}`,
      });
      if (i <= 3) {
        m1.resolveAnomaly({ code: `STORAGE_ERR_${i}`, immediate: true });
      }
    }
    await m1.close();

    // Re-open in a fresh SystemHealthMonitor instance (simulating daemon restart):
    // active faults from prior process are archived as resolved (`process_restarted`)
    const m2 = createMonitor({
      dbPath,
      now: () => clock,
      maxRows: 4,
      retentionMs: 7 * 24 * 60 * 60 * 1000,
    });

    expect(m2.getSummary().status).toBe("healthy");
    expect(m2.getSummary().counts.activeTotal).toBe(0);
    expect(m2.listAnomalies({ status: "active" })).toHaveLength(0);

    const restored = m2.listAnomalies();
    expect(restored.length).toBeLessThanOrEqual(4);
    expect(restored.some((r) => r.code === "OLD_ANOMALY")).toBe(false);
    expect(
      restored.some(
        (r) =>
          r.code === "STORAGE_ERR_5" &&
          r.status === "resolved" &&
          r.resolutionReason === "process_restarted",
      ),
    ).toBe(true);
    expect(restored.some((r) => r.code === "STORAGE_ERR_3" && r.status === "resolved")).toBe(true);
  });

  it("never throws on malformed hot-path calls or throwing subscribers", () => {
    const monitor = createMonitor();
    monitor.subscribe(() => {
      throw new Error("subscriber boom");
    });

    expect(() =>
      monitor.reportAnomaly({
        code: "",
        category: "network",
        severity: "error",
        sourceLayer: "data-foundation",
        message: "invalid",
      }),
    ).not.toThrow();

    expect(() =>
      monitor.reportAnomaly({
        code: "PLUGIN_COMPUTE_ERROR",
        category: "plugin",
        severity: "error",
        sourceLayer: "core",
        message: "Plugin crashed",
        pluginId: "orderflow",
        fingerprint: buildAnomalyFingerprint({ code: "PLUGIN_COMPUTE_ERROR", pluginId: "orderflow" }),
      }),
    ).not.toThrow();

    expect(() => monitor.getInstrumentHealth("")).not.toThrow();
    expect(monitor.getInstrumentHealth("").status).toBe("healthy");
  });

  it("does not auto-resolve active data_integrity anomalies when stream liveness passes on the same streamKey", () => {
    let clock = 1_700_000_000_000;
    const monitor = createMonitor({
      now: () => clock,
      jitterSuppressionMs: 0,
      autoResolveMs: 30_000,
    });

    const streamKey = "BINANCE:BTC-USDT-PERP:30m";
    monitor.reportAnomaly({
      code: "DATA_GAP_OR_DEGRADED",
      category: "data_integrity",
      severity: "warn",
      sourceLayer: "data-foundation",
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      streamKey,
      message: "1 unhealed gap window(s) detected in BINANCE:BTC-USDT-PERP (30m)",
      metadata: { timeframe: "30m", source: "gap", unhealedGapCount: 1 },
    });
    monitor.reportAnomaly({
      code: "STREAM_STALE",
      category: "data_freshness",
      severity: "error",
      sourceLayer: "data-foundation",
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      streamKey,
      message: "No kline ticks received for prolonged period; reconnecting",
      metadata: { componentId: `stream:${streamKey}`, kind: "bars", timeframe: "30m" },
    });

    clock += 1_000;
    monitor.recordComponentCheck({
      componentId: `stream:${streamKey}`,
      sourceLayer: "data-foundation",
      status: "pass",
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      streamKey,
      checkedTs: clock,
    });

    // After autoResolveMs, stream liveness resolves STREAM_STALE, but DATA_GAP_OR_DEGRADED must remain active
    clock += 35_000;
    expect(
      monitor.listAnomalies({ code: "STREAM_STALE", status: "active" }),
    ).toHaveLength(0);
    expect(
      monitor.listAnomalies({ code: "STREAM_STALE", status: "resolved" })[0]?.resolutionReason,
    ).toBe("component_healthy");
    const activeGaps = monitor.listAnomalies({
      code: "DATA_GAP_OR_DEGRADED",
      status: "active",
    });
    expect(activeGaps).toHaveLength(1);
    expect(activeGaps[0]?.streamKey).toBe(streamKey);

    // Explicit gap healing still resolves DATA_GAP_OR_DEGRADED cleanly
    monitor.resolveAnomaly({
      code: "DATA_GAP_OR_DEGRADED",
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      streamKey,
      ts: clock,
      reason: "gaps_healed",
    });
    clock += 30_000;
    expect(
      monitor.listAnomalies({ code: "DATA_GAP_OR_DEGRADED", status: "active" }),
    ).toHaveLength(0);
    expect(
      monitor.listAnomalies({ code: "DATA_GAP_OR_DEGRADED", status: "resolved" })[0]?.resolutionReason,
    ).toBe("gaps_healed");
  });

  it("activates EXCHANGE_GEO_BLOCKED and EXCHANGE_ACCESS_FORBIDDEN immediately without transient suppression", () => {
    const clock = 1_700_000_000_000;
    const monitor = createMonitor({ now: () => clock, jitterSuppressionMs: 10_000 });

    monitor.reportAnomaly({
      code: "EXCHANGE_GEO_BLOCKED",
      category: "network",
      severity: "error",
      sourceLayer: "data-foundation",
      message: "Binance FAPI geo-blocked (HTTP 451)",
      venue: "binance",
    });
    monitor.reportAnomaly({
      code: "EXCHANGE_ACCESS_FORBIDDEN",
      category: "network",
      severity: "error",
      sourceLayer: "data-foundation",
      message: "OKX access forbidden (HTTP 403)",
      venue: "okx",
    });

    const activeCodes = monitor.listAnomalies({ status: "active" }).map((a) => a.code).sort();
    expect(activeCodes).toEqual(["EXCHANGE_ACCESS_FORBIDDEN", "EXCHANGE_GEO_BLOCKED"]);
  });

  it("keeps advisory warn anomalies and checks visible without degrading summary or instrument health", () => {
    let clock = 1_700_000_000_000;
    const monitor = createMonitor({ now: () => clock, jitterSuppressionMs: 0 });

    monitor.reportAnomaly({
      code: "RATE_LIMIT_APPROACHING",
      category: "rate_limit",
      severity: "warn",
      sourceLayer: "data-foundation",
      message: "Unexpected external weight (12%)",
      venue: "binance",
      streamKey: "binance:fapi",
      metadata: { advisory: true, suspectedNonExclusive: true },
    });
    monitor.recordComponentCheck({
      componentId: "feed:binance:deriv_poll:BINANCE:BTC-USDT-PERP",
      sourceLayer: "data-foundation",
      status: "warn",
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      checkedTs: clock,
      message: "OI poll failed",
      details: { advisory: true, auxiliaryDerivativePoll: true },
    });

    expect(monitor.listAnomalies({ status: "active" })).toHaveLength(1);
    const summary1 = monitor.getSummary();
    expect(summary1.status).toBe("healthy");
    expect(summary1.summaryNotice).toBeNull();
    expect(summary1.affectedInstruments).toEqual([]);
    expect(summary1.checks.some((c) => c.status === "warn")).toBe(true);

    const inst1 = monitor.getInstrumentHealth("BINANCE:BTC-USDT-PERP");
    expect(inst1.status).toBe("healthy");
    expect(inst1.degradedNotice).toBeNull();
    expect(inst1.activeAnomalyCount).toBe(1);
    expect(inst1.activeAnomalies).toHaveLength(1);

    // Updating the anomaly to advisory: false must immediately degrade summary and instrument health
    clock += 1_000;
    monitor.reportAnomaly({
      code: "RATE_LIMIT_APPROACHING",
      category: "rate_limit",
      severity: "warn",
      sourceLayer: "data-foundation",
      message: "High watermark weight (65%)",
      venue: "binance",
      streamKey: "binance:fapi",
      metadata: { advisory: false, usedPct: 65 },
    });

    const summary2 = monitor.getSummary();
    expect(summary2.status).toBe("degraded");
    expect(summary2.summaryNotice).toContain("RATE_LIMIT_APPROACHING");
    const inst2 = monitor.getInstrumentHealth("BINANCE:BTC-USDT-PERP");
    expect(inst2.status).toBe("degraded");
    expect(inst2.degradedNotice).toContain("RATE_LIMIT_APPROACHING");

    // Flipping back to advisory: true restores healthy immediately
    clock += 1_000;
    monitor.reportAnomaly({
      code: "RATE_LIMIT_APPROACHING",
      category: "rate_limit",
      severity: "warn",
      sourceLayer: "data-foundation",
      message: "Back to canary only (15%)",
      venue: "binance",
      streamKey: "binance:fapi",
      metadata: { advisory: true, usedPct: 15 },
    });
    expect(monitor.getSummary().status).toBe("healthy");
    expect(monitor.getInstrumentHealth("BINANCE:BTC-USDT-PERP").status).toBe("healthy");
  });
});
