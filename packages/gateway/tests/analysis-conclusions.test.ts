/**
 * Regression & contract tests for durable AnalysisConclusion persistence,
 * anti-swallow wakeup completion gate, BACKTEST PIT briefing filtering,
 * cross-instrument briefing conflict guard, and HTTP/MCP integration.
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type AnalysisConclusion,
  type AnalysisConclusionPage,
  type BarRecord,
  type CoreEvent,
} from "@talaria/types";
import { FixtureMarketFeed, TalariaDataFoundation } from "@talaria/data-foundation";
import { DeterministicCore } from "@talaria/core";
import { GatewayError, PermissionGateway, type GatewayCallerContext } from "../src/permission-gateway.js";
import { GatewayServer } from "../src/http-server.js";
import { AGENT_REPLAY_SANDBOX_TOOL_NAMES } from "../src/mcp-server.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-conclusions-"));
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

function makeBar(instrumentId: string, tsEvent: number, low: string, high: string, close: string): BarRecord {
  return {
    instrumentId,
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

async function setupEnv(initialOffsetMs = 300_000) {
  const dir = makeTempDir();
  const baseTs = 1_700_000_000_000;
  const bars: BarRecord[] = [
    makeBar("BINANCE:BTC-USDT-PERP", baseTs, "49900.0", "50100.0", "50000.0"),
    makeBar("BINANCE:BTC-USDT-PERP", baseTs + 60_000, "50000.0", "50300.0", "50200.0"),
    makeBar("BINANCE:BTC-USDT-PERP", baseTs + 120_000, "50100.0", "50500.0", "50400.0"),
    makeBar("BINANCE:ETH-USDT-PERP", baseTs, "2990.0", "3010.0", "3000.0"),
    makeBar("BINANCE:ETH-USDT-PERP", baseTs + 60_000, "3000.0", "3030.0", "3020.0"),
  ];
  const feed = new FixtureMarketFeed({ bars });
  let clock = baseTs + initialOffsetMs;
  const setClock = (ts: number) => {
    clock = ts;
  };
  const now = () => clock;

  const dataFoundation = new TalariaDataFoundation({
    dataDir: dir,
    feed,
    now,
  });
  await dataFoundation.backfill({
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: "1m",
  });
  await dataFoundation.backfill({
    instrumentId: "BINANCE:ETH-USDT-PERP",
    timeframe: "1m",
  });

  const core = new DeterministicCore({
    dataFoundation,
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

  const server = new GatewayServer({
    gateway,
    dataDir: dir,
    port: 0,
    now,
  });
  const started = await server.start();

  cleanups.push(async () => {
    await server.stop();
    await gateway.dispose();
    core.close();
    await dataFoundation.close();
  });

  const snapshot = await gateway.freezeSnapshot(
    { principal: "EXTERNAL_AGENT", actorId: "agent-1" },
    {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      cutoffTs: baseTs + 180_000,
      limitBars: 10,
      includeDerivatives: false,
    },
    "AGENT_PROPOSAL",
  );
  const ethSnapshot = await gateway.freezeSnapshot(
    { principal: "EXTERNAL_AGENT", actorId: "agent-1" },
    {
      instrumentId: "BINANCE:ETH-USDT-PERP",
      timeframe: "1m",
      cutoffTs: baseTs + 180_000,
      limitBars: 10,
      includeDerivatives: false,
    },
    "AGENT_PROPOSAL",
  );

  return {
    dir,
    baseTs,
    setClock,
    dataFoundation,
    core,
    gateway,
    server,
    started,
    snapshot,
    ethSnapshot,
  };
}

const HUMAN_CTX: GatewayCallerContext = { principal: "HUMAN", actorId: "trader-1" };
const AGENT_CTX: GatewayCallerContext = {
  principal: "EXTERNAL_AGENT",
  actorId: "mcp-agent-1",
  reportedActor: "codex-desktop",
};

describe("AnalysisConclusion Persistence, Wakeup Gate & PIT Briefing Fixes", () => {
  it("stores multi-instrument, market-wide, and snapshot-free conclusions append-only with triggers, idempotency, cursor pagination & HTTP export", async () => {
    const env = await setupEnv();
    const { gateway, started, dir, baseTs, setClock } = env;

    // 1. Multi-instrument conclusion without snapshot
    setClock(baseTs + 310_000);
    const crossConclusion = await gateway.recordAnalysisConclusion(AGENT_CTX, {
      analysisId: "ana-cross-1",
      idempotencyKey: "idem-cross-1",
      model: "gpt-analysis",
      scopeKind: "multi_instrument",
      verdict: "neutral",
      analysisMode: "LIVE",
      instrumentIds: ["BINANCE:BTC-USDT-PERP", "BINANCE:ETH-USDT-PERP"],
      timeframes: ["1h", "4h"],
      title: "BTC vs ETH Relative Strength",
      summary: "ETH shows relative bid near support while BTC consolidates.",
      keyFindings: ["ETH/BTC bounce off 4H demand", "No entry trigger yet"],
      rationale: "Wait for closed 4H candle confirmation before long allocation.",
      snapshotIds: [],
    });
    expect(crossConclusion.instrumentIds).toEqual(["BINANCE:BTC-USDT-PERP", "BINANCE:ETH-USDT-PERP"]);
    expect(crossConclusion.snapshotIds).toEqual([]);
    expect(crossConclusion.reportedActor).toBe("codex-desktop");
    expect(crossConclusion.model).toBe("gpt-analysis");
    expect(crossConclusion.source).toBe("AI");

    // Idempotent retry by same actorId returns existing record without inserting duplicate
    const retried = await gateway.recordAnalysisConclusion(AGENT_CTX, {
      analysisId: "ana-cross-1",
      idempotencyKey: "idem-cross-1",
      model: "gpt-analysis",
      scopeKind: "multi_instrument",
      verdict: "neutral",
      analysisMode: "LIVE",
      instrumentIds: ["BINANCE:BTC-USDT-PERP", "BINANCE:ETH-USDT-PERP"],
      timeframes: ["1h", "4h"],
      title: "BTC vs ETH Relative Strength",
      summary: "ETH shows relative bid near support while BTC consolidates.",
      snapshotIds: [],
    });
    expect(retried.conclusionId).toBe(crossConclusion.conclusionId);

    // 2. Market-wide screener conclusion
    setClock(baseTs + 320_000);
    const marketWide = await gateway.recordAnalysisConclusion(AGENT_CTX, {
      scopeKind: "market_wide",
      verdict: "stand_aside",
      analysisMode: "LIVE",
      instrumentIds: [],
      title: "Market-Wide Volatility Compression",
      summary: "High overlap across majors; stand aside.",
      snapshotIds: [],
    });
    expect(marketWide.scopeKind).toBe("market_wide");
    expect(marketWide.verdict).toBe("stand_aside");

    // 3. Account/risk review conclusion linked to snapshot
    setClock(baseTs + 330_000);
    const riskReview = await gateway.recordAnalysisConclusion(HUMAN_CTX, {
      scopeKind: "account",
      verdict: "risk_alert",
      analysisMode: "LIVE",
      instrumentIds: ["BINANCE:BTC-USDT-PERP"],
      title: "Weekend Risk Reduction",
      summary: "Tighten stops and avoid new leverage ahead of settlement.",
      snapshotIds: [env.snapshot.snapshotId],
    });
    expect(riskReview.source).toBe("HUMAN");
    expect(riskReview.snapshotIds).toEqual([env.snapshot.snapshotId]);

    // Verify SQLite append-only triggers forbid UPDATE / DELETE
    const rawDb = new DatabaseSync(path.join(dir, "gateway.sqlite"));
    expect(() =>
      rawDb
        .prepare("UPDATE analysis_conclusions SET summary = 'mutated' WHERE conclusion_id = ?")
        .run(crossConclusion.conclusionId),
    ).toThrow(/append-only|forbidden|abort/i);
    expect(() =>
      rawDb
        .prepare("DELETE FROM analysis_conclusions WHERE conclusion_id = ?")
        .run(crossConclusion.conclusionId),
    ).toThrow(/append-only|forbidden|abort/i);
    rawDb.close();

    // Cursor pagination (limit 2 -> page 1 of 2, then beforeSeq -> page 2 of 1)
    const page1 = await gateway.listAnalysisConclusions(HUMAN_CTX, { limit: 2 });
    expect(page1.totalCount).toBe(3);
    expect(page1.items.map((c) => c.conclusionId)).toEqual([
      riskReview.conclusionId,
      marketWide.conclusionId,
    ]);
    expect(page1.nextCursor).not.toBeNull();

    const page2 = await gateway.listAnalysisConclusions(HUMAN_CTX, {
      limit: 2,
      beforeSeq: page1.nextCursor!,
    });
    expect(page2.items.map((c) => c.conclusionId)).toEqual([crossConclusion.conclusionId]);
    expect(page2.nextCursor).toBeNull();

    // Filtering via HTTP routes
    const humanHeaders = {
      authorization: `Bearer ${started.tokens.HUMAN}`,
      "content-type": "application/json",
    };

    const httpListRes = await fetch(
      `${started.baseUrl}/api/conclusions?instrumentId=BINANCE:ETH-USDT-PERP`,
      { headers: humanHeaders },
    );
    expect(httpListRes.status).toBe(200);
    const httpList = (await httpListRes.json()) as AnalysisConclusionPage;
    expect(httpList.items).toHaveLength(1);
    expect(httpList.items[0]!.conclusionId).toBe(crossConclusion.conclusionId);

    const httpGetRes = await fetch(
      `${started.baseUrl}/api/conclusions/${marketWide.conclusionId}`,
      { headers: humanHeaders },
    );
    expect(httpGetRes.status).toBe(200);
    const httpGet = (await httpGetRes.json()) as AnalysisConclusion;
    expect(httpGet.title).toBe("Market-Wide Volatility Compression");

    const httpPostRes = await fetch(`${started.baseUrl}/api/conclusions`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({
        scopeKind: "multi_instrument",
        verdict: "neutral",
        analysisMode: "LIVE",
        instrumentIds: ["BINANCE:BTC-USDT-PERP"],
        title: "HTTP Posted Conclusion",
        summary: "Posted cleanly via REST endpoint.",
      }),
    });
    expect(httpPostRes.status).toBe(201);

    const exportMdRes = await fetch(
      `${started.baseUrl}/api/conclusions/export?format=markdown`,
      { headers: humanHeaders },
    );
    expect(exportMdRes.status).toBe(200);
    expect(exportMdRes.headers.get("content-type")).toContain("text/markdown");
    const mdText = await exportMdRes.text();
    expect(mdText).toContain("Market-Wide Volatility Compression");
    expect(mdText).toContain("BTC vs ETH Relative Strength");

    const exportJsonRes = await fetch(
      `${started.baseUrl}/api/conclusions/export?format=json&verdict=stand_aside`,
      { headers: humanHeaders },
    );
    expect(exportJsonRes.status).toBe(200);
    const jsonPayload = JSON.parse(await exportJsonRes.text()) as {
      count: number;
      items: readonly AnalysisConclusion[];
    };
    expect(jsonPayload.count).toBe(1);
    expect(jsonPayload.items[0]!.verdict).toBe("stand_aside");
  });

  it("mirrors publishBriefing history immutably across edits & AI cleanup, blocks cross-instrument reuse, and fixes BACKTEST look-ahead", async () => {
    const env = await setupEnv(200_000);
    const { gateway, baseTs, setClock, snapshot, ethSnapshot } = env;

    // T0 = baseTs + 200_000, cutoffTs T1 = baseTs + 240_000, T2 = baseTs + 300_000
    const cutoffTs = baseTs + 240_000;
    setClock(baseTs + 200_000);

    await gateway.publishBriefing(AGENT_CTX, {
      briefingId: "b-mutated",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      snapshotId: snapshot.snapshotId,
      title: "Mutated Later",
      summary: "V1 at T0",
      keyFindings: ["Initial thesis"],
      rationale: "Before cutoff",
    });

    await gateway.publishBriefing(AGENT_CTX, {
      briefingId: "b-deactivated",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      snapshotId: snapshot.snapshotId,
      title: "Valid at Cutoff",
      summary: "Active at T1 before later cleanup",
      keyFindings: ["Clean signal at T0"],
      rationale: "Valid before T1",
    });

    // T2 > cutoffTs: rewrite b-mutated and soft-deactivate b-deactivated
    setClock(baseTs + 300_000);
    await gateway.publishBriefing(AGENT_CTX, {
      briefingId: "b-mutated",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      snapshotId: snapshot.snapshotId,
      title: "Mutated Later",
      summary: "V2 future leakage rewrite at T2",
      keyFindings: ["Future knowledge"],
      rationale: "After cutoff",
    });
    await gateway.deactivateBriefing(HUMAN_CTX, "b-deactivated");

    // Cross-instrument reuse of briefingId returns 409 CONFLICT
    await expect(
      gateway.publishBriefing(AGENT_CTX, {
        briefingId: "b-mutated",
        instrumentId: "BINANCE:ETH-USDT-PERP",
        timeframe: "1m",
        snapshotId: ethSnapshot.snapshotId,
        title: "Cross-instrument hijack",
        summary: "Should be blocked",
        keyFindings: ["x"],
      }),
    ).rejects.toMatchObject({ statusCode: 409 });

    // Clear all remaining AI outputs on BTC
    await gateway.clearAiOutputs(HUMAN_CTX, { instrumentId: "BINANCE:BTC-USDT-PERP" });

    // Immutable archive keeps EVERY version (both V1 and V2 of b-mutated + b-deactivated)
    const archived = await gateway.listAnalysisConclusions(HUMAN_CTX, {
      instrumentId: "BINANCE:BTC-USDT-PERP",
    });
    expect(archived.items.filter((c) => c.briefingId === "b-mutated")).toHaveLength(2);
    expect(archived.items.some((c) => c.briefingId === "b-deactivated")).toBe(true);
    expect(archived.items.some((c) => c.summary === "V1 at T0")).toBe(true);
    expect(archived.items.some((c) => c.summary === "V2 future leakage rewrite at T2")).toBe(true);

    // BACKTEST PIT context at T1 excludes b-mutated (rewritten at T2 > T1)
    // and INCLUDES b-deactivated (was active at T1 and deactivated only at T2 > T1)
    const backtestCtx = await gateway.getAggregatedContext(AGENT_CTX, {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      analysisMode: "BACKTEST",
      cutoffTs,
    });
    const aiBriefIds = backtestCtx.annotations.briefingsBySource.AI.map((b) => b.briefingId);
    expect(aiBriefIds).not.toContain("b-mutated");
    expect(aiBriefIds).toContain("b-deactivated");
  });

  it("enforces non-empty wakeup completion gate, supports post-completion summary supplements, and protects READ_BY_AGENT human focus", async () => {
    const env = await setupEnv();
    const { gateway, baseTs } = env;

    const events: CoreEvent[] = [];
    const unsubscribe = gateway.eventStream.subscribe((e) => events.push(e));
    cleanups.push(unsubscribe);

    const { wakeup } = await gateway.triggerWakeup(HUMAN_CTX, {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      analysisMode: "LIVE",
      anchor: {
        kind: "single_bar",
        startTs: baseTs,
        endTs: baseTs,
        label: "Bar 0",
      },
      note: "Check bar 0 structure",
    });

    // Empty COMPLETED without resultSummary / conclusionId / closeWithoutConclusion is rejected (400)
    await expect(
      gateway.updateWakeupStatus(AGENT_CTX, wakeup.wakeupId, {
        status: "COMPLETED",
      }),
    ).rejects.toMatchObject({ statusCode: 400 });

    // Agent marks wakeup as READ_BY_AGENT -> SCRIPT alert trigger must NOT overwrite HUMAN READ_BY_AGENT focus
    const readFocus = await gateway.getActiveWakeupFocus(AGENT_CTX, { markRead: true });
    expect(readFocus.activeWakeup?.wakeupId).toBe(wakeup.wakeupId);
    expect(readFocus.status).toBe("READ_BY_AGENT");

    gateway.wakeupHub.handleAlertTriggered({
      triggerId: "script-trig-1",
      alertId: "alert-script-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      snapshotId: env.snapshot.snapshotId,
      triggerPrice: assertDecimalStr("50200"),
      tsTriggered: baseTs + 60_000,
      message: "Script alert fired",
    });
    expect(gateway.wakeupHub.getActiveFocus().activeWakeup?.wakeupId).toBe(wakeup.wakeupId);

    // Explicit closeWithoutConclusion=true succeeds cleanly
    const closedEmpty = await gateway.updateWakeupStatus(HUMAN_CTX, wakeup.wakeupId, {
      status: "COMPLETED",
      closeWithoutConclusion: true,
    });
    expect(closedEmpty.status).toBe("COMPLETED");
    expect(closedEmpty.closedWithoutConclusion).toBe(true);

    // Later/concurrent agent summary supplement is NOT swallowed: clears closedWithoutConclusion, appends conclusion & emits wakeup.updated
    const countBeforeSupplement = events.filter((e) => e.type === "wakeup.updated").length;
    const supplemented = await gateway.updateWakeupStatus(AGENT_CTX, wakeup.wakeupId, {
      status: "COMPLETED",
      resultSummary: "Sweep held cleanly; stand aside until 50600 breakout.",
    });
    expect(supplemented.status).toBe("COMPLETED");
    expect(supplemented.closedWithoutConclusion).toBeUndefined();
    expect(supplemented.resultSummary).toContain("Sweep held cleanly");
    expect(supplemented.conclusionId).toBeTruthy();

    // Same-actor duplicate COMPLETED (e.g., runner fallback retry) is an idempotent no-op
    const conclusionsBeforeDuplicate = await gateway.listAnalysisConclusions(HUMAN_CTX, {
      wakeupId: wakeup.wakeupId,
    });
    const duplicate = await gateway.updateWakeupStatus(AGENT_CTX, wakeup.wakeupId, {
      status: "COMPLETED",
      resultSummary: "Truncated runner retry: Sweep held...",
    });
    expect(duplicate.resultSummary).toBe(supplemented.resultSummary);
    expect(duplicate.conclusionId).toBe(supplemented.conclusionId);
    const conclusionsAfterDuplicate = await gateway.listAnalysisConclusions(HUMAN_CTX, {
      wakeupId: wakeup.wakeupId,
    });
    expect(conclusionsAfterDuplicate.totalCount).toBe(conclusionsBeforeDuplicate.totalCount);

    // Cross-actor post-completion supplement IS still appended and preserves primary conclusionId
    const supplemented2 = await gateway.updateWakeupStatus(HUMAN_CTX, wakeup.wakeupId, {
      status: "COMPLETED",
      resultSummary: "Follow-up: invalidation below 49900.",
    });
    expect(supplemented2.resultSummary).toContain("Sweep held cleanly");
    expect(supplemented2.resultSummary).toContain("invalidation below 49900");
    expect(supplemented2.conclusionId).toBe(supplemented.conclusionId);

    const updatedEvents = events.filter(
      (e) => e.type === "wakeup.updated" && e.wakeup.wakeupId === wakeup.wakeupId,
    );
    expect(updatedEvents.length).toBeGreaterThan(countBeforeSupplement);

    const wakeupConclusions = await gateway.listAnalysisConclusions(HUMAN_CTX, {
      wakeupId: wakeup.wakeupId,
    });
    expect(wakeupConclusions.items.length).toBe(2);
  });

  it("reuses publish_briefing conclusion on wakeup completion and ignores same-actor truncated COMPLETED retries", async () => {
    const env = await setupEnv();
    const { gateway, baseTs } = env;

    const { wakeup } = await gateway.triggerWakeup(HUMAN_CTX, {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      analysisMode: "LIVE",
      anchor: {
        kind: "single_bar",
        startTs: baseTs,
        endTs: baseTs,
        label: "Bar 0",
      },
      note: "Check bar 0 structure",
    });

    // 1. Agent publishes briefing linked to wakeup -> returns conclusionId
    const briefing = await gateway.publishBriefing(AGENT_CTX, {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      snapshotId: env.snapshot.snapshotId,
      wakeupId: wakeup.wakeupId,
      verdict: "stand_aside",
      title: "BTC HOLD | Waiting inside supply",
      summary: "Stand aside pending 50600 confirmation.",
      keyFindings: ["Supply reaction", "0.84R to resistance"],
    });
    expect(briefing.conclusionId).toBeTruthy();

    // 2. Agent completes wakeup WITHOUT passing conclusionId -> reuses briefing's conclusionId without creating a duplicate row
    const completed = await gateway.updateWakeupStatus(AGENT_CTX, wakeup.wakeupId, {
      status: "COMPLETED",
      resultSummary: "HOLD: waiting inside supply, briefing published.",
    });
    expect(completed.status).toBe("COMPLETED");
    expect(completed.conclusionId).toBe(briefing.conclusionId);

    const afterComplete = await gateway.listAnalysisConclusions(HUMAN_CTX, {
      wakeupId: wakeup.wakeupId,
    });
    expect(afterComplete.totalCount).toBe(1);
    expect(afterComplete.items[0]!.verdict).toBe("stand_aside");

    // 3. Same-actor truncated runner retry is an idempotent no-op
    const retried = await gateway.updateWakeupStatus(AGENT_CTX, wakeup.wakeupId, {
      status: "COMPLETED",
      resultSummary: "ACTION: HOLD\n- Truncated fallback...",
    });
    expect(retried.conclusionId).toBe(briefing.conclusionId);
    expect(retried.resultSummary).toBe("HOLD: waiting inside supply, briefing published.");

    const afterRetry = await gateway.listAnalysisConclusions(HUMAN_CTX, {
      wakeupId: wakeup.wakeupId,
    });
    expect(afterRetry.totalCount).toBe(1);

    // 4. Empty summary COMPLETED after publishBriefing auto-links existing briefing conclusion cleanly
    const { wakeup: wakeup2 } = await gateway.triggerWakeup(HUMAN_CTX, {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      analysisMode: "LIVE",
      anchor: {
        kind: "single_bar",
        startTs: baseTs + 60_000,
        endTs: baseTs + 60_000,
        label: "Bar 1",
      },
      note: "Check bar 1 structure",
    });
    const briefing2 = await gateway.publishBriefing(AGENT_CTX, {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      snapshotId: env.snapshot.snapshotId,
      wakeupId: wakeup2.wakeupId,
      verdict: "stand_aside",
      title: "BTC HOLD | Bar 1",
      summary: "No edge at mid-range.",
      keyFindings: ["Mid-range chop"],
    });
    const completed2 = await gateway.updateWakeupStatus(AGENT_CTX, wakeup2.wakeupId, {
      status: "COMPLETED",
    });
    expect(completed2.status).toBe("COMPLETED");
    expect(completed2.conclusionId).toBe(briefing2.conclusionId);
    const wakeup2Conclusions = await gateway.listAnalysisConclusions(HUMAN_CTX, {
      wakeupId: wakeup2.wakeupId,
    });
    expect(wakeup2Conclusions.totalCount).toBe(1);
  });

  it("exposes new conclusion & briefing tools on standard MCP (with mcpSessionId) while keeping replay sandbox isolated to 3 tools", async () => {
    const env = await setupEnv();
    const { started, baseTs } = env;

    // Standard MCP connection
    const mcpTransport = new StreamableHTTPClientTransport(new URL(started.mcpUrl), {
      requestInit: {
        headers: {
          authorization: `Bearer ${started.tokens.EXTERNAL_AGENT}`,
        },
      },
    });
    const client = new Client({ name: "conclusion-mcp-client", version: "1.0.0" });
    await client.connect(mcpTransport);
    cleanups.push(async () => {
      await client.close();
      await mcpTransport.close();
    });

    const toolList = await client.listTools();
    const toolNames = toolList.tools.map((t) => t.name);
    expect(toolNames).toContain("record_analysis_conclusion");
    expect(toolNames).toContain("list_analysis_conclusions");
    expect(toolNames).toContain("list_briefings");

    const resources = await client.listResources();
    expect(resources.resources.map((r) => r.uri)).toContain("talaria://conclusions/recent");

    // Record conclusion via MCP tool -> preserves mcpSessionId automatically
    const callRes = await client.callTool({
      name: "record_analysis_conclusion",
      arguments: {
        scopeKind: "single_instrument",
        verdict: "stand_aside",
        analysisMode: "LIVE",
        instrumentIds: ["BINANCE:BTC-USDT-PERP"],
        title: "MCP Stand Aside Conclusion",
        summary: "Range mid-zone; no edge.",
      },
    });
    expect(callRes.isError).toBeFalsy();
    const recorded = JSON.parse(
      (callRes.content as Array<{ text: string }>)[0]!.text,
    ) as AnalysisConclusion;
    expect(recorded.mcpSessionId).toBeTruthy();

    const listRes = await client.callTool({
      name: "list_analysis_conclusions",
      arguments: { limit: 10 },
    });
    expect(listRes.isError).toBeFalsy();
    const page = JSON.parse(
      (listRes.content as Array<{ text: string }>)[0]!.text,
    ) as AnalysisConclusionPage;
    expect(page.items.some((c) => c.conclusionId === recorded.conclusionId)).toBe(true);

    const recentResource = await client.readResource({ uri: "talaria://conclusions/recent" });
    expect((recentResource.contents[0] as { text: string }).text).toContain(
      "MCP Stand Aside Conclusion",
    );

    // Anonymous replay sandbox MCP must STILL expose ONLY the 3 replay tools
    const replayCreateRes = await fetch(`${started.baseUrl}/api/research/agent-replays`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${started.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        startTs: baseTs,
        endTs: baseTs + 120_000,
        warmupBars: 1,
        driverMode: "external_mcp",
        triggerMode: "bar_close",
        decisionStrideBars: 1,
        anonymize: { enabled: true, aliasSymbol: "ANON-BOX" },
        compareWithDeterministicBaseline: false,
        strategy: {
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("2"),
          takeProfitRR: assertDecimalStr("2"),
        },
      }),
    });
    const replayCreated = (await replayCreateRes.json()) as { sessionId: string };
    const sandboxUrl = new URL(started.mcpUrl);
    sandboxUrl.searchParams.set("replaySessionId", replayCreated.sessionId);
    const sandboxTransport = new StreamableHTTPClientTransport(sandboxUrl, {
      requestInit: {
        headers: {
          authorization: `Bearer ${started.tokens.EXTERNAL_AGENT}`,
        },
      },
    });
    const sandboxClient = new Client({ name: "sandbox-verify-client", version: "1.0.0" });
    await sandboxClient.connect(sandboxTransport);
    cleanups.push(async () => {
      await sandboxClient.close();
      await sandboxTransport.close();
    });

    const sandboxTools = await sandboxClient.listTools();
    expect(sandboxTools.tools.map((t) => t.name).sort()).toEqual(
      [...AGENT_REPLAY_SANDBOX_TOOL_NAMES].sort(),
    );
  });
});
