/**
 * Contract & integration tests for Ticket 04: Unified WakeupEvent Hub,
 * SCRIPT alert trigger emission, /ws/events broadcasts, HTTP/MCP active focus,
 * and non-blocking audited HTTP POST Webhook dispatch.
 * Provenance: Ticket 04 (Part 4), spec.md §2, ADR-0009.
 * Scale: medium | Kind: spec
 */
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  assertDecimalStr,
  type AlertRule,
  type BarRecord,
  type CoreEvent,
  type WakeupEvent,
  type WakeupFocusState,
  type WebhookState,
} from "@talaria/types";
import { FixtureMarketFeed, TalariaDataFoundation } from "@talaria/data-foundation";
import { DeterministicCore } from "@talaria/core";
import { PermissionGateway } from "../src/permission-gateway.js";
import { GatewayServer } from "../src/http-server.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-wakeup-test-"));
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
    volume: assertDecimalStr("15.0"),
    isClosed: true,
  };
}

async function setupWakeupServer(options: { readonly dir?: string } = {}) {
  const dir = options.dir ?? makeTempDir();
  const baseTs = 1_700_000_000_000;
  const feed = new FixtureMarketFeed({
    bars: [
      makeBar(baseTs, "49900.0", "50100.0", "50000.0"),
      makeBar(baseTs + 60_000, "50000.0", "50250.0", "50200.0"),
      makeBar(baseTs + 120_000, "50150.0", "50450.0", "50400.0"),
    ],
  });
  let clock = baseTs + 240_000;
  const now = () => {
    clock += 1_000;
    return clock;
  };

  const dataFoundation = new TalariaDataFoundation({
    dataDir: dir,
    feed,
    now,
  });
  await dataFoundation.backfill({
    instrumentId: "BTC-USDT-PERP",
    timeframe: "1m",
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
  });
  const descriptor = await server.start();

  cleanups.push(async () => {
    await server.stop();
    await gateway.dispose();
    core.close();
    await dataFoundation.close();
  });

  return { dir, baseTs, dataFoundation, core, gateway, server, descriptor };
}

async function waitFor<T>(
  predicate: () => T | null | undefined | false | Promise<T | null | undefined | false>,
  timeoutMs = 3_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw lastError instanceof Error ? lastError : new Error("Timed out waiting for condition");
}

