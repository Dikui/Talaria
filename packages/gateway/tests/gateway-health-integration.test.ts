/**
 * Contract & integration tests for Ticket 05 in @talaria/gateway:
 * - GET /health compatibility invariant (always HTTP 200 + ok:true while alive, plus tri-state status/counts/checks)
 * - GET /api/system/health & GET /api/system/anomalies (authz, AuditRecord, filters)
 * - WakeupHub consecutive Webhook failure reporting (>= 3 -> GATEWAY_WEBHOOK_FAILED, resolves on DELIVERED)
 * - MCP resource talaria://system/health, tool get_system_health, subscribe notifications
 * - External Agent dataHealthNotice on market/context/screener responses (omitted completely when healthy)
 *
 * Scale: medium | Kind: spec
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ResourceUpdatedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertDecimalStr,
  buildAnomalyFingerprint,
  type AnomalyListFilter,
  type AnomalyReportInput,
  type AnomalyResolveInput,
  type BarRecord,
  type ComponentHealthCheck,
  type ComponentHealthCheckInput,
  type HealthReader,
  type HealthReporter,
  type HealthState,
  type InstrumentHealthStatus,
  type SystemAnomalyRecord,
  type SystemHealthEvent,
  type SystemHealthSummary,
} from "@talaria/types";
import { FixtureMarketFeed, TalariaDataFoundation } from "@talaria/data-foundation";
import { DeterministicCore } from "@talaria/core";
import { PermissionGateway } from "../src/permission-gateway.js";
import { GatewayServer } from "../src/http-server.js";
import { createMcpServer } from "../src/mcp-server.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-gw-health-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

/**
 * Lightweight in-memory HealthReporter & HealthReader test double implementing
 * @talaria/types contracts (keeps @talaria/gateway decoupled from @talaria/health).
 */
