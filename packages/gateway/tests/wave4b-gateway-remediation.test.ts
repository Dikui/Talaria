import { mkdtempSync, rmSync } from "node:fs";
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

const HUMAN_CTX: GatewayCallerContext = { principal: "HUMAN", actorId: "human-1" };
const AGENT_CTX: GatewayCallerContext = { principal: "EXTERNAL_AGENT", actorId: "agent-1" };
const ANONYMIZED_EPOCH_MS = 946_684_800_000;

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-w4b-gw-"));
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

async function setupEnv(barCount = 30, baseTs = 1_700_000_400_000) {
  const dir = makeTempDir();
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

async function connectMcp(
  gateway: PermissionGateway,
  options?: { replaySandboxSessionId?: string },
) {
  const mcp = createMcpServer(gateway, options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverTransport);
  const client = new Client({ name: "w4b-mcp-client", version: "1.0.0" });
  await client.connect(clientTransport);
  cleanups.push(async () => {
    await client.close();
    await clientTransport.close();
    await serverTransport.close();
  });
  return client;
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

describe("Wave 4B gateway remediation", () => {
  it("H08: enforces fresh independent quotes for MARKET orders and rejects future or unverified/same-bar bar_close quotes", async () => {
    const env = await setupEnv();
    const { gateway, core, df, snapshot, getClock } = env;
    const [acct] = await gateway.listSubAccounts(HUMAN_CTX);
    await gateway.upsertSubAccount(HUMAN_CTX, { ...acct!, agentAutonomyMode: "PAPER_AUTONOMOUS" });
    await gateway.setTradingMode(HUMAN_CTX, "ACTIVE", "H08 quote enforcement test");

    const draft = await gateway.submitDraft(AGENT_CTX, {
      kind: "trade_plan",
      instrumentId: snapshot.instrumentId,
      snapshotId: snapshot.snapshotId,
      title: "Market Entry H08",
      rationale: "Require fresh independent quote for MARKET orders",
      evidenceRefs: [`${snapshot.snapshotId}#close`],
      payload: {
        instrumentId: snapshot.instrumentId,
        direction: "long",
        entryType: "MARKET",
        entryPrice: "50290",
        stopLossPrice: "49500",
        takeProfitTargets: [{ price: "52000", ratioPct: "100" }],
        sizingMode: "r_unit",
        rUnitPct: "0.5",
        validUntilTs: getClock() + 30 * 60_000,
      },
    });

    const seamWithQuote = core.executionSeam as {
      getLatestIndependentQuote?: (id: string) => unknown;
    };
    const snapshotBar = snapshot.view!.bars.at(-1)!;
    const pitSpy = vi.spyOn(df, "queryPit").mockResolvedValue({
      instrument: df.instruments.get("BTC-USDT-PERP")!,
      timeframe: "1m",
      cutoffTs: getClock(),
      bars: [],
      derivatives: [],
    });
    const quoteSpy = vi.spyOn(seamWithQuote, "getLatestIndependentQuote");

    // 1. Missing quote + empty PIT -> 422 NO_MARKET_PRICE even for MARKET + acknowledgeStale: true
    quoteSpy.mockReturnValue(undefined);
    await expect(
      gateway.reviewDraft(HUMAN_CTX, draft.draftId, { decision: "APPROVED", acknowledgeStale: true }),
    ).rejects.toMatchObject({ code: "NO_MARKET_PRICE", statusCode: 422 });

    // 2. Future quote timestamp -> 422 NO_MARKET_PRICE
    quoteSpy.mockReturnValue({
      instrumentId: "BTC-USDT-PERP",
      price: "50290",
      source: "mark_price",
      tsAvailable: getClock() + 10_000,
    });
    await expect(
      gateway.reviewDraft(HUMAN_CTX, draft.draftId, { decision: "APPROVED" }),
    ).rejects.toMatchObject({ code: "NO_MARKET_PRICE", statusCode: 422 });

    // 3. Same-bar bar_close quote -> 422 NO_MARKET_PRICE
    quoteSpy.mockReturnValue({
      instrumentId: "BTC-USDT-PERP",
      price: "50290",
      source: "bar_close",
      tsAvailable: getClock(),
      tsEvent: snapshotBar.tsEvent,
      timeframe: "1m",
    });
    await expect(
      gateway.reviewDraft(HUMAN_CTX, draft.draftId, { decision: "APPROVED" }),
    ).rejects.toMatchObject({ code: "NO_MARKET_PRICE", statusCode: 422 });

    // 4. bar_close quote missing bar identity -> fail closed 422 NO_MARKET_PRICE
    quoteSpy.mockReturnValue({
      instrumentId: "BTC-USDT-PERP",
      price: "50290",
      source: "bar_close",
      tsAvailable: getClock(),
    });
    await expect(
      gateway.reviewDraft(HUMAN_CTX, draft.draftId, { decision: "APPROVED" }),
    ).rejects.toMatchObject({ code: "NO_MARKET_PRICE", statusCode: 422 });

    // 5. Strictly newer closed bar_close quote with drift -> DRAFT_STALE (proving diff check ran)
    env.setClock(getClock() + 60_000);
    quoteSpy.mockReturnValue({
      instrumentId: "BTC-USDT-PERP",
      price: "51000",
      source: "bar_close",
      tsAvailable: getClock(),
      tsEvent: snapshotBar.tsEvent + 60_000,
      timeframe: "1m",
    });
    await expect(
      gateway.reviewDraft(HUMAN_CTX, draft.draftId, { decision: "APPROVED" }),
    ).rejects.toMatchObject({ code: "DRAFT_STALE", statusCode: 409 });

    pitSpy.mockRestore();
  });

  it("H13: scrubs strategy pluginParams/indicatorConditions and enforces non-zero shift at ANONYMIZED_EPOCH_MS", async () => {
    const env = await setupEnv(30, ANONYMIZED_EPOCH_MS);
    const { gateway } = env;

    const created = await gateway.createAgentReplaySession(AGENT_CTX, {
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      startTs: ANONYMIZED_EPOCH_MS,
      endTs: ANONYMIZED_EPOCH_MS + 20 * 60_000,
      driverMode: "external_mcp",
      strategy: {
        pluginId: "signal.pa-pullback",
        pluginParams: { rawSymbol: "BINANCE:BTCUSDT", anchorTs: 1800000000000 },
        extraSignalPlugins: [
          {
            pluginId: "signal.bos-pullback",
            signalName: "bos_long",
            pluginParams: { secretPair: "BINANCE:BTCUSDT", ts: 1800000000000 },
          },
        ],
        indicatorConditions: [
          {
            kind: "indicator_condition",
            lhs: {
              kind: "series",
              pluginId: "BINANCE:BTCUSDT",
              seriesKey: "ema",
              params: { symbol: "BINANCE:BTCUSDT", anchorTs: 1800000000000 },
            },
            op: "cross_above",
            rhs: {
              kind: "constant",
              value: assertDecimalStr("1800000000000"),
            },
            evaluationMode: "on_bar_close",
          },
        ],
        takeProfitTargets: [
          {
            rrMultiple: assertDecimalStr("2"),
            ratioPct: assertDecimalStr("100"),
            label: "Target BINANCE:BTCUSDT @ 1800000000000",
          },
        ],
        entryType: "MARKET",
        rUnitPct: assertDecimalStr("1"),
        fixedStopLossPct: assertDecimalStr("2"),
        takeProfitRR: assertDecimalStr("2"),
      },
      anonymize: {
        enabled: true,
        aliasSymbol: "ANON-EPOCH",
      },
    });

    const client = await connectMcp(gateway, { replaySandboxSessionId: created.sessionId });
    const res = await client.callTool({
      name: "get_agent_replay_session",
      arguments: { sessionId: created.sessionId },
    });
    expect(res.isError).toBeFalsy();
    const text = (res as { content: Array<{ text: string }> }).content[0]!.text;
    const redacted = JSON.parse(text) as AgentReplaySessionRecord;

    expect(redacted.request.strategy.pluginParams).toBeUndefined();
    expect(redacted.request.strategy.indicatorConditions).toBeUndefined();
    expect(redacted.request.strategy.extraSignalPlugins).toBeUndefined();
    expect(redacted.request.strategy.pluginId).toBeUndefined();
    expect(redacted.request.strategy.signalName).toBeUndefined();
    expect(text).not.toContain("BINANCE:BTCUSDT");
    expect(text).not.toContain("1800000000000");
    expect(redacted.startTs).not.toBe(ANONYMIZED_EPOCH_MS);
    expect(redacted.request.startTs).toBe(redacted.startTs);
  });

  it("H14: blocks cross-source lineage references (direct & chained) and returns impactedAlertRules from clearAiOutputs", async () => {
    const env = await setupEnv();
    const { gateway, core, descriptor, baseTs, snapshot } = env;

    const scriptOverlay: ChartOverlay = await core.upsertOverlay({
      overlayId: "ov-script-parent",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      kind: "key_level",
      source: "SCRIPT",
      pluginId: "structure.swing-key-level",
      title: "Script Support",
      geometry: { kind: "key_level", price: assertDecimalStr("50000"), startTs: baseTs },
      lineage: [],
      createdTs: baseTs,
      updatedTs: baseTs,
      active: true,
    });
    const aiOverlay: ChartOverlay = await gateway.upsertOverlay(AGENT_CTX, {
      overlayId: "ov-ai-batch-target",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      kind: "key_level",
      title: "AI Level",
      geometry: { kind: "key_level", price: assertDecimalStr("50200"), startTs: baseTs },
      snapshotId: snapshot.snapshotId,
      active: true,
    });

    const mkHuman = (overlayId: string, parentId: string): ChartOverlay => ({
      overlayId,
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      kind: "key_level",
      source: "HUMAN",
      title: "Human Derived",
      geometry: { kind: "key_level", price: assertDecimalStr("50100"), startTs: baseTs },
      lineage: [
        {
          parentOverlayId: parentId,
          rootOverlayId: parentId,
          previousSource: "SCRIPT",
          editedBy: "human-1",
          editedTs: baseTs + 1_000,
        },
      ],
      createdTs: baseTs + 1_000,
      updatedTs: baseTs + 1_000,
      active: true,
    });

    // Direct HUMAN -> SCRIPT lineage rejected with 403 SOURCE_ISOLATION_VIOLATION
    await expect(
      gateway.upsertOverlay(HUMAN_CTX, mkHuman("ov-human-from-script", scriptOverlay.overlayId)),
    ).rejects.toMatchObject({ code: "SOURCE_ISOLATION_VIOLATION", statusCode: 403 });
    expect(core.getOverlay(scriptOverlay.overlayId)?.active).toBe(true);

    // Direct HUMAN -> AI lineage rejected with 403 SOURCE_ISOLATION_VIOLATION
    await expect(
      gateway.upsertOverlay(HUMAN_CTX, {
        ...mkHuman("ov-human-from-ai", aiOverlay.overlayId),
        lineage: [
          {
            parentOverlayId: aiOverlay.overlayId,
            rootOverlayId: aiOverlay.overlayId,
            previousSource: "AI",
            editedBy: "human-1",
            editedTs: baseTs + 1_000,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "SOURCE_ISOLATION_VIOLATION", statusCode: 403 });
    expect(core.getOverlay(aiOverlay.overlayId)?.active).toBe(true);

    // Multi-hop lineage HUMAN_LEAF -> HUMAN_MID -> SCRIPT rejected (simulate pre-existing legacy row via getOverlay)
    const legacyMidOverlay = mkHuman("ov-human-mid-legacy", scriptOverlay.overlayId);
    const origGetOverlay = core.getOverlay.bind(core);
    const getOverlaySpy = vi
      .spyOn(core, "getOverlay")
      .mockImplementation((id) => (id === legacyMidOverlay.overlayId ? legacyMidOverlay : origGetOverlay(id)));
    try {
      await expect(
        gateway.upsertOverlay(HUMAN_CTX, {
          ...mkHuman("ov-human-leaf", "ov-human-mid-legacy"),
          lineage: [
            {
              parentOverlayId: "ov-human-mid-legacy",
              rootOverlayId: scriptOverlay.overlayId,
              previousSource: "HUMAN",
              editedBy: "human-1",
              editedTs: baseTs + 2_000,
            },
          ],
        }),
      ).rejects.toMatchObject({ code: "SOURCE_ISOLATION_VIOLATION", statusCode: 403 });
    } finally {
      getOverlaySpy.mockRestore();
    }

    // AI -> HUMAN lineage rejected
    const pureHuman = await gateway.upsertOverlay(HUMAN_CTX, {
      overlayId: "ov-pure-human",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      kind: "key_level",
      source: "HUMAN",
      title: "Pure Human",
      geometry: { kind: "key_level", price: assertDecimalStr("50150"), startTs: baseTs },
      lineage: [],
      createdTs: baseTs,
      updatedTs: baseTs,
      active: true,
    });
    await expect(
      gateway.upsertOverlay(AGENT_CTX, {
        overlayId: "ov-ai-from-human",
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        kind: "key_level",
        title: "AI From Human",
        geometry: { kind: "key_level", price: assertDecimalStr("50150"), startTs: baseTs },
        lineage: [
          {
            parentOverlayId: pureHuman.overlayId,
            rootOverlayId: pureHuman.overlayId,
            previousSource: "HUMAN",
            editedBy: "agent-1",
            editedTs: baseTs + 1_000,
          },
        ],
        snapshotId: snapshot.snapshotId,
        active: true,
      }),
    ).rejects.toMatchObject({ code: "SOURCE_ISOLATION_VIOLATION", statusCode: 403 });

    // Bind active & paused overlay_touch alerts to AI overlay and verify HTTP /api/ai/cleanup returns impactedAlertRules
    await gateway.upsertAlertRule(HUMAN_CTX, {
      alertId: "al-batch-active",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      name: "Batch Active Touch",
      condition: { kind: "overlay_touch", overlayId: aiOverlay.overlayId, toleranceTicks: 2 },
      enabled: true,
      cooldownMs: 60_000,
      createdTs: baseTs,
      updatedTs: baseTs,
    });
    await gateway.upsertAlertRule(HUMAN_CTX, {
      alertId: "al-batch-paused",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      name: "Batch Paused Touch",
      condition: { kind: "overlay_touch", overlayId: aiOverlay.overlayId, toleranceTicks: 2 },
      status: "paused",
      enabled: false,
      cooldownMs: 60_000,
      createdTs: baseTs,
      updatedTs: baseTs,
    });

    const cleanupRes = await fetch(`${descriptor.baseUrl}/api/ai/cleanup`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ instrumentId: "BTC-USDT-PERP" }),
    });
    expect(cleanupRes.status).toBe(200);
    const cleanupBody = (await cleanupRes.json()) as {
      overlays: ChartOverlay[];
      impactedAlertRules?: Array<{
        alertId: string;
        name: string;
        source: string;
        instrumentId: string;
        timeframe: string;
      }>;
    };
    expect(cleanupBody.overlays.map((o) => o.overlayId)).toEqual([aiOverlay.overlayId]);
    expect(cleanupBody.impactedAlertRules).toEqual([
      {
        alertId: "al-batch-active",
        name: "Batch Active Touch",
        source: "HUMAN",
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
      },
    ]);
    expect(core.getAlertRule("al-batch-active")?.status).toBe("active");
  });

  it("M12: uses +250ms arrival cutoff bounded by hard cutoff, verifies end-bar identity, and exposes effectiveCutoffTs", async () => {
    const env = await setupEnv(10);
    const { gateway, core, df, bars, getClock } = env;
    const hardCutoffTs = getClock();
    const targetBar = bars[bars.length - 3]!;
    const delayedTargetBar: BarRecord = {
      ...targetBar,
      sourceTsAvailable: targetBar.tsEvent + 60_200,
      tsAvailable: targetBar.tsEvent + 60_250,
    };
    const delayedBars = bars.map((b) => (b.tsEvent === targetBar.tsEvent ? delayedTargetBar : b));
    const expectedStepCutoff = targetBar.tsEvent + 60_250;

    vi.spyOn(df, "queryPit").mockResolvedValue({
      instrument: df.instruments.get("BTC-USDT-PERP")!,
      timeframe: "1m",
      cutoffTs: hardCutoffTs,
      bars: delayedBars,
      derivatives: [],
    });

    const origList = core.registry.list.bind(core.registry);
    vi.spyOn(core.registry, "list").mockImplementation(() => [
      ...origList(),
      {
        manifest: {
          id: "signal.pa-pullback",
          name: "Stub PA Pullback",
          version: "0.2.0",
          category: "signal",
          description: "M12 stub",
        },
      } as never,
    ]);

    const spy = vi.spyOn(core, "computeChartState").mockImplementation(async (instrumentId, timeframe, cutoffTs, opts) => {
      if (cutoffTs === expectedStepCutoff && opts?.pluginIds?.includes("signal.pa-pullback")) {
        return {
          instrumentId,
          timeframe,
          cutoffTs: expectedStepCutoff,
          seriesByPlugin: {},
          overlays: [],
          signals: [
            {
              pluginId: "signal.pa-pullback",
              signal: {
                signalName: "pa_h2_bullish",
                tsEvent: targetBar.tsEvent,
                direction: "bullish",
                price: targetBar.close,
              },
            },
            {
              // Wrong end-bar identity must be filtered out
              pluginId: "signal.pa-pullback",
              signal: {
                signalName: "pa_h2_bullish",
                tsEvent: targetBar.tsEvent - 60_000,
                direction: "bullish",
                price: targetBar.close,
              },
            },
          ],
          aggregatedSignals: [],
        };
      }
      return {
        instrumentId,
        timeframe,
        cutoffTs,
        seriesByPlugin: {},
        overlays: [],
        signals: [],
        aggregatedSignals: [],
      };
    });

    const res = await gateway.screenInstruments(AGENT_CTX, {
      instrumentIds: ["BTC-USDT-PERP"],
      timeframe: "1m",
      analysisMode: "BACKTEST",
      cutoffTs: hardCutoffTs,
      lookbackBars: 10,
      signalLookbackBars: 5,
      pluginIds: ["signal.pa-pullback"],
      signalNames: ["pa_h2_bullish"],
    });

    expect(spy).toHaveBeenCalledWith(
      "BTC-USDT-PERP",
      "1m",
      expectedStepCutoff,
      expect.objectContaining({
        strictCutoff: true,
        includeClimate: false,
        pluginIds: ["signal.pa-pullback"],
      }),
    );
    expect(res.matches).toHaveLength(1);
    const match = res.matches[0]!;
    expect(match.effectiveCutoffTs).toBe(hardCutoffTs);
    expect(match.signalLookbackCutoffs).toContainEqual({
      barTsEvent: targetBar.tsEvent,
      effectiveCutoffTs: expectedStepCutoff,
    });
    expect(match.matchedSignals).toHaveLength(1);
    expect(match.matchedSignals[0]!.signal.tsEvent).toBe(targetBar.tsEvent);
  });

  it("M18: exposes and round-trips availabilityMode, eventClockDelayMs, and strictPitMaxFirstArrivalDelayMs in MCP tools", async () => {
    const env = await setupEnv(30);
    const { gateway, baseTs } = env;
    const client = await connectMcp(gateway);

    const listed = await client.listTools();
    const btTool = listed.tools.find((t) => t.name === "submit_backtest_job");
    const arTool = listed.tools.find((t) => t.name === "create_agent_replay_session");
    for (const tool of [btTool, arTool]) {
      const props = (tool?.inputSchema as { properties?: Record<string, unknown> })?.properties ?? {};
      expect(props).toHaveProperty("availabilityMode");
      expect(props).toHaveProperty("eventClockDelayMs");
      expect(props).toHaveProperty("strictPitMaxFirstArrivalDelayMs");
    }

    const btRes = await client.callTool({
      name: "submit_backtest_job",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        startTs: baseTs,
        endTs: baseTs + 20 * 60_000,
        availabilityMode: "strict_pit",
        strictPitMaxFirstArrivalDelayMs: 45_000,
        strategy: {
          entryType: "MARKET",
          rUnitPct: "1",
          fixedStopLossPct: "2",
          takeProfitRR: "2",
        },
      },
    });
    expect(btRes.isError).toBeFalsy();
    const btJob = parseMcpText(btRes as never) as {
      request: { availabilityMode?: string; strictPitMaxFirstArrivalDelayMs?: number };
    };
    expect(btJob.request.availabilityMode).toBe("strict_pit");
    expect(btJob.request.strictPitMaxFirstArrivalDelayMs).toBe(45_000);

    const arRes = await client.callTool({
      name: "create_agent_replay_session",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        startTs: baseTs,
        endTs: baseTs + 20 * 60_000,
        driverMode: "external_mcp",
        availabilityMode: "event_clock",
        eventClockDelayMs: 250,
        strategy: {
          entryType: "MARKET",
          rUnitPct: "1",
          fixedStopLossPct: "2",
          takeProfitRR: "2",
        },
      },
    });
    expect(arRes.isError).toBeFalsy();
    const arSession = parseMcpText(arRes as never) as AgentReplaySessionRecord;
    expect(arSession.request.availabilityMode).toBe("event_clock");
    expect(arSession.request.eventClockDelayMs).toBe(250);
  });

  it("L01: forwards explicit includeClimate true and false across gateway and HTTP /api/chart-state", async () => {
    const env = await setupEnv();
    const { gateway, core, descriptor, getClock } = env;
    const computeSpy = vi.spyOn(core, "computeChartState");

    for (const flag of [true, false]) {
      await gateway.computeChartState(HUMAN_CTX, {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: getClock(),
        options: { includeClimate: flag },
      });
      expect(computeSpy).toHaveBeenLastCalledWith(
        "BTC-USDT-PERP",
        "1m",
        getClock(),
        expect.objectContaining({ includeClimate: flag }),
      );

      const httpRes = await fetch(
        `${descriptor.baseUrl}/api/chart-state?instrumentId=BTC-USDT-PERP&timeframe=1m&cutoffTs=${getClock()}&includeClimate=${String(flag)}`,
        { headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` } },
      );
      expect(httpRes.status).toBe(200);
      expect(computeSpy).toHaveBeenLastCalledWith(
        "BTC-USDT-PERP",
        "1m",
        getClock(),
        expect.objectContaining({ includeClimate: flag }),
      );
    }

    await expect(
      gateway.computeChartState(HUMAN_CTX, {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: getClock(),
        options: { includeClimate: "yes" as unknown as boolean },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", statusCode: 400 });
  });
});
