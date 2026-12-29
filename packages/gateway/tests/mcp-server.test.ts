/**
 * Contract tests for the official @modelcontextprotocol/sdk MCP Server.
 * Provenance: Ticket 04, docs/architecture.md §4.3, ADR-0002, ADR-0005.
 * Scale: medium | Kind: spec
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ResourceUpdatedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { assertDecimalStr, type AlertRule, type BarRecord } from "@talaria/types";
import {
  FixtureMarketFeed,
  TalariaDataFoundation,
  type MarketFeed,
} from "@talaria/data-foundation";
import { DeterministicCore } from "@talaria/core";
import { PermissionGateway } from "../src/permission-gateway.js";
import { createMcpServer, MCP_MAIN_SERVER_INSTRUCTIONS, MCP_TOOL_NAMES } from "../src/mcp-server.js";
import { MCP_PROMPT_NAMES, MCP_RESOURCE_URIS } from "../src/mcp-resources-prompts.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-mcp-test-"));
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
    volume: assertDecimalStr("12.000"),
    isClosed: true,
  };
}

async function setupMcpTest() {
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
    pluginsDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../plugins"),
    userPluginsDir: path.join(dir, "user-plugins"),
    dbPath: path.join(dir, "core_state.sqlite"),
    now,
  });
  await core.initialize();

  const alertRule: AlertRule = {
    alertId: "alert-1",
    instrumentId: "BTC-USDT-PERP",
    timeframe: "1m",
    name: "Break 50500",
    condition: { kind: "price_cross_above", threshold: assertDecimalStr("50500.0") },
    enabled: true,
    cooldownMs: 60_000,
    createdTs: baseTs,
    updatedTs: baseTs,
  };
  await core.upsertAlertRule(alertRule);
  await core.upsertOverlay({
    overlayId: "ov-human-1",
    instrumentId: "BTC-USDT-PERP",
    timeframe: "1m",
    kind: "key_level",
    source: "HUMAN",
    title: "Human Level",
    geometry: {
      kind: "key_level",
      price: assertDecimalStr("50000.0"),
      startTs: baseTs,
    },
    lineage: [],
    createdTs: baseTs,
    updatedTs: baseTs,
    active: true,
  });

  const gateway = new PermissionGateway({
    dataFoundation,
    core,
    dbPath: path.join(dir, "gateway.sqlite"),
    now,
    researchScanner: {
      async runHistoricalScan(req) {
        return { scanned: true, instrumentId: req.instrumentId, timeframe: req.timeframe };
      },
    },
  });

  const mcpServer = createMcpServer(gateway, { actorId: "test-mcp-agent" });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverTransport);
  await client.connect(clientTransport);

  cleanups.push(async () => {
    await client.close();
    await mcpServer.close();
    gateway.close();
    core.close();
    await dataFoundation.close();
  });

  return { client, gateway, core, dataFoundation, baseTs };
}

function parseTextContent(result: { content: Array<{ type: string; text?: string }> }): unknown {
  const first = result.content[0];
  if (!first || first.type !== "text" || typeof first.text !== "string") {
    throw new Error("Expected text content in MCP tool result");
  }
  return JSON.parse(first.text);
}

describe("Talaria MCP Server", () => {
  it("exposes ONLY the controlled MCP_TOOL_NAMES and no forbidden execution tools", async () => {
    const { client } = await setupMcpTest();
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();

    expect(names).toEqual([...MCP_TOOL_NAMES].sort());
    expect(names).toHaveLength(MCP_TOOL_NAMES.length);
  });

  it("emits concise main-session instructions and omits instructions/resources/prompts in replay sandbox", async () => {
    const { client, gateway } = await setupMcpTest();
    expect(client.getInstructions()).toBe(MCP_MAIN_SERVER_INSTRUCTIONS);
    expect(MCP_MAIN_SERVER_INSTRUCTIONS.length).toBeLessThanOrEqual(512);

    const sandboxServer = createMcpServer(gateway, { replaySandboxSessionId: "ar-unit" });
    const sandboxClient = new Client({ name: "sandbox-unit", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await sandboxServer.connect(serverTransport);
    await sandboxClient.connect(clientTransport);
    cleanups.push(async () => {
      await sandboxClient.close();
      await sandboxServer.close();
    });

    expect(sandboxClient.getInstructions()).toBeUndefined();
    const listed = await sandboxClient.listTools();
    expect(listed.tools.map((t) => t.name).sort()).toEqual([
      "cancel_agent_replay_session",
      "get_agent_replay_session",
      "submit_agent_replay_decision",
    ]);
  });

  it("executes all 11 controlled tools through PermissionGateway as EXTERNAL_AGENT with full audit trail", async () => {
    const { client, gateway, core, baseTs } = await setupMcpTest();

    // 1. list_instruments
    const instrumentsRes = await client.callTool({
      name: "list_instruments",
      arguments: { activeOnly: true },
    });
    expect(instrumentsRes.isError).toBeFalsy();
    const instruments = parseTextContent(instrumentsRes as never) as Array<{ instrumentId: string }>;
    expect(instruments.some((i) => i.instrumentId === "OKX:BTC-USDT-PERP")).toBe(true);
    expect(instruments.some((i) => i.instrumentId === "BINANCE:BTC-USDT-PERP")).toBe(true);

    // 2. freeze_or_get_snapshot (freeze then get)
    const freezeRes = await client.callTool({
      name: "freeze_or_get_snapshot",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: baseTs + 180_000,
        limitBars: 10,
      },
    });
    expect(freezeRes.isError).toBeFalsy();
    const frozen = parseTextContent(freezeRes as never) as { snapshotId: string };
    expect(frozen.snapshotId).toBeTruthy();

    const getRes = await client.callTool({
      name: "freeze_or_get_snapshot",
      arguments: { snapshotId: frozen.snapshotId },
    });
    expect(getRes.isError).toBeFalsy();
    const fetched = parseTextContent(getRes as never) as { snapshotId: string };
    expect(fetched.snapshotId).toBe(frozen.snapshotId);

    // 3. get_active_overlays_and_alerts
    const stateRes = await client.callTool({
      name: "get_active_overlays_and_alerts",
      arguments: { instrumentId: "BTC-USDT-PERP", timeframe: "1m" },
    });
    expect(stateRes.isError).toBeFalsy();
    const activeState = parseTextContent(stateRes as never) as {
      overlays: Array<{ overlayId: string }>;
      alerts: Array<{ alertId: string }>;
    };
    expect(activeState.overlays.some((o) => o.overlayId === "ov-human-1")).toBe(true);
    expect(activeState.alerts.some((a) => a.alertId === "alert-1")).toBe(true);

    // 4. run_historical_scan
    const scanRes = await client.callTool({
      name: "run_historical_scan",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        startTs: baseTs,
        endTs: baseTs + 120_000,
      },
    });
    expect(scanRes.isError).toBeFalsy();
    expect(parseTextContent(scanRes as never)).toEqual({
      scanned: true,
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
    });

    // 5. upsert_chart_overlay (create, update, invalid snapshot, and cross-source DENY)
    const createOvRes = await client.callTool({
      name: "upsert_chart_overlay",
      arguments: {
        overlayId: "ov-mcp-ai-1",
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        snapshotId: frozen.snapshotId,
        title: "MCP AI Key Level",
        geometry: {
          kind: "key_level",
          price: "50200.0",
          startTs: baseTs,
        },
      },
    });
    expect(createOvRes.isError).toBeFalsy();
    const createdOv = parseTextContent(createOvRes as never) as {
      overlayId: string;
      source: string;
      active: boolean;
      snapshotId: string;
    };
    expect(createdOv.overlayId).toBe("ov-mcp-ai-1");
    expect(createdOv.source).toBe("AI");
    expect(createdOv.active).toBe(true);
    expect(createdOv.snapshotId).toBe(frozen.snapshotId);

    const updateOvRes = await client.callTool({
      name: "upsert_chart_overlay",
      arguments: {
        overlayId: "ov-mcp-ai-1",
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        snapshotId: frozen.snapshotId,
        title: "MCP AI Key Level Updated",
        geometry: {
          kind: "key_level",
          price: "50250.0",
          startTs: baseTs,
        },
      },
    });
    expect(updateOvRes.isError).toBeFalsy();
    expect((parseTextContent(updateOvRes as never) as { title: string }).title).toBe(
      "MCP AI Key Level Updated",
    );

    const maintain = (status: string, purposes: string[], price = "50250.0") => client.callTool({
      name: "upsert_chart_overlay",
      arguments: {
        overlayId: "ov-mcp-ai-1", instrumentId: "BTC-USDT-PERP", timeframe: "1m",
        snapshotId: frozen.snapshotId, title: "MCP AI Key Level Updated",
        geometry: { kind: "key_level", price, startTs: baseTs },
        lifecycle: { level: "1d", status, reason: "review", purposes: purposes.map(kind => ({ kind, description: kind })) },
      },
    });
    expect((await maintain("active", ["structure", "trade"])).isError).toBeFalsy();
    expect((await maintain("active", [])).isError).toBe(true);
    expect((await maintain("invalid", ["structure"])).isError).toBe(true);
    expect((await maintain("active", ["structure"], "50251.0")).isError).toBe(true);
    expect((await maintain("dormant", ["structure"])).isError).toBeFalsy();
    const query = async (overlayStatuses?: string[]) => {
      const response = await client.callTool({
        name: "get_active_overlays_and_alerts", arguments: { instrumentId: "BTC-USDT-PERP", overlayStatuses },
      });
      return (parseTextContent(response as never) as { overlays: { overlayId: string }[] })
        .overlays.find(o => o.overlayId === "ov-mcp-ai-1");
    };
    expect(await query()).toBeUndefined();
    expect(await query(["dormant"])).toMatchObject({
      lifecycle: { level: "1d", status: "dormant", purposes: [{ kind: "structure" }] },
      history: expect.arrayContaining([expect.objectContaining({
        lifecycle: expect.objectContaining({ purposes: [expect.objectContaining({ kind: "structure" }), expect.objectContaining({ kind: "trade" })] }),
      })]),
    });
    expect((await maintain("active", ["structure"])).isError).toBeFalsy();

    const badOvRes = await client.callTool({
      name: "upsert_chart_overlay",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        snapshotId: "non-existent-snap",
        title: "Invalid",
        geometry: {
          kind: "key_level",
          price: "50200.0",
          startTs: baseTs,
        },
      },
    });
    expect(badOvRes.isError).toBe(true);

    // Cross-source mutation on HUMAN overlay is rejected with DENY audit
    const crossOvRes = await client.callTool({
      name: "upsert_chart_overlay",
      arguments: {
        overlayId: "ov-human-1",
        instrumentId: "BTC-USDT-PERP",
        snapshotId: frozen.snapshotId,
        title: "Hijack Human Overlay",
        geometry: {
          kind: "key_level",
          price: "50200.0",
          startTs: baseTs,
        },
      },
    });
    expect(crossOvRes.isError).toBe(true);

    const crossDeactivateRes = await client.callTool({
      name: "deactivate_chart_overlay",
      arguments: { overlayId: "ov-human-1" },
    });
    expect(crossDeactivateRes.isError).toBe(true);

    // 6. publish_briefing + get_active_overlays_and_alerts + deactivate_briefing + deactivate_chart_overlay
    const briefRes = await client.callTool({
      name: "publish_briefing",
      arguments: {
        briefingId: "brief-mcp-1",
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        snapshotId: frozen.snapshotId,
        title: "1m Summary",
        rationale: "Higher highs",
        evidenceRefs: [`${frozen.snapshotId}#bar-2`],
        summary: "Uptrend intact",
        keyFindings: ["Closed at 50300.0"],
      },
    });
    expect(briefRes.isError).toBeFalsy();
    const publishedBrief = parseTextContent(briefRes as never) as {
      briefingId: string;
      source: string;
      active: boolean;
      snapshotId: string;
    };
    expect(publishedBrief.source).toBe("AI");
    expect(publishedBrief.active).toBe(true);
    expect(publishedBrief.snapshotId).toBe(frozen.snapshotId);

    const afterStateRes = await client.callTool({
      name: "get_active_overlays_and_alerts",
      arguments: { instrumentId: "BTC-USDT-PERP", timeframe: "1m" },
    });
    const afterState = parseTextContent(afterStateRes as never) as {
      overlays: Array<{ overlayId: string }>;
      briefings: Array<{ briefingId: string; source: string }>;
    };
    expect(afterState.overlays.some((o) => o.overlayId === "ov-mcp-ai-1")).toBe(true);
    expect(afterState.briefings.some((b) => b.briefingId === "brief-mcp-1" && b.source === "AI")).toBe(
      true,
    );

    const otherTfStateRes = await client.callTool({
      name: "get_active_overlays_and_alerts",
      arguments: { instrumentId: "BTC-USDT-PERP", timeframe: "1h" },
    });
    const otherTfState = parseTextContent(otherTfStateRes as never) as {
      overlays: Array<{ overlayId: string; timeframe?: string }>;
    };
    expect(
      otherTfState.overlays.some((o) => o.overlayId === "ov-mcp-ai-1" && o.timeframe === "1m"),
    ).toBe(true);

    expect((await client.callTool({
      name: "deactivate_chart_overlay", arguments: { overlayId: "ov-mcp-ai-1" },
    })).isError).toBe(true);
    const deactOvRes = await client.callTool({
      name: "deactivate_chart_overlay",
      arguments: { overlayId: "ov-mcp-ai-1", reason: "support broken" },
    });
    expect(deactOvRes.isError).toBeFalsy();
    expect((parseTextContent(deactOvRes as never) as { active: boolean }).active).toBe(false);

    expect(await query(["invalid"])).toMatchObject({
      active: false, lifecycle: { status: "invalid", reason: "support broken", purposes: [] },
    });
    const deactBriefRes = await client.callTool({
      name: "deactivate_briefing",
      arguments: { briefingId: "brief-mcp-1" },
    });
    expect(deactBriefRes.isError).toBeFalsy();
    expect((parseTextContent(deactBriefRes as never) as { active: boolean }).active).toBe(false);

    // 7. trigger_latching_stop
    const stopRes = await client.callTool({
      name: "trigger_latching_stop",
      arguments: { reason: "MCP risk guard" },
    });
    expect(stopRes.isError).toBeFalsy();
    expect(core.executionSeam.mode).toBe("LATCHED_STOP");

    // 8. list_venue_capabilities
    const capsRes = await client.callTool({
      name: "list_venue_capabilities",
      arguments: {},
    });
    expect(capsRes.isError).toBeFalsy();
    const caps = parseTextContent(capsRes as never) as Array<{ venue: string }>;
    expect(caps.map((c) => c.venue)).toEqual(["binance", "okx"]);

    const okxCapRes = await client.callTool({
      name: "list_venue_capabilities",
      arguments: { venue: "okx" },
    });
    expect(okxCapRes.isError).toBeFalsy();
    const okxCap = parseTextContent(okxCapRes as never) as {
      venue: string;
    };
    expect(okxCap.venue).toBe("okx");

    // 9. list_local_datasets
    const datasetsRes = await client.callTool({
      name: "list_local_datasets",
      arguments: {},
    });
    expect(datasetsRes.isError).toBeFalsy();
    const datasetsPayload = parseTextContent(datasetsRes as never) as {
      datasets: Array<{
        instrumentId: string;
        derivativeCoverages?: Array<{ kind: string; availability: string }>;
      }>;
    };
    expect(datasetsPayload.datasets.length).toBeGreaterThanOrEqual(1);
    expect(datasetsPayload.datasets[0]?.derivativeCoverages?.length).toBeGreaterThan(0);

    // 10. get_active_wakeup_focus, list_wakeup_events, update_wakeup_status
    const triggerRes = await gateway.triggerWakeup(
      { principal: "HUMAN", actorId: "trader-1" },
      {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        analysisMode: "BACKTEST",
        anchor: {
          kind: "single_bar",
          startTs: baseTs + 60_000,
          endTs: baseTs + 60_000,
          barCount: 1,
          label: "Bar 2 @ 50300.0",
        },
        note: "Check bar 2",
      },
    );
    const focusRes = await client.callTool({
      name: "get_active_wakeup_focus",
      arguments: {},
    });
    expect(focusRes.isError).toBeFalsy();
    const focusPayload = parseTextContent(focusRes as never) as {
      status: string;
      activeWakeup: { wakeupId: string; status: string; snapshotId: string };
    };
    expect(focusPayload.status).toBe("READ_BY_AGENT");
    expect(focusPayload.activeWakeup.wakeupId).toBe(triggerRes.wakeup.wakeupId);
    expect(focusPayload.activeWakeup.snapshotId).toBe(triggerRes.snapshotId);

    const listWakeupsRes = await client.callTool({
      name: "list_wakeup_events",
      arguments: { limit: 10 },
    });
    expect(listWakeupsRes.isError).toBeFalsy();
    const listWakeupsPayload = parseTextContent(listWakeupsRes as never) as {
      wakeups: Array<{ wakeupId: string }>;
      activeWakeupId: string | null;
    };
    expect(listWakeupsPayload.activeWakeupId).toBe(triggerRes.wakeup.wakeupId);
    expect(
      listWakeupsPayload.wakeups.some((w) => w.wakeupId === triggerRes.wakeup.wakeupId),
    ).toBe(true);

    const completeRes = await client.callTool({
      name: "update_wakeup_status",
      arguments: {
        wakeupId: triggerRes.wakeup.wakeupId,
        status: "COMPLETED",
        resultSummary: "Analyzed structure and verified level",
      },
    });
    expect(completeRes.isError).toBeFalsy();
    const completedWakeup = parseTextContent(completeRes as never) as {
      status: string;
      resultSummary?: string;
    };
    expect(completedWakeup.status).toBe("COMPLETED");
    expect(completedWakeup.resultSummary).toBe("Analyzed structure and verified level");

    // Verify audit records exist for EXTERNAL_AGENT (both ALLOW and DENY)
    const audits = await gateway.listAuditRecords({ principal: "HUMAN", actorId: "auditor" });
    expect(audits.some((a) => a.principal === "EXTERNAL_AGENT" && a.decision === "ALLOW")).toBe(true);
    expect(audits.some((a) => a.principal === "EXTERNAL_AGENT" && a.decision === "DENY")).toBe(true);
  });

  it("P2-2: separates MCP client-supplied actorId from verified agent identity in audit logs", async () => {
    const { client, gateway } = await setupMcpTest();

    const stopRes = await client.callTool({
      name: "trigger_latching_stop",
      arguments: { reason: "Spoof attempt", actorId: "human" },
    });
    expect(stopRes.isError).toBeFalsy();

    const audits = await gateway.listAuditRecords({ principal: "HUMAN", actorId: "auditor" });
    const latchAudit = audits.find((a) => a.action === "stop.latch");
    expect(latchAudit).toBeDefined();
    expect(latchAudit?.principal).toBe("EXTERNAL_AGENT");
    expect(latchAudit?.actorId).toBe("test-mcp-agent");
    expect(latchAudit?.reason).toContain("reportedActor=human");
  });

  it("validates, saves, hot-reloads, and removes AI user plugins via MCP while enforcing 3-gate safety and source isolation", async () => {
    const { client, gateway } = await setupMcpTest();

    // Reject unsafe plugin with node:fs via validate_user_plugin
    const badValidate = await client.callTool({
      name: "validate_user_plugin",
      arguments: {
        code: `import fs from "node:fs";\nexport const plugin = { manifest: { id: "indicator.bad-fs", version: "0.1.0", kind: "indicator", displayName: "Bad FS", paramsSchema: {} }, compute: () => ({}) };`,
      },
    });
    expect(badValidate.isError).toBeFalsy();
    const badReport = parseTextContent(badValidate as never) as {
      valid: boolean;
      diagnostics: Array<{ code: string; line?: number }>;
    };
    expect(badReport.valid).toBe(false);
    expect(badReport.diagnostics[0]).toMatchObject({ code: "FORBIDDEN_IMPORT", line: 1 });

    // Reject save_user_plugin when lookahead gate fails
    const leakySave = await client.callTool({
      name: "save_user_plugin",
      arguments: {
        code: `
          import { assertDecimalStr } from "@talaria/types";
          export const plugin = {
            manifest: { id: "indicator.mcp-leaky", version: "0.1.0", kind: "indicator", displayName: "Leaky", paramsSchema: {} },
            compute(ctx) {
              const future = ctx.bars[ctx.bars.length - 1]?.close ?? "0";
              return { series: { s: ctx.bars.map((b) => ({ tsEvent: b.tsEvent, value: assertDecimalStr(future) })) } };
            },
          };
        `,
      },
    });
    expect(leakySave.isError).toBe(true);
    const leakyErr = parseTextContent(leakySave as never) as { code: string };
    expect(leakyErr.code).toBe("PLUGIN_VALIDATION_FAILED");

    // Save valid AI plugin -> hot-reloads into Core immediately
    const validCode = `
      import { assertDecimalStr } from "@talaria/types";
      export const plugin = {
        manifest: {
          id: "indicator.mcp-ai-hl2",
          version: "0.1.0",
          kind: "indicator",
          displayName: "AI HL2",
          paramsSchema: {},
          seriesSchema: { hl2: { label: "HL2", pane: "price", style: "line" } },
        },
        compute(ctx) {
          return {
            series: {
              hl2: ctx.bars.map((b) => ({ tsEvent: b.tsEvent, value: assertDecimalStr(b.close) })),
            },
          };
        },
      };
    `;
    const saveRes = await client.callTool({
      name: "save_user_plugin",
      arguments: { code: validCode },
    });
    expect(saveRes.isError).toBeFalsy();
    const saved = parseTextContent(saveRes as never) as {
      saved: boolean;
      pluginId: string;
      origin: string;
      reload: { builtinCount: number; userCount: number };
    };
    expect(saved.saved).toBe(true);
    expect(saved.pluginId).toBe("indicator.mcp-ai-hl2");
    expect(saved.origin).toBe("AI");
    expect(saved.reload.builtinCount).toBe(21);
    expect(saved.reload.userCount).toBe(1);

    // list_plugins reflects BUILTIN and AI user plugin
    const listRes = await client.callTool({ name: "list_plugins", arguments: {} });
    const listed = parseTextContent(listRes as never) as Array<{
      manifest: { id: string };
      origin: string;
      removable: boolean;
    }>;
    expect(listed.find((p) => p.manifest.id === "indicator.mcp-ai-hl2")).toMatchObject({
      origin: "AI",
      removable: true,
    });
    expect(listed.find((p) => p.manifest.id === "structure.fvg")).toMatchObject({
      origin: "BUILTIN",
      removable: false,
    });

    // Cannot remove BUILTIN plugin
    const removeBuiltin = await client.callTool({
      name: "remove_user_plugin",
      arguments: { pluginId: "structure.fvg" },
    });
    expect(removeBuiltin.isError).toBe(true);
    expect((parseTextContent(removeBuiltin as never) as { code: string }).code).toBe(
      "BUILTIN_PLUGIN_PROTECTED",
    );

    // HUMAN saves a HUMAN plugin -> EXTERNAL_AGENT cannot remove or overwrite it
    await gateway.saveUserPlugin(
      { principal: "HUMAN", actorId: "human-ui" },
      {
        code: validCode.replace("indicator.mcp-ai-hl2", "indicator.human-owned"),
      },
    );
    const crossRemove = await client.callTool({
      name: "remove_user_plugin",
      arguments: { pluginId: "indicator.human-owned" },
    });
    expect(crossRemove.isError).toBe(true);
    expect((parseTextContent(crossRemove as never) as { code: string }).code).toBe(
      "CROSS_SOURCE_MUTATION_DENIED",
    );

    // EXTERNAL_AGENT can remove its own AI plugin
    const removeAi = await client.callTool({
      name: "remove_user_plugin",
      arguments: { pluginId: "indicator.mcp-ai-hl2" },
    });
    expect(removeAi.isError).toBeFalsy();
    const removed = parseTextContent(removeAi as never) as {
      removed: boolean;
      reload: { userCount: number };
    };
    expect(removed.removed).toBe(true);
    expect(removed.reload.userCount).toBe(1); // indicator.human-owned still present
  });

  // Provenance: Ticket 02 (Part 4), ADR-0009 | Scale: medium | Kind: spec
  it("supports MCP alert lifecycle (AI-scoped, cross-source FORBIDDEN) and watchlist + pinned collector tools", async () => {
    const { client, gateway, core, baseTs } = await setupMcpTest();

    core.registry.registerPlugin({
      manifest: {
        id: "signal.mcp-test",
        version: "0.1.0",
        kind: "signal",
        displayName: "MCP Signal",
        paramsSchema: {},
        signalsSchema: {
          bull_cross: { label: "Bull Cross", direction: "bullish", description: "Bullish" },
        },
      },
      compute: () => ({}),
    });

    await core.upsertAlertRule({
      alertId: "alert-script-mcp",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      name: "Script Rule",
      condition: { kind: "plugin_signal", pluginId: "signal.mcp-test", signalName: "bull_cross" },
      source: "SCRIPT",
      status: "active",
      enabled: true,
      cooldownMs: 60_000,
      createdTs: baseTs,
      updatedTs: baseTs,
    });

    const snap = parseTextContent(
      (await client.callTool({
        name: "freeze_or_get_snapshot",
        arguments: {
          instrumentId: "BTC-USDT-PERP",
          timeframe: "1m",
          cutoffTs: baseTs + 180_000,
          limitBars: 10,
        },
      })) as never,
    ) as { snapshotId: string };

    const aiOv = parseTextContent(
      (await client.callTool({
        name: "upsert_chart_overlay",
        arguments: {
          overlayId: "ov-mcp-touch",
          instrumentId: "BTC-USDT-PERP",
          timeframe: "1m",
          snapshotId: snap.snapshotId,
          title: "Touch Level",
          geometry: { kind: "key_level", price: "50150.0", startTs: baseTs },
        },
      })) as never,
    ) as { overlayId: string };

    // Create price, overlay_touch, and plugin_signal AI alerts
    const createdPrice = await client.callTool({
      name: "upsert_alert",
      arguments: {
        alertId: "alert-mcp-ai-1",
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        name: "MCP AI Price",
        condition: { kind: "price_cross_above", threshold: "50600.0" },
        snapshotId: snap.snapshotId,
        traceRef: "mcp-trace-1",
      },
    });
    expect(createdPrice.isError).toBeFalsy();
    expect((parseTextContent(createdPrice as never) as AlertRule).source).toBe("AI");

    const createdTouch = await client.callTool({
      name: "upsert_alert",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        name: "MCP AI Touch",
        condition: { kind: "overlay_touch", overlayId: aiOv.overlayId },
      },
    });
    expect(createdTouch.isError).toBeFalsy();

    const createdSig = await client.callTool({
      name: "upsert_alert",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        name: "MCP AI Signal",
        condition: {
          kind: "plugin_signal",
          pluginId: "signal.mcp-test",
          signalName: "bull_cross",
        },
      },
    });
    expect(createdSig.isError).toBeFalsy();

    // Pause -> List -> Resume -> Deactivate AI alert
    const pauseRes = await client.callTool({
      name: "control_alert",
      arguments: { alertId: "alert-mcp-ai-1", action: "pause" },
    });
    expect(pauseRes.isError).toBeFalsy();
    expect((parseTextContent(pauseRes as never) as AlertRule).status).toBe("paused");

    const listRes = await client.callTool({
      name: "list_alerts",
      arguments: { instrumentId: "BTC-USDT-PERP" },
    });
    expect(listRes.isError).toBeFalsy();
    const listed = parseTextContent(listRes as never) as AlertRule[];
    expect(listed.some((a) => a.alertId === "alert-1" && a.source === "HUMAN")).toBe(true);
    expect(listed.some((a) => a.alertId === "alert-script-mcp" && a.source === "SCRIPT")).toBe(true);
    expect(
      listed.some((a) => a.alertId === "alert-mcp-ai-1" && a.source === "AI" && a.status === "paused"),
    ).toBe(true);

    const resumeRes = await client.callTool({
      name: "control_alert",
      arguments: { alertId: "alert-mcp-ai-1", action: "resume" },
    });
    expect(resumeRes.isError).toBeFalsy();
    expect((parseTextContent(resumeRes as never) as AlertRule).status).toBe("active");

    const deactRes = await client.callTool({
      name: "control_alert",
      arguments: { alertId: "alert-mcp-ai-1", action: "deactivate" },
    });
    expect(deactRes.isError).toBeFalsy();
    expect((parseTextContent(deactRes as never) as AlertRule).status).toBe("deactivated");

    // Cross-source FORBIDDEN on HUMAN and SCRIPT alerts
    const crossHuman = await client.callTool({
      name: "control_alert",
      arguments: { alertId: "alert-1", action: "pause" },
    });
    expect(crossHuman.isError).toBe(true);
    expect((parseTextContent(crossHuman as never) as { code: string }).code).toBe("FORBIDDEN");

    const crossScript = await client.callTool({
      name: "control_alert",
      arguments: { alertId: "alert-script-mcp", action: "deactivate" },
    });
    expect(crossScript.isError).toBe(true);
    expect((parseTextContent(crossScript as never) as { code: string }).code).toBe("FORBIDDEN");

    // Watchlists + Pinned Collectors
    const createWl = await client.callTool({
      name: "update_watchlist",
      arguments: {
        watchlistId: "wl-mcp-1",
        name: "MCP AI Watchlist",
        instrumentIds: ["OKX:BTC-USDT-PERP"],
      },
    });
    expect(createWl.isError).toBeFalsy();

    const addWl = await client.callTool({
      name: "update_watchlist",
      arguments: {
        watchlistId: "wl-mcp-1",
        addInstrumentIds: ["BINANCE:BTC-USDT-PERP"],
      },
    });
    expect(addWl.isError).toBeFalsy();
    expect((parseTextContent(addWl as never) as { instrumentIds: string[] }).instrumentIds).toEqual([
      "OKX:BTC-USDT-PERP",
      "BINANCE:BTC-USDT-PERP",
    ]);

    const listWl = await client.callTool({ name: "list_watchlists", arguments: {} });
    expect(listWl.isError).toBeFalsy();
    expect((parseTextContent(listWl as never) as Array<{ watchlistId: string }>).length).toBe(1);

    const addPin = await client.callTool({
      name: "manage_pinned_collectors",
      arguments: { action: "add", instrumentIds: ["OKX:BTC-USDT-PERP"] },
    });
    expect(addPin.isError).toBeFalsy();
    expect(parseTextContent(addPin as never)).toEqual({ instrumentIds: ["OKX:BTC-USDT-PERP"] });

    const badPin = await client.callTool({
      name: "manage_pinned_collectors",
      arguments: { action: "add", instrumentIds: ["OKX:BTC-USDT-SPOT"] },
    });
    expect(badPin.isError).toBe(true);

    const tooManyPin = await client.callTool({
      name: "manage_pinned_collectors",
      arguments: {
        action: "set",
        instrumentIds: Array.from({ length: 11 }, (_, i) => `OKX:INST-${i}-PERP`),
      },
    });
    expect(tooManyPin.isError).toBe(true);

    const audits = await gateway.listAuditRecords({ principal: "HUMAN", actorId: "auditor" }, { limit: 100 });
    expect(
      audits.some(
        (a) =>
          a.principal === "EXTERNAL_AGENT" &&
          a.resource === "alert:alert-1" &&
          a.decision === "DENY",
      ),
    ).toBe(true);
  });

  // Provenance: Ticket 05 (Part 4), ADR-0009 | Scale: medium | Kind: spec
  it("supports get_aggregated_context, LIVE vs BACKTEST query_market_data, explicit gap reporting, AI DownloadJobs, and screen_instruments", async () => {
    const { client, gateway, core, dataFoundation, baseTs } = await setupMcpTest();

    // Seed future bar (tsAvailable > cutoffTs) and OKX bars/derivatives
    const cutoffTs = baseTs + 150_000;
    await dataFoundation.ingestBar({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: baseTs + 180_000,
      tsAvailable: baseTs + 240_000,
      open: assertDecimalStr("50300.0"),
      high: assertDecimalStr("51000.0"),
      low: assertDecimalStr("50200.0"),
      close: assertDecimalStr("50900.0"),
      volume: assertDecimalStr("20.000"),
      isClosed: true,
    });
    await dataFoundation.ingestDerivative({
      instrumentId: "BTC-USDT-PERP",
      kind: "funding_rate",
      tsEvent: baseTs + 60_000,
      tsAvailable: baseTs + 65_000,
      value: assertDecimalStr("0.0005"),
    });
    await dataFoundation.ingestDerivative({
      instrumentId: "BTC-USDT-PERP",
      kind: "funding_rate",
      tsEvent: baseTs + 180_000,
      tsAvailable: baseTs + 240_000,
      value: assertDecimalStr("0.0099"),
    });

    await dataFoundation.ingestBar({
      instrumentId: "OKX:BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: baseTs,
      tsAvailable: baseTs + 60_000,
      open: assertDecimalStr("49900.0"),
      high: assertDecimalStr("50100.0"),
      low: assertDecimalStr("49850.0"),
      close: assertDecimalStr("50050.0"),
      volume: assertDecimalStr("10.000"),
      isClosed: true,
    });
    await dataFoundation.ingestDerivative({
      instrumentId: "OKX:BTC-USDT-PERP",
      kind: "funding_rate",
      tsEvent: baseTs,
      tsAvailable: baseTs + 60_000,
      value: assertDecimalStr("0.0030"),
    });

    // Save an AI signal plugin and enable it for screening & context tests
    await gateway.saveUserPlugin(
      { principal: "HUMAN", actorId: "trader" },
      {
        code: `import { assertDecimalStr, cmpDec } from "@talaria/types";
export const plugin = {
  manifest: {
    id: "signal.mcp-screener-test",
    version: "0.1.0",
    kind: "signal",
    displayName: "MCP Screener Signal",
    paramsSchema: {},
    signalsSchema: {
      breakout: { label: "Breakout", direction: "bullish", description: "Close above 50200" }
    }
  },
  compute(ctx) {
    const threshold = assertDecimalStr("50200");
    const signals = [];
    for (const bar of ctx.bars) {
      if (cmpDec(bar.close, threshold) > 0) {
        signals.push({
          signalName: "breakout",
          tsEvent: bar.tsEvent,
          price: bar.close,
          direction: "bullish"
        });
      }
    }
    return { signals };
  }
};`,
        enabled: true,
      },
    );

    // 1. Create a BACKTEST WakeupEvent (anchor endTs at bar 2 close = baseTs + 120_000)
    const backtestCutoff = baseTs + 120_000;
    const { wakeup } = await gateway.triggerWakeup(
      { principal: "HUMAN", actorId: "trader" },
      {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        analysisMode: "BACKTEST",
        cutoffTs: backtestCutoff,
        anchor: {
          kind: "single_bar",
          startTs: baseTs + 60_000,
          endTs: backtestCutoff,
          label: "Bar 2",
        },
        note: "Audit breakout without lookahead",
      },
    );

    const original = core.getOverlay("ov-human-1")!;
    await core.upsertOverlay({ ...original, overlayId: "reviewed-later" });
    await core.upsertOverlay({ ...original, overlayId: "reviewed-later",
      title: "future review", updatedTs: backtestCutoff + 1 });
    // 2. get_aggregated_context around wakeupId enforces BACKTEST cutoff and returns 3-source annotations + plugins + derivatives
    const ctxRes = await client.callTool({
      name: "get_aggregated_context",
      arguments: { wakeupId: wakeup.wakeupId },
    });
    expect(ctxRes.isError).toBeFalsy();
    const ctxPayload = parseTextContent(ctxRes as never) as {
      analysisMode: string;
      cutoffTs: number;
      bars: BarRecord[];
      plugins: import("../src/agent-context-service.js").AggregatedContextResult["plugins"];
      annotations: {
        overlaysBySource: { HUMAN: unknown[]; SCRIPT: unknown[]; AI: unknown[] };
        alertsBySource: { HUMAN: unknown[]; SCRIPT: unknown[]; AI: unknown[] };
      };
      derivativesSummary: {
        latestByKind: { funding_rate?: { value: string } };
        freshnessByKind?: {
          funding_rate?: { tsEvent: number; tsAvailable: number; ageMs: number; stale: boolean };
        };
      };
    };
    expect(ctxPayload.analysisMode).toBe("BACKTEST");
    expect(ctxPayload.cutoffTs).toBe(backtestCutoff);
    const earlier = await client.callTool({
      name: "get_aggregated_context",
      arguments: { wakeupId: wakeup.wakeupId, anchorTs: baseTs + 60_000, afterBars: 0 },
    });
    expect(earlier.isError).toBeFalsy();
    expect(parseTextContent(earlier as never)).toMatchObject({ wakeup: null, snapshot: null });
    const otherTf = await client.callTool({
      name: "get_aggregated_context",
      arguments: { wakeupId: wakeup.wakeupId, timeframe: "1h", limitBars: 1 },
    });
    expect(otherTf.isError).toBeFalsy();
    expect(parseTextContent(otherTf as never)).toMatchObject({
      timeframe: "1h", snapshot: null, plugins: { source: "CORE_COMPUTE" },
    });
    const analytics = ctxPayload.plugins;
    expect(analytics.marketDataSeries?.points.every(p => p.tsEvent <= backtestCutoff)).toBe(true);
    expect(analytics.aggregatedSignals?.every(s => s.tsEvent <= backtestCutoff)).toBe(true);
    expect(analytics.climateSummary?.cutoffTs).toBeLessThanOrEqual(backtestCutoff);
    expect(ctxPayload.bars.every((b) => b.tsAvailable <= backtestCutoff)).toBe(true);
    expect(ctxPayload.bars.some((b) => b.tsEvent === baseTs + 180_000)).toBe(false);
    expect(
      ctxPayload.plugins.signals.some(
        (s) => s.pluginId === "signal.mcp-screener-test" && s.signal.signalName === "breakout",
      ),
    ).toBe(true);
    expect(ctxPayload.annotations.overlaysBySource.HUMAN.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(ctxPayload.annotations.overlaysBySource)).not.toContain("future review");
    expect(ctxPayload.annotations.alertsBySource.HUMAN.length).toBeGreaterThanOrEqual(1);
    // In BACKTEST mode, future funding_rate (0.0099 at tsAvailable > cutoffTs) MUST NOT leak
    expect(ctxPayload.derivativesSummary.latestByKind.funding_rate?.value).toBe("0.0005");
    expect(ctxPayload.derivativesSummary.freshnessByKind?.funding_rate).toBeDefined();
    expect(typeof ctxPayload.derivativesSummary.freshnessByKind?.funding_rate?.ageMs).toBe("number");
    expect(typeof ctxPayload.derivativesSummary.freshnessByKind?.funding_rate?.stale).toBe("boolean");

    // Attempting to override a BACKTEST wakeup to LIVE mode is rejected
    const bypassRes = await client.callTool({
      name: "get_aggregated_context",
      arguments: { wakeupId: wakeup.wakeupId, analysisMode: "LIVE" },
    });
    expect(bypassRes.isError).toBe(true);
    expect((parseTextContent(bypassRes as never) as { code: string }).code).toBe("LOOKAHEAD_FORBIDDEN");

    // 3. query_market_data: explicit gap reporting when requested history is outside local coverage
    const gapRes = await client.callTool({
      name: "query_market_data",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        analysisMode: "BACKTEST",
        cutoffTs,
        startTs: baseTs - 3_600_000,
        endTs: cutoffTs,
      },
    });
    expect(gapRes.isError).toBeFalsy();
    const gapPayload = parseTextContent(gapRes as never) as {
      bars: BarRecord[];
      coverage: {
        status: string;
        missingRanges: Array<{ startTs: number; endTs: number }>;
        suggestedDownload?: { instrumentId: string; startTs: number; endTs: number };
      };
    };
    expect(gapPayload.coverage.status).toBe("PARTIAL");
    expect(gapPayload.coverage.missingRanges[0]?.startTs).toBe(baseTs - 3_600_000);
    expect(gapPayload.coverage.missingRanges[0]?.endTs).toBe(baseTs);
    expect(gapPayload.coverage.suggestedDownload?.instrumentId).toBe("BTC-USDT-PERP");

    // Uncached timeframe reports MISSING instead of silent empty array
    const emptyRes = await client.callTool({
      name: "query_market_data",
      arguments: {
        instrumentId: "OKX:ETH-USDT-PERP",
        timeframe: "1h",
        analysisMode: "LIVE",
      },
    });
    expect(emptyRes.isError).toBeFalsy();
    const emptyPayload = parseTextContent(emptyRes as never) as {
      bars: BarRecord[];
      coverage: { status: string; missingRanges: unknown[]; message: string };
    };
    expect(emptyPayload.bars).toEqual([]);
    expect(emptyPayload.coverage.status).toBe("MISSING");
    expect(emptyPayload.coverage.missingRanges.length).toBeGreaterThan(0);

    // LIVE mode sees the latest bar at baseTs + 180_000
    const liveRes = await client.callTool({
      name: "query_market_data",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        analysisMode: "LIVE",
      },
    });
    expect(liveRes.isError).toBeFalsy();
    const livePayload = parseTextContent(liveRes as never) as { bars: BarRecord[] };
    expect(livePayload.bars.some((b) => b.tsEvent === baseTs + 180_000)).toBe(true);

    // 4. AI-initiated DownloadJob via MCP, bounded by VenueDataCapability
    const badDl = await client.callTool({
      name: "enqueue_download_job",
      arguments: {
        instrumentId: "OKX:BTC-USDT-PERP",
        timeframes: ["8h"],
        rangePreset: "7d",
      },
    });
    expect(badDl.isError).toBe(true);

    const goodDl = await client.callTool({
      name: "enqueue_download_job",
      arguments: {
        instrumentId: "OKX:BTC-USDT-PERP",
        timeframes: ["15m"],
        rangePreset: "7d",
        includeDerivatives: false,
      },
    });
    expect(goodDl.isError).toBeFalsy();
    const dlJob = parseTextContent(goodDl as never) as { jobId: string; source: string };
    expect(dlJob.source).toBe("AI");

    const listDl = await client.callTool({
      name: "list_download_jobs",
      arguments: { source: "AI" },
    });
    expect(listDl.isError).toBeFalsy();
    expect((parseTextContent(listDl as never) as Array<{ jobId: string }>).some((j) => j.jobId === dlJob.jobId)).toBe(
      true,
    );

    const getDl = await client.callTool({
      name: "get_download_job",
      arguments: { jobId: dlJob.jobId },
    });
    expect(getDl.isError).toBeFalsy();
    expect((parseTextContent(getDl as never) as { jobId: string }).jobId).toBe(dlJob.jobId);
    await dataFoundation.waitForDownloadsIdle();

    // 5. screen_instruments: evaluates multiple instruments in a single call and respects BACKTEST cutoff
    const screenSignalRes = await client.callTool({
      name: "screen_instruments",
      arguments: {
        instrumentIds: ["BTC-USDT-PERP", "OKX:BTC-USDT-PERP", "BINANCE:ETH-USDT-PERP"],
        timeframe: "1m",
        analysisMode: "BACKTEST",
        cutoffTs,
        pluginIds: ["signal.mcp-screener-test"],
        signalNames: ["breakout"],
        signalDirection: "bullish",
      },
    });
    expect(screenSignalRes.isError).toBeFalsy();
    const screenSignal = parseTextContent(screenSignalRes as never) as {
      matchedCount: number;
      matches: Array<{ instrumentId: string; score: number }>;
      coverageGaps: Array<{ instrumentId: string; status: string }>;
    };
    expect(screenSignal.matchedCount).toBe(1);
    expect(screenSignal.matches[0]?.instrumentId).toBe("BTC-USDT-PERP");
    expect(
      screenSignal.coverageGaps.some(
        (g) => g.instrumentId === "BINANCE:ETH-USDT-PERP" && g.status === "MISSING",
      ),
    ).toBe(true);

    // Derivative filter in BACKTEST mode does NOT leak future 0.0099 funding_rate for BTC-USDT-PERP
    const screenBtDerivRes = await client.callTool({
      name: "screen_instruments",
      arguments: {
        instrumentIds: ["BTC-USDT-PERP", "OKX:BTC-USDT-PERP"],
        timeframe: "1m",
        analysisMode: "BACKTEST",
        cutoffTs,
        derivativeFilters: { minFundingRate: "0.0020" },
      },
    });
    expect(screenBtDerivRes.isError).toBeFalsy();
    const screenBtDeriv = parseTextContent(screenBtDerivRes as never) as {
      matches: Array<{ instrumentId: string }>;
    };
    expect(screenBtDeriv.matches.map((m) => m.instrumentId)).toEqual(["OKX:BTC-USDT-PERP"]);
  });

  // Provenance: Ticket 05 (Part 4), ADR-0009 | Scale: medium | Kind: spec
  it("exposes async research scan job MCP tools, MCP Resources with resources/subscribe notifications, and MCP Prompts", async () => {
    const { client, gateway, baseTs } = await setupMcpTest();
    // Use real ResearchScanner-backed ResearchJobManager for async job lifecycle
    gateway.setResearchJobManager(undefined);

    // 1. Async ResearchScanJob submit / list / get / cancel via MCP
    const submitRes = await client.callTool({
      name: "submit_research_scan_job",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        startTs: baseTs,
        endTs: baseTs + 120_000,
      },
    });
    expect(submitRes.isError).toBeFalsy();
    const submittedJob = parseTextContent(submitRes as never) as { jobId: string };
    expect(submittedJob.jobId).toBeTruthy();

    const listJobsRes = await client.callTool({
      name: "list_research_scan_jobs",
      arguments: { limit: 10 },
    });
    expect(listJobsRes.isError).toBeFalsy();
    expect(
      (parseTextContent(listJobsRes as never) as Array<{ jobId: string }>).some(
        (j) => j.jobId === submittedJob.jobId,
      ),
    ).toBe(true);

    const getJobRes = await client.callTool({
      name: "get_research_scan_job",
      arguments: { jobId: submittedJob.jobId },
    });
    expect(getJobRes.isError).toBeFalsy();

    const cancelJobRes = await client.callTool({
      name: "cancel_research_scan_job",
      arguments: { jobId: submittedJob.jobId },
    });
    expect(cancelJobRes.isError).toBeFalsy();

    // 2. MCP Resources: list, templates, read
    const { resources } = await client.listResources();
    for (const uri of MCP_RESOURCE_URIS) {
      expect(resources.some((r) => r.uri === uri)).toBe(true);
    }
    const { resourceTemplates } = await client.listResourceTemplates();
    expect(resourceTemplates.length).toBeGreaterThanOrEqual(5);

    const focusRead = await client.readResource({ uri: "talaria://focus/active" });
    expect(focusRead.contents[0]?.mimeType).toBe("application/json");

    const overlaysRead = await client.readResource({
      uri: "talaria://instruments/BTC-USDT-PERP/overlays",
    });
    const overlaysContent = overlaysRead.contents[0] as { text: string };
    const overlaysJson = JSON.parse(overlaysContent.text) as {
      overlays: Array<{ overlayId: string }>;
    };
    expect(overlaysJson.overlays.some((o) => o.overlayId === "ov-human-1")).toBe(true);

    // 3. resources/subscribe receives notifications/resources/updated when state changes
    const updatedUris: string[] = [];
    client.setNotificationHandler(ResourceUpdatedNotificationSchema, (notif) => {
      updatedUris.push(notif.params.uri);
    });
    await client.subscribeResource({ uri: "talaria://focus/active" });
    await client.subscribeResource({ uri: "talaria://instruments/BTC-USDT-PERP/overlays" });

    const { wakeup, snapshotId } = await gateway.triggerWakeup(
      { principal: "HUMAN", actorId: "trader" },
      {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        analysisMode: "LIVE",
        anchor: {
          kind: "single_bar",
          startTs: baseTs,
          endTs: baseTs,
          label: "Bar 1",
        },
      },
    );
    await gateway.upsertOverlay(
      { principal: "EXTERNAL_AGENT", actorId: "agent" },
      {
        overlayId: "ov-sub-ai-1",
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        snapshotId,
        kind: "key_level",
        source: "AI",
        title: "Subscribed Level",
        geometry: { kind: "key_level", price: assertDecimalStr("50100.0"), startTs: baseTs },
      },
    );

    for (let i = 0; i < 30 && updatedUris.length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(updatedUris).toContain("talaria://focus/active");
    expect(updatedUris).toContain("talaria://instruments/BTC-USDT-PERP/overlays");

    // Dynamic wakeup resource read
    const wakeupRead = await client.readResource({ uri: `talaria://wakeups/${wakeup.wakeupId}` });
    const wakeupContent = wakeupRead.contents[0] as { text: string };
    expect((JSON.parse(wakeupContent.text) as { wakeupId: string }).wakeupId).toBe(
      wakeup.wakeupId,
    );

    // 4. MCP Prompts: list and get
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name).sort()).toEqual([...MCP_PROMPT_NAMES].sort());

    const wakeupPrompt = await client.getPrompt({
      name: "analyze_wakeup_context",
      arguments: { wakeupId: wakeup.wakeupId, focusQuestion: "Is support holding?" },
    });
    expect(wakeupPrompt.messages[0]?.role).toBe("user");
    expect((wakeupPrompt.messages[0]?.content as { text: string }).text).toContain(wakeup.wakeupId);

    const alertPrompt = await client.getPrompt({
      name: "review_alert_trigger",
      arguments: { alertId: "alert-1", instrumentId: "BTC-USDT-PERP" },
    });
    expect((alertPrompt.messages[0]?.content as { text: string }).text).toContain("alert-1");
  });

  // Provenance: Ticket 02 (Unified Indicator & Alert Engine), ADR-0011 | Scale: medium | Kind: spec
  it("freeze_or_get_snapshot MCP tool passes through multi-instance pluginInstances and OutputSource cleanly", async () => {
    const { client, baseTs } = await setupMcpTest();

    const freezeRes = await client.callTool({
      name: "freeze_or_get_snapshot",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: baseTs + 180_000,
        limitBars: 10,
        pluginInstances: [
          {
            pluginId: "classic.ema",
            instanceId: "ema-50",
            version: "1.0.0",
            params: { length: 50 },
            classic: true,
            displayName: "EMA 50",
            source: "HUMAN",
          },
          {
            pluginId: "classic.ema",
            instanceId: "ema-20",
            version: "1.0.0",
            params: { length: 20 },
            classic: true,
            displayName: "EMA 20",
            source: "AI",
          },
        ],
      },
    });
    expect(freezeRes.isError).toBeFalsy();
    const frozen = parseTextContent(freezeRes as never) as {
      snapshotId: string;
      pluginContext?: Array<{
        pluginId: string;
        instanceId?: string;
        version: string;
        enabled: boolean;
        params: Record<string, unknown>;
        classic?: boolean;
        displayName?: string;
        source?: string;
      }>;
    };
    const emaInstances = frozen.pluginContext?.filter((e) => e.pluginId === "classic.ema");
    expect(emaInstances).toEqual([
      {
        pluginId: "classic.ema",
        instanceId: "ema-20",
        version: "1.0.0",
        enabled: true,
        params: { color: "#5b9cf6", length: 20, offset: 0, source: "Close" },
        classic: true,
        displayName: "EMA 20",
        source: "AI",
      },
      {
        pluginId: "classic.ema",
        instanceId: "ema-50",
        version: "1.0.0",
        enabled: true,
        params: { color: "#5b9cf6", length: 50, offset: 0, source: "Close" },
        classic: true,
        displayName: "EMA 50",
        source: "HUMAN",
      },
    ]);
    expect(frozen.pluginContext?.some((e) => e.pluginId === "structure.fvg")).toBe(true);

    const getRes = await client.callTool({
      name: "freeze_or_get_snapshot",
      arguments: { snapshotId: frozen.snapshotId },
    });
    expect(getRes.isError).toBeFalsy();
    const fetched = parseTextContent(getRes as never) as { pluginContext?: unknown[] };
    expect(fetched.pluginContext).toEqual(frozen.pluginContext);
  });

  // Provenance: Ticket 03 & Ticket 04, ADR-0011 | Scale: medium | Kind: spec
  it("upsert_alert supports rule-owned indicator_condition params and submit_research_scan_job forwards indicatorConditions", async () => {
    const { client, gateway, core, baseTs } = await setupMcpTest();

    // Seed HUMAN indicator_condition alert to test cross-source protection
    await gateway.upsertAlertRule(
      { principal: "HUMAN", actorId: "human-ui" },
      {
        alertId: "alert-mcp-human-ind",
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        name: "Human EMA Rule",
        condition: {
          kind: "indicator_condition",
          lhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 20 } },
          op: "gt",
          rhs: { kind: "constant", value: assertDecimalStr("49000") },
          evaluationMode: "on_bar_close",
        },
        createdTs: baseTs,
        updatedTs: baseTs,
      },
    );

    const freezeRes = await client.callTool({
      name: "freeze_or_get_snapshot",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: baseTs + 180_000,
        limitBars: 10,
      },
    });
    const snap = parseTextContent(freezeRes as never) as { snapshotId: string };

    // AI creates an indicator_condition rule with rule-owned params
    const upsertRes = await client.callTool({
      name: "upsert_alert",
      arguments: {
        alertId: "alert-mcp-ai-ind",
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        name: "AI EMA Cross",
        condition: {
          kind: "indicator_condition",
          lhs: {
            kind: "series",
            pluginId: "classic.ema",
            seriesKey: "ema",
            params: { length: 20, source: "Close" },
          },
          op: "cross_above",
          rhs: {
            kind: "series",
            pluginId: "classic.ema",
            seriesKey: "ema",
            params: { length: 50, source: "Close" },
          },
          evaluationMode: "on_bar_close",
        },
        snapshotId: snap.snapshotId,
      },
    });
    expect(upsertRes.isError).toBeFalsy();
    const createdRule = parseTextContent(upsertRes as never) as AlertRule;
    expect(createdRule.source).toBe("AI");
    expect(createdRule.condition.kind).toBe("indicator_condition");

    // Modifying plugin config in core must not alter rule-owned params returned by list_alerts
    await core.setPluginConfig({
      pluginId: "classic.ema",
      enabled: true,
      params: { length: 99, source: "Open", offset: 0, color: "#5b9cf6" },
      updatedTs: baseTs + 200_000,
    });
    const listRes = await client.callTool({
      name: "list_alerts",
      arguments: { instrumentId: "BTC-USDT-PERP" },
    });
    expect(listRes.isError).toBeFalsy();
    const listed = parseTextContent(listRes as never) as AlertRule[];
    const aiRule = listed.find((r) => r.alertId === "alert-mcp-ai-ind");
    expect(aiRule?.condition).toEqual(createdRule.condition);

    // Cross-source mutation on HUMAN indicator_condition alert must fail FORBIDDEN
    const crossRes = await client.callTool({
      name: "upsert_alert",
      arguments: {
        alertId: "alert-mcp-human-ind",
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        name: "Hijack",
        condition: {
          kind: "indicator_condition",
          lhs: { kind: "price", field: "close" },
          op: "gt",
          rhs: { kind: "constant", value: "100" },
          evaluationMode: "on_bar_close",
        },
      },
    });
    expect(crossRes.isError).toBe(true);
    expect((parseTextContent(crossRes as never) as { code: string }).code).toBe("FORBIDDEN");

    // submit_research_scan_job forwards indicatorConditions cleanly
    const jobRes = await client.callTool({
      name: "submit_research_scan_job",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        startTs: baseTs,
        endTs: baseTs + 120_000,
        indicatorConditions: [
          {
            kind: "indicator_condition",
            lhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 20 } },
            op: "cross_above",
            rhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 50 } },
            evaluationMode: "on_bar_close",
          },
        ],
      },
    });
    expect(jobRes.isError).toBeFalsy();
    const submittedJob = parseTextContent(jobRes as never) as {
      jobId: string;
      request: { indicatorConditions?: unknown[] };
    };
    expect(submittedJob.request.indicatorConditions).toHaveLength(1);
  });

  it("upsert_alert accepts gte/lte and triggerOnce: true, exposes triggerOnce in list_alerts, and auto-deactivates on first trigger", async () => {
    const { client, core, dataFoundation, baseTs } = await setupMcpTest();
    const tf15m = 15 * 60_000;
    const bar0Ts = baseTs;
    const bar1Ts = baseTs + tf15m;
    await dataFoundation.ingestBar({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      tsEvent: bar0Ts,
      tsAvailable: bar0Ts + tf15m,
      open: assertDecimalStr("48700.0"),
      high: assertDecimalStr("49500.0"),
      low: assertDecimalStr("48600.0"),
      close: assertDecimalStr("49354.7"),
      volume: assertDecimalStr("100.000"),
      isClosed: true,
    });

    const createRes = await client.callTool({
      name: "upsert_alert",
      arguments: {
        alertId: "alert-mcp-15m-pullback",
        instrumentId: "BTC-USDT-PERP",
        timeframe: "15m",
        name: "15m first pullback",
        triggerOnce: true,
        cooldownMs: 0,
        condition: {
          kind: "indicator_condition",
          lhs: { kind: "price", field: "low" },
          op: "lte",
          rhs: { kind: "constant", value: "48828.3" },
          evaluationMode: "on_bar_close",
        },
      },
    });
    expect(createRes.isError).toBeFalsy();
    const created = parseTextContent(createRes as never) as AlertRule;
    expect(created.triggerOnce).toBe(true);
    expect(created.timeframe).toBe("15m");
    expect(created.condition.kind).toBe("indicator_condition");

    const listedActive = parseTextContent(
      (await client.callTool({
        name: "list_alerts",
        arguments: { instrumentId: "BTC-USDT-PERP" },
      })) as never,
    ) as AlertRule[];
    expect(listedActive.find((r) => r.alertId === "alert-mcp-15m-pullback")?.triggerOnce).toBe(true);

    // First closed 15m bar reaching 48828.3 triggers and auto-deactivates even though prev bar low was 48600
    const bar1 = {
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m" as const,
      tsEvent: bar1Ts,
      tsAvailable: bar1Ts + tf15m,
      open: assertDecimalStr("49354.7"),
      high: assertDecimalStr("49400.0"),
      low: assertDecimalStr("48828.3"),
      close: assertDecimalStr("49050.0"),
      volume: assertDecimalStr("80.000"),
      isClosed: true,
    };
    await dataFoundation.ingestBar(bar1);
    const firstTriggers = await core.processMarketTick({
      instrumentId: bar1.instrumentId,
      timeframe: "15m",
      tsEvent: bar1.tsEvent,
      tsAvailable: bar1.tsAvailable,
      bar: bar1,
      isBarClosed: true,
    });
    expect(firstTriggers.map((t) => t.alertId)).toEqual(["alert-mcp-15m-pullback"]);

    const listedAfter = parseTextContent(
      (await client.callTool({
        name: "list_alerts",
        arguments: { instrumentId: "BTC-USDT-PERP" },
      })) as never,
    ) as AlertRule[];
    expect(listedAfter.find((r) => r.alertId === "alert-mcp-15m-pullback")).toBeUndefined();

    const listedWithDeactivated = parseTextContent(
      (await client.callTool({
        name: "list_alerts",
        arguments: { instrumentId: "BTC-USDT-PERP", includeDeactivated: true },
      })) as never,
    ) as AlertRule[];
    const deactivatedRule = listedWithDeactivated.find((r) => r.alertId === "alert-mcp-15m-pullback");
    expect(deactivatedRule?.status).toBe("deactivated");
    expect(deactivatedRule?.triggerOnce).toBe(true);

    // Subsequent closed 15m bar stays silent
    const bar2Ts = bar1Ts + tf15m;
    const bar2 = {
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m" as const,
      tsEvent: bar2Ts,
      tsAvailable: bar2Ts + tf15m,
      open: assertDecimalStr("49050.0"),
      high: assertDecimalStr("49100.0"),
      low: assertDecimalStr("48500.0"),
      close: assertDecimalStr("48600.0"),
      volume: assertDecimalStr("80.000"),
      isClosed: true,
    };
    await dataFoundation.ingestBar(bar2);
    const secondTriggers = await core.processMarketTick({
      instrumentId: bar2.instrumentId,
      timeframe: "15m",
      tsEvent: bar2.tsEvent,
      tsAvailable: bar2.tsAvailable,
      bar: bar2,
      isBarClosed: true,
    });
    expect(secondTriggers).toHaveLength(0);

    // Also verify gte operator accepted via upsert_alert
    const gteRes = await client.callTool({
      name: "upsert_alert",
      arguments: {
        alertId: "alert-mcp-15m-gte",
        instrumentId: "BTC-USDT-PERP",
        timeframe: "15m",
        name: "15m short bounce",
        triggerOnce: true,
        condition: {
          kind: "indicator_condition",
          lhs: { kind: "price", field: "high" },
          op: "gte",
          rhs: { kind: "constant", value: "50500" },
          evaluationMode: "on_bar_close",
        },
      },
    });
    expect(gteRes.isError).toBeFalsy();
    expect((parseTextContent(gteRes as never) as AlertRule).triggerOnce).toBe(true);
  });

  it("computes requested disabled pluginIds with >= 200 warmup bars in get_aggregated_context while trimming series to limitBars and enforcing BACKTEST cutoff", async () => {
    const { client, core, dataFoundation, baseTs } = await setupMcpTest();

    await core.setPluginConfig({
      pluginId: "indicator.market-regime",
      enabled: false,
      params: {},
      updatedTs: baseTs,
    });

    const tfMs = 4 * 60 * 60_000;
    const start4h = baseTs - 80 * tfMs;
    for (let i = 0; i < 80; i += 1) {
      const tsEvent = start4h + i * tfMs;
      const openVal = 40000 + i * 50;
      const closeVal = openVal + (i % 3 === 0 ? -20 : 45);
      await dataFoundation.ingestBar({
        instrumentId: "BTC-USDT-PERP",
        timeframe: "4h",
        tsEvent,
        tsAvailable: tsEvent + tfMs,
        open: assertDecimalStr(openVal.toFixed(1)),
        high: assertDecimalStr((Math.max(openVal, closeVal) + 30).toFixed(1)),
        low: assertDecimalStr((Math.min(openVal, closeVal) - 25).toFixed(1)),
        close: assertDecimalStr(closeVal.toFixed(1)),
        volume: assertDecimalStr("100.000"),
        isClosed: true,
      });
    }

    // Add a future closed bar beyond a backtest cutoff
    const backtestCutoff = start4h + 75 * tfMs;
    const futureTs = start4h + 80 * tfMs;
    await dataFoundation.ingestBar({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "4h",
      tsEvent: futureTs,
      tsAvailable: futureTs + tfMs,
      open: assertDecimalStr("45000.0"),
      high: assertDecimalStr("46000.0"),
      low: assertDecimalStr("44900.0"),
      close: assertDecimalStr("45800.0"),
      volume: assertDecimalStr("120.000"),
      isClosed: true,
    });

    const liveRes = await client.callTool({
      name: "get_aggregated_context",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "4h",
        limitBars: 1,
        pluginIds: ["indicator.market-regime"],
        includeDerivatives: false,
        includeOverlaysAndAlerts: false,
      },
    });
    expect(liveRes.isError).toBeFalsy();
    const livePayload = parseTextContent(liveRes as never) as {
      bars: BarRecord[];
      plugins: {
        source: string;
        seriesByPlugin: Record<string, Array<{ tsEvent: number; values: Record<string, string | null> }>>;
      };
    };
    expect(livePayload.bars).toHaveLength(1);
    expect(livePayload.plugins).toMatchObject({
      climateSummary: expect.any(Object), aggregatedSignals: expect.any(Array),
      marketDataSeries: { points: expect.any(Array) },
    });
    const liveSeries = livePayload.plugins.seriesByPlugin["indicator.market-regime"];
    expect(liveSeries).toHaveLength(1);
    expect(liveSeries?.[0]?.values.regimeCode).not.toBeNull();
    expect(liveSeries?.[0]?.values.volRatio).not.toBeNull();

    const btRes = await client.callTool({
      name: "get_aggregated_context",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "4h",
        analysisMode: "BACKTEST",
        cutoffTs: backtestCutoff,
        limitBars: 1,
        pluginIds: ["indicator.market-regime"],
        includeDerivatives: false,
        includeOverlaysAndAlerts: false,
      },
    });
    expect(btRes.isError).toBeFalsy();
    const btPayload = parseTextContent(btRes as never) as {
      bars: BarRecord[];
      plugins: {
        seriesByPlugin: Record<string, Array<{ tsEvent: number; values: Record<string, string | null> }>>;
      };
    };
    expect(btPayload.bars).toHaveLength(1);
    expect(btPayload.bars[0]!.tsAvailable).toBeLessThanOrEqual(backtestCutoff);
    const btSeries = btPayload.plugins.seriesByPlugin["indicator.market-regime"];
    expect(btSeries).toHaveLength(1);
    expect(btSeries?.[0]?.tsEvent).toBe(btPayload.bars[0]?.tsEvent);
    expect(btSeries?.[0]?.values.regimeCode).not.toBeNull();
  });

  it("synchronously catches up LIVE tail bars and reports honest PARTIAL tail lag outside the settlement grace window", async () => {
    const dir = makeTempDir();
    const h1Ms = 60 * 60_000;
    const t0 = Date.UTC(2026, 11, 15, 0, 0, 0);
    let clock = t0 + 2 * h1Ms + 10_000; // 10s past 02:00 close (> 3s grace)
    let feedReturnsTail = true;

    const instrumentId = "BINANCE:BTC-USDT-PERP";
    const make1hBar = (tsEvent: number, closeStr: string): BarRecord => ({
      instrumentId,
      timeframe: "1h",
      tsEvent,
      tsAvailable: tsEvent + h1Ms,
      open: assertDecimalStr(closeStr),
      high: assertDecimalStr(closeStr),
      low: assertDecimalStr(closeStr),
      close: assertDecimalStr(closeStr),
      volume: assertDecimalStr("25.000"),
      isClosed: true,
    });

    const feed: MarketFeed = {
      async fetchHistoricalBars(inst, tf, opts) {
        if (inst.instrumentId !== instrumentId || tf !== "1h") {
          return [];
        }
        if (!feedReturnsTail) {
          throw new Error("Simulated upstream failure");
        }
        const since = opts?.sinceTs ?? t0;
        const until = opts?.untilTs ?? clock;
        const candidates = [make1hBar(t0, "50100.0"), make1hBar(t0 + h1Ms, "50200.0"), make1hBar(t0 + 2 * h1Ms, "50300.0")];
        return candidates.filter((b) => b.tsEvent >= since && b.tsEvent <= until);
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
    };

    const dataFoundation = new TalariaDataFoundation({
      dataDir: dir,
      feed,
      autoBackfillOnEmpty: true,
      now: () => clock,
    });
    await dataFoundation.promoteToArchivedDataset(instrumentId, "manual_ingest");
    await dataFoundation.ingestBar(make1hBar(t0, "50100.0"));

    const core = new DeterministicCore({
      dataFoundation,
      dbPath: path.join(dir, "core_state.sqlite"),
      now: () => clock,
    });
    const gateway = new PermissionGateway({
      dataFoundation,
      core,
      dbPath: path.join(dir, "gateway.sqlite"),
      now: () => clock,
    });
    const mcpServer = createMcpServer(gateway, { actorId: "test-tail-agent" });
    const client = new Client({ name: "tail-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);
    await client.connect(clientTransport);
    cleanups.push(async () => {
      await client.close();
      await mcpServer.close();
      gateway.close();
      core.close();
      await dataFoundation.close();
    });

    // 1. Working upstream: LIVE query_market_data catches up 01:00 bar synchronously and reports COMPLETE
    const syncedRes = await client.callTool({
      name: "query_market_data",
      arguments: {
        instrumentId,
        timeframe: "1h",
        analysisMode: "LIVE",
        includeDerivatives: false,
      },
    });
    expect(syncedRes.isError).toBeFalsy();
    const syncedPayload = parseTextContent(syncedRes as never) as {
      bars: BarRecord[];
      coverage: { status: string; missingRanges: Array<{ startTs: number; endTs: number }> };
    };
    expect(syncedPayload.bars.map((b) => b.tsEvent)).toEqual([t0, t0 + h1Ms]);
    expect(syncedPayload.coverage.status).toBe("COMPLETE");
    expect(syncedPayload.coverage.missingRanges).toEqual([]);

    // 2. Advance past 03:00 while upstream fails:
    //    2a. Within 3s grace (03:00 + 1s): coverage remains COMPLETE (no false alarm)
    feedReturnsTail = false;
    clock = t0 + 3 * h1Ms + 1_000;
    const graceRes = await client.callTool({
      name: "get_aggregated_context",
      arguments: {
        instrumentId,
        timeframe: "1h",
        analysisMode: "LIVE",
        includeDerivatives: false,
        includePlugins: false,
        includeOverlaysAndAlerts: false,
      },
    });
    expect(graceRes.isError).toBeFalsy();
    const gracePayload = parseTextContent(graceRes as never) as {
      bars: BarRecord[];
      coverage: { status: string; missingRanges: Array<{ startTs: number; endTs: number }> };
    };
    expect(gracePayload.bars.map((b) => b.tsEvent)).toEqual([t0, t0 + h1Ms]);
    expect(gracePayload.coverage.status).toBe("COMPLETE");

    //    2b. Past 3s grace (03:00 + 10s): query_market_data & get_aggregated_context honestly report PARTIAL with missing tail [02:00, 03:00)
    clock = t0 + 3 * h1Ms + 10_000;
    const staleMarketRes = await client.callTool({
      name: "query_market_data",
      arguments: {
        instrumentId,
        timeframe: "1h",
        analysisMode: "LIVE",
        includeDerivatives: false,
      },
    });
    const staleMarketPayload = parseTextContent(staleMarketRes as never) as {
      bars: BarRecord[];
      coverage: { status: string; missingRanges: Array<{ startTs: number; endTs: number }> };
    };
    expect(staleMarketPayload.coverage.status).toBe("PARTIAL");
    expect(staleMarketPayload.coverage.missingRanges).toEqual([
      { startTs: t0 + 2 * h1Ms, endTs: t0 + 3 * h1Ms },
    ]);

    const staleCtxRes = await client.callTool({
      name: "get_aggregated_context",
      arguments: {
        instrumentId,
        timeframe: "1h",
        analysisMode: "LIVE",
        includeDerivatives: false,
        includePlugins: false,
        includeOverlaysAndAlerts: false,
      },
    });
    const staleCtxPayload = parseTextContent(staleCtxRes as never) as {
      coverage: { status: string; missingRanges: Array<{ startTs: number; endTs: number }> };
    };
    expect(staleCtxPayload.coverage.status).toBe("PARTIAL");
    expect(staleCtxPayload.coverage.missingRanges).toEqual([
      { startTs: t0 + 2 * h1Ms, endTs: t0 + 3 * h1Ms },
    ]);
  });

  it("includes live tradingMode in get_system_health tool and talaria://system/health resource across mode transitions", async () => {
    const { client, gateway } = await setupMcpTest();
    const humanCtx = { principal: "HUMAN" as const, actorId: "human-1" };

    const readHealth = async () => {
      const toolRes = await client.callTool({ name: "get_system_health", arguments: {} });
      expect(toolRes.isError).toBeFalsy();
      const toolPayload = parseTextContent(toolRes as never) as {
        tradingMode: string;
        summary: { status: string };
        anomalies: unknown[];
      };

      const resourceRes = await client.readResource({ uri: "talaria://system/health" });
      const resourceText = (resourceRes.contents[0] as { text: string }).text;
      const resourcePayload = JSON.parse(resourceText) as {
        tradingMode: string;
        summary: { status: string };
        activeAnomalies: unknown[];
      };
      return { toolPayload, resourcePayload };
    };

    const initial = await readHealth();
    expect(initial.toolPayload.tradingMode).toBe("ANALYSIS_ONLY");
    expect(initial.resourcePayload.tradingMode).toBe("ANALYSIS_ONLY");

    await gateway.setTradingMode(humanCtx, "ACTIVE", "Enable live mode");
    const active = await readHealth();
    expect(active.toolPayload.tradingMode).toBe("ACTIVE");
    expect(active.resourcePayload.tradingMode).toBe("ACTIVE");

    await gateway.triggerLatchingStop(humanCtx, "Test manual stop");
    const latched = await readHealth();
    expect(latched.toolPayload.tradingMode).toBe("LATCHED_STOP");
    expect(latched.resourcePayload.tradingMode).toBe("LATCHED_STOP");

    await gateway.releaseLatchingStop(humanCtx);
    const released = await readHealth();
    expect(released.toolPayload.tradingMode).toBe("ANALYSIS_ONLY");
    expect(released.resourcePayload.tradingMode).toBe("ANALYSIS_ONLY");
  });
});
