/**
 * Integration tests for GatewayServer (loopback 127.0.0.1 HTTP, WS /ws/events, /mcp StreamableHTTP, and 0600 descriptor).
 * Provenance: Ticket 04, docs/architecture.md §4.3 & §5.1, ADR-0002.
 * Scale: medium | Kind: spec
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
  assertDecimalStr,
  type AlertRule,
  type BarRecord,
  type CoreEvent,
  type DataFoundationPort,
  type DownloadJob,
  type LocalDatasetSummary,
  type MarketTickEvent,
} from "@talaria/types";
import { FixtureMarketFeed, TalariaDataFoundation } from "@talaria/data-foundation";
import { DeterministicCore } from "@talaria/core";
import { PermissionGateway } from "../src/permission-gateway.js";
import { MCP_TOOL_NAMES } from "../src/mcp-server.js";
import {
  DEFAULT_GATEWAY_PORT,
  GATEWAY_PORT_ENV_VAR,
  GatewayServer,
  isAllowedLoopbackHost,
  isAllowedLoopbackOrigin,
  type ExternalAgentActivitySummary,
  type ExternalAgentConnectionInfo,
  type ServiceDescriptor,
} from "../src/http-server.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-http-test-"));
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

function makeBar(tsEvent: number, low: string, high: string, close: string): BarRecord {
  return {
    instrumentId: "BTC-USDT-PERP",
    timeframe: "1m",
    tsEvent,
    tsAvailable: tsEvent + 60_000,
    open: assertDecimalStr(close),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("15.000"),
    isClosed: true,
  };
}

async function setupServer(options?: {
  dataFoundationOverrides?: Partial<DataFoundationPort>;
  mode?: "live" | "demo";
  withPlugins?: boolean;
}) {
  const dir = makeTempDir();
  const baseTs = 1_700_000_000_000;
  const feed = new FixtureMarketFeed({
    bars: [
      makeBar(baseTs, "49900.0", "50200.0", "50100.0"),
      makeBar(baseTs + 60_000, "50000.0", "50400.0", "50300.0"),
    ],
  });
  let clock = baseTs + 200_000;
  const now = () => {
    clock += 1_000;
    return clock;
  };

  const baseDataFoundation = new TalariaDataFoundation({
    dataDir: dir,
    feed,
    now,
  });
  await baseDataFoundation.backfill({
    instrumentId: "BTC-USDT-PERP",
    timeframe: "1m",
  });
  const dataFoundation: DataFoundationPort = options?.dataFoundationOverrides
    ? Object.assign(Object.create(baseDataFoundation), options.dataFoundationOverrides)
    : baseDataFoundation;

  const pluginsDir = options?.withPlugins
    ? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../plugins")
    : undefined;
  const userPluginsDir = options?.withPlugins ? path.join(dir, "user-plugins") : undefined;

  const core = new DeterministicCore({
    dataFoundation,
    ...(pluginsDir ? { pluginsDir } : {}),
    ...(userPluginsDir ? { userPluginsDir } : {}),
    dbPath: path.join(dir, "core_state.sqlite"),
    now,
  });
  if (options?.withPlugins) {
    await core.initialize();
  }

  const gateway = new PermissionGateway({
    dataFoundation,
    core,
    dbPath: path.join(dir, "gateway.sqlite"),
    now,
    researchScanner: {
      async runHistoricalScan(req) {
        return { ok: true, instrumentId: req.instrumentId, count: 1 };
      },
    },
  });

  const server = new GatewayServer({
    gateway,
    dataDir: dir,
    port: 0,
    ...(options?.mode !== undefined ? { mode: options.mode } : {}),
    now,
  });
  const descriptor = await server.start();

  cleanups.push(async () => {
    await server.stop();
    gateway.close();
    core.close();
    await baseDataFoundation.close();
  });

  return { dir, server, descriptor, gateway, core, dataFoundation: baseDataFoundation, baseTs };
}

describe("GatewayServer (HTTP + WS + StreamableHTTP /mcp)", () => {
  it("binds 127.0.0.1, writes 0600 service-descriptor.json, and deletes it on stop()", async () => {
    const { dir, server, descriptor } = await setupServer();
    const descriptorPath = path.join(dir, "runtime", "service-descriptor.json");

    expect(descriptor.host).toBe("127.0.0.1");
    expect(descriptor.port).toBeGreaterThan(0);
    expect(existsSync(descriptorPath)).toBe(true);

    const mode = statSync(descriptorPath).mode & 0o777;
    expect(mode).toBe(0o600);

    const parsed = JSON.parse(readFileSync(descriptorPath, "utf8")) as ServiceDescriptor;
    expect(parsed.mode).toBe("live");
    expect(parsed.tokens.HUMAN).toBe(descriptor.tokens.HUMAN);
    expect(parsed.tokens.EXTERNAL_AGENT).toBe(descriptor.tokens.EXTERNAL_AGENT);
    expect(parsed.tokens.RESEARCH_SCRIPT).toBe(descriptor.tokens.RESEARCH_SCRIPT);

    const healthRes = await fetch(`${descriptor.baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as {
      ok: boolean;
      mode: string;
      tradingMode: string;
    };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.mode).toBe("live");
    expect(healthJson.tradingMode).toBe("ANALYSIS_ONLY");

    await server.stop();
    expect(existsSync(descriptorPath)).toBe(false);
  });

  it("P1-14: exposes mode='demo' in ServiceDescriptor and GET /health when configured", async () => {
    const { descriptor } = await setupServer({ mode: "demo" });
    expect(descriptor.mode).toBe("demo");
    const healthRes = await fetch(`${descriptor.baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { ok: boolean; mode: string };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.mode).toBe("demo");
  });

  it("enforces bearer tokens and principal permissions on REST routes and records DENY audits", async () => {
    const { descriptor, baseTs } = await setupServer();
    const invalidBearer = randomBytes(16).toString("hex");

    // Unauthenticated & invalid token -> 401
    const noAuthRes = await fetch(`${descriptor.baseUrl}/api/instruments`);
    expect(noAuthRes.status).toBe(401);

    const badAuthRes = await fetch(`${descriptor.baseUrl}/api/instruments`, {
      headers: { authorization: `Bearer ${invalidBearer}` },
    });
    expect(badAuthRes.status).toBe(401);

    // HUMAN queries bars, freezes snapshot, creates overlay & edits overlay with lineage, manages alerts
    const barsRes = await fetch(
      `${descriptor.baseUrl}/api/bars?instrumentId=BTC-USDT-PERP&timeframe=1m&cutoffTs=${baseTs + 180_000}&limitBars=10`,
      { headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` } },
    );
    expect(barsRes.status).toBe(200);
    const barsJson = (await barsRes.json()) as { bars: BarRecord[] };
    expect(barsJson.bars).toHaveLength(2);

    const snapRes = await fetch(`${descriptor.baseUrl}/api/snapshots`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: baseTs + 180_000,
        limitBars: 10,
        reason: "AGENT_PROPOSAL",
      }),
    });
    expect(snapRes.status).toBe(201);
    const snapshot = (await snapRes.json()) as { snapshotId: string };

    // EXTERNAL_AGENT submits draft -> 201, tries to review -> 403
    const draftRes = await fetch(`${descriptor.baseUrl}/api/drafts`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        instrumentId: "BTC-USDT-PERP",
        snapshotId: snapshot.snapshotId,
        kind: "chart_overlay",
        title: "Agent Level",
        rationale: "Support",
        evidenceRefs: ["bar:0"],
        payload: { kind: "key_level", price: "50100.0", startTs: baseTs },
      }),
    });
    expect(draftRes.status).toBe(201);
    const draft = (await draftRes.json()) as { draftId: string };

    const agentReviewRes = await fetch(`${descriptor.baseUrl}/api/drafts/${draft.draftId}/review`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ decision: "APPROVED" }),
    });
    expect(agentReviewRes.status).toBe(403);

    // HUMAN approves draft -> promotes overlay -> HUMAN edits overlay via PATCH
    const humanReviewRes = await fetch(`${descriptor.baseUrl}/api/drafts/${draft.draftId}/review`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ decision: "APPROVED", reviewNote: "Approved" }),
    });
    expect(humanReviewRes.status).toBe(200);
    const reviewBody = (await humanReviewRes.json()) as {
      promotedOverlay: { overlayId: string };
    };

    const patchRes = await fetch(
      `${descriptor.baseUrl}/api/overlays/${reviewBody.promotedOverlay.overlayId}`,
      {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${descriptor.tokens.HUMAN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ title: "Human Adjusted Level" }),
      },
    );
    expect(patchRes.status).toBe(200);
    const editedOverlay = (await patchRes.json()) as {
      source: string;
      lineage: Array<{ parentOverlayId: string }>;
    };
    expect(editedOverlay.source).toBe("HUMAN");
    expect(editedOverlay.lineage[editedOverlay.lineage.length - 1]?.parentOverlayId).toBe(
      reviewBody.promotedOverlay.overlayId,
    );

    // RESEARCH_SCRIPT can run scan, cannot submit draft or latch stop
    const scanRes = await fetch(`${descriptor.baseUrl}/api/research/scan`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.RESEARCH_SCRIPT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        startTs: baseTs,
        endTs: baseTs + 60_000,
      }),
    });
    expect(scanRes.status).toBe(200);

    const scriptStopRes = await fetch(`${descriptor.baseUrl}/api/system/latching-stop`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.RESEARCH_SCRIPT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ reason: "Nope" }),
    });
    expect(scriptStopRes.status).toBe(403);

    // HUMAN alert CRUD + chart-state + audit check
    const alertPayload: AlertRule = {
      alertId: "alert-http-1",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      name: "Test Alert",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("50500.0") },
      enabled: true,
      cooldownMs: 60_000,
      createdTs: baseTs,
      updatedTs: baseTs,
    };
    const createAlertRes = await fetch(`${descriptor.baseUrl}/api/alerts`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(alertPayload),
    });
    expect(createAlertRes.status).toBe(201);

    const delAlertRes = await fetch(`${descriptor.baseUrl}/api/alerts/alert-http-1`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` },
    });
    expect(delAlertRes.status).toBe(200);

    const chartStateRes = await fetch(
      `${descriptor.baseUrl}/api/chart-state?instrumentId=BTC-USDT-PERP&timeframe=1m&cutoffTs=${baseTs + 180_000}`,
      { headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` } },
    );
    expect(chartStateRes.status).toBe(200);

    const auditRes = await fetch(`${descriptor.baseUrl}/api/audit?decision=DENY`, {
      headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` },
    });
    expect(auditRes.status).toBe(200);
    const denials = (await auditRes.json()) as Array<{
      decision: string;
      principal: string;
      action: string;
    }>;
    expect(denials.length).toBeGreaterThanOrEqual(4);
    const httpAuthDenials = denials.filter((d) => d.action === "http.auth");
    expect(httpAuthDenials.length).toBeGreaterThanOrEqual(2);
    expect(httpAuthDenials.every((d) => d.principal === "ANONYMOUS")).toBe(true);

    const anonAuditRes = await fetch(
      `${descriptor.baseUrl}/api/audit?principal=ANONYMOUS&decision=DENY`,
      { headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` } },
    );
    expect(anonAuditRes.status).toBe(200);
    const anonDenials = (await anonAuditRes.json()) as Array<{
      principal: string;
      action: string;
    }>;
    expect(anonDenials.length).toBeGreaterThanOrEqual(2);
    expect(anonDenials.every((d) => d.principal === "ANONYMOUS")).toBe(true);
  });

  it("authenticates WS /ws/events and forwards CoreEventStream events", async () => {
    const { descriptor, core, baseTs } = await setupServer();
    const invalidBearer = randomBytes(16).toString("hex");

    // Unauthenticated WS upgrade rejected
    await expect(
      new Promise<void>((resolve, reject) => {
        const badWs = new WebSocket(`${descriptor.wsUrl}?token=${invalidBearer}`);
        badWs.on("open", () => reject(new Error("Should not connect")));
        badWs.on("error", () => resolve());
      }),
    ).resolves.toBeUndefined();

    const wsAnonRes = await fetch(
      `${descriptor.baseUrl}/api/audit?principal=ANONYMOUS&decision=DENY`,
      { headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` } },
    );
    expect(wsAnonRes.status).toBe(200);
    const wsAnonDenials = (await wsAnonRes.json()) as Array<{
      principal: string;
      resource: string;
    }>;
    expect(
      wsAnonDenials.some(
        (d) => d.principal === "ANONYMOUS" && d.resource === "ws:/ws/events",
      ),
    ).toBe(true);

    // Authenticated WS receives CoreEventStream updates
    const events: CoreEvent[] = [];
    const ws = new WebSocket(descriptor.wsUrl, {
      headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` },
    });

    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    const receivedEventPromise = new Promise<CoreEvent>((resolve) => {
      ws.on("message", (data) => {
        const evt = JSON.parse(data.toString("utf8")) as CoreEvent;
        events.push(evt);
        if (evt.type === "market.tick") {
          resolve(evt);
        }
      });
    });

    const tick: MarketTickEvent = {
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: baseTs + 120_000,
      tsAvailable: baseTs + 150_000,
      isBarClosed: false,
      bar: {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        tsEvent: baseTs + 120_000,
        tsAvailable: baseTs + 150_000,
        open: assertDecimalStr("50300.0"),
        high: assertDecimalStr("50400.0"),
        low: assertDecimalStr("50250.0"),
        close: assertDecimalStr("50350.0"),
        volume: assertDecimalStr("5.000"),
        isClosed: false,
      },
    };
    await core.processMarketTick(tick);

    const evt = await receivedEventPromise;
    expect(evt.type).toBe("market.tick");
    ws.close();
  });

  it("exposes /mcp over loopback HTTP via StreamableHTTPServerTransport with bearer auth", async () => {
    const { descriptor } = await setupServer();

    const transport = new StreamableHTTPClientTransport(new URL(descriptor.mcpUrl), {
      requestInit: {
        headers: {
          authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        },
      },
    });
    const client = new Client({ name: "http-mcp-client", version: "1.0.0" });
    await client.connect(transport);
    cleanups.push(async () => {
      await client.close();
    });

    const { tools } = await client.listTools();
    expect(tools).toHaveLength(MCP_TOOL_NAMES.length);

    const res = await client.callTool({
      name: "list_instruments",
      arguments: { activeOnly: true },
    });
    expect(res.isError).toBeFalsy();
  });

  it("returns 400 BAD_REQUEST for malformed bodies/query params and 403 for non-HUMAN persistOverlays=true", async () => {
    const { descriptor, baseTs } = await setupServer();

    const nullBodyRes = await fetch(`${descriptor.baseUrl}/api/drafts`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: "null",
    });
    expect(nullBodyRes.status).toBe(400);

    const badAuditLimit = await fetch(`${descriptor.baseUrl}/api/audit?limit=0`, {
      headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` },
    });
    expect(badAuditLimit.status).toBe(400);

    const persistByAgent = await fetch(
      `${descriptor.baseUrl}/api/chart-state?instrumentId=BTC-USDT-PERP&timeframe=1m&cutoffTs=${baseTs + 180_000}&persistOverlays=true`,
      { headers: { authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}` } },
    );
    expect(persistByAgent.status).toBe(403);
  });

  it("allows explicit loopback origins and origin-less native clients while rejecting null, external, and DNS-rebinding probes with 403", async () => {
    const { descriptor } = await setupServer();

    const loopbackPreflight = await fetch(`${descriptor.baseUrl}/api/chart-state`, {
      method: "OPTIONS",
      headers: { origin: "http://127.0.0.1:5173" },
    });
    expect(loopbackPreflight.status).toBe(204);
    expect(loopbackPreflight.headers.get("access-control-allow-origin")).toBe(
      "http://127.0.0.1:5173",
    );

    const localhostPreflight = await fetch(`${descriptor.baseUrl}/api/chart-state`, {
      method: "OPTIONS",
      headers: { origin: "http://localhost:5173" },
    });
    expect(localhostPreflight.status).toBe(204);
    expect(localhostPreflight.headers.get("access-control-allow-origin")).toBe(
      "http://localhost:5173",
    );

    // Ambiguous "null" origin (sandboxed iframe / local HTML probe) must be rejected with 403
    const nullOriginPreflight = await fetch(`${descriptor.baseUrl}/api/chart-state`, {
      method: "OPTIONS",
      headers: { origin: "null" },
    });
    expect(nullOriginPreflight.status).toBe(403);

    const evilPreflight = await fetch(`${descriptor.baseUrl}/api/chart-state`, {
      method: "OPTIONS",
      headers: { origin: "https://evil.example" },
    });
    expect(evilPreflight.status).toBe(403);

    // Spoofed/ambiguous origins rejected
    expect(isAllowedLoopbackOrigin("null")).toBe(false);
    expect(isAllowedLoopbackOrigin("http://127.0.0.1.evil.com:5173")).toBe(false);
    expect(isAllowedLoopbackOrigin("http://user@127.0.0.1:5173")).toBe(false);
    expect(isAllowedLoopbackOrigin("http://127.0.0.1:5173/path")).toBe(false);
    expect(isAllowedLoopbackOrigin("file:///etc/passwd")).toBe(false);
    expect(isAllowedLoopbackHost("rebind.evil.example:47821")).toBe(false);
    expect(isAllowedLoopbackHost("127.0.0.1:47821")).toBe(true);

    // Cross-site browser GET probe without Origin rejected with 403
    const crossSiteRes = await fetch(`${descriptor.baseUrl}/health`, {
      headers: { "sec-fetch-site": "cross-site" },
    });
    expect(crossSiteRes.status).toBe(403);

    // DNS-rebinding Host header probe rejected with 403 even on /health or with valid bearer token
    const dnsRebindStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: descriptor.port,
          path: "/api/instruments",
          method: "GET",
          headers: {
            host: `rebind.evil.example:${descriptor.port}`,
            authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(dnsRebindStatus).toBe(403);

    // Browser WS upgrade from untrusted origin or null origin rejected with 403
    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`${descriptor.wsUrl}?token=${descriptor.tokens.EXTERNAL_AGENT}`, {
          headers: { origin: "https://evil.example" },
        });
        ws.once("open", () => {
          ws.close();
          resolve();
        });
        ws.once("unexpected-response", (_req, res) => {
          reject(new Error(`WS_STATUS_${res.statusCode}`));
        });
        ws.once("error", reject);
      }),
    ).rejects.toThrow(/WS_STATUS_403/);

    // Origin-less native MCP/CLI client with bearer token succeeds
    const nativeRes = await fetch(`${descriptor.baseUrl}/api/instruments`, {
      headers: { authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}` },
    });
    expect(nativeRes.status).toBe(200);
  });

  it("enforces HUMAN-only mutations for stream focus and download jobs while allowing read endpoints", async () => {
    const { descriptor, dataFoundation } = await setupServer();

    const latestRes = await fetch(
      `${descriptor.baseUrl}/api/derivatives/latest?instrumentId=OKX:BTC-USDT-PERP`,
      { headers: { authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}` } },
    );
    expect(latestRes.status).toBe(200);

    const statusRes = await fetch(`${descriptor.baseUrl}/api/feed/status`, {
      headers: { authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}` },
    });
    expect(statusRes.status).toBe(200);

    const agentFocusRes = await fetch(`${descriptor.baseUrl}/api/streams/focus`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ targets: [{ instrumentId: "OKX:BTC-USDT-PERP", timeframe: "1m" }] }),
    });
    expect(agentFocusRes.status).toBe(403);

    const agentDlRes = await fetch(`${descriptor.baseUrl}/api/downloads`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        instrumentId: "OKX:BTC-USDT-PERP",
        timeframes: ["15m"],
        rangePreset: "7d",
        includeDerivatives: false,
      }),
    });
    expect(agentDlRes.status).toBe(201);
    const agentJob = (await agentDlRes.json()) as { jobId: string; source?: string };
    expect(agentJob.source).toBe("AI");
    await dataFoundation.waitForDownloadsIdle();

    const agentInspectDlRes = await fetch(`${descriptor.baseUrl}/api/downloads/${agentJob.jobId}`, {
      headers: { authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}` },
    });
    expect(agentInspectDlRes.status).toBe(200);
    expect(((await agentInspectDlRes.json()) as { source?: string }).source).toBe("AI");

    const scriptDlRes = await fetch(`${descriptor.baseUrl}/api/downloads`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.RESEARCH_SCRIPT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ instrumentId: "OKX:BTC-USDT-PERP", rangePreset: "7d" }),
    });
    expect(scriptDlRes.status).toBe(403);

    const humanFocusRes = await fetch(`${descriptor.baseUrl}/api/streams/focus`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ targets: [{ instrumentId: "OKX:BTC-USDT-PERP", timeframe: "1m" }] }),
    });
    expect(humanFocusRes.status).toBe(200);

    const humanDlRes = await fetch(`${descriptor.baseUrl}/api/downloads`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframes: ["15m"],
        rangePreset: "7d",
        includeDerivatives: false,
      }),
    });
    expect(humanDlRes.status).toBe(201);
    const createdJob = (await humanDlRes.json()) as { jobId: string; source?: string };
    expect(createdJob.source).toBe("HUMAN");
    await dataFoundation.waitForDownloadsIdle();

    // EXTERNAL_AGENT cannot control HUMAN-initiated DownloadJob
    const crossControlRes = await fetch(
      `${descriptor.baseUrl}/api/downloads/${createdJob.jobId}/control`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ action: "cancel" }),
      },
    );
    expect(crossControlRes.status).toBe(403);

    const listDlRes = await fetch(`${descriptor.baseUrl}/api/downloads`, {
      headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` },
    });
    expect(listDlRes.status).toBe(200);
    const jobs = (await listDlRes.json()) as Array<{ jobId: string; state: string; source?: string }>;
    expect(jobs.some((j) => j.jobId === createdJob.jobId)).toBe(true);
    expect(jobs.some((j) => j.jobId === agentJob.jobId && j.source === "AI")).toBe(true);
  });

  it("serves pinned collector REST routes and forwards WS pinned events", async () => {
    const { descriptor } = await setupServer();

    const ws = new WebSocket(`${descriptor.wsUrl}?token=${descriptor.tokens.HUMAN}`);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    const receivedEvents: CoreEvent[] = [];
    ws.on("message", (raw) => {
      receivedEvents.push(JSON.parse(raw.toString("utf8")) as CoreEvent);
    });

    const scriptPinRes = await fetch(`${descriptor.baseUrl}/api/streams/pinned`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.RESEARCH_SCRIPT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ instrumentIds: ["OKX:BTC-USDT-PERP"] }),
    });
    expect(scriptPinRes.status).toBe(403);

    const agentPinRes = await fetch(`${descriptor.baseUrl}/api/streams/pinned`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ instrumentIds: ["OKX:BTC-USDT-PERP"] }),
    });
    expect(agentPinRes.status).toBe(200);
    expect(await agentPinRes.json()).toEqual({ instrumentIds: ["OKX:BTC-USDT-PERP"] });

    const badPinRes = await fetch(`${descriptor.baseUrl}/api/streams/pinned`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ instrumentIds: ["OKX:BTC-USDT-SPOT"] }),
    });
    expect(badPinRes.status).toBe(400);

    const humanPinRes = await fetch(`${descriptor.baseUrl}/api/streams/pinned`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ instrumentIds: ["OKX:BTC-USDT-PERP"] }),
    });
    expect(humanPinRes.status).toBe(200);
    expect(await humanPinRes.json()).toEqual({ instrumentIds: ["OKX:BTC-USDT-PERP"] });

    const getPinnedRes = await fetch(`${descriptor.baseUrl}/api/streams/pinned`, {
      headers: { authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}` },
    });
    expect(getPinnedRes.status).toBe(200);
    expect(await getPinnedRes.json()).toEqual({ instrumentIds: ["OKX:BTC-USDT-PERP"] });

    await new Promise((r) => setTimeout(r, 80));
    ws.close();

    expect(receivedEvents.some((e) => e.type === "streams.pinned_updated")).toBe(true);
  });

  it("serves GET /api/downloads/datasets and HUMAN-only POST /api/downloads/sync", async () => {
    const sampleDatasets: LocalDatasetSummary[] = [
      {
        instrumentId: "BTC-USDT-PERP",
        venue: "okx",
        contractType: "perpetual",
        timeframes: [
          {
            timeframe: "1m",
            earliestBarTs: 1_700_000_000_000,
            latestBarTs: 1_700_000_060_000,
            barCount: 2,
            gapWindows: [],
          },
        ],
        hasDerivatives: false,
        bytesOnDisk: 2048,
        hasGaps: false,
      },
    ];
    const sampleJob: DownloadJob = {
      jobId: "dl-http-sync-1",
      venue: "okx",
      instrumentId: "BTC-USDT-PERP",
      timeframes: ["1m"],
      includeDerivatives: false,
      rangePreset: "incremental",
      startTs: 1_700_000_060_000,
      endTs: 1_700_000_200_000,
      state: "QUEUED",
      progressPct: 0,
      barsDownloaded: 0,
      derivativesDownloaded: 0,
      coverage: { bytesOnDisk: 2048 },
      createdTs: 1_700_000_200_000,
      updatedTs: 1_700_000_200_000,
    };

    const { descriptor } = await setupServer({
      dataFoundationOverrides: {
        async listLocalDatasets() {
          return sampleDatasets;
        },
        async syncLocalDatasets(input) {
          if (input?.instrumentId === "UNKNOWN:INST") {
            throw new Error("Unknown instrument: UNKNOWN:INST");
          }
          return input?.instrumentId
            ? { enqueuedJobs: [sampleJob], skippedUpToDate: [] }
            : { enqueuedJobs: [], skippedUpToDate: ["BTC-USDT-PERP"] };
        },
      },
    });

    const datasetsRes = await fetch(`${descriptor.baseUrl}/api/downloads/datasets`, {
      headers: { authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}` },
    });
    expect(datasetsRes.status).toBe(200);
    expect(await datasetsRes.json()).toEqual({ datasets: sampleDatasets });

    const agentSyncRes = await fetch(`${descriptor.baseUrl}/api/downloads/sync`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(agentSyncRes.status).toBe(403);

    const scriptSyncRes = await fetch(`${descriptor.baseUrl}/api/downloads/sync`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.RESEARCH_SCRIPT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ instrumentId: "BTC-USDT-PERP" }),
    });
    expect(scriptSyncRes.status).toBe(403);

    const emptyBodySyncRes = await fetch(`${descriptor.baseUrl}/api/downloads/sync`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.HUMAN}`,
      },
    });
    expect(emptyBodySyncRes.status).toBe(200);
    expect(await emptyBodySyncRes.json()).toEqual({
      enqueuedJobs: [],
      skippedUpToDate: ["BTC-USDT-PERP"],
    });

    const specificSyncRes = await fetch(`${descriptor.baseUrl}/api/downloads/sync`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ instrumentId: "BTC-USDT-PERP" }),
    });
    expect(specificSyncRes.status).toBe(200);
    expect(await specificSyncRes.json()).toEqual({
      enqueuedJobs: [sampleJob],
      skippedUpToDate: [],
    });

    const unknownInstSyncRes = await fetch(`${descriptor.baseUrl}/api/downloads/sync`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ instrumentId: "UNKNOWN:INST" }),
    });
    expect(unknownInstSyncRes.status).toBe(400);

    const capsRes = await fetch(`${descriptor.baseUrl}/api/venues/capabilities`, {
      headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` },
    });
    expect(capsRes.status).toBe(200);
    const capsJson = (await capsRes.json()) as Array<{ venue: string }>;
    expect(capsJson.map((c) => c.venue)).toEqual(["binance", "okx"]);

    const binanceCapRes = await fetch(`${descriptor.baseUrl}/api/venues/binance/capability`, {
      headers: { authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}` },
    });
    expect(binanceCapRes.status).toBe(200);
    const binanceCapJson = (await binanceCapRes.json()) as {
      venue: string;
      derivatives: Array<{ kind: string; earliestHistoryTs?: number }>;
    };
    expect(binanceCapJson.venue).toBe("binance");
    expect(
      binanceCapJson.derivatives.find((d) => d.kind === "open_interest")?.earliestHistoryTs,
    ).toBe(Date.UTC(2020, 8, 1));

    const reservedCapRes = await fetch(`${descriptor.baseUrl}/api/venues/bybit/capability`, {
      headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` },
    });
    expect(reservedCapRes.status).toBe(404);
  });

  it("serves GET /api/viewing-cache/stats and HUMAN-only POST /api/viewing-cache/clear and DELETE /api/downloads/datasets/:instrumentId", async () => {
    const emptyStats = {
      instrumentIds: [],
      instrumentCount: 0,
      barCount: 0,
      derivativeCount: 0,
      totalRowCount: 0,
      bytesOnDisk: 4096,
      maxRetentionDays: 7,
      maxBarsPerInstrument: 1000,
    };
    const { descriptor, gateway } = await setupServer({
      dataFoundationOverrides: {
        getViewingCacheStats() {
          return {
            ...emptyStats,
            instrumentIds: ["BINANCE:SOL-USDT-PERP"],
            instrumentCount: 1,
            barCount: 25,
            totalRowCount: 25,
          };
        },
        async clearViewingCache() {
          return {
            clearedInstrumentIds: ["BINANCE:SOL-USDT-PERP"],
            clearedRowCount: 25,
            remainingStats: emptyStats,
          };
        },
        async deleteArchivedDataset(instrumentId) {
          return {
            instrumentId,
            deletedColdPartitions: 1,
            deletedColdFiles: 1,
            deletedHotRows: 0,
            freedBytesOnDisk: 4096,
            removed: instrumentId === "OKX:BTC-USDT-PERP",
          };
        },
      },
    });

    const statsRes = await fetch(`${descriptor.baseUrl}/api/viewing-cache/stats`, {
      headers: { authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}` },
    });
    expect(statsRes.status).toBe(200);
    expect(((await statsRes.json()) as { barCount: number }).barCount).toBe(25);

    const agentClearRes = await fetch(`${descriptor.baseUrl}/api/viewing-cache/clear`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(agentClearRes.status).toBe(403);

    const scriptDeleteRes = await fetch(
      `${descriptor.baseUrl}/api/downloads/datasets/${encodeURIComponent("OKX:BTC-USDT-PERP")}`,
      {
        method: "DELETE",
        headers: { authorization: `Bearer ${descriptor.tokens.RESEARCH_SCRIPT}` },
      },
    );
    expect(scriptDeleteRes.status).toBe(403);

    const humanClearRes = await fetch(`${descriptor.baseUrl}/api/viewing-cache/clear`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(humanClearRes.status).toBe(200);
    expect(((await humanClearRes.json()) as { clearedRowCount: number }).clearedRowCount).toBe(25);

    const humanDeleteRes = await fetch(
      `${descriptor.baseUrl}/api/downloads/datasets/${encodeURIComponent("OKX:BTC-USDT-PERP")}`,
      {
        method: "DELETE",
        headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` },
      },
    );
    expect(humanDeleteRes.status).toBe(200);
    expect(((await humanDeleteRes.json()) as { removed: boolean }).removed).toBe(true);

    const audits = await gateway.listAuditRecords(
      { principal: "HUMAN", actorId: "test-human" },
      { limit: 20 },
    );
    expect(
      audits.some(
        (a) =>
          a.principal === "EXTERNAL_AGENT" &&
          a.resource === "viewing_cache:clear:all" &&
          a.decision === "DENY",
      ),
    ).toBe(true);
    expect(
      audits.some(
        (a) =>
          a.principal === "RESEARCH_SCRIPT" &&
          a.resource === "archived_dataset:delete:OKX:BTC-USDT-PERP" &&
          a.decision === "DENY",
      ),
    ).toBe(true);
  });

  it("supports GET /api/bars backward pagination via beforeTs query parameter", async () => {
    const { dataFoundation, descriptor, baseTs } = await setupServer();
    for (const i of [2, 3, 4]) {
      await dataFoundation.ingestBar({
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        tsEvent: baseTs + i * 60_000,
        tsAvailable: baseTs + (i + 1) * 60_000,
        open: assertDecimalStr(String(50_000 + i * 10)),
        high: assertDecimalStr(String(50_020 + i * 10)),
        low: assertDecimalStr(String(49_990 + i * 10)),
        close: assertDecimalStr(String(50_010 + i * 10)),
        volume: assertDecimalStr("5"),
        isClosed: true,
      });
    }

    const res = await fetch(
      `${descriptor.baseUrl}/api/bars?instrumentId=BTC-USDT-PERP&timeframe=1m&cutoffTs=${baseTs + 600_000}&limitBars=2&beforeTs=${baseTs + 180_000}`,
      { headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` } },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { bars: BarRecord[] };
    expect(body.bars.map((b) => b.tsEvent)).toEqual([baseTs + 60_000, baseTs + 120_000]);
  });

  it("forwards awaitTailCatchup and includeForming query params on GET /api/bars", async () => {
    const { gateway, descriptor, baseTs } = await setupServer();
    const querySpy = vi.spyOn(gateway, "queryBars");
    const res = await fetch(
      `${descriptor.baseUrl}/api/bars?instrumentId=BTC-USDT-PERP&timeframe=1m&cutoffTs=${baseTs + 600_000}&limitBars=5&awaitTailCatchup=true&includeForming=true`,
      { headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` } },
    );
    expect(res.status).toBe(200);
    expect(querySpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        awaitTailCatchup: true,
        includeLiveFormingBar: true,
      }),
    );
  });

  it("P2-2: audits parameter-validation failures and invalid MCP sessions with single DENY records and isolates x-talaria-actor", async () => {
    const { descriptor, gateway } = await setupServer();

    // 1. Authenticated query param validation failure (missing timeframe) -> single DENY
    const badBarsRes = await fetch(
      `${descriptor.baseUrl}/api/bars?instrumentId=BTC-USDT-PERP`,
      {
        headers: {
          authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
          "x-talaria-actor": "human",
        },
      },
    );
    expect(badBarsRes.status).toBe(400);

    // 2. Authenticated invalid JSON body -> single DENY
    const badJsonRes = await fetch(`${descriptor.baseUrl}/api/drafts`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: "{bad-json",
    });
    expect(badJsonRes.status).toBe(400);

    // 3. Invalid/missing-session authenticated MCP requests:
    //    - 400 missing/no-session requests are audited (with JSON-RPC method on POST 400)
    //    - 404 unknown/expired sessionId requests return 404 cleanly without DENY audit noise
    const mcpGetMissingSession = await fetch(descriptor.mcpUrl, {
      method: "GET",
      headers: { authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}` },
    });
    expect(mcpGetMissingSession.status).toBe(400);

    const mcpGetUnknownSession = await fetch(descriptor.mcpUrl, {
      method: "GET",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "mcp-session-id": "non-existent-session",
      },
    });
    expect(mcpGetUnknownSession.status).toBe(404);

    const mcpDeleteUnknownSession = await fetch(descriptor.mcpUrl, {
      method: "DELETE",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "mcp-session-id": "non-existent-session",
      },
    });
    expect(mcpDeleteUnknownSession.status).toBe(404);

    const mcpPostUnknownSession = await fetch(descriptor.mcpUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
        "mcp-session-id": "non-existent-session",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(mcpPostUnknownSession.status).toBe(404);

    const mcpPostNoSessionNonInit = await fetch(descriptor.mcpUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    expect(mcpPostNoSessionNonInit.status).toBe(400);

    // Benign stateless discovery probe still returns 400 without creating DENY audit noise
    const mcpPostServerDiscover = await fetch(descriptor.mcpUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "server/discover" }),
    });
    expect(mcpPostServerDiscover.status).toBe(400);

    const audits = await gateway.listAuditRecords(
      { principal: "HUMAN", actorId: "auditor" },
      { decision: "DENY", limit: 50 },
    );

    const barsDenials = audits.filter(
      (a) => a.action === "http.validation" && a.resource === "http:GET:/api/bars",
    );
    expect(barsDenials).toHaveLength(1);
    expect(barsDenials[0]?.principal).toBe("EXTERNAL_AGENT");
    expect(barsDenials[0]?.actorId).toBe("external_agent");
    expect(barsDenials[0]?.reason).toContain("reportedActor=human");

    const draftJsonDenials = audits.filter(
      (a) => a.action === "http.validation" && a.resource === "http:POST:/api/drafts",
    );
    expect(draftJsonDenials).toHaveLength(1);

    const mcpGetDenials = audits.filter(
      (a) => a.action === "mcp.session" && a.resource === "http:GET:/mcp",
    );
    expect(mcpGetDenials).toHaveLength(1);

    const mcpDeleteDenials = audits.filter(
      (a) => a.action === "mcp.session" && a.resource === "http:DELETE:/mcp",
    );
    expect(mcpDeleteDenials).toHaveLength(0);

    const mcpPostDenials = audits.filter(
      (a) => a.action === "mcp.session" && a.resource === "http:POST:/mcp",
    );
    expect(mcpPostDenials).toHaveLength(1);
    expect(mcpPostDenials[0]?.reason).toContain("(method=tools/list)");
  });

  it("supports 3-source overlay & briefing HTTP CRUD, protects SCRIPT, enforces cross-source 403, and supports HUMAN AI cleanup", async () => {
    const { descriptor, core, gateway, dataFoundation, baseTs } = await setupServer();

    const snap = await dataFoundation.freezeEvidenceSnapshot(
      {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: baseTs + 180_000,
        limitBars: 10,
        includeDerivatives: false,
      },
      "AGENT_PROPOSAL",
    );

    const mkOverlay = (
      overlayId: string,
      source: "HUMAN" | "SCRIPT" | "AI",
      pluginId?: string,
    ) => ({
      overlayId,
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m" as const,
      kind: "key_level" as const,
      source,
      title: `Overlay ${overlayId}`,
      geometry: {
        kind: "key_level" as const,
        price: assertDecimalStr("50100.0"),
        startTs: baseTs,
      },
      lineage: [],
      ...(pluginId ? { pluginId } : {}),
      createdTs: baseTs,
      updatedTs: baseTs,
      active: true,
    });

    await core.upsertOverlay(mkOverlay("ov-http-human/slash", "HUMAN"));
    await core.upsertOverlay(mkOverlay("ov-http-script", "SCRIPT", "structure.swing-key-level"));

    // EXTERNAL_AGENT creates, updates, and soft-deactivates AI overlay + publishes AI briefing via HTTP
    const aiPostRes = await fetch(`${descriptor.baseUrl}/api/overlays`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        overlayId: "ov-http-ai-direct",
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        snapshotId: snap.snapshotId,
        title: "HTTP AI Level",
        geometry: {
          kind: "key_level",
          price: assertDecimalStr("50200.0"),
          startTs: baseTs,
        },
      }),
    });
    expect(aiPostRes.status).toBe(201);
    const aiCreated = (await aiPostRes.json()) as { overlayId: string; source: string };
    expect(aiCreated.source).toBe("AI");

    const aiPatchRes = await fetch(`${descriptor.baseUrl}/api/overlays/ov-http-ai-direct`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        title: "HTTP AI Level Refined",
        snapshotId: snap.snapshotId,
      }),
    });
    expect(aiPatchRes.status).toBe(200);
    expect(((await aiPatchRes.json()) as { title: string }).title).toBe("HTTP AI Level Refined");

    const aiBriefRes = await fetch(`${descriptor.baseUrl}/api/briefings`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        briefingId: "brief-http-ai-1",
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        snapshotId: snap.snapshotId,
        title: "HTTP AI Market Briefing",
        summary: "Uptrend intact above 50100",
        keyFindings: ["Support held"],
      }),
    });
    expect(aiBriefRes.status).toBe(201);

    // Cross-source attempts by EXTERNAL_AGENT & RESEARCH_SCRIPT rejected with 403
    const agentDelHuman = await fetch(`${descriptor.baseUrl}/api/overlays/${encodeURIComponent("ov-http-human/slash")}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}` },
    });
    expect(agentDelHuman.status).toBe(403);

    const agentPatchHuman = await fetch(`${descriptor.baseUrl}/api/overlays/${encodeURIComponent("ov-http-human/slash")}`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ title: "Cross Source Hijack", snapshotId: snap.snapshotId }),
    });
    expect(agentPatchHuman.status).toBe(403);

    const scriptDelAi = await fetch(`${descriptor.baseUrl}/api/overlays/ov-http-ai-direct`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${descriptor.tokens.RESEARCH_SCRIPT}` },
    });
    expect(scriptDelAi.status).toBe(403);

    // SCRIPT overlay rejected with 403 and explicit reason
    const scriptDel = await fetch(`${descriptor.baseUrl}/api/overlays/ov-http-script`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` },
    });
    expect(scriptDel.status).toBe(403);
    const scriptErr = (await scriptDel.json()) as { code: string; error: string };
    expect(scriptErr.code).toBe("SCRIPT_OVERLAY_PROTECTED");
    expect(scriptErr.error).toMatch(/SCRIPT/);

    // Missing overlay returns 404
    const missingDel = await fetch(`${descriptor.baseUrl}/api/overlays/ov-does-not-exist`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` },
    });
    expect(missingDel.status).toBe(404);

    // HUMAN one-click AI cleanup soft-deactivates AI overlay & briefing
    const cleanupRes = await fetch(`${descriptor.baseUrl}/api/ai/cleanup`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ instrumentId: "BTC-USDT-PERP" }),
    });
    expect(cleanupRes.status).toBe(200);
    const cleanupBody = (await cleanupRes.json()) as {
      overlays: Array<{ overlayId: string; active: boolean }>;
      briefings: Array<{ briefingId: string; active: boolean }>;
    };
    expect(cleanupBody.overlays.map((o) => o.overlayId)).toEqual(["ov-http-ai-direct"]);
    expect(cleanupBody.briefings.map((b) => b.briefingId)).toEqual(["brief-http-ai-1"]);

    // HUMAN deactivates HUMAN (including URL-encoded slash)
    const humanDelRes = await fetch(`${descriptor.baseUrl}/api/overlays/${encodeURIComponent("ov-http-human/slash")}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` },
    });
    expect(humanDelRes.status).toBe(200);
    expect(((await humanDelRes.json()) as { active: boolean }).active).toBe(false);

    const activeRes = await fetch(
      `${descriptor.baseUrl}/api/overlays?instrumentId=BTC-USDT-PERP&timeframe=1m`,
      { headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` } },
    );
    expect(activeRes.status).toBe(200);
    const activeBody = (await activeRes.json()) as Array<{ overlayId: string }>;
    expect(activeBody.map((o) => o.overlayId)).toEqual(["ov-http-script"]);

    const allRes = await fetch(
      `${descriptor.baseUrl}/api/overlays?instrumentId=BTC-USDT-PERP&timeframe=1m&includeInactive=true`,
      { headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` } },
    );
    expect(allRes.status).toBe(200);
    const allBody = (await allRes.json()) as Array<{ overlayId: string; active: boolean }>;
    expect(allBody).toHaveLength(3);
    expect(allBody.find((o) => o.overlayId === "ov-http-human/slash")?.active).toBe(false);

    const denyAudits = await gateway.listAuditRecords(
      { principal: "HUMAN", actorId: "auditor" },
      { decision: "DENY", limit: 50 },
    );
    expect(denyAudits.some((a) => a.principal === "EXTERNAL_AGENT" && a.action === "overlay.write")).toBe(true);
    expect(denyAudits.some((a) => a.principal === "RESEARCH_SCRIPT" && a.action === "overlay.write")).toBe(true);
    expect(denyAudits.some((a) => a.resource === "overlay:ov-http-script")).toBe(true);
    expect(denyAudits.some((a) => a.resource === "overlay:ov-does-not-exist")).toBe(true);
  });

  // Provenance: Ticket 01 (Part 3), spec.md §3.1 | Scale: medium | Kind: spec
  it("GET /api/plugins returns declared signalsSchema for registered plugins", async () => {
    const { descriptor, core } = await setupServer();
    core.registry.registerPlugin({
      manifest: {
        id: "signal.http-schema-test",
        version: "0.1.0",
        kind: "signal",
        displayName: "HTTP Signal Schema Test",
        paramsSchema: {},
        signalsSchema: {
          breakout_up: {
            label: "Breakout Up",
            direction: "bullish",
            description: "Test breakout signal",
          },
        },
      },
      compute: () => ({ signals: [] }),
    });

    const res = await fetch(`${descriptor.baseUrl}/api/plugins`, {
      headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` },
    });
    expect(res.status).toBe(200);
    const plugins = (await res.json()) as Array<{
      manifest: { id: string; signalsSchema?: Record<string, { label: string; direction: string }> };
    }>;
    const found = plugins.find((p) => p.manifest.id === "signal.http-schema-test");
    expect(found?.manifest.signalsSchema?.breakout_up).toEqual({
      label: "Breakout Up",
      direction: "bullish",
      description: "Test breakout signal",
    });
  });

  // Provenance: Ticket 07 (Part 3), spec.md §5 D3, ADR-0007 | Scale: medium | Kind: spec
  it("GET /api/snapshots/:snapshotId/replay verifies SHA-256, replays recorded or fallback params, and returns 404/422 with DENY audits", async () => {
    const { descriptor, gateway, core, dataFoundation, baseTs } = await setupServer();

    core.registry.registerPlugin({
      manifest: {
        id: "indicator.replay-http-test",
        version: "1.0.0",
        kind: "indicator",
        displayName: "Replay HTTP Test",
        paramsSchema: {
          offset: { type: "integer", label: "Offset", defaultValue: 1, min: 0, max: 100 },
        },
        seriesSchema: {
          shifted: { label: "Shifted", pane: "price" },
        },
      },
      compute: (ctx, params) => {
        const offset = Number((params as { offset: number }).offset);
        return {
          series: {
            shifted: ctx.bars.map((b) => ({
              tsEvent: b.tsEvent,
              value: assertDecimalStr(String(Number(b.close) + offset)),
            })),
          },
        };
      },
    });

    await core.setPluginConfig({
      pluginId: "indicator.replay-http-test",
      enabled: true,
      params: { offset: 5 },
      updatedTs: baseTs + 120_000,
    });

    const snapRes = await fetch(`${descriptor.baseUrl}/api/snapshots`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: baseTs + 180_000,
        limitBars: 10,
        reason: "MANUAL_VIEW",
      }),
    });
    expect(snapRes.status).toBe(201);
    const snapshot = (await snapRes.json()) as { snapshotId: string; parquetPath?: string };

    // Change live plugin config AFTER freezing snapshot
    await core.setPluginConfig({
      pluginId: "indicator.replay-http-test",
      enabled: true,
      params: { offset: 25 },
      updatedTs: baseTs + 200_000,
    });

    // 1. Replay recorded SNAPSHOT_CONTEXT (offset=5, so close 50100 + 5 = 50105)
    const replayRes = await fetch(
      `${descriptor.baseUrl}/api/snapshots/${encodeURIComponent(snapshot.snapshotId)}/replay`,
      { headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` } },
    );
    expect(replayRes.status).toBe(200);
    const replayJson = (await replayRes.json()) as {
      parameterSource: string;
      bars: BarRecord[];
      seriesByPlugin: Record<string, Array<{ values: Record<string, string | null> }>>;
    };
    expect(replayJson.parameterSource).toBe("SNAPSHOT_CONTEXT");
    expect(replayJson.bars).toHaveLength(2);
    expect(replayJson.seriesByPlugin["indicator.replay-http-test"]?.[0]?.values.shifted).toBe("50105");

    // 2. Legacy snapshot without pluginContext -> CURRENT_CONFIG_FALLBACK (offset=25 -> 50125)
    const legacySnap = await dataFoundation.freezeEvidenceSnapshot(
      {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: baseTs + 180_000,
        limitBars: 10,
        includeDerivatives: false,
      },
      "MANUAL_VIEW",
    );
    const legacyReplayRes = await fetch(
      `${descriptor.baseUrl}/api/snapshots/${encodeURIComponent(legacySnap.snapshotId)}/replay`,
      { headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` } },
    );
    expect(legacyReplayRes.status).toBe(200);
    const legacyJson = (await legacyReplayRes.json()) as {
      parameterSource: string;
      seriesByPlugin: Record<string, Array<{ values: Record<string, string | null> }>>;
    };
    expect(legacyJson.parameterSource).toBe("CURRENT_CONFIG_FALLBACK");
    expect(legacyJson.seriesByPlugin["indicator.replay-http-test"]?.[0]?.values.shifted).toBe("50125");

    // 3. Missing snapshot -> 404 NOT_FOUND
    const missingRes = await fetch(
      `${descriptor.baseUrl}/api/snapshots/snap-missing-404/replay`,
      { headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` } },
    );
    expect(missingRes.status).toBe(404);
    const missingErr = (await missingRes.json()) as { code: string };
    expect(missingErr.code).toBe("NOT_FOUND");

    // 4. Tampered Parquet -> 422 SNAPSHOT_INTEGRITY_ERROR
    expect(snapshot.parquetPath).toBeTruthy();
    const origBytes = readFileSync(snapshot.parquetPath!);
    writeFileSync(snapshot.parquetPath!, Buffer.concat([origBytes, Buffer.from("tamper")]));
    const tamperedRes = await fetch(
      `${descriptor.baseUrl}/api/snapshots/${encodeURIComponent(snapshot.snapshotId)}/replay`,
      { headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` } },
    );
    expect(tamperedRes.status).toBe(422);
    const tamperedErr = (await tamperedRes.json()) as { code: string; error: string };
    expect(tamperedErr.code).toBe("SNAPSHOT_INTEGRITY_ERROR");
    expect(tamperedErr.error).toMatch(/integrity|mismatch|sha-256/i);

    const denyAudits = await gateway.listAuditRecords(
      { principal: "HUMAN", actorId: "http-caller" },
      { decision: "DENY", limit: 20 },
    );
    expect(denyAudits.some((a) => a.resource === `snapshot:${snapshot.snapshotId}:replay`)).toBe(
      true,
    );
    expect(denyAudits.some((a) => a.resource === "snapshot:snap-missing-404:replay")).toBe(true);
  });

  it("POST /api/snapshots freezes MANUAL_VIEW and GET /api/snapshots lists and filters", async () => {
    const { descriptor, dataFoundation, baseTs } = await setupServer();

    const alertSnap = await dataFoundation.freezeEvidenceSnapshot(
      {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: baseTs + 180_000,
        limitBars: 10,
        includeDerivatives: true,
      },
      "ALERT_TRIGGER",
    );

    const manualRes = await fetch(`${descriptor.baseUrl}/api/snapshots`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: baseTs + 180_000,
        limitBars: 10,
        includeDerivatives: true,
        reason: "MANUAL_VIEW",
      }),
    });
    expect(manualRes.status).toBe(201);
    const manualSnap = (await manualRes.json()) as {
      snapshotId: string;
      reason: string;
    };
    expect(manualSnap.reason).toBe("MANUAL_VIEW");

    const listRes = await fetch(
      `${descriptor.baseUrl}/api/snapshots?reason=MANUAL_VIEW&instrumentId=BTC-USDT-PERP&timeframe=1m&limit=5`,
      { headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` } },
    );
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as Array<{ snapshotId: string; reason: string }>;
    expect(listed.map((s) => s.snapshotId)).toEqual([manualSnap.snapshotId]);

    const allRes = await fetch(`${descriptor.baseUrl}/api/snapshots?limit=10`, {
      headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` },
    });
    expect(allRes.status).toBe(200);
    const allListed = (await allRes.json()) as Array<{ snapshotId: string }>;
    expect(allListed.map((s) => s.snapshotId)).toEqual([
      manualSnap.snapshotId,
      alertSnap.snapshotId,
    ]);

    const badRes = await fetch(`${descriptor.baseUrl}/api/snapshots?reason=INVALID_REASON`, {
      headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` },
    });
    expect(badRes.status).toBe(400);
  });

  it("binds deterministic fixed port (default 47821 / TALARIA_GATEWAY_PORT), fails loudly on EADDRINUSE, and persists 0600 rotatable EXTERNAL_AGENT credential", async () => {
    // Reserve an available fixed port first to test deterministic port binding and EADDRINUSE conflict without clashing with global 47821
    const blocker = http.createServer((_req, res) => {
      res.statusCode = 200;
      res.end("occupied");
    });
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const fixedPort = (blocker.address() as { port: number }).port;
    await new Promise<void>((resolve) => blocker.close(() => resolve()));

    const dir = makeTempDir();
    const feed = new FixtureMarketFeed({ bars: [makeBar(1_700_000_000_000, "100", "105", "102")] });
    const df = new TalariaDataFoundation({ dataDir: dir, feed });
    const core = new DeterministicCore({ dataFoundation: df, dbPath: path.join(dir, "core_state.sqlite") });
    const gateway = new PermissionGateway({ dataFoundation: df, core, dbPath: path.join(dir, "gateway.sqlite") });
    cleanups.push(async () => {
      gateway.close();
      core.close();
      await df.close();
    });

    expect(DEFAULT_GATEWAY_PORT).toBe(47821);
    const prevEnv = process.env[GATEWAY_PORT_ENV_VAR];
    process.env[GATEWAY_PORT_ENV_VAR] = String(fixedPort);
    let server1: GatewayServer;
    let server2: GatewayServer;
    try {
      server1 = new GatewayServer({ gateway, dataDir: dir });
      const desc1 = await server1.start();
      expect(desc1.port).toBe(fixedPort);
      expect(desc1.mcpUrl).toBe(`http://127.0.0.1:${fixedPort}/mcp`);

      const credPath = path.join(dir, "credentials", "external-agent.json");
      expect(existsSync(credPath)).toBe(true);
      expect(statSync(credPath).mode & 0o777).toBe(0o600);

      // Port conflict must fail loudly with an actionable error instead of drifting
      const conflictingServer = new GatewayServer({ gateway, dataDir: dir, port: fixedPort });
      await expect(conflictingServer.start()).rejects.toThrow(/EADDRINUSE|already in use/i);

      await server1.stop();

      // Restarting on the same dataDir reuses the exact same fixed port and EXTERNAL_AGENT token
      server2 = new GatewayServer({ gateway, dataDir: dir });
      cleanups.push(() => server2.stop());
      const desc2 = await server2.start();
      expect(desc2.port).toBe(fixedPort);
      expect(desc2.tokens.EXTERNAL_AGENT).toBe(desc1.tokens.EXTERNAL_AGENT);

      // Non-HUMAN cannot read /api/external-agent/connect or rotate token
      const agentConnectRes = await fetch(`${desc2.baseUrl}/api/external-agent/connect`, {
        headers: { authorization: `Bearer ${desc2.tokens.EXTERNAL_AGENT}` },
      });
      expect(agentConnectRes.status).toBe(403);

      const agentRotateRes = await fetch(`${desc2.baseUrl}/api/external-agent/rotate`, {
        method: "POST",
        headers: { authorization: `Bearer ${desc2.tokens.EXTERNAL_AGENT}` },
      });
      expect(agentRotateRes.status).toBe(403);

      // Connect an MCP client using the initial token
      const transport = new StreamableHTTPClientTransport(new URL(desc2.mcpUrl), {
        requestInit: {
          headers: { authorization: `Bearer ${desc2.tokens.EXTERNAL_AGENT}` },
        },
      });
      const mcpClient = new Client({ name: "antigravity-host", version: "1.0.0" });
      await mcpClient.connect(transport);

      const activityWhileConnectedRes = await fetch(`${desc2.baseUrl}/api/external-agent/activity`, {
        headers: { authorization: `Bearer ${desc2.tokens.HUMAN}` },
      });
      expect(activityWhileConnectedRes.status).toBe(200);
      const activityWhileConnected = (await activityWhileConnectedRes.json()) as ExternalAgentActivitySummary;
      expect(activityWhileConnected.status).toBe("online");
      expect(activityWhileConnected.activeMcpClients).toBe(1);
      expect(activityWhileConnected.activeClientCount).toBe(1);
      expect(activityWhileConnected.latestActor).toBe("antigravity-host");
      expect(activityWhileConnected.latestActiveTs).toBeTypeOf("number");

      // HUMAN rotates credential -> updates file (0600), descriptor, and invalidates old token immediately
      const rotateRes = await fetch(`${desc2.baseUrl}/api/external-agent/rotate`, {
        method: "POST",
        headers: { authorization: `Bearer ${desc2.tokens.HUMAN}` },
      });
      expect(rotateRes.status).toBe(200);
      const rotatedInfo = (await rotateRes.json()) as ExternalAgentConnectionInfo;
      expect(rotatedInfo.externalAgentToken).not.toBe(desc2.tokens.EXTERNAL_AGENT);
      expect(statSync(credPath).mode & 0o777).toBe(0o600);
      expect(rotatedInfo.activity.activeClientCount).toBe(0);

      // Old token rejected immediately; new token works immediately
      const oldTokenRes = await fetch(`${desc2.baseUrl}/api/instruments`, {
        headers: { authorization: `Bearer ${desc2.tokens.EXTERNAL_AGENT}` },
      });
      expect(oldTokenRes.status).toBe(401);

      const newTokenRes = await fetch(`${desc2.baseUrl}/api/instruments`, {
        headers: { authorization: `Bearer ${rotatedInfo.externalAgentToken}` },
      });
      expect(newTokenRes.status).toBe(200);
      await mcpClient.close().catch(() => {});
    } finally {
      if (prevEnv === undefined) {
        delete process.env[GATEWAY_PORT_ENV_VAR];
      } else {
        process.env[GATEWAY_PORT_ENV_VAR] = prevEnv;
      }
    }
  });

  it("tracks read-only external-agent activity across MCP + WS clients while excluding HUMAN WS clients", async () => {
    const { descriptor, server } = await setupServer();

    // Connect a HUMAN WS client — must NOT count as an external agent client
    const humanWs = new WebSocket(`${descriptor.wsUrl}?token=${descriptor.tokens.HUMAN}`);
    await new Promise<void>((resolve, reject) => {
      humanWs.once("open", () => resolve());
      humanWs.once("error", reject);
    });
    cleanups.push(() => {
      humanWs.close();
    });

    const idleRes = await fetch(`${descriptor.baseUrl}/api/external-agent/activity`, {
      headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` },
    });
    expect(idleRes.status).toBe(200);
    const idleSummary = (await idleRes.json()) as ExternalAgentActivitySummary;
    expect(idleSummary.status).toBe("idle");
    expect(idleSummary.activeClientCount).toBe(0);

    // Connect an EXTERNAL_AGENT WS client with X-Talaria-Actor
    const agentWs = new WebSocket(descriptor.wsUrl, {
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "x-talaria-actor": "cursor-listener",
      },
    });
    await new Promise<void>((resolve, reject) => {
      agentWs.once("open", () => resolve());
      agentWs.once("error", reject);
    });

    const onlineSummary = server.getExternalAgentActivity();
    expect(onlineSummary.status).toBe("online");
    expect(onlineSummary.activeWsClients).toBe(1);
    expect(onlineSummary.activeClientCount).toBe(1);
    expect(onlineSummary.latestActor).toBe("cursor-listener");

    agentWs.close();
    await new Promise<void>((resolve) => agentWs.once("close", () => resolve()));
    for (let i = 0; i < 20 && server.getExternalAgentActivity().activeClientCount > 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const afterClose = server.getExternalAgentActivity();
    expect(afterClose.status).toBe("idle");
    expect(afterClose.activeClientCount).toBe(0);
    expect(afterClose.latestActor).toBe("cursor-listener");
    expect(afterClose.latestActiveTs).toBeTypeOf("number");
  });

  // Provenance: Ticket 06 (Part 4), spec.md §5, ADR-0009 §3 | Scale: medium | Kind: spec
  it("supports HTTP user-plugin validate, save, hot-reload (both dirs), /ws/events plugin.reloaded broadcast, and removal", async () => {
    const { descriptor } = await setupServer({ withPlugins: true });

    const ws = new WebSocket(`${descriptor.wsUrl}?token=${descriptor.tokens.HUMAN}`);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    cleanups.push(() => ws.close());

    const receivedEvents: CoreEvent[] = [];
    ws.on("message", (raw) => {
      receivedEvents.push(JSON.parse(raw.toString()) as CoreEvent);
    });

    // 1. Validate invalid bare-float plugin -> returns 200 with valid=false and line diagnostic
    const invalidRes = await fetch(`${descriptor.baseUrl}/api/plugins/validate`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        code: `export const plugin = {
  manifest: { id: "indicator.http-bad", version: "0.1.0", kind: "indicator", displayName: "Bad", paramsSchema: {} },
  compute(ctx) { return { series: { s: ctx.bars.map((b) => ({ tsEvent: b.tsEvent, value: String(b.close * 1.1) })) } }; },
};`,
      }),
    });
    expect(invalidRes.status).toBe(200);
    const invalidBody = (await invalidRes.json()) as {
      valid: boolean;
      diagnostics: Array<{ code: string; line?: number }>;
    };
    expect(invalidBody.valid).toBe(false);
    expect(invalidBody.diagnostics.some((d) => d.code === "BARE_FLOAT_ARITHMETIC")).toBe(true);

    // 2. Save invalid plugin -> 422 PLUGIN_VALIDATION_FAILED with details
    const failSaveRes = await fetch(`${descriptor.baseUrl}/api/plugins/user`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        code: `import net from "node:net";\nexport const plugin = { manifest: { id: "indicator.bad-net", version: "0.1.0", kind: "indicator", displayName: "Bad", paramsSchema: {} }, compute: () => ({}) };`,
      }),
    });
    expect(failSaveRes.status).toBe(422);
    const failSaveBody = (await failSaveRes.json()) as { code: string; details?: { valid: boolean } };
    expect(failSaveBody.code).toBe("PLUGIN_VALIDATION_FAILED");
    expect(failSaveBody.details?.valid).toBe(false);

    // 3. Save valid user plugin as HUMAN -> hot-reloads both dirs and broadcasts plugin.reloaded
    const validCode = `
      import { assertDecimalStr } from "@talaria/types";
      export const plugin = {
        manifest: {
          id: "structure.http-user-level",
          version: "0.1.0",
          kind: "structure",
          displayName: "HTTP User Level",
          paramsSchema: {},
        },
        compute(ctx) {
          const last = ctx.bars[ctx.bars.length - 1];
          if (!last) return { overlays: [] };
          return {
            overlays: [{
              key: "last-close",
              kind: "key_level",
              title: "Last Close",
              geometry: { kind: "key_level", price: assertDecimalStr(last.close), startTs: last.tsEvent },
            }],
          };
        },
      };
    `;
    const saveRes = await fetch(`${descriptor.baseUrl}/api/plugins/user`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ code: validCode }),
    });
    expect(saveRes.status).toBe(201);
    const saveBody = (await saveRes.json()) as {
      saved: boolean;
      pluginId: string;
      origin: string;
      reload: { builtinCount: number; userCount: number };
    };
    expect(saveBody).toMatchObject({
      saved: true,
      pluginId: "structure.http-user-level",
      origin: "HUMAN",
      reload: { builtinCount: 20, userCount: 1 },
    });

    for (let i = 0; i < 30 && !receivedEvents.some((e) => e.type === "plugin.reloaded"); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    const reloadEvent = receivedEvents.find((e) => e.type === "plugin.reloaded");
    expect(reloadEvent).toBeDefined();
    if (reloadEvent && reloadEvent.type === "plugin.reloaded") {
      expect(reloadEvent.builtinCount).toBe(20);
      expect(reloadEvent.userCount).toBe(1);
      expect(reloadEvent.loaded).toContain("structure.http-user-level");
    }

    // 4. Explicit POST /api/plugins/reload reloads both built-in and user plugins
    const reloadRes = await fetch(`${descriptor.baseUrl}/api/plugins/reload`, {
      method: "POST",
      headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` },
    });
    expect(reloadRes.status).toBe(200);
    const reloadBody = (await reloadRes.json()) as { builtinCount: number; userCount: number };
    expect(reloadBody).toMatchObject({ builtinCount: 20, userCount: 1 });

    // 5. Built-in plugin cannot be deleted (403 BUILTIN_PLUGIN_PROTECTED)
    const delBuiltinRes = await fetch(`${descriptor.baseUrl}/api/plugins/user/structure.fvg`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` },
    });
    expect(delBuiltinRes.status).toBe(403);

    // 6. EXTERNAL_AGENT cannot delete HUMAN plugin (403 CROSS_SOURCE_MUTATION_DENIED)
    const crossDelRes = await fetch(
      `${descriptor.baseUrl}/api/plugins/user/structure.http-user-level`,
      {
        method: "DELETE",
        headers: { authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}` },
      },
    );
    expect(crossDelRes.status).toBe(403);

    // 7. HUMAN removes user plugin -> succeeds & removes from GET /api/plugins
    const delUserRes = await fetch(
      `${descriptor.baseUrl}/api/plugins/user/structure.http-user-level`,
      {
        method: "DELETE",
        headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` },
      },
    );
    expect(delUserRes.status).toBe(200);
    const listAfter = await fetch(`${descriptor.baseUrl}/api/plugins`, {
      headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` },
    });
    const listAfterJson = (await listAfter.json()) as Array<{
      manifest: { id: string };
      classic?: boolean;
    }>;
    expect(listAfterJson.some((p) => p.manifest.id === "structure.http-user-level")).toBe(false);
    expect(listAfterJson.filter((p) => !p.classic)).toHaveLength(20);
    expect(listAfterJson).toHaveLength(124);
  });

  // Provenance: Ticket 02 (Part 4), ADR-0009 | Scale: medium | Kind: spec
  it("supports 3-source AlertRule HTTP lifecycle, Watchlists, Pinned Collector add/remove, and WS alert.updated/watchlist.updated", async () => {
    const { descriptor, core, baseTs } = await setupServer();

    const ws = new WebSocket(descriptor.wsUrl, {
      headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` },
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    cleanups.push(() => ws.close());

    const wsEvents: CoreEvent[] = [];
    ws.on("message", (data) => {
      wsEvents.push(JSON.parse(data.toString("utf8")) as CoreEvent);
    });

    // Seed HUMAN & SCRIPT alerts
    const humanAlertRes = await fetch(`${descriptor.baseUrl}/api/alerts`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        alertId: "http-human-1",
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        name: "Human HTTP Alert",
        condition: { kind: "price_cross_above", threshold: "52000.0" },
        enabled: true,
        cooldownMs: 60_000,
        createdTs: baseTs,
        updatedTs: baseTs,
      }),
    });
    expect(humanAlertRes.status).toBe(201);

    await core.upsertAlertRule({
      alertId: "http-script-1",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      name: "Script HTTP Alert",
      condition: { kind: "price_cross_below", threshold: assertDecimalStr("48000.0") },
      source: "SCRIPT",
      status: "active",
      enabled: true,
      cooldownMs: 60_000,
      createdTs: baseTs,
      updatedTs: baseTs,
    });

    // EXTERNAL_AGENT creates AI alert, patches, pauses, resumes, soft-deactivates
    const aiCreateRes = await fetch(`${descriptor.baseUrl}/api/alerts`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        alertId: "http-ai-1",
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        name: "AI HTTP Alert",
        condition: { kind: "price_cross_above", threshold: "51000.0" },
        traceRef: "trace-http-1",
      }),
    });
    expect(aiCreateRes.status).toBe(201);
    const createdAi = (await aiCreateRes.json()) as AlertRule;
    expect(createdAi.source).toBe("AI");
    expect(createdAi.status).toBe("active");

    const aiPatchRes = await fetch(`${descriptor.baseUrl}/api/alerts/http-ai-1`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: "AI HTTP Alert Updated" }),
    });
    expect(aiPatchRes.status).toBe(200);
    expect(((await aiPatchRes.json()) as AlertRule).name).toBe("AI HTTP Alert Updated");

    const aiPauseRes = await fetch(`${descriptor.baseUrl}/api/alerts/http-ai-1/pause`, {
      method: "POST",
      headers: { authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}` },
    });
    expect(aiPauseRes.status).toBe(200);
    expect(((await aiPauseRes.json()) as AlertRule).status).toBe("paused");

    // Cross-source pause on HUMAN alert -> 403 FORBIDDEN
    const crossPauseRes = await fetch(`${descriptor.baseUrl}/api/alerts/http-human-1/pause`, {
      method: "POST",
      headers: { authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}` },
    });
    expect(crossPauseRes.status).toBe(403);
    expect(((await crossPauseRes.json()) as { code: string }).code).toBe("FORBIDDEN");

    const aiResumeRes = await fetch(`${descriptor.baseUrl}/api/alerts/http-ai-1/resume`, {
      method: "POST",
      headers: { authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}` },
    });
    expect(aiResumeRes.status).toBe(200);
    expect(((await aiResumeRes.json()) as AlertRule).status).toBe("active");

    const aiDelRes = await fetch(`${descriptor.baseUrl}/api/alerts/http-ai-1`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}` },
    });
    expect(aiDelRes.status).toBe(200);

    // Default listing excludes deactivated; includeDeactivated=true includes it
    const activeListRes = await fetch(`${descriptor.baseUrl}/api/alerts?instrumentId=BTC-USDT-PERP`, {
      headers: { authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}` },
    });
    const activeList = (await activeListRes.json()) as AlertRule[];
    expect(activeList.map((a) => a.alertId).sort()).toEqual(["http-human-1", "http-script-1"]);

    const auditListRes = await fetch(
      `${descriptor.baseUrl}/api/alerts?instrumentId=BTC-USDT-PERP&includeDeactivated=true`,
      { headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` } },
    );
    const auditList = (await auditListRes.json()) as AlertRule[];
    expect(auditList.some((a) => a.alertId === "http-ai-1" && a.status === "deactivated")).toBe(
      true,
    );

    // Watchlists + Pinned Collector add/remove via HTTP
    const wlCreateRes = await fetch(`${descriptor.baseUrl}/api/watchlists`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        watchlistId: "wl-http-ai",
        name: "AI HTTP Watch",
        instrumentIds: ["OKX:BTC-USDT-PERP"],
      }),
    });
    expect(wlCreateRes.status).toBe(201);

    const wlPatchRes = await fetch(`${descriptor.baseUrl}/api/watchlists/wl-http-ai`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ addInstrumentIds: ["BINANCE:BTC-USDT-PERP"] }),
    });
    expect(wlPatchRes.status).toBe(200);
    expect(((await wlPatchRes.json()) as { instrumentIds: string[] }).instrumentIds).toEqual([
      "OKX:BTC-USDT-PERP",
      "BINANCE:BTC-USDT-PERP",
    ]);

    const addPinRes = await fetch(`${descriptor.baseUrl}/api/streams/pinned/add`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ instrumentIds: ["OKX:BTC-USDT-PERP", "BINANCE:BTC-USDT-PERP"] }),
    });
    expect(addPinRes.status).toBe(200);
    expect(await addPinRes.json()).toEqual({
      instrumentIds: ["BINANCE:BTC-USDT-PERP", "OKX:BTC-USDT-PERP"],
    });

    const removePinRes = await fetch(`${descriptor.baseUrl}/api/streams/pinned/remove`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ instrumentIds: ["OKX:BTC-USDT-PERP"] }),
    });
    expect(removePinRes.status).toBe(200);
    expect(await removePinRes.json()).toEqual({ instrumentIds: ["BINANCE:BTC-USDT-PERP"] });

    await new Promise((r) => setTimeout(r, 50));
    expect(wsEvents.some((e) => e.type === "alert.updated")).toBe(true);
    expect(wsEvents.some((e) => e.type === "watchlist.updated")).toBe(true);
    expect(wsEvents.some((e) => e.type === "streams.pinned_updated")).toBe(true);
  });

  // Provenance: Ticket 05 (Part 4), ADR-0009 | Scale: medium | Kind: spec
  it("serves time-scoped /api/market-data, aggregated /api/context, and /api/research/screener with LIVE vs BACKTEST & gap reporting", async () => {
    const { descriptor, dataFoundation, core, baseTs } = await setupServer({ withPlugins: true });

    // Seed an extra bar with tsAvailable in (backtestCutoff, now()] to test BACKTEST cutoff vs LIVE visibility
    const backtestCutoff = baseTs + 150_000;
    await dataFoundation.ingestBar({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: baseTs + 180_000,
      tsAvailable: baseTs + 200_000,
      open: assertDecimalStr("50300.0"),
      high: assertDecimalStr("51200.0"),
      low: assertDecimalStr("50250.0"),
      close: assertDecimalStr("51100.0"),
      volume: assertDecimalStr("40.000"),
      isClosed: true,
    });
    await dataFoundation.ingestBar({
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: baseTs,
      tsAvailable: baseTs + 60_000,
      open: assertDecimalStr("49950.0"),
      high: assertDecimalStr("50100.0"),
      low: assertDecimalStr("49900.0"),
      close: assertDecimalStr("50050.0"),
      volume: assertDecimalStr("10.000"),
      isClosed: true,
    });
    await dataFoundation.ingestDerivative({
      instrumentId: "OKX:BTC-USDT-PERP",
      kind: "funding_rate",
      tsEvent: baseTs,
      tsAvailable: baseTs + 60_000,
      value: assertDecimalStr("0.0025"),
    });

    // 1. BACKTEST query truncates/excludes tsAvailable > cutoffTs while serving lookback <= cutoffTs
    const btMarketRes = await fetch(`${descriptor.baseUrl}/api/market-data/query`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        analysisMode: "BACKTEST",
        cutoffTs: backtestCutoff,
        startTs: baseTs - 300_000,
        endTs: baseTs + 300_000,
      }),
    });
    expect(btMarketRes.status).toBe(200);
    const btMarket = (await btMarketRes.json()) as {
      bars: BarRecord[];
      truncatedToCutoff: boolean;
      coverage: { status: string; missingRanges: Array<{ startTs: number; endTs: number }> };
    };
    expect(btMarket.truncatedToCutoff).toBe(true);
    expect(btMarket.bars.every((b) => b.tsAvailable <= backtestCutoff)).toBe(true);
    expect(btMarket.bars.map((b) => b.tsEvent)).toEqual([baseTs, baseTs + 60_000]);
    expect(btMarket.coverage.status).toBe("PARTIAL");
    expect(btMarket.coverage.missingRanges.length).toBeGreaterThan(0);

    // 2. BACKTEST rejects strictly future startTs > cutoffTs
    const futureRes = await fetch(`${descriptor.baseUrl}/api/market-data/query`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        analysisMode: "BACKTEST",
        cutoffTs: backtestCutoff,
        startTs: backtestCutoff + 60_000,
      }),
    });
    expect(futureRes.status).toBe(403);

    // 3. LIVE query accesses latest bar up to now
    const liveMarketRes = await fetch(
      `${descriptor.baseUrl}/api/market-data?instrumentId=BTC-USDT-PERP&timeframe=1m&analysisMode=LIVE`,
      { headers: { authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}` } },
    );
    expect(liveMarketRes.status).toBe(200);
    const liveMarket = (await liveMarketRes.json()) as { bars: BarRecord[] };
    expect(liveMarket.bars.some((b) => b.tsEvent === baseTs + 180_000)).toBe(true);

    // 4. Aggregated context around a wakeupId
    await core.upsertOverlay({
      overlayId: "ov-ctx-human",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      kind: "key_level",
      source: "HUMAN",
      title: "Ctx Human",
      geometry: { kind: "key_level", price: assertDecimalStr("50000.0"), startTs: baseTs },
      lineage: [],
      createdTs: baseTs,
      updatedTs: baseTs,
      active: true,
    });
    const wakeupRes = await fetch(`${descriptor.baseUrl}/api/wakeups`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        analysisMode: "BACKTEST",
        cutoffTs: backtestCutoff,
        anchor: {
          kind: "single_bar",
          startTs: baseTs + 60_000,
          endTs: baseTs + 60_000,
          label: "Selected candle",
        },
        note: "Check level",
      }),
    });
    expect(wakeupRes.status).toBe(201);
    const { wakeup } = (await wakeupRes.json()) as { wakeup: { wakeupId: string } };

    const ctxRes = await fetch(
      `${descriptor.baseUrl}/api/context?wakeupId=${encodeURIComponent(wakeup.wakeupId)}`,
      { headers: { authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}` } },
    );
    expect(ctxRes.status).toBe(200);
    const ctxJson = (await ctxRes.json()) as {
      analysisMode: string;
      bars: BarRecord[];
      annotations: { overlaysBySource: { HUMAN: unknown[]; SCRIPT: unknown[]; AI: unknown[] } };
      plugins: { activePlugins: Array<{ classic?: boolean }> };
      derivativesSummary: unknown;
    };
    expect(ctxJson.analysisMode).toBe("BACKTEST");
    expect(ctxJson.bars.every((b) => b.tsAvailable <= backtestCutoff)).toBe(true);
    expect(ctxJson.annotations.overlaysBySource.HUMAN).toHaveLength(1);
    expect(ctxJson.plugins.activePlugins.filter((p) => !p.classic)).toHaveLength(20);
    expect(ctxJson.plugins.activePlugins).toHaveLength(124);

    // 5. Multi-instrument screener with derivative filter & gap reporting
    const screenerRes = await fetch(`${descriptor.baseUrl}/api/research/screener`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        instrumentIds: ["OKX:BTC-USDT-PERP", "BINANCE:ETH-USDT-PERP"],
        timeframe: "1m",
        analysisMode: "LIVE",
        derivativeFilters: { minFundingRate: "0.001" },
      }),
    });
    expect(screenerRes.status).toBe(200);
    const screenerJson = (await screenerRes.json()) as {
      matchedCount: number;
      matches: Array<{ instrumentId: string }>;
      coverageGaps: Array<{ instrumentId: string; status: string }>;
    };
    expect(screenerJson.matchedCount).toBe(1);
    expect(screenerJson.matches[0]?.instrumentId).toBe("OKX:BTC-USDT-PERP");
    expect(
      screenerJson.coverageGaps.some(
        (g) => g.instrumentId === "BINANCE:ETH-USDT-PERP" && g.status === "MISSING",
      ),
    ).toBe(true);
  });

  it("POST /api/market/refresh validates params, delegates to DataFoundation.refreshMarketData, and audits", async () => {
    const { descriptor, gateway, dataFoundation, baseTs } = await setupServer();

    await dataFoundation.ingestBar({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: baseTs,
      tsAvailable: baseTs + 60_000,
      open: assertDecimalStr("50000"),
      high: assertDecimalStr("50100"),
      low: assertDecimalStr("49950"),
      close: assertDecimalStr("50050"),
      volume: assertDecimalStr("10"),
      isClosed: true,
    });

    const badRes = await fetch(`${descriptor.baseUrl}/api/market/refresh`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ instrumentId: "BTC-USDT-PERP", timeframe: "bad-tf" }),
    });
    expect(badRes.status).toBe(400);

    const missingRes = await fetch(`${descriptor.baseUrl}/api/market/refresh`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ instrumentId: "NO-SUCH-INSTRUMENT", timeframe: "1m" }),
    });
    expect(missingRes.status).toBe(404);

    const okRes = await fetch(`${descriptor.baseUrl}/api/market/refresh`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ instrumentId: "BTC-USDT-PERP", timeframe: "1m", limitBars: 200 }),
    });
    expect(okRes.status).toBe(200);
    const json = (await okRes.json()) as {
      instrumentId: string;
      timeframe: string;
      barsIngested: number;
      gapsHealed: number;
      remainingGaps: number;
      reconnectedStream: boolean;
      degraded: boolean;
    };
    expect(json.instrumentId).toBe("BTC-USDT-PERP");
    expect(json.timeframe).toBe("1m");
    expect(json.remainingGaps).toBeTypeOf("number");
    expect(json.reconnectedStream).toBeTypeOf("boolean");

    const audits = await gateway.listAuditRecords(
      { principal: "HUMAN", actorId: "http-caller" },
      { decision: "ALLOW", limit: 30 },
    );
    expect(
      audits.some((a) => a.resource === "market:refresh:BTC-USDT-PERP:1m"),
    ).toBe(true);
  });

  // Provenance: Ticket 02 (Unified Indicator & Alert Engine), ADR-0011 | Scale: medium | Kind: spec
  it("POST /api/snapshots accepts multi-instance pluginInstances & instanceParams and GET /api/snapshots/:id returns them", async () => {
    const { descriptor, core, baseTs } = await setupServer();

    core.registry.registerPlugin({
      manifest: {
        id: "classic.http-multi-test",
        version: "1.0.0",
        kind: "indicator",
        displayName: "HTTP Multi Test",
        paramsSchema: {
          length: { type: "integer", label: "Length", defaultValue: 14, min: 1, max: 500 },
        },
      },
      compute: () => ({}),
    });

    const res = await fetch(`${descriptor.baseUrl}/api/snapshots`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: baseTs + 180_000,
        limitBars: 10,
        reason: "MANUAL_VIEW",
        pluginInstances: [
          {
            pluginId: "classic.http-multi-test",
            instanceId: "inst-fast",
            params: { length: 10 },
            classic: true,
            displayName: "Fast (10)",
            source: "HUMAN",
          },
          {
            pluginId: "classic.http-multi-test",
            instanceId: "inst-slow",
            params: { length: 50 },
            classic: true,
            displayName: "Slow (50)",
            source: "SCRIPT",
          },
        ],
        instanceParams: {
          "inst-fast": { length: 12 },
        },
      }),
    });
    expect(res.status).toBe(201);
    const snap = (await res.json()) as {
      snapshotId: string;
      pluginContext?: Array<{
        pluginId: string;
        instanceId?: string;
        params: Record<string, unknown>;
        classic?: boolean;
        source?: string;
      }>;
    };
    expect(snap.pluginContext).toEqual([
      {
        pluginId: "classic.http-multi-test",
        instanceId: "inst-fast",
        version: "1.0.0",
        enabled: true,
        params: { length: 12 },
        classic: true,
        displayName: "Fast (10)",
        source: "HUMAN",
      },
      {
        pluginId: "classic.http-multi-test",
        instanceId: "inst-slow",
        version: "1.0.0",
        enabled: true,
        params: { length: 50 },
        classic: true,
        displayName: "Slow (50)",
        source: "SCRIPT",
      },
    ]);

    const getRes = await fetch(
      `${descriptor.baseUrl}/api/snapshots/${encodeURIComponent(snap.snapshotId)}`,
      { headers: { authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}` } },
    );
    expect(getRes.status).toBe(200);
    const loaded = (await getRes.json()) as { pluginContext?: unknown };
    expect(loaded.pluginContext).toEqual(snap.pluginContext);
  });

  // Provenance: Ticket 03 (Generic Indicator Condition Alert Engine), ADR-0011 | Scale: medium | Kind: spec
  it("supports POST/PATCH/PUT/GET /api/alerts for indicator_condition rules with OutputSource isolation", async () => {
    const { descriptor, gateway, baseTs } = await setupServer();

    const createRes = await fetch(`${descriptor.baseUrl}/api/alerts`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        alertId: "alert-http-ind-1",
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        name: "HTTP EMA Cross",
        condition: {
          kind: "indicator_condition",
          lhs: {
            kind: "series",
            pluginId: "classic.ema",
            seriesKey: "ema",
            params: { length: 20 },
          },
          op: "cross_above",
          rhs: {
            kind: "series",
            pluginId: "classic.ema",
            seriesKey: "ema",
            params: { length: 50 },
          },
          evaluationMode: "on_bar_close",
        },
        createdTs: baseTs,
        updatedTs: baseTs,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      alertId: string;
      source: string;
      condition: { kind: string; lhs: { params: Record<string, unknown> } };
    };
    expect(created.alertId).toBe("alert-http-ind-1");
    expect(created.source).toBe("HUMAN");
    expect(created.condition.kind).toBe("indicator_condition");
    expect(created.condition.lhs.params).toEqual({ length: 20 });

    // PUT /api/alerts/:id updates rule cleanly
    const putRes = await fetch(`${descriptor.baseUrl}/api/alerts/alert-http-ind-1`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        name: "HTTP EMA Cross Updated",
        condition: {
          kind: "indicator_condition",
          lhs: {
            kind: "series",
            pluginId: "classic.ema",
            seriesKey: "ema",
            params: { length: 12 },
          },
          op: "cross_above",
          rhs: { kind: "price", field: "close" },
          evaluationMode: "on_bar_close",
        },
      }),
    });
    expect(putRes.status).toBe(200);
    const updated = (await putRes.json()) as {
      name: string;
      condition: { lhs: { params: Record<string, unknown> } };
    };
    expect(updated.name).toBe("HTTP EMA Cross Updated");
    expect(updated.condition.lhs.params).toEqual({ length: 12 });

    // EXTERNAL_AGENT cannot mutate HUMAN indicator_condition alert
    const crossRes = await fetch(`${descriptor.baseUrl}/api/alerts/alert-http-ind-1`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: "AI Hijack" }),
    });
    expect(crossRes.status).toBe(403);

    const audits = await gateway.listAuditRecords(
      { principal: "HUMAN", actorId: "http-caller" },
      { limit: 20 },
    );
    expect(
      audits.some((a) => a.resource === "alert:alert-http-ind-1" && a.decision === "ALLOW"),
    ).toBe(true);
  });

  it("sweeps idle MCP sessions past TTL and caps active MCP sessions", async () => {
    const dir = makeTempDir();
    let clock = 1_700_000_000_000;
    const now = () => clock;
    const feed = new FixtureMarketFeed({
      bars: [makeBar(clock - 120_000, "49900.0", "50200.0", "50100.0")],
    });
    const dataFoundation = new TalariaDataFoundation({ dataDir: dir, feed, now });
    await dataFoundation.backfill({ instrumentId: "BTC-USDT-PERP", timeframe: "1m" });
    const core = new DeterministicCore({
      dataFoundation,
      dbPath: path.join(dir, "core_state.sqlite"),
      now,
    });
    const gateway = new PermissionGateway({
      dataFoundation,
      core,
      dbPath: path.join(dir, "gateway.sqlite"),
      now,
    });
    const server = new GatewayServer({
      gateway,
      dataDir: dir,
      port: 0,
      now,
      mcpSessionIdleTtlMs: 5_000,
      mcpSessionSweepIntervalMs: 60_000,
      maxMcpSessions: 2,
    });
    const descriptor = await server.start();
    cleanups.push(async () => {
      await server.stop();
      gateway.close();
      core.close();
      await dataFoundation.close();
    });

    const connectClient = async (name: string) => {
      const transport = new StreamableHTTPClientTransport(new URL(descriptor.mcpUrl), {
        requestInit: {
          headers: {
            authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
            "x-talaria-actor": name,
          },
        },
      });
      const client = new Client({ name, version: "1.0.0" });
      await client.connect(transport);
      return client;
    };

    const c1 = await connectClient("agent-1");
    clock += 100;
    const c2 = await connectClient("agent-2");
    expect(server.getExternalAgentActivity().activeMcpClients).toBe(2);

    // Connecting a 3rd session when maxMcpSessions=2 evicts oldest session (agent-1)
    clock += 100;
    const c3 = await connectClient("agent-3");
    const activityAtCap = server.getExternalAgentActivity();
    expect(activityAtCap.activeMcpClients).toBe(2);
    expect(activityAtCap.clients.some((c) => c.reportedActor === "agent-1")).toBe(false);

    // Advancing past TTL and sweeping closes remaining idle sessions
    clock += 10_000;
    const evicted = await server.sweepIdleMcpSessions();
    expect(evicted).toBe(2);
    expect(server.getExternalAgentActivity().activeMcpClients).toBe(0);

    await Promise.allSettled([c1.close(), c2.close(), c3.close()]);
  });

  it("keeps default MCP sessions alive across a 4h+ wakeup interval and sweeps them after 12h idle TTL", async () => {
    const dir = makeTempDir();
    const baseTs = 1_700_000_000_000;
    let clock = baseTs;
    const now = () => clock;

    const dataFoundation = new TalariaDataFoundation({
      dataDir: dir,
      feed: new FixtureMarketFeed({ bars: [makeBar(baseTs, "49900.0", "50200.0", "50100.0")] }),
      now,
    });
    const core = new DeterministicCore({
      dataFoundation,
      dbPath: path.join(dir, "core_state.sqlite"),
      now,
    });
    const gateway = new PermissionGateway({
      dataFoundation,
      core,
      dbPath: path.join(dir, "gateway.sqlite"),
      now,
    });
    const server = new GatewayServer({
      gateway,
      dataDir: dir,
      port: 0,
      now,
      mcpSessionSweepIntervalMs: 60_000,
    });
    const descriptor = await server.start();
    cleanups.push(async () => {
      await server.stop();
      gateway.close();
      core.close();
      await dataFoundation.close();
    });

    const transport = new StreamableHTTPClientTransport(new URL(descriptor.mcpUrl), {
      requestInit: {
        headers: {
          authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
          "x-talaria-actor": "trader-4h",
        },
      },
    });
    const client = new Client({ name: "trader-4h", version: "1.0.0" });
    await client.connect(transport);
    expect(server.getExternalAgentActivity().activeMcpClients).toBe(1);

    // 4 hours + 5 minutes idle -> session must stay alive
    clock += 4 * 60 * 60_000 + 5 * 60_000;
    expect(await server.sweepIdleMcpSessions()).toBe(0);
    expect(server.getExternalAgentActivity().activeMcpClients).toBe(1);

    // Past 12 hours idle -> session is swept
    clock += 8 * 60 * 60_000;
    expect(await server.sweepIdleMcpSessions()).toBe(1);
    expect(server.getExternalAgentActivity().activeMcpClients).toBe(0);

    await Promise.allSettled([client.close()]);
  });
});
