import { randomUUID } from "node:crypto";
import {
  AUTONOMOUS_INTERVENTION_KINDS,
  ApprovedExecutionPlanSchema,
  ExecutionInterventionSchema,
  SizingPreviewRequestSchema,
  TradePlanPayloadSchema,
  assertDecimalStr,
  type ApprovedExecutionPlan,
  type AutonomousInterventionKind,
  type BarRecord,
  type DecimalStr,
  type DerivativeRecord,
  type ExecutionFill,
  type ExecutionIntervention,
  type ExecutionInterventionReceipt,
  type ExecutionOrder,
  type ExecutionRiskResult,
  type ExecutionSeam,
  type HealthReader,
  type HealthReporter,
  type Instrument,
  type InstrumentCatalog,
  type LedgerTransfer,
  type OrderBookSummaryRecord,
  type PositionRound,
  type Principal,
  type ReconciliationReport,
  type ScriptLiveAuthorization,
  type SizingDecision,
  type SizingPreviewRequest,
  type SubAccountConfig,
  type SubAccountSummary,
  type SystemAnomalyRecord,
  type SystemTradingMode,
  type TradeJournalEntry,
  type TradeJournalSummary,
  type TradePlanPayload,
} from "@talaria/types";
import { NOOP_HEALTH_READER, NOOP_HEALTH_REPORTER } from "@talaria/types";
import type { CoreEventStreamImpl } from "../event-stream.js";
import {
  dec,
  fmtDec,
  resolveExecutionInstrumentSpec,
  ZERO_DEC,
} from "./decimal-math.js";
import {
  calculateUnrealizedPnl,
  shouldTriggerIsolatedLiquidation,
  calculateIsolatedLiquidationPrice,
} from "./leverage-math.js";
import { ExecutionOutbox } from "./outbox.js";
import { PositionRoundMachine } from "./position-round-machine.js";
import { ReconciliationEngine } from "./reconciliation.js";
import { evaluateRiskPipeline } from "./risk-guard.js";
import { previewSizing } from "./sizer.js";
import {
  TwoPhaseLedger,
  createDefaultSubAccountConfig,
} from "./two-phase-ledger.js";
import {
  PaperExecutionAdapter,
  type ExecutionVenuePort,
  type VenueOrderAck,
  type VenueSubmitOrderRequest,
} from "./venue-port.js";

export interface ExecutionEngineOptions {
  readonly eventStream: CoreEventStreamImpl;
  readonly ledgerDbPath?: string;
  readonly ledger?: TwoPhaseLedger;
  readonly instrumentCatalog?: InstrumentCatalog;
  readonly initialMode?: SystemTradingMode;
  readonly now?: () => number;
  readonly onModeChange?: (mode: SystemTradingMode, tsUtc: number) => void;
  readonly healthReporter?: HealthReporter;
  readonly healthReader?: HealthReader;
  readonly defaultSubAccount?: SubAccountConfig;
  readonly paperAdapter?: PaperExecutionAdapter;
  readonly liveAdapters?: ReadonlyMap<string, ExecutionVenuePort>;
  readonly reentrancyEnqueue?: <T>(fn: () => Promise<T>) => Promise<T>;
}

const HUMAN_ACTOR_PATTERN = /^human(?:[:_-]|$)/i;

function makeClientOrderId(prefix: string): string {
  const raw = `${prefix}${randomUUID().replaceAll("-", "")}`;
  return raw.slice(0, 28);
}

export class ExecutionEngine implements ExecutionSeam {
  readonly ledger: TwoPhaseLedger;
  readonly outbox: ExecutionOutbox;
  readonly reconciliationEngine: ReconciliationEngine;
  readonly roundMachine: PositionRoundMachine;
  readonly paperAdapter: PaperExecutionAdapter;
  private readonly liveAdapters = new Map<string, ExecutionVenuePort>();
  private readonly eventStream: CoreEventStreamImpl;
  private readonly instrumentCatalog?: InstrumentCatalog;
  private readonly now: () => number;
  private readonly onModeChange?: (mode: SystemTradingMode, tsUtc: number) => void;
  private readonly healthReporter: HealthReporter;
  private readonly healthReader: HealthReader;
  private readonly latestPriceByInstrument = new Map<string, DecimalStr>();
  private readonly latestMarkByInstrument = new Map<string, DecimalStr>();
  private readonly scriptDailyCount = new Map<string, number>();
  private queueTail: Promise<void> = Promise.resolve();
  private currentMode: SystemTradingMode;
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private reconcileHandler?: (subAccountId: string, trigger: ReconciliationReport["trigger"]) => Promise<ReconciliationReport>;

  constructor(options: ExecutionEngineOptions) {
    this.eventStream = options.eventStream;
    this.ledger =
      options.ledger ?? new TwoPhaseLedger({ dbPath: options.ledgerDbPath });
    this.roundMachine = new PositionRoundMachine(this.ledger);
    this.instrumentCatalog = options.instrumentCatalog;
    this.currentMode = options.initialMode ?? "ANALYSIS_ONLY";
    this.now = options.now ?? (() => Date.now());
    this.onModeChange = options.onModeChange;
    this.healthReporter = options.healthReporter ?? NOOP_HEALTH_REPORTER;
    this.healthReader = options.healthReader ?? NOOP_HEALTH_READER;
    this.paperAdapter = options.paperAdapter ?? new PaperExecutionAdapter("paper");
    this.outbox = new ExecutionOutbox(this.ledger, this.now);
    this.reconciliationEngine = new ReconciliationEngine({
      ledger: this.ledger,
      outbox: this.outbox,
      healthReporter: this.healthReporter,
      resolveInstrument: (instrumentId) => this.instrumentCatalog?.get(instrumentId) ?? null,
      onModeEscalation: (nextMode, reason, actorId) => {
        this.transitionMode(nextMode, actorId, reason);
      },
      now: this.now,
    });
    if (options.liveAdapters) {
      for (const [key, adapter] of options.liveAdapters) {
        this.liveAdapters.set(key, adapter);
      }
    }

    const defaultSub =
      options.defaultSubAccount ??
      createDefaultSubAccountConfig("paper-default", this.now(), {
        mode: "paper",
        venue: "binance",
      });
    this.ledger.ensureSubAccount(defaultSub);
    this.hydratePaperAdapterFromLedger();
  }

  get mode(): SystemTradingMode {
    return this.currentMode;
  }

  setReconcileHandler(
    handler: (
      subAccountId: string,
      trigger: ReconciliationReport["trigger"],
    ) => Promise<ReconciliationReport>,
  ): void {
    this.reconcileHandler = handler;
  }

  registerVenueAdapter(subAccountOrVenueKey: string, adapter: ExecutionVenuePort): void {
    this.liveAdapters.set(subAccountOrVenueKey, adapter);
  }

  getVenueAdapter(subAccount: SubAccountConfig): ExecutionVenuePort {
    if (subAccount.mode === "paper" || subAccount.mode === "backtest") {
      return this.paperAdapter;
    }
    const adapter =
      this.liveAdapters.get(subAccount.subAccountId) ??
      this.liveAdapters.get(subAccount.venue);
    if (!adapter) {
      throw new Error(
        `NO_LIVE_ADAPTER: no live venue adapter configured for ${subAccount.subAccountId} (${subAccount.venue})`,
      );
    }
    return adapter;
  }

  close(): void {
    this.stopPeriodicReconciliation();
    this.ledger.close();
  }

