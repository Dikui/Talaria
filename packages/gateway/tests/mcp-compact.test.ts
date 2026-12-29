/**
 * Tests for opt-in `detail: "compact"` MCP response compaction helpers and server wiring.
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { DeterministicCore } from "@talaria/core";
import { FixtureMarketFeed, TalariaDataFoundation } from "@talaria/data-foundation";
import { assertDecimalStr, type BarRecord, type DerivativeRecord, type MarketBriefing } from "@talaria/types";
import {
  compactAggregatedContextResult,
  compactAnalysisConclusionsResult,
  compactBriefingsResult,
  compactQueryMarketDataResult,
  compactSnapshotResult,
  compactSystemHealthResult,
} from "../src/mcp-compact.js";
import { createMcpServer } from "../src/mcp-server.js";
import { PermissionGateway } from "../src/permission-gateway.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-mcp-compact-"));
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

function makeBar(tsEvent: number, close = "50000.0"): BarRecord {
  return {
    instrumentId: "BTC-USDT-PERP",
    timeframe: "1m",
    tsEvent,
    tsAvailable: tsEvent + 60_000,
    open: assertDecimalStr(close),
    high: assertDecimalStr("50100.0"),
    low: assertDecimalStr("49900.0"),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("10.0"),
    isClosed: true,
  };
}

function makeDeriv(kind: DerivativeRecord["kind"], tsEvent: number, value: string): DerivativeRecord {
  return {
    instrumentId: "BTC-USDT-PERP",
    kind,
    tsEvent,
    tsAvailable: tsEvent + 1_000,
    value: assertDecimalStr(value),
  };
}

async function setupMcpCompactTest(replaySandboxSessionId?: string) {
  const dir = makeTempDir();
  const baseTs = 1_700_000_000_000;
  const bars = Array.from({ length: 65 }, (_, i) =>
    makeBar(baseTs + i * 60_000, String(50000 + i)),
  );
  const feed = new FixtureMarketFeed({ bars });
  let clock = baseTs + 70 * 60_000;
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

  const gateway = new PermissionGateway({
    dataFoundation,
    core,
    dbPath: path.join(dir, "gateway.sqlite"),
    now,
  });

  const mcpServer = createMcpServer(gateway, {
    actorId: "test-compact-agent",
    ...(replaySandboxSessionId ? { replaySandboxSessionId } : {}),
  });
  const client = new Client({ name: "test-compact-client", version: "1.0.0" });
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

  return { client, gateway, core, dataFoundation, baseTs, cutoffTs: baseTs + 66 * 60_000 };
}

function parseTextContent(result: { content: Array<{ type: string; text?: string }> }): unknown {
  const first = result.content[0];
  if (!first || first.type !== "text" || typeof first.text !== "string") {
    throw new Error("Expected text content in MCP tool result");
  }
  return JSON.parse(first.text);
}

describe("mcp-compact unit helpers", () => {
  it("compacts system health, snapshot freeze vs read, and briefings while preserving contracts", () => {
    const anomalies = Array.from({ length: 25 }, (_, i) => ({
      anomalyId: `anom-${i}`,
      fingerprint: `fp-${i}`,
      category: "DATA_INTEGRITY",
      severity: "warn",
      sourceLayer: "data-foundation",
      code: "GAP",
      message: `gap ${i}`,
      status: "active",
      occurrences: 1,
      firstSeenTs: i,
      lastSeenTs: i,
    })) as never[];
    const health = compactSystemHealthResult({
      tradingMode: "ACTIVE",
      summary: { status: "healthy" } as never,
      anomalies,
      instrumentHealth: { status: "healthy" },
    });
    expect(health.tradingMode).toBe("ACTIVE");
    expect(health.anomalies).toHaveLength(20);
    expect(health.anomaliesTruncatedFrom).toBe(25);
    expect(health.instrumentHealth).toEqual({ status: "healthy" });

    const snap = {
      snapshotId: "snap-1",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "4h" as const,
      cutoffTs: 1000,
      createdTs: 1001,
      reason: "AGENT_PROPOSAL" as const,
      sha256: "abc",
      barCount: 2,
      derivativeCount: 1,
      parquetPath: "/tmp/ignored.parquet",
      pluginContext: [
        { pluginId: "indicator.market-regime", version: "1.0.0", enabled: true, params: {} },
      ],
      view: {
        instrument: { instrumentId: "BTC-USDT-PERP" } as never,
        timeframe: "4h" as const,
        cutoffTs: 1000,
        bars: [makeBar(1), makeBar(2), makeBar(3)],
        derivatives: [makeDeriv("funding_rate", 1, "0.0001"), makeDeriv("open_interest", 2, "100")],
      },
    };
    const frozen = compactSnapshotResult(snap, "freeze");
    expect(frozen.operation).toBe("freeze");
    expect(frozen.barsOmittedCount).toBe(3);
    expect(frozen.derivativesOmittedCount).toBe(2);
    expect(frozen.pluginContextCount).toBe(1);
    expect(frozen.pluginContext).toBeUndefined();
    expect("view" in frozen).toBe(false);
    expect("parquetPath" in frozen).toBe(false);

    const read = compactSnapshotResult(snap, "read");
    expect(read.operation).toBe("read");
    expect(read.pluginContext).toHaveLength(1);

    const briefings: MarketBriefing[] = [
      {
        briefingId: "brf-1",
        instrumentId: "BTC-USDT-PERP",
        timeframe: "4h",
        source: "AI",
        title: "t",
        summary: "s",
        keyFindings: ["k1"],
        rationale: "r".repeat(650),
        evidenceRefs: Array.from({ length: 12 }, (_, i) => `ev-${i}`),
        snapshotId: "snap-1",
        createdTs: 1,
        updatedTs: 2,
        active: true,
      },
    ];
    const compactBriefings = compactBriefingsResult(briefings);
    expect(Array.isArray(compactBriefings)).toBe(true);
    expect(compactBriefings[0]!.rationaleTruncated).toBe(true);
    expect(compactBriefings[0]!.evidenceRefs).toHaveLength(8);
    expect(compactBriefings[0]!.evidenceRefsTruncatedFrom).toBe(12);
  });

  it("keeps derivatives as an array in query_market_data and retains tail points in get_aggregated_context", () => {
    const derivatives = Array.from({ length: 24 }, (_, i) =>
      makeDeriv(i % 2 === 0 ? "funding_rate" : "open_interest", 1000 + i, String(i)),
    );
    const q = compactQueryMarketDataResult(
      {
        instrument: { instrumentId: "BTC-USDT-PERP" } as never,
        timeframe: "1m",
        analysisMode: "LIVE",
        cutoffTs: 2000,
        truncatedToCutoff: false,
        bars: Array.from({ length: 205 }, (_, i) => makeBar(i * 60_000)),
        derivatives,
        coverage: { status: "COMPLETE" } as never,
      },
      200,
      20,
    );
    expect(q.bars).toHaveLength(200);
    expect(q.barsTruncatedFrom).toBe(205);
    expect(Array.isArray(q.derivatives)).toBe(true);
    expect(q.derivativesTruncatedFrom).toBe(24);
    expect(q.derivatives).toHaveLength(2);
    expect(q.derivatives.map((d) => d.kind)).toEqual(["funding_rate", "open_interest"]);
    expect(q.derivatives.map((d) => d.value)).toEqual(["22", "23"]);

    const series = Array.from({ length: 45 }, (_, i) => ({ tsEvent: i, value: i }));
    const ctx = compactAggregatedContextResult(
      {
        instrument: { instrumentId: "BTC-USDT-PERP" } as never,
        timeframe: "4h",
        analysisMode: "LIVE",
        cutoffTs: 5000,
        anchorTs: 5000,
        truncatedToCutoff: false,
        wakeup: null,
        snapshot: null,
        bars: Array.from({ length: 70 }, (_, i) => makeBar(i * 60_000)),
        anchorBar: null,
        coverage: { status: "COMPLETE" } as never,
        plugins: {
          source: "CORE_COMPUTE",
          activePlugins: [
            { id: "classic.ema", kind: "indicator", displayName: "EMA", classic: true },
            { id: "indicator.market-regime", kind: "indicator", displayName: "Market Regime" },
          ] as never[],
          marketDataSeries: { points: series } as never,
          aggregatedSignals: series as never,
          seriesByPlugin: { "indicator.market-regime": series as never },
          seriesMetaByPlugin: { "indicator.market-regime": { a: { label: "x".repeat(4500) } } as never },
          seriesByInstance: { "inst-1": series as never },
          seriesMetaByInstance: { "inst-1": { a: { label: "ok" } } as never },
          overlays: [],
          signals: Array.from({ length: 35 }, (_, i) => ({ id: `sig-${i}` })) as never[],
        },
        annotations: {
          overlaysBySource: { HUMAN: [], SCRIPT: [], AI: [] },
          briefingsBySource: { HUMAN: [], SCRIPT: [], AI: [] },
          alertsBySource: { HUMAN: [], SCRIPT: [], AI: [] },
          recentAlertTriggers: [],
        },
        derivativesSummary: {
          latestByKind: {},
          basis: null,
          latestTs: null,
          recordCount: 0,
        },
      },
      { maxBars: 60, maxSeriesPoints: 30, maxSignals: 30, maxSeriesMetaChars: 4000 },
    );
    expect(ctx.bars).toHaveLength(60);
    expect(ctx.barsTruncatedFrom).toBe(70);
    expect(ctx.plugins.marketDataSeries?.points).toEqual(series.slice(-30));
    expect(ctx.plugins.aggregatedSignals).toEqual(series.slice(-30));
    expect(ctx.plugins.marketDataPointsTruncatedFrom).toBe(45);
    expect(ctx.plugins.aggregatedSignalsTruncatedFrom).toBe(45);
    expect(ctx.plugins.activePluginsSummary).toEqual({
      totalRegistered: 2,
      classicCount: 1,
      corePlugins: [{ id: "indicator.market-regime", kind: "indicator", displayName: "Market Regime" }],
    });
    expect(ctx.plugins.seriesByPlugin["indicator.market-regime"]).toHaveLength(30);
    expect(
      (ctx.plugins.seriesByPlugin["indicator.market-regime"]![29] as unknown as { tsEvent: number }).tsEvent,
    ).toBe(44);
    expect(ctx.plugins.seriesTruncatedFromByPlugin).toEqual({ "indicator.market-regime": 45 });
    expect(ctx.plugins.seriesTruncatedFromByInstance).toEqual({ "inst-1": 45 });
    expect(ctx.plugins.seriesMetaByPlugin).toBeUndefined();
    expect(ctx.plugins.seriesMetaByPluginOmitted).toBe(true);
    expect(ctx.plugins.seriesMetaByInstance).toBeDefined();
    expect(ctx.plugins.signals).toHaveLength(30);
    expect(ctx.plugins.signalsTruncatedFrom).toBe(35);

    const conc = compactAnalysisConclusionsResult(
      {
        items: [
          {
            conclusionId: "c-1",
            seq: 1,
            rationale: "a".repeat(700),
          } as never,
        ],
        nextCursor: 10,
        totalCount: 50,
      },
      30,
    );
    expect(conc.limitCappedFrom).toBe(30);
    expect(conc.nextCursor).toBe(10);
    expect(conc.items[0]!.rationaleTruncated).toBe(true);
  });
});

describe("MCP server opt-in detail=compact integration", () => {
  it("preserves full defaults, supports compact freeze/read/context/market-data/health/briefings, and keeps exact cursor pagination", async () => {
    const { client, cutoffTs } = await setupMcpCompactTest();

    // 1. freeze_or_get_snapshot default vs compact (freeze & read)
    const fullFreeze = parseTextContent(
      (await client.callTool({
        name: "freeze_or_get_snapshot",
        arguments: { instrumentId: "BTC-USDT-PERP", timeframe: "1m", cutoffTs, limitBars: 10 },
      })) as never,
    ) as { snapshotId: string; view: { bars: unknown[] } };
    expect(fullFreeze.view.bars).toHaveLength(10);

    const compactFreeze = parseTextContent(
      (await client.callTool({
        name: "freeze_or_get_snapshot",
        arguments: {
          instrumentId: "BTC-USDT-PERP",
          timeframe: "1m",
          cutoffTs,
          limitBars: 10,
          pluginInstances: [{ pluginId: "indicator.market-regime" }],
          detail: "compact",
        },
      })) as never,
    ) as {
      snapshotId: string;
      operation: string;
      barsOmittedCount: number;
      pluginContextCount: number;
      pluginContext?: unknown[];
      view?: unknown;
    };
    expect(compactFreeze.operation).toBe("freeze");
    expect(compactFreeze.barsOmittedCount).toBe(10);
    expect(compactFreeze.pluginContextCount).toBeGreaterThan(0);
    expect(compactFreeze.pluginContext).toBeUndefined();
    expect(compactFreeze.view).toBeUndefined();

    const compactRead = parseTextContent(
      (await client.callTool({
        name: "freeze_or_get_snapshot",
        arguments: { snapshotId: compactFreeze.snapshotId, detail: "compact" },
      })) as never,
    ) as {
      operation: string;
      barsOmittedCount: number;
      pluginContextCount: number;
      pluginContext?: unknown[];
      view?: unknown;
    };
    expect(compactRead.operation).toBe("read");
    expect(compactRead.barsOmittedCount).toBe(10);
    expect(compactRead.pluginContextCount).toBe(compactFreeze.pluginContextCount);
    expect(compactRead.pluginContext).toHaveLength(compactFreeze.pluginContextCount);
    expect(compactRead.view).toBeUndefined();

    // 2. get_aggregated_context full vs compact
    const fullCtx = parseTextContent(
      (await client.callTool({
        name: "get_aggregated_context",
        arguments: {
          instrumentId: "BTC-USDT-PERP",
          timeframe: "1m",
          limitBars: 65,
          pluginIds: ["indicator.market-regime"],
        },
      })) as never,
    ) as { bars: unknown[]; plugins: { activePlugins: unknown[] } };
    expect(fullCtx.bars).toHaveLength(65);
    expect(Array.isArray(fullCtx.plugins.activePlugins)).toBe(true);

    const compactCtx = parseTextContent(
      (await client.callTool({
        name: "get_aggregated_context",
        arguments: {
          instrumentId: "BTC-USDT-PERP",
          timeframe: "1m",
          limitBars: 65,
          pluginIds: ["indicator.market-regime"],
          detail: "compact",
        },
      })) as never,
    ) as {
      bars: unknown[];
      barsTruncatedFrom: number;
      plugins: { activePlugins?: unknown; activePluginsSummary: { totalRegistered: number } };
    };
    expect(compactCtx.bars).toHaveLength(60);
    expect(compactCtx.barsTruncatedFrom).toBe(65);
    expect(compactCtx.plugins.activePlugins).toBeUndefined();
    expect(compactCtx.plugins.activePluginsSummary.totalRegistered).toBeGreaterThan(0);

    // 3. query_market_data compact keeps derivatives array contract
    const compactMd = parseTextContent(
      (await client.callTool({
        name: "query_market_data",
        arguments: {
          instrumentId: "BTC-USDT-PERP",
          timeframe: "1m",
          detail: "compact",
        },
      })) as never,
    ) as { bars: unknown[]; derivatives: unknown[]; coverage: { status: string } };
    expect(Array.isArray(compactMd.derivatives)).toBe(true);
    expect(compactMd.bars.length).toBeGreaterThan(0);
    expect(compactMd.coverage.status).toBeDefined();

    // 4. get_system_health compact preserves tradingMode & summary
    const compactHealth = parseTextContent(
      (await client.callTool({
        name: "get_system_health",
        arguments: { detail: "compact" },
      })) as never,
    ) as { tradingMode: string; summary: { status: string }; anomalies: unknown[] };
    expect(compactHealth.tradingMode).toBeDefined();
    expect(compactHealth.summary.status).toBeDefined();
    expect(Array.isArray(compactHealth.anomalies)).toBe(true);

    // 5. list_briefings compact returns an array
    const compactBriefings = parseTextContent(
      (await client.callTool({
        name: "list_briefings",
        arguments: { detail: "compact" },
      })) as never,
    );
    expect(Array.isArray(compactBriefings)).toBe(true);

    // 6. list_analysis_conclusions compact with limit: 30 paginates 25 records with zero skips
    for (let i = 1; i <= 25; i += 1) {
      await client.callTool({
        name: "record_analysis_conclusion",
        arguments: {
          scopeKind: "single_instrument",
          verdict: "stand_aside",
          instrumentIds: ["BTC-USDT-PERP"],
          title: `Conclusion ${i}`,
          summary: `Summary ${i}`,
          rationale: "x".repeat(700),
        },
      });
    }

    const page1 = parseTextContent(
      (await client.callTool({
        name: "list_analysis_conclusions",
        arguments: { limit: 30, detail: "compact" },
      })) as never,
    ) as {
      items: Array<{ conclusionId: string; seq: number; title: string; rationaleTruncated?: boolean }>;
      nextCursor: number | null;
      totalCount: number;
      limitCappedFrom?: number;
    };
    expect(page1.items).toHaveLength(20);
    expect(page1.totalCount).toBe(25);
    expect(page1.limitCappedFrom).toBe(30);
    expect(page1.nextCursor).not.toBeNull();
    expect(page1.items[0]!.rationaleTruncated).toBe(true);

    const page2 = parseTextContent(
      (await client.callTool({
        name: "list_analysis_conclusions",
        arguments: { limit: 30, beforeSeq: page1.nextCursor!, detail: "compact" },
      })) as never,
    ) as {
      items: Array<{ conclusionId: string; seq: number; title: string }>;
      nextCursor: number | null;
      totalCount: number;
    };
    expect(page2.items).toHaveLength(5);
    expect(page2.nextCursor).toBeNull();

    const seenIds = new Set([...page1.items, ...page2.items].map((c) => c.conclusionId));
    expect(seenIds.size).toBe(25);
  });

  it("keeps the anonymous AgentReplay sandbox locked to strictly 3 tools", async () => {
    const { client } = await setupMcpCompactTest("replay-sandbox-1");
    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name).sort()).toEqual([
      "cancel_agent_replay_session",
      "get_agent_replay_session",
      "submit_agent_replay_decision",
    ]);
  });
});
