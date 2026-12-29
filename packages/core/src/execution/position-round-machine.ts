import { randomUUID } from "node:crypto";
import type {
  ApprovedExecutionPlan,
  DecimalStr,
  ExecutionFill,
  ExecutionIntervention,
  ExecutionInterventionReceipt,
  ExecutionOrder,
  Instrument,
  OrderPurpose,
  PositionRound,
  SubAccountConfig,
  TradeJournalEntry,
} from "@talaria/types";
import {
  dec,
  fmtDec,
  ONE_DEC,
  resolveExecutionInstrumentSpec,
  roundDownToStep,
  roundPriceToTick,
  ZERO_DEC,
} from "./decimal-math.js";
import { calculateUnrealizedPnl } from "./leverage-math.js";
import { evaluateStopWideningRisk } from "./risk-guard.js";
import { plannedTargetR } from "./trade-journal.js";
import { utcDayStartTs, type TwoPhaseLedger } from "./two-phase-ledger.js";

export interface CreateRoundFromPlanInput {
  readonly plan: ApprovedExecutionPlan;
  readonly mode: SubAccountConfig["mode"];
  readonly clientOrderId: string;
  readonly orderId?: string;
}

export interface ProcessFillInput {
  readonly roundId: string;
  readonly orderId: string;
  readonly fillPrice: DecimalStr;
  readonly fillQty: DecimalStr;
  readonly fee: DecimalStr;
  readonly feeAsset: string;
  readonly isMaker: boolean;
  readonly exchangeTradeId?: string;
  readonly slippageCost?: DecimalStr;
  readonly latencyDriftCost?: DecimalStr;
  readonly isLiquidation?: boolean;
  readonly liquidationPenalty?: DecimalStr;
  readonly tsUtc: number;
}

export class PositionRoundMachine {
  private readonly ledger: TwoPhaseLedger;

  constructor(ledger: TwoPhaseLedger) {
    this.ledger = ledger;
  }

  openOrPrepareRound(input: CreateRoundFromPlanInput): {
    readonly round: PositionRound;
    readonly entryOrder: ExecutionOrder;
  } {
    const { plan } = input;
    return this.ledger.runInTransaction(() => {
      const existing = this.ledger.getRound(plan.roundId);
      const activeOnInst = this.ledger.listRounds({
        subAccountId: plan.subAccountId,
        instrumentId: plan.instrumentId,
        activeOnly: true,
      });
      if (!plan.isAddOn) {
        if (activeOnInst.length > 0) {
          throw new Error(
            `ACTIVE_ROUND_EXISTS: active round ${activeOnInst[0]!.roundId} already exists for ${plan.subAccountId}/${plan.instrumentId}`,
          );
        }
      } else {
        if (activeOnInst.length === 0) {
          throw new Error(
            `ACTIVE_ROUND_REQUIRED: add-on plan ${plan.planId} requires an active round on ${plan.subAccountId}/${plan.instrumentId}`,
          );
        }
        if (
          !existing ||
          !activeOnInst.some((r) => r.roundId === plan.roundId) ||
          existing.direction !== plan.direction
        ) {
          throw new Error(
            `TARGET_ROUND_MISMATCH: add-on plan ${plan.planId} target round ${plan.roundId} (${plan.direction}) does not match active round ${activeOnInst[0]!.roundId} (${activeOnInst[0]!.direction})`,
          );
        }
        if (!dec(existing.stopLossPrice).eq(plan.stopLossPrice)) {
          throw new Error("ADD_ON_STOP_CHANGED: re-evaluate the add-on against the current round stop");
        }
      }
      const isAddOn = existing !== null && plan.isAddOn;
      const round: PositionRound = isAddOn
        ? {
            ...existing,
            status:
              existing.status === "PENDING_ENTRY"
                ? "PENDING_ENTRY"
                : existing.status === "ACTIVE_UNPROTECTED" ||
                    existing.status === "PARTIALLY_FILLED_UNPROTECTED"
                  ? "PARTIALLY_FILLED_UNPROTECTED"
                  : "PARTIALLY_FILLED_PROTECTED",
            addOnCount: existing.addOnCount + 1,
            plannedRiskAmount: fmtDec(dec(existing.plannedRiskAmount).plus(dec(plan.riskAmount))),
            ledgerSeq: this.ledger.getCurrentSeq(),
          }
        : {
            roundId: plan.roundId,
            subAccountId: plan.subAccountId,
            instrumentId: plan.instrumentId,
            direction: plan.direction,
            mode: input.mode,
            marginMode: plan.marginMode,
            status: "PENDING_ENTRY",
            source: plan.source,
            ...(plan.originDraftId ? { originDraftId: plan.originDraftId } : {}),
            ...(plan.draftId ? { draftId: plan.draftId } : {}),
            ...(plan.snapshotId ? { snapshotId: plan.snapshotId } : {}),
            ...(plan.strategyId ? { strategyId: plan.strategyId } : {}),
            entryAvgPrice: ZERO_DEC,
            plannedEntryPrice: plan.entryPrice,
            currentQty: ZERO_DEC,
            peakQty: ZERO_DEC,
            lastEntrySliceQty: ZERO_DEC,
            addOnCount: 0,
            hasAddOnFill: false,
            stopLossPrice: plan.stopLossPrice,
            initialStopLossPrice: plan.stopLossPrice,
            initialTakeProfitTargets: plan.exitBarriers.takeProfitTargets,
            takeProfitTargets: plan.exitBarriers.takeProfitTargets,
            ...(plan.exitBarriers.trailingStop
              ? { trailingStop: plan.exitBarriers.trailingStop }
              : {}),
            ...(plan.exitBarriers.maxHoldingMs !== undefined
              ? { maxHoldingMs: plan.exitBarriers.maxHoldingMs }
              : {}),
            openedTs: plan.tsDecision,
            leverage: plan.leverage,
            lockedMargin: ZERO_DEC,
            plannedRiskAmount: plan.riskAmount,
            initialRiskAmount: plan.riskAmount,
            realizedPnl: ZERO_DEC,
            unrealizedPnl: ZERO_DEC,
            totalFees: ZERO_DEC,
            netFunding: ZERO_DEC,
            liquidationPenalty: ZERO_DEC,
            slippageCost: ZERO_DEC,
            latencyDriftCost: ZERO_DEC,
            interventionCount: 0,
            complianceStatus: "COMPLIANT",
            ledgerSeq: plan.ledgerSeq,
          };

      this.ledger.saveRound(round, plan.tsDecision);

      const entryOrder: ExecutionOrder = {
        orderId: input.orderId ?? `ord-${randomUUID()}`,
        clientOrderId: input.clientOrderId,
        subAccountId: plan.subAccountId,
        roundId: plan.roundId,
        planId: plan.planId,
        instrumentId: plan.instrumentId,
        side: plan.direction === "long" ? "BUY" : "SELL",
        type: plan.entryType,
        purpose: isAddOn ? "ADD_ON" : "ENTRY",
        ...(plan.originDraftId ? { originDraftId: plan.originDraftId } : {}),
        status: "OPEN",
        ...(plan.entryType === "STOP_MARKET"
          ? { stopPrice: plan.entryPrice }
          : plan.entryType !== "MARKET"
            ? { price: plan.entryPrice }
            : {}),
        requestedQty: plan.qty,
        filledQty: ZERO_DEC,
        fee: ZERO_DEC,
        feeAsset: "USDT",
        reduceOnly: false,
        postOnly: plan.entryType === "POST_ONLY",
        createdTs: plan.tsDecision,
        updatedTs: plan.tsDecision,
      };
      this.ledger.saveOrder(entryOrder);

      return { round, entryOrder };
    });
  }

