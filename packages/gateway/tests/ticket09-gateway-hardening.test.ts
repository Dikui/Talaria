import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertDecimalStr,
  type AgentReplaySessionRecord,
  type BarRecord,
  type ChartOverlay,
  type MarketTickEvent,
} from "@talaria/types";
import { FixtureMarketFeed, TalariaDataFoundation } from "@talaria/data-foundation";
import { DeterministicCore } from "@talaria/core";
import { createMcpServer } from "../src/mcp-server.js";
import { GatewayServer } from "../src/http-server.js";
import { PermissionGateway, type GatewayCallerContext } from "../src/permission-gateway.js";
import { hasExactWakeupSummarySegment, normalizeWakeupSummary } from "../src/wakeup-hub.js";

const HUMAN_CTX: GatewayCallerContext = { principal: "HUMAN", actorId: "human-1" };
const AGENT_CTX: GatewayCallerContext = { principal: "EXTERNAL_AGENT", actorId: "agent-1" };

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-t09-gw-"));
  tempDirs.push(dir);
  return dir;
}

function makeBar(tsEvent: number, price: string, instrumentId = "BTC-USDT-PERP"): BarRecord {
  return {
    instrumentId,
    timeframe: "1m",
    tsEvent,
    tsAvailable: tsEvent + 60_000,
    open: assertDecimalStr(price),
    high: assertDecimalStr(String(Number(price) + 20)),
    low: assertDecimalStr(String(Number(price) - 20)),
    close: assertDecimalStr(price),
    volume: assertDecimalStr("25"),
    isClosed: true,
  };
}

function makeTick(tsEvent: number, price: string, instrumentId = "BTC-USDT-PERP"): MarketTickEvent {
  return {
    instrumentId,
    timeframe: "1m",
    tsEvent,
    tsAvailable: tsEvent + 60_000,
    isBarClosed: true,
    bar: makeBar(tsEvent, price, instrumentId),
  };
}

async function setupEnv(barCount = 30) {
  const dir = makeTempDir();
  const baseTs = 1_700_000_400_000;
  const bars: BarRecord[] = [];
  for (let i = 0; i < barCount; i += 1) {
    bars.push(makeBar(baseTs + i * 60_000, String(50000 + i * 10)));
  }
  const feed = new FixtureMarketFeed({ bars });
  let clock = baseTs + barCount * 60_000;
  const now = () => clock;

  const df = new TalariaDataFoundation({ dataDir: dir, feed, now });
  await df.backfill({ instrumentId: "BTC-USDT-PERP", timeframe: "1m" });

  const core = new DeterministicCore({
    dataFoundation: df,
    dbPath: path.join(dir, "core_state.sqlite"),
    includeClassicIndicators: false,
    execution: {
      enabled: true,
      ledgerDbPath: path.join(dir, "execution_ledger.sqlite"),
    },
    now,
  });
  await core.initialize();
  await core.processMarketTick(makeTick(bars[bars.length - 1]!.tsEvent, bars[bars.length - 1]!.close));

  const gateway = new PermissionGateway({
    dataFoundation: df,
    core,
    dbPath: path.join(dir, "gateway.sqlite"),
    now,
  });
  const server = new GatewayServer({ gateway, dataDir: dir, port: 0, mode: "demo", now });
  const descriptor = await server.start();

  cleanups.push(async () => {
    await server.stop();
    await gateway.dispose();
    core.close();
    await df.close();
  });

  const snapshot = await df.freezeEvidenceSnapshot(
    {
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      cutoffTs: clock,
      limitBars: 10,
      includeDerivatives: false,
    },
    "MANUAL_VIEW",
  );

  return {
    dir,
    baseTs,
    bars,
    getClock: () => clock,
    setClock: (v: number) => {
      clock = v;
    },
    df,
    core,
    gateway,
    server,
    descriptor,
    snapshot,
  };
}

