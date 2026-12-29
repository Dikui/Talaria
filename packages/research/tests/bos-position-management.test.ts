import { expect, it } from "vitest";
import { assertDecimalStr as d, type BarRecord } from "@talaria/types";
import type { MarketStructureBreak } from "@talaria/plugin-sdk";
import { TwoPhaseLedger, createDefaultSubAccountConfig } from "@talaria/core";
import { createSyntheticInstrument, reviewBosPositionAtOpen, evaluateBosPositionAtOpen, type BosPositionInput } from "../src/index.js";

const H = 3_600_000;
const instrumentId = "BINANCE:BTC-USDT-PERP";
function bar(i: number, close: string): BarRecord {
  return {
    instrumentId, timeframe: "1h", tsEvent: i * H, tsAvailable: (i + 1) * H,
    open: d("102"), high: d("106"), low: d("98"), close: d(close), volume: d("10"), isClosed: true,
  };
}
const event: MarketStructureBreak = {
  direction: "bullish", breakKind: "bos", priorTrend: "bullish", nextTrend: "bullish",
  levelPrice: d("100"), pivotTs: 0, confirmTs: H,
  breakTs: 2 * H, breakClose: d("102"), breakBarIndex: 0,
};
const input: BosPositionInput = {
  event, bars: [bar(2, "102"), bar(3, "101")],
  open: { tsEvent: 4 * H, open: d("101.5"), instrumentId, timeframe: "1h" },
  instrument: { instrumentId, priceTick: d("0.1"), qtyStep: d("0.01") },
  round: {
    roundId: "r1", direction: "long", instrumentId, firstFillTs: 3 * H,
    currentQty: d("1.01"), entryAvgPrice: d("102"), stopLossPrice: d("96"),
    lastEntrySliceQty: d("1.01"), addOnCount: 0,
  },
  rules: { reduceOnWeak: true, exitOnInside: true, restoreOnAdvance: true },
};

it("reduces once, only at the next open, rounding down and keeping the residual protected", () => {
  expect(evaluateBosPositionAtOpen(input)).toEqual({
    kind: "REDUCE_RATIO", qty: "0.5", roundId: "r1", step: 1, state: "Hold",
  });
  expect(evaluateBosPositionAtOpen({
    ...input, round: { ...input.round, currentQty: d("0.01"), lastEntrySliceQty: d("0.01") },
  })).toBeNull();
  expect(evaluateBosPositionAtOpen({
    ...input, reducedQty: d("0.5"), round: { ...input.round, currentQty: d("0.51") },
    bars: [...input.bars, bar(4, "100")], open: { ...input.open, tsEvent: 5 * H },
  })).toBeNull();
});

it("exits only the remaining quantity on an inside close, deferring to a gapped stop", () => {
  const failed = { ...input, bars: [bar(2, "102"), bar(3, "99")] };
  expect(evaluateBosPositionAtOpen(failed)).toMatchObject({ kind: "CLOSE_ALL", qty: "1.01" });
  expect(evaluateBosPositionAtOpen({
    ...failed, reducedQty: d("0.5"), round: { ...input.round, currentQty: d("0.51") },
  })).toMatchObject({ kind: "CLOSE_ALL", qty: "0.51" });
  expect(evaluateBosPositionAtOpen({
    ...failed, open: { ...input.open, open: d("95") },
  })).toBeNull();
  expect(evaluateBosPositionAtOpen({
    ...failed, round: { ...input.round, currentQty: d("0") },
  })).toBeNull();
});

it("offers a single smaller add-on for risk review only after a profitable recovery", () => {
  const recovery: BosPositionInput = {
    ...input, bars: [...input.bars, bar(4, "104")],
    open: { ...input.open, tsEvent: 5 * H, open: d("103") },
    round: { ...input.round, currentQty: d("0.51") }, reducedQty: d("0.5"),
  };
  expect(evaluateBosPositionAtOpen(recovery)).toMatchObject({
    kind: "ADD_ON_CANDIDATE", qty: "0.5", roundId: "r1", step: 2, state: "Advance",
  });
  expect(evaluateBosPositionAtOpen({
    ...recovery, open: { ...recovery.open, open: d("101") },
  })).toBeNull();
  expect(evaluateBosPositionAtOpen({
    ...recovery, round: { ...recovery.round, addOnCount: 1 },
  })).toBeNull();
  expect(evaluateBosPositionAtOpen({
    ...recovery, reducedQty: d("0.8"),
  })?.qty).toBe("0.5");
  expect(evaluateBosPositionAtOpen({
    ...recovery, round: { ...recovery.round, currentQty: d("0") },
  })).toBeNull();
});

it("uses the exact entry BOS and only consecutive closes visible by this open", () => {
  const future = [...input.bars, bar(4, "99"), bar(5, "104")];
  expect(evaluateBosPositionAtOpen({ ...input, bars: future })).toEqual(evaluateBosPositionAtOpen(input));
  expect(evaluateBosPositionAtOpen({
    ...input, bars: [bar(2, "102"), { ...bar(3, "101"), tsAvailable: 4 * H + 1 }],
  })).toBeNull();
  expect(evaluateBosPositionAtOpen({
    ...input, open: { ...input.open, tsEvent: 5 * H },
  })).toBeNull();
  expect(evaluateBosPositionAtOpen({
    ...input, event: { ...event, breakKind: "choch" },
  })).toBeNull();
  expect(evaluateBosPositionAtOpen({
    ...input, round: { ...input.round, firstFillTs: H },
  })).toBeNull();
  expect(evaluateBosPositionAtOpen({
    ...input, round: { ...input.round, instrumentId: "other" },
  })).toBeNull();
});