  recordFill(input: ProcessFillInput & { readonly subAccount: SubAccountConfig; readonly pendingTransferId?: string }): {
    readonly round: PositionRound;
    readonly order: ExecutionOrder;
    readonly fill: ExecutionFill;
    readonly journalEntry?: TradeJournalEntry;
    readonly protectiveStopNeeded: boolean;
  } {
    return this.ledger.runInTransaction(() => {
      const round = this.ledger.getRound(input.roundId);
      const order = this.ledger.getOrder(input.orderId);
      if (!round || !order) {
        throw new Error(`Missing round (${input.roundId}) or order (${input.orderId})`);
      }

      const isEntryOrder = order.purpose === "ENTRY" || order.purpose === "ADD_ON";
      if (
        !isEntryOrder &&
        (round.status === "CLOSED" ||
          round.status === "CANCELLED" ||
          round.status === "LIQUIDATED" ||
          dec(round.currentQty).lte("0"))
      ) {
        throw new Error(
          `ROUND_ALREADY_CLOSED: cannot record exit fill on round ${round.roundId} (${round.status})`,
        );
      }

      const fillQtyDec = dec(input.fillQty);
      const fillPriceDec = dec(input.fillPrice);
      const feeDec = dec(input.fee);
      const quoteQty = fmtDec(fillQtyDec.times(fillPriceDec));
      const newOrderFilled = dec(order.filledQty).plus(fillQtyDec);
      const orderRequested = dec(order.requestedQty);
      const prevOrderAvg = order.avgFillPrice ? dec(order.avgFillPrice) : dec("0");
      const prevOrderFilled = dec(order.filledQty);
      const newOrderAvg = newOrderFilled.gt("0")
        ? prevOrderAvg.times(prevOrderFilled).plus(fillPriceDec.times(fillQtyDec)).dividedBy(newOrderFilled)
        : dec("0");

      const updatedOrder: ExecutionOrder = {
        ...order,
        filledQty: fmtDec(newOrderFilled),
        avgFillPrice: fmtDec(newOrderAvg),
        fee: fmtDec(dec(order.fee).plus(feeDec)),
        feeAsset: input.feeAsset,
        status: newOrderFilled.gte(orderRequested) ? "FILLED" : "PARTIALLY_FILLED",
        updatedTs: input.tsUtc,
      };
      this.ledger.saveOrder(updatedOrder);

      let realizedSlicePnl = dec("0");
      let updatedRound: PositionRound;
      let journalEntry: TradeJournalEntry | undefined;
      let protectiveStopNeeded = false;

      if (isEntryOrder) {
        const prevQty = dec(round.currentQty);
        const prevAvg = dec(round.entryAvgPrice);
        const nextQty = prevQty.plus(fillQtyDec);
        const nextAvg = nextQty.gt("0")
          ? prevAvg.times(prevQty).plus(fillPriceDec.times(fillQtyDec)).dividedBy(nextQty)
          : dec("0");

        const sliceMargin = fillQtyDec.times(fillPriceDec).dividedBy(dec(String(round.leverage))).toDecimalPlaces(12);
        const sliceMarginStr = fmtDec(sliceMargin);

        if (input.pendingTransferId) {
          const pendingTransfer = this.ledger.getTransfer(input.pendingTransferId);
          const keepRemainderPending = updatedOrder.status === "PARTIALLY_FILLED";
          if (pendingTransfer && pendingTransfer.status === "pending") {
            const feePositive = feeDec.gt("0") ? fmtDec(feeDec) : ZERO_DEC;
            const rebateAmt = feeDec.lt("0") ? fmtDec(feeDec.abs()) : ZERO_DEC;
            this.ledger.postPendingReserve({
              transferId: input.pendingTransferId,
              lockMarginAmount: sliceMarginStr,
              feeAmount: feePositive,
              rebateAmount: rebateAmt,
              orderId: updatedOrder.orderId,
              tsUtc: input.tsUtc,
              keepRemainderPending,
            });
          } else {
            // Subsequent fill when no pending reserve remains: settle margin & fee directly from available
            const extraReserve = sliceMargin.plus(feeDec.gt("0") ? feeDec : dec("0"));
            if (extraReserve.gt("0")) {
              const pend = this.ledger.createPendingReserve({
                subAccountId: round.subAccountId,
                venue: input.subAccount.venue,
                asset: input.subAccount.quoteAsset,
                purpose: "PARTIAL_ENTRY_SLICE",
                roundId: round.roundId,
                orderId: updatedOrder.orderId,
                amount: fmtDec(extraReserve),
                expiresAtTs: input.tsUtc + 60_000,
                tsUtc: input.tsUtc,
              });
              this.ledger.postPendingReserve({
                transferId: pend.transferId,
                lockMarginAmount: sliceMarginStr,
                feeAmount: feeDec.gt("0") ? fmtDec(feeDec) : ZERO_DEC,
                rebateAmount: feeDec.lt("0") ? fmtDec(feeDec.abs()) : ZERO_DEC,
                orderId: updatedOrder.orderId,
                tsUtc: input.tsUtc,
              });
            }
          }
        }

        const nextStatus: PositionRound["status"] =
          updatedOrder.status === "FILLED" ? "ACTIVE_PROTECTED" : "PARTIALLY_FILLED_PROTECTED";
        protectiveStopNeeded = true;

        updatedRound = {
          ...round,
          status: nextStatus,
          entryAvgPrice: fmtDec(nextAvg),
          ...(order.purpose === "ADD_ON" && fillQtyDec.gt("0") ? {
            hasAddOnFill: true,
            ...(order.originDraftId ? {
              source: "HUMAN" as const,
              originDraftId: round.originDraftId ?? order.originDraftId,
              editedAddOnDraftIds: [...new Set([...(round.editedAddOnDraftIds ?? []), order.originDraftId])],
            } : {}),
          } : {}),
          currentQty: fmtDec(nextQty),
          peakQty: dec(round.peakQty).gt(nextQty) ? round.peakQty : fmtDec(nextQty),
          lastEntrySliceQty: fillQtyDec.gt("0") ? fmtDec(fillQtyDec) : round.lastEntrySliceQty,
          firstFillTs: round.firstFillTs ?? input.tsUtc,
          trailingAnchorPrice: round.trailingAnchorPrice ?? fmtDec(fillPriceDec),
          lockedMargin: fmtDec(dec(round.lockedMargin).plus(sliceMargin)),
          totalFees: fmtDec(dec(round.totalFees).plus(feeDec)),
          slippageCost: fmtDec(dec(round.slippageCost).plus(dec(input.slippageCost ?? ZERO_DEC))),
          latencyDriftCost: fmtDec(
            dec(round.latencyDriftCost).plus(dec(input.latencyDriftCost ?? ZERO_DEC)),
          ),
          ledgerSeq: this.ledger.getCurrentSeq(),
        };
      } else {
        // Exit fill
        const prevQty = dec(round.currentQty);
        const closeQty = fillQtyDec.gt(prevQty) ? prevQty : fillQtyDec;
        const entryAvg = dec(round.entryAvgPrice);
        const priceDiff =
          round.direction === "long" ? fillPriceDec.minus(entryAvg) : entryAvg.minus(fillPriceDec);
        realizedSlicePnl = priceDiff.times(closeQty);

        const prevLocked = dec(round.lockedMargin);
        const isFullExit = closeQty.gte(prevQty);
        const releasedMargin = isFullExit
          ? prevLocked
          : prevLocked.times(closeQty).dividedBy(prevQty).toDecimalPlaces(12);
        const remainingLocked = prevLocked.minus(releasedMargin);
        const remainingQty = prevQty.minus(closeQty);

        const liqPenalty = dec(input.liquidationPenalty ?? ZERO_DEC);
        this.ledger.settlePositionClose({
          subAccountId: round.subAccountId,
          venue: input.subAccount.venue,
          asset: input.subAccount.quoteAsset,
          roundId: round.roundId,
          orderId: updatedOrder.orderId,
          releasedMargin: fmtDec(releasedMargin),
          grossPnl: fmtDec(realizedSlicePnl),
          feeAmount: feeDec.gt("0") ? fmtDec(feeDec) : ZERO_DEC,
          rebateAmount: feeDec.lt("0") ? fmtDec(feeDec.abs()) : ZERO_DEC,
          liquidationPenalty: fmtDec(liqPenalty),
          tsUtc: input.tsUtc,
        });

        const totalFees = dec(round.totalFees).plus(feeDec);
        const totalRealized = dec(round.realizedPnl).plus(realizedSlicePnl);
        const totalLiqPenalty = dec(round.liquidationPenalty).plus(liqPenalty);
        const isClosed = remainingQty.lte("0");
        const finalStatus: PositionRound["status"] = isClosed
          ? input.isLiquidation
            ? "LIQUIDATED"
            : "CLOSED"
          : "EXITING";

        updatedRound = {
          ...round,
          status: finalStatus,
          currentQty: isClosed ? ZERO_DEC : fmtDec(remainingQty),
          lockedMargin: isClosed ? ZERO_DEC : fmtDec(remainingLocked),
          realizedPnl: fmtDec(totalRealized),
          unrealizedPnl: ZERO_DEC,
          totalFees: fmtDec(totalFees),
          liquidationPenalty: fmtDec(totalLiqPenalty),
          slippageCost: fmtDec(dec(round.slippageCost).plus(dec(input.slippageCost ?? ZERO_DEC))),
          latencyDriftCost: fmtDec(
            dec(round.latencyDriftCost).plus(dec(input.latencyDriftCost ?? ZERO_DEC)),
          ),
          ...(isClosed ? { closedTs: input.tsUtc } : {}),
          ledgerSeq: this.ledger.getCurrentSeq(),
        };

        if (isClosed) {
          const netPnl = totalRealized
            .minus(totalFees)
            .plus(dec(round.netFunding))
            .minus(totalLiqPenalty);

          // Update sub-account risk stats (consecutive losses, daily PnL, peak equity)
          const stats = this.ledger.getSubAccountRiskStats(round.subAccountId, input.tsUtc);
          const nextConsecutive = netPnl.lt("0") ? stats.consecutiveLosses + 1 : 0;
          const walletTotal = dec(
            this.ledger.getAccountWalletTotal(
              round.subAccountId,
              input.subAccount.venue,
              input.subAccount.quoteAsset,
            ),
          );
          const nextPeak = dec(stats.peakEquity).gt(walletTotal)
            ? stats.peakEquity
            : fmtDec(walletTotal);
          const nextDailyPnl = fmtDec(dec(stats.dailyPnl).plus(netPnl));
          this.ledger.updateSubAccountRiskStats(round.subAccountId, {
            consecutiveLosses: nextConsecutive,
            peakEquity: nextPeak,
            dailyPnl: nextDailyPnl,
            dailyResetTs: utcDayStartTs(input.tsUtc),
            updatedTs: input.tsUtc,
          });

          const initRisk = dec(updatedRound.initialRiskAmount);
          const actualR = initRisk.gt("0") ? netPnl.dividedBy(initRisk) : dec("0");
          journalEntry = this.ledger.saveJournalEntry({
            journalId: `tj-${updatedRound.roundId}`,
            subAccountId: updatedRound.subAccountId,
            roundId: updatedRound.roundId,
            instrumentId: updatedRound.instrumentId,
            direction: updatedRound.direction,
            source: updatedRound.source,
            ...(updatedRound.editedAddOnDraftIds ? { editedAddOnDraftIds: updatedRound.editedAddOnDraftIds } : {}),
            ...(updatedRound.originDraftId ? { originDraftId: updatedRound.originDraftId } : {}),
            ...(updatedRound.draftId ? { draftId: updatedRound.draftId } : {}),
            ...(updatedRound.snapshotId ? { snapshotId: updatedRound.snapshotId } : {}),
            complianceStatus: updatedRound.complianceStatus,
            plannedR: plannedTargetR(updatedRound),
            actualR: fmtDec(actualR),
            plannedCounterfactualR: updatedRound.complianceStatus === "COMPLIANT" ? fmtDec(actualR) : null,
            complianceLeakageR: null,
            realizedNetPnl: fmtDec(netPnl),
            interventionCount: updatedRound.interventionCount,
            interventionsSummary:
              updatedRound.complianceStatus === "COMPLIANT"
                ? "Executed per plan"
                : `Compliance variance: ${updatedRound.complianceStatus}`,
            openedTs: updatedRound.openedTs,
            closedTs: input.tsUtc,
          });
        }
      }

      const fill: ExecutionFill = {
        fillId: `fill-${randomUUID()}`,
        orderId: updatedOrder.orderId,
        clientOrderId: updatedOrder.clientOrderId,
        ...(input.exchangeTradeId ? { exchangeTradeId: input.exchangeTradeId } : {}),
        subAccountId: round.subAccountId,
        roundId: round.roundId,
        instrumentId: round.instrumentId,
        side: updatedOrder.side,
        price: input.fillPrice,
        qty: input.fillQty,
        quoteQty,
        fee: input.fee,
        feeAsset: input.feeAsset,
        isMaker: input.isMaker,
        realizedPnl: fmtDec(realizedSlicePnl),
        tsUtc: input.tsUtc,
      };
      this.ledger.saveFill(fill);
      this.ledger.saveRound(updatedRound, input.tsUtc);

      return {
        round: updatedRound,
        order: updatedOrder,
        fill,
        ...(journalEntry ? { journalEntry } : {}),
        protectiveStopNeeded,
      };
    });
  }