function parseMcpText(result: { content: Array<{ type: string; text?: string }> }): unknown {
  const first = result.content[0];
  if (!first || first.type !== "text" || !first.text) {
    throw new Error("Missing MCP text content");
  }
  return JSON.parse(first.text);
}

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

describe("Ticket 09 gateway hardening", () => {
  it("whitelists anonymized replay sandbox responses and rejects zero timeOffsetMs", async () => {
    const env = await setupEnv();
    const { gateway, baseTs } = env;

    // Zero timeOffsetMs must be rejected at creation
    await expect(
      gateway.createAgentReplaySession(AGENT_CTX, {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        startTs: baseTs,
        endTs: baseTs + 20 * 60_000,
        driverMode: "external_mcp",
        strategy: {
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("2"),
          takeProfitRR: assertDecimalStr("2"),
        },
        anonymize: { enabled: true, aliasSymbol: "ANON-ZERO", timeOffsetMs: 0 },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", statusCode: 400 });

    const created = await gateway.createAgentReplaySession(AGENT_CTX, {
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      startTs: baseTs,
      endTs: baseTs + 20 * 60_000,
      driverMode: "external_mcp",
      strategy: {
        entryType: "MARKET",
        rUnitPct: assertDecimalStr("1"),
        fixedStopLossPct: assertDecimalStr("2"),
        takeProfitRR: assertDecimalStr("2"),
      },
      anonymize: {
        enabled: true,
        aliasSymbol: "ANON-MASK",
        timeOffsetMs: -500_000_000_000,
        normalizePriceBase: assertDecimalStr("100"),
      },
    });

    const mcp = createMcpServer(gateway, { replaySandboxSessionId: created.sessionId });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcp.connect(serverTransport);
    const client = new Client({ name: "t09-sandbox-client", version: "1.0.0" });
    await client.connect(clientTransport);
    cleanups.push(async () => {
      await client.close();
      await clientTransport.close();
      await serverTransport.close();
    });

    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name).sort()).toEqual([
      "cancel_agent_replay_session",
      "get_agent_replay_session",
      "submit_agent_replay_decision",
    ]);

    const getRes = await client.callTool({
      name: "get_agent_replay_session",
      arguments: { sessionId: created.sessionId },
    });
    expect(getRes.isError).toBeFalsy();
    const text = (getRes as { content: Array<{ text: string }> }).content[0]!.text;
    const redacted = JSON.parse(text) as AgentReplaySessionRecord;

    expect(redacted.instrumentId).toBe("ANON-MASK");
    expect(redacted.createdTs).toBe(0);
    expect(redacted.startedTs).toBeUndefined();
    expect(redacted.completedTs).toBeUndefined();
    expect(redacted.baselineReport).toBeUndefined();
    expect(redacted.request.anonymize).toBeUndefined();
    expect(redacted.request.llmEndpoint).toBeUndefined();
    expect(text).not.toContain("timeOffsetMs");
    expect(text).not.toContain("normalizePriceBase");
    expect(text).not.toContain("-500000000000");
    expect(text).not.toContain(String(baseTs));
    expect(text).not.toContain("BTC-USDT-PERP");

    // Defense-in-depth inside redactAnonymizedReplayRecord if stored record has timeOffsetMs === 0
    vi.spyOn(gateway, "getAgentReplaySession").mockResolvedValueOnce({
      ...created,
      request: {
        ...created.request,
        anonymize: { enabled: true, aliasSymbol: "ANON-MASK", timeOffsetMs: 0 },
      },
    });
    const zeroRes = await client.callTool({
      name: "get_agent_replay_session",
      arguments: { sessionId: created.sessionId },
    });
    expect(zeroRes.isError).toBe(true);
    expect((zeroRes as { content: Array<{ text: string }> }).content[0]!.text).toContain(
      "INVALID_ANONYMIZATION",
    );
  });

  it("blocks HUMAN in-place AI overlay spoofing and returns impactedAlertRules when deactivating AI overlays", async () => {
    const env = await setupEnv();
    const { gateway, core, baseTs, snapshot } = env;

    const aiOverlay: ChartOverlay = await gateway.upsertOverlay(AGENT_CTX, {
      overlayId: "ov-ai-target",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      kind: "key_level",
      title: "AI Resistance",
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("50200"),
        startTs: baseTs,
      },
      snapshotId: snapshot.snapshotId,
      active: true,
    });

    // HUMAN cannot create a new AI overlay
    await expect(
      gateway.upsertOverlay(HUMAN_CTX, {
        ...aiOverlay,
        overlayId: "ov-ai-spoof-new",
        source: "AI",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN_SOURCE", statusCode: 403 });

    // HUMAN cannot overwrite an existing AI overlay in place by spoofing source: "AI"
    await expect(
      gateway.upsertOverlay(HUMAN_CTX, {
        ...aiOverlay,
        source: "AI",
        title: "Spoofed In-Place",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN_SOURCE", statusCode: 403 });

    // HUMAN cannot overwrite an existing AI overlay with source: "HUMAN" without lineage
    await expect(
      gateway.upsertOverlay(HUMAN_CTX, {
        ...aiOverlay,
        source: "HUMAN",
        title: "Overwrite Without Lineage",
      }),
    ).rejects.toMatchObject({ code: "CROSS_SOURCE_MUTATION_DENIED", statusCode: 403 });

    // Bind an active overlay_touch alert + a paused one + an unrelated alert
    await gateway.upsertAlertRule(HUMAN_CTX, {
      alertId: "al-active-touch",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      name: "Active Touch",
      condition: { kind: "overlay_touch", overlayId: "ov-ai-target", toleranceTicks: 2 },
      enabled: true,
      cooldownMs: 60_000,
      createdTs: baseTs,
      updatedTs: baseTs,
    });
    await gateway.upsertAlertRule(HUMAN_CTX, {
      alertId: "al-paused-touch",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      name: "Paused Touch",
      condition: { kind: "overlay_touch", overlayId: "ov-ai-target", toleranceTicks: 2 },
      status: "paused",
      enabled: false,
      cooldownMs: 60_000,
      createdTs: baseTs,
      updatedTs: baseTs,
    });
    await gateway.upsertAlertRule(HUMAN_CTX, {
      alertId: "al-price",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      name: "Price Cross",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("51000") },
      enabled: true,
      cooldownMs: 60_000,
      createdTs: baseTs,
      updatedTs: baseTs,
    });

    // Decision #4: HUMAN may soft-deactivate AI overlay and receives impactedAlertRules without mutating the alert
    const deactivated = await gateway.deactivateOverlay(HUMAN_CTX, "ov-ai-target", undefined, "stale AI");
    expect(deactivated.active).toBe(false);
    expect(deactivated.impactedAlertRules).toEqual([
      {
        alertId: "al-active-touch",
        name: "Active Touch",
        source: "HUMAN",
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
      },
    ]);
    const stillActive = core.getAlertRule("al-active-touch");
    expect(stillActive?.enabled).toBe(true);
    expect(stillActive?.status).toBe("active");
  });

  it("denies stale quotes/self-bars with 422 NO_MARKET_PRICE and accepts fresh newer bars", async () => {
    const env = await setupEnv();
    const { gateway, core, df, snapshot, getClock, setClock } = env;

    const [acct] = await gateway.listSubAccounts(HUMAN_CTX);
    await gateway.upsertSubAccount(HUMAN_CTX, { ...acct!, agentAutonomyMode: "PAPER_AUTONOMOUS" });
    await gateway.setTradingMode(HUMAN_CTX, "ACTIVE", "Stale quote test");

    const draft = await gateway.submitDraft(AGENT_CTX, {
      kind: "trade_plan",
      instrumentId: snapshot.instrumentId,
      snapshotId: snapshot.snapshotId,
      title: "Limit Test",
      rationale: "Check fresh quote enforcement",
      evidenceRefs: [`${snapshot.snapshotId}#close`],
      payload: {
        instrumentId: snapshot.instrumentId,
        direction: "short",
        entryType: "LIMIT",
        entryPrice: "51000",
        stopLossPrice: "52000",
        takeProfitTargets: [{ price: "48000", ratioPct: "100" }],
        sizingMode: "r_unit",
        rUnitPct: "0.5",
        validUntilTs: getClock() + 30 * 60_000,
      },
    });

    // Advance wall clock 10 minutes with NO new quote and NO newer bar (PIT only returns frozen snapshot bar).
    setClock(getClock() + 10 * 60_000);
    await expect(
      gateway.reviewDraft(HUMAN_CTX, draft.draftId, { decision: "APPROVED" }),
    ).rejects.toMatchObject({ code: "NO_MARKET_PRICE", statusCode: 422 });

    // Even when a fresh bar arrives strictly newer than the snapshot bar, drift triggers DRAFT_STALE (not 0 bps).
    const newerTs = getClock() - 60_000;
    const seamWithQuote = core.executionSeam as {
      getLatestIndependentQuote?: (id: string) => unknown;
    };
    vi.spyOn(seamWithQuote, "getLatestIndependentQuote").mockReturnValue(undefined);
    vi.spyOn(df, "queryPit").mockResolvedValueOnce({
      instrument: df.instruments.get("BTC-USDT-PERP")!,
      timeframe: "1m",
      cutoffTs: getClock(),
      bars: [
        {
          ...makeBar(newerTs, "51000"),
          tsAvailable: getClock(),
        },
      ],
      derivatives: [],
    });
    await expect(
      gateway.reviewDraft(HUMAN_CTX, draft.draftId, { decision: "APPROVED" }),
    ).rejects.toMatchObject({ code: "DRAFT_STALE", statusCode: 409 });
  });

  it("forwards strictCutoff in Gateway computeChartState and GET /api/chart-state and retires RESEARCH_SCRIPT tokens", async () => {
    const env = await setupEnv();
    const { gateway, core, descriptor, dir, getClock } = env;

    const descriptorJson = JSON.parse(
      readFileSync(path.join(dir, "runtime", "service-descriptor.json"), "utf8"),
    ) as { tokens: Record<string, unknown> };
    expect(Object.keys(descriptorJson.tokens).sort()).toEqual(["EXTERNAL_AGENT", "HUMAN"]);

    const computeSpy = vi.spyOn(core, "computeChartState");
    await gateway.computeChartState(HUMAN_CTX, {
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      cutoffTs: getClock(),
      options: { strictCutoff: true, limitBars: 10 },
    });
    expect(computeSpy).toHaveBeenCalledWith(
      "BTC-USDT-PERP",
      "1m",
      getClock(),
      expect.objectContaining({ strictCutoff: true, limitBars: 10, persistOverlays: false }),
    );

    await expect(
      gateway.computeChartState(HUMAN_CTX, {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: -1,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", statusCode: 400 });

    const httpRes = await fetch(
      `${descriptor.baseUrl}/api/chart-state?instrumentId=BTC-USDT-PERP&timeframe=1m&cutoffTs=${getClock()}&strictCutoff=true`,
      { headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` } },
    );
    expect(httpRes.status).toBe(200);
    expect(computeSpy).toHaveBeenLastCalledWith(
      "BTC-USDT-PERP",
      "1m",
      getClock(),
      expect.objectContaining({ strictCutoff: true }),
    );
  });

  it("normalizes wakeup summary dedup cleanly and preserves explicit triggerOnce: false updates", async () => {
    const env = await setupEnv();
    const { gateway, core, baseTs } = env;

    expect(normalizeWakeupSummary("  Hello   world \n ")).toBe("Hello world");
    expect(hasExactWakeupSummarySegment("Alpha\n---\n[agent] Beta note", "Beta note")).toBe(true);
    expect(hasExactWakeupSummarySegment("Alpha\n---\n[agent] Beta note", "Beta")).toBe(false);

    // triggerOnce: true -> false via patchAlertRule & upsertAlertRule
    await gateway.upsertAlertRule(HUMAN_CTX, {
      alertId: "al-once-toggle",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      name: "Toggle Rule",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("50900") },
      enabled: true,
      triggerOnce: true,
      cooldownMs: 60_000,
      createdTs: baseTs,
      updatedTs: baseTs,
    });
    expect(core.getAlertRule("al-once-toggle")?.triggerOnce).toBe(true);

    const patched = await gateway.patchAlertRule(HUMAN_CTX, "al-once-toggle", {
      triggerOnce: false,
    });
    expect(patched.triggerOnce).toBeUndefined();
    expect(core.getAlertRule("al-once-toggle")?.triggerOnce).toBeUndefined();

    await gateway.upsertAlertRule(HUMAN_CTX, {
      alertId: "al-once-toggle",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      name: "Toggle Rule",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("50900") },
      enabled: true,
      triggerOnce: true,
      cooldownMs: 60_000,
      createdTs: baseTs,
      updatedTs: baseTs,
    });
    expect(core.getAlertRule("al-once-toggle")?.triggerOnce).toBe(true);

    const upsertedBack = await gateway.upsertAlertRule(HUMAN_CTX, {
      alertId: "al-once-toggle",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      name: "Toggle Rule",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("50900") },
      enabled: true,
      triggerOnce: false,
      cooldownMs: 60_000,
      createdTs: baseTs,
      updatedTs: baseTs,
    });
    expect(upsertedBack.triggerOnce).toBeUndefined();
    expect(core.getAlertRule("al-once-toggle")?.triggerOnce).toBeUndefined();
  });

  it("backsteps the 6 end-bar-only signal plugins across signalLookbackBars in screen_instruments", async () => {
    const env = await setupEnv(15);
    const { gateway, core, bars, getClock } = env;

    // Stub one of the 6 end-bar-only plugin IDs via registry.list + computeChartState.
    const targetSignalBar = bars[bars.length - 3]!;
    const targetCutoff = targetSignalBar.tsEvent + 60_000;
    const origList = core.registry.list.bind(core.registry);
    vi.spyOn(core.registry, "list").mockImplementation(() => [
      ...origList(),
      {
        manifest: {
          id: "signal.pa-pullback",
          name: "Stub PA Pullback",
          version: "0.2.0",
          category: "signal",
          description: "Test stub for window backstep",
        },
      } as never,
    ]);

    const spy = vi.spyOn(core, "computeChartState").mockImplementation(async (instrumentId, timeframe, cutoffTs, opts) => ({
      instrumentId,
      timeframe,
      cutoffTs,
      seriesByPlugin: {},
      overlays: [],
      signals:
        cutoffTs === targetCutoff && opts?.pluginIds?.includes("signal.pa-pullback")
          ? [
              {
                pluginId: "signal.pa-pullback",
                signal: {
                  signalName: "pa_h2_bullish",
                  tsEvent: targetSignalBar.tsEvent,
                  direction: "bullish",
                  price: targetSignalBar.close,
                  metadata: { label: "H2" },
                },
              },
            ]
          : [],
      aggregatedSignals: [],
    }));

    const result = await gateway.screenInstruments(AGENT_CTX, {
      instrumentIds: ["BTC-USDT-PERP"],
      timeframe: "1m",
      analysisMode: "BACKTEST",
      cutoffTs: getClock(),
      lookbackBars: 15,
      signalLookbackBars: 5,
      pluginIds: ["signal.pa-pullback"],
      signalNames: ["pa_h2_bullish"],
    });

    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]!.matchedSignals).toHaveLength(1);
    expect(result.matches[0]!.matchedSignals[0]!.signal.tsEvent).toBe(targetSignalBar.tsEvent);
    expect(spy).toHaveBeenCalledWith(
      "BTC-USDT-PERP",
      "1m",
      targetCutoff,
      expect.objectContaining({
        strictCutoff: true,
        includeClimate: false,
        pluginIds: ["signal.pa-pullback"],
      }),
    );
  });

  it("avoids dual ALLOW+DENY rows on invalid conclusion params and audits unexpected 500 throws", async () => {
    const env = await setupEnv();
    const { gateway, core } = env;

    await expect(
      gateway.listAnalysisConclusions(HUMAN_CTX, { limit: 999 }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", statusCode: 400 });

    await expect(
      gateway.exportAnalysisConclusions(HUMAN_CTX, { beforeSeq: 0 }, "json"),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", statusCode: 400 });

    const conclusionAudits = await gateway.listAuditRecords(HUMAN_CTX, {
      limit: 50,
    });
    const listBadAudits = conclusionAudits.filter(
      (a) => a.action === "core.read" && a.resource === "conclusions:*",
    );
    expect(listBadAudits).toHaveLength(1);
    expect(listBadAudits[0]!.decision).toBe("DENY");

    const exportBadAudits = conclusionAudits.filter(
      (a) => a.action === "core.read" && a.resource === "conclusions:export:*",
    );
    expect(exportBadAudits).toHaveLength(1);
    expect(exportBadAudits[0]!.decision).toBe("DENY");

    // Unexpected throw inside deferred-ALLOW reconcileExecutionVenue records DENY before rethrowing.
    vi.spyOn(core.executionSeam, "reconcileWithVenue").mockRejectedValueOnce(
      new Error("boom-db-offline"),
    );
    await expect(gateway.reconcileExecutionVenue(HUMAN_CTX, "paper-default")).rejects.toThrow(
      "boom-db-offline",
    );
    const reconAudits = await gateway.listAuditRecords(HUMAN_CTX, {
      limit: 10,
    });
    const reconRow = reconAudits.find((a) => a.action === "execution.reconcile");
    expect(reconRow?.decision).toBe("DENY");
    expect(reconRow?.reason).toContain("boom-db-offline");
  });

  it("aligns analyze_wakeup_context and review_alert_trigger prompts with get_system_health and conditional READ_BY_AGENT", async () => {
    const env = await setupEnv();
    const mcp = createMcpServer(env.gateway);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcp.connect(serverTransport);
    const client = new Client({ name: "t09-prompt-client", version: "1.0.0" });
    await client.connect(clientTransport);
    cleanups.push(async () => {
      await client.close();
      await clientTransport.close();
      await serverTransport.close();
    });

    const p1 = await client.getPrompt({
      name: "analyze_wakeup_context",
      arguments: { wakeupId: "wk-123" },
    });
    const t1 = (p1.messages[0]!.content as { text: string }).text;
    expect(t1.indexOf("get_system_health")).toBeGreaterThanOrEqual(0);
    expect(t1.indexOf("get_system_health")).toBeLessThan(t1.indexOf("get_aggregated_context"));
    expect(t1).toContain("WAITING_AGENT");

    const p2 = await client.getPrompt({
      name: "review_alert_trigger",
      arguments: { wakeupId: "wk-456", alertId: "al-1" },
    });
    const t2 = (p2.messages[0]!.content as { text: string }).text;
    expect(t2.indexOf("get_system_health")).toBeGreaterThanOrEqual(0);
    expect(t2.indexOf("get_system_health")).toBeLessThan(t2.indexOf("get_aggregated_context"));
    expect(t2).toContain("WAITING_AGENT");
  });
});

// Keep helper referenced so unused warnings never occur in stricter configs.
void parseMcpText;
