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
import { GatewayStore } from "../src/gateway-store.js";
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

    // Exact normalized duplicate from same actor is an idempotent no-op
    const conclusionsBeforeDuplicate = await gateway.listAnalysisConclusions(HUMAN_CTX, {
      wakeupId: wakeup.wakeupId,
    });
    const duplicate = await gateway.updateWakeupStatus(AGENT_CTX, wakeup.wakeupId, {
      status: "COMPLETED",
      resultSummary: "  Sweep held cleanly;   stand aside until 50600 breakout.  ",
    });
    expect(duplicate.resultSummary).toBe(supplemented.resultSummary);
    expect(duplicate.conclusionId).toBe(supplemented.conclusionId);
    const conclusionsAfterDuplicate = await gateway.listAnalysisConclusions(HUMAN_CTX, {
      wakeupId: wakeup.wakeupId,
    });
    expect(conclusionsAfterDuplicate.totalCount).toBe(conclusionsBeforeDuplicate.totalCount);

    // Revised summary from same actor (without new conclusionId) IS appended rather than dropped
    const revisedSameActor = await gateway.updateWakeupStatus(AGENT_CTX, wakeup.wakeupId, {
      status: "COMPLETED",
      resultSummary: "Revised note: watching 50600 break.",
    });
    expect(revisedSameActor.resultSummary).toContain("Sweep held cleanly");
    expect(revisedSameActor.resultSummary).toContain("Revised note: watching 50600 break.");
    expect(revisedSameActor.conclusionId).toBe(supplemented.conclusionId);

    // Substring summary is NOT swallowed by .includes()
    const substringAppend = await gateway.updateWakeupStatus(AGENT_CTX, wakeup.wakeupId, {
      status: "COMPLETED",
      resultSummary: "Sweep held cleanly",
    });
    expect(substringAppend.resultSummary).toContain("\n---\n[codex-desktop] Sweep held cleanly");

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
    expect(wakeupConclusions.items.length).toBe(4);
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

    // 3. Exact normalized duplicate retry from same actor is an idempotent no-op
    const retried = await gateway.updateWakeupStatus(AGENT_CTX, wakeup.wakeupId, {
      status: "COMPLETED",
      resultSummary: "  HOLD: waiting inside supply,  briefing published. ",
    });
    expect(retried.conclusionId).toBe(briefing.conclusionId);
    expect(retried.resultSummary).toBe("HOLD: waiting inside supply, briefing published.");

    const afterRetry = await gateway.listAnalysisConclusions(HUMAN_CTX, {
      wakeupId: wakeup.wakeupId,
    });
    expect(afterRetry.totalCount).toBe(1);

    // 3b. Revised summary from same actor without conclusionId is appended while preserving primary conclusionId
    const revised = await gateway.updateWakeupStatus(AGENT_CTX, wakeup.wakeupId, {
      status: "COMPLETED",
      resultSummary: "Updated view: supply absorbed, breakout watch.",
    });
    expect(revised.conclusionId).toBe(briefing.conclusionId);
    expect(revised.resultSummary).toContain("Updated view: supply absorbed, breakout watch.");
    const afterRevised = await gateway.listAnalysisConclusions(HUMAN_CTX, {
      wakeupId: wakeup.wakeupId,
    });
    expect(afterRevised.totalCount).toBe(2);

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

  it("migrates legacy analysis_conclusions idempotently without breaking append-only triggers", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "legacy-gateway.sqlite");
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE analysis_conclusions (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        conclusion_id TEXT NOT NULL UNIQUE,
        analysis_id TEXT NOT NULL,
        idempotency_key TEXT,
        source TEXT NOT NULL,
        principal TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        reported_actor TEXT,
        mcp_session_id TEXT,
        model TEXT,
        scope_kind TEXT NOT NULL,
        verdict TEXT NOT NULL,
        analysis_mode TEXT NOT NULL,
        cutoff_ts INTEGER,
        primary_instrument_id TEXT,
        instrument_ids_json TEXT NOT NULL,
        timeframes_json TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        key_findings_json TEXT NOT NULL,
        rationale TEXT,
        evidence_refs_json TEXT NOT NULL,
        snapshot_ids_json TEXT NOT NULL,
        wakeup_id TEXT,
        briefing_id TEXT,
        draft_id TEXT,
        round_id TEXT,
        replay_session_id TEXT,
        trigger_id TEXT,
        created_ts INTEGER NOT NULL
      );

      CREATE TRIGGER trg_analysis_conclusions_no_update
      BEFORE UPDATE ON analysis_conclusions
      BEGIN
        SELECT RAISE(ABORT, 'analysis_conclusions is append-only; UPDATE is forbidden');
      END;

      CREATE TRIGGER trg_analysis_conclusions_no_delete
      BEFORE DELETE ON analysis_conclusions
      BEGIN
        SELECT RAISE(ABORT, 'analysis_conclusions is append-only; DELETE is forbidden');
      END;

      INSERT INTO analysis_conclusions (
        conclusion_id, analysis_id, source, principal, actor_id,
        scope_kind, verdict, analysis_mode, primary_instrument_id,
        instrument_ids_json, timeframes_json, title, summary,
        key_findings_json, evidence_refs_json, snapshot_ids_json, created_ts
      ) VALUES (
        'conc-legacy-1', 'an-legacy-1', 'AI', 'EXTERNAL_AGENT', 'agent-legacy',
        'single_instrument', 'stand_aside', 'LIVE', 'BINANCE:BTC-USDT-PERP',
        '["BINANCE:BTC-USDT-PERP"]', '["4h"]', 'Legacy Stand Aside', 'Old row without trace',
        '[]', '[]', '[]', 1700000000000
      );
    `);
    raw.close();

    const store1 = new GatewayStore({ dbPath });
    const legacy = store1.getAnalysisConclusion("conc-legacy-1");
    expect(legacy).not.toBeNull();
    expect(legacy?.decisionTrace).toBeUndefined();
    expect(legacy?.title).toBe("Legacy Stand Aside");

    const trace = {
      actionTag: "HOLD" as const,
      gates: [{ stage: "SIZING" as const, status: "BLOCK" as const, summary: "R:R too low" }],
      opsSummary: { readCalls: 2, toolErrors: 0 },
    };
    store1.appendAnalysisConclusion({
      conclusionId: "conc-new-1",
      analysisId: "an-new-1",
      source: "AI",
      principal: "EXTERNAL_AGENT",
      actorId: "agent-new",
      scopeKind: "single_instrument",
      verdict: "stand_aside",
      analysisMode: "LIVE",
      instrumentIds: ["BINANCE:BTC-USDT-PERP"],
      timeframes: ["4h"],
      title: "New With Trace",
      summary: "Blocked on SIZING",
      keyFindings: [],
      evidenceRefs: [],
      snapshotIds: [],
      decisionTrace: trace,
      createdTs: 1_700_000_060_000,
    });
    store1.close();

    // Re-open to verify migration idempotency
    const store2 = new GatewayStore({ dbPath });
    expect(store2.getAnalysisConclusion("conc-legacy-1")?.decisionTrace).toBeUndefined();
    expect(store2.getAnalysisConclusion("conc-new-1")?.decisionTrace).toEqual(trace);
    store2.close();

    // Verify append-only triggers remain active after ALTER TABLE migration
    const verifyRaw = new DatabaseSync(dbPath);
    expect(() =>
      verifyRaw
        .prepare("UPDATE analysis_conclusions SET summary = 'tampered' WHERE conclusion_id = ?")
        .run("conc-new-1"),
    ).toThrow(/append-only|forbidden|abort/i);
    expect(() =>
      verifyRaw
        .prepare("DELETE FROM analysis_conclusions WHERE conclusion_id = ?")
        .run("conc-legacy-1"),
    ).toThrow(/append-only|forbidden|abort/i);
    verifyRaw.close();
  });

  it("passes decisionTrace through HTTP, publish_briefing mirroring, MCP, and exports cleanly", async () => {
    const env = await setupEnv();
    const { started } = env;

    const fullTrace = {
      actionTag: "HOLD" as const,
      gates: [
        { stage: "TRIGGER" as const, status: "PASS" as const, summary: "4H收线触发" },
        {
          stage: "SIZING" as const,
          status: "BLOCK" as const,
          summary: "盈亏比不足",
          detail: "R:R 1.45 < 2.0",
        },
      ],
      consideredSetup: {
        direction: "long" as const,
        entryPrice: "50000.5",
        stopLossPrice: "49500",
        targetPrice: "50725",
        rewardToRisk: "1.45",
        minRequiredRR: "2.0",
        rejectionReason: "R:R below gate",
      },
      opsSummary: {
        readCalls: 5,
        snapshotFrozen: true,
        overlaysUpserted: 1,
        previewSizingCalled: 1,
        ordersSubmitted: 0,
        toolErrors: 0,
      },
    };

    // 1. HTTP POST /api/conclusions rejects invalid decisionTrace
    const badRes = await fetch(`${started.baseUrl}/api/conclusions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${started.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        scopeKind: "single_instrument",
        verdict: "stand_aside",
        title: "Invalid Trace",
        summary: "Should fail",
        decisionTrace: {
          actionTag: "HOLD",
          gates: [],
          thinking: "should not be allowed",
        },
      }),
    });
    expect(badRes.status).toBe(400);

    // 2. HTTP POST /api/conclusions without decisionTrace (legacy-compatible)
    const plainRes = await fetch(`${started.baseUrl}/api/conclusions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${started.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        scopeKind: "market_wide",
        verdict: "neutral",
        title: "Plain Conclusion Without Trace",
        summary: "No trace provided.",
      }),
    });
    expect(plainRes.status).toBe(201);
    const plainCreated = (await plainRes.json()) as AnalysisConclusion;
    expect(plainCreated.decisionTrace).toBeUndefined();

    // 3. HTTP POST /api/briefings mirrors decisionTrace verbatim to AnalysisConclusion
    const briefingRes = await fetch(`${started.baseUrl}/api/briefings`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${started.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        snapshotId: env.snapshot.snapshotId,
        verdict: "stand_aside",
        title: "Briefing With Trace",
        summary: "Mirrored conclusion carries full trace.",
        keyFindings: ["Setup rejected at sizing"],
        decisionTrace: fullTrace,
      }),
    });
    expect(briefingRes.status).toBe(201);
    const briefingCreated = (await briefingRes.json()) as { conclusionId: string };

    const mirroredRes = await fetch(
      `${started.baseUrl}/api/conclusions/${encodeURIComponent(briefingCreated.conclusionId)}`,
      {
        headers: { authorization: `Bearer ${started.tokens.HUMAN}` },
      },
    );
    expect(mirroredRes.status).toBe(200);
    const mirroredConclusion = (await mirroredRes.json()) as AnalysisConclusion;
    expect(mirroredConclusion.decisionTrace).toEqual(fullTrace);

    // 4. MCP record_analysis_conclusion and publish_briefing carry decisionTrace verbatim
    const mcpTransport = new StreamableHTTPClientTransport(new URL(started.mcpUrl), {
      requestInit: {
        headers: {
          authorization: `Bearer ${started.tokens.EXTERNAL_AGENT}`,
        },
      },
    });
    const client = new Client({ name: "trace-mcp-client", version: "1.0.0" });
    await client.connect(mcpTransport);
    cleanups.push(async () => {
      await client.close();
      await mcpTransport.close();
    });

    const mcpTrace = {
      actionTag: "SKIPPED" as const,
      gates: [{ stage: "TRIGGER" as const, status: "SKIP" as const, summary: "未收线跳过" }],
      opsSummary: {},
    };
    const mcpConcRes = await client.callTool({
      name: "record_analysis_conclusion",
      arguments: {
        scopeKind: "single_instrument",
        verdict: "stand_aside",
        instrumentIds: ["BINANCE:BTC-USDT-PERP"],
        title: "MCP Conclusion With Trace",
        summary: "Empty opsSummary should omit Ops line in markdown.",
        decisionTrace: mcpTrace,
      },
    });
    expect(mcpConcRes.isError).toBeFalsy();
    const mcpConc = JSON.parse(
      (mcpConcRes.content as Array<{ text: string }>)[0]!.text,
    ) as AnalysisConclusion;
    expect(mcpConc.decisionTrace).toEqual(mcpTrace);

    const mcpBriefRes = await client.callTool({
      name: "publish_briefing",
      arguments: {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        snapshotId: env.snapshot.snapshotId,
        verdict: "stand_aside",
        title: "MCP Briefing With Trace",
        summary: "Mirrored via MCP publish_briefing.",
        keyFindings: ["Trigger passed, sizing blocked"],
        decisionTrace: fullTrace,
      },
    });
    expect(mcpBriefRes.isError).toBeFalsy();
    const mcpBrief = JSON.parse(
      (mcpBriefRes.content as Array<{ text: string }>)[0]!.text,
    ) as { conclusionId: string };

    const listRes = await client.callTool({
      name: "list_analysis_conclusions",
      arguments: { limit: 20 },
    });
    expect(listRes.isError).toBeFalsy();
    const listedPage = JSON.parse(
      (listRes.content as Array<{ text: string }>)[0]!.text,
    ) as AnalysisConclusionPage;
    expect(
      listedPage.items.find((c) => c.conclusionId === mcpBrief.conclusionId)?.decisionTrace,
    ).toEqual(fullTrace);

    // 5. Invalid MCP decisionTrace is rejected
    const mcpBadRes = await client.callTool({
      name: "record_analysis_conclusion",
      arguments: {
        scopeKind: "single_instrument",
        verdict: "stand_aside",
        title: "Bad MCP Trace",
        summary: "Should fail schema",
        decisionTrace: {
          actionTag: "HOLD",
          gates: [],
          opsSummary: { readCalls: -3 },
        },
      },
    });
    expect(mcpBadRes.isError).toBe(true);

    // 6. Export JSON & Markdown: present when populated, omitted when absent
    const jsonExportRes = await fetch(`${started.baseUrl}/api/conclusions/export?format=json`, {
      headers: { authorization: `Bearer ${started.tokens.HUMAN}` },
    });
    expect(jsonExportRes.status).toBe(200);
    const jsonPayload = (await jsonExportRes.json()) as { items: AnalysisConclusion[] };
    const jsonPlain = jsonPayload.items.find((c) => c.conclusionId === plainCreated.conclusionId);
    const jsonMirrored = jsonPayload.items.find(
      (c) => c.conclusionId === briefingCreated.conclusionId,
    );
    expect(jsonPlain).toBeDefined();
    expect("decisionTrace" in jsonPlain!).toBe(false);
    expect(jsonMirrored?.decisionTrace).toEqual(fullTrace);

    const mdExportRes = await fetch(`${started.baseUrl}/api/conclusions/export?format=markdown`, {
      headers: { authorization: `Bearer ${started.tokens.HUMAN}` },
    });
    expect(mdExportRes.status).toBe(200);
    const mdText = await mdExportRes.text();
    const sections = mdText.split(/^## /m).slice(1);
    const plainSection = sections.find((s) => s.startsWith("Plain Conclusion Without Trace"));
    const mirroredSection = sections.find((s) => s.startsWith("Briefing With Trace"));
    const mcpSection = sections.find((s) => s.startsWith("MCP Conclusion With Trace"));

    expect(plainSection).toBeDefined();
    expect(plainSection).not.toContain("**Decision Trace**");
    expect(mirroredSection).toContain("**Decision Trace**: `HOLD`");
    expect(mirroredSection).toContain("`SIZING` [BLOCK]: 盈亏比不足 — R:R 1.45 < 2.0");
    expect(mirroredSection).toContain(
      "**Considered Setup**: long · entry=50000.5 · stop=49500 · target=50725 · R:R=1.45 (min 2.0) · rejected: R:R below gate",
    );
    expect(mirroredSection).toContain(
      "**Ops**: readCalls=5, snapshotFrozen=true, overlaysUpserted=1, previewSizingCalled=1, ordersSubmitted=0, toolErrors=0",
    );
    expect(mcpSection).toContain("**Decision Trace**: `SKIPPED`");
    expect(mcpSection).not.toContain("**Ops**:");
  });
});
