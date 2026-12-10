/**
 * Integration & contract tests for 3-domain NotificationHub routing,
 * per-receiver domain subscriptions, SQLite persistence, cooldown/recursion guards,
 * HUMAN-only RBAC, and strict isolation from WakeupHub.
 */
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { DeterministicCore } from "@talaria/core";
import { FixtureMarketFeed, TalariaDataFoundation } from "@talaria/data-foundation";
import {
  assertDecimalStr,
  type BarRecord,
  type CoreEvent,
  type NotificationRoutingState,
  type SystemAnomalyRecord,
  type TestNotificationReceiverResult,
} from "@talaria/types";
import { GatewayServer } from "../src/http-server.js";
import {
  NotificationHub,
  NotificationReceiverNotFoundError,
  NotificationValidationError,
} from "../src/notification-hub.js";
import { PermissionGateway } from "../src/permission-gateway.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-notif-hub-"));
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
    volume: assertDecimalStr("10.0"),
    isClosed: true,
  };
}

function makeAnomaly(
  overrides: Partial<SystemAnomalyRecord> & { readonly severity: SystemAnomalyRecord["severity"] },
): SystemAnomalyRecord {
  const { severity, ...rest } = overrides;
  return {
    anomalyId: "anom-1",
    fingerprint: "EXCHANGE_RATE_LIMITED|BINANCE||ws|",
    code: "EXCHANGE_RATE_LIMITED",
    category: "rate_limit",
    severity,
    status: "active",
    sourceLayer: "data-foundation",
    message: "429 Too Many Requests",
    venue: "BINANCE",
    occurrenceCount: 1,
    firstSeenTs: 1_700_000_000_000,
    lastSeenTs: 1_700_000_000_000,
    ...rest,
  };
}

async function startCaptureServer() {
  const received: Array<{
    readonly url: string;
    readonly headers: http.IncomingHttpHeaders;
    readonly body: Record<string, unknown>;
  }> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    received.push({
      url: req.url ?? "/",
      headers: req.headers,
      body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
    });
    res.statusCode = 200;
    res.end("ok");
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    received,
  };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 40));
}

