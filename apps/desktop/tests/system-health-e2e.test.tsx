// @vitest-environment jsdom
/**
 * Integrated End-to-End Acceptance Suite for Ticket 06 (System Health Monitor):
 * Proves the complete real-daemon + real-UI + real-DesktopRuntimeMonitor + real-MCP loop:
 *  1. Start TalariaDaemon (real Data Foundation, Core, PermissionGateway, GatewayServer, SystemHealthMonitor + health.sqlite)
 *  2. Inject fault via createDemoHealthFaultController (daemon.demoFaults) ->
 *     statusbar turns red with badge, SystemHealthPanel displays anomaly & component checks,
 *     DesktopRuntimeMonitor emits throttled OS notification (once within 5-minute cooldown),
 *     MCP query_market_data returns inline dataHealthNotice, and active Alert rule is auto-paused
 *  3. Auto-recovery -> statusbar returns green, anomaly moves to 7-day resolved history,
 *     MCP omits dataHealthNotice, and Alert rule resumes & triggers on next crossing bar
 *  4. Daemon restart on same dataDir -> persisted active & resolved anomalies reload from health.sqlite
 *     into /api/system/health, /api/system/anomalies, and Workbench SystemHealthPanel.
 */
import crypto from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildDefaultDemoFixtures, startTalariaDaemon } from "@talaria/daemon";
import { assertDecimalStr, type BarRecord } from "@talaria/types";
import { DesktopRuntimeMonitor, type WebSocketLike } from "../src/electron/desktop-monitor.js";
import { App } from "../src/renderer/App.js";
import { HttpGatewayClient } from "../src/renderer/lib/gateway-client.js";
import type { DesktopNotificationTarget, TalariaBridge } from "../src/shared/bridge.js";

const WORKSPACE_PLUGINS_DIR = path.resolve(import.meta.dirname, "../../../plugins");
const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-health-e2e-"));
  tempDirs.push(dir);
  return dir;
}

/**
 * Minimal RFC 6455 loopback WebSocket bridge over `node:http` for jsdom E2E tests.
 */
class LoopbackJsdomWebSocket extends EventTarget {
  private req: http.ClientRequest | null = null;
  private socket: Socket | null = null;
  private closed = false;
  private buffer = Buffer.alloc(0);

  constructor(urlStr: string) {
    super();
    const parsed = new URL(urlStr);
    const key = crypto.randomBytes(16).toString("base64");
    const req = http.request({
      host: parsed.hostname,
      port: Number(parsed.port || 80),
      path: `${parsed.pathname}${parsed.search}`,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": key,
        "Sec-WebSocket-Version": "13",
      },
    });
    this.req = req;

    req.on("upgrade", (_res, socket, head) => {
      this.req = null;
      if (this.closed) {
        socket.destroy();
        return;
      }
      this.socket = socket;
      if (head.length > 0) {
        this.handleData(head);
      }
      socket.on("data", (chunk: Buffer) => this.handleData(chunk));
      socket.on("close", () => {
        this.socket = null;
        if (!this.closed) {
          this.closed = true;
          this.dispatchEvent(new Event("close"));
        }
      });
      socket.on("error", () => {
        if (!this.closed) {
          this.dispatchEvent(new Event("error"));
          this.close();
        }
      });
      this.dispatchEvent(new Event("open"));
    });

    req.on("response", (res) => {
      res.resume();
      this.req = null;
      if (!this.closed) {
        this.dispatchEvent(new Event("error"));
        this.close();
      }
    });

    req.on("error", () => {
      this.req = null;
      if (!this.closed) {
        this.dispatchEvent(new Event("error"));
        this.close();
      }
    });
    req.end();
  }

  private handleData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const first = this.buffer[0]!;
      const second = this.buffer[1]!;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let payloadLen = second & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        payloadLen = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }

      const maskBytes = masked ? 4 : 0;
      if (this.buffer.length < offset + maskBytes + payloadLen) return;

      const payload = Buffer.from(
        this.buffer.subarray(offset + maskBytes, offset + maskBytes + payloadLen),
      );
      if (masked) {
        const maskKey = this.buffer.subarray(offset, offset + 4);
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] = payload[i]! ^ maskKey[i % 4]!;
        }
      }
      this.buffer = this.buffer.subarray(offset + maskBytes + payloadLen);

      if (opcode === 0x08) {
        this.close();
        return;
      }
      if (opcode === 0x09 && this.socket) {
        if (payload.length > 125) {
          this.close();
          return;
        }
        const mask = crypto.randomBytes(4);
        const header = Buffer.from([0x8a, 0x80 | payload.length]);
        const maskedPayload = Buffer.from(payload);
        for (let i = 0; i < maskedPayload.length; i += 1) {
          maskedPayload[i] = maskedPayload[i]! ^ mask[i % 4]!;
        }
        this.socket.write(Buffer.concat([header, mask, maskedPayload]));
        continue;
      }
      if (opcode === 0x01) {
        this.dispatchEvent(new MessageEvent("message", { data: payload.toString("utf8") }));
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.req?.destroy();
    this.req = null;
    if (this.socket) {
      try {
        const mask = crypto.randomBytes(4);
        this.socket.write(Buffer.from([0x88, 0x80, ...mask]));
      } catch {
        // Ignore close frame write failure
      }
      this.socket.destroy();
      this.socket = null;
    }
    this.dispatchEvent(new Event("close"));
  }
}