  startPeriodicReconciliation(intervalMs = 45_000): void {
    this.stopPeriodicReconciliation();
    if (intervalMs <= 0) {
      return;
    }
    this.reconcileTimer = setInterval(() => {
      for (const sub of this.ledger.listSubAccounts()) {
        if (sub.active && sub.mode === "live") {
          void this.reconcileWithVenue(sub.subAccountId, "periodic").catch(() => {});
        }
      }
    }, intervalMs);
    this.reconcileTimer.unref?.();
  }

  stopPeriodicReconciliation(): void {
    if (this.reconcileTimer !== null) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queueTail.then(task);
    this.queueTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private resolveInstrument(instrumentId: string): Instrument {
    const inst = this.instrumentCatalog?.get(instrumentId);
    if (!inst) {
      throw new Error(`UNKNOWN_INSTRUMENT: ${instrumentId} is not in catalog`);
    }
    return inst;
  }

  private hydratePaperAdapterFromLedger(): void {
    if (!this.instrumentCatalog) {
      return;
    }
    const subAccounts = new Map(
      this.ledger.listSubAccounts().map((s) => [s.subAccountId, s]),
    );
    const activeOrders = this.ledger.listOrders({ activeOnly: true, limit: 1000 });
    const reqs: VenueSubmitOrderRequest[] = [];
    for (const order of activeOrders) {
      const sub = subAccounts.get(order.subAccountId);
      if (!sub || sub.mode !== "paper") {
        continue;
      }
      const inst = this.instrumentCatalog.get(order.instrumentId);
      const round = this.ledger.getRound(order.roundId);
      if (!inst || !round) {
        continue;
      }
      const remaining = dec(order.requestedQty).minus(dec(order.filledQty));
      if (remaining.lte("0")) {
        continue;
      }
      reqs.push({
        subAccountId: order.subAccountId,
        roundId: order.roundId,
        instrument: inst,
        clientOrderId: order.clientOrderId,
        side: order.side,
        type: order.type,
        purpose: order.purpose,
        qty: fmtDec(remaining),
        ...(order.price ? { price: order.price } : {}),
        ...(order.stopPrice ? { stopPrice: order.stopPrice } : {}),
        reduceOnly: order.reduceOnly,
        postOnly: order.postOnly,
        marginMode: round.marginMode,
        leverage: round.leverage,
        tsUtc: order.updatedTs,
      });
    }
    this.paperAdapter.hydrateOpenOrders(reqs);

    for (const round of this.ledger.listRounds({ activeOnly: true })) {
      const sub = subAccounts.get(round.subAccountId);
      if (!sub || sub.mode !== "paper") {
        continue;
      }
      if (
        dec(round.entryAvgPrice).gt("0") &&
        !this.latestPriceByInstrument.has(round.instrumentId)
      ) {
        this.latestPriceByInstrument.set(round.instrumentId, round.entryAvgPrice);
        this.paperAdapter.updateMarketPrice(round.instrumentId, round.entryAvgPrice);
      }
    }
  }

  private transitionMode(
    nextMode: SystemTradingMode,
    actorId: string,
    reason: string,
  ): SystemTradingMode {
    const previousMode = this.currentMode;
    if (previousMode === nextMode) {
      return this.currentMode;
    }
    const tsUtc = this.now();
    this.currentMode = nextMode;
    this.onModeChange?.(nextMode, tsUtc);
    this.eventStream.emit({
      type: "system.mode_changed",
      tsUtc,
      previousMode,
      nextMode,
      actorId,
      reason,
    });
    return nextMode;
  }

  async setMode(
    nextMode: SystemTradingMode,
    actorId: string,
    reason: string,
    principal?: Principal,
  ): Promise<SystemTradingMode> {
    if (!actorId.trim()) {
      throw new TypeError("setMode requires non-empty actorId");
    }
    const isHuman =
      principal !== undefined
        ? principal === "HUMAN"
        : actorId === "HUMAN" || HUMAN_ACTOR_PATTERN.test(actorId);
    if (!isHuman && nextMode !== "LATCHED_STOP") {
      throw new Error(
        `HUMAN_ONLY_MODE_CHANGE: actor '${actorId}' (${principal ?? "unverified"}) cannot change trading mode to ${nextMode}`,
      );
    }
    if (this.currentMode === "LATCHED_STOP" && nextMode !== "LATCHED_STOP") {
      throw new Error("LATCHED_STOP_ACTIVE: call releaseLatchingStop before leaving LATCHED_STOP");
    }
    if (nextMode === "ACTIVE") {
      for (const sub of this.ledger.listSubAccounts()) {
        if (sub.active && sub.mode === "live") {
          const report = await this.reconcileWithVenue(sub.subAccountId, "startup");
          if (report.status === "FAILED_CLOSED" || report.status === "DISCREPANCY_LATCHED") {
            throw new Error(
              `RECONCILIATION_BLOCKED_ACTIVE: startup reconciliation failed (${report.status})`,
            );
          }
        }
      }
    }
    return this.transitionMode(nextMode, actorId, reason);
  }

  async triggerLatchingStop(reason: string, actorId: string): Promise<void> {
    if (!reason.trim()) {
      throw new TypeError("triggerLatchingStop requires a non-empty reason");
    }
    if (!actorId.trim()) {
      throw new TypeError("triggerLatchingStop requires a non-empty actorId");
    }
    this.transitionMode("LATCHED_STOP", actorId, reason);
  }

  async releaseLatchingStop(actorId: string, principal?: Principal): Promise<void> {
    if (!actorId.trim()) {
      throw new TypeError("releaseLatchingStop requires a non-empty actorId");
    }
    const isAuthorizedHuman =
      principal !== undefined
        ? principal === "HUMAN"
        : actorId === "HUMAN" || HUMAN_ACTOR_PATTERN.test(actorId);
    if (!isAuthorizedHuman) {
      throw new Error(
        `LATCHING_STOP_HUMAN_ONLY: actor '${actorId}' (${principal ?? "unverified"}) cannot release latching stop; only HUMAN is permitted`,
      );
    }
    if (this.currentMode === "ANALYSIS_ONLY") {
      return;
    }
    this.transitionMode("ANALYSIS_ONLY", actorId, "Human released latching stop");
  }

  async onCriticalHealthAnomaly(
    anomaly: SystemAnomalyRecord,
  ): Promise<ExecutionRiskResult> {
    if (this.currentMode === "ANALYSIS_ONLY" || this.currentMode === "LATCHED_STOP") {
      return { status: "IGNORED_ANALYSIS_ONLY" };
    }
    if (anomaly.severity === "critical") {
      const shouldLatch =
        anomaly.code === "RATE_LIMIT_IP_BANNED" ||
        anomaly.code === "RECONCILIATION_MISMATCH" ||
        anomaly.code === "RECONCILIATION_FAILED_CLOSED" ||
        anomaly.category === "rate_limit" ||
        anomaly.category === "network";
      if (shouldLatch) {
        this.transitionMode(
          "LATCHED_STOP",
          "health-monitor",
          `Critical health anomaly ${anomaly.code}: ${anomaly.message}`,
        );
      } else if (this.currentMode === "ACTIVE") {
        this.transitionMode(
          "REDUCING",
          "health-monitor",
          `Health anomaly ${anomaly.code}: ${anomaly.message}`,
        );
      }
    }
    return { status: "IGNORED_ANALYSIS_ONLY" };
  }

  async previewSizing(requestInput: SizingPreviewRequest): Promise<SizingDecision> {
    const request = SizingPreviewRequestSchema.parse(requestInput);
    const subAccountId = request.subAccountId ?? "paper-default";
    const subAccount = this.ledger.getSubAccount(subAccountId);
    if (!subAccount) {
      throw new Error(`Unknown subAccountId: ${subAccountId}`);
    }
    const instrument = this.resolveInstrument(request.instrumentId);
    const nowTs = this.now();
    const snap = this.ledger.getBalanceSnapshot(
      subAccountId,
      subAccount.venue,
      subAccount.quoteAsset,
      nowTs,
    );
    const activeRounds = this.ledger.listRounds({ subAccountId, activeOnly: true });
    let unrealized = dec("0");
    let openNotional = dec("0");
    for (const r of activeRounds) {
      const q = dec(r.currentQty);
      if (q.gt("0")) {
        const px = this.latestMarkByInstrument.get(r.instrumentId) ?? r.entryAvgPrice;
        unrealized = unrealized.plus(
          dec(
            calculateUnrealizedPnl({
              direction: r.direction,
              entryAvgPrice: r.entryAvgPrice,
              currentQty: r.currentQty,
              markPrice: px,
            }),
          ),
        );
        openNotional = openNotional.plus(q.times(dec(px)));
      }
    }
    const equity = dec(snap.balances.ASSET_AVAILABLE)
      .plus(dec(snap.balances.ASSET_PENDING_RESERVE))
      .plus(dec(snap.balances.ASSET_MARGIN_LOCKED))
      .plus(unrealized);
    return previewSizing({
      request,
      instrument,
      accountEquity: equity.gt("0") ? fmtDec(equity) : assertDecimalStr("1"),
      subAccount,
      currentOpenNotional: fmtDec(openNotional),
    });
  }

  async evaluateRisk(planCandidate: unknown): Promise<ExecutionRiskResult> {
    return this.enqueue(async () => {
      const candidate = planCandidate as {
        readonly plan?: TradePlanPayload;
        readonly principal?: Principal;
        readonly marketPrice?: DecimalStr;
        readonly markPrice?: DecimalStr;
        readonly blockOnDegradedHealth?: boolean;
        readonly allowResize?: boolean;
        readonly createPendingReserve?: boolean;
      };
      const rawPlan = candidate.plan ?? (planCandidate as TradePlanPayload);
      const parsedPlan = TradePlanPayloadSchema.parse(rawPlan);
      const subAccountId = parsedPlan.subAccountId ?? "paper-default";
      const subAccount = this.ledger.getSubAccount(subAccountId);
      if (!subAccount) {
        return {
          status: "DENY",
          code: "UNKNOWN_SUB_ACCOUNT",
          reason: `Unknown subAccountId: ${subAccountId}`,
          steps: [],
        };
      }
      const instrument = this.resolveInstrument(parsedPlan.instrumentId);
      const marketPrice =
        candidate.marketPrice ??
        this.latestPriceByInstrument.get(parsedPlan.instrumentId) ??
        parsedPlan.entryPrice;
      if (!marketPrice) {
        return {
          status: "DENY",
          code: "NO_MARKET_PRICE",
          reason: `No market price available for ${parsedPlan.instrumentId}`,
          steps: [],
        };
      }
      const markPrice =
        candidate.markPrice ??
        this.latestMarkByInstrument.get(parsedPlan.instrumentId) ??
        marketPrice;
      if (!this.latestPriceByInstrument.has(parsedPlan.instrumentId)) {
        this.latestPriceByInstrument.set(parsedPlan.instrumentId, marketPrice);
        this.paperAdapter.updateMarketPrice(parsedPlan.instrumentId, marketPrice);
      }
      const nowTs = this.now();
      const dayKey = `${subAccountId}:${Math.floor(nowTs / 86_400_000)}`;
      const principal = candidate.principal ?? "HUMAN";
      const dayStartTs = Math.floor(nowTs / 86_400_000) * 86_400_000;
      const hourAgoTs = nowTs - 3_600_000;
      const dailyAutonomousTradesCount =
        principal === "EXTERNAL_AGENT"
          ? this.ledger.countEntryOrdersSince(subAccount.subAccountId, dayStartTs)
          : undefined;
      const hourlyAutonomousTradesCount =
        principal === "EXTERNAL_AGENT"
          ? this.ledger.countEntryOrdersSince(subAccount.subAccountId, hourAgoTs)
          : undefined;
      const verdict = evaluateRiskPipeline({
        plan: parsedPlan,
        instrument,
        subAccount,
        systemMode: this.currentMode,
        principal,
        marketPrice,
        markPrice,
        nowTs,
        ledger: this.ledger,
        healthReader: this.healthReader,
        blockOnDegradedHealth: candidate.blockOnDegradedHealth ?? (principal === "EXTERNAL_AGENT"),
        allowResize: candidate.allowResize,
        dailyScriptTradesCount: this.scriptDailyCount.get(dayKey) ?? 0,
        ...(dailyAutonomousTradesCount !== undefined ? { dailyAutonomousTradesCount } : {}),
        ...(hourlyAutonomousTradesCount !== undefined ? { hourlyAutonomousTradesCount } : {}),
        createPendingReserve: candidate.createPendingReserve,
      });
      if (verdict.approvedPlan) {
        const transfer = this.ledger.getTransfer(verdict.approvedPlan.pendingTransferId);
        if (transfer) {
          this.eventStream.emit({
            type: "execution.ledger_posted",
            tsUtc: nowTs,
            transfer,
          });
        }
      }
      return verdict;
    });
  }

  async submitApprovedPlan(approvedPlanInput: unknown): Promise<{
    readonly round: PositionRound;
    readonly order: ExecutionOrder;
  }> {
    return this.enqueue(async () => {
      const plan = ApprovedExecutionPlanSchema.parse(approvedPlanInput);
      const subAccount = this.ledger.getSubAccount(plan.subAccountId);
      if (!subAccount) {
        throw new Error(`Unknown subAccountId: ${plan.subAccountId}`);
      }
      const instrument = this.resolveInstrument(plan.instrumentId);
      const adapter = this.getVenueAdapter(subAccount);
      const nowTs = this.now();

      if (this.currentMode !== "ACTIVE") {
        this.ledger.voidPendingReserve(plan.pendingTransferId, nowTs, "void");
        throw new Error(`EXECUTION_BLOCKED_MODE: system mode is ${this.currentMode}`);
      }

      if (plan.source === "SCRIPT" && subAccount.mode === "live") {
        const dayKey = `${subAccount.subAccountId}:${Math.floor(nowTs / 86_400_000)}`;
        this.scriptDailyCount.set(dayKey, (this.scriptDailyCount.get(dayKey) ?? 0) + 1);
      }

      const clientOrderId = makeClientOrderId("tal");
      const { round, entryOrder } = this.roundMachine.openOrPrepareRound({
        plan,
        mode: subAccount.mode,
        clientOrderId,
      });
      this.eventStream.emit({ type: "execution.round_updated", tsUtc: nowTs, round });
      this.eventStream.emit({ type: "execution.order_updated", tsUtc: nowTs, order: entryOrder });

      const orderReq: VenueSubmitOrderRequest = {
        subAccountId: plan.subAccountId,
        roundId: round.roundId,
        instrument,
        clientOrderId,
        side: entryOrder.side,
        type: entryOrder.type,
        purpose: entryOrder.purpose,
        qty: entryOrder.requestedQty,
        ...(entryOrder.price ? { price: entryOrder.price } : {}),
        reduceOnly: false,
        postOnly: entryOrder.postOnly,
        marginMode: plan.marginMode,
        leverage: plan.leverage,
        tsUtc: nowTs,
      };

      let ack: VenueOrderAck;
      if (adapter.isLive) {
        const dispatch = await this.outbox.dispatchWithUnknownProtection(orderReq, (req) =>
          adapter.submitOrder(req),
        );
        if (dispatch.ambiguous || !dispatch.ack) {
          const unknownOrder: ExecutionOrder = {
            ...entryOrder,
            status: dispatch.ambiguous ? "UNKNOWN" : "REJECTED",
            updatedTs: this.now(),
          };
          this.ledger.saveOrder(unknownOrder);
          this.eventStream.emit({
            type: "execution.order_updated",
            tsUtc: unknownOrder.updatedTs,
            order: unknownOrder,
          });
          if (!dispatch.ambiguous) {
            const transfer = this.ledger.voidPendingReserve(
              plan.pendingTransferId,
              unknownOrder.updatedTs,
              "void",
            );
            this.eventStream.emit({
              type: "execution.ledger_posted",
              tsUtc: unknownOrder.updatedTs,
              transfer,
            });
          } else {
            this.healthReporter.reportAnomaly({
              code: "LIVE_ORDER_UNKNOWN",
              category: "network",
              severity: "error",
              sourceLayer: "core",
              venue: subAccount.venue,
              instrumentId: plan.instrumentId,
              message: `Order ${clientOrderId} returned ambiguous UNKNOWN state; pending reconciliation`,
              ts: unknownOrder.updatedTs,
            });
          }
          return { round, order: unknownOrder };
        }
        ack = dispatch.ack;
      } else {
        ack = await adapter.submitOrder(orderReq);
      }

      const syncedOrder: ExecutionOrder = {
        ...entryOrder,
        ...(ack.exchangeOrderId ? { exchangeOrderId: ack.exchangeOrderId } : {}),
        ...(ack.algoOrderId ? { algoOrderId: ack.algoOrderId } : {}),
        status: ack.status,
        updatedTs: ack.tsUtc,
      };
      this.ledger.saveOrder(syncedOrder);
      this.eventStream.emit({ type: "execution.order_updated", tsUtc: ack.tsUtc, order: syncedOrder });

      if (ack.status === "REJECTED" || ack.status === "CANCELLED" || ack.status === "EXPIRED") {
        const transfer = this.ledger.voidPendingReserve(plan.pendingTransferId, ack.tsUtc, "void");
        this.eventStream.emit({ type: "execution.ledger_posted", tsUtc: ack.tsUtc, transfer });
        const cancelledRound: PositionRound =
          dec(round.currentQty).lte("0")
            ? { ...round, status: "CANCELLED", closedTs: ack.tsUtc, ledgerSeq: this.ledger.getCurrentSeq() }
            : round;
        this.ledger.saveRound(cancelledRound, ack.tsUtc);
        this.eventStream.emit({ type: "execution.round_updated", tsUtc: ack.tsUtc, round: cancelledRound });
        return { round: cancelledRound, order: syncedOrder };
      }

      if (dec(ack.filledQty).gt("0") && ack.avgFillPrice) {
        const res = await this.handleFillInternal({
          roundId: round.roundId,
          orderId: syncedOrder.orderId,
          fillPrice: ack.avgFillPrice,
          fillQty: ack.filledQty,
          fee: ack.fee,
          feeAsset: ack.feeAsset,
          isMaker: ack.isMaker,
          slippageCost: ack.slippageCost,
          tsUtc: ack.tsUtc,
          subAccount,
          instrument,
          pendingTransferId: plan.pendingTransferId,
        });
        return { round: res.round, order: res.order };
      }

      return { round, order: syncedOrder };
    });
  }

  private async handleFillInternal(params: {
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
    readonly subAccount: SubAccountConfig;
    readonly instrument: Instrument;
    readonly pendingTransferId?: string;
  }) {
    const result = this.roundMachine.recordFill(params);
    this.eventStream.emit({ type: "execution.fill", tsUtc: params.tsUtc, fill: result.fill });
    this.eventStream.emit({ type: "execution.order_updated", tsUtc: params.tsUtc, order: result.order });
    this.eventStream.emit({ type: "execution.round_updated", tsUtc: params.tsUtc, round: result.round });

    if (result.journalEntry) {
      this.eventStream.emit({
        type: "execution.journal_recorded",
        tsUtc: params.tsUtc,
        entry: result.journalEntry,
      });
      await this.evaluateSubAccountCircuitBreakers(params.subAccount, params.tsUtc);
    }

    if (result.protectiveStopNeeded && dec(result.round.currentQty).gt("0")) {
      await this.syncProtectiveBarriers(result.round, params.subAccount, params.instrument, params.tsUtc);
    }

    if (
      result.round.status === "CLOSED" ||
      result.round.status === "CANCELLED" ||
      result.round.status === "LIQUIDATED"
    ) {
      await this.cancelActiveProtectiveOrders(result.round, params.subAccount, params.instrument, params.tsUtc);
    }

    return result;
  }

  private async syncProtectiveBarriers(
    round: PositionRound,
    subAccount: SubAccountConfig,
    instrument: Instrument,
    tsUtc: number,
  ): Promise<void> {
    const adapter = this.getVenueAdapter(subAccount);
    const activeOrders = this.ledger.listOrders({ roundId: round.roundId, activeOnly: true });
    const existingStop = activeOrders.find((o) => o.purpose === "HARD_STOP");
    const stopSide = round.direction === "long" ? "SELL" : "BUY";
    const newClientOrderId = makeClientOrderId("sl");

    const ack = await adapter.replaceStopOrder({
      subAccountId: subAccount.subAccountId,
      roundId: round.roundId,
      instrument,
      ...(existingStop ? { oldClientOrderId: existingStop.clientOrderId, oldAlgoOrderId: existingStop.algoOrderId } : {}),
      newClientOrderId,
      side: stopSide,
      qty: round.currentQty,
      stopPrice: round.stopLossPrice,
      marginMode: round.marginMode,
      leverage: round.leverage,
      tsUtc,
    });

    if (existingStop) {
      this.ledger.saveOrder({
        ...existingStop,
        status: "CANCELLED",
        updatedTs: tsUtc,
      });
    }

    const stopOrder: ExecutionOrder = {
      orderId: `ord-${randomUUID()}`,
      clientOrderId: newClientOrderId,
      ...(ack.exchangeOrderId ? { exchangeOrderId: ack.exchangeOrderId } : {}),
      ...(ack.algoOrderId ? { algoOrderId: ack.algoOrderId } : {}),
      subAccountId: round.subAccountId,
      roundId: round.roundId,
      instrumentId: round.instrumentId,
      side: stopSide,
      type: "STOP_MARKET",
      purpose: "HARD_STOP",
      status: ack.status,
      stopPrice: round.stopLossPrice,
      requestedQty: round.currentQty,
      filledQty: ZERO_DEC,
      fee: ZERO_DEC,
      feeAsset: instrument.quoteAsset,
      reduceOnly: true,
      postOnly: false,
      createdTs: tsUtc,
      updatedTs: tsUtc,
    };
    this.ledger.saveOrder(stopOrder);
    const updatedRound: PositionRound = {
      ...round,
      venueStopOrderId: ack.algoOrderId ?? ack.exchangeOrderId ?? newClientOrderId,
    };
    this.ledger.saveRound(updatedRound, tsUtc);
    this.eventStream.emit({ type: "execution.order_updated", tsUtc, order: stopOrder });
    this.eventStream.emit({ type: "execution.round_updated", tsUtc, round: updatedRound });

    // Place take-profit orders if none open yet
    const existingTps = activeOrders.filter((o) => o.purpose === "TAKE_PROFIT");
    if (existingTps.length === 0 && round.takeProfitTargets.length > 0) {
      const totalQty = dec(round.currentQty);
      for (const target of round.takeProfitTargets) {
        const tpQty = totalQty.times(dec(target.ratioPct).dividedBy(dec("100")));
        if (tpQty.lte("0")) continue;
        const tpCid = makeClientOrderId("tp");
        const tpAck = await adapter.submitOrder({
          subAccountId: round.subAccountId,
          roundId: round.roundId,
          instrument,
          clientOrderId: tpCid,
          side: stopSide,
          type: "TAKE_PROFIT_MARKET",
          purpose: "TAKE_PROFIT",
          qty: fmtDec(tpQty),
          stopPrice: target.price,
          reduceOnly: true,
          postOnly: false,
          marginMode: round.marginMode,
          leverage: round.leverage,
          tsUtc,
        });
        const tpOrder: ExecutionOrder = {
          orderId: `ord-${randomUUID()}`,
          clientOrderId: tpCid,
          ...(tpAck.exchangeOrderId ? { exchangeOrderId: tpAck.exchangeOrderId } : {}),
          ...(tpAck.algoOrderId ? { algoOrderId: tpAck.algoOrderId } : {}),
          subAccountId: round.subAccountId,
          roundId: round.roundId,
          instrumentId: round.instrumentId,
          side: stopSide,
          type: "TAKE_PROFIT_MARKET",
          purpose: "TAKE_PROFIT",
          status: tpAck.status,
          stopPrice: target.price,
          requestedQty: fmtDec(tpQty),
          filledQty: ZERO_DEC,
          fee: ZERO_DEC,
          feeAsset: instrument.quoteAsset,
          reduceOnly: true,
          postOnly: false,
          createdTs: tsUtc,
          updatedTs: tsUtc,
        };
        this.ledger.saveOrder(tpOrder);
        this.eventStream.emit({ type: "execution.order_updated", tsUtc, order: tpOrder });
      }
    }
  }

  private async cancelActiveProtectiveOrders(
    round: PositionRound,
    subAccount: SubAccountConfig,
    instrument: Instrument,
    tsUtc: number,
  ): Promise<void> {
    const adapter = this.getVenueAdapter(subAccount);
    const activeOrders = this.ledger.listOrders({ roundId: round.roundId, activeOnly: true });
    for (const order of activeOrders) {
      await adapter.cancelOrder({
        instrument,
        clientOrderId: order.clientOrderId,
        exchangeOrderId: order.exchangeOrderId,
        algoOrderId: order.algoOrderId,
        isAlgo: order.type === "STOP_MARKET" || order.type === "TAKE_PROFIT_MARKET",
      });
      const cancelled = { ...order, status: "CANCELLED" as const, updatedTs: tsUtc };
      this.ledger.saveOrder(cancelled);
      this.eventStream.emit({ type: "execution.order_updated", tsUtc, order: cancelled });
    }
  }

  private async evaluateSubAccountCircuitBreakers(
    subAccount: SubAccountConfig,
    tsUtc: number,
  ): Promise<void> {
    const stats = this.ledger.getSubAccountRiskStats(subAccount.subAccountId);
    const wallet = dec(
      this.ledger.getAccountWalletTotal(
        subAccount.subAccountId,
        subAccount.venue,
        subAccount.quoteAsset,
      ),
    );
    const peak = dec(stats.peakEquity).gt("0") ? dec(stats.peakEquity) : wallet;
    const ddPct = peak.gt("0") ? peak.minus(wallet).dividedBy(peak).times(dec("100")) : dec("0");

    if (ddPct.gte(dec(subAccount.peakDrawdownHardPct))) {
      this.transitionMode(
        "LATCHED_STOP",
        "circuit-breaker",
        `Hard drawdown ${fmtDec(ddPct)}% >= ${subAccount.peakDrawdownHardPct}%`,
      );
      return;
    }
    if (
      this.currentMode === "ACTIVE" &&
      (ddPct.gte(dec(subAccount.peakDrawdownSoftPct)) ||
        stats.consecutiveLosses >= subAccount.maxConsecutiveLosses)
    ) {
      this.transitionMode(
        "REDUCING",
        "circuit-breaker",
        `Drawdown=${fmtDec(ddPct)}% consecutiveLosses=${stats.consecutiveLosses}`,
      );
      this.healthReporter.reportAnomaly({
        code: "RISK_CIRCUIT_BREAKER_REDUCING",
        category: "gateway",
        severity: "warn",
        sourceLayer: "core",
        venue: subAccount.venue,
        message: `Sub-account ${subAccount.subAccountId} shifted to REDUCING (dd=${fmtDec(ddPct)}%, losses=${stats.consecutiveLosses})`,
        ts: tsUtc,
      });
    }
  }

  async intervene(
    interventionInput: ExecutionIntervention,
    options?: { readonly principal?: Principal },
  ): Promise<ExecutionInterventionReceipt> {
    return this.enqueue(async () => {
      const intervention = ExecutionInterventionSchema.parse(interventionInput);
      const subAccount = this.ledger.getSubAccount(intervention.subAccountId);
      if (!subAccount) {
        throw new Error(`Unknown subAccountId: ${intervention.subAccountId}`);
      }
      const round = this.ledger.getRound(intervention.roundId);
      if (!round) {
        return {
          commandId: intervention.commandId,
          roundId: intervention.roundId,
          kind: intervention.kind,
          status: "COMMAND_STALE",
          message: `Round ${intervention.roundId} not found`,
          ledgerSeq: this.ledger.getCurrentSeq(),
        };
      }
      if (round.subAccountId !== subAccount.subAccountId) {
        return {
          commandId: intervention.commandId,
          roundId: intervention.roundId,
          kind: intervention.kind,
          status: "REJECTED",
          message: `ROUND_SUB_ACCOUNT_MISMATCH: Round ${round.roundId} belongs to ${round.subAccountId}, not ${subAccount.subAccountId}`,
          ledgerSeq: round.ledgerSeq,
        };
      }
      if (options?.principal === "EXTERNAL_AGENT") {
        if (subAccount.mode !== "paper" || subAccount.agentAutonomyMode !== "PAPER_AUTONOMOUS") {
          return {
            commandId: intervention.commandId,
            roundId: intervention.roundId,
            kind: intervention.kind,
            status: "REJECTED",
            message: `PAPER_AUTONOMY_REQUIRED: EXTERNAL_AGENT intervention requires paper sub-account with PAPER_AUTONOMOUS (got mode=${subAccount.mode}, autonomy=${subAccount.agentAutonomyMode ?? "DRAFT_ONLY"})`,
            ledgerSeq: round.ledgerSeq,
          };
        }
        const allowedKinds = new Set<string>(AUTONOMOUS_INTERVENTION_KINDS);
        if (
          !allowedKinds.has(intervention.kind) ||
          intervention.humanConfirmedRiskIncrease === true
        ) {
          return {
            commandId: intervention.commandId,
            roundId: intervention.roundId,
            kind: intervention.kind,
            status: "REJECTED",
            message: `FORBIDDEN_AUTONOMOUS_INTERVENTION: EXTERNAL_AGENT cannot perform ${intervention.kind}`,
            ledgerSeq: round.ledgerSeq,
          };
        }
      }
      const instrument = this.resolveInstrument(round.instrumentId);
      const markPrice =
        this.latestMarkByInstrument.get(round.instrumentId) ??
        this.latestPriceByInstrument.get(round.instrumentId) ??
        round.entryAvgPrice;
      const equity = this.ledger.getAccountWalletTotal(
        subAccount.subAccountId,
        subAccount.venue,
        subAccount.quoteAsset,
      );

      const result = this.roundMachine.applyIntervention({
        intervention,
        instrument,
        subAccount,
        markPrice,
        accountEquity: equity,
      });

      this.eventStream.emit({
        type: "execution.intervention",
        tsUtc: intervention.tsUtc,
        receipt: result.receipt,
      });

      if (result.receipt.status === "APPLIED" && result.receipt.round) {
        const updatedRound = result.receipt.round;
        this.eventStream.emit({
          type: "execution.round_updated",
          tsUtc: intervention.tsUtc,
          round: updatedRound,
        });

        if (result.stopUpdated && dec(updatedRound.currentQty).gt("0")) {
          await this.syncProtectiveBarriers(updatedRound, subAccount, instrument, intervention.tsUtc);
        }

        if (result.cancelPendingEntryOrders) {
          const adapter = this.getVenueAdapter(subAccount);
          const openOrders = this.ledger.listOrders({ roundId: updatedRound.roundId, activeOnly: true });
          for (const ord of openOrders) {
            if (ord.purpose === "ENTRY" || ord.purpose === "ADD_ON") {
              await adapter.cancelOrder({
                instrument,
                clientOrderId: ord.clientOrderId,
                exchangeOrderId: ord.exchangeOrderId,
              });
              const cancelled = { ...ord, status: "CANCELLED" as const, updatedTs: intervention.tsUtc };
              this.ledger.saveOrder(cancelled);
              this.eventStream.emit({
                type: "execution.order_updated",
                tsUtc: intervention.tsUtc,
                order: cancelled,
              });
              if (ord.planId) {
                const pendId = `pend-${ord.planId}`;
                const transfer = this.ledger.getTransfer(pendId);
                if (transfer && transfer.status === "pending") {
                  const voided = this.ledger.voidPendingReserve(pendId, intervention.tsUtc, "void");
                  this.eventStream.emit({
                    type: "execution.ledger_posted",
                    tsUtc: intervention.tsUtc,
                    transfer: voided,
                  });
                }
              }
            }
          }
        }

        if (result.exitOrderSpec) {
          const adapter = this.getVenueAdapter(subAccount);
          if (
            subAccount.mode === "paper" &&
            !this.latestMarkByInstrument.has(round.instrumentId) &&
            !this.latestPriceByInstrument.has(round.instrumentId) &&
            dec(markPrice).gt("0")
          ) {
            this.latestPriceByInstrument.set(round.instrumentId, markPrice);
            this.paperAdapter.updateMarketPrice(round.instrumentId, markPrice);
          }
          const exitSide = updatedRound.direction === "long" ? "SELL" : "BUY";
          const exitCid = makeClientOrderId("int");
          const exitOrder: ExecutionOrder = {
            orderId: `ord-${randomUUID()}`,
            clientOrderId: exitCid,
            subAccountId: subAccount.subAccountId,
            roundId: updatedRound.roundId,
            instrumentId: updatedRound.instrumentId,
            side: exitSide,
            type: "MARKET",
            purpose: result.exitOrderSpec.purpose,
            status: "OPEN",
            requestedQty: result.exitOrderSpec.qty,
            filledQty: ZERO_DEC,
            fee: ZERO_DEC,
            feeAsset: instrument.quoteAsset,
            reduceOnly: true,
            postOnly: false,
            createdTs: intervention.tsUtc,
            updatedTs: intervention.tsUtc,
          };
          this.ledger.saveOrder(exitOrder);
          const ack = await adapter.submitOrder({
            subAccountId: subAccount.subAccountId,
            roundId: updatedRound.roundId,
            instrument,
            clientOrderId: exitCid,
            side: exitSide,
            type: "MARKET",
            purpose: result.exitOrderSpec.purpose,
            qty: result.exitOrderSpec.qty,
            reduceOnly: true,
            postOnly: false,
            marginMode: updatedRound.marginMode,
            leverage: updatedRound.leverage,
            tsUtc: intervention.tsUtc,
          });
          if (dec(ack.filledQty).gt("0") && ack.avgFillPrice) {
            const fillRes = await this.handleFillInternal({
              roundId: updatedRound.roundId,
              orderId: exitOrder.orderId,
              fillPrice: ack.avgFillPrice,
              fillQty: ack.filledQty,
              fee: ack.fee,
              feeAsset: ack.feeAsset,
              isMaker: ack.isMaker,
              slippageCost: ack.slippageCost,
              tsUtc: ack.tsUtc,
              subAccount,
              instrument,
            });
            return {
              ...result.receipt,
              round: fillRes.round,
              order: fillRes.order,
              ledgerSeq: fillRes.round.ledgerSeq,
            };
          }
        }
      }

      return result.receipt;
    });
  }

  async processMarketBar(bar: BarRecord, tsUtc = this.now()): Promise<void> {
    await this.enqueue(async () => {
      this.latestPriceByInstrument.set(bar.instrumentId, bar.close);
      if (!this.latestMarkByInstrument.has(bar.instrumentId)) {
        this.latestMarkByInstrument.set(bar.instrumentId, bar.close);
      }
      const paperFills = this.paperAdapter.onMarketBar(bar, tsUtc);
      for (const pf of paperFills) {
        const order = this.ledger.getOrderByClientOrderId(pf.clientOrderId);
        const subAccount = this.ledger.getSubAccount(pf.subAccountId);
        const inst = this.instrumentCatalog?.get(pf.instrumentId);
        if (!order || !subAccount || !inst) continue;
        await this.handleFillInternal({
          roundId: pf.roundId,
          orderId: order.orderId,
          fillPrice: pf.fillPrice,
          fillQty: pf.fillQty,
          fee: pf.fee,
          feeAsset: pf.feeAsset,
          isMaker: pf.isMaker,
          slippageCost: pf.slippageCost,
          tsUtc: pf.tsUtc,
          subAccount,
          instrument: inst,
          pendingTransferId: order.planId ? `pend-${order.planId}` : undefined,
        });
      }

      // Evaluate trailing stops & 3D time-stops for active rounds on this instrument
      const inst = this.instrumentCatalog?.get(bar.instrumentId);
      if (!inst) return;
      const activeRounds = this.ledger.listRounds({
        instrumentId: bar.instrumentId,
        activeOnly: true,
      });
      for (const round of activeRounds) {
        const subAccount = this.ledger.getSubAccount(round.subAccountId);
        if (!subAccount || subAccount.mode !== "paper") continue;

        const trailed = this.roundMachine.evaluateTrailingStopUpdate({
          round,
          instrument: inst,
          currentHigh: bar.high,
          currentLow: bar.low,
        });
        if (trailed) {
          this.ledger.saveRound(trailed, tsUtc);
          await this.syncProtectiveBarriers(trailed, subAccount, inst, tsUtc);
        }

        if (this.roundMachine.isTimeStopTriggered(trailed ?? round, tsUtc)) {
          const targetRound = trailed ?? round;
          const exitSide = targetRound.direction === "long" ? "SELL" : "BUY";
          const cid = makeClientOrderId("ts");
          const timeOrder: ExecutionOrder = {
            orderId: `ord-${randomUUID()}`,
            clientOrderId: cid,
            subAccountId: subAccount.subAccountId,
            roundId: targetRound.roundId,
            instrumentId: targetRound.instrumentId,
            side: exitSide,
            type: "MARKET",
            purpose: "TIME_STOP",
            status: "OPEN",
            requestedQty: targetRound.currentQty,
            filledQty: ZERO_DEC,
            fee: ZERO_DEC,
            feeAsset: inst.quoteAsset,
            reduceOnly: true,
            postOnly: false,
            createdTs: tsUtc,
            updatedTs: tsUtc,
          };
          this.ledger.saveOrder(timeOrder);
          const ack = await this.paperAdapter.submitOrder({
            subAccountId: subAccount.subAccountId,
            roundId: targetRound.roundId,
            instrument: inst,
            clientOrderId: cid,
            side: exitSide,
            type: "MARKET",
            purpose: "TIME_STOP",
            qty: targetRound.currentQty,
            reduceOnly: true,
            postOnly: false,
            marginMode: targetRound.marginMode,
            leverage: targetRound.leverage,
            tsUtc,
          });
          if (dec(ack.filledQty).gt("0") && ack.avgFillPrice) {
            await this.handleFillInternal({
              roundId: targetRound.roundId,
              orderId: timeOrder.orderId,
              fillPrice: ack.avgFillPrice,
              fillQty: ack.filledQty,
              fee: ack.fee,
              feeAsset: ack.feeAsset,
              isMaker: ack.isMaker,
              slippageCost: ack.slippageCost,
              tsUtc,
              subAccount,
              instrument: inst,
            });
          }
        }
      }
    });
  }

  async processDerivativeRecord(record: DerivativeRecord): Promise<void> {
    if (record.kind !== "mark_price" && record.kind !== "funding_rate") {
      return;
    }
    await this.enqueue(async () => {
      if (record.kind === "mark_price") {
        this.latestMarkByInstrument.set(record.instrumentId, record.value);
        this.paperAdapter.updateMarkPrice(record);

        const inst = this.instrumentCatalog?.get(record.instrumentId);
        if (!inst) return;
        const spec = resolveExecutionInstrumentSpec(inst);
        const rounds = this.ledger.listRounds({
          instrumentId: record.instrumentId,
          activeOnly: true,
        });
        for (const round of rounds) {
          const sub = this.ledger.getSubAccount(round.subAccountId);
          if (!sub || sub.mode !== "paper" || dec(round.currentQty).lte("0")) continue;
          const liqPrice = calculateIsolatedLiquidationPrice({
            direction: round.direction,
            entryPrice: round.entryAvgPrice,
            qty: round.currentQty,
            lockedMargin: round.lockedMargin,
            brackets: spec.leverageBrackets,
            liquidationFeeRate: spec.liquidationFeeRate,
          });
          if (
            shouldTriggerIsolatedLiquidation({
              direction: round.direction,
              markPrice: record.value,
              liquidationPrice: liqPrice,
            })
          ) {
            const exitSide = round.direction === "long" ? "SELL" : "BUY";
            const cid = makeClientOrderId("liq");
            const liqOrder: ExecutionOrder = {
              orderId: `ord-${randomUUID()}`,
              clientOrderId: cid,
              subAccountId: sub.subAccountId,
              roundId: round.roundId,
              instrumentId: round.instrumentId,
              side: exitSide,
              type: "MARKET",
              purpose: "LIQUIDATION",
              status: "OPEN",
              requestedQty: round.currentQty,
              filledQty: ZERO_DEC,
              fee: ZERO_DEC,
              feeAsset: inst.quoteAsset,
              reduceOnly: true,
              postOnly: false,
              createdTs: record.tsAvailable,
              updatedTs: record.tsAvailable,
            };
            this.ledger.saveOrder(liqOrder);
            const liqNotional = dec(round.currentQty).times(dec(liqPrice));
            const penalty = fmtDec(liqNotional.times(dec(spec.liquidationFeeRate)));
            await this.handleFillInternal({
              roundId: round.roundId,
              orderId: liqOrder.orderId,
              fillPrice: liqPrice,
              fillQty: round.currentQty,
              fee: ZERO_DEC,
              feeAsset: inst.quoteAsset,
              isMaker: false,
              isLiquidation: true,
              liquidationPenalty: penalty,
              tsUtc: record.tsAvailable,
              subAccount: sub,
              instrument: inst,
            });
          }
        }
      } else if (record.kind === "funding_rate") {
        // Settle paper funding for active rounds
        const rounds = this.ledger.listRounds({
          instrumentId: record.instrumentId,
          activeOnly: true,
        });
        for (const round of rounds) {
          const sub = this.ledger.getSubAccount(round.subAccountId);
          if (!sub || sub.mode !== "paper" || dec(round.currentQty).lte("0")) continue;
          const mark =
            this.latestMarkByInstrument.get(record.instrumentId) ?? round.entryAvgPrice;
          const notional = dec(round.currentQty).times(dec(mark));
          const rawPayment = notional.times(dec(record.value));
          const signedCashflow =
            round.direction === "long" ? rawPayment.negated() : rawPayment;
          const tx = this.ledger.bookFunding({
            transferId: `fund-${round.roundId}-${record.tsEvent}`,
            subAccountId: sub.subAccountId,
            venue: sub.venue,
            asset: sub.quoteAsset,
            roundId: round.roundId,
            amount: fmtDec(signedCashflow),
            tsUtc: record.tsAvailable,
          });
          const updatedRound: PositionRound = {
            ...round,
            netFunding: fmtDec(dec(round.netFunding).plus(signedCashflow)),
            ledgerSeq: tx.seq,
          };
          this.ledger.saveRound(updatedRound, record.tsAvailable);
          this.eventStream.emit({
            type: "execution.ledger_posted",
            tsUtc: record.tsAvailable,
            transfer: tx,
          });
        }
      }
    });
  }

  processOrderBookSummary(record: OrderBookSummaryRecord): void {
    this.paperAdapter.updateOrderBookSummary(record);
  }

  async reconcileWithVenue(
    subAccountId = "paper-default",
    trigger: ReconciliationReport["trigger"] = "manual",
  ): Promise<ReconciliationReport> {
    if (this.reconcileHandler) {
      return this.reconcileHandler(subAccountId, trigger);
    }
    const sub = this.ledger.getSubAccount(subAccountId);
    if (sub && sub.mode === "live") {
      try {
        const adapter = this.getVenueAdapter(sub);
        const report = await this.reconciliationEngine.reconcile({
          subAccount: sub,
          adapter,
          trigger,
          currentMode: this.currentMode,
        });
        this.eventStream.emit({
          type: "execution.reconciliation",
          tsUtc: report.checkedTs,
          report,
        });
        return report;
      } catch (error) {
        const checkedTs = this.now();
        const errMsg = error instanceof Error ? error.message : String(error);
        this.transitionMode(
          "LATCHED_STOP",
          "reconciler",
          `Fail-closed reconciliation failed: ${errMsg}`,
        );
        const failedReport: ReconciliationReport = {
          reportId: `rec-${randomUUID()}`,
          subAccountId,
          venue: sub.venue,
          trigger,
          status: "FAILED_CLOSED",
          checkedTs,
          venuePositionCount: 0,
          venueOpenOrderCount: 0,
          venueAlgoOrderCount: 0,
          voidedPendingOrders: 0,
          resolvedUnknownOutbox: 0,
          discrepancies: [
            {
              kind: "VENUE_UNAVAILABLE",
              severity: "critical",
              message: errMsg,
              actionTaken: "LATCHED_STOP",
            },
          ],
          recommendedMode: "LATCHED_STOP",
        };
        this.ledger.saveReconciliationReport(failedReport);
        this.eventStream.emit({
          type: "execution.reconciliation",
          tsUtc: checkedTs,
          report: failedReport,
        });
        return failedReport;
      }
    }
    const report: ReconciliationReport = {
      reportId: `rec-${randomUUID()}`,
      subAccountId,
      venue: sub?.venue ?? "binance",
      trigger,
      status: "MATCHED",
      checkedTs: this.now(),
      venuePositionCount: 0,
      venueOpenOrderCount: 0,
      venueAlgoOrderCount: 0,
      voidedPendingOrders: 0,
      resolvedUnknownOutbox: 0,
      discrepancies: [],
      recommendedMode: this.currentMode,
    };
    this.ledger.saveReconciliationReport(report);
    this.eventStream.emit({
      type: "execution.reconciliation",
      tsUtc: report.checkedTs,
      report,
    });
    return report;
  }

  getLatestMarketPrice(instrumentId: string): DecimalStr | undefined {
    return (
      this.latestPriceByInstrument.get(instrumentId) ??
      this.latestMarkByInstrument.get(instrumentId)
    );
  }

  async getLedgerSeq(): Promise<number> {
    return this.ledger.getCurrentSeq();
  }

  async listSubAccounts(): Promise<readonly SubAccountConfig[]> {
    return this.ledger.listSubAccounts();
  }

  async upsertSubAccount(config: SubAccountConfig): Promise<SubAccountConfig> {
    const existing = this.ledger.getSubAccount(config.subAccountId);
    return existing ? this.ledger.upsertSubAccount(config) : this.ledger.ensureSubAccount(config);
  }

  upsertScriptAuthorization(auth: ScriptLiveAuthorization): ScriptLiveAuthorization {
    return this.ledger.upsertScriptAuthorization(auth);
  }

  async getAccountSummary(subAccountId = "paper-default"): Promise<SubAccountSummary | null> {
    const config = this.ledger.getSubAccount(subAccountId);
    if (!config) return null;
    const nowTs = this.now();
    const snap = this.ledger.getBalanceSnapshot(
      config.subAccountId,
      config.venue,
      config.quoteAsset,
      nowTs,
    );
    const activeRounds = this.ledger.listRounds({
      subAccountId: config.subAccountId,
      activeOnly: true,
    });
    let unrealized = dec("0");
    let notional = dec("0");
    let openRiskR = dec("0");
    const oneR = dec(config.initialBalance).times(dec(config.defaultRUnitPct).dividedBy(dec("100")));
    for (const r of activeRounds) {
      const q = dec(r.currentQty);
      if (q.gt("0")) {
        const px =
          this.latestMarkByInstrument.get(r.instrumentId) ??
          this.latestPriceByInstrument.get(r.instrumentId) ??
          r.entryAvgPrice;
        const upnl = dec(
          calculateUnrealizedPnl({
            direction: r.direction,
            entryAvgPrice: r.entryAvgPrice,
            currentQty: r.currentQty,
            markPrice: px,
          }),
        );
        unrealized = unrealized.plus(upnl);
        notional = notional.plus(q.times(dec(px)));
        const slBeyondBe =
          r.direction === "long"
            ? dec(r.stopLossPrice).gte(dec(r.entryAvgPrice))
            : dec(r.stopLossPrice).lte(dec(r.entryAvgPrice));
        if (!slBeyondBe && oneR.gt("0")) {
          const rAmt = dec(r.entryAvgPrice).minus(dec(r.stopLossPrice)).abs().times(q);
          openRiskR = openRiskR.plus(rAmt.dividedBy(oneR));
        }
      }
    }
    const equity = dec(snap.balances.ASSET_AVAILABLE)
      .plus(dec(snap.balances.ASSET_PENDING_RESERVE))
      .plus(dec(snap.balances.ASSET_MARGIN_LOCKED))
      .plus(unrealized);
    const stats = this.ledger.getSubAccountRiskStats(subAccountId);
    const peak = dec(stats.peakEquity).gt(equity) ? dec(stats.peakEquity) : equity;
    const drawdownPct = peak.gt("0")
      ? peak.minus(equity).dividedBy(peak).times(dec("100"))
      : dec("0");
    const compositeLeverage = equity.gt("0") ? notional.dividedBy(equity) : dec("0");

    return {
      config,
      balances: snap.balances,
      equity: fmtDec(equity),
      unrealizedPnl: fmtDec(unrealized),
      compositeLeverage: fmtDec(compositeLeverage),
      openRiskR: fmtDec(openRiskR),
      dailyPnl: stats.dailyPnl,
      peakEquity: fmtDec(peak),
      drawdownPct: fmtDec(drawdownPct),
      consecutiveLosses: stats.consecutiveLosses,
      activeRoundCount: activeRounds.length,
      ledgerSeq: snap.ledgerSeq,
    };
  }

  listActiveRoundInstruments(): readonly string[] {
    const active = this.ledger.listRounds({ activeOnly: true });
    const unique = new Set<string>();
    for (const round of active) {
      if (round.mode !== "backtest") {
        unique.add(round.instrumentId);
      }
    }
    return Array.from(unique);
  }

  async listRounds(filter?: {
    readonly subAccountId?: string;
    readonly instrumentId?: string;
    readonly activeOnly?: boolean;
  }): Promise<readonly PositionRound[]> {
    return this.ledger.listRounds(filter);
  }

  async listOrders(filter?: {
    readonly subAccountId?: string;
    readonly roundId?: string;
    readonly limit?: number;
  }): Promise<readonly ExecutionOrder[]> {
    return this.ledger.listOrders(filter);
  }

  async listFills(filter?: {
    readonly subAccountId?: string;
    readonly roundId?: string;
    readonly limit?: number;
  }): Promise<readonly ExecutionFill[]> {
    return this.ledger.listFills(filter);
  }

  async listLedgerTransfers(filter?: {
    readonly subAccountId?: string;
    readonly roundId?: string;
    readonly limit?: number;
  }): Promise<readonly LedgerTransfer[]> {
    return this.ledger.listTransfers(filter);
  }

  async listJournalEntries(filter?: {
    readonly subAccountId?: string;
    readonly limit?: number;
  }): Promise<readonly TradeJournalEntry[]> {
    return this.ledger.listJournalEntries(filter);
  }

  async getJournalSummary(subAccountId = "paper-default"): Promise<TradeJournalSummary> {
    return this.ledger.getJournalSummary(subAccountId);
  }

  async listReconciliationReports(
    subAccountId?: string,
    limit?: number,
  ): Promise<readonly ReconciliationReport[]> {
    return this.ledger.listReconciliationReports(subAccountId, limit);
  }
}