it("mirrors the rule for shorts and leaves disabled strategies and fourth closes untouched", () => {
  const short: BosPositionInput = {
    ...input,
    event: { ...event, direction: "bearish", breakClose: d("98"), nextTrend: "bearish" },
    bars: [bar(2, "98"), bar(3, "99")],
    open: { ...input.open, open: d("99") },
    round: { ...input.round, direction: "short", entryAvgPrice: d("98"), stopLossPrice: d("104") },
  };
  expect(evaluateBosPositionAtOpen(short)?.kind).toBe("REDUCE_RATIO");
  expect(evaluateBosPositionAtOpen({
    ...short, bars: [bar(2, "98"), bar(3, "101")],
  })?.kind).toBe("CLOSE_ALL");
  expect(evaluateBosPositionAtOpen({
    ...short, rules: { reduceOnWeak: false, exitOnInside: false, restoreOnAdvance: false },
  })).toBeNull();
  expect(evaluateBosPositionAtOpen({
    ...short, bars: [...short.bars, bar(4, "99"), bar(5, "99"), bar(6, "101")],
    open: { ...short.open, tsEvent: 7 * H },
  })).toBeNull();
  expect(evaluateBosPositionAtOpen({
    ...short, open: { ...short.open, open: d("104") },
  })).toBeNull();
});

it("previews restoration on the backtest ledger, honoring the open-risk ceiling without reserving funds", () => {
  const ledger = new TwoPhaseLedger();
  try {
    const sub = createDefaultSubAccountConfig("test", 0, { mode: "backtest", maxOpenRiskR: d("1") });
    ledger.ensureSubAccount(sub);
    const round = {
      ...input.round, subAccountId: "test", mode: sub.mode, marginMode: sub.marginMode,
      status: "EXITING" as const, source: "SCRIPT" as const, firstFillTs: 3 * H, openedTs: 3 * H,
      plannedEntryPrice: d("102"), currentQty: d("5"), peakQty: d("10"), lastEntrySliceQty: d("10"),
      initialStopLossPrice: d("96"), takeProfitTargets: [], leverage: 3, lockedMargin: d("170"),
      plannedRiskAmount: d("60"), initialRiskAmount: d("60"), realizedPnl: d("-5"),
      unrealizedPnl: d("0"), totalFees: d("0"), netFunding: d("0"), liquidationPenalty: d("0"),
      slippageCost: d("0"), latencyDriftCost: d("0"), interventionCount: 1,
      complianceStatus: "COMPLIANT" as const, ledgerSeq: 1,
    };
    ledger.saveRound(round, 4 * H);
    const args = {
      event, ledger, roundId: round.roundId, rules: input.rules, reducedQty: d("5"),
      instrument: { ...createSyntheticInstrument("SYNTHETIC:BTC-USDT-PERP", 1), instrumentId, venue: "binance" },
      bars: [...input.bars, bar(4, "104")], open: { ...input.open, tsEvent: 5 * H, open: d("104") },
    };
    const seq = ledger.getCurrentSeq();
    expect(reviewBosPositionAtOpen(args)).toMatchObject({ kind: "ADD_ON_PREVIEW", qty: "5", status: "ALLOW" });
    expect(reviewBosPositionAtOpen({
      ...args, open: { ...args.open, open: d("112") },
    })).toMatchObject({ kind: "ADD_ON_PREVIEW", qty: "0", status: "DENY", code: "PORTFOLIO_OPEN_RISK_EXCEEDED" });
    // 60 initial risk - 5 realized loss - 30 remaining loss - 0.48 closing friction.
    // At 8.20 of risk per added unit the 0.001 quantity step permits 2.990.
    const limited = { ...args, rules: { ...args.rules, limitToInitialRisk: true } };
    expect(reviewBosPositionAtOpen(limited)).toMatchObject({
      kind: "ADD_ON_PREVIEW", requestedQty: "5", qty: "2.99", status: "RESIZE",
    });
    expect(ledger.getCurrentSeq()).toBe(seq);
    expect(ledger.getRound(round.roundId)?.currentQty).toBe("5");
    ledger.saveRound({ ...round, realizedPnl: d("-26"), netFunding: d("-3"), totalFees: d("1") }, 5 * H);
    expect(reviewBosPositionAtOpen(limited)).toMatchObject({
      kind: "ADD_ON_PREVIEW", qty: "0", status: "DENY", code: "INITIAL_RISK_EXHAUSTED",
    });
  } finally {
    ledger.close();
  }
});

it("does not restore into an opening gap back inside the level even when the residual is profitable", () => {
  const gap = {
    ...input, bars: [...input.bars, bar(4, "104")],
    open: { ...input.open, tsEvent: 5 * H, open: d("99.9") },
    round: { ...input.round, entryAvgPrice: d("99"), currentQty: d("0.51") }, reducedQty: d("0.5"),
  };
  expect(evaluateBosPositionAtOpen(gap)).toBeNull();
});

it("never issues a second reduction on an already resized or restored position", () => {
  expect(evaluateBosPositionAtOpen({
    ...input, round: { ...input.round, currentQty: d("0.51") },
  })).toBeNull();
  expect(evaluateBosPositionAtOpen({
    ...input, round: { ...input.round, addOnCount: 1 },
  })).toBeNull();
});

it("rejects a breakout that was only available after the original entry", () => {
  expect(evaluateBosPositionAtOpen({
    ...input, bars: [{ ...bar(2, "102"), tsAvailable: 3 * H + 1 }, bar(3, "101")],
  })).toBeNull();
});