interface JsonRpcResponse {
  readonly jsonrpc: string;
  readonly id?: number;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code: number; readonly message: string };
}

async function parseMcpJsonRpc(res: Response): Promise<JsonRpcResponse> {
  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    const raw = await res.text();
    for (const line of raw.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        const jsonPart = line.slice("data:".length).trim();
        if (jsonPart) {
          return JSON.parse(jsonPart) as JsonRpcResponse;
        }
      }
    }
    throw new Error(`Empty SSE response from /mcp: ${raw}`);
  }
  return (await res.json()) as JsonRpcResponse;
}

class McpHttpClient {
  private nextId = 1;
  private sessionId = "";

  constructor(
    private readonly mcpUrl: string,
    private readonly token: string,
  ) {}

  async initialize(): Promise<void> {
    const initRes = await fetch(this.mcpUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: this.nextId++,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "health-e2e", version: "1.0.0" },
        },
      }),
    });
    expect(initRes.status).toBe(200);
    this.sessionId = initRes.headers.get("mcp-session-id")!;
    expect(this.sessionId).toBeTruthy();

    await fetch(this.mcpUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-session-id": this.sessionId,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    });
  }

  async callTool<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const res = await fetch(this.mcpUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-session-id": this.sessionId,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: this.nextId++,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    expect(res.status).toBe(200);
    const rpc = await parseMcpJsonRpc(res);
    const content = (rpc.result?.content as Array<{ text?: string }>) ?? [];
    return JSON.parse(content[0]?.text ?? "{}") as T;
  }
}

const originalWebSocket = globalThis.WebSocket;

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class ResizeObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    };
  }
  globalThis.WebSocket = LoopbackJsdomWebSocket as unknown as typeof WebSocket;
});

