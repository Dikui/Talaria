import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  NOOP_HEALTH_READER,
  assertDecimalStr,
  type CoreEvent,
  type DataFoundationPort,
  type Instrument,
  type InstrumentCatalog,
} from "@talaria/types";
import { DeterministicCore } from "../src/deterministic-core.js";
import { CoreEventStreamImpl } from "../src/event-stream.js";
import {
  ExecutionEngine,
  createDefaultSubAccountConfig,
} from "../src/execution/index.js";

const tempDirs: string[] = [];
const engines: ExecutionEngine[] = [];

function makeTempDb(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-paper-exec-"));
  tempDirs.push(dir);
  return path.join(dir, "execution_ledger.sqlite");
}

function makeCatalog(): InstrumentCatalog {
  const btc: Instrument = {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    venue: "binance",
    symbol: "BTC/USDT:USDT",
    baseAsset: "BTC",
    quoteAsset: "USDT",
    contractType: "perpetual",
    priceTick: assertDecimalStr("0.1"),
    qtyStep: assertDecimalStr("0.001"),
    priceScale: 1,
    qtyScale: 3,
    minQty: assertDecimalStr("0.001"),
    maxQty: assertDecimalStr("1000"),
    minNotional: assertDecimalStr("5"),
    maxLeverage: 125,
    defaultMakerFeeRate: assertDecimalStr("0.0002"),
    defaultTakerFeeRate: assertDecimalStr("0.0005"),
    liquidationFeeRate: assertDecimalStr("0.005"),
    active: true,
  };
  return {
    get: (id) => (id === btc.instrumentId ? btc : null),
    list: () => [btc],
    findBySymbol: (v, s) => (v === "binance" && s === "BTC/USDT:USDT" ? btc : null),
  };
}

