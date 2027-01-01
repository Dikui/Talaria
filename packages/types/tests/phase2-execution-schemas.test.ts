import { describe, expect, it } from "vitest";
import {
  ApprovedExecutionPlanSchema,
  BacktestReportSchema,
  BacktestRequestSchema,
  ExecutionInterventionSchema,
  ExecutionOrderSchema,
  HistoricalRangeQueryOptionsSchema,
  InstrumentSchema,
  LedgerTransferSchema,
  PositionRoundSchema,
  ProposalDraftSchema,
  ReconciliationReportSchema,
  RiskVerdictSchema,
  SixDimCostWaterfallSchema,
  SizingDecisionSchema,
  SubAccountConfigSchema,
  TradeJournalEntrySchema,
  TradePlanPayloadSchema,
  assertDecimalStr,
  resolveSubAccountAutonomyMode,
} from "../src/index.js";

describe("@talaria/types Phase 2 execution & backtest schemas", () => {
  it("supports optional trading, margin, leverage brackets, and fee specs on InstrumentSchema", () => {
    const inst = InstrumentSchema.parse({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      venue: "binance",
      symbol: "BTC/USDT:USDT",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      contractType: "perpetual",
      priceTick: "0.1",
      qtyStep: "0.001",
      priceScale: 1,
      qtyScale: 3,
      fundingIntervalHours: 8,
      minQty: "0.001",
      maxQty: "1000",
      minNotional: "5",
      maxLeverage: 125,
      leverageBrackets: [
        {
          bracket: 1,
          initialLeverage: 125,
          notionalFloor: "0",
          notionalCap: "50000",
          maintMarginRatio: "0.004",
          cum: "0",
        },
      ],
      defaultMakerFeeRate: "0.0002",
      defaultTakerFeeRate: "0.0005",
      liquidationFeeRate: "0.005",
      supportedPositionModes: ["one_way"],
      supportedMarginModes: ["isolated", "cross"],
      active: true,
    });
    expect(inst.maxLeverage).toBe(125);
    expect(inst.leverageBrackets?.[0]?.maintMarginRatio).toBe("0.004");
  });

  it("validates TradePlanPayload, SizingDecision, RiskVerdict, LedgerTransfer, PositionRound, and TradeJournalEntry", () => {
    const plan = TradePlanPayloadSchema.parse({
      subAccountId: "paper-default",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      direction: "long",
      entryType: "LIMIT",
      entryPrice: "50000",
      entryBandLow: "49900",
      entryBandHigh: "50100",
      stopLossPrice: "49000",
      takeProfitTargets: [{ price: "52000", ratioPct: "100", label: "TP1" }],
      maxHoldingMs: 86_400_000,
      sizingMode: "r_unit",
      rUnitPct: "1",
      leverage: 10,
      marginMode: "isolated",
      probeRatio: "1",
      validUntilTs: 1_700_001_000_000,
      snapshotId: "snap-1",
    });
    expect(plan.stopLossPrice).toBe("49000");

    const draft = ProposalDraftSchema.parse({
      draftId: "draft-tp-1",
      source: "AI",
      principal: "EXTERNAL_AGENT",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      snapshotId: "snap-1",
      kind: "trade_plan",
      title: "BTC Long Breakout",
      rationale: "Structure reclaimed",
      evidenceRefs: ["bar:1700000000000"],
      payload: plan,
      status: "PENDING_REVIEW",
      version: 1,
      contentHash: "a".repeat(64),
      createdTs: 1_700_000_000_000,
    });
    expect(draft.kind).toBe("trade_plan");

    const sizing = SizingDecisionSchema.parse({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      direction: "long",
      sizingMode: "r_unit",
      entryPrice: "50000",
      stopLossPrice: "49000",
      qty: "0.095",
      notional: "4750",
      initialMargin: "475",
      feeReserve: "4.75",
      slippageBuffer: "2.375",
      riskAmount: "100",
      rUnitPctEffective: "1",
      volatilityDownshiftFactor: "1",
      probeRatioApplied: "1",
      estimatedLeverage: "10",
      estimatedLiquidationPrice: "45200",
      liquidationSafetyDistancePct: "8.4",
      grossRR: "2",
      netRR: "1.9",
      clampedByLeverageRedline: false,
      appliedLeverage: 10,
      leverageMode: "manual",
    });
    expect(sizing.qty).toBe("0.095");

    const approvedPlan = ApprovedExecutionPlanSchema.parse({
      planId: "plan-1",
      roundId: "round-1",
      subAccountId: "paper-default",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      direction: "long",
      entryType: "LIMIT",
      entryPrice: "50000",
      stopLossPrice: "49000",
      qty: "0.095",
      notional: "4750",
      initialMargin: "475",
      feeReserve: "4.75",
      riskAmount: "100",
      leverage: 10,
      marginMode: "isolated",
      source: "HUMAN",
      principal: "HUMAN",
      isAddOn: false,
      exitBarriers: {
        stopLossPrice: "49000",
        stopOrderType: "STOP_MARKET",
        takeProfitTargets: [{ price: "52000", ratioPct: "100" }],
      },
      pendingTransferId: "tx-1",
      ledgerSeq: 1,
      tsDecision: 1_700_000_000_000,
      expiresAtTs: 1_700_001_000_000,
    });

    const verdict = RiskVerdictSchema.parse({
      status: "ALLOW",
      reason: "All 7 risk checks passed",
      steps: [{ step: 1, name: "system_mode", passed: true, message: "ACTIVE" }],
      sizing,
      requestedQty: "0.095",
      approvedQty: "0.095",
      approvedPlan,
    });
    expect(verdict.status).toBe("ALLOW");

    const transfer = LedgerTransferSchema.parse({
      transferId: "tx-1",
      subAccountId: "paper-default",
      venue: "binance",
      asset: "USDT",
      status: "pending",
      purpose: "ENTRY_RESERVE",
      roundId: "round-1",
      amount: "479.75",
      expiresAtTs: 1_700_001_000_000,
      createdTs: 1_700_000_000_000,
      seq: 1,
      entries: [
        {
          entryId: "e-1",
          transferId: "tx-1",
          subAccountId: "paper-default",
          venue: "binance",
          asset: "USDT",
          accountCode: "ASSET_AVAILABLE",
          amount: "-479.75",
          tsUtc: 1_700_000_000_000,
        },
        {
          entryId: "e-2",
          transferId: "tx-1",
          subAccountId: "paper-default",
          venue: "binance",
          asset: "USDT",
          accountCode: "ASSET_PENDING_RESERVE",
          amount: "479.75",
          tsUtc: 1_700_000_000_000,
        },
      ],
    });
    expect(transfer.entries).toHaveLength(2);

    const round = PositionRoundSchema.parse({
      roundId: "round-1",
      subAccountId: "paper-default",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      direction: "long",
      mode: "paper",
      marginMode: "isolated",
      status: "ACTIVE_PROTECTED",
      source: "HUMAN",
      entryAvgPrice: "50000",
      plannedEntryPrice: "50000",
      currentQty: "0.095",
      peakQty: "0.095",
      lastEntrySliceQty: "0.095",
      addOnCount: 0,
      stopLossPrice: "49000",
      initialStopLossPrice: "49000",
      takeProfitTargets: [{ price: "52000", ratioPct: "100" }],
      openedTs: 1_700_000_000_000,
      firstFillTs: 1_700_000_000_000,
      leverage: 10,
      lockedMargin: "475",
      plannedRiskAmount: "100",
      initialRiskAmount: "100",
      realizedPnl: "0",
      unrealizedPnl: "0",
      totalFees: "2.375",
      netFunding: "0",
      liquidationPenalty: "0",
      slippageCost: "0",
      latencyDriftCost: "0",
      interventionCount: 0,
      complianceStatus: "COMPLIANT",
      ledgerSeq: 2,
    });
    expect(round.status).toBe("ACTIVE_PROTECTED");

    const order = ExecutionOrderSchema.parse({
      orderId: "ord-1",
      clientOrderId: "tal1234567890",
      subAccountId: "paper-default",
      roundId: "round-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      side: "BUY",
      type: "LIMIT",
      purpose: "ENTRY",
      status: "FILLED",
      price: "50000",
      requestedQty: "0.095",
      filledQty: "0.095",
      avgFillPrice: "50000",
      fee: "2.375",
      feeAsset: "USDT",
      reduceOnly: false,
      postOnly: false,
      createdTs: 1_700_000_000_000,
      updatedTs: 1_700_000_000_000,
    });
    expect(order.clientOrderId).toBe("tal1234567890");

    const intervention = ExecutionInterventionSchema.parse({
      commandId: "cmd-1",
      subAccountId: "paper-default",
      roundId: "round-1",
      kind: "TIGHTEN_STOP",
      basedOnLedgerSeq: 2,
      newStopLossPrice: "49500",
      actorId: "human-1",
      tsUtc: 1_700_000_050_000,
    });
    expect(intervention.kind).toBe("TIGHTEN_STOP");

    const journal = TradeJournalEntrySchema.parse({
      journalId: "j-1",
      subAccountId: "paper-default",
      roundId: "round-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      direction: "long",
      source: "HUMAN",
      complianceStatus: "COMPLIANT",
      plannedR: "2",
      actualR: "1.9",
      complianceLeakageR: "0",
      realizedNetPnl: "185.25",
      interventionCount: 0,
      interventionsSummary: "",
      openedTs: 1_700_000_000_000,
      closedTs: 1_700_001_000_000,
    });
    expect(journal.complianceLeakageR).toBe("0");
  });

  it("validates SubAccountConfig, ReconciliationReport, HistoricalRangeQueryOptions, and BacktestRequest/Report", () => {
    const sub = SubAccountConfigSchema.parse({
      subAccountId: "paper-default",
      displayName: "Paper Default",
      mode: "paper",
      venue: "binance",
      marginMode: "isolated",
      positionMode: "one_way",
      initialBalance: "10000",
      quoteAsset: "USDT",
      maxLeverage: 20,
      maxCompositeLeverage: "10",
      defaultRUnitPct: "1",
      maxSingleRPct: "2",
      maxOpenRiskR: "6",
      maxClusterRiskR: "3",
      minNetRR: "1.5",
      liqSafetyBufferPct: "1",
      dailyLossLimitPct: "5",
      peakDrawdownSoftPct: "10",
      peakDrawdownHardPct: "15",
      maxConsecutiveLosses: 5,
      highVolPercentileThreshold: "85",
      highVolRiskScale: "0.5",
      minProfitRForBreakeven: "0.8",
      active: true,
      createdTs: 1_700_000_000_000,
      updatedTs: 1_700_000_000_000,
    });
    expect(sub.marginMode).toBe("isolated");

    const recon = ReconciliationReportSchema.parse({
      reportId: "rec-1",
      subAccountId: "live-binance-1",
      venue: "binance",
      trigger: "startup",
      status: "MATCHED",
      checkedTs: 1_700_000_000_000,
      venuePositionCount: 0,
      venueOpenOrderCount: 0,
      venueAlgoOrderCount: 0,
      voidedPendingOrders: 0,
      resolvedUnknownOutbox: 0,
      discrepancies: [],
      recommendedMode: "ACTIVE",
    });
    expect(recon.status).toBe("MATCHED");

    const rangeOpts = HistoricalRangeQueryOptionsSchema.parse({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m",
      startTs: 1_700_000_000_000,
      endTs: 1_700_086_400_000,
      cutoffTs: 1_700_086_400_000,
      includeExecutionBars1m: true,
      includeDerivatives: true,
    });
    expect(rangeOpts.includeExecutionBars1m).toBe(true);

    const btReq = BacktestRequestSchema.parse({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m",
      startTs: 1_700_000_000_000,
      endTs: 1_700_086_400_000,
      initialCapital: "10000",
      strategy: {
        pluginId: "signal.custom-sample",
        rUnitPct: "1",
        fixedStopLossPct: "2",
        takeProfitRR: "2",
      },
    });
    expect(btReq.timeframe).toBe("15m");

    const waterfall = SixDimCostWaterfallSchema.parse({
      grossTheoreticalPnl: "500",
      latencyDriftCost: "10",
      slippageCost: "15",
      tradingFees: "20",
      netFunding: "5",
      liquidationPenalty: "0",
      netPnl: "460",
      identityResidual: assertDecimalStr("0"),
    });
    expect(waterfall.identityResidual).toBe("0");

    const report = BacktestReportSchema.parse({
      runId: "bt-1",
      deterministicDigest: "b".repeat(64),
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m",
      startTs: 1_700_000_000_000,
      endTs: 1_700_086_400_000,
      initialCapital: "10000",
      finalEquity: "10460",
      waterfall,
      metrics: {
        netPnl: "460",
        netReturnPct: "4.6",
        cagrPct: "50",
        maxDrawdown: "120",
        maxDrawdownPct: "1.2",
        maxUnderwaterMs: 3_600_000,
        calmarRatio: "3",
        sharpeRatio: "2.1",
        sortinoRatio: "2.8",
        profitFactor: "2.4",
        totalRounds: 5,
        wins: 3,
        losses: 2,
        even: 0,
        winRatePct: "60",
        payoffRatio: "1.6",
        meanR: "0.92",
        medianR: "1.0",
        maxConsecutiveLosses: 1,
        meanMfePct: "3.1",
        meanMaePct: "0.9",
        meanHoldingMs: 7_200_000,
        costToGrossRatio: "0.08",
        turnoverNotional: "50000",
        buyHoldReturnPct: "2.0",
        buyHoldPnl: "200",
        outperformancePct: "2.6",
      },
      trades: [],
      equityCurve: [],
      warnings: [],
    });
    expect(report.finalEquity).toBe("10460");
  });

  it("validates PAPER_AUTONOMOUS on paper sub-accounts only and rejects it on live/backtest", () => {
    const baseSub = {
      subAccountId: "sub-test",
      displayName: "Sub Test",
      venue: "binance",
      marginMode: "isolated" as const,
      positionMode: "one_way" as const,
      initialBalance: "10000",
      quoteAsset: "USDT",
      maxLeverage: 20,
      maxCompositeLeverage: "10",
      defaultRUnitPct: "1",
      maxSingleRPct: "2",
      maxOpenRiskR: "6",
      maxClusterRiskR: "3",
      minNetRR: "1.5",
      liqSafetyBufferPct: "1",
      dailyLossLimitPct: "5",
      peakDrawdownSoftPct: "10",
      peakDrawdownHardPct: "15",
      maxConsecutiveLosses: 5,
      highVolPercentileThreshold: "85",
      highVolRiskScale: "0.5",
      minProfitRForBreakeven: "0.8",
      active: true,
      createdTs: 1_700_000_000_000,
      updatedTs: 1_700_000_000_000,
    };

    const legacyPaper = SubAccountConfigSchema.parse({ ...baseSub, mode: "paper" });
    expect(resolveSubAccountAutonomyMode(legacyPaper)).toBe("DRAFT_ONLY");

    const autonomousPaper = SubAccountConfigSchema.parse({
      ...baseSub,
      mode: "paper",
      agentAutonomyMode: "PAPER_AUTONOMOUS",
      maxDailyAutonomousTrades: 8,
      maxHourlyAutonomousTrades: 2,
      autonomousAllowedInstruments: ["BINANCE:BTC-USDT-PERP"],
    });
    expect(autonomousPaper.agentAutonomyMode).toBe("PAPER_AUTONOMOUS");
    expect(resolveSubAccountAutonomyMode(autonomousPaper)).toBe("PAPER_AUTONOMOUS");

    const liveAutonomous = SubAccountConfigSchema.safeParse({
      ...baseSub,
      mode: "live",
      agentAutonomyMode: "PAPER_AUTONOMOUS",
    });
    expect(liveAutonomous.success).toBe(false);

    const backtestAutonomous = SubAccountConfigSchema.safeParse({
      ...baseSub,
      mode: "backtest",
      agentAutonomyMode: "PAPER_AUTONOMOUS",
    });
    expect(backtestAutonomous.success).toBe(false);

    const liveDraftOnly = SubAccountConfigSchema.parse({
      ...baseSub,
      mode: "live",
      agentAutonomyMode: "DRAFT_ONLY",
    });
    expect(resolveSubAccountAutonomyMode(liveDraftOnly)).toBe("DRAFT_ONLY");
  });
});
