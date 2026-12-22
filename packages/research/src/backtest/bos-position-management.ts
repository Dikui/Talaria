import { bpsToRate, dec, evaluateRiskPipeline, resolveExecutionInstrumentSpec, roundDownToStep, ZERO_DEC, type TwoPhaseLedger } from "@talaria/core";
import { computeBarCloseTs, observeBosFollowThrough, type MarketStructureBreak } from "@talaria/plugin-sdk";
import { assertDecimalStr, NOOP_HEALTH_READER, type BarRecord, type DecimalStr, type Instrument, type PositionRound } from "@talaria/types";

export interface BosPositionInput {
  readonly event: MarketStructureBreak;
  /** Ordered, point-in-time bars indexed as in event. */
  readonly bars: readonly BarRecord[];
  readonly open: Pick<BarRecord, "instrumentId" | "timeframe" | "tsEvent" | "open">;
  readonly instrument: Pick<Instrument, "instrumentId" | "priceTick" | "qtyStep" | "minQty">;
  readonly round: Pick<PositionRound,
    "roundId" | "direction" | "instrumentId" | "firstFillTs" | "entryAvgPrice" |
    "currentQty" | "lastEntrySliceQty" | "addOnCount" | "stopLossPrice"
  >;
  /** Cumulative quantity actually reduced by this rule in this round, never pending orders. */
  readonly reducedQty?: DecimalStr;
  readonly rules: {
    readonly reduceOnWeak: boolean;
    readonly exitOnInside: boolean;
    readonly restoreOnAdvance: boolean;
    /** Also cap the estimated loss of the entire round at its initial risk in ledger previews. */
    readonly limitToInitialRisk?: boolean;
  };
}

/** Research only. Evaluate after settling existing protection, before the opening trade. */
export function evaluateBosPositionAtOpen(input: BosPositionInput) {
  const { event, bars, round, instrument, rules, reducedQty = "0" } = input;
  const { tsEvent: now, open: price, timeframe, instrumentId } = input.open;
  if (round.instrumentId !== instrumentId || instrument.instrumentId !== instrumentId ||
      (round.direction === "long") !== (event.direction === "bullish")) return null;
  const origin = bars[event.breakBarIndex];
  if (!origin || origin.tsEvent !== event.breakTs || !dec(origin.close).eq(event.breakClose)) return null;
  const entryTs = computeBarCloseTs(event.breakTs, timeframe);
  if (origin.tsAvailable > entryTs || event.confirmTs > entryTs ||
      round.firstFillTs == null || round.firstFillTs < entryTs ||
      round.firstFillTs >= computeBarCloseTs(entryTs, timeframe)) return null;

  const visible: BarRecord[] = [];
  for (const bar of bars.slice(event.breakBarIndex, event.breakBarIndex + 4)) {
    if (bar.tsEvent >= now) break;
    if (!bar.isClosed || bar.tsAvailable > now || bar.instrumentId !== instrumentId ||
        bar.timeframe !== timeframe || computeBarCloseTs(bar.tsEvent, timeframe) > now) return null;
    visible.push(bar);
  }
  const point = observeBosFollowThrough(visible, { ...event, breakBarIndex: 0 }, instrument.priceTick).at(-1);
  if (!point || computeBarCloseTs(point.tsEvent, timeframe) !== now) return null;
  const info = { roundId: round.roundId, step: point.step, state: point.state };
  const current = dec(round.currentQty);
  const long = round.direction === "long";
  const stopped = long ? dec(price).lte(round.stopLossPrice) : dec(price).gte(round.stopLossPrice);
  if (stopped || current.lte(0) || dec(round.stopLossPrice).lte(0)) return null;
  if (rules.exitOnInside && point.state === "Inside") {
    return { ...info, kind: "CLOSE_ALL" as const, qty: round.currentQty };
  }
  if (rules.reduceOnWeak && dec(reducedQty).isZero() &&
      round.addOnCount === 0 && current.eq(round.lastEntrySliceQty) &&
      (point.state === "Hold" || point.state === "At level" || point.state === "Inside")) {
    const qty = roundDownToStep(current.div(2), instrument.qtyStep);
    const min = instrument.minQty ?? instrument.qtyStep;
    if (dec(qty).gte(min) && current.minus(qty).gte(min)) {
      return { ...info, kind: "REDUCE_RATIO" as const, qty };
    }
  }
  // A restore is a fresh risk-increasing proposal. Never infer a fill from a reduction request.
  if (rules.restoreOnAdvance && dec(reducedQty).gt(0) && round.addOnCount === 0 &&
      (point.state === "Advance" || point.state === "Reclaim")) {
    if (long ? dec(price).lte(event.levelPrice) : dec(price).gte(event.levelPrice)) return null;
    const profitable = (price: DecimalStr) =>
      long ? dec(price).gt(round.entryAvgPrice) : dec(price).lt(round.entryAvgPrice);
    if (!profitable(visible[point.step]!.close) || !profitable(price)) return null;
    const room = dec(round.lastEntrySliceQty).minus(current);
    const qty = roundDownToStep(room.lt(reducedQty) ? room : dec(reducedQty), instrument.qtyStep);
    if (dec(qty).gte(instrument.minQty ?? instrument.qtyStep)) {
      return { ...info, kind: "ADD_ON_CANDIDATE" as const, qty };
    }
  }
  return null;
}

