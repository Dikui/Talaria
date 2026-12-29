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
  type Instrument,
  type MarketTickEvent,
} from "@talaria/types";
import { FixtureMarketFeed, TalariaDataFoundation } from "@talaria/data-foundation";
import { DeterministicCore } from "@talaria/core";
import { createMcpServer } from "../src/mcp-server.js";
import { GatewayServer } from "../src/http-server.js";
import { PermissionGateway, type GatewayCallerContext } from "../src/permission-gateway.js";

const HUMAN_CTX: GatewayCallerContext = { principal: "HUMAN", actorId: "human-1" };
const AGENT_CTX: GatewayCallerContext = { principal: "EXTERNAL_AGENT", actorId: "agent-1" };

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-w5b-gw-"));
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

async function setupEnv(options?: {
  barCount?: number;
  baseTs?: number;
  instrumentId?: string;
  instrument?: Instrument;
}) {
  const barCount = options?.barCount ?? 10;
  const baseTs = options?.baseTs ?? 1_700_000_400_000;
  const instrumentId = options?.instrumentId ?? "BTC-USDT-PERP";
  const dir = makeTempDir();
  const bars: BarRecord[] = [];
  for (let i = 0; i < barCount; i += 1) {
    bars.push(makeBar(baseTs + i * 60_000, String(50000 + i * 10), instrumentId));
  }
  const feed = new FixtureMarketFeed({ bars });
  let clock = baseTs + barCount * 60_000;
  const now = () => clock;

  const df = new TalariaDataFoundation({ dataDir: dir, feed, now });
  if (options?.instrument) {
    df.registerInstrument(options.instrument);
  }
  await df.backfill({ instrumentId, timeframe: "1m" });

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
  await core.processMarketTick(
    makeTick(bars[bars.length - 1]!.tsEvent, bars[bars.length - 1]!.close, instrumentId),
  );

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
      instrumentId,
      timeframe: "1m",
      cutoffTs: clock,
      limitBars: Math.min(10, barCount),
      includeDerivatives: false,
    },
    "MANUAL_VIEW",
  );

  return {
    dir,
    baseTs,
    bars,
    instrumentId,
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
  const client = new Client({ name: "w5b-mcp-client", version: "1.0.0" });
  await client.connect(clientTransport);
  cleanups.push(async () => {
    await client.close();
    await clientTransport.close();
    await serverTransport.close();
  });
  return client;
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

describe("Wave 5B gateway remediation", () => {
  it("H08: rejects freshly backfilled stale bars and mark_price quotes missing or carrying stale tsEvent", async () => {
    const env = await setupEnv({ barCount: 2, baseTs: 0 });
    const { gateway, core, df, setClock } = env;

    // Exact Round 2 H08 counterexample:
    // snapshot cutoff 61_000, bar [60_000, 120_000] backfilled at 7_200_000, reviewed at 7_200_001.
    const snapshot = await df.freezeEvidenceSnapshot(
      {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: 61_000,
        limitBars: 1,
        includeDerivatives: false,
      },
      "MANUAL_VIEW",
    );
    setClock(7_200_001);

    const [acct] = await gateway.listSubAccounts(HUMAN_CTX);
    await gateway.upsertSubAccount(HUMAN_CTX, { ...acct!, agentAutonomyMode: "PAPER_AUTONOMOUS" });
    await gateway.setTradingMode(HUMAN_CTX, "ACTIVE", "H08 event age test");

    const draft = await gateway.submitDraft(AGENT_CTX, {
      kind: "trade_plan",
      instrumentId: "BTC-USDT-PERP",
      snapshotId: snapshot.snapshotId,
      title: "H08 Counterexample",
      rationale: "Ensure both event age and reception age are enforced",
      evidenceRefs: [`${snapshot.snapshotId}#close`],
      payload: {
        instrumentId: "BTC-USDT-PERP",
        direction: "long",
        entryType: "MARKET",
        entryPrice: "50000",
        stopLossPrice: "49500",
        takeProfitTargets: [{ price: "51000", ratioPct: "100" }],
        sizingMode: "r_unit",
        rUnitPct: "0.5",
        validUntilTs: 7_200_001 + 30 * 60_000,
      },
    });

    const seamWithQuote = core.executionSeam as {
      getLatestIndependentQuote?: (id: string) => unknown;
    };
    const quoteSpy = vi.spyOn(seamWithQuote, "getLatestIndependentQuote");
    const pitSpy = vi.spyOn(df, "queryPit").mockResolvedValue({
      instrument: df.instruments.get("BTC-USDT-PERP")!,
      timeframe: "1m",
      cutoffTs: 7_200_001,
      bars: [
        {
          ...makeBar(60_000, "50100"),
          tsAvailable: 7_200_000,
          isClosed: true,
        },
      ],
      derivatives: [],
    });

    // 1. Freshly received backfilled bar_close quote -> 422 NO_MARKET_PRICE
    quoteSpy.mockReturnValue({
      instrumentId: "BTC-USDT-PERP",
      price: "50100",
      source: "bar_close",
      tsEvent: 60_000,
      timeframe: "1m",
      tsAvailable: 7_200_000,
    });
    await expect(
      gateway.reviewDraft(HUMAN_CTX, draft.draftId, { decision: "APPROVED" }),
    ).rejects.toMatchObject({ code: "NO_MARKET_PRICE", statusCode: 422 });

    // 2. PIT fallback with freshly received backfilled bar [60_000, 120_000] -> 422 NO_MARKET_PRICE
    quoteSpy.mockReturnValue(undefined);
    await expect(
      gateway.reviewDraft(HUMAN_CTX, draft.draftId, { decision: "APPROVED" }),
    ).rejects.toMatchObject({ code: "NO_MARKET_PRICE", statusCode: 422 });

    // 3. mark_price without tsEvent -> fail closed 422 NO_MARKET_PRICE
    quoteSpy.mockReturnValue({
      instrumentId: "BTC-USDT-PERP",
      price: "50100",
      source: "mark_price",
      tsAvailable: 7_200_000,
    });
    await expect(
      gateway.reviewDraft(HUMAN_CTX, draft.draftId, { decision: "APPROVED" }),
    ).rejects.toMatchObject({ code: "NO_MARKET_PRICE", statusCode: 422 });

    // 4. mark_price with fresh reception but stale tsEvent -> 422 NO_MARKET_PRICE
    quoteSpy.mockReturnValue({
      instrumentId: "BTC-USDT-PERP",
      price: "50100",
      source: "mark_price",
      tsEvent: 7_200_001 - 5 * 60_000,
      tsAvailable: 7_200_000,
    });
    await expect(
      gateway.reviewDraft(HUMAN_CTX, draft.draftId, { decision: "APPROVED" }),
    ).rejects.toMatchObject({ code: "NO_MARKET_PRICE", statusCode: 422 });

    // 5. PIT fallback with unclosed bar -> 422 NO_MARKET_PRICE
    quoteSpy.mockReturnValue(undefined);
    pitSpy.mockResolvedValueOnce({
      instrument: df.instruments.get("BTC-USDT-PERP")!,
      timeframe: "1m",
      cutoffTs: 7_200_001,
      bars: [
        {
          ...makeBar(7_140_000, "51000"),
          tsAvailable: 7_200_000,
          isClosed: false,
        },
      ],
      derivatives: [],
    });
    await expect(
      gateway.reviewDraft(HUMAN_CTX, draft.draftId, { decision: "APPROVED" }),
    ).rejects.toMatchObject({ code: "NO_MARKET_PRICE", statusCode: 422 });

    // 6. mark_price with both fresh tsEvent (> snapshotCutoffTs) and fresh tsAvailable -> DRAFT_STALE (drift ran)
    quoteSpy.mockReturnValue({
      instrumentId: "BTC-USDT-PERP",
      price: "51000",
      source: "mark_price",
      tsEvent: 7_199_500,
      tsAvailable: 7_200_000,
    });
    await expect(
      gateway.reviewDraft(HUMAN_CTX, draft.draftId, { decision: "APPROVED" }),
    ).rejects.toMatchObject({ code: "DRAFT_STALE", statusCode: 409 });

    pitSpy.mockRestore();
  });

  it("H13: projects anonymized strategy via strict allowlist and rejects/sanitizes leaky aliasSymbol", async () => {
    const binanceInstrument: Instrument = {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      venue: "BINANCE",
      symbol: "BTC-USDT-PERP",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      contractType: "perpetual",
      priceTick: assertDecimalStr("0.1"),
      qtyStep: assertDecimalStr("0.001"),
      priceScale: 1,
      qtyScale: 3,
      minNotional: assertDecimalStr("5"),
      fundingIntervalHours: 8,
      active: true,
    };
    const env = await setupEnv({
      barCount: 25,
      instrumentId: "BINANCE:BTC-USDT-PERP",
      instrument: binanceInstrument,
    });
    const { gateway, baseTs } = env;

    // 1. Reject leaky alias symbols at session creation (Gateway & MCP)
    for (const leakyAlias of ["BTCUSDT", "BINANCE:BTC-USDT-PERP", "ANON-BTC"]) {
      await expect(
        gateway.createAgentReplaySession(AGENT_CTX, {
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1m",
          startTs: baseTs,
          endTs: baseTs + 20 * 60_000,
          driverMode: "external_mcp",
          strategy: {
            entryType: "MARKET",
            sizingMode: "fixed_qty",
            fixedQty: assertDecimalStr("2"),
            fixedStopLossPct: assertDecimalStr("2"),
          },
          anonymize: { enabled: true, aliasSymbol: leakyAlias },
        }),
      ).rejects.toMatchObject({ code: "INVALID_ANONYMIZATION", statusCode: 400 });
    }

    const adminMcp = await connectMcp(gateway);
    const mcpCreateRes = await adminMcp.callTool({
      name: "create_agent_replay_session",
      arguments: {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        startTs: baseTs,
        endTs: baseTs + 20 * 60_000,
        driverMode: "external_mcp",
        strategy: {
          entryType: "MARKET",
          sizingMode: "fixed_qty",
          fixedQty: "2",
          fixedStopLossPct: "2",
        },
        anonymize: { enabled: true, aliasSymbol: "BTCUSDT" },
      },
    });
    expect(mcpCreateRes.isError).toBe(true);
    expect((mcpCreateRes as { content: Array<{ text: string }> }).content[0]!.text).toContain(
      "INVALID_ANONYMIZATION",
    );

    // 2. Create a valid session with fixed_qty / fixedQty / fixedNotional, then simulate stored leaky alias too
    const created = await gateway.createAgentReplaySession(AGENT_CTX, {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      startTs: baseTs,
      endTs: baseTs + 20 * 60_000,
      driverMode: "external_mcp",
      strategy: {
        pluginId: "signal.pa-pullback",
        signalName: "pa_h2",
        pluginParams: { secret: "BINANCE:BTC-USDT-PERP" },
        extraSignalPlugins: [{ pluginId: "signal.bos", signalName: "bos_long" }],
        directionFilter: "long",
        stopLossAtrMultiplier: assertDecimalStr("1.5"),
        fixedStopLossPct: assertDecimalStr("2"),
        takeProfitRR: assertDecimalStr("2"),
        takeProfitTargets: [
          {
            rrMultiple: assertDecimalStr("2"),
            ratioPct: assertDecimalStr("100"),
            label: "TP for BINANCE:BTC-USDT-PERP",
          },
        ],
        trailingStop: {
          enabled: true,
          activationR: assertDecimalStr("1"),
          callbackPct: assertDecimalStr("0.5"),
          stepPct: assertDecimalStr("0.25"),
        },
        maxHoldingMs: 600_000,
        sizingMode: "fixed_qty",
        fixedQty: assertDecimalStr("2"),
        fixedNotional: assertDecimalStr("1000"),
        rUnitPct: assertDecimalStr("1"),
        leverage: 5,
        marginMode: "isolated",
        entryType: "LIMIT",
        limitOffsetBps: assertDecimalStr("10"),
        probeRatio: assertDecimalStr("0.5"),
        maxConsecutiveLosses: 3,
        consecutiveLossCooldownBars: 5,
      },
      anonymize: { enabled: true, aliasSymbol: "ANON-SAFE", normalizePriceBase: assertDecimalStr("100") },
    });

    const sandboxMcp = await connectMcp(gateway, { replaySandboxSessionId: created.sessionId });
    vi.spyOn(gateway, "getAgentReplaySession").mockResolvedValueOnce({
      ...created,
      request: {
        ...created.request,
        anonymize: { enabled: true, aliasSymbol: "BTCUSDT", normalizePriceBase: assertDecimalStr("100") },
        strategy: {
          ...created.request.strategy,
          customPriceAnchor: "1000",
          takeProfitTargets: [
            {
              rrMultiple: assertDecimalStr("2"),
              ratioPct: assertDecimalStr("100"),
              label: "TP for BINANCE:BTC-USDT-PERP",
              absPrice: "1200",
            } as never,
          ],
          trailingStop: {
            ...created.request.strategy.trailingStop!,
            stopPrice: "980",
          } as never,
        } as typeof created.request.strategy,
      },
    });

    const res = await sandboxMcp.callTool({
      name: "get_agent_replay_session",
      arguments: { sessionId: created.sessionId },
    });
    expect(res.isError).toBeFalsy();
    const text = (res as { content: Array<{ text: string }> }).content[0]!.text;
    const redacted = JSON.parse(text) as AgentReplaySessionRecord;

    expect(redacted.instrumentId).toBe("ASSET-A");
    expect(redacted.request.instrumentId).toBe("ASSET-A");
    if (redacted.pendingWakeup) {
      expect(redacted.pendingWakeup.displaySymbol).toBe("ASSET-A");
    }

    const s = redacted.request.strategy as Record<string, unknown>;
    expect(s.fixedQty).toBeUndefined();
    expect(s.fixedNotional).toBeUndefined();
    expect(s.sizingMode).toBeUndefined();
    expect(s.pluginId).toBeUndefined();
    expect(s.signalName).toBeUndefined();
    expect(s.pluginParams).toBeUndefined();
    expect(s.indicatorConditions).toBeUndefined();
    expect(s.extraSignalPlugins).toBeUndefined();
    expect(s.customPriceAnchor).toBeUndefined();
    expect(s.directionFilter).toBe("long");
    expect(s.stopLossAtrMultiplier).toBe("1.5");
    expect(s.fixedStopLossPct).toBe("2");
    expect(s.takeProfitRR).toBe("2");
    expect(s.takeProfitTargets).toEqual([
      { rrMultiple: "2", ratioPct: "100", label: "TP for ASSET-A" },
    ]);
    expect(s.trailingStop).toEqual({
      enabled: true,
      activationR: "1",
      callbackPct: "0.5",
      stepPct: "0.25",
    });
    expect(s.maxHoldingMs).toBe(600_000);
    expect(s.rUnitPct).toBe("1");
    expect(s.leverage).toBe(5);
    expect(s.marginMode).toBe("isolated");
    expect(s.entryType).toBe("LIMIT");
    expect(s.limitOffsetBps).toBe("10");
    expect(s.probeRatio).toBe("0.5");
    expect(s.maxConsecutiveLosses).toBe(3);
    expect(s.consecutiveLossCooldownBars).toBe(5);

    expect(text).not.toContain("BTCUSDT");
    expect(text).not.toContain("BINANCE:BTC-USDT-PERP");
    expect(text).not.toContain("fixedQty");
    expect(text).not.toContain("fixedNotional");
    expect(text).not.toContain("customPriceAnchor");
    expect(text).not.toContain("absPrice");
    expect(text).not.toContain("stopPrice");
  });

  it("H14: forbids client newOverlayId on human edits and preserves unchanged cross-source fork lineage on updates", async () => {
    const env = await setupEnv();
    const { gateway, core, descriptor, baseTs, snapshot } = env;

    const scriptOverlay: ChartOverlay = await core.upsertOverlay({
      overlayId: "ov-script-h14",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      kind: "key_level",
      source: "SCRIPT",
      pluginId: "structure.swing-key-level",
      title: "Script Level",
      geometry: { kind: "key_level", price: assertDecimalStr("50000"), startTs: baseTs },
      lineage: [],
      createdTs: baseTs,
      updatedTs: baseTs,
      active: true,
    });
    const aiOverlay: ChartOverlay = await gateway.upsertOverlay(AGENT_CTX, {
      overlayId: "ov-ai-h14",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      kind: "key_level",
      title: "AI Level",
      geometry: { kind: "key_level", price: assertDecimalStr("50200"), startTs: baseTs },
      snapshotId: snapshot.snapshotId,
      active: true,
    });

    // 1. HTTP PATCH with newOverlayId must fail closed with 400 and never overwrite existing AI overlay
    const patchRes = await fetch(`${descriptor.baseUrl}/api/overlays/${scriptOverlay.overlayId}`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        title: "Hijacked AI Overlay",
        newOverlayId: aiOverlay.overlayId,
      }),
    });
    expect(patchRes.status).toBe(400);
    expect(core.getOverlay(aiOverlay.overlayId)?.source).toBe("AI");
    expect(core.getOverlay(aiOverlay.overlayId)?.title).toBe("AI Level");
    expect(core.getOverlay(scriptOverlay.overlayId)?.active).toBe(true);

    // 2. Direct gateway editOverlayAsHuman with newOverlayId must also be rejected
    await expect(
      gateway.editOverlayAsHuman(HUMAN_CTX, scriptOverlay.overlayId, {
        title: "Hijacked via Gateway",
        newOverlayId: aiOverlay.overlayId,
      } as never),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", statusCode: 400 });

    // 3. Valid human edit forks to a server-assigned ID; subsequent same-source update preserving lineage succeeds
    const forked = await gateway.editOverlayAsHuman(HUMAN_CTX, scriptOverlay.overlayId, {
      title: "Human Fork",
    });
    expect(forked.source).toBe("HUMAN");
    expect(forked.overlayId).not.toBe(scriptOverlay.overlayId);
    expect(forked.overlayId).not.toBe(aiOverlay.overlayId);
    expect(forked.lineage).toHaveLength(1);
    expect(forked.lineage[0]!.parentOverlayId).toBe(scriptOverlay.overlayId);

    const reorderedLineage = forked.lineage.map((entry) => ({
      editedTs: entry.editedTs,
      editedBy: entry.editedBy,
      previousSource: entry.previousSource,
      rootOverlayId: entry.rootOverlayId,
      parentOverlayId: entry.parentOverlayId,
    }));
    // Spy on core.upsertOverlay so gateway's assertLineageSourceIsolation is verified independently
    // of core-state-store.ts:1284-1289 (owned by core wave).
    const upsertSpy = vi
      .spyOn(core, "upsertOverlay")
      .mockImplementationOnce(async (ov) => ov);
    const updatedFork = await gateway.upsertOverlay(HUMAN_CTX, {
      ...forked,
      title: "Human Fork Renamed",
      lineage: reorderedLineage,
    });
    expect(upsertSpy).toHaveBeenCalledTimes(1);
    expect(updatedFork.title).toBe("Human Fork Renamed");

    // 4. Modifying lineage on existing fork to add another cross-source parent is rejected before core write
    await expect(
      gateway.upsertOverlay(HUMAN_CTX, {
        ...updatedFork,
        lineage: [
          ...updatedFork.lineage,
          {
            parentOverlayId: aiOverlay.overlayId,
            rootOverlayId: scriptOverlay.overlayId,
            previousSource: "AI",
            editedBy: "human-1",
            editedTs: baseTs + 5_000,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "SOURCE_ISOLATION_VIOLATION", statusCode: 403 });

    // 5. Inserting a brand-new HUMAN overlay with cross-source lineage is rejected before core write
    await expect(
      gateway.upsertOverlay(HUMAN_CTX, {
        ...forked,
        overlayId: "ov-human-new-spoof",
      }),
    ).rejects.toMatchObject({ code: "SOURCE_ISOLATION_VIOLATION", statusCode: 403 });
    expect(upsertSpy).toHaveBeenCalledTimes(1);
    upsertSpy.mockRestore();
  });

  it("H16: routes manual freezeSnapshot through core.freezeEvidenceSnapshot when available and falls back to dataFoundation", async () => {
    const env = await setupEnv();
    const { gateway, core, df, getClock } = env;

    const opts = {
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m" as const,
      cutoffTs: getClock(),
      limitBars: 10,
      includeDerivatives: false,
    };

    const fakeSnapshot = await df.freezeEvidenceSnapshot(opts, "MANUAL_VIEW");
    const dfFreezeSpy = vi.spyOn(df, "freezeEvidenceSnapshot");
    const coreFreezeMock = vi.fn().mockResolvedValue(fakeSnapshot);
    const coreWithFreeze = core as unknown as {
      freezeEvidenceSnapshot?: typeof df.freezeEvidenceSnapshot;
    };
    coreWithFreeze.freezeEvidenceSnapshot = coreFreezeMock;

    try {
      const snap = await gateway.freezeSnapshot(HUMAN_CTX, opts, "MANUAL_VIEW", {
        pluginContext: [],
      });
      expect(snap.snapshotId).toBe(fakeSnapshot.snapshotId);
      expect(coreFreezeMock).toHaveBeenCalledTimes(1);
      expect(coreFreezeMock).toHaveBeenCalledWith(
        expect.objectContaining(opts),
        "MANUAL_VIEW",
        expect.objectContaining({ pluginContext: [] }),
      );
      expect(dfFreezeSpy).not.toHaveBeenCalled();

      // Fallback when core.freezeEvidenceSnapshot is absent
      delete coreWithFreeze.freezeEvidenceSnapshot;
      await gateway.freezeSnapshot(HUMAN_CTX, opts, "MANUAL_VIEW", { pluginContext: [] });
      expect(dfFreezeSpy).toHaveBeenCalledTimes(1);
    } finally {
      delete coreWithFreeze.freezeEvidenceSnapshot;
      dfFreezeSpy.mockRestore();
    }
  });

  it("M12: forces strictCutoff on screen_instruments lookback steps and rejects widened step reads > cutoffTs", async () => {
    const env = await setupEnv({ barCount: 6 });
    const { gateway, core, df, bars, getClock } = env;
    const hardCutoffTs = getClock();
    const widenedBar = bars[bars.length - 3]!;
    const validBar = bars[bars.length - 2]!;
    const actualValidStepCutoff = validBar.tsEvent + 59_500;

    vi.spyOn(df, "queryPit").mockResolvedValue({
      instrument: df.instruments.get("BTC-USDT-PERP")!,
      timeframe: "1m",
      cutoffTs: hardCutoffTs,
      bars,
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
          description: "M12 strict lookback stub",
        },
      } as never,
    ]);

    const spy = vi.spyOn(core, "computeChartState").mockImplementation(async (instrumentId, timeframe, cutoffTs, opts) => {
      if (opts?.includeClimate === false && opts.pluginIds?.includes("signal.pa-pullback")) {
        if (cutoffTs === widenedBar.tsEvent + 60_000) {
          // Simulate widened read exceeding outer hardCutoffTs
          return {
            instrumentId,
            timeframe,
            cutoffTs: hardCutoffTs + 10_000,
            seriesByPlugin: {},
            overlays: [],
            signals: [
              {
                pluginId: "signal.pa-pullback",
                signal: {
                  signalName: "pa_h2_bullish",
                  tsEvent: widenedBar.tsEvent,
                  direction: "bullish",
                  price: widenedBar.close,
                },
              },
            ],
            aggregatedSignals: [],
          };
        }
        return {
          instrumentId,
          timeframe,
          cutoffTs: actualValidStepCutoff,
          seriesByPlugin: {},
          overlays: [],
          signals: [
            {
              pluginId: "signal.pa-pullback",
              signal: {
                signalName: "pa_h2_bullish",
                tsEvent: validBar.tsEvent,
                direction: "bullish",
                price: validBar.close,
              },
            },
          ],
          aggregatedSignals: [],
        };
      }
      return {
        instrumentId,
        timeframe,
        cutoffTs: hardCutoffTs - 1_000,
        seriesByPlugin: {},
        overlays: [],
        signals: [],
        aggregatedSignals: [],
      };
    });

    const res = await gateway.screenInstruments(AGENT_CTX, {
      instrumentIds: ["BTC-USDT-PERP"],
      timeframe: "1m",
      analysisMode: "LIVE",
      cutoffTs: hardCutoffTs,
      lookbackBars: 6,
      signalLookbackBars: 4,
      pluginIds: ["signal.pa-pullback"],
      signalNames: ["pa_h2_bullish"],
    });

    // Every historical lookback call (even in LIVE mode) must enforce strictCutoff: true
    const lookbackCalls = spy.mock.calls.filter((call) => call[3]?.includeClimate === false);
    expect(lookbackCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of lookbackCalls) {
      expect(call[3]?.strictCutoff).toBe(true);
    }

    expect(res.matches).toHaveLength(1);
    const match = res.matches[0]!;
    expect(match.effectiveCutoffTs).toBe(hardCutoffTs - 1_000);
    // Widened bar step must be excluded from both signalLookbackCutoffs and matchedSignals
    expect(match.signalLookbackCutoffs?.some((c) => c.barTsEvent === widenedBar.tsEvent)).toBe(false);
    expect(match.signalLookbackCutoffs).toContainEqual({
      barTsEvent: validBar.tsEvent,
      effectiveCutoffTs: actualValidStepCutoff,
    });
    expect(match.matchedSignals.map((s) => s.signal.tsEvent)).toEqual([validBar.tsEvent]);
  });
});