afterEach(() => {
  while (engines.length > 0) {
    engines.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe("ExecutionEngine + PaperExecutionAdapter lifecycle & restart safety", () => {
  it("hydrates open paper orders across restart with zero double-spend or duplicate fills and handles gap stop-loss", async () => {
    const dbPath = makeTempDb();
    let clock = 1_700_000_000_000;
    const stream1 = new CoreEventStreamImpl();
    const events1: CoreEvent[] = [];
    stream1.subscribe((e) => events1.push(e));

    const engine1 = new ExecutionEngine({
      eventStream: stream1,
      ledgerDbPath: dbPath,
      instrumentCatalog: makeCatalog(),
      initialMode: "ANALYSIS_ONLY",
      now: () => clock,
      healthReader: NOOP_HEALTH_READER,
      defaultSubAccount: createDefaultSubAccountConfig("paper-default", clock),
    });
    engines.push(engine1);

    await engine1.setMode("ACTIVE", "human-1", "Start paper session", "HUMAN");
    expect(engine1.mode).toBe("ACTIVE");

    // Limit order at 49800 while market is 50000 stays OPEN
    const verdict = await engine1.evaluateRisk({
      plan: {
        subAccountId: "paper-default",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        direction: "long",
        entryType: "LIMIT",
        entryPrice: assertDecimalStr("49800"),
        stopLossPrice: assertDecimalStr("49000"),
        takeProfitTargets: [{ price: assertDecimalStr("52000"), ratioPct: assertDecimalStr("100") }],
        sizingMode: "r_unit",
        rUnitPct: assertDecimalStr("1"),
        leverage: 10,
        validUntilTs: clock + 600_000,
      },
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    expect(verdict.status).toBe("ALLOW");
    const submitted = await engine1.submitApprovedPlan((verdict as { approvedPlan: unknown }).approvedPlan);
    expect(submitted.order.status).toBe("OPEN");

    // Simulate daemon restart before limit fills
    engine1.close();
    engines.pop();

    const stream2 = new CoreEventStreamImpl();
    const engine2 = new ExecutionEngine({
      eventStream: stream2,
      ledgerDbPath: dbPath,
      instrumentCatalog: makeCatalog(),
      initialMode: "ACTIVE",
      now: () => clock,
      healthReader: NOOP_HEALTH_READER,
    });
    engines.push(engine2);

    // Bar crosses through 49800 -> hydrated limit order fills cleanly once
    clock += 60_000;
    await engine2.processMarketBar(
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        tsEvent: clock - 60_000,
        tsAvailable: clock,
        open: assertDecimalStr("50000"),
        high: assertDecimalStr("50050"),
        low: assertDecimalStr("49700"),
        close: assertDecimalStr("49850"),
        volume: assertDecimalStr("50"),
        isClosed: true,
      },
      clock,
    );

    const activeRounds = await engine2.listRounds({ activeOnly: true });
    expect(activeRounds).toHaveLength(1);
    expect(activeRounds[0]?.status).toBe("ACTIVE_PROTECTED");
    const fills = await engine2.listFills({ roundId: submitted.round.roundId });
    expect(fills).toHaveLength(1);

    // Gap-down bar past stop (open = 48700 < SL 49000) settles at gap open + slippage (not idealized 49000)
    clock += 60_000;
    await engine2.processMarketBar(
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        tsEvent: clock - 60_000,
        tsAvailable: clock,
        open: assertDecimalStr("48700"),
        high: assertDecimalStr("48800"),
        low: assertDecimalStr("48600"),
        close: assertDecimalStr("48650"),
        volume: assertDecimalStr("80"),
        isClosed: true,
      },
      clock,
    );

    const closedRound = (await engine2.listRounds({ subAccountId: "paper-default" }))[0]!;
    expect(closedRound.status).toBe("CLOSED");
    expect(Number(closedRound.realizedPnl)).toBeLessThan(-100);

    const allFills = await engine2.listFills({ roundId: closedRound.roundId });
    expect(allFills).toHaveLength(2);
    expect(Number(allFills[0]!.price)).toBeLessThanOrEqual(48700);
    expect(engine2.ledger.verifyAllTransfersBalanced().globalSum).toBe("0");

    // Critical health anomaly transitions ACTIVE -> LATCHED_STOP (rate_limit)
    await engine2.onCriticalHealthAnomaly({
      anomalyId: "anom-ban",
      fingerprint: "RATE_LIMIT_IP_BANNED|binance|||",
      code: "RATE_LIMIT_IP_BANNED",
      category: "rate_limit",
      severity: "critical",
      status: "active",
      sourceLayer: "data-foundation",
      message: "HTTP 418",
      occurrenceCount: 1,
      firstSeenTs: clock,
      lastSeenTs: clock,
    });
    expect(engine2.mode).toBe("LATCHED_STOP");

    // Explicit reconciliation whitelist codes also latch ACTIVE -> LATCHED_STOP
    for (const code of ["RECONCILIATION_MISMATCH", "RECONCILIATION_FAILED_CLOSED"] as const) {
      await engine2.releaseLatchingStop("trader-1", "HUMAN");
      await engine2.setMode("ACTIVE", "trader-1", "reset", "HUMAN");
      await engine2.onCriticalHealthAnomaly({
        anomalyId: `anom-${code}`,
        fingerprint: `${code}|binance|||`,
        code,
        category: "network",
        severity: "critical",
        status: "active",
        sourceLayer: "core",
        message: code,
        occurrenceCount: 1,
        firstSeenTs: clock,
        lastSeenTs: clock,
      });
      expect(engine2.mode).toBe("LATCHED_STOP");
    }

    // Unlisted critical anomalies in network / rate_limit transition ACTIVE -> REDUCING, not LATCHED_STOP
    for (const sample of [
      { code: "EXCHANGE_GEO_BLOCKED", category: "network" as const },
      { code: "RATE_LIMIT_OTHER", category: "rate_limit" as const },
    ]) {
      await engine2.releaseLatchingStop("trader-1", "HUMAN");
      await engine2.setMode("ACTIVE", "trader-1", "reset", "HUMAN");
      await engine2.onCriticalHealthAnomaly({
        anomalyId: `anom-${sample.code}`,
        fingerprint: `${sample.code}|binance|||`,
        code: sample.code,
        category: sample.category,
        severity: "critical",
        status: "active",
        sourceLayer: "data-foundation",
        message: sample.code,
        occurrenceCount: 1,
        firstSeenTs: clock,
        lastSeenTs: clock,
      });
      expect(engine2.mode).toBe("REDUCING");
    }
  });

  it("enforces EXTERNAL_AGENT autonomous paper interventions and preserves SystemTradingMode across DeterministicCore restarts", async () => {
    const dbPath = makeTempDb();
    let clock = 1_700_000_000_000;
    const stream = new CoreEventStreamImpl();
    const engine = new ExecutionEngine({
      eventStream: stream,
      ledgerDbPath: dbPath,
      instrumentCatalog: makeCatalog(),
      initialMode: "ACTIVE",
      allowLiveTrading: true,
      now: () => clock,
      healthReader: NOOP_HEALTH_READER,
      defaultSubAccount: createDefaultSubAccountConfig("paper-draft", clock),
    });
    engines.push(engine);

    const autoPaper = createDefaultSubAccountConfig("paper-auto", clock, {
      mode: "paper",
      agentAutonomyMode: "PAPER_AUTONOMOUS",
      maxDailyAutonomousTrades: 5,
      maxHourlyAutonomousTrades: 3,
    });
    const liveSub = createDefaultSubAccountConfig("live-1", clock, { mode: "live" });
    await engine.upsertSubAccount(autoPaper);
    await engine.upsertSubAccount(liveSub);

    // Denied on paper-draft & live-1 for EXTERNAL_AGENT
    const draftVerdict = await engine.evaluateRisk({
      plan: {
        subAccountId: "paper-draft",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        direction: "long",
        entryType: "MARKET",
        entryPrice: assertDecimalStr("50000"),
        stopLossPrice: assertDecimalStr("49000"),
        takeProfitTargets: [{ price: assertDecimalStr("53000"), ratioPct: assertDecimalStr("100") }],
        sizingMode: "r_unit",
        rUnitPct: assertDecimalStr("1"),
        leverage: 5,
        validUntilTs: clock + 600_000,
      },
      principal: "EXTERNAL_AGENT",
      marketPrice: assertDecimalStr("50000"),
    });
    expect(draftVerdict.status).toBe("DENY");

    // Allowed on paper-auto for EXTERNAL_AGENT
    const autoVerdict = await engine.evaluateRisk({
      plan: {
        subAccountId: "paper-auto",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        direction: "long",
        entryType: "MARKET",
        entryPrice: assertDecimalStr("50000"),
        stopLossPrice: assertDecimalStr("49000"),
        takeProfitTargets: [{ price: assertDecimalStr("53000"), ratioPct: assertDecimalStr("100") }],
        sizingMode: "r_unit",
        rUnitPct: assertDecimalStr("1"),
        leverage: 5,
        validUntilTs: clock + 600_000,
      },
      principal: "EXTERNAL_AGENT",
      marketPrice: assertDecimalStr("50000"),
    });
    expect(autoVerdict.status).toBe("ALLOW");
    if (autoVerdict.status !== "ALLOW" || !autoVerdict.approvedPlan) {
      throw new Error("Expected autoVerdict ALLOW");
    }
    const opened = await engine.submitApprovedPlan(autoVerdict.approvedPlan);

    // Reject WIDEN_STOP and humanConfirmedRiskIncrease for EXTERNAL_AGENT
    const widenReceipt = await engine.intervene(
      {
        commandId: "cmd-ext-widen",
        subAccountId: "paper-auto",
        roundId: opened.round.roundId,
        kind: "WIDEN_STOP",
        basedOnLedgerSeq: opened.round.ledgerSeq,
        newStopLossPrice: assertDecimalStr("48000"),
        humanConfirmedRiskIncrease: true,
        actorId: "external_agent",
        tsUtc: clock + 1_000,
      },
      { principal: "EXTERNAL_AGENT" },
    );
    expect(widenReceipt.status).toBe("REJECTED");
    expect(widenReceipt.message).toContain("FORBIDDEN_AUTONOMOUS_INTERVENTION");

    const spoofHumanFlag = await engine.intervene(
      {
        commandId: "cmd-ext-spoof",
        subAccountId: "paper-auto",
        roundId: opened.round.roundId,
        kind: "TIGHTEN_STOP",
        basedOnLedgerSeq: opened.round.ledgerSeq,
        newStopLossPrice: assertDecimalStr("49500"),
        humanConfirmedRiskIncrease: true,
        actorId: "external_agent",
        tsUtc: clock + 1_500,
      },
      { principal: "EXTERNAL_AGENT" },
    );
    expect(spoofHumanFlag.status).toBe("REJECTED");

    const crossSub = await engine.intervene(
      {
        commandId: "cmd-ext-cross",
        subAccountId: "paper-draft",
        roundId: opened.round.roundId,
        kind: "TIGHTEN_STOP",
        basedOnLedgerSeq: opened.round.ledgerSeq,
        newStopLossPrice: assertDecimalStr("49500"),
        actorId: "external_agent",
        tsUtc: clock + 1_800,
      },
      { principal: "EXTERNAL_AGENT" },
    );
    expect(crossSub.status).toBe("REJECTED");
    expect(crossSub.message).toContain("ROUND_SUB_ACCOUNT_MISMATCH");

    // Allow TIGHTEN_STOP -> REDUCE_RATIO -> CLOSE_ALL for EXTERNAL_AGENT on paper-auto
    const tightenReceipt = await engine.intervene(
      {
        commandId: "cmd-ext-tighten",
        subAccountId: "paper-auto",
        roundId: opened.round.roundId,
        kind: "TIGHTEN_STOP",
        basedOnLedgerSeq: opened.round.ledgerSeq,
        newStopLossPrice: assertDecimalStr("49500"),
        actorId: "external_agent",
        tsUtc: clock + 2_000,
      },
      { principal: "EXTERNAL_AGENT" },
    );
    expect(tightenReceipt.status).toBe("APPLIED");

    const reduceReceipt = await engine.intervene(
      {
        commandId: "cmd-ext-reduce",
        subAccountId: "paper-auto",
        roundId: opened.round.roundId,
        kind: "REDUCE_RATIO",
        basedOnLedgerSeq: tightenReceipt.ledgerSeq,
        reduceRatioPct: assertDecimalStr("50"),
        actorId: "external_agent",
        tsUtc: clock + 3_000,
      },
      { principal: "EXTERNAL_AGENT" },
    );
    expect(reduceReceipt.status).toBe("APPLIED");

    const closeReceipt = await engine.intervene(
      {
        commandId: "cmd-ext-close",
        subAccountId: "paper-auto",
        roundId: opened.round.roundId,
        kind: "CLOSE_ALL",
        basedOnLedgerSeq: reduceReceipt.ledgerSeq,
        actorId: "external_agent",
        tsUtc: clock + 4_000,
      },
      { principal: "EXTERNAL_AGENT" },
    );
    expect(closeReceipt.status).toBe("APPLIED");
    expect(closeReceipt.round?.status).toBe("CLOSED");

    // Verify HUMAN-opened round on paper-draft cannot be intervened by EXTERNAL_AGENT
    const humanVerdict = await engine.evaluateRisk({
      plan: {
        subAccountId: "paper-draft",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        direction: "long",
        entryType: "MARKET",
        entryPrice: assertDecimalStr("50000"),
        stopLossPrice: assertDecimalStr("49000"),
        takeProfitTargets: [{ price: assertDecimalStr("53000"), ratioPct: assertDecimalStr("100") }],
        sizingMode: "r_unit",
        rUnitPct: assertDecimalStr("1"),
        leverage: 5,
        validUntilTs: clock + 600_000,
      },
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    if (humanVerdict.status !== "ALLOW" || !humanVerdict.approvedPlan) {
      throw new Error("Expected humanVerdict ALLOW");
    }
    const humanRound = await engine.submitApprovedPlan(humanVerdict.approvedPlan);
    const forbiddenOnDraft = await engine.intervene(
      {
        commandId: "cmd-ext-draft",
        subAccountId: "paper-draft",
        roundId: humanRound.round.roundId,
        kind: "CLOSE_ALL",
        basedOnLedgerSeq: humanRound.round.ledgerSeq,
        actorId: "external_agent",
        tsUtc: clock + 5_000,
      },
      { principal: "EXTERNAL_AGENT" },
    );
    expect(forbiddenOnDraft.status).toBe("REJECTED");
    expect(forbiddenOnDraft.message).toContain("PAPER_AUTONOMY_REQUIRED");

    // Verify SystemTradingMode persists ACTIVE and LATCHED_STOP across DeterministicCore restarts
    const coreDir = mkdtempSync(path.join(tmpdir(), "talaria-mode-persist-"));
    tempDirs.push(coreDir);
    const coreDbPath = path.join(coreDir, "core_state.sqlite");
    const stubDf: DataFoundationPort = {
      instruments: makeCatalog(),
      subscribeRealtime: () => ({ async *[Symbol.asyncIterator]() {} }),
      queryPit: async (opts) => ({
        instrument: makeCatalog().get(opts.instrumentId)!,
        timeframe: opts.timeframe,
        cutoffTs: opts.cutoffTs,
        bars: [],
        derivatives: [],
      }),
      freezeEvidenceSnapshot: async (opts, reason) => ({
        snapshotId: "snap-1",
        instrumentId: opts.instrumentId,
        timeframe: opts.timeframe,
        cutoffTs: opts.cutoffTs,
        reason,
        sha256: "a".repeat(64),
        createdTs: clock,
        barCount: 0,
        derivativeCount: 0,
      }),
      getEvidenceSnapshot: async () => null,
    };

    const core1 = new DeterministicCore({
      dataFoundation: stubDf,
      dbPath: coreDbPath,
      includeClassicIndicators: false,
      execution: { enabled: true },
      now: () => clock,
    });
    await core1.executionSeam.setMode?.("ACTIVE", "human-1", "Enable 7x24 paper", "HUMAN");
    expect(core1.executionSeam.mode).toBe("ACTIVE");
    core1.close();

    const core2 = new DeterministicCore({
      dataFoundation: stubDf,
      dbPath: coreDbPath,
      includeClassicIndicators: false,
      execution: { enabled: true },
      now: () => clock + 10_000,
    });
    expect(core2.executionSeam.mode).toBe("ACTIVE");
    await core2.executionSeam.triggerLatchingStop("Emergency stop", "external-agent");
    expect(core2.executionSeam.mode).toBe("LATCHED_STOP");
    core2.close();

    const core3 = new DeterministicCore({
      dataFoundation: stubDf,
      dbPath: coreDbPath,
      includeClassicIndicators: false,
      execution: { enabled: true },
      now: () => clock + 20_000,
    });
    expect(core3.executionSeam.mode).toBe("LATCHED_STOP");
    core3.close();
  });
});
