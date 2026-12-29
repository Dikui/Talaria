import { randomUUID } from "node:crypto";
import type {
  HealthReporter,
  Instrument,
  PositionRound,
  ReconciliationDiscrepancy,
  ReconciliationReport,
  SubAccountConfig,
  SystemTradingMode,
} from "@talaria/types";
import { dec, fmtDec } from "./decimal-math.js";
import type { ExecutionOutbox } from "./outbox.js";
import type { TwoPhaseLedger } from "./two-phase-ledger.js";
import type { ReadOnlyExecutionVenuePort, VenueOrderSnapshot } from "./venue-port.js";

export interface ReconciliationEngineOptions {
  readonly ledger: TwoPhaseLedger;
  readonly outbox: ExecutionOutbox;
  readonly healthReporter: HealthReporter;
  readonly resolveInstrument: (instrumentId: string) => Instrument | null;
  readonly onModeEscalation: (
    nextMode: SystemTradingMode,
    reason: string,
    actorId: string,
  ) => void;
  readonly now?: () => number;
}

export class ReconciliationEngine {
  private readonly ledger: TwoPhaseLedger;
  private readonly outbox: ExecutionOutbox;
  private readonly healthReporter: HealthReporter;
  private readonly resolveInstrument: (instrumentId: string) => Instrument | null;
  private readonly onModeEscalation: (
    nextMode: SystemTradingMode,
    reason: string,
    actorId: string,
  ) => void;
  private readonly now: () => number;

  constructor(options: ReconciliationEngineOptions) {
    this.ledger = options.ledger;
    this.outbox = options.outbox;
    this.healthReporter = options.healthReporter;
    this.resolveInstrument = options.resolveInstrument;
    this.onModeEscalation = options.onModeEscalation;
    this.now = options.now ?? (() => Date.now());
  }

