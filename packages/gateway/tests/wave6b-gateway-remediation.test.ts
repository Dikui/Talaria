import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertDecimalStr,
  type AgentReplaySessionRecord,
  type BarRecord,
  type EvidenceSnapshot,
  type Instrument,
  type MarketTickEvent,
  type PositionRound,
} from "@talaria/types";
import { FixtureMarketFeed, TalariaDataFoundation } from "@talaria/data-foundation";
import { DeterministicCore } from "@talaria/core";
import { createMcpServer } from "../src/mcp-server.js";
import { NotificationHub } from "../src/notification-hub.js";
import { PermissionGateway, type GatewayCallerContext } from "../src/permission-gateway.js";

const HUMAN_CTX: GatewayCallerContext = { principal: "HUMAN", actorId: "human-1" };
const AGENT_CTX: GatewayCallerContext = { principal: "EXTERNAL_AGENT", actorId: "agent-1" };

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-w6b-gw-"));
  tempDirs.push(dir);
  return dir;
}

function makeBar(
  tsEvent: number,
  price: string,
  options?: {
    instrumentId?: string;
    timeframe?: BarRecord["timeframe"];
    tsAvailable?: number;
    isClosed?: boolean;
  },
): BarRecord {
  const instrumentId = options?.instrumentId ?? "BTC-USDT-PERP";
  const timeframe = options?.timeframe ?? "1m";
  const tsAvailable = options?.tsAvailable ?? tsEvent + (timeframe === "1d" ? 86_400_000 : 60_000);
  return {
    instrumentId,
    timeframe,
    tsEvent,
    tsAvailable,
    open: assertDecimalStr(price),
    high: assertDecimalStr(String(Number(price) + 2)),
    low: assertDecimalStr(String(Number(price) - 2)),
    close: assertDecimalStr(price),
    volume: assertDecimalStr("25"),
    isClosed: options?.isClosed ?? true,
  };
}

function makeTick(tsEvent: number, price: string, instrumentId = "BTC-USDT-PERP"): MarketTickEvent {
  return {
    instrumentId,
    timeframe: "1m",
    tsEvent,
    tsAvailable: tsEvent + 60_000,
    isBarClosed: true,
    bar: makeBar(tsEvent, price, { instrumentId }),
  };
}

function makeRound(overrides: Partial<PositionRound>): PositionRound {
  return {
    roundId: "r-w6b-1",
    subAccountId: "paper-agent-lab",
    instrumentId: "BTC-USDT-PERP",
    direction: "long",
    mode: "paper",
    marginMode: "isolated",
    status: "ACTIVE_PROTECTED",
    source: "AI",
    entryAvgPrice: assertDecimalStr("50000"),
    plannedEntryPrice: assertDecimalStr("50000"),
    currentQty: assertDecimalStr("0.2"),
    peakQty: assertDecimalStr("0.2"),
    lastEntrySliceQty: assertDecimalStr("0.2"),
    addOnCount: 0,
    stopLossPrice: assertDecimalStr("49000"),
    initialStopLossPrice: assertDecimalStr("49000"),
    takeProfitTargets: [],
    openedTs: 1_700_000_000_000,
    leverage: 5,
    lockedMargin: assertDecimalStr("2000"),
    plannedRiskAmount: assertDecimalStr("200"),
    initialRiskAmount: assertDecimalStr("200"),
    realizedPnl: assertDecimalStr("0"),
    unrealizedPnl: assertDecimalStr("0"),
    totalFees: assertDecimalStr("2"),
    netFunding: assertDecimalStr("0"),
    liquidationPenalty: assertDecimalStr("0"),
    slippageCost: assertDecimalStr("1"),
    latencyDriftCost: assertDecimalStr("0"),
    interventionCount: 0,
    complianceStatus: "COMPLIANT",
    ledgerSeq: 1,
    ...overrides,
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
    bars.push(makeBar(baseTs + i * 60_000, String(50000 + i * 10), { instrumentId }));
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

  cleanups.push(async () => {
    await gateway.dispose();
    core.close();
    await df.close();
  });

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
  };
}