  evaluateTrailingStopUpdate(params: {
    readonly round: PositionRound;
    readonly instrument: Instrument;
    readonly currentHigh: DecimalStr;
    readonly currentLow: DecimalStr;
  }): PositionRound | null {
    const { round, instrument } = params;
    if (
      !round.trailingStop?.enabled ||
      dec(round.currentQty).lte("0") ||
      (round.status !== "ACTIVE_PROTECTED" &&
        round.status !== "PARTIALLY_FILLED_PROTECTED" &&
        round.status !== "EXITING")
    ) {
      return null;
    }
    const entry = dec(round.entryAvgPrice);
    const initStop = dec(round.initialStopLossPrice);
    const rUnitDist = entry.minus(initStop).abs();
    if (rUnitDist.lte("0")) {
      return null;
    }

    const activationR = dec(round.trailingStop.activationR ?? ONE_DEC);
    const callbackRate = dec(round.trailingStop.callbackPct ?? "1").dividedBy(dec("100"));
    const prevAnchor = dec(round.trailingAnchorPrice ?? round.entryAvgPrice);
    const curStop = dec(round.stopLossPrice);

    if (round.direction === "long") {
      const high = dec(params.currentHigh);
      const nextAnchor = high.gt(prevAnchor) ? high : prevAnchor;
      const reachedR = nextAnchor.minus(entry).dividedBy(rUnitDist);
      if (reachedR.lt(activationR)) {
        return null;
      }
      const breakevenFloor = roundPriceToTick(entry, instrument.priceTick, "ceil");
      const candidateRaw = nextAnchor.times(dec("1").minus(callbackRate));
      const candidateTick = roundPriceToTick(candidateRaw, instrument.priceTick, "floor");
      if (dec(candidateTick).gte(dec(breakevenFloor)) && dec(candidateTick).gt(curStop)) {
        return {
          ...round,
          stopLossPrice: candidateTick,
          trailingAnchorPrice: fmtDec(nextAnchor),
        };
      }
    } else {
      const low = dec(params.currentLow);
      const nextAnchor = low.lt(prevAnchor) ? low : prevAnchor;
      const reachedR = entry.minus(nextAnchor).dividedBy(rUnitDist);
      if (reachedR.lt(activationR)) {
        return null;
      }
      const breakevenCeil = roundPriceToTick(entry, instrument.priceTick, "floor");
      const candidateRaw = nextAnchor.times(dec("1").plus(callbackRate));
      const candidateTick = roundPriceToTick(candidateRaw, instrument.priceTick, "ceil");
      if (dec(candidateTick).lte(dec(breakevenCeil)) && dec(candidateTick).lt(curStop)) {
        return {
          ...round,
          stopLossPrice: candidateTick,
          trailingAnchorPrice: fmtDec(nextAnchor),
        };
      }
    }
    return null;
  }