  async reconcile(params: {
    readonly subAccount: SubAccountConfig;
    readonly adapter: ReadOnlyExecutionVenuePort;
    readonly trigger: ReconciliationReport["trigger"];
    readonly currentMode: SystemTradingMode;
  }): Promise<ReconciliationReport> {
    const checkedTs = this.now();
    const discrepancies: ReconciliationDiscrepancy[] = [];
    let voidedPendingOrders = 0;
    let resolvedUnknownOutbox = 0;

    let venueOpenOrders;
    let venueAlgoOrders;
    let venuePositions;
    const confirmedAbsentOutboxCids = new Set<string>();
    try {
      // Fail-Closed: resolve ambiguous UNKNOWN outbox records first, then fetch authoritative venue truth
      const unknownResolved = await this.outbox.resolveUnknownOrders(
        params.subAccount.subAccountId,
        params.adapter,
        this.resolveInstrument,
      );
      resolvedUnknownOutbox = unknownResolved.length;
      for (const item of unknownResolved) {
        if (item.venueOrder === null) {
          confirmedAbsentOutboxCids.add(item.record.clientOrderId);
        }
        discrepancies.push({
          kind: "UNKNOWN_OUTBOX_RESOLVED",
          severity: "warn",
          instrumentId: item.record.instrumentId,
          roundId: item.record.roundId,
          clientOrderId: item.record.clientOrderId,
          message: item.venueOrder
            ? `Resolved UNKNOWN order ${item.record.clientOrderId} as ${item.venueOrder.status}`
            : `Confirmed UNKNOWN order ${item.record.clientOrderId} absent on venue -> VOIDED`,
          actionTaken: item.venueOrder ? "CONFIRMED_ON_VENUE" : "VOIDED_LOCAL_OUTBOX",
        });
      }

      [venueOpenOrders, venueAlgoOrders, venuePositions] = await Promise.all([
        params.adapter.queryOpenOrders(),
        params.adapter.queryOpenAlgoOrders(),
        params.adapter.queryPositions(),
        params.adapter.queryBalances(),
      ]);
    } catch (error) {
      // STRICT FAIL-CLOSED: never infer zero position or closed orders on venue query failure/timeout
      const errMsg = error instanceof Error ? error.message : String(error);
      discrepancies.push({
        kind: "VENUE_UNAVAILABLE",
        severity: "critical",
        message: `Fail-closed reconciliation aborted: ${errMsg}`,
        actionTaken: "LATCHED_STOP",
      });
      this.healthReporter.reportAnomaly({
        code: "RECONCILIATION_FAILED_CLOSED",
        category: "network",
        severity: "critical",
        sourceLayer: "core",
        venue: params.subAccount.venue,
        message: `Fail-closed reconciliation failure for ${params.subAccount.subAccountId}: ${errMsg}`,
        ts: checkedTs,
      });
      this.onModeEscalation(
        "LATCHED_STOP",
        `Fail-closed reconciliation error: ${errMsg}`,
        "reconciler",
      );
      const failedReport: ReconciliationReport = {
        reportId: `rec-${randomUUID()}`,
        subAccountId: params.subAccount.subAccountId,
        venue: params.subAccount.venue,
        trigger: params.trigger,
        status: "FAILED_CLOSED",
        checkedTs,
        venuePositionCount: 0,
        venueOpenOrderCount: 0,
        venueAlgoOrderCount: 0,
        voidedPendingOrders,
        resolvedUnknownOutbox,
        discrepancies,
        recommendedMode: "LATCHED_STOP",
      };
      this.ledger.saveReconciliationReport(failedReport);
      return failedReport;
    }

    const venueOrderCids = new Set([
      ...venueOpenOrders.map((o) => o.clientOrderId),
      ...venueAlgoOrders.map((o) => o.clientOrderId),
    ]);

    let latchRequired = false;
    let reduceRequired = false;

    // 1. Check local PENDING_ENTRY rounds / active orders absent on venue -> safe void
    //    NEVER auto-cancel or void pending reserves for UNKNOWN orders or rounds with PENDING/UNKNOWN intervention intents.
    const unresolvedIntentRoundIds = new Set(
      this.ledger
        .listInterventionIntents({
          subAccountId: params.subAccount.subAccountId,
          phases: ["PENDING", "UNKNOWN"],
        })
        .map((intent) => intent.roundId),
    );
    const localOrders = this.ledger.listOrders({
      subAccountId: params.subAccount.subAccountId,
      activeOnly: true,
      limit: 500,
    });
    for (const order of localOrders) {
      if (
        (order.purpose === "ENTRY" || order.purpose === "ADD_ON") &&
        dec(order.filledQty).isZero() &&
        !venueOrderCids.has(order.clientOrderId)
      ) {
        if (
          unresolvedIntentRoundIds.has(order.roundId) ||
          (order.status === "UNKNOWN" && !confirmedAbsentOutboxCids.has(order.clientOrderId))
        ) {
          latchRequired = true;
          discrepancies.push({
            kind: "STALE_LOCAL_PENDING_ORDER",
            severity: "critical",
            instrumentId: order.instrumentId,
            roundId: order.roundId,
            clientOrderId: order.clientOrderId,
            message: `Local entry order ${order.clientOrderId} is ${order.status} (unresolved intent=${unresolvedIntentRoundIds.has(order.roundId)}) and absent from open venue orders; retaining reserve and latching`,
            actionTaken: "LATCHED_STOP",
          });
          continue;
        }
        const cancelledOrder = { ...order, status: "CANCELLED" as const, updatedTs: checkedTs };
        this.ledger.saveOrder(cancelledOrder);
        if (order.planId) {
          const pendId = `pend-${order.planId}`;
          const tx = this.ledger.getTransfer(pendId);
          if (tx && tx.status === "pending") {
            this.ledger.voidPendingReserve(pendId, checkedTs, "void");
          }
        }
        const round = this.ledger.getRound(order.roundId);
        if (round && round.status === "PENDING_ENTRY") {
          this.ledger.saveRound(
            { ...round, status: "CANCELLED", closedTs: checkedTs },
            checkedTs,
          );
        }
        voidedPendingOrders += 1;
        discrepancies.push({
          kind: "STALE_LOCAL_PENDING_ORDER",
          severity: "warn",
          instrumentId: order.instrumentId,
          roundId: order.roundId,
          clientOrderId: order.clientOrderId,
          message: `Local pending order ${order.clientOrderId} absent on venue`,
          actionTaken: "VOIDED_LOCAL_RESERVE",
        });
      }
    }

    // 2. Compare venue positions against local active PositionRounds
    const localRounds = this.ledger.listRounds({
      subAccountId: params.subAccount.subAccountId,
      activeOnly: true,
    });
    const localByInstrument = new Map<string, PositionRound>();
    for (const r of localRounds) {
      if (dec(r.currentQty).gt("0")) {
        localByInstrument.set(r.instrumentId, r);
      }
    }

    for (const vp of venuePositions) {
      const local = localByInstrument.get(vp.instrumentId);
      if (!local) {
        latchRequired = true;
        discrepancies.push({
          kind: "UNKNOWN_VENUE_POSITION",
          severity: "critical",
          instrumentId: vp.instrumentId,
          message: `Venue holds unknown ${vp.direction} position qty=${vp.qty} on ${vp.instrumentId}`,
          actionTaken: "LATCHED_STOP",
        });
        continue;
      }
      localByInstrument.delete(vp.instrumentId);

      if (local.direction !== vp.direction) {
        latchRequired = true;
        discrepancies.push({
          kind: "POSITION_SIDE_MISMATCH",
          severity: "critical",
          instrumentId: vp.instrumentId,
          roundId: local.roundId,
          message: `Direction mismatch on ${vp.instrumentId}: local=${local.direction}, venue=${vp.direction}`,
          actionTaken: "LATCHED_STOP",
        });
      } else if (!dec(local.currentQty).eq(dec(vp.qty))) {
        latchRequired = true;
        discrepancies.push({
          kind: "POSITION_QTY_MISMATCH",
          severity: "critical",
          instrumentId: vp.instrumentId,
          roundId: local.roundId,
          message: `Qty mismatch on ${vp.instrumentId}: local=${local.currentQty}, venue=${vp.qty}`,
          actionTaken: "LATCHED_STOP",
        });
      }

      // Check protective stop algo order on venue
      const stopSide = vp.direction === "long" ? "SELL" : "BUY";
      const activeRoundOrders = this.ledger.listOrders({ roundId: local.roundId, activeOnly: true });
      const boundLocalStop = local.venueStopOrderId
        ? (activeRoundOrders.find(
            (o) =>
              (o.purpose === "HARD_STOP" || o.purpose === "TRAILING_STOP") &&
              (o.algoOrderId === local.venueStopOrderId ||
                o.exchangeOrderId === local.venueStopOrderId ||
                o.clientOrderId === local.venueStopOrderId),
          ) ??
          (() => {
            const direct = this.ledger.getOrderByClientOrderId(local.venueStopOrderId);
            return direct &&
              direct.roundId === local.roundId &&
              (direct.purpose === "HARD_STOP" || direct.purpose === "TRAILING_STOP") &&
              direct.status !== "CANCELLED" &&
              direct.status !== "REJECTED" &&
              direct.status !== "EXPIRED" &&
              direct.status !== "FILLED"
              ? direct
              : undefined;
          })())
        : undefined;
      const activeOpenStopCids = new Set(
        activeRoundOrders
          .filter(
            (o) =>
              (o.purpose === "HARD_STOP" || o.purpose === "TRAILING_STOP") &&
              o.status === "OPEN",
          )
          .map((o) => o.clientOrderId),
      );
      const matchesStopIdentity = (ao: VenueOrderSnapshot): boolean => {
        if (local.venueStopOrderId) {
          return (
            ao.algoOrderId === local.venueStopOrderId ||
            ao.exchangeOrderId === local.venueStopOrderId ||
            ao.clientOrderId === local.venueStopOrderId ||
            (boundLocalStop !== undefined && ao.clientOrderId === boundLocalStop.clientOrderId)
          );
        }
        if (
          local.status === "ACTIVE_UNPROTECTED" ||
          local.status === "PARTIALLY_FILLED_UNPROTECTED"
        ) {
          return false;
        }
        return activeOpenStopCids.has(ao.clientOrderId);
      };
      const isBaseValidStop = (ao: VenueOrderSnapshot): boolean => {
        if (
          (ao.instrumentId !== vp.instrumentId && ao.symbol !== vp.symbol) ||
          ao.status !== "OPEN" ||
          !dec(ao.filledQty).eq("0") ||
          ao.side !== stopSide ||
          ao.type !== "STOP_MARKET" ||
          ao.reduceOnly !== true ||
          ao.stopPrice === undefined ||
          !dec(ao.stopPrice).gt("0")
        ) {
          return false;
        }
        const remainingQty = dec(ao.qty).minus(dec(ao.filledQty));
        return remainingQty.gte(dec(vp.qty));
      };
      const hasStopOrder = venueAlgoOrders.some(
        (ao) =>
          isBaseValidStop(ao) &&
          matchesStopIdentity(ao) &&
          dec(ao.stopPrice!).eq(dec(local.stopLossPrice)),
      );
      if (!hasStopOrder) {
        const mismatchedPriceStop = venueAlgoOrders.find(
          (ao) =>
            isBaseValidStop(ao) &&
            matchesStopIdentity(ao) &&
            !dec(ao.stopPrice!).eq(dec(local.stopLossPrice)),
        );
        if (mismatchedPriceStop) {
          latchRequired = true;
          discrepancies.push({
            kind: "MISSING_PROTECTIVE_STOP",
            severity: "critical",
            instrumentId: vp.instrumentId,
            roundId: local.roundId,
            message: `Protective venue stop order ${mismatchedPriceStop.algoOrderId ?? mismatchedPriceStop.clientOrderId} on ${vp.instrumentId} trigger price mismatch: expected stopPrice=${local.stopLossPrice}, actual=${mismatchedPriceStop.stopPrice}`,
            actionTaken: "LATCHED_STOP",
          });
        } else {
          reduceRequired = true;
          discrepancies.push({
            kind: "MISSING_PROTECTIVE_STOP",
            severity: "critical",
            instrumentId: vp.instrumentId,
            roundId: local.roundId,
            message: `Active position on ${vp.instrumentId} is missing protective venue stop-loss algo order`,
            actionTaken: "ESCALATE_REDUCING_OR_STOP",
          });
        }
      }
    }

    // Any local filled round completely missing on venue (explicitly returned empty/other positions)
    for (const [instrumentId, orphanRound] of localByInstrument) {
      latchRequired = true;
      discrepancies.push({
        kind: "POSITION_QTY_MISMATCH",
        severity: "critical",
        instrumentId,
        roundId: orphanRound.roundId,
        message: `Local round ${orphanRound.roundId} (${orphanRound.currentQty}) not found in venue positions`,
        actionTaken: "LATCHED_STOP",
      });
    }

    // 3. Reconcile funding fees idempotently
    if (params.adapter.queryFundingHistory) {
      try {
        const fundings = await params.adapter.queryFundingHistory();
        for (const f of fundings) {
          this.ledger.bookFunding({
            transferId: `venue-fund-${params.subAccount.venue}-${f.fundingId}`,
            subAccountId: params.subAccount.subAccountId,
            venue: params.subAccount.venue,
            asset: f.asset,
            amount: f.amount,
            tsUtc: f.tsUtc,
          });
        }
      } catch {
        // Non-blocking for funding bill fetch
      }
    }

    let recommendedMode = params.currentMode;
    let status: ReconciliationReport["status"] = "MATCHED";
    if (latchRequired) {
      recommendedMode = "LATCHED_STOP";
      status = "DISCREPANCY_LATCHED";
      this.healthReporter.reportAnomaly({
        code: "RECONCILIATION_MISMATCH",
        category: "gateway",
        severity: "critical",
        sourceLayer: "core",
        venue: params.subAccount.venue,
        message: `Reconciliation detected critical position discrepancy on ${params.subAccount.subAccountId}`,
        ts: checkedTs,
      });
      this.onModeEscalation(
        "LATCHED_STOP",
        "Critical position discrepancy in venue reconciliation",
        "reconciler",
      );
    } else if (reduceRequired) {
      recommendedMode = params.currentMode === "LATCHED_STOP" ? "LATCHED_STOP" : "REDUCING";
      status = "DISCREPANCY_LATCHED";
      this.healthReporter.reportAnomaly({
        code: "MISSING_PROTECTIVE_STOP_ON_VENUE",
        category: "gateway",
        severity: "critical",
        sourceLayer: "core",
        venue: params.subAccount.venue,
        message: `Missing venue protective stop order on ${params.subAccount.subAccountId}`,
        ts: checkedTs,
      });
      if (params.currentMode === "ACTIVE") {
        this.onModeEscalation(
          "REDUCING",
          "Missing venue protective stop order during reconciliation",
          "reconciler",
        );
      }
    } else if (voidedPendingOrders > 0 || resolvedUnknownOutbox > 0) {
      status = "REPAIRED";
    }

    const report: ReconciliationReport = {
      reportId: `rec-${randomUUID()}`,
      subAccountId: params.subAccount.subAccountId,
      venue: params.subAccount.venue,
      trigger: params.trigger,
      status,
      checkedTs,
      venuePositionCount: venuePositions.length,
      venueOpenOrderCount: venueOpenOrders.length,
      venueAlgoOrderCount: venueAlgoOrders.length,
      voidedPendingOrders,
      resolvedUnknownOutbox,
      discrepancies,
      recommendedMode,
    };
    this.ledger.saveReconciliationReport(report);
    return report;
  }
}