/** Read-only risk preview for a historical round. No reservation, execution or live credentials. */
export function reviewBosPositionAtOpen(input: Omit<BosPositionInput, "round" | "instrument"> & {
  readonly ledger: TwoPhaseLedger;
  readonly roundId: string;
  readonly instrument: Instrument;
}) {
  const { ledger, roundId, instrument, open } = input;
  const round = ledger.getRound(roundId);
  if (!round || round.mode !== "backtest" || round.closedTs != null) return null;
  const subAccount = ledger.getSubAccount(round.subAccountId);
  if (!subAccount || subAccount.mode !== "backtest") return null;
  const decision = evaluateBosPositionAtOpen({ ...input, round });
  if (decision?.kind !== "ADD_ON_CANDIDATE") return decision;

  const slippageBps = assertDecimalStr("5");
  const preview = (fixedQty: DecimalStr) => evaluateRiskPipeline({
    slippageBps,
    ledger, subAccount, instrument,
    systemMode: "ACTIVE",
    principal: "RESEARCH_SCRIPT",
    healthReader: NOOP_HEALTH_READER,
    nowTs: open.tsEvent,
    marketPrice: open.open,
    createPendingReserve: false,
    plan: {
      subAccountId: round.subAccountId,
      instrumentId: instrument.instrumentId,
      direction: round.direction,
      source: "SCRIPT",
      entryType: "MARKET",
      isAddOn: true,
      targetRoundId: roundId,
      stopLossPrice: round.stopLossPrice,
      sizingMode: "fixed_qty",
      fixedQty,
      leverage: round.leverage,
      marginMode: round.marginMode,
      validUntilTs: computeBarCloseTs(open.tsEvent, open.timeframe),
    },
  });
  const result = { ...decision, kind: "ADD_ON_PREVIEW" as const, requestedQty: decision.qty };
  let verdict = preview(decision.qty);
  const approved = verdict.approvedPlan;
  if (input.rules.limitToInitialRisk && approved) {
    // Keep the actual stop. Charge the residual exit once. The sizer already charges both
    // sides of the new slice, including slippage. Funding is signed income.
    const stop = dec(round.stopLossPrice);
    const change = stop.minus(round.entryAvgPrice);
    const fee = dec(resolveExecutionInstrumentSpec(instrument).defaultTakerFeeRate);
    const exitCost = stop.times(fee.plus(bpsToRate(slippageBps)));
    const residualPnl = (round.direction === "long" ? change : change.negated())
      .minus(exitCost).times(round.currentQty);
    const budget = dec(round.initialRiskAmount).plus(round.realizedPnl).plus(round.netFunding)
      .minus(round.totalFees).minus(round.liquidationPenalty).plus(residualPnl);
    if (budget.lt(approved.riskAmount)) {
      const capped = roundDownToStep(budget.times(approved.qty).div(approved.riskAmount), instrument.qtyStep);
      if (dec(capped).lte(0)) {
        return { ...result, qty: ZERO_DEC, status: "DENY" as const, code: "INITIAL_RISK_EXHAUSTED" };
      }
      verdict = preview(capped);
      if (verdict.approvedPlan && budget.lt(verdict.approvedPlan.riskAmount)) {
        return { ...result, qty: ZERO_DEC, status: "DENY" as const, code: "INITIAL_RISK_EXHAUSTED" };
      }
    }
  }
  const qty = verdict.approvedPlan?.qty ?? ZERO_DEC;
  const resized = verdict.approvedPlan && dec(qty).lt(decision.qty);
  return { ...result, qty, status: resized ? "RESIZE" as const : verdict.status, code: verdict.code };
}