describe("Ticket 04: Unified WakeupEvent Hub, SCRIPT alert emission, WS & Webhook", () => {
  it("freezes BACKTEST vs LIVE snapshots on HUMAN triggers, broadcasts over /ws/events, and runs lifecycle", async () => {
    const { baseTs, descriptor } = await setupWakeupServer();
    const humanHeaders = {
      authorization: `Bearer ${descriptor.tokens.HUMAN}`,
      "content-type": "application/json",
    };
    const agentHeaders = {
      authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
      "content-type": "application/json",
    };

    // Initial focus is IDLE
    const emptyFocusRes = await fetch(`${descriptor.baseUrl}/api/wakeups/focus`, {
      headers: humanHeaders,
    });
    expect(emptyFocusRes.status).toBe(200);
    const emptyFocus = (await emptyFocusRes.json()) as WakeupFocusState;
    expect(emptyFocus.status).toBe("IDLE");
    expect(emptyFocus.activeWakeup).toBeNull();

    // Subscribe to /ws/events as EXTERNAL_AGENT
    const ws = new WebSocket(`${descriptor.wsUrl}?token=${descriptor.tokens.EXTERNAL_AGENT}`);
    const receivedEvents: CoreEvent[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.on("message", (raw) => {
      receivedEvents.push(JSON.parse(String(raw)) as CoreEvent);
    });
    cleanups.push(() => ws.close());

    // 1. Trigger BACKTEST bar_range wakeup (bars 0..1) even if cutoffTs tries to look into future
    const backtestRes = await fetch(`${descriptor.baseUrl}/api/wakeups`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        analysisMode: "BACKTEST",
        cutoffTs: baseTs + 999_000,
        anchor: {
          kind: "bar_range",
          startTs: baseTs,
          endTs: baseTs + 60_000,
          barCount: 2,
          label: "Bar 0 ~ Bar 1",
        },
        note: "Inspect breakout without lookahead",
      }),
    });
    expect(backtestRes.status).toBe(201);
    const backtestData = (await backtestRes.json()) as {
      wakeup: WakeupEvent;
      snapshotId: string;
      webhookQueued: boolean;
    };
    expect(backtestData.wakeup.source).toBe("HUMAN");
    expect(backtestData.wakeup.analysisMode).toBe("BACKTEST");
    expect(backtestData.wakeup.status).toBe("WAITING_AGENT");
    expect(backtestData.wakeup.cutoffTs).toBe(baseTs + 60_000);
    expect(backtestData.webhookQueued).toBe(false);

    // Snapshot bound to BACKTEST wakeup must NOT include bar 2 (whose tsAvailable is baseTs + 180_000)
    const snapRes = await fetch(`${descriptor.baseUrl}/api/snapshots/${backtestData.snapshotId}`, {
      headers: humanHeaders,
    });
    expect(snapRes.status).toBe(200);
    const snap = (await snapRes.json()) as { cutoffTs: number; barCount: number };
    expect(snap.cutoffTs).toBe(baseTs + 60_000);
    expect(snap.barCount).toBe(1);

    // WS received wakeup.created
    const wsCreated = await waitFor(() =>
      receivedEvents.find(
        (e): e is Extract<CoreEvent, { type: "wakeup.created" }> =>
          e.type === "wakeup.created" && e.wakeup.wakeupId === backtestData.wakeup.wakeupId,
      ),
    );
    expect(wsCreated.wakeup.snapshotId).toBe(backtestData.snapshotId);

    // 2. EXTERNAL_AGENT reads active focus without pasting -> transitions to READ_BY_AGENT
    const agentFocusRes = await fetch(`${descriptor.baseUrl}/api/wakeups/focus`, {
      headers: agentHeaders,
    });
    expect(agentFocusRes.status).toBe(200);
    const agentFocus = (await agentFocusRes.json()) as WakeupFocusState;
    expect(agentFocus.status).toBe("READ_BY_AGENT");
    expect(agentFocus.activeWakeup?.wakeupId).toBe(backtestData.wakeup.wakeupId);
    expect(agentFocus.activeWakeup?.readBy).toBe("external_agent");

    // WS received wakeup.updated (READ_BY_AGENT)
    await waitFor(() =>
      receivedEvents.some(
        (e) =>
          e.type === "wakeup.updated" &&
          e.wakeup.wakeupId === backtestData.wakeup.wakeupId &&
          e.wakeup.status === "READ_BY_AGENT",
      ),
    );

    // 3. EXTERNAL_AGENT completes the wakeup -> COMPLETED; backward transition rejected with 409
    const completeRes = await fetch(
      `${descriptor.baseUrl}/api/wakeups/${backtestData.wakeup.wakeupId}`,
      {
        method: "PATCH",
        headers: agentHeaders,
        body: JSON.stringify({
          status: "COMPLETED",
          resultSummary: "Support confirmed",
        }),
      },
    );
    expect(completeRes.status).toBe(200);
    const completed = (await completeRes.json()) as WakeupEvent;
    expect(completed.status).toBe("COMPLETED");
    expect(completed.resultSummary).toBe("Support confirmed");

    const revertRes = await fetch(
      `${descriptor.baseUrl}/api/wakeups/${backtestData.wakeup.wakeupId}`,
      {
        method: "PATCH",
        headers: agentHeaders,
        body: JSON.stringify({ status: "READ_BY_AGENT" }),
      },
    );
    expect(revertRes.status).toBe(409);

    // 4. Security boundaries: EXTERNAL_AGENT cannot trigger manual HUMAN wakeup or modify webhook
    const spoofTrigger = await fetch(`${descriptor.baseUrl}/api/wakeups`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        analysisMode: "LIVE",
        anchor: {
          kind: "single_bar",
          startTs: baseTs,
          endTs: baseTs,
          barCount: 1,
          label: "Spoof",
        },
      }),
    });
    expect(spoofTrigger.status).toBe(403);

    const spoofWebhook = await fetch(`${descriptor.baseUrl}/api/wakeups/webhook`, {
      method: "PUT",
      headers: agentHeaders,
      body: JSON.stringify({ enabled: true, targetUrl: "http://127.0.0.1:9999/evil" }),
    });
    expect(spoofWebhook.status).toBe(403);
  });

  it("automatically emits SCRIPT WakeupEvent from built-in alert triggers and dispatches non-blocking audited Webhooks", async () => {
    const dir = makeTempDir();
    const { baseTs, core, gateway, descriptor } = await setupWakeupServer({ dir });

    const humanHeaders = {
      authorization: `Bearer ${descriptor.tokens.HUMAN}`,
      "content-type": "application/json",
    };

    // Start local webhook HTTP receiver
    const receivedWebhooks: Array<{ headers: http.IncomingHttpHeaders; body: unknown }> = [];
    const webhookServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk as Buffer));
      req.on("end", () => {
        receivedWebhooks.push({
          headers: req.headers,
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
        });
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => webhookServer.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          webhookServer.close(() => resolve());
        }),
    );
    const whAddr = webhookServer.address();
    if (!whAddr || typeof whAddr === "string") {
      throw new Error("Expected webhook server port");
    }
    const webhookUrl = `http://127.0.0.1:${whAddr.port}/talaria-hook?secret=topsecret`;

    // Reject invalid URL
    const badWhRes = await fetch(`${descriptor.baseUrl}/api/wakeups/webhook`, {
      method: "PUT",
      headers: humanHeaders,
      body: JSON.stringify({ enabled: true, targetUrl: "ftp://invalid.local/hook" }),
    });
    expect(badWhRes.status).toBe(400);

    // Enable valid HTTP webhook
    const setWhRes = await fetch(`${descriptor.baseUrl}/api/wakeups/webhook`, {
      method: "PUT",
      headers: humanHeaders,
      body: JSON.stringify({ enabled: true, targetUrl: webhookUrl, timeoutMs: 2000 }),
    });
    expect(setWhRes.status).toBe(200);
    const whState = (await setWhRes.json()) as WebhookState;
    expect(whState.config.enabled).toBe(true);

    // Create a price alert rule and evaluate ticks to fire it
    const rule: AlertRule = {
      alertId: "alert-script-wakeup",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      name: "Cross 50500",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("50500.0") },
      enabled: true,
      cooldownMs: 60_000,
      createdTs: baseTs,
      updatedTs: baseTs,
    };
    await core.upsertAlertRule(rule);

    await core.processMarketTick({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: baseTs + 180_000,
      tsAvailable: baseTs + 240_000,
      bar: makeBar(baseTs + 180_000, "50200.0", "50450.0", "50400.0"),
      isBarClosed: true,
    });
    await core.processMarketTick({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: baseTs + 240_000,
      tsAvailable: baseTs + 300_000,
      bar: makeBar(baseTs + 240_000, "50400.0", "50700.0", "50600.0"),
      isBarClosed: true,
    });

    // Unified wakeup list & active focus immediately contain the SCRIPT wakeup bound to ALERT_TRIGGER snapshot
    const listRes = await fetch(`${descriptor.baseUrl}/api/wakeups`, { headers: humanHeaders });
    expect(listRes.status).toBe(200);
    const wakeups = (await listRes.json()) as WakeupEvent[];
    expect(wakeups.length).toBeGreaterThanOrEqual(1);
    const scriptWakeup = wakeups[0]!;
    expect(scriptWakeup.source).toBe("SCRIPT");
    expect(scriptWakeup.alertId).toBe("alert-script-wakeup");
    expect(scriptWakeup.status).toBe("WAITING_AGENT");
    expect(scriptWakeup.analysisMode).toBe("LIVE");

    const snapRes = await fetch(`${descriptor.baseUrl}/api/snapshots/${scriptWakeup.snapshotId}`, {
      headers: humanHeaders,
    });
    const snap = (await snapRes.json()) as { reason: string };
    expect(snap.reason).toBe("ALERT_TRIGGER");

    // Webhook receiver gets non-blocking POST
    await waitFor(() => receivedWebhooks.length >= 1);
    const delivered = receivedWebhooks[0]!;
    expect(delivered.headers["x-talaria-wakeup-id"]).toBe(scriptWakeup.wakeupId);
    expect(delivered.headers["x-talaria-wakeup-source"]).toBe("SCRIPT");
    expect((delivered.body as { wakeup: WakeupEvent }).wakeup.wakeupId).toBe(
      scriptWakeup.wakeupId,
    );

    // Webhook delivery recorded and audited without leaking query secret
    await waitFor(async () => {
      const state = await gateway.getWebhookState({ principal: "HUMAN", actorId: "h" });
      return state.deliveries.some(
        (d) => d.wakeupId === scriptWakeup.wakeupId && d.status === "DELIVERED",
      );
    });
    const audits = await gateway.listAuditRecords(
      { principal: "HUMAN", actorId: "h" },
      { limit: 20 },
    );
    const webhookAudit = audits.find((a) => a.action === "wakeup.webhook");
    expect(webhookAudit).toBeDefined();
    expect(webhookAudit?.decision).toBe("ALLOW");
    expect(webhookAudit?.reason).not.toContain("topsecret");

    // Failure case: point webhook to closed port; trigger HUMAN wakeup must succeed immediately without blocking
    const deadServer = http.createServer();
    await new Promise<void>((resolve) => deadServer.listen(0, "127.0.0.1", () => resolve()));
    const deadPort = (deadServer.address() as { port: number }).port;
    await new Promise<void>((resolve) => deadServer.close(() => resolve()));

    await gateway.setWebhookConfig(
      { principal: "HUMAN", actorId: "h" },
      { enabled: true, targetUrl: `http://127.0.0.1:${deadPort}/down`, timeoutMs: 800 },
    );

    const t0 = Date.now();
    const humanTrigger = await gateway.triggerWakeup(
      { principal: "HUMAN", actorId: "h" },
      {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        analysisMode: "LIVE",
        anchor: {
          kind: "single_bar",
          startTs: baseTs + 240_000,
          endTs: baseTs + 240_000,
          barCount: 1,
          label: "Latest bar",
        },
      },
    );
    expect(Date.now() - t0).toBeLessThan(500);
    expect(humanTrigger.webhookQueued).toBe(true);

    await waitFor(async () => {
      const state = await gateway.getWebhookState({ principal: "HUMAN", actorId: "h" });
      return state.deliveries.some(
        (d) => d.wakeupId === humanTrigger.wakeup.wakeupId && d.status === "FAILED",
      );
    });
    const failAudits = await gateway.listAuditRecords(
      { principal: "HUMAN", actorId: "h" },
      { decision: "DENY", limit: 20 },
    );
    expect(failAudits.some((a) => a.action === "wakeup.webhook")).toBe(true);
  });

  it("preserves unread HUMAN wakeup focus when a background SCRIPT alert fires concurrently", async () => {
    const dir = makeTempDir();
    const { baseTs, core, gateway, descriptor } = await setupWakeupServer({ dir });

    const humanCtx = { principal: "HUMAN" as const, actorId: "h" };
    const humanTrigger = await gateway.triggerWakeup(humanCtx, {
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      analysisMode: "BACKTEST",
      anchor: {
        kind: "single_bar",
        startTs: baseTs + 120_000,
        endTs: baseTs + 120_000,
        barCount: 1,
        label: "Human focus",
      },
      note: "Check BTC swing",
    });

    const rule: AlertRule = {
      alertId: "alert-preserve-human",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      name: "Background alert",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("50500.0") },
      enabled: true,
      cooldownMs: 60_000,
      createdTs: baseTs,
      updatedTs: baseTs,
    };
    await core.upsertAlertRule(rule);

    await core.processMarketTick({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: baseTs + 180_000,
      tsAvailable: baseTs + 240_000,
      bar: makeBar(baseTs + 180_000, "50200.0", "50450.0", "50400.0"),
      isBarClosed: true,
    });
    await core.processMarketTick({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: baseTs + 240_000,
      tsAvailable: baseTs + 300_000,
      bar: makeBar(baseTs + 240_000, "50400.0", "50700.0", "50600.0"),
      isBarClosed: true,
    });

    // SCRIPT wakeup is queued, while active focus remains on the unread HUMAN wakeup!
    const focus = await gateway.getActiveWakeupFocus({ principal: "HUMAN", actorId: "h" });
    expect(focus.activeWakeup?.wakeupId).toBe(humanTrigger.wakeup.wakeupId);
    expect(focus.activeWakeup?.source).toBe("HUMAN");
    expect(focus.waitingCount).toBeGreaterThanOrEqual(2);

    const allWakeups = await gateway.listWakeupEvents(humanCtx, { limit: 10 });
    expect(allWakeups.some((w) => w.source === "SCRIPT" && w.alertId === "alert-preserve-human")).toBe(
      true,
    );

    // Once HUMAN focus is completed, subsequent SCRIPT alert sets active focus normally
    await gateway.updateWakeupStatus(
      { principal: "EXTERNAL_AGENT", actorId: "agent" },
      humanTrigger.wakeup.wakeupId,
      { status: "COMPLETED", resultSummary: "Done" },
    );

    await core.upsertAlertRule({
      ...rule,
      alertId: "alert-takes-focus",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("50750.0") },
    });
    await core.processMarketTick({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: baseTs + 300_000,
      tsAvailable: baseTs + 360_000,
      bar: makeBar(baseTs + 300_000, "50600.0", "50900.0", "50800.0"),
      isBarClosed: true,
    });
    const nextFocus = await gateway.getActiveWakeupFocus({ principal: "HUMAN", actorId: "h" });
    expect(nextFocus.activeWakeup?.source).toBe("SCRIPT");
    expect(nextFocus.activeWakeup?.alertId).toBe("alert-takes-focus");
    expect(descriptor.baseUrl).toContain("127.0.0.1");
  });
});