describe("NotificationHub 3-domain routing & per-receiver subscriptions", () => {
  it("routes trading_alerts, ai_updates, and system_health independently with SQLite persistence", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "gateway.sqlite");
    let nowTs = 1_700_000_000_000;
    const emitted: CoreEvent[] = [];
    const requests: Array<{
      readonly url: string;
      readonly domain: string;
      readonly eventType: string;
      readonly body: Record<string, unknown>;
    }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      requests.push({
        url: String(input),
        domain: headers.get("x-talaria-notification-domain") ?? "",
        eventType: headers.get("x-talaria-notification-event") ?? "",
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response("ok", { status: 200 });
    };

    const db1 = new DatabaseSync(dbPath);
    const hub1 = new NotificationHub({
      db: db1,
      now: () => (nowTs += 10),
      emitEvent: (e) => emitted.push(e),
      webhookFetch: mockFetch,
    });

    const updatedState = hub1.updateDesktopConfig({
      domains: { ai_updates: "silent" },
      minHealthSeverity: "warn",
    });
    expect(updatedState.desktop.domains).toEqual({
      trading_alerts: "on",
      ai_updates: "silent",
      system_health: "on",
    });
    expect(emitted.at(-1)).toMatchObject({
      type: "notification.config_updated",
      desktop: updatedState.desktop,
    });

    hub1.createReceiver({
      name: "Signals Hook",
      enabled: true,
      targetUrl: "https://hooks.example.test/signals?sig=redact123",
      domains: ["trading_alerts"],
    });
    hub1.createReceiver({
      name: "Health Hook",
      enabled: true,
      targetUrl: "https://hooks.example.test/health",
      domains: ["system_health"],
      minHealthSeverity: "error",
    });
    hub1.createReceiver({
      name: "AI Hook",
      enabled: true,
      targetUrl: "https://hooks.example.test/ai",
      domains: ["ai_updates"],
    });
    hub1.createReceiver({
      name: "Disabled Hook",
      enabled: false,
      targetUrl: "https://hooks.example.test/disabled",
      domains: ["trading_alerts", "ai_updates", "system_health"],
    });
    hub1.dispose();
    db1.close();

    // Reopen SQLite and verify config + receivers survived restart
    const db2 = new DatabaseSync(dbPath);
    const hub2 = new NotificationHub({
      db: db2,
      now: () => (nowTs += 1_000),
      webhookFetch: mockFetch,
    });
    cleanups.push(() => {
      hub2.dispose();
      db2.close();
    });

    const state = hub2.getState();
    expect(state.desktop.domains.ai_updates).toBe("silent");
    expect(state.desktop.minHealthSeverity).toBe("warn");
    expect(state.receivers.map((r) => r.name)).toEqual([
      "Signals Hook",
      "Health Hook",
      "AI Hook",
      "Disabled Hook",
    ]);

    // 1) alert.triggered -> Signals Hook only
    hub2.handleCoreEvent({
      type: "alert.triggered",
      tsUtc: nowTs,
      trigger: {
        triggerId: "trg-1",
        alertId: "al-1",
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        tsTriggered: nowTs,
        triggerPrice: assertDecimalStr("50100.0"),
        message: "Breakout above 50k",
        snapshotId: "snap-1",
      },
    });

    // 2) AI overlay + HUMAN overlay (only AI new active item -> AI Hook)
    hub2.handleCoreEvent({
      type: "overlay.updated",
      tsUtc: nowTs,
      overlay: {
        overlayId: "ov-ai-1",
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        source: "AI",
        kind: "key_level",
        title: "AI Key Resistance",
        geometry: { kind: "key_level", price: assertDecimalStr("52000.0"), startTs: nowTs },
        lineage: [],
        active: true,
        snapshotId: "snap-1",
        createdTs: nowTs,
        updatedTs: nowTs,
      },
    });
    hub2.handleCoreEvent({
      type: "overlay.updated",
      tsUtc: nowTs,
      overlay: {
        overlayId: "ov-human-1",
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        source: "HUMAN",
        kind: "key_level",
        title: "Human Level",
        geometry: { kind: "key_level", price: assertDecimalStr("49000.0"), startTs: nowTs },
        lineage: [],
        active: true,
        snapshotId: "snap-1",
        createdTs: nowTs,
        updatedTs: nowTs,
      },
    });

    // 3) system.anomaly warn (filtered out by minHealthSeverity="error") & error (delivered to Health Hook)
    hub2.handleCoreEvent({
      type: "system.anomaly",
      tsUtc: nowTs,
      action: "opened",
      anomaly: makeAnomaly({ anomalyId: "a-warn", fingerprint: "fp-warn", severity: "warn" }),
    });
    hub2.handleCoreEvent({
      type: "system.anomaly",
      tsUtc: nowTs,
      action: "opened",
      anomaly: makeAnomaly({ anomalyId: "a-err", fingerprint: "fp-err", severity: "error" }),
    });

    // 4) system.mode_changed LATCHED_STOP -> delivered to Health Hook as critical
    hub2.handleCoreEvent({
      type: "system.mode_changed",
      tsUtc: nowTs,
      previousMode: "ACTIVE",
      nextMode: "LATCHED_STOP",
      actorId: "HUMAN",
      reason: "Manual emergency stop",
    });

    await flushMicrotasks();

    expect(requests.map((r) => [r.url, r.domain, r.eventType])).toEqual([
      [
        "https://hooks.example.test/signals?sig=redact123",
        "trading_alerts",
        "alert.triggered",
      ],
      ["https://hooks.example.test/ai", "ai_updates", "overlay.updated"],
      ["https://hooks.example.test/health", "system_health", "system.anomaly"],
      ["https://hooks.example.test/health", "system_health", "system.mode_changed"],
    ]);

    // Delivery log must strip query secret
    const deliveries = hub2.listDeliveries();
    const signalDelivery = deliveries.find((d) => d.receiverName === "Signals Hook");
    expect(signalDelivery?.targetUrl).toBe("https://hooks.example.test/signals");
    expect(signalDelivery?.status).toBe("DELIVERED");
  });

  it("enforces per-receiver anomaly cooldown, escalation, and self-webhook recursion guard", async () => {
    const dir = makeTempDir();
    const db = new DatabaseSync(path.join(dir, "gateway.sqlite"));
    let nowTs = 1_700_000_000_000;
    const requests: string[] = [];

    const hub = new NotificationHub({
      db,
      now: () => nowTs,
      anomalyCooldownMs: 300_000,
      webhookFetch: async (input) => {
        requests.push(String(input));
        return new Response("ok", { status: 200 });
      },
    });
    cleanups.push(() => {
      hub.dispose();
      db.close();
    });

    hub.createReceiver({
      name: "Ops Hook",
      enabled: true,
      targetUrl: "https://hooks.example.test/ops",
      domains: ["system_health"],
      minHealthSeverity: "error",
    });

    // Self-referential webhook failure anomaly must NEVER trigger another webhook
    hub.handleCoreEvent({
      type: "system.anomaly",
      tsUtc: nowTs,
      action: "opened",
      anomaly: makeAnomaly({
        anomalyId: "self-anom",
        code: "GATEWAY_NOTIFICATION_WEBHOOK_FAILED",
        severity: "critical",
        sourceLayer: "gateway",
        streamKey: "gateway:notification_webhook:nrx-1",
        metadata: { componentId: "gateway:notification_webhook" },
      }),
    });

    // Open error anomaly -> delivers (#1)
    const fp = "EXCHANGE_STALE|BINANCE|BTC-USDT-PERP|feed|";
    hub.handleCoreEvent({
      type: "system.anomaly",
      tsUtc: nowTs,
      action: "opened",
      anomaly: makeAnomaly({ fingerprint: fp, severity: "error" }),
    });

    // Repeat same severity within 5-minute cooldown -> suppressed
    nowTs += 60_000;
    hub.handleCoreEvent({
      type: "system.anomaly",
      tsUtc: nowTs,
      action: "updated",
      anomaly: makeAnomaly({ fingerprint: fp, severity: "error", occurrenceCount: 2 }),
    });

    // Escalate error -> critical within cooldown -> suppressed while cooldown active
    nowTs += 60_000;
    hub.handleCoreEvent({
      type: "system.anomaly",
      tsUtc: nowTs,
      action: "updated",
      anomaly: makeAnomaly({ fingerprint: fp, severity: "critical", occurrenceCount: 3 }),
    });

    // After cooldown expires -> delivers (#2) on escalation error -> critical
    nowTs += 200_000;
    hub.handleCoreEvent({
      type: "system.anomaly",
      tsUtc: nowTs,
      action: "updated",
      anomaly: makeAnomaly({ fingerprint: fp, severity: "error", occurrenceCount: 4 }),
    });
    nowTs += 300_000;
    hub.handleCoreEvent({
      type: "system.anomaly",
      tsUtc: nowTs,
      action: "updated",
      anomaly: makeAnomaly({ fingerprint: fp, severity: "critical", occurrenceCount: 5 }),
    });

    await flushMicrotasks();
    expect(requests).toHaveLength(2);
  });

  it("validates URLs and throws structured errors for missing receivers", () => {
    const dir = makeTempDir();
    const db = new DatabaseSync(path.join(dir, "gateway.sqlite"));
    const hub = new NotificationHub({ db });
    cleanups.push(() => {
      hub.dispose();
      db.close();
    });

    expect(() =>
      hub.createReceiver({
        name: "Bad URL",
        enabled: true,
        targetUrl: "ftp://example.com/hook",
        domains: ["trading_alerts"],
      }),
    ).toThrow(NotificationValidationError);

    expect(() => hub.deleteReceiver("missing-id")).toThrow(NotificationReceiverNotFoundError);
  });

  it("exposes HUMAN-only HTTP API endpoints while keeping WakeupHub isolated", async () => {
    const dir = makeTempDir();
    const baseTs = 1_700_000_000_000;
    const capture = await startCaptureServer();
    const feed = new FixtureMarketFeed({
      bars: [makeBar(baseTs, "49900.0", "50100.0", "50000.0")],
    });
    const dataFoundation = new TalariaDataFoundation({ dataDir: dir, feed });
    await dataFoundation.backfill({ instrumentId: "BTC-USDT-PERP", timeframe: "1m" });
    const core = new DeterministicCore({
      dataFoundation,
      dbPath: path.join(dir, "core_state.sqlite"),
    });
    const gateway = new PermissionGateway({
      dataFoundation,
      core,
      dbPath: path.join(dir, "gateway.sqlite"),
    });
    const server = new GatewayServer({ gateway, dataDir: dir, port: 0 });
    const descriptor = await server.start();
    cleanups.push(async () => {
      await server.stop();
      await gateway.dispose();
      core.close();
      await dataFoundation.close();
    });

    const humanHeaders = {
      authorization: `Bearer ${descriptor.tokens.HUMAN}`,
      "content-type": "application/json",
    };
    const agentHeaders = {
      authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
      "content-type": "application/json",
    };

    // External AI agent must be denied (HUMAN only)
    const denied = await fetch(`${descriptor.baseUrl}/api/notifications/config`, {
      headers: agentHeaders,
    });
    expect(denied.status).toBe(403);

    // HUMAN reads initial state
    const initialRes = await fetch(`${descriptor.baseUrl}/api/notifications/config`, {
      headers: humanHeaders,
    });
    expect(initialRes.status).toBe(200);
    const initialState = (await initialRes.json()) as NotificationRoutingState;
    expect(initialState.desktop.domains).toEqual({
      trading_alerts: "on",
      ai_updates: "on",
      system_health: "on",
    });

    // Update desktop preferences
    const putDesktop = await fetch(`${descriptor.baseUrl}/api/notifications/desktop`, {
      method: "PUT",
      headers: humanHeaders,
      body: JSON.stringify({
        domains: { ai_updates: "off", system_health: "silent" },
        distinctSounds: false,
      }),
    });
    expect(putDesktop.status).toBe(200);
    const afterDesktop = (await putDesktop.json()) as NotificationRoutingState;
    expect(afterDesktop.desktop.domains).toEqual({
      trading_alerts: "on",
      ai_updates: "off",
      system_health: "silent",
    });
    expect(afterDesktop.desktop.distinctSounds).toBe(false);

    // Create webhook receiver with independent domains
    const createRes = await fetch(`${descriptor.baseUrl}/api/notifications/receivers`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({
        name: "Ops Lark Bot",
        enabled: true,
        targetUrl: `${capture.baseUrl}/ops-hook`,
        domains: ["system_health"],
        minHealthSeverity: "warn",
      }),
    });
    expect(createRes.status).toBe(201);
    const afterCreate = (await createRes.json()) as NotificationRoutingState;
    expect(afterCreate.receivers).toHaveLength(1);
    const receiverId = afterCreate.receivers[0]!.receiverId;

    // Update receiver domains
    const updateRes = await fetch(
      `${descriptor.baseUrl}/api/notifications/receivers/${receiverId}`,
      {
        method: "PUT",
        headers: humanHeaders,
        body: JSON.stringify({
          name: "Ops & Trading Hook",
          enabled: true,
          targetUrl: `${capture.baseUrl}/ops-hook`,
          domains: ["trading_alerts", "system_health"],
          minHealthSeverity: "error",
        }),
      },
    );
    expect(updateRes.status).toBe(200);
    const afterUpdate = (await updateRes.json()) as NotificationRoutingState;
    expect(afterUpdate.receivers[0]!.domains).toEqual(["trading_alerts", "system_health"]);

    // Test receiver delivery
    const testRes = await fetch(
      `${descriptor.baseUrl}/api/notifications/receivers/${receiverId}/test`,
      {
        method: "POST",
        headers: humanHeaders,
        body: JSON.stringify({ domain: "system_health" }),
      },
    );
    expect(testRes.status).toBe(200);
    const testBody = (await testRes.json()) as TestNotificationReceiverResult;
    expect(testBody.delivery.status).toBe("DELIVERED");
    expect(testBody.delivery.domain).toBe("system_health");
    expect(capture.received).toHaveLength(1);
    expect(capture.received[0]!.url).toBe("/ops-hook");
    expect(capture.received[0]!.headers["x-talaria-notification-domain"]).toBe("system_health");
    expect(capture.received[0]!.body).toMatchObject({
      domain: "system_health",
      eventType: "notification.test",
    });

    // WakeupHub must remain completely untouched
    const wakeupState = await gateway.getWebhookState({ principal: "HUMAN", actorId: "human" });
    expect(wakeupState.config.enabled).toBe(false);
    expect(wakeupState.deliveries).toEqual([]);

    // Delete receiver
    const deleteRes = await fetch(
      `${descriptor.baseUrl}/api/notifications/receivers/${receiverId}`,
      {
        method: "DELETE",
        headers: humanHeaders,
      },
    );
    expect(deleteRes.status).toBe(200);
    const afterDelete = (await deleteRes.json()) as NotificationRoutingState;
    expect(afterDelete.receivers).toHaveLength(0);
  });
});