function createTestHealthHub(now: () => number): HealthReporter & HealthReader {
  let seq = 0;
  const active = new Map<string, SystemAnomalyRecord>();
  const resolved: SystemAnomalyRecord[] = [];
  const checks = new Map<string, ComponentHealthCheck>();
  const listeners = new Set<(event: SystemHealthEvent) => void>();

  const buildSummary = (): SystemHealthSummary => {
    const bySeverity = { info: 0, warn: 0, error: 0, critical: 0 };
    const byCategory = {
      network: 0,
      rate_limit: 0,
      data_freshness: 0,
      data_integrity: 0,
      storage: 0,
      plugin: 0,
      gateway: 0,
    };
    const affected = new Set<string>();
    let hasSevere = false;
    let hasWarn = false;
    for (const rec of active.values()) {
      bySeverity[rec.severity] += 1;
      byCategory[rec.category] += 1;
      if (rec.instrumentId) affected.add(rec.instrumentId);
      if (rec.severity === "error" || rec.severity === "critical") hasSevere = true;
      else if (rec.severity === "warn") hasWarn = true;
    }
    const status: HealthState = hasSevere ? "unhealthy" : hasWarn ? "degraded" : "healthy";
    return {
      status,
      updatedTs: now(),
      counts: {
        activeTotal: active.size,
        resolvedTotal: resolved.length,
        bySeverity,
        byCategory,
      },
      checks: Array.from(checks.values()),
      affectedInstruments: Array.from(affected),
      summaryNotice: active.size > 0 ? Array.from(active.values())[0]!.message : null,
    };
  };

  const emitHealth = () => {
    const summary = buildSummary();
    for (const l of listeners) {
      l({ type: "system.health", tsUtc: summary.updatedTs, summary });
    }
  };

  return {
    reportAnomaly(input: AnomalyReportInput) {
      const ts = input.ts ?? now();
      const fp =
        input.fingerprint ??
        buildAnomalyFingerprint({
          code: input.code,
          venue: input.venue,
          instrumentId: input.instrumentId,
          streamKey: input.streamKey,
          pluginId: input.pluginId,
        });
      const existing = active.get(fp);
      let rec: SystemAnomalyRecord;
      if (existing) {
        rec = {
          ...existing,
          severity: input.severity,
          message: input.message,
          occurrenceCount: existing.occurrenceCount + 1,
          lastSeenTs: ts,
        };
      } else {
        seq += 1;
        rec = {
          anomalyId: `test-anom-${seq}`,
          fingerprint: fp,
          code: input.code,
          category: input.category,
          severity: input.severity,
          status: "active",
          sourceLayer: input.sourceLayer,
          message: input.message,
          ...(input.venue ? { venue: input.venue } : {}),
          ...(input.instrumentId ? { instrumentId: input.instrumentId } : {}),
          ...(input.streamKey ? { streamKey: input.streamKey } : {}),
          ...(input.pluginId ? { pluginId: input.pluginId } : {}),
          occurrenceCount: 1,
          firstSeenTs: ts,
          lastSeenTs: ts,
        };
      }
      active.set(fp, rec);
      for (const l of listeners) {
        l({ type: "system.anomaly", tsUtc: ts, action: existing ? "updated" : "opened", anomaly: rec });
      }
      emitHealth();
    },
    resolveAnomaly(input: AnomalyResolveInput) {
      const ts = input.ts ?? now();
      const fp =
        input.fingerprint ??
        (input.code
          ? buildAnomalyFingerprint({
              code: input.code,
              venue: input.venue,
              instrumentId: input.instrumentId,
              streamKey: input.streamKey,
              pluginId: input.pluginId,
            })
          : undefined);
      const targets: SystemAnomalyRecord[] = [];
      if (fp && active.has(fp)) {
        targets.push(active.get(fp)!);
      } else {
        for (const rec of active.values()) {
          if (
            (!input.code || rec.code === input.code) &&
            (!input.instrumentId || rec.instrumentId === input.instrumentId) &&
            (!input.streamKey || rec.streamKey === input.streamKey)
          ) {
            targets.push(rec);
          }
        }
      }
      for (const rec of targets) {
        active.delete(rec.fingerprint);
        const closed: SystemAnomalyRecord = {
          ...rec,
          status: "resolved",
          resolvedTs: ts,
          resolutionReason: input.reason ?? "resolved",
        };
        resolved.push(closed);
        for (const l of listeners) {
          l({ type: "system.anomaly", tsUtc: ts, action: "resolved", anomaly: closed });
        }
      }
      if (targets.length > 0) {
        emitHealth();
      }
    },
    recordComponentCheck(check: ComponentHealthCheckInput) {
      checks.set(check.componentId, {
        ...check,
        checkedTs: check.checkedTs ?? now(),
      });
    },
    getSummary: buildSummary,
    listAnomalies(filter?: AnomalyListFilter) {
      const all = [
        ...(filter?.status === "resolved" ? [] : Array.from(active.values())),
        ...(filter?.status === "active" ? [] : resolved),
      ].filter((r) => {
        if (filter?.category && r.category !== filter.category) return false;
        if (filter?.severity && r.severity !== filter.severity) return false;
        if (filter?.sourceLayer && r.sourceLayer !== filter.sourceLayer) return false;
        if (filter?.venue && r.venue !== filter.venue) return false;
        if (filter?.instrumentId && r.instrumentId !== filter.instrumentId) return false;
        if (filter?.code && r.code !== filter.code) return false;
        return true;
      });
      all.sort((a, b) => b.lastSeenTs - a.lastSeenTs);
      return filter?.limit ? all.slice(0, filter.limit) : all;
    },
    getInstrumentHealth(instrumentId: string): InstrumentHealthStatus {
      const matching = Array.from(active.values()).filter((r) => r.instrumentId === instrumentId);
      if (matching.length === 0) {
        return {
          instrumentId,
          status: "healthy",
          pauseAlerts: false,
          degradedNotice: null,
          activeAnomalyCount: 0,
          activeAnomalies: [],
        };
      }
      const hasSevere = matching.some((r) => r.severity === "error" || r.severity === "critical");
      return {
        instrumentId,
        status: hasSevere ? "unhealthy" : "degraded",
        pauseAlerts: hasSevere,
        degradedNotice: `[${matching[0]!.severity.toUpperCase()}] ${matching[0]!.code}: ${matching[0]!.message}`,
        activeAnomalyCount: matching.length,
        activeAnomalies: matching,
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

function makeBar(instrumentId: string, tsEvent: number, close: string): BarRecord {
  return {
    instrumentId,
    timeframe: "1m",
    tsEvent,
    tsAvailable: tsEvent + 60_000,
    open: assertDecimalStr(close),
    high: assertDecimalStr(close),
    low: assertDecimalStr(close),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("10.000"),
    isClosed: true,
  };
}

async function setupGatewayHealthEnv(options: { readonly webhookFetch?: typeof fetch } = {}) {
  const dir = makeTempDir();
  const baseTs = 1_700_000_000_000;
  let clock = baseTs + 300_000;
  const now = () => {
    clock += 1_000;
    return clock;
  };
  const healthHub = createTestHealthHub(now);
  const feed = new FixtureMarketFeed({
    bars: [
      makeBar("BTC-USDT-PERP", baseTs, "50000.0"),
      makeBar("BTC-USDT-PERP", baseTs + 60_000, "50100.0"),
      makeBar("BINANCE:ETH-USDT-PERP", baseTs, "3000.0"),
      makeBar("BINANCE:ETH-USDT-PERP", baseTs + 60_000, "3020.0"),
    ],
  });
  const dataFoundation = new TalariaDataFoundation({ dataDir: dir, feed, health: healthHub, now });
  await dataFoundation.backfill({ instrumentId: "BTC-USDT-PERP", timeframe: "1m" });
  await dataFoundation.backfill({ instrumentId: "BINANCE:ETH-USDT-PERP", timeframe: "1m" });

  const core = new DeterministicCore({
    dataFoundation,
    pluginsDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../plugins"),
    userPluginsDir: path.join(dir, "user-plugins"),
    dbPath: path.join(dir, "core_state.sqlite"),
    healthReporter: healthHub,
    healthReader: healthHub,
    now,
  });
  await core.initialize();

  const gateway = new PermissionGateway({
    dataFoundation,
    core,
    dbPath: path.join(dir, "gateway.sqlite"),
    healthReporter: healthHub,
    healthReader: healthHub,
    webhookFetch: options.webhookFetch,
    now,
  });
  const server = new GatewayServer({ gateway, dataDir: dir, port: 0, mode: "demo", now });
  const descriptor = await server.start();

  cleanups.push(async () => {
    await server.stop();
    await gateway.dispose();
    core.close();
    await dataFoundation.close();
  });

  return { dir, baseTs, healthHub, dataFoundation, core, gateway, server, descriptor };
}

function parseToolJson<T>(res: Awaited<ReturnType<Client["callTool"]>>): T {
  const content = res.content as Array<{ type: string; text: string }>;
  return JSON.parse(content[0]!.text) as T;
}

describe("Gateway Health Integration (Ticket 05)", () => {
  it("keeps GET /health HTTP 200 + ok:true while unhealthy and enforces authz/filters/audit on /api/system/health & /api/system/anomalies", async () => {
    const { healthHub, gateway, descriptor } = await setupGatewayHealthEnv();

    // Unauthenticated /api/system/health -> 401 + DENY audit
    const unauthRes = await fetch(`${descriptor.baseUrl}/api/system/health`);
    expect(unauthRes.status).toBe(401);

    // Initially healthy
    const healthyProbe = await fetch(`${descriptor.baseUrl}/health`);
    expect(healthyProbe.status).toBe(200);
    expect(await healthyProbe.json()).toMatchObject({
      ok: true,
      status: "healthy",
      counts: { activeTotal: 0 },
    });

    // Report anomalies across categories/instruments
    healthHub.reportAnomaly({
      code: "STREAM_STALE",
      category: "data_freshness",
      severity: "error",
      sourceLayer: "data-foundation",
      venue: "binance",
      instrumentId: "BTC-USDT-PERP",
      streamKey: "BTC-USDT-PERP:1m",
      message: "Bar close delayed",
    });
    healthHub.reportAnomaly({
      code: "RATE_LIMIT_APPROACHING",
      category: "rate_limit",
      severity: "warn",
      sourceLayer: "data-foundation",
      venue: "okx",
      message: "Weight at 85%",
    });
    healthHub.recordComponentCheck({
      componentId: "feed:BTC-USDT-PERP:1m",
      sourceLayer: "data-foundation",
      status: "fail",
      venue: "binance",
      instrumentId: "BTC-USDT-PERP",
      streamKey: "BTC-USDT-PERP:1m",
      message: "Bar close delayed",
    });

    // Critical invariant: GET /health STILL returns HTTP 200 and ok:true while status === "unhealthy"
    const degradedProbe = await fetch(`${descriptor.baseUrl}/health`);
    expect(degradedProbe.status).toBe(200);
    const degradedBody = (await degradedProbe.json()) as {
      ok: boolean;
      status: string;
      counts: { activeTotal: number; bySeverity: { error: number; warn: number } };
      checks: Array<{ componentId: string; status: string }>;
    };
    expect(degradedBody.ok).toBe(true);
    expect(degradedBody.status).toBe("unhealthy");
    expect(degradedBody.counts.activeTotal).toBe(2);
    expect(degradedBody.counts.bySeverity.error).toBe(1);
    expect(degradedBody.counts.bySeverity.warn).toBe(1);
    expect(degradedBody.checks.some((c) => c.componentId === "feed:BTC-USDT-PERP:1m")).toBe(true);

    // Authenticated GET /api/system/health
    const sysHealthRes = await fetch(`${descriptor.baseUrl}/api/system/health`, {
      headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` },
    });
    expect(sysHealthRes.status).toBe(200);
    expect(await sysHealthRes.json()).toMatchObject({
      status: "unhealthy",
      affectedInstruments: ["BTC-USDT-PERP"],
    });

    // Authenticated GET /api/system/anomalies with filters
    const filteredRes = await fetch(
      `${descriptor.baseUrl}/api/system/anomalies?status=active&category=data_freshness&severity=error&instrumentId=BTC-USDT-PERP`,
      { headers: { authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}` } },
    );
    expect(filteredRes.status).toBe(200);
    const filteredAnomalies = (await filteredRes.json()) as SystemAnomalyRecord[];
    expect(filteredAnomalies).toHaveLength(1);
    expect(filteredAnomalies[0]!.code).toBe("STREAM_STALE");

    // Invalid query parameter -> 400
    const invalidFilterRes = await fetch(
      `${descriptor.baseUrl}/api/system/anomalies?severity=bogus`,
      { headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` } },
    );
    expect(invalidFilterRes.status).toBe(400);

    // Audit records emitted for health endpoints
    const audits = await gateway.listAuditRecords(
      { principal: "HUMAN", actorId: "human" },
      { limit: 20 },
    );
    expect(audits.some((a) => a.resource === "system:health" && a.decision === "ALLOW")).toBe(true);
    expect(audits.some((a) => a.resource === "system:anomalies" && a.decision === "ALLOW")).toBe(true);
    expect(
      audits.some((a) => a.resource === "http:GET:/api/system/health" && a.decision === "DENY"),
    ).toBe(true);
  });

  it("reports GATEWAY_WEBHOOK_FAILED after 3 consecutive FAILED webhook deliveries and resolves on next DELIVERED", async () => {
    let failNext = true;
    const webhookFetch: typeof fetch = async () => {
      if (failNext) {
        return new Response("upstream error", { status: 503, statusText: "Service Unavailable" });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const { healthHub, gateway, baseTs } = await setupGatewayHealthEnv({ webhookFetch });
    const ctx = { principal: "HUMAN" as const, actorId: "human" };
    await gateway.setWebhookConfig(ctx, {
      enabled: true,
      targetUrl: "http://127.0.0.1:19999/hook",
      timeoutMs: 1_000,
    });

    const triggerOnce = async (offsetMs: number) =>
      gateway.triggerWakeup(ctx, {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: baseTs + 120_000,
        analysisMode: "LIVE",
        anchor: { kind: "single_bar", startTs: baseTs + offsetMs, endTs: baseTs + offsetMs, label: "Test bar" },
      });

    // Failures 1 & 2 do NOT open GATEWAY_WEBHOOK_FAILED
    await triggerOnce(0);
    await triggerOnce(60_000);
    await vi.waitFor(async () => {
      const state = await gateway.getWebhookState(ctx);
      expect(state.deliveries).toHaveLength(2);
    });
    expect(healthHub.listAnomalies({ code: "GATEWAY_WEBHOOK_FAILED", status: "active" })).toHaveLength(0);

    // Failure 3 opens GATEWAY_WEBHOOK_FAILED
    await triggerOnce(0);
    await vi.waitFor(async () => {
      const state = await gateway.getWebhookState(ctx);
      expect(state.deliveries).toHaveLength(3);
    });
    const activeAfter3 = healthHub.listAnomalies({ code: "GATEWAY_WEBHOOK_FAILED", status: "active" });
    expect(activeAfter3).toHaveLength(1);
    expect(activeAfter3[0]).toMatchObject({
      code: "GATEWAY_WEBHOOK_FAILED",
      category: "gateway",
      severity: "warn",
      sourceLayer: "gateway",
    });

    // Subsequent DELIVERED resolves it cleanly
    failNext = false;
    await triggerOnce(60_000);
    await vi.waitFor(async () => {
      const state = await gateway.getWebhookState(ctx);
      expect(state.deliveries).toHaveLength(4);
      expect(state.deliveries[0]!.status).toBe("DELIVERED");
    });
    expect(healthHub.listAnomalies({ code: "GATEWAY_WEBHOOK_FAILED", status: "active" })).toHaveLength(0);
    expect(healthHub.listAnomalies({ code: "GATEWAY_WEBHOOK_FAILED", status: "resolved" })).toHaveLength(1);
  });

  it("exposes MCP talaria://system/health + get_system_health and attaches dataHealthNotice only when degraded", async () => {
    const { healthHub, gateway, baseTs } = await setupGatewayHealthEnv();
    const mcpServer = createMcpServer(gateway, { actorId: "ext_health_test" });
    const client = new Client({ name: "health-test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    const updatedUris: string[] = [];
    client.setNotificationHandler(ResourceUpdatedNotificationSchema, async (n) => {
      updatedUris.push(n.params.uri);
    });

    await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);
    cleanups.push(async () => {
      await client.close();
      await mcpServer.close();
    });

    await client.subscribeResource({ uri: "talaria://system/health" });

    // Healthy state: market_data, aggregated_context, and screener MUST omit dataHealthNotice completely
    const healthyMarketRes = await client.callTool({
      name: "query_market_data",
      arguments: { instrumentId: "BTC-USDT-PERP", timeframe: "1m", analysisMode: "LIVE" },
    });
    const healthyMarket = parseToolJson<Record<string, unknown>>(healthyMarketRes);
    expect("dataHealthNotice" in healthyMarket).toBe(false);

    const healthyCtxRes = await client.callTool({
      name: "get_aggregated_context",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        analysisMode: "LIVE",
        anchorTs: baseTs + 60_000,
      },
    });
    const healthyCtx = parseToolJson<Record<string, unknown>>(healthyCtxRes);
    expect("dataHealthNotice" in healthyCtx).toBe(false);

    const healthyScreenRes = await client.callTool({
      name: "screen_instruments",
      arguments: {
        instrumentIds: ["BTC-USDT-PERP", "BINANCE:ETH-USDT-PERP"],
        timeframe: "1m",
        analysisMode: "LIVE",
      },
    });
    const healthyScreen = parseToolJson<{ matches: Array<Record<string, unknown>> }>(healthyScreenRes);
    expect("dataHealthNotice" in healthyScreen).toBe(false);
    expect(healthyScreen.matches.every((m) => !("dataHealthNotice" in m))).toBe(true);

    // Inject anomaly on BTC-USDT-PERP (leave BINANCE:ETH-USDT-PERP healthy)
    healthHub.reportAnomaly({
      code: "STREAM_STALE",
      category: "data_freshness",
      severity: "error",
      sourceLayer: "data-foundation",
      venue: "binance",
      instrumentId: "BTC-USDT-PERP",
      streamKey: "BTC-USDT-PERP:1m",
      message: "Watchdog timeout 90s",
    });

    await vi.waitFor(() => {
      expect(updatedUris).toContain("talaria://system/health");
    });

    // Read talaria://system/health resource
    const resourceRes = await client.readResource({ uri: "talaria://system/health" });
    const resourceJson = JSON.parse(
      (resourceRes.contents[0] as { text: string }).text,
    ) as { summary: SystemHealthSummary; activeAnomalies: SystemAnomalyRecord[] };
    expect(resourceJson.summary.status).toBe("unhealthy");
    expect(resourceJson.activeAnomalies).toHaveLength(1);

    // Call get_system_health tool
    const toolHealthRes = await client.callTool({
      name: "get_system_health",
      arguments: { instrumentId: "BTC-USDT-PERP", status: "active" },
    });
    const toolHealth = parseToolJson<{
      summary: SystemHealthSummary;
      anomalies: SystemAnomalyRecord[];
      instrumentHealth: InstrumentHealthStatus;
    }>(toolHealthRes);
    expect(toolHealth.summary.status).toBe("unhealthy");
    expect(toolHealth.anomalies).toHaveLength(1);
    expect(toolHealth.instrumentHealth.pauseAlerts).toBe(true);

    // Affected instrument gets dataHealthNotice in market_data, aggregated_context, and screener
    const degradedMarketRes = await client.callTool({
      name: "query_market_data",
      arguments: { instrumentId: "BTC-USDT-PERP", timeframe: "1m", analysisMode: "LIVE" },
    });
    const degradedMarket = parseToolJson<{ dataHealthNotice?: string }>(degradedMarketRes);
    expect(degradedMarket.dataHealthNotice).toContain("STREAM_STALE");

    const degradedCtxRes = await client.callTool({
      name: "get_aggregated_context",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        analysisMode: "LIVE",
        anchorTs: baseTs + 60_000,
      },
    });
    const degradedCtx = parseToolJson<{ dataHealthNotice?: string }>(degradedCtxRes);
    expect(degradedCtx.dataHealthNotice).toContain("STREAM_STALE");

    const degradedScreenRes = await client.callTool({
      name: "screen_instruments",
      arguments: {
        instrumentIds: ["BTC-USDT-PERP", "BINANCE:ETH-USDT-PERP"],
        timeframe: "1m",
        analysisMode: "LIVE",
      },
    });
    const degradedScreen = parseToolJson<{
      dataHealthNotice?: string;
      matches: Array<{ instrumentId: string; dataHealthNotice?: string }>;
    }>(degradedScreenRes);
    expect(degradedScreen.dataHealthNotice).toContain("STREAM_STALE");
    const btcMatch = degradedScreen.matches.find((m) => m.instrumentId === "BTC-USDT-PERP");
    const ethMatch = degradedScreen.matches.find((m) => m.instrumentId === "BINANCE:ETH-USDT-PERP");
    expect(btcMatch?.dataHealthNotice).toContain("STREAM_STALE");
    expect(ethMatch && "dataHealthNotice" in ethMatch).toBe(false);

    // Resolve -> dataHealthNotice omitted again
    healthHub.resolveAnomaly({
      code: "STREAM_STALE",
      venue: "binance",
      instrumentId: "BTC-USDT-PERP",
      streamKey: "BTC-USDT-PERP:1m",
      immediate: true,
    });
    const recoveredMarketRes = await client.callTool({
      name: "query_market_data",
      arguments: { instrumentId: "BTC-USDT-PERP", timeframe: "1m", analysisMode: "LIVE" },
    });
    const recoveredMarket = parseToolJson<Record<string, unknown>>(recoveredMarketRes);
    expect("dataHealthNotice" in recoveredMarket).toBe(false);
  });
});