  isTimeStopTriggered(round: PositionRound, nowTs: number): boolean {
    if (
      !round.maxHoldingMs ||
      !round.firstFillTs ||
      dec(round.currentQty).lte("0") ||
      round.status === "CLOSED" ||
      round.status === "CANCELLED" ||
      round.status === "LIQUIDATED"
    ) {
      return false;
    }
    return nowTs - round.firstFillTs >= round.maxHoldingMs;
  }

  applyIntervention(params: {
    readonly intervention: ExecutionIntervention;
    readonly instrument: Instrument;
    readonly subAccount: SubAccountConfig;
    readonly markPrice: DecimalStr;
    readonly accountEquity: DecimalStr;
    readonly allowLiveTrading?: boolean;
    readonly deferFinalReceipt?: boolean;
    readonly preBoundStop?: {
      readonly stopClientOrderId: string;
      readonly pendingStopOrderId: string;
      readonly previousStopClientOrderId?: string;
      readonly previousVenueStopOrderId?: string;
    };
  }): {
    readonly receipt: ExecutionInterventionReceipt;
    readonly exitOrderSpec?: {
      readonly purpose: OrderPurpose;
      readonly qty: DecimalStr;
    };
    readonly cancelPendingEntryOrders?: boolean;
    readonly stopUpdated?: boolean;
    readonly deferredIntent?: boolean;
    readonly previousRound?: PositionRound;
    readonly pendingStopOrder?: ExecutionOrder;
  } {
    const {
      intervention,
      instrument,
      subAccount,
      markPrice,
      accountEquity,
      allowLiveTrading,
      deferFinalReceipt,
      preBoundStop,
    } = params;
    const existingIntent = this.ledger.getInterventionIntent(intervention.commandId);
    if (existingIntent) {
      if (existingIntent.receipt) {
        return { receipt: existingIntent.receipt };
      }
      if (existingIntent.phase === "PENDING" || existingIntent.phase === "UNKNOWN") {
        return {
          receipt: {
            commandId: intervention.commandId,
            roundId: existingIntent.roundId,
            kind: intervention.kind,
            status: "REJECTED",
            message: `INTERVENTION_${existingIntent.phase}: ${existingIntent.message ?? "intervention awaiting venue outcome; reconcile first"}`,
            ledgerSeq: this.ledger.getCurrentSeq(),
            ...(existingIntent.previousRound ? { round: existingIntent.previousRound } : {}),
          },
        };
      }
    }
    const existingReceipt = this.ledger.getInterventionReceipt(intervention.commandId);
    if (existingReceipt) {
      return { receipt: existingReceipt };
    }

    if (allowLiveTrading === false && subAccount.mode === "live") {
      return {
        receipt: {
          commandId: intervention.commandId,
          roundId: intervention.roundId,
          kind: intervention.kind,
          status: "REJECTED",
          message: `LIVE_TRADING_DISABLED: live intervention is disabled (allowLiveTrading=false) for sub-account '${subAccount.subAccountId}'`,
          ledgerSeq: this.ledger.getCurrentSeq(),
        },
      };
    }

    const round = this.ledger.getRound(intervention.roundId);
    if (!round) {
      const receipt: ExecutionInterventionReceipt = {
        commandId: intervention.commandId,
        roundId: intervention.roundId,
        kind: intervention.kind,
        status: "COMMAND_STALE",
        message: `Round ${intervention.roundId} not found`,
        ledgerSeq: this.ledger.getCurrentSeq(),
      };
      this.ledger.saveInterventionReceipt(subAccount.subAccountId, receipt, intervention.tsUtc);
      this.ledger.saveInterventionIntent({
        commandId: intervention.commandId,
        subAccountId: subAccount.subAccountId,
        roundId: intervention.roundId,
        phase: "COMMAND_STALE",
        receipt,
        message: receipt.message,
        tsUtc: intervention.tsUtc,
      });
      return { receipt };
    }

    if (
      round.status === "CLOSED" ||
      round.status === "CANCELLED" ||
      round.status === "LIQUIDATED"
    ) {
      const receipt: ExecutionInterventionReceipt = {
        commandId: intervention.commandId,
        roundId: round.roundId,
        kind: intervention.kind,
        status: "COMMAND_STALE",
        message: `Round ${round.roundId} already in terminal state ${round.status}`,
        ledgerSeq: this.ledger.getCurrentSeq(),
        round,
      };
      this.ledger.saveInterventionReceipt(subAccount.subAccountId, receipt, intervention.tsUtc);
      this.ledger.saveInterventionIntent({
        commandId: intervention.commandId,
        subAccountId: subAccount.subAccountId,
        roundId: round.roundId,
        phase: "COMMAND_STALE",
        receipt,
        message: receipt.message,
        tsUtc: intervention.tsUtc,
      });
      return { receipt };
    }

    if (intervention.basedOnLedgerSeq < round.ledgerSeq) {
      const receipt: ExecutionInterventionReceipt = {
        commandId: intervention.commandId,
        roundId: round.roundId,
        kind: intervention.kind,
        status: "COMMAND_STALE",
        message: `Stale command basedOnLedgerSeq=${intervention.basedOnLedgerSeq} < round.ledgerSeq=${round.ledgerSeq}`,
        ledgerSeq: this.ledger.getCurrentSeq(),
        round,
      };
      this.ledger.saveInterventionReceipt(subAccount.subAccountId, receipt, intervention.tsUtc);
      this.ledger.saveInterventionIntent({
        commandId: intervention.commandId,
        subAccountId: subAccount.subAccountId,
        roundId: round.roundId,
        phase: "COMMAND_STALE",
        receipt,
        message: receipt.message,
        tsUtc: intervention.tsUtc,
      });
      return { receipt };
    }

    const recordAndReturn = (
      receipt: ExecutionInterventionReceipt,
      extra?: {
        readonly exitOrderSpec?: { readonly purpose: OrderPurpose; readonly qty: DecimalStr };
        readonly cancelPendingEntryOrders?: boolean;
        readonly stopUpdated?: boolean;
        readonly transitionalRound?: PositionRound;
      },
    ) => {
      const requiresVenueAction = Boolean(
        extra?.exitOrderSpec || extra?.cancelPendingEntryOrders || extra?.stopUpdated,
      );
      const { transitionalRound, ...publicExtra } = extra ?? {};
      if (deferFinalReceipt && receipt.status === "APPLIED" && requiresVenueAction) {
        const previousReserves = this.ledger.listTransfers({
          roundId: round.roundId,
          status: "pending",
          limit: 200,
        });
        const cancelClientOrderIds = extra?.cancelPendingEntryOrders
          ? this.ledger
              .listOrders({ roundId: round.roundId, activeOnly: true })
              .filter((o) => o.purpose === "ENTRY" || o.purpose === "ADD_ON")
              .map((o) => o.clientOrderId)
          : undefined;
        const existingHardStop = extra?.stopUpdated
          ? this.ledger
              .listOrders({ roundId: round.roundId, activeOnly: true })
              .find((o) => o.purpose === "HARD_STOP" && o.status !== "PENDING_SUBMIT")
          : undefined;
        const previousStopClientOrderId =
          preBoundStop?.previousStopClientOrderId ?? existingHardStop?.clientOrderId;
        const previousVenueStopOrderId =
          preBoundStop?.previousVenueStopOrderId ?? round.venueStopOrderId;
        let pendingStopOrder: ExecutionOrder | undefined;
        if (
          extra?.stopUpdated &&
          transitionalRound &&
          dec(transitionalRound.currentQty).gt("0") &&
          preBoundStop
        ) {
          pendingStopOrder = {
            orderId: preBoundStop.pendingStopOrderId,
            clientOrderId: preBoundStop.stopClientOrderId,
            subAccountId: transitionalRound.subAccountId,
            roundId: transitionalRound.roundId,
            instrumentId: transitionalRound.instrumentId,
            side: transitionalRound.direction === "long" ? "SELL" : "BUY",
            type: "STOP_MARKET",
            purpose: "HARD_STOP",
            status: "PENDING_SUBMIT",
            stopPrice: transitionalRound.stopLossPrice,
            requestedQty: transitionalRound.currentQty,
            filledQty: ZERO_DEC,
            fee: ZERO_DEC,
            feeAsset: instrument.quoteAsset,
            reduceOnly: true,
            postOnly: false,
            createdTs: intervention.tsUtc,
            updatedTs: intervention.tsUtc,
          };
        }
        // Persist pre-intervention snapshot + bound pending stop + PENDING intent + transitional round atomically.
        this.ledger.runInTransaction(() => {
          if (pendingStopOrder) {
            this.ledger.saveOrder(pendingStopOrder);
          }
          this.ledger.saveInterventionIntent({
            commandId: receipt.commandId,
            subAccountId: subAccount.subAccountId,
            roundId: receipt.roundId,
            phase: "PENDING",
            kind: intervention.kind,
            previousRound: round,
            previousReserves,
            action: {
              kind: intervention.kind,
              ...(extra?.cancelPendingEntryOrders ? { cancelPendingEntryOrders: true } : {}),
              ...(cancelClientOrderIds && cancelClientOrderIds.length > 0
                ? { cancelClientOrderIds }
                : {}),
              ...(extra?.exitOrderSpec ? { exitOrderSpec: extra.exitOrderSpec } : {}),
              ...(extra?.stopUpdated ? { stopUpdated: true } : {}),
              ...(pendingStopOrder ? { stopClientOrderId: pendingStopOrder.clientOrderId } : {}),
              ...(previousStopClientOrderId ? { previousStopClientOrderId } : {}),
              ...(extra?.stopUpdated && previousVenueStopOrderId
                ? { previousVenueStopOrderId }
                : {}),
            },
            message: receipt.message,
            tsUtc: intervention.tsUtc,
          });
          if (transitionalRound) {
            this.ledger.saveRound(transitionalRound, intervention.tsUtc);
          }
        });
        return {
          receipt,
          ...publicExtra,
          deferredIntent: true,
          previousRound: round,
          ...(pendingStopOrder ? { pendingStopOrder } : {}),
        };
      }
      this.ledger.runInTransaction(() => {
        if (transitionalRound) {
          this.ledger.saveRound(transitionalRound, intervention.tsUtc);
        }
        this.ledger.saveInterventionReceipt(subAccount.subAccountId, receipt, intervention.tsUtc);
        this.ledger.saveInterventionIntent({
          commandId: receipt.commandId,
          subAccountId: subAccount.subAccountId,
          roundId: receipt.roundId,
          phase: receipt.status,
          kind: intervention.kind,
          receipt,
          previousRound: round,
          message: receipt.message,
          tsUtc: intervention.tsUtc,
        });
      });
      return { receipt, ...publicExtra };
    };

    const curStop = dec(round.stopLossPrice);
    const mark = dec(markPrice);

    switch (intervention.kind) {
      case "TIGHTEN_STOP": {
        if (!intervention.newStopLossPrice) {
          return recordAndReturn({
            commandId: intervention.commandId,
            roundId: round.roundId,
            kind: intervention.kind,
            status: "REJECTED",
            message: "TIGHTEN_STOP requires newStopLossPrice",
            ledgerSeq: this.ledger.getCurrentSeq(),
            round,
          });
        }
        const alignedSl = roundPriceToTick(
          dec(intervention.newStopLossPrice),
          instrument.priceTick,
          "nearest",
        );
        const newSl = dec(alignedSl);
        if (newSl.eq(curStop)) {
          return recordAndReturn({
            commandId: intervention.commandId,
            roundId: round.roundId,
            kind: intervention.kind,
            status: "NOOP",
            message: "Stop loss unchanged",
            ledgerSeq: this.ledger.getCurrentSeq(),
            round,
          });
        }
        const isTighter =
          round.direction === "long"
            ? newSl.gt(curStop) && newSl.lt(mark)
            : newSl.lt(curStop) && newSl.gt(mark);
        if (!isTighter) {
          return recordAndReturn({
            commandId: intervention.commandId,
            roundId: round.roundId,
            kind: intervention.kind,
            status: "REJECTED",
            message: `TIGHTEN_STOP violates monotonic risk reduction (${alignedSl} vs current ${round.stopLossPrice}, mark=${markPrice})`,
            ledgerSeq: this.ledger.getCurrentSeq(),
            round,
          });
        }
        const updated: PositionRound = {
          ...round,
          stopLossPrice: alignedSl,
          interventionCount: round.interventionCount + 1,
          ledgerSeq: this.ledger.getCurrentSeq(),
        };
        return recordAndReturn(
          {
            commandId: intervention.commandId,
            roundId: round.roundId,
            kind: intervention.kind,
            status: "APPLIED",
            message: `Stop tightened to ${alignedSl}`,
            ledgerSeq: updated.ledgerSeq,
            round: updated,
          },
          { stopUpdated: true, transitionalRound: updated },
        );
      }

      case "MOVE_TO_BREAKEVEN": {
        if (dec(round.currentQty).lte("0")) {
          return recordAndReturn({
            commandId: intervention.commandId,
            roundId: round.roundId,
            kind: intervention.kind,
            status: "REJECTED",
            message: "Cannot move stop to breakeven before entry fill",
            ledgerSeq: this.ledger.getCurrentSeq(),
            round,
          });
        }
        const entry = dec(round.entryAvgPrice);
        const initRiskPerUnit = entry.minus(dec(round.initialStopLossPrice)).abs();
        const currentProfitPerUnit =
          round.direction === "long" ? mark.minus(entry) : entry.minus(mark);
        const currentR = initRiskPerUnit.gt("0")
          ? currentProfitPerUnit.dividedBy(initRiskPerUnit)
          : dec("0");

        if (currentR.lt(dec(subAccount.minProfitRForBreakeven))) {
          return recordAndReturn({
            commandId: intervention.commandId,
            roundId: round.roundId,
            kind: intervention.kind,
            status: "REJECTED",
            message: `Premature breakeven blocked: current ${fmtDec(currentR)}R < minProfitRForBreakeven ${subAccount.minProfitRForBreakeven}R`,
            ledgerSeq: this.ledger.getCurrentSeq(),
            round,
          });
        }
        const spec = resolveExecutionInstrumentSpec(instrument);
        const rtFeeBuffer = entry.times(dec(spec.defaultTakerFeeRate).times(dec("2")));
        const breakevenRaw =
          round.direction === "long" ? entry.plus(rtFeeBuffer) : entry.minus(rtFeeBuffer);
        const breakevenPx = roundPriceToTick(
          breakevenRaw,
          instrument.priceTick,
          round.direction === "long" ? "ceil" : "floor",
        );
        const alreadyBeyond =
          round.direction === "long"
            ? curStop.gte(dec(breakevenPx))
            : curStop.lte(dec(breakevenPx));
        if (alreadyBeyond) {
          return recordAndReturn({
            commandId: intervention.commandId,
            roundId: round.roundId,
            kind: intervention.kind,
            status: "NOOP",
            message: `Stop ${round.stopLossPrice} is already at or beyond breakeven ${breakevenPx}`,
            ledgerSeq: this.ledger.getCurrentSeq(),
            round,
          });
        }
        const updated: PositionRound = {
          ...round,
          stopLossPrice: breakevenPx,
          interventionCount: round.interventionCount + 1,
          ledgerSeq: this.ledger.getCurrentSeq(),
        };
        return recordAndReturn(
          {
            commandId: intervention.commandId,
            roundId: round.roundId,
            kind: intervention.kind,
            status: "APPLIED",
            message: `Stop moved to fee-adjusted breakeven ${breakevenPx}`,
            ledgerSeq: updated.ledgerSeq,
            round: updated,
          },
          { stopUpdated: true, transitionalRound: updated },
        );
      }

      case "CANCEL_ENTRY": {
        const orders = this.ledger.listOrders({ roundId: round.roundId, activeOnly: true });
        const openEntries = orders.filter(
          (o) => o.purpose === "ENTRY" || o.purpose === "ADD_ON",
        );
        if (openEntries.length === 0) {
          return recordAndReturn({
            commandId: intervention.commandId,
            roundId: round.roundId,
            kind: intervention.kind,
            status: "NOOP",
            message: "No open entry orders to cancel",
            ledgerSeq: this.ledger.getCurrentSeq(),
            round,
          });
        }
        const nextStatus: PositionRound["status"] = dec(round.currentQty).gt("0")
          ? round.status === "ACTIVE_UNPROTECTED" ||
            round.status === "PARTIALLY_FILLED_UNPROTECTED" ||
            !round.venueStopOrderId
            ? "ACTIVE_UNPROTECTED"
            : "ACTIVE_PROTECTED"
          : "CANCELLED";
        const updated: PositionRound = {
          ...round,
          status: nextStatus,
          ...(nextStatus === "CANCELLED" ? { closedTs: intervention.tsUtc } : {}),
          interventionCount: round.interventionCount + 1,
          ledgerSeq: this.ledger.getCurrentSeq(),
        };
        return recordAndReturn(
          {
            commandId: intervention.commandId,
            roundId: round.roundId,
            kind: intervention.kind,
            status: "APPLIED",
            message: `Cancelled ${openEntries.length} open entry order(s)`,
            ledgerSeq: updated.ledgerSeq,
            round: updated,
          },
          { cancelPendingEntryOrders: true, transitionalRound: updated },
        );
      }

      case "REDUCE_RATIO": {
        const curQty = dec(round.currentQty);
        if (curQty.lte("0")) {
          return recordAndReturn({
            commandId: intervention.commandId,
            roundId: round.roundId,
            kind: intervention.kind,
            status: "REJECTED",
            message: "No active filled quantity to reduce",
            ledgerSeq: this.ledger.getCurrentSeq(),
            round,
          });
        }
        const ratioPct = dec(intervention.reduceRatioPct ?? "50");
        if (ratioPct.lte("0") || ratioPct.gt("100")) {
          return recordAndReturn({
            commandId: intervention.commandId,
            roundId: round.roundId,
            kind: intervention.kind,
            status: "REJECTED",
            message: "reduceRatioPct must be in (0, 100]",
            ledgerSeq: this.ledger.getCurrentSeq(),
            round,
          });
        }
        const rawReduce = curQty.times(ratioPct.dividedBy(dec("100")));
        const reduceQty =
          ratioPct.eq("100")
            ? fmtDec(curQty)
            : roundDownToStep(rawReduce, instrument.qtyStep);
        if (dec(reduceQty).lte("0")) {
          return recordAndReturn({
            commandId: intervention.commandId,
            roundId: round.roundId,
            kind: intervention.kind,
            status: "REJECTED",
            message: "Computed reduce qty below qtyStep",
            ledgerSeq: this.ledger.getCurrentSeq(),
            round,
          });
        }
        const updated: PositionRound = {
          ...round,
          status: "EXITING",
          interventionCount: round.interventionCount + 1,
          complianceStatus:
            round.complianceStatus === "COMPLIANT"
              ? "VIOLATION_PREMATURE_EXIT"
              : round.complianceStatus,
          ledgerSeq: this.ledger.getCurrentSeq(),
        };
        return recordAndReturn(
          {
            commandId: intervention.commandId,
            roundId: round.roundId,
            kind: intervention.kind,
            status: "APPLIED",
            message: `Submitting reduce order for ${reduceQty}`,
            ledgerSeq: updated.ledgerSeq,
            round: updated,
          },
          { exitOrderSpec: { purpose: "INTERVENTION_REDUCE", qty: reduceQty }, transitionalRound: updated },
        );
      }

      case "CLOSE_ALL": {
        const curQty = dec(round.currentQty);
        if (curQty.lte("0")) {
          const updated: PositionRound = {
            ...round,
            status: "CANCELLED",
            closedTs: intervention.tsUtc,
            interventionCount: round.interventionCount + 1,
            ledgerSeq: this.ledger.getCurrentSeq(),
          };
          return recordAndReturn(
            {
              commandId: intervention.commandId,
              roundId: round.roundId,
              kind: intervention.kind,
              status: "APPLIED",
              message: "Cancelled unfilled round",
              ledgerSeq: updated.ledgerSeq,
              round: updated,
            },
            { cancelPendingEntryOrders: true, transitionalRound: updated },
          );
        }
        const updated: PositionRound = {
          ...round,
          status: "EXITING",
          interventionCount: round.interventionCount + 1,
          complianceStatus:
            round.complianceStatus === "COMPLIANT"
              ? "VIOLATION_PREMATURE_EXIT"
              : round.complianceStatus,
          ledgerSeq: this.ledger.getCurrentSeq(),
        };
        return recordAndReturn(
          {
            commandId: intervention.commandId,
            roundId: round.roundId,
            kind: intervention.kind,
            status: "APPLIED",
            message: `Submitting CLOSE_ALL market order for ${round.currentQty}`,
            ledgerSeq: updated.ledgerSeq,
            round: updated,
          },
          {
            cancelPendingEntryOrders: true,
            exitOrderSpec: { purpose: "INTERVENTION_CLOSE", qty: round.currentQty },
            transitionalRound: updated,
          },
        );
      }

      case "WIDEN_STOP": {
        if (!intervention.newStopLossPrice) {
          return recordAndReturn({
            commandId: intervention.commandId,
            roundId: round.roundId,
            kind: intervention.kind,
            status: "REJECTED",
            message: "WIDEN_STOP requires newStopLossPrice",
            ledgerSeq: this.ledger.getCurrentSeq(),
            round,
          });
        }
        const pendingAddOn = this.ledger.listOrders({ roundId: round.roundId, activeOnly: true })
          .some((order) => order.purpose === "ADD_ON");
        if (pendingAddOn) {
          return recordAndReturn({
            commandId: intervention.commandId,
            roundId: round.roundId,
            kind: intervention.kind,
            status: "REJECTED",
            message: "Cancel outstanding add-on orders before widening the shared stop",
            ledgerSeq: this.ledger.getCurrentSeq(),
            round,
          });
        }
        const riskCheck = evaluateStopWideningRisk({
          round,
          instrument,
          subAccount,
          accountEquity,
          markPrice,
          newStopLossPrice: intervention.newStopLossPrice,
          humanConfirmedRiskIncrease: intervention.humanConfirmedRiskIncrease,
        });
        if (!riskCheck.allowed) {
          return recordAndReturn({
            commandId: intervention.commandId,
            roundId: round.roundId,
            kind: intervention.kind,
            status: "REJECTED",
            message: riskCheck.reason,
            ledgerSeq: this.ledger.getCurrentSeq(),
            round,
          });
        }
        const alignedSl = roundPriceToTick(
          dec(intervention.newStopLossPrice),
          instrument.priceTick,
          "nearest",
        );
        const updated: PositionRound = {
          ...round,
          stopLossPrice: alignedSl,
          interventionCount: round.interventionCount + 1,
          complianceStatus: "VIOLATION_WIDENED_STOP",
          ledgerSeq: this.ledger.getCurrentSeq(),
        };
        return recordAndReturn(
          {
            commandId: intervention.commandId,
            roundId: round.roundId,
            kind: intervention.kind,
            status: "APPLIED",
            message: `Stop widened to ${alignedSl} (logged as rule variance)`,
            ledgerSeq: updated.ledgerSeq,
            round: updated,
          },
          { stopUpdated: true, transitionalRound: updated },
        );
      }

      case "UPDATE_TAKE_PROFIT": {
        if (!intervention.takeProfitTargets || intervention.takeProfitTargets.length === 0) {
          return recordAndReturn({
            commandId: intervention.commandId,
            roundId: round.roundId,
            kind: intervention.kind,
            status: "REJECTED",
            message: "UPDATE_TAKE_PROFIT requires takeProfitTargets",
            ledgerSeq: this.ledger.getCurrentSeq(),
            round,
          });
        }
        const updated: PositionRound = {
          ...round,
          takeProfitTargets: intervention.takeProfitTargets,
          interventionCount: round.interventionCount + 1,
          ledgerSeq: this.ledger.getCurrentSeq(),
        };
        return recordAndReturn(
          {
            commandId: intervention.commandId,
            roundId: round.roundId,
            kind: intervention.kind,
            status: "APPLIED",
            message: `Updated ${intervention.takeProfitTargets.length} take-profit target(s)`,
            ledgerSeq: updated.ledgerSeq,
            round: updated,
          },
          { transitionalRound: updated },
        );
      }
    }
  }
}
