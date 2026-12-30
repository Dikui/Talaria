import { describe, expect, it } from "vitest";
import {
  NOOP_HEALTH_READER,
  assertDecimalStr,
  type HealthReader,
  type Instrument,
  type InstrumentHealthStatus,
  type PositionRound,
  type SystemHealthSummary,
  type TradePlanPayload,
} from "@talaria/types";
import {
  TwoPhaseLedger,
  createDefaultSubAccountConfig,
  evaluateHealthGate,
  evaluateRiskPipeline,
} from "../src/execution/index.js";

function makeInstrument(): Instrument {
  return {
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
    leverageBrackets: [
      {
        bracket: 1,
        initialLeverage: 125,
        notionalFloor: assertDecimalStr("0"),
        notionalCap: assertDecimalStr("50000"),
        maintMarginRatio: assertDecimalStr("0.004"),
        cum: assertDecimalStr("0"),
      },
    ],
    defaultMakerFeeRate: assertDecimalStr("0.0002"),
    defaultTakerFeeRate: assertDecimalStr("0.0005"),
    liquidationFeeRate: assertDecimalStr("0.005"),
    active: true,
  };
}

function makeBasePlan(overrides: Partial<TradePlanPayload> = {}): TradePlanPayload {
  return {
    subAccountId: "paper-default",
    instrumentId: "BINANCE:BTC-USDT-PERP",
    direction: "long",
    entryType: "LIMIT",
    entryPrice: assertDecimalStr("50000"),
    stopLossPrice: assertDecimalStr("49000"),
    takeProfitTargets: [{ price: assertDecimalStr("52500"), ratioPct: assertDecimalStr("100") }],
    sizingMode: "r_unit",
    rUnitPct: assertDecimalStr("1"),
    leverage: 10,
    validUntilTs: 1_700_000_600_000,
    ...overrides,
  };
}

