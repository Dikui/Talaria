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
import { afterEach, describe, expect, it } from "vitest";
import { assertDecimalStr, type AlertRule, type BarRecord } from "@talaria/types";
import { FixtureMarketFeed, TalariaDataFoundation } from "@talaria/data-foundation";
import { DeterministicCore } from "@talaria/core";
import { PermissionGateway } from "../src/permission-gateway.js";
import { createMcpServer, MCP_TOOL_NAMES } from "../src/mcp-server.js";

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

  return { client, gateway, core, baseTs };
}

function parseTextContent(result: { content: Array<{ type: string; text?: string }> }): unknown {
  const first = result.content[0];
  if (!first || first.type !== "text" || typeof first.text !== "string") {
    throw new Error("Expected text content in MCP tool result");
  }
  return JSON.parse(first.text);
}

describe("Talaria MCP Server", () => {
  it("exposes ONLY the controlled tools and no forbidden execution tools", async () => {
    const { client } = await setupMcpTest();
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();

    expect(names).toEqual([...MCP_TOOL_NAMES].sort());
    expect(names).toHaveLength(MCP_TOOL_NAMES.length);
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

    const deactOvRes = await client.callTool({
      name: "deactivate_chart_overlay",
      arguments: { overlayId: "ov-mcp-ai-1" },
    });
    expect(deactOvRes.isError).toBeFalsy();
    expect((parseTextContent(deactOvRes as never) as { active: boolean }).active).toBe(false);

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
      microstructure: Array<{ kind: string; realtimeOnly: boolean; includedInHistoricalDownload: boolean }>;
    };
    expect(okxCap.venue).toBe("okx");
    expect(okxCap.microstructure.every((m) => m.realtimeOnly && !m.includedInHistoricalDownload)).toBe(
      true,
    );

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
    expect(saved.reload.builtinCount).toBe(11);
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
});