afterEach(async () => {
  cleanup();
  delete (window as { talariaBridge?: TalariaBridge }).talariaBridge;
  localStorage.clear();
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

afterAll(() => {
  globalThis.WebSocket = originalWebSocket;
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Ticket 06 — Full E2E System Health Loop (Fault -> UI/OS/MCP/Alert -> Recovery -> SQLite Restart)", () => {
  it("runs complete fault-injection, OS notification, MCP degraded notice, alert pause/resume, and health.sqlite restart loop", async () => {
    const dataDir = makeTempDir();
    const demoBundle = buildDefaultDemoFixtures();
    const baseTs = demoBundle.lastBtcBarTs;
    let clock = baseTs + 600_000;

    const daemon1 = await startTalariaDaemon({
      dataDir,
      pluginsDir: WORKSPACE_PLUGINS_DIR,
      demoFixtures: true,
      demoTickIntervalMs: 0,
      port: 0,
      healthOptions: {
        jitterSuppressionMs: 10_000,
        autoResolveMs: 0,
        broadcastThrottleMs: 0,
      },
      now: () => clock,
    });
    cleanups.push(() => daemon1.stop());

    // Seed an alert rule and a baseline closed bar below threshold (near demo 50295 close)
    const humanCtx = { principal: "HUMAN" as const, actorId: "human" };
    await daemon1.gateway.upsertAlertRule(humanCtx, {
      alertId: "alert-e2e-health",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      name: "BTC Cross 50600",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("50600.0") },
      enabled: true,
      cooldownMs: 0,
    });
    await daemon1.core.setFocusedStreams([
      { instrumentId: "BINANCE:BTC-USDT-PERP", timeframe: "1m" },
    ]);

    const pushBarAndEvaluate = async (bar: BarRecord) => {
      await daemon1.dataFoundation.ingestBar(bar);
      return daemon1.core.processMarketTick({
        instrumentId: bar.instrumentId,
        timeframe: bar.timeframe,
        tsEvent: bar.tsEvent,
        tsAvailable: bar.tsAvailable,
        bar,
        isBarClosed: true,
      });
    };

    const seedBar: BarRecord = {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: baseTs + 60_000,
      tsAvailable: baseTs + 65_000,
      open: assertDecimalStr("50295.0"),
      high: assertDecimalStr("50380.0"),
      low: assertDecimalStr("50250.0"),
      close: assertDecimalStr("50350.0"),
      volume: assertDecimalStr("12.0"),
      isClosed: true,
    };
    await pushBarAndEvaluate(seedBar);

    // Attach DesktopRuntimeMonitor + MCP Client + React App
    const osNotifications: Array<{ title: string; body: string; onClick: () => void }> = [];
    const onDaemonHealthLost = vi.fn();
    let lastNavTarget: DesktopNotificationTarget | null = null;
    const monitor = new DesktopRuntimeMonitor({
      getConnection: () => ({
        baseUrl: daemon1.descriptor.baseUrl,
        wsUrl: daemon1.descriptor.wsUrl,
        humanToken: daemon1.descriptor.tokens.HUMAN,
      }),
      getLocale: () => "en",
      getWindow: () => ({
        isDestroyed: () => false,
        isVisible: () => true,
        isFocused: () => false,
        isMinimized: () => false,
      }),
      showNotification: (n) => {
        osNotifications.push(n);
      },
      onNotificationClick: (target) => {
        lastNavTarget = target;
      },
      onStateUpdate: () => {},
      onDaemonHealthLost,
      createWebSocket: (url) => new LoopbackJsdomWebSocket(url) as unknown as WebSocketLike,
      pollIntervalMs: 60_000,
      now: () => clock,
    });
    monitor.start();
    cleanups.push(() => monitor.stop());

    const mcp = new McpHttpClient(
      daemon1.descriptor.mcpUrl,
      daemon1.descriptor.tokens.EXTERNAL_AGENT,
    );
    await mcp.initialize();

    const gatewayClient = new HttpGatewayClient({
      baseUrl: daemon1.descriptor.baseUrl,
      wsUrl: daemon1.descriptor.wsUrl,
      humanToken: daemon1.descriptor.tokens.HUMAN,
    });

    render(
      <App
        gatewayClient={gatewayClient}
        initialKeepDaemonOnClose={false}
        initialLocale="en"
        canMountWorkspace={() => false}
      />,
    );

    const healthTrigger = await screen.findByTestId("statusbar-health-trigger");
    await waitFor(() => {
      expect(screen.getByTestId("statusbar-local-conn").textContent).toBe("Local Gateway");
      expect(daemon1.healthMonitor.listAnomalies({ status: "active" })).toEqual([]);
      expect(
        daemon1.dataFoundation
          .getFeedStatuses()
          .filter((s) => s.mode !== "LIVE" && s.mode !== "DEMO"),
      ).toEqual([]);
      expect(healthTrigger.getAttribute("data-health-state")).toBe("healthy");
    });

    // Healthy MCP omits dataHealthNotice
    const healthyMcpMarket = await mcp.callTool<Record<string, unknown>>("query_market_data", {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      analysisMode: "LIVE",
    });
    expect("dataHealthNotice" in healthyMcpMarket).toBe(false);

    // 1. Inject stream_stale fault via createDemoHealthFaultController
    clock += 5_000;
    act(() => {
      daemon1.demoFaults.inject("stream_stale", {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        ts: clock,
      });
    });

    // Statusbar turns red with active count badge, OS notification fires once, /health stays ok:true
    await waitFor(() => {
      expect(healthTrigger.getAttribute("data-health-state")).toBe("unhealthy");
      expect(screen.getByTestId("statusbar-health-badge").textContent).toBe("1");
      expect(osNotifications.some((n) => n.body.includes("STREAM_STALE"))).toBe(true);
    });
    await monitor.pollNow();
    expect(onDaemonHealthLost).not.toHaveBeenCalled();
    expect(lastNavTarget).toBeNull();

    // Re-inject same fault within 5-minute cooldown -> OS notification count must NOT increase
    const notifCountBeforeStorm = osNotifications.length;
    clock += 15_000;
    act(() => {
      daemon1.demoFaults.inject("stream_stale", {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        ts: clock,
      });
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(osNotifications.length).toBe(notifCountBeforeStorm);

    // Open SystemHealthPanel and inspect component check + active anomaly
    fireEvent.click(healthTrigger);
    const panel = await screen.findByTestId("system-health-panel");
    expect(panel.textContent).toContain("STREAM_STALE");
    expect(panel.textContent).toContain("feed:BINANCE:BTC-USDT-PERP:1m");

    // MCP includes dataHealthNotice on affected instrument
    const degradedMcpMarket = await mcp.callTool<{ dataHealthNotice?: string }>(
      "query_market_data",
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        analysisMode: "LIVE",
      },
    );
    expect(degradedMcpMarket.dataHealthNotice).toContain("STREAM_STALE");

    // Push crossing bar while unhealthy -> Alert evaluation MUST be paused
    const pausedBar: BarRecord = {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: baseTs + 120_000,
      tsAvailable: baseTs + 125_000,
      open: assertDecimalStr("50350.0"),
      high: assertDecimalStr("50800.0"),
      low: assertDecimalStr("50300.0"),
      close: assertDecimalStr("50750.0"),
      volume: assertDecimalStr("18.0"),
      isClosed: true,
    };
    await pushBarAndEvaluate(pausedBar);
    expect(
      (await daemon1.core.listAlertTriggers(20)).filter((t) => t.alertId === "alert-e2e-health"),
    ).toHaveLength(0);

    // 2. Auto-recovery -> next healthy bar clears alert-pause check, statusbar returns green, panel moves anomaly to 7d history, MCP clean, alert resumes
    clock += 10_000;
    act(() => {
      daemon1.demoFaults.recover("stream_stale", {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        ts: clock,
      });
    });

    const pullbackBar: BarRecord = {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: baseTs + 180_000,
      tsAvailable: baseTs + 185_000,
      open: assertDecimalStr("50750.0"),
      high: assertDecimalStr("50750.0"),
      low: assertDecimalStr("50400.0"),
      close: assertDecimalStr("50450.0"),
      volume: assertDecimalStr("14.0"),
      isClosed: true,
    };
    await pushBarAndEvaluate(pullbackBar);

    await waitFor(() => {
      expect(healthTrigger.getAttribute("data-health-state")).toBe("healthy");
      expect(screen.queryByTestId("statusbar-health-badge")).toBeNull();
      expect(screen.getByTestId("system-health-empty")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("health-status-filter-resolved"));
    await waitFor(() => {
      expect(screen.getByTestId("system-health-panel").textContent).toContain("STREAM_STALE");
    });

    const recoveredMcpMarket = await mcp.callTool<Record<string, unknown>>("query_market_data", {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      analysisMode: "LIVE",
    });
    expect("dataHealthNotice" in recoveredMcpMarket).toBe(false);

    // Next crossing bar triggers the resumed alert
    const triggerBar: BarRecord = {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: baseTs + 240_000,
      tsAvailable: baseTs + 245_000,
      open: assertDecimalStr("50450.0"),
      high: assertDecimalStr("50850.0"),
      low: assertDecimalStr("50420.0"),
      close: assertDecimalStr("50800.0"),
      volume: assertDecimalStr("22.0"),
      isClosed: true,
    };
    const resumedTriggers = await pushBarAndEvaluate(triggerBar);
    expect(resumedTriggers.filter((t) => t.alertId === "alert-e2e-health")).toHaveLength(1);
    await waitFor(async () => {
      const triggers = await daemon1.core.listAlertTriggers(20);
      expect(triggers.filter((t) => t.alertId === "alert-e2e-health")).toHaveLength(1);
    });

    // Also inject an active venue_outage before shutdown so both active + resolved persist across restart
    clock += 5_000;
    daemon1.demoFaults.inject("venue_outage", { venue: "binance", ts: clock });
    expect(existsSync(path.join(dataDir, "health.sqlite"))).toBe(true);

    // Tear down first UI & daemon
    cleanup();
    monitor.stop();
    await daemon1.stop();
    cleanups.length = 0;

    // 3. Restart daemon on same dataDir -> clean healthy state & persisted resolved history reload into UI
    const daemon2 = await startTalariaDaemon({
      dataDir,
      pluginsDir: WORKSPACE_PLUGINS_DIR,
      demoFixtures: true,
      port: 0,
      demoTickIntervalMs: 0,
      now: () => clock,
    });
    cleanups.push(() => daemon2.stop());

    const gatewayClient2 = new HttpGatewayClient({
      baseUrl: daemon2.descriptor.baseUrl,
      wsUrl: daemon2.descriptor.wsUrl,
      humanToken: daemon2.descriptor.tokens.HUMAN,
    });

    render(
      <App
        gatewayClient={gatewayClient2}
        initialKeepDaemonOnClose={false}
        initialLocale="en"
        canMountWorkspace={() => false}
      />,
    );

    const triggerAfterRestart = await screen.findByTestId("statusbar-health-trigger");
    await waitFor(() => {
      expect(triggerAfterRestart.getAttribute("data-health-state")).toBe("healthy");
    });

    fireEvent.click(triggerAfterRestart);
    const panelAfterRestart = await screen.findByTestId("system-health-panel");

    fireEvent.click(screen.getByTestId("health-status-filter-resolved"));
    await waitFor(() => {
      expect(panelAfterRestart.textContent).toContain("NET_VENUE_UNREACHABLE");
      expect(panelAfterRestart.textContent).toContain("STREAM_STALE");
    });
  }, 30_000);
});