async function connectMcp(
  gateway: PermissionGateway,
  options?: { replaySandboxSessionId?: string },
) {
  const mcp = createMcpServer(gateway, options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverTransport);
  const client = new Client({ name: "w6b-mcp-client", version: "1.0.0" });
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

describe("Wave 6B gateway remediation", () => {
  it("H16: routes triggerWakeup snapshot freezes through core.freezeEvidenceSnapshot with freeze options and falls back only when absent", async () => {
    const env = await setupEnv();
    const { gateway, core, df, baseTs, getClock } = env;

    const opts = {
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m" as const,
      cutoffTs: getClock(),
      limitBars: 200,
      includeDerivatives: true,
      strictCutoff: true,
    };
    const fakeSnapshot = await df.freezeEvidenceSnapshot(opts, "MANUAL_VIEW");
    const dfFreezeSpy = vi.spyOn(df, "freezeEvidenceSnapshot");
    const coreFreezeMock = vi.fn().mockResolvedValue(fakeSnapshot);
    const coreWithFreeze = core as unknown as {
      freezeEvidenceSnapshot?: typeof df.freezeEvidenceSnapshot;
    };
    const originalCoreFreeze = coreWithFreeze.freezeEvidenceSnapshot;
    coreWithFreeze.freezeEvidenceSnapshot = coreFreezeMock;

    try {
      const result = await gateway.triggerWakeup(HUMAN_CTX, {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        analysisMode: "LIVE",
        cutoffTs: getClock(),
        anchor: {
          kind: "bar_range",
          startTs: baseTs,
          endTs: baseTs + 60_000,
          label: "Manual H16 range",
        },
        pluginContext: [],
        pluginInstances: [{ pluginId: "structure.ema", instanceId: "ema-20", params: { period: 20 } }],
        instanceParams: { "ema-20": { period: 20 } },
        note: "Manual H16 wakeup",
      });

      expect(result.snapshotId).toBe(fakeSnapshot.snapshotId);
      expect(coreFreezeMock).toHaveBeenCalledTimes(1);
      expect(coreFreezeMock).toHaveBeenCalledWith(
        expect.objectContaining(opts),
        "MANUAL_VIEW",
        expect.objectContaining({
          pluginContext: [],
          pluginInstances: [{ pluginId: "structure.ema", instanceId: "ema-20", params: { period: 20 } }],
          instanceParams: { "ema-20": { period: 20 } },
        }),
      );
      expect(dfFreezeSpy).not.toHaveBeenCalled();

      // Fallback when core.freezeEvidenceSnapshot is absent
      coreWithFreeze.freezeEvidenceSnapshot = undefined;
      await gateway.triggerWakeup(HUMAN_CTX, {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        analysisMode: "LIVE",
        cutoffTs: getClock(),
        anchor: {
          kind: "bar_range",
          startTs: baseTs,
          endTs: baseTs + 60_000,
          label: "Manual H16 fallback range",
        },
        pluginContext: [],
      });
      expect(dfFreezeSpy).toHaveBeenCalledTimes(1);
    } finally {
      coreWithFreeze.freezeEvidenceSnapshot = originalCoreFreeze;
      dfFreezeSpy.mockRestore();
    }
  });

  it("H08: enforces chart-independent 2m execution quote lifespan and selects the freshest valid source across all order types", async () => {
    const env = await setupEnv({ barCount: 2, baseTs: 0 });
    const { gateway, core, df, setClock } = env;

    // Exact Round 3 H08 counterexample:
    // 1d snapshot cutoff 86_400_000 price 100, review at 129_600_000,
    // mark_price event 86_401_000 received 129_599_999 price 100 (12h old event),
    // fresh 1m bar [129_540_000, 129_600_000] price 130 -> MARKET, LIMIT, POST_ONLY, STOP_MARKET all read 130 -> 409 DRAFT_STALE.
    const daySnapshot = await df.freezeEvidenceSnapshot(
      {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: 61_000,
        limitBars: 1,
        includeDerivatives: false,
      },
      "MANUAL_VIEW",
    );
    const patchedSnapshot: EvidenceSnapshot = {
      ...daySnapshot,
      timeframe: "1d" as const,
      cutoffTs: 86_400_000,
      view: {
        ...daySnapshot.view!,
        timeframe: "1d" as const,
        cutoffTs: 86_400_000,
        bars: [makeBar(0, "100", { timeframe: "1d", tsAvailable: 86_400_000, isClosed: true })],
      },
    };
    const origGetSnap = df.getEvidenceSnapshot.bind(df);
    vi.spyOn(df, "getEvidenceSnapshot").mockImplementation(async (id) =>
      id === patchedSnapshot.snapshotId ? patchedSnapshot : origGetSnap(id),
    );

    setClock(129_600_000);
    const [acct] = await gateway.listSubAccounts(HUMAN_CTX);
    await gateway.upsertSubAccount(HUMAN_CTX, { ...acct!, agentAutonomyMode: "PAPER_AUTONOMOUS" });
    await gateway.setTradingMode(HUMAN_CTX, "ACTIVE", "H08 1d lifespan test");

    const seamWithQuote = core.executionSeam as {
      getLatestIndependentQuote?: (id: string) => unknown;
    };
    const quoteSpy = vi.spyOn(seamWithQuote, "getLatestIndependentQuote");
    const pitSpy = vi.spyOn(df, "queryPit").mockImplementation(async (opts) => {
      if (opts.timeframe === "1m") {
        return {
          instrument: df.instruments.get("BTC-USDT-PERP")!,
          timeframe: "1m",
          cutoffTs: 129_600_000,
          bars: [makeBar(129_540_000, "130", { timeframe: "1m", tsAvailable: 129_600_000 })],
          derivatives: [],
        };
      }
      return {
        instrument: df.instruments.get("BTC-USDT-PERP")!,
        timeframe: opts.timeframe,
        cutoffTs: 129_600_000,
        bars: [makeBar(0, "100", { timeframe: opts.timeframe, tsAvailable: 86_400_000 })],
        derivatives: [],
      };
    });

    quoteSpy.mockReturnValue({
      instrumentId: "BTC-USDT-PERP",
      price: "100",
      source: "mark_price",
      tsEvent: 86_401_000,
      tsAvailable: 129_599_999,
    });

    for (const entryType of ["MARKET", "LIMIT", "POST_ONLY", "STOP_MARKET"] as const) {
      const draft = await gateway.submitDraft(AGENT_CTX, {
        kind: "trade_plan",
        instrumentId: "BTC-USDT-PERP",
        snapshotId: patchedSnapshot.snapshotId,
        title: `H08 ${entryType}`,
        rationale: "1d snapshot must not accept 12h old mark_price",
        evidenceRefs: [`${patchedSnapshot.snapshotId}#close`],
        payload: {
          instrumentId: "BTC-USDT-PERP",
          direction: "long",
          entryType,
          entryPrice: "100",
          stopLossPrice: "95",
          takeProfitTargets: [{ price: "110", ratioPct: "100" }],
          sizingMode: "r_unit",
          rUnitPct: "0.5",
          validUntilTs: 129_600_000 + 30 * 60_000,
        },
      });
      await expect(
        gateway.reviewDraft(HUMAN_CTX, draft.draftId, { decision: "APPROVED" }),
      ).rejects.toMatchObject({
        code: "DRAFT_STALE",
        statusCode: 409,
        details: expect.objectContaining({ latestPrice: "130" }),
      });
    }

    // Fresh independent quote older than fresh 1m bar close -> selects newer 1m close (130)
    const compareDraft = await gateway.submitDraft(AGENT_CTX, {
      kind: "trade_plan",
      instrumentId: "BTC-USDT-PERP",
      snapshotId: patchedSnapshot.snapshotId,
      title: "H08 Fresh Comparison",
      rationale: "Prefer newer event timestamp across quote and 1m bar",
      evidenceRefs: [`${patchedSnapshot.snapshotId}#close`],
      payload: {
        instrumentId: "BTC-USDT-PERP",
        direction: "long",
        entryType: "MARKET",
        entryPrice: "100",
        stopLossPrice: "95",
        takeProfitTargets: [{ price: "110", ratioPct: "100" }],
        sizingMode: "r_unit",
        rUnitPct: "0.5",
        validUntilTs: 129_600_000 + 30 * 60_000,
      },
    });
    quoteSpy.mockReturnValue({
      instrumentId: "BTC-USDT-PERP",
      price: "120",
      source: "mark_price",
      tsEvent: 129_590_000,
      tsAvailable: 129_599_000,
    });
    await expect(
      gateway.reviewDraft(HUMAN_CTX, compareDraft.draftId, { decision: "APPROVED" }),
    ).rejects.toMatchObject({
      code: "DRAFT_STALE",
      statusCode: 409,
      details: expect.objectContaining({ latestPrice: "130" }),
    });

    // Fresh independent quote newer than fresh 1m bar close -> selects newer quote (135)
    pitSpy.mockImplementation(async (opts) => ({
      instrument: df.instruments.get("BTC-USDT-PERP")!,
      timeframe: opts.timeframe,
      cutoffTs: 129_600_000,
      bars:
        opts.timeframe === "1m"
          ? [makeBar(129_480_000, "130", { timeframe: "1m", tsAvailable: 129_540_000 })]
          : [makeBar(0, "100", { timeframe: opts.timeframe, tsAvailable: 86_400_000 })],
      derivatives: [],
    }));
    quoteSpy.mockReturnValue({
      instrumentId: "BTC-USDT-PERP",
      price: "135",
      source: "mark_price",
      tsEvent: 129_599_500,
      tsAvailable: 129_599_900,
    });
    await expect(
      gateway.reviewDraft(HUMAN_CTX, compareDraft.draftId, { decision: "APPROVED" }),
    ).rejects.toMatchObject({
      code: "DRAFT_STALE",
      statusCode: 409,
      details: expect.objectContaining({ latestPrice: "135" }),
    });

    // Stale 1d bar alone with stale mark_price and no fresh 1m bar -> 422 NO_MARKET_PRICE
    quoteSpy.mockReturnValue({
      instrumentId: "BTC-USDT-PERP",
      price: "100",
      source: "mark_price",
      tsEvent: 86_401_000,
      tsAvailable: 129_599_999,
    });
    pitSpy.mockImplementation(async (opts) => ({
      instrument: df.instruments.get("BTC-USDT-PERP")!,
      timeframe: opts.timeframe,
      cutoffTs: 129_600_000,
      bars:
        opts.timeframe === "1d"
          ? [makeBar(0, "130", { timeframe: "1d", tsAvailable: 129_599_000 })]
          : [],
      derivatives: [],
    }));
    await expect(
      gateway.reviewDraft(HUMAN_CTX, compareDraft.draftId, { decision: "APPROVED" }),
    ).rejects.toMatchObject({ code: "NO_MARKET_PRICE", statusCode: 422 });
  });

  it("H13: emits deterministic TP labels, omits promptPersona, and scrubs baseAsset and ISO dates in anonymized replay DTOs", async () => {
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

    const created = await gateway.createAgentReplaySession(AGENT_CTX, {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      startTs: baseTs,
      endTs: baseTs + 20 * 60_000,
      driverMode: "external_mcp",
      promptPersona: "You trade BTC on 2024-01-01 using BINANCE:BTC-USDT-PERP",
      strategy: {
        entryType: "MARKET",
        fixedStopLossPct: assertDecimalStr("2"),
        takeProfitTargets: [
          {
            rrMultiple: assertDecimalStr("1.5"),
            ratioPct: assertDecimalStr("50"),
            label: "BTC @ 1000 on 2024-01-01",
          },
          {
            rrMultiple: assertDecimalStr("3"),
            ratioPct: assertDecimalStr("50"),
            label: "Second target 2024-01-02T08:00:00Z",
          },
        ],
      },
      anonymize: { enabled: true, aliasSymbol: "ANON-SAFE", normalizePriceBase: assertDecimalStr("100") },
    });

    const sampleTrace = {
      traceId: "tr-h13-1",
      runIndex: 0,
      wakeupIndex: 1,
      tsEvent: baseTs,
      displayTs: 946_684_800_000,
      triggerReason: "BTC signal at 2024-01-01T12:34:56.789Z",
      anonymized: true,
      marketPrice: assertDecimalStr("100"),
      decision: {
        action: "OPEN_PLAN" as const,
        direction: "long" as const,
        takeProfitTargets: [
          {
            price: assertDecimalStr("105"),
            ratioPct: assertDecimalStr("60"),
            label: "BTC @ 1000 on 2024-01-01",
            extraSecret: "leak",
          } as never,
          {
            price: assertDecimalStr("110"),
            ratioPct: assertDecimalStr("40"),
            label: "btc runner 2024-01-03 09:15:00",
          },
        ],
        rationale: "BTC @ 1000 on 2024-01-01 and 2024-01-01T12:34:56.789Z (ABTCZ untouched)",
      },
      effectiveLatencyMs: 100,
      executionOutcome: "APPLIED" as const,
      outcomeDetail: "planned",
      equityAtDecision: assertDecimalStr("10000"),
    };

    const sandboxMcp = await connectMcp(gateway, { replaySandboxSessionId: created.sessionId });
    vi.spyOn(gateway, "getAgentReplaySession").mockResolvedValueOnce({
      ...created,
      error: "Failed on btc at 2024-01-01",
      activeRunTraces: [sampleTrace],
      runs: [
        {
          runIndex: 0,
          seed: 1,
          wakeupCount: 1,
          actionCounts: { OPEN_PLAN: 1 },
          meanThinkingLatencyMs: 100,
          traces: [sampleTrace],
          report: {
            runId: "run-h13-1",
            deterministicDigest: "digest-1",
            instrumentId: "BINANCE:BTC-USDT-PERP",
            timeframe: "1m",
            startTs: baseTs,
            endTs: baseTs + 20 * 60_000,
            initialCapital: assertDecimalStr("10000"),
            finalEquity: assertDecimalStr("10000"),
            waterfall: {
              grossTheoreticalPnl: assertDecimalStr("0"),
              latencyDriftCost: assertDecimalStr("0"),
              slippageCost: assertDecimalStr("0"),
              tradingFees: assertDecimalStr("0"),
              netFunding: assertDecimalStr("0"),
              liquidationPenalty: assertDecimalStr("0"),
              netPnl: assertDecimalStr("0"),
              identityResidual: assertDecimalStr("0"),
            },
            metrics: {
              netPnl: assertDecimalStr("0"),
              netReturnPct: assertDecimalStr("0"),
              cagrPct: assertDecimalStr("0"),
              maxDrawdown: assertDecimalStr("0"),
              maxDrawdownPct: assertDecimalStr("0"),
              maxUnderwaterMs: 0,
              calmarRatio: assertDecimalStr("0"),
              sharpeRatio: assertDecimalStr("0"),
              sortinoRatio: assertDecimalStr("0"),
              profitFactor: assertDecimalStr("0"),
              totalRounds: 0,
              wins: 0,
              losses: 0,
              even: 0,
              winRatePct: assertDecimalStr("0"),
              payoffRatio: assertDecimalStr("0"),
              meanR: assertDecimalStr("0"),
              medianR: assertDecimalStr("0"),
              maxConsecutiveLosses: 0,
              meanMfePct: assertDecimalStr("0"),
              meanMaePct: assertDecimalStr("0"),
              meanHoldingMs: 0,
              costToGrossRatio: assertDecimalStr("0"),
              turnoverNotional: assertDecimalStr("0"),
              buyHoldReturnPct: assertDecimalStr("0"),
              buyHoldPnl: assertDecimalStr("0"),
              outperformancePct: assertDecimalStr("0"),
            },
            trades: [],
            equityCurve: [],
            warnings: [],
          },
        },
      ],
    });

    const res = await sandboxMcp.callTool({
      name: "get_agent_replay_session",
      arguments: { sessionId: created.sessionId },
    });
    expect(res.isError).toBeFalsy();
    const rawText = (res as { content: Array<{ text: string }> }).content[0]!.text;
    const redacted = JSON.parse(rawText) as AgentReplaySessionRecord;

    expect(redacted.request.promptPersona).toBeUndefined();
    expect(redacted.request.strategy.takeProfitTargets).toEqual([
      { rrMultiple: "1.5", ratioPct: "50", label: "TP1" },
      { rrMultiple: "3", ratioPct: "50", label: "TP2" },
    ]);
    expect(redacted.activeRunTraces[0]?.decision.takeProfitTargets).toEqual([
      { price: "105", ratioPct: "60", label: "TP1" },
      { price: "110", ratioPct: "40", label: "TP2" },
    ]);
    expect(redacted.runs[0]?.traces[0]?.decision.takeProfitTargets).toEqual([
      { price: "105", ratioPct: "60", label: "TP1" },
      { price: "110", ratioPct: "40", label: "TP2" },
    ]);
    expect(redacted.activeRunTraces[0]?.triggerReason).toBe(
      "ANON-SAFE signal at [REDACTED_DATE]",
    );
    expect(redacted.activeRunTraces[0]?.decision.rationale).toBe(
      "ANON-SAFE @ 1000 on [REDACTED_DATE] and [REDACTED_DATE] (ABTCZ untouched)",
    );
    expect(redacted.error).toBe("Anonymized agent replay execution failed");
    expect(rawText).not.toContain("promptPersona");
    expect(rawText).not.toContain("extraSecret");
    expect(rawText).not.toContain("2024-01-01");
    expect(rawText).not.toContain("2024-01-02");
    expect(rawText).not.toContain("2024-01-03");
    expect(rawText).not.toMatch(/\bBTC\b/i);

    // Also verify non-hyphenated venue:basequote symbol baseAsset scrubbing (OKX:BTCUSDT)
    vi.spyOn(gateway, "getAgentReplaySession").mockResolvedValueOnce({
      ...created,
      instrumentId: "OKX:BTCUSDT",
      request: {
        ...created.request,
        instrumentId: "OKX:BTCUSDT",
      },
      error: "btc drifted on 2024-05-06",
      activeRunTraces: [],
      runs: [],
    });
    const resNoDash = await sandboxMcp.callTool({
      name: "get_agent_replay_session",
      arguments: { sessionId: created.sessionId },
    });
    const redactedNoDash = JSON.parse(
      (resNoDash as { content: Array<{ text: string }> }).content[0]!.text,
    ) as AgentReplaySessionRecord;
    expect(redactedNoDash.error).toBe("Anonymized agent replay execution failed");
  });

  it("H12: recognizes ACTIVE_UNPROTECTED and PARTIALLY_FILLED_UNPROTECTED in gateway wakeups and notifications", async () => {
    const env = await setupEnv();
    const { core, gateway, getClock, dir } = env;

    // 1. Gateway wakeups for unprotected fills, loss of protection, and reductions on unprotected rounds
    const baseTs = getClock();
    const eventStreamEmitter = core.eventStream as unknown as {
      emit(event: unknown): void;
    };
    eventStreamEmitter.emit({
      type: "execution.round_updated",
      tsUtc: baseTs,
      round: makeRound({ roundId: "r-unprot-1", status: "ACTIVE_UNPROTECTED", currentQty: assertDecimalStr("0.2") }),
    });
    eventStreamEmitter.emit({
      type: "execution.round_updated",
      tsUtc: baseTs + 1_000,
      round: makeRound({ roundId: "r-unprot-2", status: "PARTIALLY_FILLED_UNPROTECTED", currentQty: assertDecimalStr("0.1") }),
    });
    eventStreamEmitter.emit({
      type: "execution.round_updated",
      tsUtc: baseTs + 2_000,
      round: makeRound({ roundId: "r-unprot-3", status: "ACTIVE_PROTECTED", currentQty: assertDecimalStr("0.2") }),
    });
    eventStreamEmitter.emit({
      type: "execution.round_updated",
      tsUtc: baseTs + 3_000,
      round: makeRound({ roundId: "r-unprot-3", status: "ACTIVE_UNPROTECTED", currentQty: assertDecimalStr("0.2") }),
    });
    eventStreamEmitter.emit({
      type: "execution.round_updated",
      tsUtc: baseTs + 4_000,
      round: makeRound({ roundId: "r-unprot-1", status: "ACTIVE_UNPROTECTED", currentQty: assertDecimalStr("0.1") }),
    });

    const wakeups = await gateway.listWakeupEvents(HUMAN_CTX, { limit: 20 });
    const wakeupNotes = wakeups.map((w) => w.note ?? "");
    expect(wakeupNotes.some((n) => n.includes("EXECUTION_ROUND_FILLED_UNPROTECTED") && n.includes("roundId=r-unprot-1"))).toBe(true);
    expect(wakeupNotes.some((n) => n.includes("EXECUTION_ROUND_FILLED_UNPROTECTED") && n.includes("roundId=r-unprot-2"))).toBe(true);
    expect(wakeupNotes.some((n) => n.includes("EXECUTION_ROUND_UNPROTECTED") && n.includes("roundId=r-unprot-3"))).toBe(true);
    expect(wakeupNotes.some((n) => n.includes("EXECUTION_ROUND_REDUCED") && n.includes("roundId=r-unprot-1"))).toBe(true);

    // 2. NotificationHub delivers active unprotected & partially filled notifications distinctly
    const notifDb = new DatabaseSync(path.join(dir, "notif-h12.sqlite"));
    const delivered: Array<{
      readonly title: string;
      readonly message: string;
      readonly severity?: string;
    }> = [];
    const hub = new NotificationHub({
      db: notifDb,
      now: () => baseTs,
      webhookFetch: async (_input, init) => {
        delivered.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response("ok", { status: 200 });
      },
    });
    cleanups.push(() => {
      hub.dispose();
      notifDb.close();
    });

    hub.createReceiver({
      name: "Trading Alerts H12",
      enabled: true,
      targetUrl: "https://hooks.example.test/h12",
      domains: ["trading_alerts"],
      minHealthSeverity: "warn",
    });

    hub.handleCoreEvent({
      type: "execution.round_updated",
      tsUtc: baseTs,
      round: makeRound({ roundId: "r-notif-h12-1", status: "ACTIVE_UNPROTECTED" }),
    });
    hub.handleCoreEvent({
      type: "execution.round_updated",
      tsUtc: baseTs + 100,
      round: makeRound({ roundId: "r-notif-h12-2", status: "PARTIALLY_FILLED_UNPROTECTED" }),
    });
    hub.handleCoreEvent({
      type: "execution.round_updated",
      tsUtc: baseTs + 200,
      round: makeRound({ roundId: "r-notif-h12-3", status: "PARTIALLY_FILLED_PROTECTED" }),
    });

    await new Promise((r) => setTimeout(r, 30));

    expect(delivered).toHaveLength(3);
    expect(delivered[0]).toMatchObject({
      severity: "critical",
      title: expect.stringContaining("Opened (UNPROTECTED)"),
      message: expect.stringContaining("status=ACTIVE_UNPROTECTED"),
    });
    expect(delivered[1]).toMatchObject({
      severity: "critical",
      title: expect.stringContaining("Partially Filled (UNPROTECTED)"),
      message: expect.stringContaining("status=PARTIALLY_FILLED_UNPROTECTED"),
    });
    expect(delivered[2]!.title).toContain("Partially Filled");
    expect(delivered[2]!.title).not.toContain("UNPROTECTED");
    expect(delivered[2]!.severity).toBeUndefined();
    expect(delivered[2]!.message).toContain("status=PARTIALLY_FILLED_PROTECTED");
  });
});
