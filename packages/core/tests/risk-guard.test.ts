import { describe, expect, it } from "vitest";
import {
  NOOP_HEALTH_READER,
  assertDecimalStr,
  type HealthReader,
  type Instrument,
  type PositionRound,
  type TradePlanPayload,
} from "@talaria/types";
import {
  TwoPhaseLedger,
  createDefaultSubAccountConfig,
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

    // Valid positive-pyramid add-on (0.04 < 0.09, in profit) succeeds
    const validPyramid = evaluateRiskPipeline({
      plan: makeBasePlan({
        isAddOn: true,
        entryPrice: assertDecimalStr("51000"),
        stopLossPrice: assertDecimalStr("50000"),
        takeProfitTargets: [{ price: assertDecimalStr("54000"), ratioPct: assertDecimalStr("100") }],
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
});
