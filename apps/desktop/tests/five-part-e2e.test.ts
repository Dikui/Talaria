/**
 * 5-part end-to-end verification across Data Foundation, Deterministic Core,
 * External Agent (/mcp), Permission Gateway Security Gates, and Workbench (HUMAN).
 * Provenance: Ticket 06, docs/architecture.md §5.2, ADR-0002, ADR-0005.
 * Scale: large | Kind: spec
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildDefaultDemoFixtures, buildDemoTick, startTalariaDaemon } from "@talaria/daemon";
import {
  assertDecimalStr,
  type AlertTriggerEvent,
  type AuditRecord,
  type ChartOverlay,
  type EvidenceSnapshot,
  type MarketBriefing,
  type ProposalDraft,
} from "@talaria/types";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-e2e-"));
  tempDirs.push(dir);
  return dir;
}

const WORKSPACE_PLUGINS_DIR = path.resolve(import.meta.dirname, "../../../plugins");

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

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
    const lines = raw.split(/\r?\n/);
    for (const line of lines) {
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

async function callMcpTool(
  mcpUrl: string,
  agentToken: string,
  sessionId: string,
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${agentToken}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-session-id": sessionId,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name,
        arguments: args,
      },
    }),
  });
  expect(res.status).toBe(200);
  const rpc = await parseMcpJsonRpc(res);
  expect(rpc.error).toBeUndefined();
  const result = rpc.result as {
    isError?: boolean;
    content: Array<{ type: string; text: string }>;
  };
  expect(result.isError).not.toBe(true);
  return JSON.parse(result.content[0]!.text);
}

describe("5-Part Talaria v2 End-to-End Verification", () => {
  it("verifies Data, Core, External Agent MCP, Security Gates, and Human Workbench workflows", async () => {
    const dataDir = makeTempDir();
    const daemon = await startTalariaDaemon({
      dataDir,
      pluginsDir: WORKSPACE_PLUGINS_DIR,
      demoFixtures: true,
      port: 0,
      demoTickIntervalMs: 0,
    });
    cleanups.push(() => daemon.stop());

    const humanHeaders = {
      authorization: `Bearer ${daemon.descriptor.tokens.HUMAN}`,
      "content-type": "application/json",
    };
    const agentToken = daemon.descriptor.tokens.EXTERNAL_AGENT;
    const baseUrl = daemon.descriptor.baseUrl;

    // -----------------------------------------------------------------------
    // Part 1: Data Foundation (PIT bitemporal non-lookahead + freeze snapshot)
    // -----------------------------------------------------------------------
    const barsRes = await fetch(
      `${baseUrl}/api/bars?instrumentId=BINANCE:BTC-USDT-PERP&timeframe=1m&cutoffTs=${daemon.demoCutoffTs}&limitBars=100`,
      { headers: { authorization: `Bearer ${daemon.descriptor.tokens.HUMAN}` } },
    );
    expect(barsRes.status).toBe(200);
    const barsView = (await barsRes.json()) as {
      bars: Array<{ tsEvent: number; tsAvailable: number; close: string }>;
    };
    expect(barsView.bars.length).toBeGreaterThanOrEqual(20);

    // Bitemporal PIT check: querying an earlier cutoff excludes later tsAvailable bars
    const earlyCutoffTs = barsView.bars[9]!.tsAvailable;
    const earlyBarsRes = await fetch(
      `${baseUrl}/api/bars?instrumentId=BINANCE:BTC-USDT-PERP&timeframe=1m&cutoffTs=${earlyCutoffTs}&limitBars=100`,
      { headers: { authorization: `Bearer ${daemon.descriptor.tokens.HUMAN}` } },
    );
    expect(earlyBarsRes.status).toBe(200);
    const earlyBarsView = (await earlyBarsRes.json()) as {
      bars: Array<{ tsEvent: number; tsAvailable: number }>;
    };
    expect(earlyBarsView.bars.length).toBeLessThan(barsView.bars.length);
    expect(earlyBarsView.bars.every((b) => b.tsAvailable <= earlyCutoffTs)).toBe(true);

    const freezeRes = await fetch(`${baseUrl}/api/snapshots`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: daemon.demoCutoffTs,
        limitBars: 30,
        includeDerivatives: true,
        reason: "MANUAL_VIEW",
      }),
    });
    expect(freezeRes.status).toBe(201);
    const manualSnapshot = (await freezeRes.json()) as EvidenceSnapshot;
    expect(manualSnapshot.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(manualSnapshot.barCount).toBeGreaterThanOrEqual(20);

    // -----------------------------------------------------------------------
    // Part 2: Deterministic Core (plugins compute EMA/Swing/FVG + alert trigger)
    // -----------------------------------------------------------------------
    const enableCvdRes = await fetch(`${baseUrl}/api/plugins/indicator.orderflow-cvd`, {
      method: "PUT",
      headers: humanHeaders,
      body: JSON.stringify({ enabled: true, params: {} }),
    });
    expect(enableCvdRes.status).toBe(200);

    const stateRes = await fetch(
      `${baseUrl}/api/chart-state?instrumentId=BINANCE:BTC-USDT-PERP&timeframe=1m&cutoffTs=${daemon.demoCutoffTs}&persistOverlays=true`,
      { headers: { authorization: `Bearer ${daemon.descriptor.tokens.HUMAN}` } },
    );
    expect(stateRes.status).toBe(200);
    const chartState = (await stateRes.json()) as {
      seriesByPlugin: Record<string, unknown[]>;
      overlays: ChartOverlay[];
      activePlugins: Array<{ manifest: { id: string } }>;
    };
    const loadedPluginIds = chartState.activePlugins.map((p) => p.manifest.id);
    expect(loadedPluginIds).toEqual(
      expect.arrayContaining([
        "indicator.orderflow-cvd",
        "structure.swing-key-level",
        "structure.fvg",
      ]),
    );
    expect((chartState.seriesByPlugin["indicator.orderflow-cvd"] ?? []).length).toBeGreaterThan(0);

    const demoBundle = buildDefaultDemoFixtures();
    const alertRes = await fetch(`${baseUrl}/api/alerts`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({
        alertId: "alert-e2e-breakout",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        name: "E2E Breakout",
        condition: {
          kind: "price_cross_above",
          threshold: assertDecimalStr("50305.0"),
        },
        enabled: true,
        cooldownMs: 0,
        createdTs: daemon.demoCutoffTs,
        updatedTs: daemon.demoCutoffTs,
      }),
    });
    expect(alertRes.status).toBe(201);

    const tick = buildDemoTick(0, demoBundle.lastBtcBarTs, demoBundle.lastBtcClose);
    const triggered = await daemon.core.processMarketTick(tick);
    expect(triggered.length).toBe(1);
    expect(triggered[0]!.alertId).toBe("alert-e2e-breakout");
    expect(triggered[0]!.snapshotId).toBeTruthy();

    const triggerListRes = await fetch(`${baseUrl}/api/alert-triggers?limit=10`, {
      headers: { authorization: `Bearer ${daemon.descriptor.tokens.HUMAN}` },
    });
    expect(triggerListRes.status).toBe(200);
    const triggerList = (await triggerListRes.json()) as AlertTriggerEvent[];
    expect(triggerList.some((t) => t.triggerId === triggered[0]!.triggerId)).toBe(true);

    // -----------------------------------------------------------------------
    // Part 3: External Agent via real HTTP /mcp JSON-RPC 2.0 session
    // -----------------------------------------------------------------------
    const initRes = await fetch(daemon.descriptor.mcpUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${agentToken}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "e2e-external-agent", version: "1.0.0" },
        },
      }),
    });
    expect(initRes.status).toBe(200);
    const sessionId = initRes.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();

    const initializedRes = await fetch(daemon.descriptor.mcpUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${agentToken}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-session-id": sessionId!,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
        params: {},
      }),
    });
    expect(initializedRes.status).toBeGreaterThanOrEqual(200);
    expect(initializedRes.status).toBeLessThan(300);

    const toolsListRes = await fetch(daemon.descriptor.mcpUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${agentToken}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-session-id": sessionId!,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      }),
    });
    expect(toolsListRes.status).toBe(200);
    const toolsRpc = await parseMcpJsonRpc(toolsListRes);
    const tools = (toolsRpc.result?.tools ?? []) as Array<{ name: string }>;
    expect(tools).toHaveLength(62);
    expect(tools.some((t) => t.name === "create_agent_replay_session")).toBe(true);
    expect(tools.some((t) => t.name === "record_analysis_conclusion")).toBe(true);
    expect(tools.some((t) => t.name === "list_analysis_conclusions")).toBe(true);
    expect(tools.some((t) => t.name === "list_briefings")).toBe(true);
    expect(tools.some((t) => t.name === "get_system_health")).toBe(true);
    expect(tools.some((t) => t.name === "validate_user_plugin")).toBe(true);
    expect(tools.some((t) => t.name === "save_user_plugin")).toBe(true);
    expect(tools.some((t) => t.name === "reload_plugins")).toBe(true);
    expect(tools.some((t) => t.name === "remove_user_plugin")).toBe(true);
    expect(tools.some((t) => t.name === "get_aggregated_context")).toBe(true);
    expect(tools.some((t) => t.name === "query_market_data")).toBe(true);
    expect(tools.some((t) => t.name === "screen_instruments")).toBe(true);
    expect(tools.some((t) => t.name === "enqueue_download_job")).toBe(true);
    expect(tools.some((t) => t.name === "submit_research_scan_job")).toBe(true);

    const agentSnapshot = (await callMcpTool(
      daemon.descriptor.mcpUrl,
      agentToken,
      sessionId!,
      3,
      "freeze_or_get_snapshot",
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: daemon.demoCutoffTs,
        limitBars: 30,
        reason: "AGENT_PROPOSAL",
      },
    )) as EvidenceSnapshot;
    expect(agentSnapshot.snapshotId).toBeTruthy();

    const scanReport = (await callMcpTool(
      daemon.descriptor.mcpUrl,
      agentToken,
      sessionId!,
      4,
      "run_historical_scan",
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        startTs: barsView.bars[0]!.tsEvent,
        endTs: daemon.demoCutoffTs,
        horizonBars: 5,
      },
    )) as {
      instrumentId: string;
      barsScanned: number;
      summary: { totalEvents: number };
    };
    expect(scanReport.instrumentId).toBe("BINANCE:BTC-USDT-PERP");
    expect(scanReport.barsScanned).toBeGreaterThanOrEqual(20);
    expect(typeof scanReport.summary.totalEvents).toBe("number");

    const aiOverlay = (await callMcpTool(
      daemon.descriptor.mcpUrl,
      agentToken,
      sessionId!,
      5,
      "upsert_chart_overlay",
      {
        overlayId: "ov-e2e-ai-1",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        snapshotId: agentSnapshot.snapshotId,
        title: "AI Resistance 50320",
        geometry: {
          kind: "key_level",
          price: "50320.0",
          startTs: barsView.bars[0]!.tsEvent,
        },
      },
    )) as ChartOverlay;
    expect(aiOverlay.active).toBe(true);
    expect(aiOverlay.source).toBe("AI");
    expect(aiOverlay.snapshotId).toBe(agentSnapshot.snapshotId);

    const aiBriefing = (await callMcpTool(
      daemon.descriptor.mcpUrl,
      agentToken,
      sessionId!,
      6,
      "publish_briefing",
      {
        briefingId: "brief-e2e-ai-1",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        snapshotId: agentSnapshot.snapshotId,
        title: "BINANCE:BTC-USDT-PERP 1m Structure Brief",
        rationale: "EMA trend alignment with swing key level support",
        evidenceRefs: [`snapshot:${agentSnapshot.snapshotId}`],
        summary: "Price holding above EMA with higher lows.",
        keyFindings: ["EMA upward slope", "No bearish FVG overhead"],
      },
    )) as MarketBriefing;
    expect(aiBriefing.active).toBe(true);
    expect(aiBriefing.source).toBe("AI");

    const latchRes = (await callMcpTool(
      daemon.descriptor.mcpUrl,
      agentToken,
      sessionId!,
      7,
      "trigger_latching_stop",
      {
        reason: "E2E agent safety check",
      },
    )) as { mode: string };
    expect(latchRes.mode).toBe("LATCHED_STOP");

    // -----------------------------------------------------------------------
    // Part 4: Security Gates (EXTERNAL_AGENT denied 403 + DENY audit rows)
    // -----------------------------------------------------------------------
    const agentRestHeaders = {
      authorization: `Bearer ${agentToken}`,
      "content-type": "application/json",
    };

    const humanSeedOverlayRes = await fetch(`${baseUrl}/api/overlays`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({
        overlayId: "ov-e2e-human-protected",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        kind: "key_level",
        source: "HUMAN",
        title: "Human Seed Support",
        geometry: {
          kind: "key_level",
          price: "50010.0",
          startTs: barsView.bars[0]!.tsEvent,
        },
        lineage: [],
        createdTs: daemon.demoCutoffTs,
        updatedTs: daemon.demoCutoffTs,
        active: true,
      }),
    });
    expect(humanSeedOverlayRes.status).toBe(201);

    const denyReview = await fetch(`${baseUrl}/api/drafts/draft-nonexistent/review`, {
      method: "POST",
      headers: agentRestHeaders,
      body: JSON.stringify({ decision: "APPROVED" }),
    });
    expect(denyReview.status).toBe(403);

    const denyRelease = await fetch(`${baseUrl}/api/system/release-stop`, {
      method: "POST",
      headers: agentRestHeaders,
      body: JSON.stringify({}),
    });
    expect(denyRelease.status).toBe(403);

    const denyCrossOverlay = await fetch(`${baseUrl}/api/overlays/ov-e2e-human-protected`, {
      method: "DELETE",
      headers: agentRestHeaders,
    });
    expect(denyCrossOverlay.status).toBe(403);

    const denyAuditRes = await fetch(`${baseUrl}/api/audit?principal=EXTERNAL_AGENT&decision=DENY`, {
      headers: { authorization: `Bearer ${daemon.descriptor.tokens.HUMAN}` },
    });
    expect(denyAuditRes.status).toBe(200);
    const denyRecords = (await denyAuditRes.json()) as AuditRecord[];
    expect(denyRecords.length).toBeGreaterThanOrEqual(3);
    expect(denyRecords.map((r) => r.action)).toEqual(
      expect.arrayContaining(["draft.review", "stop.release", "overlay.write"]),
    );

    // -----------------------------------------------------------------------
    // Part 5: Workbench (HUMAN) unlock, direct AI overlay check, and edit overlay lineage
    // -----------------------------------------------------------------------
    const unlockRes = await fetch(`${baseUrl}/api/system/release-stop`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({}),
    });
    expect(unlockRes.status).toBe(200);
    expect((await unlockRes.json()) as { mode: string }).toEqual({ mode: "ANALYSIS_ONLY" });

    const overlaysRes = await fetch(
      `${baseUrl}/api/overlays?instrumentId=BINANCE:BTC-USDT-PERP&timeframe=1m`,
      { headers: { authorization: `Bearer ${daemon.descriptor.tokens.HUMAN}` } },
    );
    expect(overlaysRes.status).toBe(200);
    const activeOverlays = (await overlaysRes.json()) as ChartOverlay[];
    const directAi = activeOverlays.find((o) => o.overlayId === aiOverlay.overlayId);
    expect(directAi).toBeDefined();
    expect(directAi!.source).toBe("AI");

    const patchRes = await fetch(`${baseUrl}/api/overlays/${directAi!.overlayId}`, {
      method: "PATCH",
      headers: humanHeaders,
      body: JSON.stringify({
        title: "Human Refined Resistance 50325",
        geometry: {
          kind: "key_level",
          price: "50325.0",
          startTs: barsView.bars[0]!.tsEvent,
        },
      }),
    });
    expect(patchRes.status).toBe(200);
    const humanVersion = (await patchRes.json()) as ChartOverlay;
    expect(humanVersion.source).toBe("HUMAN");
    expect(humanVersion.active).toBe(true);
    const lastLineage = humanVersion.lineage[humanVersion.lineage.length - 1];
    expect(lastLineage?.parentOverlayId).toBe(directAi!.overlayId);
    expect(lastLineage?.previousSource).toBe("AI");

    const allOverlaysRes = await fetch(
      `${baseUrl}/api/overlays?instrumentId=BINANCE:BTC-USDT-PERP&timeframe=1m&includeInactive=true`,
      { headers: { authorization: `Bearer ${daemon.descriptor.tokens.HUMAN}` } },
    );
    expect(allOverlaysRes.status).toBe(200);
    const allOverlays = (await allOverlaysRes.json()) as ChartOverlay[];
    const originalOverlay = allOverlays.find((o) => o.overlayId === directAi!.overlayId);
    // ADR-0009 / H14: HUMAN edit forks a new HUMAN overlay while keeping the AI original active.
    expect(originalOverlay?.active).toBe(true);

    const briefingsRes = await fetch(
      `${baseUrl}/api/briefings?instrumentId=BINANCE:BTC-USDT-PERP&timeframe=1m`,
      { headers: { authorization: `Bearer ${daemon.descriptor.tokens.HUMAN}` } },
    );
    expect(briefingsRes.status).toBe(200);
    const activeBriefings = (await briefingsRes.json()) as MarketBriefing[];
    expect(activeBriefings.some((b) => b.briefingId === aiBriefing.briefingId && b.source === "AI")).toBe(
      true,
    );
  }, 30_000);
});