describe("7-Step Deterministic Risk Guard", () => {
  it("allows valid plan, creates atomic pending reserve, and never increases manual size", () => {
    const ledger = new TwoPhaseLedger();
    const inst = makeInstrument();
    const sub = createDefaultSubAccountConfig("paper-default", 1_700_000_000_000);
    ledger.ensureSubAccount(sub);

    const verdict = evaluateRiskPipeline({
      plan: makeBasePlan(),
      instrument: inst,
      subAccount: sub,
      systemMode: "ACTIVE",
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
      nowTs: 1_700_000_000_000,
      ledger,
      healthReader: NOOP_HEALTH_READER,
    });

    expect(verdict.status).toBe("ALLOW");
    expect(verdict.steps).toHaveLength(7);
    expect(verdict.approvedPlan).toBeDefined();
    expect(ledger.getTransfer(verdict.approvedPlan!.pendingTransferId)?.status).toBe("pending");

    // Manual fixed_qty exceeding maxSingleRPct (2%) gets resized DOWN (never up)
    const resized = evaluateRiskPipeline({
      plan: makeBasePlan({
        sizingMode: "fixed_qty",
        fixedQty: assertDecimalStr("0.5"), // 0.5 * 1000 = 500$ (> 200$ 2% limit)
      }),
      instrument: inst,
      subAccount: sub,
      systemMode: "ACTIVE",
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
      nowTs: 1_700_000_000_000,
      ledger,
      healthReader: NOOP_HEALTH_READER,
    });

    expect(resized.status).toBe("RESIZE");
    expect(Number(resized.approvedQty)).toBeLessThan(0.5);
  });

  it("enforces single round direction invariant, hard no-add-to-loser block, and positive pyramid decreasing size", () => {
    const ledger = new TwoPhaseLedger();
    const inst = makeInstrument();
    const sub = createDefaultSubAccountConfig("paper-default", 1_700_000_000_000);
    ledger.ensureSubAccount(sub);

    const activeRound: PositionRound = {
      roundId: "round-open-1",
      subAccountId: "paper-default",
      instrumentId: inst.instrumentId,
      direction: "long",
      mode: "paper",
      marginMode: "isolated",
      status: "ACTIVE_PROTECTED",
      source: "HUMAN",
      entryAvgPrice: assertDecimalStr("50000"),
      plannedEntryPrice: assertDecimalStr("50000"),
      currentQty: assertDecimalStr("0.09"),
      peakQty: assertDecimalStr("0.09"),
      lastEntrySliceQty: assertDecimalStr("0.09"),
      addOnCount: 0,
      stopLossPrice: assertDecimalStr("49000"),
      initialStopLossPrice: assertDecimalStr("49000"),
      takeProfitTargets: [],
      openedTs: 1_700_000_000_000,
      firstFillTs: 1_700_000_000_000,
      leverage: 10,
      lockedMargin: assertDecimalStr("450"),
      plannedRiskAmount: assertDecimalStr("90"),
      initialRiskAmount: assertDecimalStr("90"),
      realizedPnl: assertDecimalStr("0"),
      unrealizedPnl: assertDecimalStr("0"),
      totalFees: assertDecimalStr("1"),
      netFunding: assertDecimalStr("0"),
      liquidationPenalty: assertDecimalStr("0"),
      slippageCost: assertDecimalStr("0"),
      latencyDriftCost: assertDecimalStr("0"),
      interventionCount: 0,
      complianceStatus: "COMPLIANT",
      ledgerSeq: 1,
    };
    ledger.saveRound(activeRound, 1_700_000_000_000);

    // Opposite direction blocked
    const opp = evaluateRiskPipeline({
      plan: makeBasePlan({
        direction: "short",
        entryPrice: assertDecimalStr("49500"),
        stopLossPrice: assertDecimalStr("50500"),
        takeProfitTargets: [{ price: assertDecimalStr("47000"), ratioPct: assertDecimalStr("100") }],
      }),
      instrument: inst,
      subAccount: sub,
      systemMode: "ACTIVE",
      principal: "HUMAN",
      marketPrice: assertDecimalStr("49500"),
      nowTs: 1_700_000_001_000,
      ledger,
      healthReader: NOOP_HEALTH_READER,
    });
    expect(opp.status).toBe("DENY");
    expect(opp.code).toBe("OPPOSITE_POSITION_OPEN");

    // Add-on while in floating loss (markPrice = 49500 < 50000 and SL < entry) blocked
    const addLoser = evaluateRiskPipeline({
      plan: makeBasePlan({
        isAddOn: true,
        entryPrice: assertDecimalStr("49500"),
        stopLossPrice: assertDecimalStr("48500"),
        sizingMode: "fixed_qty",
        fixedQty: assertDecimalStr("0.04"),
      }),
      instrument: inst,
      subAccount: sub,
      systemMode: "ACTIVE",
      principal: "HUMAN",
      marketPrice: assertDecimalStr("49500"),
      markPrice: assertDecimalStr("49500"),
      nowTs: 1_700_000_002_000,
      ledger,
      healthReader: NOOP_HEALTH_READER,
    });
    expect(addLoser.status).toBe("DENY");
    expect(addLoser.code).toBe("NO_ADD_TO_LOSING_POSITION");

    // Add-on while in profit, but qty >= previous slice (0.09 >= 0.09) blocked
    const nonDecreasing = evaluateRiskPipeline({
      plan: makeBasePlan({
        isAddOn: true,
        entryPrice: assertDecimalStr("51000"),
        stopLossPrice: assertDecimalStr("50000"),
        takeProfitTargets: [{ price: assertDecimalStr("54000"), ratioPct: assertDecimalStr("100") }],
        sizingMode: "fixed_qty",
        fixedQty: assertDecimalStr("0.09"),
      }),
      instrument: inst,
      subAccount: sub,
      systemMode: "ACTIVE",
      principal: "HUMAN",
      marketPrice: assertDecimalStr("51000"),
      markPrice: assertDecimalStr("51000"),
      nowTs: 1_700_000_003_000,
      ledger,
      healthReader: NOOP_HEALTH_READER,
    });
    expect(nonDecreasing.status).toBe("DENY");
    expect(nonDecreasing.code).toBe("PYRAMID_NOT_DECREASING");

    // At the shared 49000 stop, 54000 yields only 1.5R BEFORE fees.
    const pyramid = (target: string) => evaluateRiskPipeline({
      plan: makeBasePlan({
        isAddOn: true,
        entryPrice: assertDecimalStr("51000"),
        stopLossPrice: assertDecimalStr("50000"),
        takeProfitTargets: [{ price: assertDecimalStr(target), ratioPct: assertDecimalStr("100") }],
        sizingMode: "fixed_qty",
        fixedQty: assertDecimalStr("0.04"),
      }),
      instrument: inst,
      subAccount: sub,
      systemMode: "ACTIVE",
      principal: "HUMAN",
      marketPrice: assertDecimalStr("51000"),
      markPrice: assertDecimalStr("51000"),
      nowTs: 1_700_000_004_000,
      ledger,
      healthReader: NOOP_HEALTH_READER,
    });
    expect(pyramid("54000").code).toBe("INSUFFICIENT_NET_RR");
    const validPyramid = pyramid("55000");
    expect(validPyramid.approvedPlan?.stopLossPrice).toBe("49000");
    expect(validPyramid.status).toBe("ALLOW");
  });

  it("blocks liquidation-before-stop, insufficient net R:R, unhealthy instrument, and unauthorized live SCRIPT", () => {
    const ledger = new TwoPhaseLedger();
    const inst = makeInstrument();
    const liveSub = createDefaultSubAccountConfig("live-1", 1_700_000_000_000, {
      mode: "live",
      maxLeverage: 100,
    });
    ledger.ensureSubAccount(liveSub);

    // 1. Live SCRIPT without strategy authorization denied
    const unauthScript = evaluateRiskPipeline({
      plan: makeBasePlan({
        subAccountId: "live-1",
        source: "SCRIPT",
        strategyId: "strat-1",
        strategyVersionHash: "hash-v1",
      }),
      instrument: inst,
      subAccount: liveSub,
      systemMode: "ACTIVE",
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
      nowTs: 1_700_000_000_000,
      ledger,
      healthReader: NOOP_HEALTH_READER,
    });
    expect(unauthScript.status).toBe("DENY");
    expect(unauthScript.code).toBe("SCRIPT_LIVE_NOT_AUTHORIZED");

    // Authorize strat-1@hash-v1, then hash mismatch (hash-v2) still denied
    ledger.upsertScriptAuthorization({
      authId: "auth-1",
      subAccountId: "live-1",
      strategyId: "strat-1",
      strategyVersionHash: "hash-v1",
      maxSingleRPct: assertDecimalStr("2"),
      maxNotional: assertDecimalStr("10000"),
      maxDailyTrades: 5,
      enabled: true,
      authorizedBy: "human-1",
      authorizedTs: 1_700_000_000_000,
    });
    const staleHashScript = evaluateRiskPipeline({
      plan: makeBasePlan({
        subAccountId: "live-1",
        source: "SCRIPT",
        strategyId: "strat-1",
        strategyVersionHash: "hash-v2",
      }),
      instrument: inst,
      subAccount: liveSub,
      systemMode: "ACTIVE",
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
      nowTs: 1_700_000_000_000,
      ledger,
      healthReader: NOOP_HEALTH_READER,
    });
    expect(staleHashScript.status).toBe("DENY");
    expect(staleHashScript.code).toBe("SCRIPT_LIVE_NOT_AUTHORIZED");

    // 2. Liquidation triggers before wide SL at 100x leverage
    const liqFail = evaluateRiskPipeline({
      plan: makeBasePlan({
        subAccountId: "live-1",
        leverage: 100,
        stopLossPrice: assertDecimalStr("49000"), // 2% away vs 100x liq ~0.5% away
      }),
      instrument: inst,
      subAccount: liveSub,
      systemMode: "ACTIVE",
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
      nowTs: 1_700_000_000_000,
      ledger,
      healthReader: NOOP_HEALTH_READER,
    });
    expect(liqFail.status).toBe("DENY");
    expect(liqFail.code).toBe("LIQUIDATION_BEFORE_STOP_LOSS");

    // 2b. Same plan with leverage omitted -> auto leverage passes the liquidation gate
    const autoLev = evaluateRiskPipeline({
      plan: makeBasePlan({
        subAccountId: "live-1",
        leverage: undefined,
        stopLossPrice: assertDecimalStr("49000"),
      }),
      instrument: inst,
      subAccount: liveSub,
      systemMode: "ACTIVE",
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
      nowTs: 1_700_000_000_000,
      ledger,
      healthReader: NOOP_HEALTH_READER,
    });
    expect(autoLev.status).not.toBe("DENY");
    expect(autoLev.sizing?.leverageMode).toBe("auto");
    expect(autoLev.approvedPlan?.leverage).toBe(25);
    if (autoLev.approvedPlan) {
      ledger.voidPendingReserve(autoLev.approvedPlan.pendingTransferId, 1_700_000_000_000);
    }

    // 3. Insufficient net R:R
    const poorRR = evaluateRiskPipeline({
      plan: makeBasePlan({
        subAccountId: "live-1",
        leverage: 10,
        stopLossPrice: assertDecimalStr("49000"),
        takeProfitTargets: [{ price: assertDecimalStr("50500"), ratioPct: assertDecimalStr("100") }],
      }),
      instrument: inst,
      subAccount: liveSub,
      systemMode: "ACTIVE",
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
      nowTs: 1_700_000_000_000,
      ledger,
      healthReader: NOOP_HEALTH_READER,
    });
    expect(poorRR.status).toBe("DENY");
    expect(poorRR.code).toBe("INSUFFICIENT_NET_RR");

    // 4. Unhealthy instrument blocked
    const badHealth: HealthReader = {
      ...NOOP_HEALTH_READER,
      getInstrumentHealth: (instrumentId) => ({
        instrumentId,
        status: "unhealthy",
        pauseAlerts: true,
        degradedNotice: "STREAM_STALE",
        activeAnomalyCount: 1,
        activeAnomalies: [],
      }),
    };
    const healthDeny = evaluateRiskPipeline({
      plan: makeBasePlan({ subAccountId: "live-1" }),
      instrument: inst,
      subAccount: liveSub,
      systemMode: "ACTIVE",
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
      nowTs: 1_700_000_000_000,
      ledger,
      healthReader: badHealth,
    });
    expect(healthDeny.status).toBe("DENY");
    expect(healthDeny.code).toBe("INSTRUMENT_HEALTH_UNSAFE");
  });

  it("enforces PAPER_AUTONOMOUS paper-only isolation, allowlist, and hourly/daily caps for EXTERNAL_AGENT", () => {
    const ledger = new TwoPhaseLedger();
    const btc = makeInstrument();
    const eth: Instrument = {
      ...btc,
      instrumentId: "BINANCE:ETH-USDT-PERP",
      symbol: "ETH/USDT:USDT",
      baseAsset: "ETH",
    };

    const draftPaper = createDefaultSubAccountConfig("paper-draft", 1_700_000_000_000, {
      mode: "paper",
    });
    const liveSub = createDefaultSubAccountConfig("live-1", 1_700_000_000_000, {
      mode: "live",
    });
    const autoPaper = createDefaultSubAccountConfig("paper-agent-lab", 1_700_000_000_000, {
      mode: "paper",
      agentAutonomyMode: "PAPER_AUTONOMOUS",
      maxDailyAutonomousTrades: 5,
      maxHourlyAutonomousTrades: 2,
      autonomousAllowedInstruments: ["BINANCE:BTC-USDT-PERP"],
    });
    ledger.ensureSubAccount(draftPaper);
    ledger.ensureSubAccount(liveSub);
    ledger.ensureSubAccount(autoPaper);

    // 1. Denied on DRAFT_ONLY paper and live
    const denyDraft = evaluateRiskPipeline({
      plan: makeBasePlan({ subAccountId: "paper-draft" }),
      instrument: btc,
      subAccount: draftPaper,
      systemMode: "ACTIVE",
      principal: "EXTERNAL_AGENT",
      marketPrice: assertDecimalStr("50000"),
      nowTs: 1_700_000_000_000,
      ledger,
      healthReader: NOOP_HEALTH_READER,
    });
    expect(denyDraft.status).toBe("DENY");
    expect(denyDraft.code).toBe("EXTERNAL_AGENT_CANNOT_EXECUTE");

    const denyLive = evaluateRiskPipeline({
      plan: makeBasePlan({ subAccountId: "live-1" }),
      instrument: btc,
      subAccount: liveSub,
      systemMode: "ACTIVE",
      principal: "EXTERNAL_AGENT",
      marketPrice: assertDecimalStr("50000"),
      nowTs: 1_700_000_000_000,
      ledger,
      healthReader: NOOP_HEALTH_READER,
    });
    expect(denyLive.status).toBe("DENY");
    expect(denyLive.code).toBe("EXTERNAL_AGENT_CANNOT_EXECUTE");

    // 2. Denied if instrument not in autonomousAllowedInstruments
    const denyInstrument = evaluateRiskPipeline({
      plan: makeBasePlan({
        subAccountId: "paper-agent-lab",
        instrumentId: "BINANCE:ETH-USDT-PERP",
        entryPrice: assertDecimalStr("3000"),
        stopLossPrice: assertDecimalStr("2900"),
        takeProfitTargets: [{ price: assertDecimalStr("3300"), ratioPct: assertDecimalStr("100") }],
      }),
      instrument: eth,
      subAccount: autoPaper,
      systemMode: "ACTIVE",
      principal: "EXTERNAL_AGENT",
      marketPrice: assertDecimalStr("3000"),
      nowTs: 1_700_000_000_000,
      ledger,
      healthReader: NOOP_HEALTH_READER,
    });
    expect(denyInstrument.status).toBe("DENY");
    expect(denyInstrument.code).toBe("AUTONOMOUS_INSTRUMENT_NOT_ALLOWED");

    // 3. Denied at hourly and daily trade caps
    const denyHourly = evaluateRiskPipeline({
      plan: makeBasePlan({ subAccountId: "paper-agent-lab" }),
      instrument: btc,
      subAccount: autoPaper,
      systemMode: "ACTIVE",
      principal: "EXTERNAL_AGENT",
      marketPrice: assertDecimalStr("50000"),
      nowTs: 1_700_000_000_000,
      ledger,
      healthReader: NOOP_HEALTH_READER,
      hourlyAutonomousTradesCount: 2,
      dailyAutonomousTradesCount: 2,
    });
    expect(denyHourly.status).toBe("DENY");
    expect(denyHourly.code).toBe("AUTONOMOUS_HOURLY_TRADE_LIMIT");

    const denyDaily = evaluateRiskPipeline({
      plan: makeBasePlan({ subAccountId: "paper-agent-lab" }),
      instrument: btc,
      subAccount: autoPaper,
      systemMode: "ACTIVE",
      principal: "EXTERNAL_AGENT",
      marketPrice: assertDecimalStr("50000"),
      nowTs: 1_700_000_000_000,
      ledger,
      healthReader: NOOP_HEALTH_READER,
      hourlyAutonomousTradesCount: 0,
      dailyAutonomousTradesCount: 5,
    });
    expect(denyDaily.status).toBe("DENY");
    expect(denyDaily.code).toBe("AUTONOMOUS_DAILY_TRADE_LIMIT");

    // 4. Allowed on PAPER_AUTONOMOUS paper within caps & allowlist
    const allowAuto = evaluateRiskPipeline({
      plan: makeBasePlan({ subAccountId: "paper-agent-lab", source: "AI" }),
      instrument: btc,
      subAccount: autoPaper,
      systemMode: "ACTIVE",
      principal: "EXTERNAL_AGENT",
      marketPrice: assertDecimalStr("50000"),
      nowTs: 1_700_000_000_000,
      ledger,
      healthReader: NOOP_HEALTH_READER,
      hourlyAutonomousTradesCount: 1,
      dailyAutonomousTradesCount: 4,
    });
    expect(allowAuto.status).toBe("ALLOW");
    expect(allowAuto.approvedPlan?.principal).toBe("EXTERNAL_AGENT");
  });

  it("blocks EXTERNAL_AGENT on degraded/unhealthy system or instrument health while preserving HUMAN mild-degraded tolerance", () => {
    const ledger = new TwoPhaseLedger();
    const btc = makeInstrument();
    const autoPaper = createDefaultSubAccountConfig("paper-agent-lab", 1_700_000_000_000, {
      mode: "paper",
      agentAutonomyMode: "PAPER_AUTONOMOUS",
      maxDailyAutonomousTrades: 10,
      maxHourlyAutonomousTrades: 5,
    });
    const humanPaper = createDefaultSubAccountConfig("paper-human", 1_700_000_000_000, {
      mode: "paper",
    });
    ledger.ensureSubAccount(autoPaper);
    ledger.ensureSubAccount(humanPaper);

    const makeSummary = (overrides: Partial<SystemHealthSummary> = {}): SystemHealthSummary => ({
      ...NOOP_HEALTH_READER.getSummary(),
      ...overrides,
    });
    const makeInstHealth = (
      overrides: Partial<InstrumentHealthStatus> = {},
    ): InstrumentHealthStatus => ({
      ...NOOP_HEALTH_READER.getInstrumentHealth(btc.instrumentId),
      ...overrides,
    });

    let currentSummary = makeSummary();
    let currentInstHealth = makeInstHealth();
    const dynamicHealth: HealthReader = {
      ...NOOP_HEALTH_READER,
      getSummary: () => currentSummary,
      getInstrumentHealth: (instrumentId) => ({ ...currentInstHealth, instrumentId }),
    };

    // 1. Direct evaluateHealthGate checks
    currentInstHealth = makeInstHealth({
      status: "degraded",
      pauseAlerts: false,
      degradedNotice: "[WARN] NET_WS_RECONNECT: reconnecting",
      activeAnomalyCount: 1,
    });
    expect(
      evaluateHealthGate({
        instrumentId: btc.instrumentId,
        healthReader: dynamicHealth,
        blockOnDegradedHealth: false,
      }).allowed,
    ).toBe(true);
    const strictInstDegraded = evaluateHealthGate({
      instrumentId: btc.instrumentId,
      healthReader: dynamicHealth,
      blockOnDegradedHealth: true,
    });
    expect(strictInstDegraded.allowed).toBe(false);
    expect(strictInstDegraded.code).toBe("HEALTH_DEGRADED_ENTRY_BLOCKED");

    // Non-empty degradedNotice even with status="healthy" is blocked when blockOnDegradedHealth=true
    currentInstHealth = makeInstHealth({
      status: "healthy",
      degradedNotice: "Residual degradation notice",
    });
    expect(
      evaluateHealthGate({
        instrumentId: btc.instrumentId,
        healthReader: dynamicHealth,
        blockOnDegradedHealth: true,
      }).code,
    ).toBe("HEALTH_DEGRADED_ENTRY_BLOCKED");

    // Global system degraded (e.g. another venue/component) blocks blockOnDegradedHealth=true
    currentInstHealth = makeInstHealth();
    currentSummary = makeSummary({
      status: "degraded",
      counts: {
        ...NOOP_HEALTH_READER.getSummary().counts,
        activeTotal: 1,
        bySeverity: { info: 0, warn: 1, error: 0, critical: 0 },
        byCategory: {
          ...NOOP_HEALTH_READER.getSummary().counts.byCategory,
          rate_limit: 1,
        },
      },
      summaryNotice: "[WARN] RATE_LIMIT_APPROACHING: okx weight 85%",
    });
    expect(
      evaluateHealthGate({
        instrumentId: btc.instrumentId,
        healthReader: dynamicHealth,
        blockOnDegradedHealth: true,
      }).code,
    ).toBe("HEALTH_DEGRADED_ENTRY_BLOCKED");

    // ComponentHealthCheck warn also blocks blockOnDegradedHealth=true
    currentSummary = makeSummary({
      checks: [
        {
          componentId: "stream:BINANCE:BTC-USDT-PERP:1m",
          sourceLayer: "data-foundation",
          status: "warn",
          checkedTs: 1_700_000_000_000,
          message: "Backfilling gap",
        },
      ],
    });
    expect(
      evaluateHealthGate({
        instrumentId: btc.instrumentId,
        healthReader: dynamicHealth,
        blockOnDegradedHealth: true,
      }).code,
    ).toBe("HEALTH_DEGRADED_ENTRY_BLOCKED");

    // 2. HUMAN in mild degraded stays ALLOWED; EXTERNAL_AGENT is DENIED (new entry & add-on)
    currentInstHealth = makeInstHealth({
      status: "degraded",
      pauseAlerts: false,
      degradedNotice: "[WARN] RATE_LIMIT_APPROACHING: weight 85%",
      activeAnomalyCount: 1,
    });
    currentSummary = makeSummary({
      status: "degraded",
      summaryNotice: "[WARN] RATE_LIMIT_APPROACHING: weight 85%",
    });

    const humanMildDegraded = evaluateRiskPipeline({
      plan: makeBasePlan({ subAccountId: "paper-human" }),
      instrument: btc,
      subAccount: humanPaper,
      systemMode: "ACTIVE",
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
      nowTs: 1_700_000_000_000,
      ledger,
      healthReader: dynamicHealth,
    });
    expect(humanMildDegraded.status).toBe("ALLOW");

    const agentDegradedEntry = evaluateRiskPipeline({
      plan: makeBasePlan({ subAccountId: "paper-agent-lab", source: "AI" }),
      instrument: btc,
      subAccount: autoPaper,
      systemMode: "ACTIVE",
      principal: "EXTERNAL_AGENT",
      marketPrice: assertDecimalStr("50000"),
      nowTs: 1_700_000_000_000,
      ledger,
      healthReader: dynamicHealth,
    });
    expect(agentDegradedEntry.status).toBe("DENY");
    expect(agentDegradedEntry.code).toBe("HEALTH_DEGRADED_ENTRY_BLOCKED");

    // Seed an active profitable round and verify EXTERNAL_AGENT add-on is also blocked on degraded
    ledger.saveRound(
      {
        roundId: "round-profit-1",
        subAccountId: "paper-agent-lab",
        instrumentId: btc.instrumentId,
        direction: "long",
        mode: "paper",
        marginMode: "isolated",
        status: "ACTIVE_PROTECTED",
        source: "AI",
        entryAvgPrice: assertDecimalStr("50000"),
        plannedEntryPrice: assertDecimalStr("50000"),
        currentQty: assertDecimalStr("0.08"),
        peakQty: assertDecimalStr("0.08"),
        lastEntrySliceQty: assertDecimalStr("0.08"),
        addOnCount: 0,
        stopLossPrice: assertDecimalStr("49000"),
        initialStopLossPrice: assertDecimalStr("49000"),
        takeProfitTargets: [],
        openedTs: 1_700_000_000_000,
        firstFillTs: 1_700_000_000_000,
        leverage: 10,
        lockedMargin: assertDecimalStr("400"),
        plannedRiskAmount: assertDecimalStr("80"),
        initialRiskAmount: assertDecimalStr("80"),
        realizedPnl: assertDecimalStr("0"),
        unrealizedPnl: assertDecimalStr("80"),
        totalFees: assertDecimalStr("1"),
        netFunding: assertDecimalStr("0"),
        liquidationPenalty: assertDecimalStr("0"),
        slippageCost: assertDecimalStr("0"),
        latencyDriftCost: assertDecimalStr("0"),
        interventionCount: 0,
        complianceStatus: "COMPLIANT",
        ledgerSeq: 1,
      },
      1_700_000_000_000,
    );

    const agentDegradedAddOn = evaluateRiskPipeline({
      plan: makeBasePlan({
        subAccountId: "paper-agent-lab",
        source: "AI",
        isAddOn: true,
        entryPrice: assertDecimalStr("51000"),
        stopLossPrice: assertDecimalStr("50000"),
        takeProfitTargets: [{ price: assertDecimalStr("55000"), ratioPct: assertDecimalStr("100") }],
        sizingMode: "fixed_qty",
        fixedQty: assertDecimalStr("0.03"),
      }),
      instrument: btc,
      subAccount: autoPaper,
      systemMode: "ACTIVE",
      principal: "EXTERNAL_AGENT",
      marketPrice: assertDecimalStr("51000"),
      markPrice: assertDecimalStr("51000"),
      nowTs: 1_700_000_001_000,
      ledger,
      healthReader: dynamicHealth,
    });
    expect(agentDegradedAddOn.status).toBe("DENY");
    expect(agentDegradedAddOn.code).toBe("HEALTH_DEGRADED_ENTRY_BLOCKED");

    // 3. Unhealthy / pauseAlerts blocks both HUMAN and EXTERNAL_AGENT with INSTRUMENT_HEALTH_UNSAFE
    currentInstHealth = makeInstHealth({
      status: "unhealthy",
      pauseAlerts: true,
      degradedNotice: "[ERROR] STREAM_STALE",
      activeAnomalyCount: 1,
    });
    currentSummary = makeSummary({
      status: "unhealthy",
      summaryNotice: "[ERROR] STREAM_STALE",
    });
    const agentUnhealthy = evaluateRiskPipeline({
      plan: makeBasePlan({
        subAccountId: "paper-agent-lab",
        source: "AI",
        isAddOn: true,
        entryPrice: assertDecimalStr("51000"),
        stopLossPrice: assertDecimalStr("50000"),
        takeProfitTargets: [{ price: assertDecimalStr("55000"), ratioPct: assertDecimalStr("100") }],
        sizingMode: "fixed_qty",
        fixedQty: assertDecimalStr("0.03"),
      }),
      instrument: btc,
      subAccount: autoPaper,
      systemMode: "ACTIVE",
      principal: "EXTERNAL_AGENT",
      marketPrice: assertDecimalStr("51000"),
      markPrice: assertDecimalStr("51000"),
      nowTs: 1_700_000_002_000,
      ledger,
      healthReader: dynamicHealth,
    });
    expect(agentUnhealthy.status).toBe("DENY");
    expect(agentUnhealthy.code).toBe("INSTRUMENT_HEALTH_UNSAFE");

    // 4. Recovered to healthy -> EXTERNAL_AGENT entry/add-on allowed again
    currentInstHealth = makeInstHealth();
    currentSummary = makeSummary();
    const agentRecovered = evaluateRiskPipeline({
      plan: makeBasePlan({
        subAccountId: "paper-agent-lab",
        source: "AI",
        isAddOn: true,
        entryPrice: assertDecimalStr("51000"),
        stopLossPrice: assertDecimalStr("50000"),
        takeProfitTargets: [{ price: assertDecimalStr("55000"), ratioPct: assertDecimalStr("100") }],
        sizingMode: "fixed_qty",
        fixedQty: assertDecimalStr("0.03"),
      }),
      instrument: btc,
      subAccount: autoPaper,
      systemMode: "ACTIVE",
      principal: "EXTERNAL_AGENT",
      marketPrice: assertDecimalStr("51000"),
      markPrice: assertDecimalStr("51000"),
      nowTs: 1_700_000_003_000,
      ledger,
      healthReader: dynamicHealth,
    });
    expect(agentRecovered.status).toBe("ALLOW");
  });

  it("allows EXTERNAL_AGENT when only advisory warn checks and low-weight canary anomalies exist", () => {
    const btc = makeInstrument();
    const advisoryAnomaly = {
      anomalyId: "anom-canary-1",
      fingerprint: "RATE_LIMIT_APPROACHING|binance||binance:fapi|",
      code: "RATE_LIMIT_APPROACHING",
      category: "rate_limit" as const,
      severity: "warn" as const,
      status: "active" as const,
      sourceLayer: "data-foundation" as const,
      message: "Unexpected external weight (12%)",
      venue: "binance",
      streamKey: "binance:fapi",
      occurrenceCount: 1,
      firstSeenTs: 1_700_000_000_000,
      lastSeenTs: 1_700_000_000_000,
      metadata: { advisory: true, suspectedNonExclusive: true } as Record<string, unknown>,
    };
    const nonAdvisoryAnomaly = {
      ...advisoryAnomaly,
      anomalyId: "anom-hw-1",
      message: "Weight at 65%",
      metadata: { advisory: false, usedPct: 65 } as Record<string, unknown>,
    };

    let activeAnomalies = [advisoryAnomaly];
    let checks: SystemHealthSummary["checks"] = [
      {
        componentId: "feed:binance:deriv_poll:BINANCE:BTC-USDT-PERP",
        sourceLayer: "data-foundation" as const,
        status: "warn" as const,
        checkedTs: 1_700_000_000_000,
        message: "Auxiliary OI poll failed",
        details: { advisory: true, auxiliaryDerivativePoll: true },
      },
      {
        componentId: "feed:binance:fapi:weight",
        sourceLayer: "data-foundation" as const,
        status: "warn" as const,
        checkedTs: 1_700_000_000_000,
        message: "Weight 300/2400 (12%)",
        details: { advisory: true, suspectedNonExclusive: true },
      },
    ];

    const healthReader: HealthReader = {
      ...NOOP_HEALTH_READER,
      listAnomalies: () => activeAnomalies,
      getSummary: () => ({
        ...NOOP_HEALTH_READER.getSummary(),
        status: "healthy",
        counts: {
          ...NOOP_HEALTH_READER.getSummary().counts,
          activeTotal: activeAnomalies.length,
          bySeverity: { info: 0, warn: activeAnomalies.length, error: 0, critical: 0 },
          byCategory: {
            ...NOOP_HEALTH_READER.getSummary().counts.byCategory,
            rate_limit: activeAnomalies.length,
          },
        },
        checks,
        summaryNotice: null,
      }),
      getInstrumentHealth: (instrumentId) => ({
        ...NOOP_HEALTH_READER.getInstrumentHealth(instrumentId),
        instrumentId,
        status: "healthy",
        degradedNotice: null,
        activeAnomalyCount: activeAnomalies.length,
        activeAnomalies,
      }),
    };

    expect(
      evaluateHealthGate({
        instrumentId: btc.instrumentId,
        healthReader,
        blockOnDegradedHealth: true,
      }).allowed,
    ).toBe(true);

    // Non-advisory warn check blocks immediately
    checks = [
      {
        ...checks[0]!,
        componentId: "stream:BINANCE:BTC-USDT-PERP:1m",
        details: { advisory: false },
      },
    ];
    const blockedByCheck = evaluateHealthGate({
      instrumentId: btc.instrumentId,
      healthReader,
      blockOnDegradedHealth: true,
    });
    expect(blockedByCheck.allowed).toBe(false);
    expect(blockedByCheck.code).toBe("HEALTH_DEGRADED_ENTRY_BLOCKED");

    // Non-advisory high-watermark anomaly blocks immediately even when checks are clean
    checks = [];
    activeAnomalies = [nonAdvisoryAnomaly];
    const blockedByAnomaly = evaluateHealthGate({
      instrumentId: btc.instrumentId,
      healthReader,
      blockOnDegradedHealth: true,
    });
    expect(blockedByAnomaly.allowed).toBe(false);
    expect(blockedByAnomaly.code).toBe("HEALTH_DEGRADED_ENTRY_BLOCKED");
  });

  it("isolates per-instrument stream faults and exempts non-key BACKFILLING checks", () => {
    const btc = { ...makeInstrument(), instrumentId: "BINANCE:BTC-USDT-PERP" };
    const eth = { ...makeInstrument(), instrumentId: "BINANCE:ETH-USDT-PERP", symbol: "ETH/USDT:USDT", baseAsset: "ETH" };
    const nowTs = 1_700_000_000_000;

    let checks: SystemHealthSummary["checks"] = [
      {
        componentId: "stream:BINANCE:BTC-USDT-PERP:30m",
        sourceLayer: "data-foundation",
        status: "warn",
        checkedTs: nowTs,
        venue: "binance",
        instrumentId: btc.instrumentId,
        streamKey: "BINANCE:BTC-USDT-PERP:30m",
        message: "Backfilling 30m history",
        details: { kind: "bars", mode: "BACKFILLING", timeframe: "30m" },
      },
    ];
    let activeAnomalies: ReturnType<HealthReader["listAnomalies"]> = [];

    const healthReader: HealthReader = {
      ...NOOP_HEALTH_READER,
      listAnomalies: () => activeAnomalies,
      getSummary: () => ({
        ...NOOP_HEALTH_READER.getSummary(),
        status: checks.some((c) => c.status === "fail")
          ? "unhealthy"
          : checks.some((c) => c.status === "warn")
            ? "degraded"
            : "healthy",
        checks,
        summaryNotice: activeAnomalies[0]?.message ?? null,
      }),
      getInstrumentHealth: (instrumentId) => {
        const matching = activeAnomalies.filter(
          (a) => a.instrumentId === instrumentId || !a.instrumentId,
        );
        if (matching.length === 0) {
          return {
            ...NOOP_HEALTH_READER.getInstrumentHealth(instrumentId),
            instrumentId,
          };
        }
        const severe = matching.some((a) => a.severity === "error" || a.severity === "critical");
        return {
          instrumentId,
          status: severe ? "unhealthy" : "degraded",
          pauseAlerts: severe,
          degradedNotice: matching[0]!.message,
          activeAnomalyCount: matching.length,
          activeAnomalies: matching,
        };
      },
    };

    // 1. BTC 30m BACKFILLING allows BTC & ETH for default key timeframes, blocks BTC when 30m is included
    expect(
      evaluateHealthGate({
        instrumentId: btc.instrumentId,
        healthReader,
        blockOnDegradedHealth: true,
      }).allowed,
    ).toBe(true);
    expect(
      evaluateHealthGate({
        instrumentId: eth.instrumentId,
        healthReader,
        blockOnDegradedHealth: true,
      }).allowed,
    ).toBe(true);
    const btc30mBlocked = evaluateHealthGate({
      instrumentId: btc.instrumentId,
      healthReader,
      blockOnDegradedHealth: true,
      keyTimeframes: new Set(["1m", "15m", "30m", "1h", "4h", "1d"]),
    });
    expect(btc30mBlocked.allowed).toBe(false);
    expect(btc30mBlocked.code).toBe("HEALTH_DEGRADED_ENTRY_BLOCKED");
    expect(btc30mBlocked.backfillingOnly).toBe(true);

    // 2. ETH 1m STREAM_STALE blocks ETH only; BTC remains allowed
    checks = [
      {
        componentId: "stream:BINANCE:ETH-USDT-PERP:1m",
        sourceLayer: "data-foundation",
        status: "fail",
        checkedTs: nowTs,
        venue: "binance",
        instrumentId: eth.instrumentId,
        streamKey: "BINANCE:ETH-USDT-PERP:1m",
        message: "ETH 1m stream stale",
        details: { kind: "bars", mode: "STALE", timeframe: "1m" },
      },
    ];
    activeAnomalies = [
      {
        anomalyId: "anom-eth-stale",
        fingerprint: "STREAM_STALE|binance|BINANCE:ETH-USDT-PERP|BINANCE:ETH-USDT-PERP:1m|",
        code: "STREAM_STALE",
        category: "data_freshness",
        severity: "error",
        status: "active",
        sourceLayer: "data-foundation",
        venue: "binance",
        instrumentId: eth.instrumentId,
        streamKey: "BINANCE:ETH-USDT-PERP:1m",
        message: "ETH 1m stream stale",
        occurrenceCount: 1,
        firstSeenTs: nowTs,
        lastSeenTs: nowTs,
      },
    ];
    expect(
      evaluateHealthGate({
        instrumentId: eth.instrumentId,
        healthReader,
        blockOnDegradedHealth: true,
      }).code,
    ).toBe("INSTRUMENT_HEALTH_UNSAFE");
    expect(
      evaluateHealthGate({
        instrumentId: btc.instrumentId,
        healthReader,
        blockOnDegradedHealth: true,
      }).allowed,
    ).toBe(true);

    // 3. Global hub check without instrumentId blocks both BTC and ETH
    activeAnomalies = [];
    checks = [
      {
        componentId: "feed:hub:connection",
        sourceLayer: "data-foundation",
        status: "fail",
        checkedTs: nowTs,
        message: "Hub WebSocket disconnected",
      },
    ];
    expect(
      evaluateHealthGate({
        instrumentId: btc.instrumentId,
        healthReader,
        blockOnDegradedHealth: true,
      }).code,
    ).toBe("HEALTH_DEGRADED_ENTRY_BLOCKED");
    expect(
      evaluateHealthGate({
        instrumentId: eth.instrumentId,
        healthReader,
        blockOnDegradedHealth: true,
      }).code,
    ).toBe("HEALTH_DEGRADED_ENTRY_BLOCKED");

    // 4. Venue-wide anomaly without instrumentId blocks both BTC and ETH
    checks = [];
    activeAnomalies = [
      {
        anomalyId: "anom-binance-rl",
        fingerprint: "RATE_LIMIT_APPROACHING|binance|||",
        code: "RATE_LIMIT_APPROACHING",
        category: "rate_limit",
        severity: "warn",
        status: "active",
        sourceLayer: "data-foundation",
        venue: "binance",
        message: "Binance REST weight at 90%",
        occurrenceCount: 1,
        firstSeenTs: nowTs,
        lastSeenTs: nowTs,
      },
    ];
    expect(
      evaluateHealthGate({
        instrumentId: btc.instrumentId,
        healthReader,
        blockOnDegradedHealth: true,
      }).code,
    ).toBe("HEALTH_DEGRADED_ENTRY_BLOCKED");
    expect(
      evaluateHealthGate({
        instrumentId: eth.instrumentId,
        healthReader,
        blockOnDegradedHealth: true,
      }).code,
    ).toBe("HEALTH_DEGRADED_ENTRY_BLOCKED");
  });

  it("allows partial take-profit below minNetRR when trailing stop is enabled on the remainder and net R:R is positive", () => {
    const ledger = new TwoPhaseLedger();
    const inst = makeInstrument();
    const sub = createDefaultSubAccountConfig("paper-partial-tp", 1_700_000_000_000, {
      minNetRR: assertDecimalStr("1.5"),
    });
    ledger.ensureSubAccount(sub);

    const allowed = evaluateRiskPipeline({
      plan: makeBasePlan({
        subAccountId: sub.subAccountId,
        entryPrice: assertDecimalStr("50000"),
        stopLossPrice: assertDecimalStr("49000"),
        takeProfitTargets: [{ price: assertDecimalStr("50900"), ratioPct: assertDecimalStr("50") }],
        trailingStop: { enabled: true, callbackPct: assertDecimalStr("4.5") },
      }),
      instrument: inst,
      subAccount: sub,
      systemMode: "ACTIVE",
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
      nowTs: 1_700_000_000_000,
      ledger,
      healthReader: NOOP_HEALTH_READER,
    });
    expect(allowed.status).toBe("ALLOW");
    const step5 = allowed.steps.find((s) => s.step === 5);
    expect(step5?.passed).toBe(true);
    expect(step5?.message).toContain("Partial take-profit (50%");
    expect(step5?.message).toContain("trailing stop enabled on remaining 50%");
  });

  it("denies 100% capped take-profit below minNetRR even when trailing stop is enabled", () => {
    const ledger = new TwoPhaseLedger();
    const inst = makeInstrument();
    const sub = createDefaultSubAccountConfig("paper-capped-tp", 1_700_000_000_000, {
      minNetRR: assertDecimalStr("1.5"),
    });
    ledger.ensureSubAccount(sub);

    const denied = evaluateRiskPipeline({
      plan: makeBasePlan({
        subAccountId: sub.subAccountId,
        entryPrice: assertDecimalStr("50000"),
        stopLossPrice: assertDecimalStr("49000"),
        takeProfitTargets: [{ price: assertDecimalStr("50900"), ratioPct: assertDecimalStr("100") }],
        trailingStop: { enabled: true, callbackPct: assertDecimalStr("4.5") },
      }),
      instrument: inst,
      subAccount: sub,
      systemMode: "ACTIVE",
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
      nowTs: 1_700_000_000_000,
      ledger,
      healthReader: NOOP_HEALTH_READER,
    });
    expect(denied.status).toBe("DENY");
    expect(denied.code).toBe("INSUFFICIENT_NET_RR");
  });

  it("denies partial take-profit with non-positive full-cost net R:R even when trailing stop is enabled", () => {
    const ledger = new TwoPhaseLedger();
    const inst = makeInstrument();
    const sub = createDefaultSubAccountConfig("paper-neg-partial-tp", 1_700_000_000_000, {
      minNetRR: assertDecimalStr("1.5"),
    });
    ledger.ensureSubAccount(sub);

    const denied = evaluateRiskPipeline({
      plan: makeBasePlan({
        subAccountId: sub.subAccountId,
        entryPrice: assertDecimalStr("50000"),
        stopLossPrice: assertDecimalStr("49000"),
        takeProfitTargets: [{ price: assertDecimalStr("50010"), ratioPct: assertDecimalStr("50") }],
        trailingStop: { enabled: true, callbackPct: assertDecimalStr("4.5") },
      }),
      instrument: inst,
      subAccount: sub,
      systemMode: "ACTIVE",
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
      nowTs: 1_700_000_000_000,
      ledger,
      healthReader: NOOP_HEALTH_READER,
    });
    expect(denied.status).toBe("DENY");
    expect(denied.code).toBe("INSUFFICIENT_NET_RR");
    expect(denied.reason).toContain("must be positive after full-cost friction");
  });

  it("validates STOP_MARKET entry price presence and breakout trigger direction", () => {
    const ledger = new TwoPhaseLedger();
    const inst = makeInstrument();
    const sub = createDefaultSubAccountConfig("paper-stop-entry", 1_700_000_000_000);
    ledger.ensureSubAccount(sub);

    const missingPrice = evaluateRiskPipeline({
      plan: makeBasePlan({
        subAccountId: sub.subAccountId,
        entryType: "STOP_MARKET",
        entryPrice: undefined,
      }),
      instrument: inst,
      subAccount: sub,
      systemMode: "ACTIVE",
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
      nowTs: 1_700_000_000_000,
      ledger,
      healthReader: NOOP_HEALTH_READER,
    });
    expect(missingPrice.status).toBe("DENY");
    expect(missingPrice.code).toBe("MISSING_STOP_ENTRY_PRICE");

    const badLong = evaluateRiskPipeline({
      plan: makeBasePlan({
        subAccountId: sub.subAccountId,
        direction: "long",
        entryType: "STOP_MARKET",
        entryPrice: assertDecimalStr("49900"),
        stopLossPrice: assertDecimalStr("49000"),
      }),
      instrument: inst,
      subAccount: sub,
      systemMode: "ACTIVE",
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
      nowTs: 1_700_000_000_000,
      ledger,
      healthReader: NOOP_HEALTH_READER,
    });
    expect(badLong.status).toBe("DENY");
    expect(badLong.code).toBe("STOP_ENTRY_WOULD_IMMEDIATELY_TRIGGER");

    const validLong = evaluateRiskPipeline({
      plan: makeBasePlan({
        subAccountId: sub.subAccountId,
        direction: "long",
        entryType: "STOP_MARKET",
        entryPrice: assertDecimalStr("50100"),
        stopLossPrice: assertDecimalStr("49100"),
        takeProfitTargets: [{ price: assertDecimalStr("52600"), ratioPct: assertDecimalStr("100") }],
      }),
      instrument: inst,
      subAccount: sub,
      systemMode: "ACTIVE",
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
      nowTs: 1_700_000_000_000,
      ledger,
      healthReader: NOOP_HEALTH_READER,
    });
    expect(validLong.status).toBe("ALLOW");
    expect(validLong.approvedPlan?.entryType).toBe("STOP_MARKET");
    expect(validLong.approvedPlan?.entryPrice).toBe("50100");
  });
});
