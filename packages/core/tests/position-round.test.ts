import { describe, expect, it } from "vitest";
import { NOOP_HEALTH_READER, assertDecimalStr, type Instrument } from "@talaria/types";
import {
  PositionRoundMachine,
  TwoPhaseLedger,
  createDefaultSubAccountConfig,
  evaluateRiskPipeline,
} from "../src/execution/index.js";

function makeInst(): Instrument {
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
    defaultMakerFeeRate: assertDecimalStr("0.0002"),
    defaultTakerFeeRate: assertDecimalStr("0.0005"),
    liquidationFeeRate: assertDecimalStr("0.005"),
    active: true,
  };
}

describe("PositionRoundMachine & ExecutionIntervention + Trade Journal", () => {
  it("activates protective barriers on first partial fill, enforces monotonic interventions, and records Trade Journal variance", () => {
    const ledger = new TwoPhaseLedger();
    const machine = new PositionRoundMachine(ledger);
    const inst = makeInst();
    const sub = createDefaultSubAccountConfig("paper-default", 1_700_000_000_000, {
      minProfitRForBreakeven: assertDecimalStr("1"),
    });
    ledger.ensureSubAccount(sub);

    const verdict = evaluateRiskPipeline({
      plan: {
        subAccountId: "paper-default",
        instrumentId: inst.instrumentId,
        direction: "long",
        entryType: "LIMIT",
        entryPrice: assertDecimalStr("50000"),
        stopLossPrice: assertDecimalStr("49000"),
        takeProfitTargets: [{ price: assertDecimalStr("52500"), ratioPct: assertDecimalStr("100") }],
        trailingStop: {
          enabled: true,
          activationR: assertDecimalStr("1"),
          callbackPct: assertDecimalStr("1"),
        },
        maxHoldingMs: 3_600_000,
        sizingMode: "r_unit",
        rUnitPct: assertDecimalStr("1"),
        leverage: 10,
        validUntilTs: 1_700_000_600_000,
      },
      instrument: inst,
      subAccount: sub,
      systemMode: "ACTIVE",
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
      nowTs: 1_700_000_000_000,
      ledger,
      healthReader: NOOP_HEALTH_READER,
    });
    expect(verdict.approvedPlan).toBeDefined();
    const plan = verdict.approvedPlan!;

    const { entryOrder } = machine.openOrPrepareRound({
      plan,
      mode: "paper",
      clientOrderId: "cid-entry-1",
    });

    // Partial fill activates PARTIALLY_FILLED_PROTECTED immediately
    const partial = machine.recordFill({
      roundId: plan.roundId,
      orderId: entryOrder.orderId,
      fillPrice: assertDecimalStr("50000"),
      fillQty: assertDecimalStr("0.04"),
      fee: assertDecimalStr("0.4"),
      feeAsset: "USDT",
      isMaker: true,
      tsUtc: 1_700_000_010_000,
      subAccount: sub,
      pendingTransferId: plan.pendingTransferId,
    });
    expect(partial.round.status).toBe("PARTIALLY_FILLED_PROTECTED");
    expect(partial.protectiveStopNeeded).toBe(true);

    // Premature MOVE_TO_BREAKEVEN blocked at 0.3R (< minProfitRForBreakeven = 1R)
    const prematureBe = machine.applyIntervention({
      intervention: {
        commandId: "cmd-be-early",
        subAccountId: "paper-default",
        roundId: plan.roundId,
        kind: "MOVE_TO_BREAKEVEN",
        basedOnLedgerSeq: partial.round.ledgerSeq,
        actorId: "human-1",
        tsUtc: 1_700_000_020_000,
      },
      instrument: inst,
      subAccount: sub,
      markPrice: assertDecimalStr("50300"),
      accountEquity: assertDecimalStr("10000"),
    });
    expect(prematureBe.receipt.status).toBe("REJECTED");

    // TIGHTEN_STOP attempting to loosen stop is rejected
    const loosenReject = machine.applyIntervention({
      intervention: {
        commandId: "cmd-loosen-as-tighten",
        subAccountId: "paper-default",
        roundId: plan.roundId,
        kind: "TIGHTEN_STOP",
        basedOnLedgerSeq: partial.round.ledgerSeq,
        newStopLossPrice: assertDecimalStr("48500"),
        actorId: "human-1",
        tsUtc: 1_700_000_021_000,
      },
      instrument: inst,
      subAccount: sub,
      markPrice: assertDecimalStr("50300"),
      accountEquity: assertDecimalStr("10000"),
    });
    expect(loosenReject.receipt.status).toBe("REJECTED");

    // Valid TIGHTEN_STOP succeeds & idempotency returns same receipt on replay
    const tighten = machine.applyIntervention({
      intervention: {
        commandId: "cmd-tighten-1",
        subAccountId: "paper-default",
        roundId: plan.roundId,
        kind: "TIGHTEN_STOP",
        basedOnLedgerSeq: partial.round.ledgerSeq,
        newStopLossPrice: assertDecimalStr("49500"),
        actorId: "human-1",
        tsUtc: 1_700_000_025_000,
      },
      instrument: inst,
      subAccount: sub,
      markPrice: assertDecimalStr("50300"),
      accountEquity: assertDecimalStr("10000"),
    });
    expect(tighten.receipt.status).toBe("APPLIED");
    expect(tighten.receipt.round?.stopLossPrice).toBe("49500");

    // Stale command with old basedOnLedgerSeq returns COMMAND_STALE
    const stale = machine.applyIntervention({
      intervention: {
        commandId: "cmd-stale-1",
        subAccountId: "paper-default",
        roundId: plan.roundId,
        kind: "MOVE_TO_BREAKEVEN",
        basedOnLedgerSeq: 0,
        actorId: "human-1",
        tsUtc: 1_700_000_030_000,
      },
      instrument: inst,
      subAccount: sub,
      markPrice: assertDecimalStr("51200"),
      accountEquity: assertDecimalStr("10000"),
    });
    expect(stale.receipt.status).toBe("COMMAND_STALE");

    // Valid MOVE_TO_BREAKEVEN at 1.2R succeeds
    const moveBe = machine.applyIntervention({
      intervention: {
        commandId: "cmd-be-ok",
        subAccountId: "paper-default",
        roundId: plan.roundId,
        kind: "MOVE_TO_BREAKEVEN",
        basedOnLedgerSeq: tighten.receipt.round!.ledgerSeq,
        actorId: "human-1",
        tsUtc: 1_700_000_035_000,
      },
      instrument: inst,
      subAccount: sub,
      markPrice: assertDecimalStr("51200"),
      accountEquity: assertDecimalStr("10000"),
    });
    expect(moveBe.receipt.status).toBe("APPLIED");
    expect(Number(moveBe.receipt.round?.stopLossPrice)).toBeGreaterThan(50000);

    // Trailing stop ratchets up when price reaches 53000
    const trailed = machine.evaluateTrailingStopUpdate({
      round: moveBe.receipt.round!,
      instrument: inst,
      currentHigh: assertDecimalStr("53000"),
      currentLow: assertDecimalStr("51200"),
    });
    expect(trailed).not.toBeNull();
    expect(Number(trailed!.stopLossPrice)).toBeGreaterThan(52000);

    // Time stop triggers past maxHoldingMs
    expect(machine.isTimeStopTriggered(partial.round, 1_700_003_610_000)).toBe(true);

    // Premature manual REDUCE_RATIO marks compliance variance and logs TradeJournal on close
    const closeInt = machine.applyIntervention({
      intervention: {
        commandId: "cmd-close-early",
        subAccountId: "paper-default",
        roundId: plan.roundId,
        kind: "CLOSE_ALL",
        basedOnLedgerSeq: moveBe.receipt.round!.ledgerSeq,
        actorId: "human-1",
        tsUtc: 1_700_000_040_000,
      },
      instrument: inst,
      subAccount: sub,
      markPrice: assertDecimalStr("50800"),
      accountEquity: assertDecimalStr("10000"),
    });
    expect(closeInt.receipt.status).toBe("APPLIED");
    expect(closeInt.receipt.round?.complianceStatus).toBe("VIOLATION_PREMATURE_EXIT");
  });

  it("never activates trailing stop on the loss side of entry for longs or shorts", () => {
    const ledger = new TwoPhaseLedger({ dbPath: ":memory:" });
    const machine = new PositionRoundMachine(ledger);
    const sub = createDefaultSubAccountConfig("paper-trail", 1_700_000_000_000, {
      mode: "paper",
      initialBalance: assertDecimalStr("10000"),
      maxLeverage: 10,
      defaultRUnitPct: assertDecimalStr("1"),
    });
    ledger.ensureSubAccount(sub);
    const inst = makeInst();

    // Long: entry=50000, SL=49000 (1R=2%), activationR=1.0, callbackPct=3.5%
    const longPlan = evaluateRiskPipeline({
      plan: {
        subAccountId: "paper-trail",
        instrumentId: inst.instrumentId,
        direction: "long",
        entryType: "MARKET",
        entryPrice: assertDecimalStr("50000"),
        stopLossPrice: assertDecimalStr("49000"),
        trailingStop: {
          enabled: true,
          activationR: assertDecimalStr("1.0"),
          callbackPct: assertDecimalStr("3.5"),
        },
        sizingMode: "r_unit",
        rUnitPct: assertDecimalStr("1"),
        leverage: 5,
        marginMode: "isolated",
        validUntilTs: 1_700_000_600_000,
      },
      instrument: inst,
      subAccount: sub,
      systemMode: "ACTIVE",
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
      markPrice: assertDecimalStr("50000"),
      nowTs: 1_700_000_000_000,
      ledger,
      healthReader: NOOP_HEALTH_READER,
    });
    expect(longPlan.status).toBe("ALLOW");
    const longOpen = machine.openOrPrepareRound({
      plan: longPlan.approvedPlan!,
      mode: "paper",
      clientOrderId: "c-long-trail",
      orderId: "o-long-trail",
    });
    const longFilled = machine.recordFill({
      roundId: longPlan.approvedPlan!.roundId,
      orderId: longOpen.entryOrder.orderId,
      fillPrice: assertDecimalStr("50000"),
      fillQty: longPlan.approvedPlan!.qty,
      fee: assertDecimalStr("0"),
      feeAsset: "USDT",
      isMaker: false,
      tsUtc: 1_700_000_001_000,
      subAccount: sub,
      pendingTransferId: longPlan.approvedPlan!.pendingTransferId,
    });

    // +1.2R (51200): 51200 * 0.965 = 49408 < 50000 -> MUST stay null (do not replace HARD_STOP in loss zone)
    expect(
      machine.evaluateTrailingStopUpdate({
        round: longFilled.round,
        instrument: inst,
        currentHigh: assertDecimalStr("51200"),
        currentLow: assertDecimalStr("50500"),
      }),
    ).toBeNull();

    // +2.0R (52000): 52000 * 0.965 = 50180 >= 50000 -> now activates above breakeven
    const longTrailed = machine.evaluateTrailingStopUpdate({
      round: longFilled.round,
      instrument: inst,
      currentHigh: assertDecimalStr("52000"),
      currentLow: assertDecimalStr("51000"),
    });
    expect(longTrailed).not.toBeNull();
    expect(Number(longTrailed!.stopLossPrice)).toBeGreaterThanOrEqual(50000);

    // Short: entry=50000, SL=51000 (1R=2%), activationR=1.0, callbackPct=3.5%
    const instShort = { ...inst, instrumentId: "ETH-USDT-PERP" };
    const shortPlan = evaluateRiskPipeline({
      plan: {
        subAccountId: "paper-trail",
        instrumentId: instShort.instrumentId,
        direction: "short",
        entryType: "MARKET",
        entryPrice: assertDecimalStr("50000"),
        stopLossPrice: assertDecimalStr("51000"),
        trailingStop: {
          enabled: true,
          activationR: assertDecimalStr("1.0"),
          callbackPct: assertDecimalStr("3.5"),
        },
        sizingMode: "r_unit",
        rUnitPct: assertDecimalStr("1"),
        leverage: 5,
        marginMode: "isolated",
        validUntilTs: 1_700_000_600_000,
      },
      instrument: instShort,
      subAccount: sub,
      systemMode: "ACTIVE",
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
      markPrice: assertDecimalStr("50000"),
      nowTs: 1_700_000_000_000,
      ledger,
      healthReader: NOOP_HEALTH_READER,
    });
    expect(shortPlan.status).toBe("ALLOW");
    const shortOpen = machine.openOrPrepareRound({
      plan: shortPlan.approvedPlan!,
      mode: "paper",
      clientOrderId: "c-short-trail",
      orderId: "o-short-trail",
    });
    const shortFilled = machine.recordFill({
      roundId: shortPlan.approvedPlan!.roundId,
      orderId: shortOpen.entryOrder.orderId,
      fillPrice: assertDecimalStr("50000"),
      fillQty: shortPlan.approvedPlan!.qty,
      fee: assertDecimalStr("0"),
      feeAsset: "USDT",
      isMaker: false,
      tsUtc: 1_700_000_002_000,
      subAccount: sub,
      pendingTransferId: shortPlan.approvedPlan!.pendingTransferId,
    });

    // +1.2R (48800): 48800 * 1.035 = 50508 > 50000 -> MUST stay null
    expect(
      machine.evaluateTrailingStopUpdate({
        round: shortFilled.round,
        instrument: instShort,
        currentHigh: assertDecimalStr("49500"),
        currentLow: assertDecimalStr("48800"),
      }),
    ).toBeNull();

    // +2.0R (48000): 48000 * 1.035 = 49680 <= 50000 -> activates below breakeven
    const shortTrailed = machine.evaluateTrailingStopUpdate({
      round: shortFilled.round,
      instrument: instShort,
      currentHigh: assertDecimalStr("49000"),
      currentLow: assertDecimalStr("48000"),
    });
    expect(shortTrailed).not.toBeNull();
    expect(Number(shortTrailed!.stopLossPrice)).toBeLessThanOrEqual(50000);
  });
});
