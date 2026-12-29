import { createHash, randomUUID } from "node:crypto";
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
  type IndependentMarketQuote,
  type Instrument,
  type InstrumentCatalog,
  type LedgerTransfer,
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
  type Timeframe,
  type TradeJournalEntry,
  type TradeJournalSummary,
  type TradePlanPayload,
} from "@talaria/types";
import { NOOP_HEALTH_READER, NOOP_HEALTH_REPORTER } from "@talaria/types";
import type { CoreEventStreamImpl } from "../event-stream.js";
import type { ModeChangeMeta } from "../execution-seam.js";
import { expectedBarCloseTs } from "../chart-analytics.js";
import {
  dec,
  fmtDec,
  resolveExecutionInstrumentSpec,
  roundDownToStep,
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
  type InterventionIntentAction,
  type InterventionIntentRecord,
} from "./two-phase-ledger.js";
import {
  PaperExecutionAdapter,
  type ExecutionVenuePort,
  type ReadOnlyExecutionVenuePort,
  type VenueCancelAck,
  type VenueOrderAck,
  type VenueOrderSnapshot,
  type VenueSubmitOrderRequest,
} from "./venue-port.js";

export interface ExecutionEngineOptions {
  readonly eventStream: CoreEventStreamImpl;
  readonly ledgerDbPath?: string;
  readonly ledger?: TwoPhaseLedger;
  readonly instrumentCatalog?: InstrumentCatalog;
  readonly initialMode?: SystemTradingMode;
  readonly now?: () => number;
  readonly onModeChange?: (
    mode: SystemTradingMode,
    tsUtc: number,
    meta?: ModeChangeMeta,
  ) => void;
  readonly healthReporter?: HealthReporter;
  readonly healthReader?: HealthReader;
  readonly defaultSubAccount?: SubAccountConfig;
  readonly paperAdapter?: PaperExecutionAdapter;
  readonly liveAdapters?: ReadonlyMap<string, ExecutionVenuePort>;
  readonly reentrancyEnqueue?: <T>(fn: () => Promise<T>) => Promise<T>;
  /**
   * When false (default), live sub-accounts cannot be created/activated and any persisted
   * live-capable ACTIVE mode is downgraded to ANALYSIS_ONLY on startup.
   */
  readonly allowLiveTrading?: boolean;
}

const HUMAN_ACTOR_PATTERN = /^human(?:[:_-]|$)/i;
const MARK_PRICE_MAX_STALE_MS = 60_000;

interface SyncProtectiveStopResult {
  readonly status: "OPEN" | "FILLED" | "FAILED" | "UNKNOWN";
  readonly oldStopCancelled: boolean;
  readonly round: PositionRound;
  readonly error?: string;
}

export function makeClientOrderId(
  prefix: string,
  roundId: string,
  purpose: string,
  legSeq: number,
): string {
  const cleanPrefix = prefix.replace(/[^a-zA-Z0-9]/g, "").toLowerCase().slice(0, 6) || "tal";
  const digest = createHash("sha256")
    .update(`${cleanPrefix}:${roundId}:${purpose}:${legSeq}`)
    .digest("hex")
    .slice(0, Math.max(8, 28 - cleanPrefix.length));
  return `${cleanPrefix}${digest}`;
}

function isFundingSettlementRecord(record: DerivativeRecord): boolean {
  if (record.kind !== "funding_rate") return false;
  if (record.granularity === "predicted" || record.granularity === "live") return false;
  if (record.granularity === "settlement") return true;
  if (record.nextFundingTs !== undefined && record.tsEvent < record.nextFundingTs) return false;
  return true;
}

function computeIncrementalFillPrice(params: {
  readonly prevFilledQty: DecimalStr;
  readonly prevAvgFillPrice?: DecimalStr;
  readonly venueCumFilledQty: DecimalStr;
  readonly venueAvgFillPrice?: DecimalStr;
}):
  | { readonly kind: "none" }
  | { readonly kind: "fill"; readonly deltaQty: DecimalStr; readonly fillPrice: DecimalStr }
  | { readonly kind: "invalid"; readonly reason: string } {
  const prevQty = dec(params.prevFilledQty);
  const venueQty = dec(params.venueCumFilledQty);
  if (venueQty.lt(prevQty)) {
    return {
      kind: "invalid",
      reason: `venue cumulative filledQty (${params.venueCumFilledQty}) regressed below local filledQty (${params.prevFilledQty})`,
    };
  }
  const deltaQty = venueQty.minus(prevQty);
  if (deltaQty.lte("0")) {
    return { kind: "none" };
  }
  if (!params.venueAvgFillPrice || !dec(params.venueAvgFillPrice).gt("0")) {
    return {
      kind: "invalid",
      reason: `missing or non-positive venue avgFillPrice for cumulative fill ${params.venueCumFilledQty}`,
    };
  }
  const venueAvg = dec(params.venueAvgFillPrice);
  if (prevQty.lte("0")) {
    return {
      kind: "fill",
      deltaQty: fmtDec(deltaQty),
      fillPrice: fmtDec(venueAvg),
    };
  }
  if (!params.prevAvgFillPrice || !dec(params.prevAvgFillPrice).gt("0")) {
    return {
      kind: "invalid",
      reason: `missing local avgFillPrice for previously recorded fillQty=${params.prevFilledQty}`,
    };
  }
  const prevAvg = dec(params.prevAvgFillPrice);
  const deltaNotional = venueQty.times(venueAvg).minus(prevQty.times(prevAvg));
  const incrementalPrice = deltaNotional.dividedBy(deltaQty);
  if (incrementalPrice.lte("0")) {
    return {
      kind: "invalid",
      reason: `derived incremental fill price (${fmtDec(incrementalPrice)}) is non-positive`,
    };
  }
  return {
    kind: "fill",
    deltaQty: fmtDec(deltaQty),
    fillPrice: fmtDec(incrementalPrice),
  };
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
  private readonly onModeChange?: (
    mode: SystemTradingMode,
    tsUtc: number,
    meta?: ModeChangeMeta,
  ) => void;
  private readonly healthReporter: HealthReporter;
  private readonly healthReader: HealthReader;
  private readonly allowLiveTrading: boolean;
  /** Cold-start fallback prices (entryAvgPrice / plan entryPrice) used solely for valuation. */
  private readonly valuationFallbackByInstrument = new Map<string, DecimalStr>();
  /** Independent live quotes populated strictly by market bar closes/ticks. */
  private readonly latestBarQuoteByInstrument = new Map<
    string,
    IndependentMarketQuote & { readonly tsEvent: number; readonly timeframe: Timeframe }
  >();
  /** Independent live quotes populated strictly by mark_price derivative events. */
  private readonly latestMarkQuoteByInstrument = new Map<
    string,
    IndependentMarketQuote & { readonly tsEvent: number }
  >();
  /** Desired target stop prices tracked separately from active venue stop prices. */
  private readonly desiredStopPriceByRoundId = new Map<string, DecimalStr>();
  private readonly latestPredictedFundingByInstrument = new Map<
    string,
    { readonly value: DecimalStr; readonly nextFundingTs: number }
  >();
  private readonly pendingNewEntryByKey = new Map<
    string,
    { readonly planId: string; readonly pendingTransferId: string; readonly expiresAtTs: number }
  >();
  private readonly scriptDailyCount = new Map<string, number>();
  private queueTail: Promise<void> = Promise.resolve();
  private currentMode: SystemTradingMode;
  private modeEpoch = 0;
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
    this.allowLiveTrading = options.allowLiveTrading === true;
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

    if (options.defaultSubAccount?.mode === "live" && !this.allowLiveTrading) {
      throw new Error(
        `LIVE_TRADING_DISABLED: defaultSubAccount '${options.defaultSubAccount.subAccountId}' cannot use mode 'live' when allowLiveTrading is false`,
      );
    }

    const defaultSub =
      options.defaultSubAccount ??
      createDefaultSubAccountConfig("paper-default", this.now(), {
        mode: "paper",
        venue: "binance",
      });
    this.ledger.ensureSubAccount(defaultSub);
    this.hydratePaperAdapterFromLedger();

    if (!this.allowLiveTrading && this.currentMode === "ACTIVE") {
      const activeLiveSubs = this.ledger
        .listSubAccounts()
        .filter((sub) => sub.active && sub.mode === "live");
      if (activeLiveSubs.length > 0 || this.liveAdapters.size > 0) {
        const reason =
          activeLiveSubs.length > 0
            ? `Downgraded ACTIVE to ANALYSIS_ONLY on startup: allowLiveTrading is false while live sub-account(s) [${activeLiveSubs.map((s) => s.subAccountId).join(", ")}] are active`
            : "Downgraded ACTIVE to ANALYSIS_ONLY on startup: allowLiveTrading is false while live venue adapter(s) are registered";
        this.transitionMode("ANALYSIS_ONLY", "system-startup", reason);
        this.healthReporter.reportAnomaly({
          code: "LIVE_TRADING_DISABLED_DOWNGRADE",
          category: "gateway",
          severity: "warn",
          sourceLayer: "core",
          message: reason,
          ts: this.now(),
        });
      }
    }

    const openIntents = this.ledger.listInterventionIntents({
      phases: ["PENDING", "UNKNOWN"],
    });
    if (openIntents.length > 0) {
      this.healthReporter.reportAnomaly({
        code: "PENDING_INTERVENTION_RECOVERY_REQUIRED",
        category: "gateway",
        severity: "warn",
        sourceLayer: "core",
        message: `Found ${openIntents.length} open intervention intent(s) awaiting venue reconciliation on startup`,
        ts: this.now(),
      });
    }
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

  private assertLiveMutationAllowed(subAccount: SubAccountConfig): void {
    if (!this.allowLiveTrading && subAccount.mode === "live") {
      throw new Error(
        `LIVE_TRADING_DISABLED: live execution is disabled (allowLiveTrading=false) for sub-account '${subAccount.subAccountId}'`,
      );
    }
  }

  getVenueAdapter(subAccount: SubAccountConfig): ExecutionVenuePort {
    if (subAccount.mode === "paper" || subAccount.mode === "backtest") {
      return this.paperAdapter;
    }
    this.assertLiveMutationAllowed(subAccount);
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

  private getReadOnlyVenueAdapter(subAccount: SubAccountConfig): ReadOnlyExecutionVenuePort {
    const baseAdapter: ExecutionVenuePort | undefined =
      subAccount.mode === "paper" || subAccount.mode === "backtest"
        ? this.paperAdapter
        : (this.liveAdapters.get(subAccount.subAccountId) ??
          this.liveAdapters.get(subAccount.venue));
    if (!baseAdapter) {
      throw new Error(
        `NO_LIVE_ADAPTER: no live venue adapter configured for ${subAccount.subAccountId} (${subAccount.venue})`,
      );
    }
    const readOnly: ReadOnlyExecutionVenuePort = {
      venue: baseAdapter.venue,
      isLive: baseAdapter.isLive,
      queryOrder: (params) => baseAdapter.queryOrder(params),
      queryOpenOrders: (instrument) => baseAdapter.queryOpenOrders(instrument),
      queryOpenAlgoOrders: (instrument) => baseAdapter.queryOpenAlgoOrders(instrument),
      queryPositions: (instrument) => baseAdapter.queryPositions(instrument),
      queryBalances: () => baseAdapter.queryBalances(),
      ...(baseAdapter.queryFundingHistory
        ? { queryFundingHistory: (sinceTs?: number) => baseAdapter.queryFundingHistory!(sinceTs) }
        : {}),
      ...(baseAdapter.queryLeverageBrackets
        ? {
            queryLeverageBrackets: (instrument: Instrument) =>
              baseAdapter.queryLeverageBrackets!(instrument),
          }
        : {}),
    };
    return Object.freeze(readOnly);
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
      void this.sweepExpiredPendingReserves(this.now()).catch(() => {});
      for (const sub of this.ledger.listSubAccounts()) {
        if (this.allowLiveTrading && sub.active && sub.mode === "live") {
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
        !this.valuationFallbackByInstrument.has(round.instrumentId)
      ) {
        this.valuationFallbackByInstrument.set(round.instrumentId, round.entryAvgPrice);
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
    this.onModeChange?.(nextMode, tsUtc, {
      fromMode: previousMode,
      reason,
      actorId,
    });
    this.currentMode = nextMode;
    this.modeEpoch += 1;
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
    const startEpoch = this.modeEpoch;
    if (nextMode === "ACTIVE") {
      for (const sub of this.ledger.listSubAccounts()) {
        if (sub.active && sub.mode === "live") {
          if (!this.allowLiveTrading) {
            throw new Error(
              `LIVE_TRADING_DISABLED: cannot enter ACTIVE while live sub-account '${sub.subAccountId}' is active (allowLiveTrading=false)`,
            );
          }
          const report = await this.reconcileWithVenue(sub.subAccountId, "startup");
          if (report.status === "FAILED_CLOSED" || report.status === "DISCREPANCY_LATCHED") {
            throw new Error(
              `RECONCILIATION_BLOCKED_ACTIVE: startup reconciliation failed (${report.status})`,
            );
          }
        }
      }
      if (this.currentMode === "LATCHED_STOP") {
        throw new Error(
          "LATCHED_STOP_ACTIVE: trading mode latched during startup reconciliation",
        );
      }
      if (this.modeEpoch !== startEpoch) {
        throw new Error(
          `MODE_TRANSITION_RACE: trading mode changed during startup reconciliation (epoch ${startEpoch} -> ${this.modeEpoch}, current=${this.currentMode})`,
        );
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
        anomaly.code === "RECONCILIATION_FAILED_CLOSED";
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

  private resolveValuationPrice(instrumentId: string, fallback: DecimalStr): DecimalStr {
    return (
      this.getLatestIndependentQuote(instrumentId)?.price ??
      this.valuationFallbackByInstrument.get(instrumentId) ??
      fallback
    );
  }

  private nextLegSeq(roundId: string, purpose: ExecutionOrder["purpose"]): number {
    return this.ledger.getNextOrderLegSeq(roundId, purpose);
  }

  private assertNoAmbiguousOutbox(
    subAccountId: string,
    roundId: string,
    purpose: ExecutionOrder["purpose"],
  ): void {
    const ambiguous = this.ledger
      .listOutboxRecords({ subAccountId, statuses: ["DISPATCHED", "UNKNOWN"] })
      .find((rec) => rec.roundId === roundId && rec.purpose === purpose);
    if (ambiguous) {
      throw new Error(
        `VENUE_ORDER_UNKNOWN: refusing blind resend for ${purpose} on round ${roundId} while outbox ${ambiguous.clientOrderId} is ${ambiguous.status}; reconcile first`,
      );
    }
  }

  private reportLiveUnknownOrder(
    subAccount: SubAccountConfig,
    instrumentId: string,
    clientOrderId: string,
    purpose: string,
    tsUtc: number,
  ): void {
    this.healthReporter.reportAnomaly({
      code: "LIVE_ORDER_UNKNOWN",
      category: "network",
      severity: "error",
      sourceLayer: "core",
      venue: subAccount.venue,
      instrumentId,
      message: `${purpose} order ${clientOrderId} returned ambiguous UNKNOWN state; pending reconciliation`,
      ts: tsUtc,
    });
  }

  private computeActiveRoundsUnrealizedAndNotional(activeRounds: readonly PositionRound[]): {
    readonly unrealized: ReturnType<typeof dec>;
    readonly notional: ReturnType<typeof dec>;
  } {
    let unrealized = dec("0");
    let notional = dec("0");
    for (const r of activeRounds) {
      const q = dec(r.currentQty);
      if (q.gt("0")) {
        const px = this.resolveValuationPrice(r.instrumentId, r.entryAvgPrice);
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
        notional = notional.plus(q.times(dec(px)));
      }
    }
    return { unrealized, notional };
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
    const { unrealized, notional: openNotional } =
      this.computeActiveRoundsUnrealizedAndNotional(activeRounds);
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

  private hasOpenEntryOrder(roundId: string): boolean {
    return this.ledger
      .listOrders({ roundId, activeOnly: true })
      .some(
        (o) =>
          (o.purpose === "ENTRY" || o.purpose === "ADD_ON") &&
          (o.status === "OPEN" ||
            o.status === "PARTIALLY_FILLED" ||
            o.status === "PENDING_SUBMIT" ||
            o.status === "UNKNOWN"),
      );
  }

  private resolveUnprotectedStatus(
    roundId: string,
  ): "PARTIALLY_FILLED_UNPROTECTED" | "ACTIVE_UNPROTECTED" {
    return this.hasOpenEntryOrder(roundId)
      ? "PARTIALLY_FILLED_UNPROTECTED"
      : "ACTIVE_UNPROTECTED";
  }

  private resolveProtectedStatus(
    roundId: string,
  ): "PARTIALLY_FILLED_PROTECTED" | "ACTIVE_PROTECTED" {
    return this.hasOpenEntryOrder(roundId)
      ? "PARTIALLY_FILLED_PROTECTED"
      : "ACTIVE_PROTECTED";
  }

  private markRoundUnprotectedAndLatch(params: {
    readonly round: PositionRound;
    readonly subAccount: SubAccountConfig;
    readonly tsUtc: number;
    readonly source: "execution-engine" | "reconciler";
    readonly anomalyMessage: string;
    readonly latchReason: string;
  }): PositionRound {
    const { venueStopOrderId: _removedStopId, ...roundWithoutStop } = params.round;
    const unprotectedRound: PositionRound = {
      ...roundWithoutStop,
      status: this.resolveUnprotectedStatus(params.round.roundId),
      ledgerSeq: this.ledger.getCurrentSeq(),
    };
    this.ledger.saveRound(unprotectedRound, params.tsUtc);
    this.eventStream.emit({
      type: "execution.round_updated",
      tsUtc: params.tsUtc,
      round: unprotectedRound,
    });
    this.healthReporter.reportAnomaly({
      code: "UNPROTECTED_POSITION_STOP_MISSING",
      category: "gateway",
      severity: "critical",
      sourceLayer: "core",
      venue: params.subAccount.venue,
      instrumentId: params.round.instrumentId,
      message: params.anomalyMessage,
      ts: params.tsUtc,
    });
    this.transitionMode("LATCHED_STOP", params.source, params.latchReason);
    return unprotectedRound;
  }

  // A stop intervention can update the round before the venue acknowledges replacement.
  private hasConfirmedProtection(round: PositionRound): boolean {
    if (
      (round.status !== "ACTIVE_PROTECTED" &&
        round.status !== "PARTIALLY_FILLED_PROTECTED") ||
      !round.venueStopOrderId ||
      this.desiredStopPriceByRoundId.has(round.roundId)
    ) {
      return false;
    }
    return this.ledger.listOrders({ roundId: round.roundId, activeOnly: true }).some((order) =>
      order.purpose === "HARD_STOP" && order.status === "OPEN" && order.reduceOnly &&
      order.stopPrice !== undefined && dec(order.stopPrice).eq(round.stopLossPrice) &&
      dec(order.requestedQty).minus(order.filledQty).eq(round.currentQty),
    );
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
      if (!this.allowLiveTrading && subAccount.mode === "live") {
        return {
          status: "DENY",
          code: "LIVE_TRADING_DISABLED",
          reason: `Live trading is disabled (allowLiveTrading=false) for sub-account '${subAccount.subAccountId}'`,
          steps: [],
        };
      }
      const instrument = this.resolveInstrument(parsedPlan.instrumentId);
      const marketPrice =
        candidate.marketPrice ??
        this.getLatestIndependentQuote(parsedPlan.instrumentId)?.price ??
        this.valuationFallbackByInstrument.get(parsedPlan.instrumentId) ??
        parsedPlan.entryPrice;
      if (!marketPrice) {
        return {
          status: "DENY",
          code: "NO_MARKET_PRICE",
          reason: `No market price available for ${parsedPlan.instrumentId}`,
          steps: [],
        };
      }
      const rawMark = this.latestMarkQuoteByInstrument.get(parsedPlan.instrumentId);
      const rawBar = this.latestBarQuoteByInstrument.get(parsedPlan.instrumentId);
      const markIsStale =
        rawMark !== undefined &&
        rawBar !== undefined &&
        rawBar.tsAvailable - rawMark.tsAvailable > MARK_PRICE_MAX_STALE_MS;
      const markPrice =
        candidate.markPrice ??
        (markIsStale
          ? candidate.marketPrice !== undefined
            ? marketPrice
            : rawBar.price
          : rawMark?.price) ??
        marketPrice;
      const preview = candidate.createPendingReserve === false;
      if (
        !preview && !this.getLatestIndependentQuote(parsedPlan.instrumentId) &&
        !this.valuationFallbackByInstrument.has(parsedPlan.instrumentId)
      ) {
        this.valuationFallbackByInstrument.set(parsedPlan.instrumentId, marketPrice);
        this.paperAdapter.updateMarketPrice(parsedPlan.instrumentId, marketPrice);
      }
      const nowTs = this.now();
      if (!preview) {
        await this.sweepExpiredPendingReservesInternal(nowTs);
        this.prunePendingNewEntries(nowTs);
      }

      const entryKey = `${subAccountId}::${parsedPlan.instrumentId}`;
      if (parsedPlan.isAddOn) {
        const [round] = this.ledger.listRounds({ subAccountId, instrumentId: parsedPlan.instrumentId, activeOnly: true });
        if (round && !this.hasConfirmedProtection(round)) {
          return {
            status: "DENY",
            code: "ADD_ON_STOP_UNCONFIRMED",
            reason: "Add-on requires a confirmed hard stop covering the current position",
            steps: [],
          };
        }
      } else {
        const existingPending = this.pendingNewEntryByKey.get(entryKey);
        if (existingPending) {
          return {
            status: "DENY",
            code: "ACTIVE_ROUND_EXISTS",
            reason: `Pending entry reservation ${existingPending.pendingTransferId} (plan ${existingPending.planId}) already exists for ${entryKey}`,
            steps: [],
          };
        }
      }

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
      const markPricesByInstrument = new Map<string, DecimalStr>(this.valuationFallbackByInstrument);
      const quotedInstruments = new Set<string>([
        ...this.latestBarQuoteByInstrument.keys(),
        ...this.latestMarkQuoteByInstrument.keys(),
      ]);
      for (const instId of quotedInstruments) {
        const quote = this.getLatestIndependentQuote(instId);
        if (quote) {
          markPricesByInstrument.set(instId, quote.price);
        }
      }
      markPricesByInstrument.set(parsedPlan.instrumentId, markPrice);

      const verdict = evaluateRiskPipeline({
        plan: parsedPlan,
        instrument,
        subAccount,
        systemMode: this.currentMode,
        principal,
        marketPrice,
        markPrice,
        markPricesByInstrument,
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
      if (!preview && verdict.approvedPlan) {
        if (!verdict.approvedPlan.isAddOn) {
          this.pendingNewEntryByKey.set(entryKey, {
            planId: verdict.approvedPlan.planId,
            pendingTransferId: verdict.approvedPlan.pendingTransferId,
            expiresAtTs: verdict.approvedPlan.expiresAtTs,
          });
        }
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

  private voidPendingReserveSafe(
    transferId: string,
    tsUtc: number,
    mode: "void" | "expired" = "void",
  ): LedgerTransfer | null {
    const existing = this.ledger.getTransfer(transferId);
    if (!existing || existing.status !== "pending") {
      return null;
    }
    const voided = this.ledger.voidPendingReserve(transferId, tsUtc, mode);
    this.eventStream.emit({
      type: "execution.ledger_posted",
      tsUtc,
      transfer: voided,
    });
    return voided;
  }

  private clearPendingNewEntry(
    subAccountId: string,
    instrumentId: string,
    planId?: string,
  ): void {
    const entryKey = `${subAccountId}::${instrumentId}`;
    const existing = this.pendingNewEntryByKey.get(entryKey);
    if (!existing) {
      return;
    }
    if (planId === undefined || existing.planId === planId) {
      this.pendingNewEntryByKey.delete(entryKey);
    }
  }

  private prunePendingNewEntries(nowTs: number): void {
    for (const [key, entry] of this.pendingNewEntryByKey.entries()) {
      const transfer = this.ledger.getTransfer(entry.pendingTransferId);
      if (!transfer || transfer.status !== "pending" || entry.expiresAtTs <= nowTs) {
        this.pendingNewEntryByKey.delete(key);
      }
    }
  }

  private async sweepExpiredPendingReservesInternal(
    nowTs: number,
  ): Promise<readonly LedgerTransfer[]> {
    const expiredTransfers = this.ledger.listExpiredPendingTransfers(nowTs);
    const swept: LedgerTransfer[] = [];

    for (const tx of expiredTransfers) {
      const subAccount = this.ledger.getSubAccount(tx.subAccountId);
      const planId = tx.transferId.startsWith("pend-")
        ? tx.transferId.slice("pend-".length)
        : undefined;
      const candidateOrders = tx.roundId
        ? this.ledger.listOrders({ roundId: tx.roundId, activeOnly: true })
        : this.ledger.listOrders({ subAccountId: tx.subAccountId, activeOnly: true, limit: 500 });
      const linkedActiveOrders = candidateOrders.filter(
        (o) =>
          (tx.orderId !== undefined && o.orderId === tx.orderId) ||
          (planId !== undefined && o.planId === planId) ||
          (tx.roundId !== undefined &&
            o.roundId === tx.roundId &&
            (o.purpose === "ENTRY" || o.purpose === "ADD_ON")),
      );

      if (linkedActiveOrders.length === 0) {
        const hasLiveUnknownOutbox =
          subAccount?.mode === "live" && tx.roundId
            ? this.ledger
                .listOutboxRecords({
                  subAccountId: tx.subAccountId,
                  statuses: ["UNKNOWN", "DISPATCHED"],
                })
                .some((rec) => rec.roundId === tx.roundId)
            : false;
        if (hasLiveUnknownOutbox) {
          continue;
        }
        const voided = this.voidPendingReserveSafe(tx.transferId, nowTs, "expired");
        if (voided) {
          swept.push(voided);
        }
        if (tx.roundId && subAccount?.mode !== "live") {
          const round = this.ledger.getRound(tx.roundId);
          if (
            round &&
            round.status === "PENDING_ENTRY" &&
            dec(round.currentQty).lte("0") &&
            this.ledger.listOrders({ roundId: round.roundId, activeOnly: true }).length === 0
          ) {
            const cancelledRound: PositionRound = {
              ...round,
              status: "CANCELLED",
              closedTs: nowTs,
              ledgerSeq: this.ledger.getCurrentSeq(),
            };
            this.ledger.saveRound(cancelledRound, nowTs);
            this.eventStream.emit({
              type: "execution.round_updated",
              tsUtc: nowTs,
              round: cancelledRound,
            });
          }
        }
      } else if (subAccount && (subAccount.mode === "paper" || subAccount.mode === "backtest")) {
        for (const ord of linkedActiveOrders) {
          const inst = this.instrumentCatalog?.get(ord.instrumentId);
          if (inst) {
            await this.paperAdapter.cancelOrder({
              instrument: inst,
              clientOrderId: ord.clientOrderId,
            });
          }
          const expiredOrder: ExecutionOrder = {
            ...ord,
            status: "EXPIRED",
            updatedTs: nowTs,
          };
          this.ledger.saveOrder(expiredOrder);
          this.eventStream.emit({
            type: "execution.order_updated",
            tsUtc: nowTs,
            order: expiredOrder,
          });
        }

        const roundId = tx.roundId ?? linkedActiveOrders[0]!.roundId;
        const round = this.ledger.getRound(roundId);
        if (
          round &&
          round.status !== "CLOSED" &&
          round.status !== "CANCELLED" &&
          round.status !== "LIQUIDATED" &&
          dec(round.currentQty).lte("0")
        ) {
          const cancelledRound: PositionRound = {
            ...round,
            status: "CANCELLED",
            closedTs: nowTs,
            ledgerSeq: this.ledger.getCurrentSeq(),
          };
          this.ledger.saveRound(cancelledRound, nowTs);
          this.eventStream.emit({
            type: "execution.round_updated",
            tsUtc: nowTs,
            round: cancelledRound,
          });
        }

        const voided = this.voidPendingReserveSafe(tx.transferId, nowTs, "expired");
        if (voided) {
          swept.push(voided);
        }
      } else {
        // Live sub-account with active linked orders: do not blindly void locally; defer to reconciliation.
        continue;
      }

      for (const [key, entry] of this.pendingNewEntryByKey.entries()) {
        if (entry.pendingTransferId === tx.transferId) {
          this.pendingNewEntryByKey.delete(key);
        }
      }
    }

    this.prunePendingNewEntries(nowTs);
    return swept;
  }

  async sweepExpiredPendingReserves(nowTs = this.now()): Promise<readonly LedgerTransfer[]> {
    return this.enqueue(() => this.sweepExpiredPendingReservesInternal(nowTs));
  }

  async submitApprovedPlan(approvedPlanInput: unknown): Promise<{
    readonly round: PositionRound;
    readonly order: ExecutionOrder;
  }> {
    return this.enqueue(async () => {
      const plan = ApprovedExecutionPlanSchema.parse(approvedPlanInput);
      const nowTs = this.now();

      if (plan.expiresAtTs <= nowTs) {
        this.voidPendingReserveSafe(plan.pendingTransferId, nowTs, "expired");
        this.clearPendingNewEntry(plan.subAccountId, plan.instrumentId, plan.planId);
        throw new Error(
          `PLAN_EXPIRED: execution plan ${plan.planId} expired at ${plan.expiresAtTs} (now=${nowTs})`,
        );
      }

      let createdRound: PositionRound | null = null;
      let createdOrder: ExecutionOrder | null = null;
      let isNewRound = false;

      try {
        let subAccount: SubAccountConfig;
        let instrument: Instrument;
        let round: PositionRound;
        let entryOrder: ExecutionOrder;
        let ack: VenueOrderAck;

        try {
          const foundSubAccount = this.ledger.getSubAccount(plan.subAccountId);
          if (!foundSubAccount) {
            throw new Error(`Unknown subAccountId: ${plan.subAccountId}`);
          }
          subAccount = foundSubAccount;
          if (!this.allowLiveTrading && subAccount.mode === "live") {
            throw new Error(
              `LIVE_TRADING_DISABLED: live execution is disabled (allowLiveTrading=false) for sub-account '${subAccount.subAccountId}'`,
            );
          }
          instrument = this.resolveInstrument(plan.instrumentId);
          const adapter = this.getVenueAdapter(subAccount);

          if (this.currentMode !== "ACTIVE") {
            throw new Error(`EXECUTION_BLOCKED_MODE: system mode is ${this.currentMode}`);
          }

          const entryPurpose: ExecutionOrder["purpose"] = plan.isAddOn ? "ADD_ON" : "ENTRY";
          if (adapter.isLive) {
            this.assertNoAmbiguousOutbox(subAccount.subAccountId, plan.roundId, entryPurpose);
          }
          const clientOrderId = makeClientOrderId(
            "tal",
            plan.roundId,
            entryPurpose,
            this.nextLegSeq(plan.roundId, entryPurpose),
          );
          const preExistingRound = plan.isAddOn ? this.ledger.getRound(plan.roundId) : null;
          if (preExistingRound && !this.hasConfirmedProtection(preExistingRound)) {
            throw new Error("ADD_ON_STOP_UNCONFIRMED: current position protection is unconfirmed");
          }
          const prepared = this.roundMachine.openOrPrepareRound({
            plan,
            mode: subAccount.mode,
            clientOrderId,
          });
          round = prepared.round;
          entryOrder = prepared.entryOrder;
          createdRound = round;
          createdOrder = entryOrder;
          isNewRound = !plan.isAddOn && preExistingRound === null;

          if (plan.source === "SCRIPT" && subAccount.mode === "live") {
            const dayKey = `${subAccount.subAccountId}:${Math.floor(nowTs / 86_400_000)}`;
            this.scriptDailyCount.set(dayKey, (this.scriptDailyCount.get(dayKey) ?? 0) + 1);
          }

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
            ...(entryOrder.stopPrice ? { stopPrice: entryOrder.stopPrice } : {}),
            reduceOnly: false,
            postOnly: entryOrder.postOnly,
            marginMode: plan.marginMode,
            leverage: plan.leverage,
            tsUtc: nowTs,
          };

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
                this.voidPendingReserveSafe(plan.pendingTransferId, unknownOrder.updatedTs, "void");
                if (isNewRound && dec(round.currentQty).lte("0")) {
                  const cancelledRound: PositionRound = {
                    ...round,
                    status: "CANCELLED",
                    closedTs: unknownOrder.updatedTs,
                    ledgerSeq: this.ledger.getCurrentSeq(),
                  };
                  this.ledger.saveRound(cancelledRound, unknownOrder.updatedTs);
                  this.eventStream.emit({
                    type: "execution.round_updated",
                    tsUtc: unknownOrder.updatedTs,
                    round: cancelledRound,
                  });
                  return { round: cancelledRound, order: unknownOrder };
                }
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
        } catch (error) {
          const failTs = this.now();
          const outboxRec = createdOrder
            ? this.ledger.getOutboxRecord(createdOrder.clientOrderId)
            : null;
          const isLiveAmbiguousOrConfirmed =
            outboxRec?.status === "UNKNOWN" ||
            outboxRec?.status === "DISPATCHED" ||
            outboxRec?.status === "CONFIRMED";
          const latestOrder = createdOrder ? this.ledger.getOrder(createdOrder.orderId) : null;
          const latestRound = createdRound ? this.ledger.getRound(createdRound.roundId) : null;
          const hasRecordedFill =
            latestOrder?.status === "FILLED" ||
            latestOrder?.status === "PARTIALLY_FILLED" ||
            (latestRound !== null && dec(latestRound.currentQty).gt("0"));
          if (!isLiveAmbiguousOrConfirmed && !hasRecordedFill) {
            this.voidPendingReserveSafe(plan.pendingTransferId, failTs, "void");
            if (
              latestOrder &&
              latestOrder.status !== "FILLED" &&
              latestOrder.status !== "PARTIALLY_FILLED" &&
              latestOrder.status !== "CANCELLED"
            ) {
              const cancelledOrder: ExecutionOrder = {
                ...latestOrder,
                status: "CANCELLED",
                updatedTs: failTs,
              };
              this.ledger.saveOrder(cancelledOrder);
              this.eventStream.emit({
                type: "execution.order_updated",
                tsUtc: failTs,
                order: cancelledOrder,
              });
            }
            if (isNewRound && latestRound && dec(latestRound.currentQty).lte("0")) {
              const cancelledRound: PositionRound = {
                ...latestRound,
                status: "CANCELLED",
                closedTs: failTs,
                ledgerSeq: this.ledger.getCurrentSeq(),
              };
              this.ledger.saveRound(cancelledRound, failTs);
              this.eventStream.emit({
                type: "execution.round_updated",
                tsUtc: failTs,
                round: cancelledRound,
              });
            }
          }
          throw error;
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
          this.voidPendingReserveSafe(plan.pendingTransferId, ack.tsUtc, "void");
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
      } finally {
        this.clearPendingNewEntry(plan.subAccountId, plan.instrumentId, plan.planId);
      }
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
    readonly skipVenueMutations?: boolean;
    readonly deferUnprotectedLatch?: boolean;
  }) {
    const preRound = this.ledger.getRound(params.roundId);
    const preQty = preRound ? dec(preRound.currentQty) : dec("0");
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

    let finalRound = result.round;
    if (params.skipVenueMutations) {
      const isEntry = result.order.purpose === "ENTRY" || result.order.purpose === "ADD_ON";
      if (
        !params.deferUnprotectedLatch &&
        isEntry &&
        dec(result.round.currentQty).gt("0") &&
        !this.hasConfirmedProtection(result.round)
      ) {
        finalRound = this.markRoundUnprotectedAndLatch({
          round: result.round,
          subAccount: params.subAccount,
          tsUtc: params.tsUtc,
          source: "reconciler",
          anomalyMessage: `Read-only recovery booked entry fill on ${result.round.instrumentId} (${result.round.roundId}) leaving qty=${result.round.currentQty} without confirmed venueStopOrderId; triggering LATCHED_STOP`,
          latchReason: `Unprotected position discovered during read-only recovery on round ${result.round.roundId}`,
        });
      }
    } else {
      const isEntry = result.order.purpose === "ENTRY" || result.order.purpose === "ADD_ON";
      if ((result.protectiveStopNeeded || !isEntry) && dec(result.round.currentQty).gt("0")) {
        const stopRes = await this.syncProtectiveBarriers(
          result.round,
          params.subAccount,
          params.instrument,
          params.tsUtc,
        );
        finalRound = stopRes.round;
      }

      if (
        result.order.purpose === "INTERVENTION_REDUCE" &&
        dec(finalRound.currentQty).gt("0") &&
        preQty.gt("0")
      ) {
        await this.rescaleOpenTakeProfitOrders(
          finalRound,
          params.subAccount,
          params.instrument,
          preQty,
          params.tsUtc,
        );
      }

      if (
        finalRound.status === "CLOSED" ||
        finalRound.status === "CANCELLED" ||
        finalRound.status === "LIQUIDATED"
      ) {
        await this.cancelActiveProtectiveOrders(finalRound, params.subAccount, params.instrument, params.tsUtc);
      }
    }

    return { ...result, round: finalRound };
  }

  private resolveConfirmedActiveStopOrder(
    round: PositionRound,
    excludeClientOrderId?: string,
  ): ExecutionOrder | undefined {
    const activeOrders = this.ledger.listOrders({ roundId: round.roundId, activeOnly: true });
    const isStopPurpose = (o: ExecutionOrder): boolean =>
      o.purpose === "HARD_STOP" || o.purpose === "TRAILING_STOP";
    const isNonTerminal = (o: ExecutionOrder): boolean =>
      o.status !== "PENDING_SUBMIT" &&
      o.status !== "CANCELLED" &&
      o.status !== "REJECTED" &&
      o.status !== "EXPIRED" &&
      o.status !== "FILLED";
    if (round.venueStopOrderId) {
      const targetId = round.venueStopOrderId;
      const directByCid = this.ledger.getOrderByClientOrderId(targetId);
      if (
        directByCid &&
        directByCid.roundId === round.roundId &&
        isStopPurpose(directByCid) &&
        directByCid.clientOrderId !== excludeClientOrderId &&
        isNonTerminal(directByCid)
      ) {
        return directByCid;
      }
      const matchedActive = activeOrders.find(
        (o) =>
          isStopPurpose(o) &&
          o.clientOrderId !== excludeClientOrderId &&
          isNonTerminal(o) &&
          (o.algoOrderId === targetId ||
            o.exchangeOrderId === targetId ||
            o.clientOrderId === targetId),
      );
      if (matchedActive) {
        return matchedActive;
      }
    }
    return activeOrders.find(
      (o) =>
        isStopPurpose(o) &&
        o.clientOrderId !== excludeClientOrderId &&
        (o.status === "OPEN" || o.status === "PARTIALLY_FILLED"),
    );
  }

  private resolveEntryOrdersForIntentCancel(params: {
    readonly intent: InterventionIntentRecord;
    readonly round: PositionRound;
    readonly subAccount: SubAccountConfig;
    readonly checkedTs: number;
    readonly quoteAsset: string;
    readonly includeAllActiveForCloseAll: boolean;
    readonly isIntentStillOpen: () => InterventionIntentRecord | null;
  }):
    | {
        readonly aborted: true;
      }
    | {
        readonly aborted: false;
        readonly entryOrders: readonly ExecutionOrder[];
        readonly reconstructedCids: ReadonlySet<string>;
      } {
    const {
      intent,
      round,
      subAccount,
      checkedTs,
      quoteAsset,
      includeAllActiveForCloseAll,
      isIntentStillOpen,
    } = params;
    const isEntryPurpose = (o: ExecutionOrder): boolean =>
      o.purpose === "ENTRY" || o.purpose === "ADD_ON";
    const activeOrders = this.ledger.listOrders({ roundId: intent.roundId, activeOnly: true });
    const recentOrders = this.ledger.listOrders({ roundId: intent.roundId });
    const byCid = new Map<string, ExecutionOrder>();
    for (const o of [...activeOrders, ...recentOrders]) {
      if (
        o.roundId === intent.roundId &&
        o.subAccountId === round.subAccountId &&
        isEntryPurpose(o) &&
        !byCid.has(o.clientOrderId)
      ) {
        byCid.set(o.clientOrderId, o);
      }
    }

    const targetCids = intent.action?.cancelClientOrderIds;
    const entryOrders: ExecutionOrder[] = [];
    const seenCids = new Set<string>();
    const reconstructedCids = new Set<string>();

    if (targetCids && targetCids.length > 0) {
      const missingCids: string[] = [];
      for (const cid of targetCids) {
        if (seenCids.has(cid)) continue;
        seenCids.add(cid);
        const direct = this.ledger.getOrderByClientOrderId(cid);
        if (direct) {
          if (
            direct.roundId !== intent.roundId ||
            direct.subAccountId !== round.subAccountId ||
            !isEntryPurpose(direct)
          ) {
            this.healthReporter.reportAnomaly({
              code: "INTERVENTION_BOUND_ORDER_MISMATCH",
              category: "gateway",
              severity: "critical",
              sourceLayer: "core",
              venue: subAccount.venue,
              instrumentId: round.instrumentId,
              message: `Bound entry order ${cid} on intent ${intent.commandId} mismatched round/subAccount/purpose (round=${direct.roundId}, subAccount=${direct.subAccountId}, purpose=${direct.purpose})`,
              ts: checkedTs,
            });
            return { aborted: true };
          }
          entryOrders.push(direct);
        } else {
          missingCids.push(cid);
        }
      }

      if (missingCids.length > 0) {
        let knownBookedEntryQty = dec("0");
        const roundFills = this.ledger.listFills({ roundId: intent.roundId, limit: 10_000 });
        if (roundFills.length > 0) {
          const entrySide = round.direction === "long" ? "BUY" : "SELL";
          for (const f of roundFills) {
            if (f.side === entrySide) {
              knownBookedEntryQty = knownBookedEntryQty.plus(dec(f.qty));
            }
          }
        } else {
          for (const existingOrd of byCid.values()) {
            knownBookedEntryQty = knownBookedEntryQty.plus(dec(existingOrd.filledQty));
          }
        }
        const netMissingQty = dec(round.currentQty).minus(knownBookedEntryQty);
        const inferredForSingle =
          missingCids.length === 1 && netMissingQty.gt("0") ? netMissingQty : dec("0");
        const entrySide = round.direction === "long" ? "BUY" : "SELL";
        const fallbackRequestedQty = dec(round.peakQty).gt("0")
          ? round.peakQty
          : dec(round.currentQty).gt("0")
            ? round.currentQty
            : assertDecimalStr("1");

        let aborted = false;
        this.ledger.runInTransaction(() => {
          if (!isIntentStillOpen()) {
            aborted = true;
            return;
          }
          for (const cid of missingCids) {
            const existingAgain = this.ledger.getOrderByClientOrderId(cid);
            if (existingAgain) {
              entryOrders.push(existingAgain);
              continue;
            }
            const reconstructed: ExecutionOrder = {
              orderId: `ord-${randomUUID()}`,
              clientOrderId: cid,
              subAccountId: round.subAccountId,
              roundId: intent.roundId,
              instrumentId: round.instrumentId,
              side: entrySide,
              type: "LIMIT",
              purpose: "ENTRY",
              status: "UNKNOWN",
              requestedQty: fallbackRequestedQty,
              filledQty: fmtDec(inferredForSingle),
              ...(inferredForSingle.gt("0") && dec(round.entryAvgPrice).gt("0")
                ? { avgFillPrice: round.entryAvgPrice }
                : {}),
              fee: ZERO_DEC,
              feeAsset: quoteAsset,
              reduceOnly: false,
              postOnly: false,
              createdTs: intent.tsUtc,
              updatedTs: checkedTs,
            };
            this.ledger.saveOrder(reconstructed);
            entryOrders.push(reconstructed);
            reconstructedCids.add(cid);
          }
        });
        if (aborted) {
          return { aborted: true };
        }
      }

      if (includeAllActiveForCloseAll) {
        for (const o of activeOrders) {
          if (
            o.roundId === intent.roundId &&
            o.subAccountId === round.subAccountId &&
            isEntryPurpose(o) &&
            !seenCids.has(o.clientOrderId)
          ) {
            seenCids.add(o.clientOrderId);
            entryOrders.push(o);
          }
        }
      }
    } else {
      for (const o of byCid.values()) {
        if (!seenCids.has(o.clientOrderId)) {
          seenCids.add(o.clientOrderId);
          entryOrders.push(o);
        }
      }
    }

    return { aborted: false, entryOrders, reconstructedCids };
  }

  private async syncProtectiveBarriers(
    round: PositionRound,
    subAccount: SubAccountConfig,
    instrument: Instrument,
    tsUtc: number,
    preBoundStopClientOrderId?: string,
    preBoundStopOrder?: ExecutionOrder,
  ): Promise<SyncProtectiveStopResult> {
    const adapter = this.getVenueAdapter(subAccount);
    if (adapter.isLive) {
      this.assertNoAmbiguousOutbox(subAccount.subAccountId, round.roundId, "HARD_STOP");
    }
    const existingStop = this.resolveConfirmedActiveStopOrder(round, preBoundStopClientOrderId);
    const stopSide = round.direction === "long" ? "SELL" : "BUY";
    const newClientOrderId =
      preBoundStopClientOrderId ??
      makeClientOrderId(
        "sl",
        round.roundId,
        "HARD_STOP",
        this.nextLegSeq(round.roundId, "HARD_STOP"),
      );

    const stopOrderReq: VenueSubmitOrderRequest = {
      subAccountId: subAccount.subAccountId,
      roundId: round.roundId,
      instrument,
      clientOrderId: newClientOrderId,
      side: stopSide,
      type: "STOP_MARKET",
      purpose: "HARD_STOP",
      qty: round.currentQty,
      stopPrice: round.stopLossPrice,
      reduceOnly: true,
      postOnly: false,
      marginMode: round.marginMode,
      leverage: round.leverage,
      tsUtc,
    };

    let ack: VenueOrderAck;
    let isAmbiguous = false;
    let oldStopCancelled = false;
    let nonLiveThrownError: unknown = null;
    if (adapter.isLive) {
      const dispatch = await this.outbox.dispatchWithUnknownProtection(stopOrderReq, async () => {
        try {
          const res = await adapter.replaceStopOrder({
            subAccountId: subAccount.subAccountId,
            roundId: round.roundId,
            instrument,
            ...(existingStop
              ? {
                  oldClientOrderId: existingStop.clientOrderId,
                  oldAlgoOrderId: existingStop.algoOrderId,
                }
              : {}),
            newClientOrderId,
            side: stopSide,
            qty: round.currentQty,
            stopPrice: round.stopLossPrice,
            marginMode: round.marginMode,
            leverage: round.leverage,
            tsUtc,
          });
          if (res.oldStopCancelled) {
            oldStopCancelled = true;
          }
          return res;
        } catch (error) {
          if (
            error &&
            typeof error === "object" &&
            (error as { readonly oldStopCancelled?: unknown }).oldStopCancelled === true
          ) {
            oldStopCancelled = true;
          }
          throw error;
        }
      });
      if (dispatch.ambiguous || !dispatch.ack) {
        isAmbiguous = dispatch.ambiguous;
        ack = {
          clientOrderId: newClientOrderId,
          status: dispatch.ambiguous ? "UNKNOWN" : "REJECTED",
          filledQty: ZERO_DEC,
          fee: ZERO_DEC,
          feeAsset: instrument.quoteAsset,
          isMaker: false,
          ...(dispatch.record.lastError ? { rejectReason: dispatch.record.lastError } : {}),
          ...(oldStopCancelled ? { oldStopCancelled: true } : {}),
          tsUtc: this.now(),
        };
      } else {
        ack = dispatch.ack;
        if (ack.oldStopCancelled) {
          oldStopCancelled = true;
        }
      }
    } else {
      try {
        ack = await adapter.replaceStopOrder({
          subAccountId: subAccount.subAccountId,
          roundId: round.roundId,
          instrument,
          ...(existingStop
            ? {
                oldClientOrderId: existingStop.clientOrderId,
                oldAlgoOrderId: existingStop.algoOrderId,
              }
            : {}),
          newClientOrderId,
          side: stopSide,
          qty: round.currentQty,
          stopPrice: round.stopLossPrice,
          marginMode: round.marginMode,
          leverage: round.leverage,
          tsUtc,
        });
        if (ack.oldStopCancelled) {
          oldStopCancelled = true;
        }
      } catch (error) {
        nonLiveThrownError = error;
        if (
          error &&
          typeof error === "object" &&
          (error as { readonly oldStopCancelled?: unknown }).oldStopCancelled === true
        ) {
          oldStopCancelled = true;
        }
        const errMsg = error instanceof Error ? error.message : String(error);
        const definiteReject =
          typeof (error as { readonly definiteReject?: unknown })?.definiteReject === "boolean" &&
          (error as { readonly definiteReject: boolean }).definiteReject;
        isAmbiguous = !definiteReject;
        ack = {
          clientOrderId: newClientOrderId,
          status: isAmbiguous ? "UNKNOWN" : "REJECTED",
          filledQty: ZERO_DEC,
          fee: ZERO_DEC,
          feeAsset: instrument.quoteAsset,
          isMaker: false,
          rejectReason: errMsg,
          ...(oldStopCancelled ? { oldStopCancelled: true } : {}),
          tsUtc: this.now(),
        };
      }
    }

    const isDirectFillAck =
      !isAmbiguous &&
      (ack.status === "FILLED" ||
        ack.status === "PARTIALLY_FILLED" ||
        dec(ack.filledQty).gt("0"));

    if (isDirectFillAck) {
      const hasValidAvgPrice =
        ack.avgFillPrice !== undefined && dec(ack.avgFillPrice).gt("0");
      const hasPositiveFillQty = dec(ack.filledQty).gt("0");
      const withinRoundQty = dec(ack.filledQty).lte(dec(round.currentQty));
      if (!hasValidAvgPrice || !hasPositiveFillQty || !withinRoundQty) {
        const unknownStopOrder: ExecutionOrder = {
          orderId: preBoundStopOrder?.orderId ?? `ord-${randomUUID()}`,
          clientOrderId: newClientOrderId,
          ...(ack.exchangeOrderId ? { exchangeOrderId: ack.exchangeOrderId } : {}),
          ...(ack.algoOrderId ? { algoOrderId: ack.algoOrderId } : {}),
          subAccountId: round.subAccountId,
          roundId: round.roundId,
          instrumentId: round.instrumentId,
          side: stopSide,
          type: "STOP_MARKET",
          purpose: "HARD_STOP",
          status: "UNKNOWN",
          stopPrice: round.stopLossPrice,
          requestedQty: round.currentQty,
          filledQty: ZERO_DEC,
          fee: ZERO_DEC,
          feeAsset: instrument.quoteAsset,
          reduceOnly: true,
          postOnly: false,
          createdTs: preBoundStopOrder?.createdTs ?? tsUtc,
          updatedTs: ack.tsUtc,
        };
        this.ledger.saveOrder(unknownStopOrder);
        this.eventStream.emit({
          type: "execution.order_updated",
          tsUtc: ack.tsUtc,
          order: unknownStopOrder,
        });
        if (oldStopCancelled && existingStop) {
          const cancelledOld: ExecutionOrder = {
            ...existingStop,
            status: "CANCELLED",
            updatedTs: ack.tsUtc,
          };
          this.ledger.saveOrder(cancelledOld);
          this.eventStream.emit({
            type: "execution.order_updated",
            tsUtc: ack.tsUtc,
            order: cancelledOld,
          });
        }
        const reason = `Stop replacement ${newClientOrderId} returned invalid direct fill ack (status=${ack.status}, filledQty=${ack.filledQty}, avgFillPrice=${ack.avgFillPrice ?? "<missing>"})`;
        this.healthReporter.reportAnomaly({
          code: "INTERVENTION_FILL_DATA_INVALID",
          category: "gateway",
          severity: "critical",
          sourceLayer: "core",
          venue: subAccount.venue,
          instrumentId: round.instrumentId,
          message: reason,
          ts: ack.tsUtc,
        });
        const unprotected = this.markRoundUnprotectedAndLatch({
          round,
          subAccount,
          tsUtc: ack.tsUtc,
          source: "execution-engine",
          anomalyMessage: `${reason}; position unprotected and LATCHED_STOP triggered`,
          latchReason: reason,
        });
        return { status: "UNKNOWN", oldStopCancelled, round: unprotected, error: reason };
      }

      const openStopOrder: ExecutionOrder = {
        orderId: preBoundStopOrder?.orderId ?? `ord-${randomUUID()}`,
        clientOrderId: newClientOrderId,
        ...(ack.exchangeOrderId ? { exchangeOrderId: ack.exchangeOrderId } : {}),
        ...(ack.algoOrderId ? { algoOrderId: ack.algoOrderId } : {}),
        subAccountId: round.subAccountId,
        roundId: round.roundId,
        instrumentId: round.instrumentId,
        side: stopSide,
        type: "STOP_MARKET",
        purpose: "HARD_STOP",
        status: "OPEN",
        stopPrice: round.stopLossPrice,
        requestedQty: round.currentQty,
        filledQty: ZERO_DEC,
        fee: ZERO_DEC,
        feeAsset: instrument.quoteAsset,
        reduceOnly: true,
        postOnly: false,
        createdTs: preBoundStopOrder?.createdTs ?? tsUtc,
        updatedTs: ack.tsUtc,
      };
      this.ledger.saveOrder(openStopOrder);
      this.eventStream.emit({
        type: "execution.order_updated",
        tsUtc: ack.tsUtc,
        order: openStopOrder,
      });

      const fillRes = await this.handleFillInternal({
        roundId: round.roundId,
        orderId: openStopOrder.orderId,
        fillPrice: ack.avgFillPrice!,
        fillQty: ack.filledQty,
        fee: ack.fee,
        feeAsset: ack.feeAsset,
        isMaker: ack.isMaker,
        ...(ack.slippageCost ? { slippageCost: ack.slippageCost } : {}),
        tsUtc: ack.tsUtc,
        subAccount,
        instrument,
        skipVenueMutations: true,
      });
      const syncedStopOrder: ExecutionOrder = {
        ...fillRes.order,
        ...(ack.exchangeOrderId ? { exchangeOrderId: ack.exchangeOrderId } : {}),
        ...(ack.algoOrderId ? { algoOrderId: ack.algoOrderId } : {}),
        status: ack.status,
        updatedTs: ack.tsUtc,
      };
      this.ledger.saveOrder(syncedStopOrder);
      this.eventStream.emit({
        type: "execution.order_updated",
        tsUtc: ack.tsUtc,
        order: syncedStopOrder,
      });
      if (oldStopCancelled && existingStop) {
        const cancelledOld: ExecutionOrder = {
          ...existingStop,
          status: "CANCELLED",
          updatedTs: ack.tsUtc,
        };
        this.ledger.saveOrder(cancelledOld);
        this.eventStream.emit({
          type: "execution.order_updated",
          tsUtc: ack.tsUtc,
          order: cancelledOld,
        });
      }
      this.desiredStopPriceByRoundId.delete(round.roundId);
      const refreshedRound = this.ledger.getRound(round.roundId) ?? fillRes.round;
      if (dec(refreshedRound.currentQty).gt("0")) {
        const unprotected = this.markRoundUnprotectedAndLatch({
          round: refreshedRound,
          subAccount,
          tsUtc: ack.tsUtc,
          source: "execution-engine",
          anomalyMessage: `Stop replacement ${newClientOrderId} executed (${ack.status}, filledQty=${ack.filledQty}) on ${round.instrumentId} (${round.roundId}) leaving qty=${refreshedRound.currentQty} unprotected; triggering LATCHED_STOP`,
          latchReason: `Unprotected residual position after direct stop fill (${newClientOrderId}) on round ${round.roundId}`,
        });
        return {
          status: "UNKNOWN",
          oldStopCancelled,
          round: unprotected,
          error: `Stop executed (${ack.status}) leaving qty=${refreshedRound.currentQty} unprotected`,
        };
      }
      let closedRound = refreshedRound;
      if (refreshedRound.venueStopOrderId) {
        const { venueStopOrderId: _clearedStop, ...withoutStop } = refreshedRound;
        closedRound = {
          ...withoutStop,
          ledgerSeq: this.ledger.getCurrentSeq(),
        };
        this.ledger.saveRound(closedRound, ack.tsUtc);
        this.eventStream.emit({
          type: "execution.round_updated",
          tsUtc: ack.tsUtc,
          round: closedRound,
        });
      }
      return {
        status: "FILLED",
        oldStopCancelled,
        round: closedRound,
      };
    }

    const stopOrder: ExecutionOrder = {
      orderId: preBoundStopOrder?.orderId ?? `ord-${randomUUID()}`,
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
      createdTs: preBoundStopOrder?.createdTs ?? tsUtc,
      updatedTs: tsUtc,
    };
    this.ledger.saveOrder(stopOrder);
    this.eventStream.emit({ type: "execution.order_updated", tsUtc, order: stopOrder });

    const confirmedOpen =
      !isAmbiguous && ack.status === "OPEN" && dec(ack.filledQty).eq("0");
    const replacementFailed = !confirmedOpen;
    if (isAmbiguous) {
      this.reportLiveUnknownOrder(
        subAccount,
        round.instrumentId,
        newClientOrderId,
        "HARD_STOP",
        ack.tsUtc,
      );
    }
    let resultRound: PositionRound = round;
    if (!replacementFailed) {
      let updatedRoundToEmit: PositionRound | undefined;
      let unprotectedToNotify:
        | {
            readonly round: PositionRound;
            readonly anomalyMessage: string;
            readonly latchReason: string;
          }
        | undefined;
      this.ledger.runInTransaction(() => {
        if (existingStop) {
          this.ledger.saveOrder({
            ...existingStop,
            status: "CANCELLED",
            updatedTs: tsUtc,
          });
        }
        this.desiredStopPriceByRoundId.delete(round.roundId);
        const latestRound = this.ledger.getRound(round.roundId) ?? round;
        if (
          latestRound.status !== "CLOSED" &&
          latestRound.status !== "LIQUIDATED" &&
          latestRound.status !== "CANCELLED" &&
          dec(latestRound.currentQty).gt("0")
        ) {
          if (dec(round.currentQty).lt(dec(latestRound.currentQty))) {
            const { venueStopOrderId: _removedStopId, ...roundWithoutStop } = latestRound;
            const unprotectedRound: PositionRound = {
              ...roundWithoutStop,
              status: this.resolveUnprotectedStatus(latestRound.roundId),
              ledgerSeq: this.ledger.getCurrentSeq(),
            };
            this.ledger.saveRound(unprotectedRound, tsUtc);
            unprotectedToNotify = {
              round: unprotectedRound,
              anomalyMessage: `Replacement stop ${newClientOrderId} qty=${round.currentQty} is smaller than current position qty=${latestRound.currentQty} on ${latestRound.instrumentId} (${latestRound.roundId}); triggering LATCHED_STOP`,
              latchReason: `Under-sized protective stop ${newClientOrderId} on round ${latestRound.roundId}`,
            };
            resultRound = unprotectedRound;
          } else {
            const updatedRound: PositionRound = {
              ...latestRound,
              status:
                latestRound.status === "EXITING"
                  ? "EXITING"
                  : this.resolveProtectedStatus(latestRound.roundId),
              stopLossPrice: round.stopLossPrice,
              ...(round.trailingAnchorPrice !== undefined
                ? { trailingAnchorPrice: round.trailingAnchorPrice }
                : {}),
              venueStopOrderId: ack.algoOrderId ?? ack.exchangeOrderId ?? newClientOrderId,
              ledgerSeq: this.ledger.getCurrentSeq(),
            };
            this.ledger.saveRound(updatedRound, tsUtc);
            updatedRoundToEmit = updatedRound;
            resultRound = updatedRound;
          }
        } else {
          resultRound = latestRound;
        }
      });
      if (unprotectedToNotify) {
        this.eventStream.emit({
          type: "execution.round_updated",
          tsUtc,
          round: unprotectedToNotify.round,
        });
        this.healthReporter.reportAnomaly({
          code: "UNPROTECTED_POSITION_STOP_MISSING",
          category: "gateway",
          severity: "critical",
          sourceLayer: "core",
          venue: subAccount.venue,
          instrumentId: unprotectedToNotify.round.instrumentId,
          message: unprotectedToNotify.anomalyMessage,
          ts: tsUtc,
        });
        this.transitionMode("LATCHED_STOP", "execution-engine", unprotectedToNotify.latchReason);
      } else if (updatedRoundToEmit) {
        this.eventStream.emit({
          type: "execution.round_updated",
          tsUtc,
          round: updatedRoundToEmit,
        });
      }
    } else if (oldStopCancelled || !existingStop) {
      // Either old stop is confirmed gone on venue OR initial protection failed with no prior stop
      // -> position has currentQty > 0 and NO confirmed protective stop.
      if (oldStopCancelled && existingStop) {
        const cancelledOld: ExecutionOrder = {
          ...existingStop,
          status: "CANCELLED",
          updatedTs: ack.tsUtc,
        };
        this.ledger.saveOrder(cancelledOld);
        this.eventStream.emit({
          type: "execution.order_updated",
          tsUtc: ack.tsUtc,
          order: cancelledOld,
        });
      }
      resultRound = this.markRoundUnprotectedAndLatch({
        round,
        subAccount,
        tsUtc: ack.tsUtc,
        source: "execution-engine",
        anomalyMessage: oldStopCancelled
          ? `Old protective stop cancelled on ${round.instrumentId} (${round.roundId}) but replacement stop ${newClientOrderId} failed (${ack.status}: ${ack.rejectReason ?? "unknown"}); triggering LATCHED_STOP`
          : `Initial protective stop ${newClientOrderId} failed on ${round.instrumentId} (${round.roundId}) (${ack.status}: ${ack.rejectReason ?? "unknown"}); position is unprotected, triggering LATCHED_STOP`,
        latchReason: oldStopCancelled
          ? `Unprotected position after stop replacement failed on round ${round.roundId}: ${ack.rejectReason ?? ack.status}`
          : `Unprotected position after initial protective stop failed on round ${round.roundId}: ${ack.rejectReason ?? ack.status}`,
      });
    }

    // Place take-profit orders only if none have ever been placed on this round yet
    const allRoundOrders = this.ledger.listOrders({ roundId: round.roundId });
    const anyTpPlaced = allRoundOrders.some((o) => o.purpose === "TAKE_PROFIT");
    if (!anyTpPlaced && round.takeProfitTargets.length > 0 && !oldStopCancelled && !(replacementFailed && !existingStop)) {
      if (adapter.isLive) {
        this.assertNoAmbiguousOutbox(subAccount.subAccountId, round.roundId, "TAKE_PROFIT");
      }
      const totalQty = dec(round.currentQty);
      let tpLegSeq = this.nextLegSeq(round.roundId, "TAKE_PROFIT");
      for (const target of round.takeProfitTargets) {
        const tpQty = totalQty.times(dec(target.ratioPct).dividedBy(dec("100")));
        if (tpQty.lte("0")) continue;
        const tpCid = makeClientOrderId("tp", round.roundId, "TAKE_PROFIT", tpLegSeq);
        tpLegSeq += 1;
        const tpReq: VenueSubmitOrderRequest = {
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
        };
        let tpAck: VenueOrderAck;
        if (adapter.isLive) {
          const dispatch = await this.outbox.dispatchWithUnknownProtection(tpReq, (req) =>
            adapter.submitOrder(req),
          );
          if (dispatch.ambiguous || !dispatch.ack) {
            if (dispatch.ambiguous) {
              this.reportLiveUnknownOrder(
                subAccount,
                round.instrumentId,
                tpCid,
                "TAKE_PROFIT",
                this.now(),
              );
            }
            tpAck = {
              clientOrderId: tpCid,
              status: dispatch.ambiguous ? "UNKNOWN" : "REJECTED",
              filledQty: ZERO_DEC,
              fee: ZERO_DEC,
              feeAsset: instrument.quoteAsset,
              isMaker: false,
              tsUtc: this.now(),
            };
          } else {
            tpAck = dispatch.ack;
          }
        } else {
          tpAck = await adapter.submitOrder(tpReq);
        }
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

    if (!replacementFailed) {
      return { status: "OPEN", oldStopCancelled: false, round: resultRound };
    }
    if (nonLiveThrownError !== null && !oldStopCancelled) {
      throw nonLiveThrownError;
    }
    return {
      status: isAmbiguous ? "UNKNOWN" : "FAILED",
      oldStopCancelled,
      round: resultRound,
      ...(ack.rejectReason ? { error: ack.rejectReason } : {}),
    };
  }

  private async rescaleOpenTakeProfitOrders(
    round: PositionRound,
    subAccount: SubAccountConfig,
    instrument: Instrument,
    preQty: ReturnType<typeof dec>,
    tsUtc: number,
  ): Promise<void> {
    const activeTpOrders = this.ledger
      .listOrders({ roundId: round.roundId, activeOnly: true })
      .filter((o) => o.purpose === "TAKE_PROFIT");
    if (activeTpOrders.length === 0) {
      return;
    }

    const adapter = this.getVenueAdapter(subAccount);
    if (adapter.isLive) {
      this.assertNoAmbiguousOutbox(subAccount.subAccountId, round.roundId, "TAKE_PROFIT");
    }
    for (const old of activeTpOrders) {
      await adapter.cancelOrder({
        instrument,
        clientOrderId: old.clientOrderId,
        exchangeOrderId: old.exchangeOrderId,
        algoOrderId: old.algoOrderId,
        isAlgo: true,
      });
      const cancelled: ExecutionOrder = { ...old, status: "CANCELLED", updatedTs: tsUtc };
      this.ledger.saveOrder(cancelled);
      this.eventStream.emit({ type: "execution.order_updated", tsUtc, order: cancelled });
    }

    const scaleRatio = dec(round.currentQty).dividedBy(preQty);
    let remainingBudget = dec(round.currentQty);
    const stopSide = round.direction === "long" ? "SELL" : "BUY";
    let tpLegSeq = this.nextLegSeq(round.roundId, "TAKE_PROFIT");

    for (const old of activeTpOrders) {
      if (remainingBudget.lte("0")) break;
      const prevRem = dec(old.requestedQty).minus(dec(old.filledQty));
      if (prevRem.lte("0")) continue;
      const stepped = dec(roundDownToStep(prevRem.times(scaleRatio), instrument.qtyStep));
      const scaledQty = stepped.gt(remainingBudget) ? remainingBudget : stepped;
      if (scaledQty.lte("0")) continue;
      remainingBudget = remainingBudget.minus(scaledQty);

      const tpCid = makeClientOrderId("tp", round.roundId, "TAKE_PROFIT", tpLegSeq);
      tpLegSeq += 1;
      const tpReq: VenueSubmitOrderRequest = {
        subAccountId: round.subAccountId,
        roundId: round.roundId,
        instrument,
        clientOrderId: tpCid,
        side: stopSide,
        type: "TAKE_PROFIT_MARKET",
        purpose: "TAKE_PROFIT",
        qty: fmtDec(scaledQty),
        ...(old.stopPrice !== undefined ? { stopPrice: old.stopPrice } : {}),
        reduceOnly: true,
        postOnly: false,
        marginMode: round.marginMode,
        leverage: round.leverage,
        tsUtc,
      };
      let tpAck: VenueOrderAck;
      if (adapter.isLive) {
        const dispatch = await this.outbox.dispatchWithUnknownProtection(tpReq, (req) =>
          adapter.submitOrder(req),
        );
        if (dispatch.ambiguous || !dispatch.ack) {
          if (dispatch.ambiguous) {
            this.reportLiveUnknownOrder(
              subAccount,
              round.instrumentId,
              tpCid,
              "TAKE_PROFIT",
              this.now(),
            );
          }
          tpAck = {
            clientOrderId: tpCid,
            status: dispatch.ambiguous ? "UNKNOWN" : "REJECTED",
            filledQty: ZERO_DEC,
            fee: ZERO_DEC,
            feeAsset: instrument.quoteAsset,
            isMaker: false,
            tsUtc: this.now(),
          };
        } else {
          tpAck = dispatch.ack;
        }
      } else {
        tpAck = await adapter.submitOrder(tpReq);
      }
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
        ...(old.stopPrice !== undefined ? { stopPrice: old.stopPrice } : {}),
        requestedQty: fmtDec(scaledQty),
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
    const stats = this.ledger.getSubAccountRiskStats(subAccount.subAccountId, tsUtc);
    const wallet = dec(
      this.ledger.getAccountWalletTotal(
        subAccount.subAccountId,
        subAccount.venue,
        subAccount.quoteAsset,
      ),
    );
    const activeRounds = this.ledger.listRounds({
      subAccountId: subAccount.subAccountId,
      activeOnly: true,
    });
    const { unrealized: totalUnrealized } =
      this.computeActiveRoundsUnrealizedAndNotional(activeRounds);
    const equity = wallet.plus(totalUnrealized);
    const peak = dec(stats.peakEquity).gt(equity) ? dec(stats.peakEquity) : equity;
    const ddPct = peak.gt("0") ? peak.minus(equity).dividedBy(peak).times(dec("100")) : dec("0");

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

  private finalizeInterventionOutcome(params: {
    readonly subAccountId: string;
    readonly phase: "APPLIED" | "REJECTED" | "UNKNOWN";
    readonly receipt: ExecutionInterventionReceipt;
    readonly previousRound?: PositionRound;
    readonly action?: InterventionIntentAction;
    readonly rollback?: () => PositionRound;
    readonly tsUtc: number;
  }): ExecutionInterventionReceipt {
    let persistedReceipt!: ExecutionInterventionReceipt;
    let rolledBackRound: PositionRound | undefined;
    this.ledger.runInTransaction(() => {
      if (params.rollback) {
        rolledBackRound = params.rollback();
      }
      const receiptWithRound: ExecutionInterventionReceipt = rolledBackRound
        ? { ...params.receipt, round: rolledBackRound, ledgerSeq: rolledBackRound.ledgerSeq }
        : params.receipt;
      persistedReceipt =
        params.phase === "UNKNOWN"
          ? {
              ...receiptWithRound,
              status: "REJECTED",
              message: receiptWithRound.message.startsWith("INTERVENTION_UNKNOWN:")
                ? receiptWithRound.message
                : `INTERVENTION_UNKNOWN: ${receiptWithRound.message}`,
            }
          : receiptWithRound;
      this.ledger.saveInterventionReceipt(params.subAccountId, persistedReceipt, params.tsUtc);
      this.ledger.saveInterventionIntent({
        commandId: persistedReceipt.commandId,
        subAccountId: params.subAccountId,
        roundId: persistedReceipt.roundId,
        phase: params.phase,
        kind: persistedReceipt.kind,
        receipt: persistedReceipt,
        ...(params.previousRound ? { previousRound: params.previousRound } : {}),
        ...(params.action ? { action: params.action } : {}),
        message: persistedReceipt.message,
        tsUtc: params.tsUtc,
        updatedTs: params.tsUtc,
      });
    });
    if (rolledBackRound) {
      this.eventStream.emit({
        type: "execution.round_updated",
        tsUtc: params.tsUtc,
        round: rolledBackRound,
      });
    }
    this.eventStream.emit({
      type: "execution.intervention",
      tsUtc: params.tsUtc,
      receipt: persistedReceipt,
    });
    return persistedReceipt;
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
      const existingIntent = this.ledger.getInterventionIntent(intervention.commandId);
      if (existingIntent) {
        if (existingIntent.receipt) {
          return existingIntent.receipt;
        }
        return {
          commandId: intervention.commandId,
          roundId: existingIntent.roundId,
          kind: intervention.kind,
          status: "REJECTED",
          message: `INTERVENTION_${existingIntent.phase}: ${existingIntent.message ?? "intervention awaiting venue outcome; reconcile first"}`,
          ledgerSeq: this.ledger.getCurrentSeq(),
          ...(existingIntent.previousRound ? { round: existingIntent.previousRound } : {}),
        };
      }
      const existingReceipt = this.ledger.getInterventionReceipt(intervention.commandId);
      if (existingReceipt) {
        return existingReceipt;
      }
      if (!this.allowLiveTrading && subAccount.mode === "live") {
        const roundForSeq = this.ledger.getRound(intervention.roundId);
        return {
          commandId: intervention.commandId,
          roundId: intervention.roundId,
          kind: intervention.kind,
          status: "REJECTED",
          message: `LIVE_TRADING_DISABLED: live intervention is disabled (allowLiveTrading=false) for sub-account '${subAccount.subAccountId}'`,
          ledgerSeq: roundForSeq?.ledgerSeq ?? this.ledger.getCurrentSeq(),
        };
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
      const markPrice = this.resolveValuationPrice(round.instrumentId, round.entryAvgPrice);
      const equity = this.ledger.getAccountWalletTotal(
        subAccount.subAccountId,
        subAccount.venue,
        subAccount.quoteAsset,
      );

      const isStopKind =
        intervention.kind === "TIGHTEN_STOP" ||
        intervention.kind === "MOVE_TO_BREAKEVEN" ||
        intervention.kind === "WIDEN_STOP";
      const preBoundStop =
        isStopKind && dec(round.currentQty).gt("0")
          ? (() => {
              const existingActiveStop = this.resolveConfirmedActiveStopOrder(round);
              const stopClientOrderId = makeClientOrderId(
                "sl",
                round.roundId,
                "HARD_STOP",
                this.nextLegSeq(round.roundId, "HARD_STOP"),
              );
              return {
                stopClientOrderId,
                pendingStopOrderId: `ord-${randomUUID()}`,
                ...(existingActiveStop
                  ? { previousStopClientOrderId: existingActiveStop.clientOrderId }
                  : {}),
                ...(round.venueStopOrderId
                  ? { previousVenueStopOrderId: round.venueStopOrderId }
                  : {}),
              };
            })()
          : undefined;

      const result = this.roundMachine.applyIntervention({
        intervention,
        instrument,
        subAccount,
        markPrice,
        accountEquity: equity,
        allowLiveTrading: this.allowLiveTrading,
        deferFinalReceipt: true,
        ...(preBoundStop ? { preBoundStop } : {}),
      });

      if (!result.deferredIntent) {
        this.eventStream.emit({
          type: "execution.intervention",
          tsUtc: intervention.tsUtc,
          receipt: result.receipt,
        });
        if (result.receipt.status === "APPLIED" && result.receipt.round) {
          this.eventStream.emit({
            type: "execution.round_updated",
            tsUtc: intervention.tsUtc,
            round: result.receipt.round,
          });
        }
        return result.receipt;
      }

      const previousRound = result.previousRound ?? round;
      const updatedRound = result.receipt.round ?? round;
      const existingAction: InterventionIntentAction =
        this.ledger.getInterventionIntent(intervention.commandId)?.action ?? {
          kind: intervention.kind,
          ...(result.cancelPendingEntryOrders ? { cancelPendingEntryOrders: true } : {}),
          ...(result.exitOrderSpec ? { exitOrderSpec: result.exitOrderSpec } : {}),
          ...(result.stopUpdated ? { stopUpdated: true } : {}),
        };
      let trackedAction: InterventionIntentAction = existingAction;
      let latestRound: PositionRound = updatedRound;
      let latestOrder: ExecutionOrder | undefined;
      let effectiveExitOrderSpec = result.exitOrderSpec;

      const buildRollbackFn = (tsRollback: number) => (): PositionRound => {
        const current = this.ledger.getRound(previousRound.roundId);
        const allowRollbackFromCancelled =
          updatedRound.status === "CANCELLED" && previousRound.status === "PENDING_ENTRY";
        // Roll back only when no fill changed quantity since intent creation and the round
        // was not moved to a terminal state by a separate event.
        if (
          current &&
          dec(current.currentQty).eq(dec(previousRound.currentQty)) &&
          current.status !== "CLOSED" &&
          current.status !== "LIQUIDATED" &&
          (current.status !== "CANCELLED" || allowRollbackFromCancelled) &&
          (allowRollbackFromCancelled || dec(current.currentQty).gt("0"))
        ) {
          const { closedTs: _droppedClosedTs, ...currentWithoutClosed } = current;
          const restored: PositionRound = {
            ...(previousRound.closedTs !== undefined
              ? { ...current, closedTs: previousRound.closedTs }
              : currentWithoutClosed),
            status: previousRound.status,
            stopLossPrice: previousRound.stopLossPrice,
            interventionCount: previousRound.interventionCount,
            complianceStatus: previousRound.complianceStatus,
            ledgerSeq: this.ledger.getCurrentSeq(),
          };
          this.ledger.saveRound(restored, tsRollback);
          return restored;
        }
        return current ?? previousRound;
      };

      const rollbackRound = (tsRollback: number): PositionRound => {
        const restored = buildRollbackFn(tsRollback)();
        this.eventStream.emit({
          type: "execution.round_updated",
          tsUtc: tsRollback,
          round: restored,
        });
        return restored;
      };

      if (result.stopUpdated && dec(updatedRound.currentQty).gt("0")) {
        const pendingStopOrder = result.pendingStopOrder;
        if (!pendingStopOrder) {
          throw new Error(
            `MISSING_PREBOUND_STOP: stop intervention ${intervention.commandId} did not atomically bind a pending stop order`,
          );
        }
        const stopClientOrderId = pendingStopOrder.clientOrderId;
        this.desiredStopPriceByRoundId.set(updatedRound.roundId, updatedRound.stopLossPrice);
        let stopRes: SyncProtectiveStopResult;
        try {
          stopRes = await this.syncProtectiveBarriers(
            updatedRound,
            subAccount,
            instrument,
            intervention.tsUtc,
            stopClientOrderId,
            pendingStopOrder,
          );
        } catch (error) {
          const outcomeTs = this.now();
          const errMsg = error instanceof Error ? error.message : String(error);
          const definiteReject =
            typeof (error as { readonly definiteReject?: unknown })?.definiteReject === "boolean" &&
            (error as { readonly definiteReject: boolean }).definiteReject;
          const oldCancelled =
            error !== null &&
            typeof error === "object" &&
            (error as { readonly oldStopCancelled?: unknown }).oldStopCancelled === true;
          stopRes = {
            status: definiteReject ? "FAILED" : "UNKNOWN",
            oldStopCancelled: oldCancelled,
            round: this.ledger.getRound(updatedRound.roundId) ?? updatedRound,
            error: errMsg,
          };
        }
        latestRound = stopRes.round;
        if (stopRes.status === "FILLED") {
          const outcomeTs = this.now();
          this.desiredStopPriceByRoundId.delete(updatedRound.roundId);
          return this.finalizeInterventionOutcome({
            subAccountId: subAccount.subAccountId,
            phase: "APPLIED",
            previousRound,
            action: trackedAction,
            tsUtc: outcomeTs,
            receipt: {
              ...result.receipt,
              status: "APPLIED",
              round: latestRound,
              ledgerSeq: latestRound.ledgerSeq,
              message: `Stop replacement ${stopClientOrderId} executed immediately and closed position`,
            },
          });
        }
        if (stopRes.status !== "OPEN") {
          const outcomeTs = this.now();
          if (stopRes.status === "FAILED") {
            this.desiredStopPriceByRoundId.delete(updatedRound.roundId);
          }
          const phase = stopRes.status === "UNKNOWN" ? "UNKNOWN" : "REJECTED";
          const isMarkedUnprotected =
            latestRound.status === "ACTIVE_UNPROTECTED" ||
            latestRound.status === "PARTIALLY_FILLED_UNPROTECTED";
          return this.finalizeInterventionOutcome({
            subAccountId: subAccount.subAccountId,
            phase,
            previousRound,
            action: trackedAction,
            ...(!stopRes.oldStopCancelled && !isMarkedUnprotected
              ? { rollback: buildRollbackFn(outcomeTs) }
              : {}),
            tsUtc: outcomeTs,
            receipt: {
              ...result.receipt,
              status: "REJECTED",
              round: latestRound,
              ledgerSeq: latestRound.ledgerSeq,
              message: stopRes.oldStopCancelled
                ? `Stop replacement failed AFTER old stop was cancelled (${stopRes.error ?? stopRes.status}); position unprotected and LATCHED_STOP triggered`
                : `Stop replacement ${stopRes.status}: ${stopRes.error ?? "stop update failed"}`,
            },
          });
        }
      }

      if (result.cancelPendingEntryOrders) {
        const adapter = this.getVenueAdapter(subAccount);
        const openOrders = this.ledger.listOrders({ roundId: updatedRound.roundId, activeOnly: true });
        for (const ord of openOrders) {
          if (ord.purpose === "ENTRY" || ord.purpose === "ADD_ON") {
            let cancelRes: VenueCancelAck;
            try {
              cancelRes = await adapter.cancelOrder({
                instrument,
                clientOrderId: ord.clientOrderId,
                exchangeOrderId: ord.exchangeOrderId,
                algoOrderId: ord.algoOrderId,
                isAlgo: ord.type === "STOP_MARKET" || ord.type === "TAKE_PROFIT_MARKET",
              });
            } catch (error) {
              const outcomeTs = this.now();
              const errMsg = error instanceof Error ? error.message : String(error);
              const definiteReject =
                typeof (error as { readonly definiteReject?: unknown })?.definiteReject ===
                  "boolean" &&
                (error as { readonly definiteReject: boolean }).definiteReject;
              return this.finalizeInterventionOutcome({
                subAccountId: subAccount.subAccountId,
                phase: definiteReject ? "REJECTED" : "UNKNOWN",
                previousRound,
                action: trackedAction,
                ...(definiteReject ? { rollback: buildRollbackFn(outcomeTs) } : {}),
                tsUtc: outcomeTs,
                receipt: {
                  ...result.receipt,
                  status: "REJECTED",
                  round: latestRound,
                  ledgerSeq: this.ledger.getCurrentSeq(),
                  message: `Failed to cancel pending entry order ${ord.clientOrderId}: ${errMsg}`,
                },
              });
            }
            const outcomeTs = this.now();
            let snap: VenueOrderSnapshot | null = cancelRes.orderSnapshot ?? null;
            const shouldQueryOrder =
              (!cancelRes.cancelled && !snap) ||
              (cancelRes.cancelled && adapter.isLive && !snap);
            if (shouldQueryOrder) {
              try {
                snap = await adapter.queryOrder({
                  instrument,
                  clientOrderId: ord.clientOrderId,
                  ...(ord.exchangeOrderId ? { exchangeOrderId: ord.exchangeOrderId } : {}),
                  ...(ord.algoOrderId ? { algoOrderId: ord.algoOrderId } : {}),
                  isAlgo: ord.type === "STOP_MARKET" || ord.type === "TAKE_PROFIT_MARKET",
                });
              } catch (error) {
                const errMsg = error instanceof Error ? error.message : String(error);
                return this.finalizeInterventionOutcome({
                  subAccountId: subAccount.subAccountId,
                  phase: "UNKNOWN",
                  previousRound,
                  action: trackedAction,
                  tsUtc: outcomeTs,
                  receipt: {
                    ...result.receipt,
                    status: "REJECTED",
                    round: latestRound,
                    ledgerSeq: this.ledger.getCurrentSeq(),
                    message: `Entry order ${ord.clientOrderId} cancel verification query failed: ${errMsg}`,
                  },
                });
              }
            }
            let effectiveOrd: ExecutionOrder = ord;
            if (snap) {
              const needsDeltaCheck =
                snap.status === "FILLED" ||
                snap.status === "PARTIALLY_FILLED" ||
                dec(snap.filledQty).gt("0") ||
                dec(snap.filledQty).lt(dec(ord.filledQty));
              if (needsDeltaCheck) {
                const deltaResult = computeIncrementalFillPrice({
                  prevFilledQty: ord.filledQty,
                  prevAvgFillPrice: ord.avgFillPrice,
                  venueCumFilledQty: snap.filledQty,
                  venueAvgFillPrice: snap.avgFillPrice,
                });
                if (deltaResult.kind === "invalid") {
                  const unknownOrd: ExecutionOrder = { ...ord, status: "UNKNOWN", updatedTs: outcomeTs };
                  this.ledger.saveOrder(unknownOrd);
                  this.eventStream.emit({ type: "execution.order_updated", tsUtc: outcomeTs, order: unknownOrd });
                  this.healthReporter.reportAnomaly({
                    code: "INTERVENTION_FILL_DATA_INVALID",
                    category: "gateway",
                    severity: "critical",
                    sourceLayer: "core",
                    venue: subAccount.venue,
                    instrumentId: ord.instrumentId,
                    message: `Entry order ${ord.clientOrderId} cancel returned invalid fill data: ${deltaResult.reason}`,
                    ts: outcomeTs,
                  });
                  return this.finalizeInterventionOutcome({
                    subAccountId: subAccount.subAccountId,
                    phase: "UNKNOWN",
                    previousRound,
                    action: trackedAction,
                    tsUtc: outcomeTs,
                    receipt: {
                      ...result.receipt,
                      status: "REJECTED",
                      round: latestRound,
                      order: unknownOrd,
                      ledgerSeq: this.ledger.getCurrentSeq(),
                      message: `Entry order ${ord.clientOrderId} cancel returned invalid fill data: ${deltaResult.reason}`,
                    },
                  });
                }
                if (deltaResult.kind === "fill") {
                  const fillRes = await this.handleFillInternal({
                    roundId: updatedRound.roundId,
                    orderId: ord.orderId,
                    fillPrice: deltaResult.fillPrice,
                    fillQty: deltaResult.deltaQty,
                    fee: ZERO_DEC,
                    feeAsset: instrument.quoteAsset,
                    isMaker: false,
                    tsUtc: snap.updatedTs,
                    subAccount,
                    instrument,
                    pendingTransferId: ord.planId ? `pend-${ord.planId}` : undefined,
                  });
                  latestRound = fillRes.round;
                  latestOrder = fillRes.order;
                  effectiveOrd = fillRes.order;
                }
              }
              if (snap.status === "FILLED") {
                if (!effectiveExitOrderSpec) {
                  return this.finalizeInterventionOutcome({
                    subAccountId: subAccount.subAccountId,
                    phase: "REJECTED",
                    previousRound,
                    action: trackedAction,
                    tsUtc: outcomeTs,
                    receipt: {
                      ...result.receipt,
                      status: "REJECTED",
                      round: latestRound,
                      ...(latestOrder ? { order: latestOrder } : {}),
                      ledgerSeq: latestRound.ledgerSeq,
                      message: `Entry order ${ord.clientOrderId} already FILLED before cancel completed; fill applied and margin retained`,
                    },
                  });
                }
                const refreshed = this.ledger.getRound(updatedRound.roundId) ?? latestRound;
                latestRound = refreshed;
                effectiveExitOrderSpec = {
                  purpose: effectiveExitOrderSpec.purpose,
                  qty: refreshed.currentQty,
                };
                continue;
              }
              if (
                snap.status === "CANCELLED" ||
                snap.status === "EXPIRED" ||
                snap.status === "REJECTED"
              ) {
                const terminalOrd: ExecutionOrder = {
                  ...effectiveOrd,
                  ...(snap.exchangeOrderId ? { exchangeOrderId: snap.exchangeOrderId } : {}),
                  status: snap.status,
                  updatedTs: snap.updatedTs,
                };
                this.ledger.saveOrder(terminalOrd);
                this.eventStream.emit({
                  type: "execution.order_updated",
                  tsUtc: snap.updatedTs,
                  order: terminalOrd,
                });
                latestOrder = terminalOrd;
                if (ord.planId) {
                  const pendId = `pend-${ord.planId}`;
                  const transfer = this.ledger.getTransfer(pendId);
                  if (transfer && transfer.status === "pending") {
                    const voided = this.ledger.voidPendingReserve(pendId, snap.updatedTs, "void");
                    this.eventStream.emit({
                      type: "execution.ledger_posted",
                      tsUtc: snap.updatedTs,
                      transfer: voided,
                    });
                  }
                }
                const refreshed = this.ledger.getRound(updatedRound.roundId) ?? latestRound;
                if (dec(refreshed.currentQty).gt("0") && refreshed.status !== "EXITING") {
                  const reconciledStatus =
                    refreshed.status === "PARTIALLY_FILLED_UNPROTECTED" ||
                    refreshed.status === "ACTIVE_UNPROTECTED" ||
                    !refreshed.venueStopOrderId
                      ? this.resolveUnprotectedStatus(refreshed.roundId)
                      : this.resolveProtectedStatus(refreshed.roundId);
                  if (reconciledStatus !== refreshed.status) {
                    const promoted: PositionRound = {
                      ...refreshed,
                      status: reconciledStatus,
                      ledgerSeq: this.ledger.getCurrentSeq(),
                    };
                    this.ledger.saveRound(promoted, snap.updatedTs);
                    this.eventStream.emit({
                      type: "execution.round_updated",
                      tsUtc: snap.updatedTs,
                      round: promoted,
                    });
                    latestRound = promoted;
                  } else {
                    latestRound = refreshed;
                  }
                } else {
                  latestRound = refreshed;
                }
                if (effectiveExitOrderSpec && dec(latestRound.currentQty).gt("0")) {
                  effectiveExitOrderSpec = {
                    purpose: effectiveExitOrderSpec.purpose,
                    qty: latestRound.currentQty,
                  };
                }
                continue;
              }
              return this.finalizeInterventionOutcome({
                subAccountId: subAccount.subAccountId,
                phase: "UNKNOWN",
                previousRound,
                action: trackedAction,
                tsUtc: outcomeTs,
                receipt: {
                  ...result.receipt,
                  status: "REJECTED",
                  round: latestRound,
                  ...(latestOrder ? { order: latestOrder } : {}),
                  ledgerSeq: this.ledger.getCurrentSeq(),
                  message: `Entry order ${ord.clientOrderId} was not cancelled (status=${snap.status}); reconcile before proceeding`,
                },
              });
            }
            if (!cancelRes.cancelled) {
              return this.finalizeInterventionOutcome({
                subAccountId: subAccount.subAccountId,
                phase: "UNKNOWN",
                previousRound,
                action: trackedAction,
                tsUtc: outcomeTs,
                receipt: {
                  ...result.receipt,
                  status: "REJECTED",
                  round: latestRound,
                  ledgerSeq: this.ledger.getCurrentSeq(),
                  message: `Entry order ${ord.clientOrderId} cancel returned cancelled=false and venue order is absent`,
                },
              });
            }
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

      if (effectiveExitOrderSpec) {
        const adapter = this.getVenueAdapter(subAccount);
        if (adapter.isLive) {
          try {
            this.assertNoAmbiguousOutbox(
              subAccount.subAccountId,
              updatedRound.roundId,
              effectiveExitOrderSpec.purpose,
            );
          } catch (error) {
            const outcomeTs = this.now();
            return this.finalizeInterventionOutcome({
              subAccountId: subAccount.subAccountId,
              phase: "REJECTED",
              previousRound,
              action: trackedAction,
              rollback: buildRollbackFn(outcomeTs),
              tsUtc: outcomeTs,
              receipt: {
                ...result.receipt,
                status: "REJECTED",
                round: latestRound,
                ledgerSeq: latestRound.ledgerSeq,
                message: error instanceof Error ? error.message : String(error),
              },
            });
          }
        }
        if (
          subAccount.mode === "paper" &&
          !this.getLatestIndependentQuote(round.instrumentId) &&
          !this.valuationFallbackByInstrument.has(round.instrumentId) &&
          dec(markPrice).gt("0")
        ) {
          this.valuationFallbackByInstrument.set(round.instrumentId, markPrice);
          this.paperAdapter.updateMarketPrice(round.instrumentId, markPrice);
        }
        const exitSide = updatedRound.direction === "long" ? "SELL" : "BUY";
        const exitCid = makeClientOrderId(
          "int",
          updatedRound.roundId,
          effectiveExitOrderSpec.purpose,
          this.nextLegSeq(updatedRound.roundId, effectiveExitOrderSpec.purpose),
        );
        trackedAction = {
          ...trackedAction,
          exitOrderSpec: effectiveExitOrderSpec,
          exitClientOrderId: exitCid,
        };
        const exitOrder: ExecutionOrder = {
          orderId: `ord-${randomUUID()}`,
          clientOrderId: exitCid,
          subAccountId: subAccount.subAccountId,
          roundId: updatedRound.roundId,
          instrumentId: updatedRound.instrumentId,
          side: exitSide,
          type: "MARKET",
          purpose: effectiveExitOrderSpec.purpose,
          status: "OPEN",
          requestedQty: effectiveExitOrderSpec.qty,
          filledQty: ZERO_DEC,
          fee: ZERO_DEC,
          feeAsset: instrument.quoteAsset,
          reduceOnly: true,
          postOnly: false,
          createdTs: intervention.tsUtc,
          updatedTs: intervention.tsUtc,
        };
        this.ledger.runInTransaction(() => {
          this.ledger.saveOrder(exitOrder);
          this.ledger.saveInterventionIntent({
            commandId: intervention.commandId,
            subAccountId: subAccount.subAccountId,
            roundId: updatedRound.roundId,
            phase: "PENDING",
            kind: intervention.kind,
            previousRound,
            action: trackedAction,
            message: result.receipt.message,
            tsUtc: intervention.tsUtc,
          });
        });
        const exitReq: VenueSubmitOrderRequest = {
          subAccountId: subAccount.subAccountId,
          roundId: updatedRound.roundId,
          instrument,
          clientOrderId: exitCid,
          side: exitSide,
          type: "MARKET",
          purpose: effectiveExitOrderSpec.purpose,
          qty: effectiveExitOrderSpec.qty,
          reduceOnly: true,
          postOnly: false,
          marginMode: updatedRound.marginMode,
          leverage: updatedRound.leverage,
          tsUtc: intervention.tsUtc,
        };
        let ack: VenueOrderAck;
        if (adapter.isLive) {
          const dispatch = await this.outbox.dispatchWithUnknownProtection(exitReq, (req) =>
            adapter.submitOrder(req),
          );
          if (dispatch.ambiguous || !dispatch.ack) {
            const outcomeTs = this.now();
            const nextExitOrder: ExecutionOrder = {
              ...exitOrder,
              status: dispatch.ambiguous ? "UNKNOWN" : "REJECTED",
              updatedTs: outcomeTs,
            };
            this.ledger.saveOrder(nextExitOrder);
            this.eventStream.emit({
              type: "execution.order_updated",
              tsUtc: outcomeTs,
              order: nextExitOrder,
            });
            if (dispatch.ambiguous) {
              this.reportLiveUnknownOrder(
                subAccount,
                updatedRound.instrumentId,
                exitCid,
                effectiveExitOrderSpec.purpose,
                outcomeTs,
              );
              return this.finalizeInterventionOutcome({
                subAccountId: subAccount.subAccountId,
                phase: "UNKNOWN",
                previousRound,
                action: trackedAction,
                tsUtc: outcomeTs,
                receipt: {
                  ...result.receipt,
                  status: "REJECTED",
                  message: `Intervention exit order ${exitCid} returned ambiguous UNKNOWN state; reconcile first`,
                  round: updatedRound,
                  order: nextExitOrder,
                  ledgerSeq: this.ledger.getCurrentSeq(),
                },
              });
            }
            return this.finalizeInterventionOutcome({
              subAccountId: subAccount.subAccountId,
              phase: "REJECTED",
              previousRound,
              action: trackedAction,
              rollback: buildRollbackFn(outcomeTs),
              tsUtc: outcomeTs,
              receipt: {
                ...result.receipt,
                status: "REJECTED",
                message: `Intervention exit order ${exitCid} rejected: ${dispatch.record.lastError ?? "rejected"}`,
                round: latestRound,
                order: nextExitOrder,
                ledgerSeq: this.ledger.getCurrentSeq(),
              },
            });
          }
          ack = dispatch.ack;
        } else {
          try {
            ack = await adapter.submitOrder(exitReq);
          } catch (error) {
            const outcomeTs = this.now();
            const errMsg = error instanceof Error ? error.message : String(error);
            const definiteReject =
              typeof (error as { readonly definiteReject?: unknown })?.definiteReject ===
                "boolean" &&
              (error as { readonly definiteReject: boolean }).definiteReject;
            const failedOrder: ExecutionOrder = {
              ...exitOrder,
              status: definiteReject ? "REJECTED" : "UNKNOWN",
              updatedTs: outcomeTs,
            };
            this.ledger.saveOrder(failedOrder);
            this.eventStream.emit({
              type: "execution.order_updated",
              tsUtc: outcomeTs,
              order: failedOrder,
            });
            return this.finalizeInterventionOutcome({
              subAccountId: subAccount.subAccountId,
              phase: definiteReject ? "REJECTED" : "UNKNOWN",
              previousRound,
              action: trackedAction,
              ...(definiteReject ? { rollback: buildRollbackFn(outcomeTs) } : {}),
              tsUtc: outcomeTs,
              receipt: {
                ...result.receipt,
                status: "REJECTED",
                message: definiteReject
                  ? `Intervention exit order ${exitCid} rejected: ${errMsg}`
                  : `Intervention exit order ${exitCid} failed ambiguously: ${errMsg}; reconcile first`,
                round: updatedRound,
                order: failedOrder,
                ledgerSeq: this.ledger.getCurrentSeq(),
              },
            });
          }
        }
        if (ack.status === "UNKNOWN") {
          const outcomeTs = ack.tsUtc;
          const unknownExit: ExecutionOrder = {
            ...exitOrder,
            ...(ack.exchangeOrderId ? { exchangeOrderId: ack.exchangeOrderId } : {}),
            status: "UNKNOWN",
            updatedTs: outcomeTs,
          };
          this.ledger.saveOrder(unknownExit);
          this.eventStream.emit({
            type: "execution.order_updated",
            tsUtc: outcomeTs,
            order: unknownExit,
          });
          if (adapter.isLive) {
            this.reportLiveUnknownOrder(
              subAccount,
              updatedRound.instrumentId,
              exitCid,
              effectiveExitOrderSpec.purpose,
              outcomeTs,
            );
          }
          return this.finalizeInterventionOutcome({
            subAccountId: subAccount.subAccountId,
            phase: "UNKNOWN",
            previousRound,
            action: trackedAction,
            tsUtc: outcomeTs,
            receipt: {
              ...result.receipt,
              status: "REJECTED",
              message: `Intervention exit order ${exitCid} returned ambiguous UNKNOWN state; reconcile first`,
              round: updatedRound,
              order: unknownExit,
              ledgerSeq: this.ledger.getCurrentSeq(),
            },
          });
        }
        if (ack.status === "REJECTED" || ack.status === "CANCELLED" || ack.status === "EXPIRED") {
          const rejectedExit: ExecutionOrder = {
            ...exitOrder,
            ...(ack.exchangeOrderId ? { exchangeOrderId: ack.exchangeOrderId } : {}),
            status: ack.status,
            updatedTs: ack.tsUtc,
          };
          this.ledger.saveOrder(rejectedExit);
          this.eventStream.emit({
            type: "execution.order_updated",
            tsUtc: ack.tsUtc,
            order: rejectedExit,
          });
          return this.finalizeInterventionOutcome({
            subAccountId: subAccount.subAccountId,
            phase: "REJECTED",
            previousRound,
            action: trackedAction,
            rollback: buildRollbackFn(ack.tsUtc),
            tsUtc: ack.tsUtc,
            receipt: {
              ...result.receipt,
              status: "REJECTED",
              message: `Intervention exit order ${exitCid} ${ack.status}: ${ack.rejectReason ?? "not filled"}`,
              round: latestRound,
              order: rejectedExit,
              ledgerSeq: this.ledger.getCurrentSeq(),
            },
          });
        }
        latestOrder = exitOrder;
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
          latestRound = fillRes.round;
          latestOrder = fillRes.order;
        }
      }

      if (!effectiveExitOrderSpec && !result.stopUpdated) {
        this.eventStream.emit({
          type: "execution.round_updated",
          tsUtc: intervention.tsUtc,
          round: latestRound,
        });
      }
      void rollbackRound;
      return this.finalizeInterventionOutcome({
        subAccountId: subAccount.subAccountId,
        phase: "APPLIED",
        previousRound,
        action: trackedAction,
        tsUtc: intervention.tsUtc,
        receipt: {
          ...result.receipt,
          round: latestRound,
          ...(latestOrder ? { order: latestOrder } : {}),
          ledgerSeq: latestRound.ledgerSeq,
        },
      });
    });
  }

  async processMarketBar(bar: BarRecord, tsUtc = this.now()): Promise<void> {
    await this.enqueue(async () => {
      const prevBarQuote = this.latestBarQuoteByInstrument.get(bar.instrumentId);
      const nextBarCloseEndTs = expectedBarCloseTs(bar.tsEvent, bar.timeframe);
      const prevBarCloseEndTs = prevBarQuote
        ? expectedBarCloseTs(prevBarQuote.tsEvent, prevBarQuote.timeframe)
        : -1;
      if (
        !prevBarQuote ||
        nextBarCloseEndTs > prevBarCloseEndTs ||
        (nextBarCloseEndTs === prevBarCloseEndTs && bar.tsAvailable >= prevBarQuote.tsAvailable)
      ) {
        this.latestBarQuoteByInstrument.set(bar.instrumentId, {
          instrumentId: bar.instrumentId,
          price: bar.close,
          source: "bar_close",
          tsAvailable: bar.tsAvailable,
          tsEvent: bar.tsEvent,
          timeframe: bar.timeframe,
        });
      }
      await this.sweepExpiredPendingReservesInternal(bar.tsEvent);
      const paperFills = this.paperAdapter.onMarketBar(bar, tsUtc);
      await this.sweepExpiredPendingReservesInternal(tsUtc);
      for (const pf of paperFills) {
        const order = this.ledger.getOrderByClientOrderId(pf.clientOrderId);
        const round = this.ledger.getRound(pf.roundId);
        const subAccount = this.ledger.getSubAccount(pf.subAccountId);
        const inst = this.instrumentCatalog?.get(pf.instrumentId);
        if (
          !order ||
          order.status === "CANCELLED" ||
          order.status === "FILLED" ||
          !round ||
          round.status === "CLOSED" ||
          round.status === "CANCELLED" ||
          round.status === "LIQUIDATED" ||
          !subAccount ||
          !inst
        ) {
          continue;
        }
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
        if (
          !subAccount ||
          subAccount.mode === "backtest" ||
          (subAccount.mode === "live" && !this.allowLiveTrading)
        ) {
          continue;
        }
        let adapter: ExecutionVenuePort;
        try {
          adapter = this.getVenueAdapter(subAccount);
        } catch (error) {
          this.healthReporter.reportAnomaly({
            code: "VENUE_ADAPTER_UNAVAILABLE",
            category: "gateway",
            severity: "warn",
            sourceLayer: "core",
            venue: subAccount.venue,
            instrumentId: round.instrumentId,
            message: `Skipped bar-driven order checks for round '${round.roundId}': ${error instanceof Error ? error.message : String(error)}`,
            ts: tsUtc,
          });
          continue;
        }

        let effectiveRound = round;
        const trailed = this.roundMachine.evaluateTrailingStopUpdate({
          round,
          instrument: inst,
          currentHigh: bar.high,
          currentLow: bar.low,
        });
        if (trailed) {
          this.desiredStopPriceByRoundId.set(round.roundId, trailed.stopLossPrice);
          const syncRes = await this.syncProtectiveBarriers(trailed, subAccount, inst, tsUtc);
          if (syncRes.status === "OPEN") {
            effectiveRound = syncRes.round;
          } else if (syncRes.oldStopCancelled) {
            effectiveRound = syncRes.round;
          }
        }

        if (this.roundMachine.isTimeStopTriggered(effectiveRound, tsUtc)) {
          const targetRound = effectiveRound;
          const activeExitOrders = this.ledger
            .listOrders({ roundId: targetRound.roundId, activeOnly: true })
            .filter(
              (o) =>
                (o.purpose === "TIME_STOP" ||
                  o.purpose === "INTERVENTION_CLOSE" ||
                  o.purpose === "LIQUIDATION") &&
                (o.status === "OPEN" ||
                  o.status === "PENDING_SUBMIT" ||
                  o.status === "PARTIALLY_FILLED" ||
                  o.status === "UNKNOWN"),
            );
          if (activeExitOrders.length > 0) {
            let stillInFlight = false;
            for (const existingExit of activeExitOrders) {
              if (!adapter.isLive) {
                stillInFlight = true;
                continue;
              }
              try {
                const snap = await adapter.queryOrder({
                  instrument: inst,
                  clientOrderId: existingExit.clientOrderId,
                  isAlgo: false,
                });
                if (!snap) {
                  stillInFlight = true;
                  continue;
                }
                const invalidFilled =
                  (snap.status === "FILLED" &&
                    (!dec(snap.filledQty).gt("0") ||
                      !snap.avgFillPrice ||
                      !dec(snap.avgFillPrice).gt("0"))) ||
                  (snap.status === "PARTIALLY_FILLED" && !dec(snap.filledQty).gt("0"));
                if (invalidFilled) {
                  const unknownExit: ExecutionOrder = {
                    ...existingExit,
                    ...(snap.exchangeOrderId ? { exchangeOrderId: snap.exchangeOrderId } : {}),
                    status: "UNKNOWN",
                    updatedTs: snap.updatedTs,
                  };
                  this.ledger.saveOrder(unknownExit);
                  this.eventStream.emit({
                    type: "execution.order_updated",
                    tsUtc: snap.updatedTs,
                    order: unknownExit,
                  });
                  this.healthReporter.reportAnomaly({
                    code: "TIME_STOP_RECONCILE_ANOMALY",
                    category: "gateway",
                    severity: "warn",
                    sourceLayer: "core",
                    venue: subAccount.venue,
                    instrumentId: targetRound.instrumentId,
                    message: `Exit order ${existingExit.clientOrderId} returned ${snap.status} with incomplete fill details (filledQty=${snap.filledQty}, avgFillPrice=${snap.avgFillPrice ?? "missing"}); blocking TIME_STOP re-emission`,
                    ts: tsUtc,
                  });
                  stillInFlight = true;
                  continue;
                }
                const deltaResult = computeIncrementalFillPrice({
                  prevFilledQty: existingExit.filledQty,
                  prevAvgFillPrice: existingExit.avgFillPrice,
                  venueCumFilledQty: snap.filledQty,
                  venueAvgFillPrice: snap.avgFillPrice,
                });
                if (deltaResult.kind === "invalid") {
                  const unknownExit: ExecutionOrder = {
                    ...existingExit,
                    ...(snap.exchangeOrderId ? { exchangeOrderId: snap.exchangeOrderId } : {}),
                    status: "UNKNOWN",
                    updatedTs: snap.updatedTs,
                  };
                  this.ledger.saveOrder(unknownExit);
                  this.eventStream.emit({
                    type: "execution.order_updated",
                    tsUtc: snap.updatedTs,
                    order: unknownExit,
                  });
                  this.healthReporter.reportAnomaly({
                    code: "TIME_STOP_RECONCILE_ANOMALY",
                    category: "gateway",
                    severity: "warn",
                    sourceLayer: "core",
                    venue: subAccount.venue,
                    instrumentId: targetRound.instrumentId,
                    message: `Invalid incremental fill on exit order ${existingExit.clientOrderId}: ${deltaResult.reason}; blocking TIME_STOP re-emission`,
                    ts: tsUtc,
                  });
                  stillInFlight = true;
                  continue;
                }
                if (deltaResult.kind === "fill") {
                  await this.handleFillInternal({
                    roundId: targetRound.roundId,
                    orderId: existingExit.orderId,
                    fillPrice: deltaResult.fillPrice,
                    fillQty: deltaResult.deltaQty,
                    fee: ZERO_DEC,
                    feeAsset: inst.quoteAsset,
                    isMaker: false,
                    tsUtc: snap.updatedTs,
                    subAccount,
                    instrument: inst,
                  });
                }
                if (
                  snap.status === "REJECTED" ||
                  snap.status === "CANCELLED" ||
                  snap.status === "EXPIRED"
                ) {
                  const latestOrd = this.ledger.getOrder(existingExit.orderId) ?? existingExit;
                  const terminalExit: ExecutionOrder = {
                    ...latestOrd,
                    ...(snap.exchangeOrderId ? { exchangeOrderId: snap.exchangeOrderId } : {}),
                    status: snap.status,
                    updatedTs: snap.updatedTs,
                  };
                  this.ledger.saveOrder(terminalExit);
                  this.eventStream.emit({
                    type: "execution.order_updated",
                    tsUtc: snap.updatedTs,
                    order: terminalExit,
                  });
                  continue;
                }
                const refreshedRound = this.ledger.getRound(targetRound.roundId);
                if (
                  !refreshedRound ||
                  refreshedRound.status === "CLOSED" ||
                  refreshedRound.status === "CANCELLED" ||
                  refreshedRound.status === "LIQUIDATED" ||
                  dec(refreshedRound.currentQty).lte("0")
                ) {
                  stillInFlight = true;
                  break;
                }
                if (
                  snap.status === "OPEN" ||
                  snap.status === "PARTIALLY_FILLED" ||
                  snap.status === "UNKNOWN"
                ) {
                  stillInFlight = true;
                }
              } catch (error) {
                this.healthReporter.reportAnomaly({
                  code: "TIME_STOP_RECONCILE_FAILED",
                  category: "gateway",
                  severity: "warn",
                  sourceLayer: "core",
                  venue: subAccount.venue,
                  instrumentId: targetRound.instrumentId,
                  message: `Unable to confirm active exit order ${existingExit.clientOrderId} before TIME_STOP: ${error instanceof Error ? error.message : String(error)}`,
                  ts: tsUtc,
                });
                stillInFlight = true;
              }
            }
            if (stillInFlight) {
              continue;
            }
            const latestRoundAfterQuery = this.ledger.getRound(targetRound.roundId);
            if (
              !latestRoundAfterQuery ||
              latestRoundAfterQuery.status === "CLOSED" ||
              latestRoundAfterQuery.status === "CANCELLED" ||
              latestRoundAfterQuery.status === "LIQUIDATED" ||
              dec(latestRoundAfterQuery.currentQty).lte("0")
            ) {
              continue;
            }
          }
          const effectiveTimeStopRound = this.ledger.getRound(targetRound.roundId);
          if (
            !effectiveTimeStopRound ||
            effectiveTimeStopRound.status === "CLOSED" ||
            effectiveTimeStopRound.status === "CANCELLED" ||
            effectiveTimeStopRound.status === "LIQUIDATED" ||
            dec(effectiveTimeStopRound.currentQty).lte("0")
          ) {
            continue;
          }
          if (adapter.isLive) {
            this.assertNoAmbiguousOutbox(
              subAccount.subAccountId,
              effectiveTimeStopRound.roundId,
              "TIME_STOP",
            );
          }
          const exitSide = effectiveTimeStopRound.direction === "long" ? "SELL" : "BUY";
          const cid = makeClientOrderId(
            "ts",
            effectiveTimeStopRound.roundId,
            "TIME_STOP",
            this.nextLegSeq(effectiveTimeStopRound.roundId, "TIME_STOP"),
          );
          const timeOrder: ExecutionOrder = {
            orderId: `ord-${randomUUID()}`,
            clientOrderId: cid,
            subAccountId: subAccount.subAccountId,
            roundId: effectiveTimeStopRound.roundId,
            instrumentId: effectiveTimeStopRound.instrumentId,
            side: exitSide,
            type: "MARKET",
            purpose: "TIME_STOP",
            status: "OPEN",
            requestedQty: effectiveTimeStopRound.currentQty,
            filledQty: ZERO_DEC,
            fee: ZERO_DEC,
            feeAsset: inst.quoteAsset,
            reduceOnly: true,
            postOnly: false,
            createdTs: tsUtc,
            updatedTs: tsUtc,
          };
          this.ledger.saveOrder(timeOrder);
          const timeReq: VenueSubmitOrderRequest = {
            subAccountId: subAccount.subAccountId,
            roundId: effectiveTimeStopRound.roundId,
            instrument: inst,
            clientOrderId: cid,
            side: exitSide,
            type: "MARKET",
            purpose: "TIME_STOP",
            qty: effectiveTimeStopRound.currentQty,
            reduceOnly: true,
            postOnly: false,
            marginMode: effectiveTimeStopRound.marginMode,
            leverage: effectiveTimeStopRound.leverage,
            tsUtc,
          };
          let ack: VenueOrderAck;
          if (adapter.isLive) {
            const dispatch = await this.outbox.dispatchWithUnknownProtection(timeReq, (req) =>
              adapter.submitOrder(req),
            );
            if (dispatch.ambiguous || !dispatch.ack) {
              const nextOrder: ExecutionOrder = {
                ...timeOrder,
                status: dispatch.ambiguous ? "UNKNOWN" : "REJECTED",
                updatedTs: this.now(),
              };
              this.ledger.saveOrder(nextOrder);
              this.eventStream.emit({
                type: "execution.order_updated",
                tsUtc: nextOrder.updatedTs,
                order: nextOrder,
              });
              if (dispatch.ambiguous) {
                this.reportLiveUnknownOrder(
                  subAccount,
                  targetRound.instrumentId,
                  cid,
                  "TIME_STOP",
                  nextOrder.updatedTs,
                );
              }
              continue;
            }
            ack = dispatch.ack;
          } else {
            ack = await adapter.submitOrder(timeReq);
          }
          if (
            ack.status === "REJECTED" ||
            ack.status === "CANCELLED" ||
            ack.status === "EXPIRED" ||
            ack.status === "UNKNOWN"
          ) {
            const nextOrder: ExecutionOrder = {
              ...timeOrder,
              ...(ack.exchangeOrderId ? { exchangeOrderId: ack.exchangeOrderId } : {}),
              status: ack.status,
              updatedTs: ack.tsUtc,
            };
            this.ledger.saveOrder(nextOrder);
            this.eventStream.emit({
              type: "execution.order_updated",
              tsUtc: ack.tsUtc,
              order: nextOrder,
            });
            if (ack.status === "UNKNOWN" && adapter.isLive) {
              this.reportLiveUnknownOrder(
                subAccount,
                targetRound.instrumentId,
                cid,
                "TIME_STOP",
                ack.tsUtc,
              );
            }
            continue;
          }
          if (ack.exchangeOrderId) {
            this.ledger.saveOrder({
              ...timeOrder,
              exchangeOrderId: ack.exchangeOrderId,
              updatedTs: ack.tsUtc,
            });
          }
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

  private settlePaperFundingAt(
    instrumentId: string,
    rateValue: DecimalStr,
    settlementTs: number,
    tsAvailable: number,
  ): void {
    const rounds = this.ledger.listRounds({
      instrumentId,
      activeOnly: true,
    });
    for (const round of rounds) {
      const sub = this.ledger.getSubAccount(round.subAccountId);
      if (
        !sub ||
        sub.mode !== "paper" ||
        dec(round.currentQty).lte("0") ||
        (round.firstFillTs ?? round.openedTs) > settlementTs
      ) {
        continue;
      }
      const transferId = `fund-${round.roundId}-${settlementTs}`;
      if (this.ledger.getTransfer(transferId)) {
        continue;
      }
      const mark = this.resolveValuationPrice(instrumentId, round.entryAvgPrice);
      const notional = dec(round.currentQty).times(dec(mark));
      const rawPayment = notional.times(dec(rateValue));
      const signedCashflow =
        round.direction === "long" ? rawPayment.negated() : rawPayment;
      const tx = this.ledger.bookFunding({
        transferId,
        subAccountId: sub.subAccountId,
        venue: sub.venue,
        asset: sub.quoteAsset,
        roundId: round.roundId,
        amount: fmtDec(signedCashflow),
        tsUtc: tsAvailable,
      });
      const updatedRound: PositionRound = {
        ...round,
        netFunding: fmtDec(dec(round.netFunding).plus(signedCashflow)),
        ledgerSeq: tx.seq,
      };
      this.ledger.saveRound(updatedRound, tsAvailable);
      this.eventStream.emit({
        type: "execution.ledger_posted",
        tsUtc: tsAvailable,
        transfer: tx,
      });
    }
  }

  async processDerivativeRecord(record: DerivativeRecord): Promise<void> {
    if (record.kind !== "mark_price" && record.kind !== "funding_rate") {
      return;
    }
    await this.enqueue(async () => {
      if (record.kind === "mark_price") {
        const prevMark = this.latestMarkQuoteByInstrument.get(record.instrumentId);
        if (
          !prevMark ||
          record.tsEvent > prevMark.tsEvent ||
          (record.tsEvent === prevMark.tsEvent && record.tsAvailable >= prevMark.tsAvailable)
        ) {
          this.latestMarkQuoteByInstrument.set(record.instrumentId, {
            instrumentId: record.instrumentId,
            price: record.value,
            source: "mark_price",
            tsAvailable: record.tsAvailable,
            tsEvent: record.tsEvent,
          });
        }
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
            const cid = makeClientOrderId(
              "liq",
              round.roundId,
              "LIQUIDATION",
              this.nextLegSeq(round.roundId, "LIQUIDATION"),
            );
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
        if (isFundingSettlementRecord(record)) {
          this.settlePaperFundingAt(
            record.instrumentId,
            record.value,
            record.tsEvent,
            record.tsAvailable,
          );
        } else if (record.nextFundingTs !== undefined) {
          const prev = this.latestPredictedFundingByInstrument.get(record.instrumentId);
          if (prev && prev.nextFundingTs <= record.tsEvent) {
            this.settlePaperFundingAt(
              record.instrumentId,
              prev.value,
              prev.nextFundingTs,
              record.tsAvailable,
            );
          }
          this.latestPredictedFundingByInstrument.set(record.instrumentId, {
            value: record.value,
            nextFundingTs: record.nextFundingTs,
          });
        }
      }
    });
  }

  private async reconcilePendingInterventionIntents(
    subAccount: SubAccountConfig,
    adapter: ReadOnlyExecutionVenuePort,
    checkedTs: number,
  ): Promise<void> {
    const openIntents = this.ledger.listInterventionIntents({
      subAccountId: subAccount.subAccountId,
      phases: ["PENDING", "UNKNOWN"],
    });
    for (const intent of openIntents) {
      await this.reconcileSingleInterventionIntent(intent, subAccount, adapter, checkedTs);
    }
  }

  private async reconcileEntryOrdersForCancel(params: {
    readonly intent: InterventionIntentRecord;
    readonly round: PositionRound;
    readonly previousRound: PositionRound;
    readonly entryOrders: readonly ExecutionOrder[];
    readonly subAccount: SubAccountConfig;
    readonly instrument: Instrument;
    readonly adapter: ReadOnlyExecutionVenuePort;
    readonly checkedTs: number;
    readonly deferUnprotectedLatch?: boolean;
    readonly reconstructedCids?: ReadonlySet<string>;
  }): Promise<{
    readonly abortedUnknown: boolean;
    readonly anyStillOpen: boolean;
    readonly anyFilled: boolean;
    readonly anyPreCancelFill: boolean;
    readonly lastOrder?: ExecutionOrder;
  }> {
    const {
      intent,
      round,
      previousRound,
      entryOrders,
      subAccount,
      instrument,
      adapter,
      checkedTs,
      deferUnprotectedLatch,
    } = params;
    let anyStillOpen = false;
    let anyFilled = false;
    let anyPreCancelFill = false;
    let hadNewFill = false;
    let lastOrder: ExecutionOrder | undefined;
    const isIntentActive = (): boolean => {
      const latest = this.ledger.getInterventionIntent(intent.commandId);
      return Boolean(latest && (latest.phase === "PENDING" || latest.phase === "UNKNOWN"));
    };

    for (const ord of entryOrders) {
      let snap = await adapter.queryOrder({
        instrument,
        clientOrderId: ord.clientOrderId,
        ...(ord.exchangeOrderId ? { exchangeOrderId: ord.exchangeOrderId } : {}),
        ...(ord.algoOrderId ? { algoOrderId: ord.algoOrderId } : {}),
        isAlgo: ord.type === "STOP_MARKET" || ord.type === "TAKE_PROFIT_MARKET",
      });
      if (
        !snap &&
        params.reconstructedCids?.has(ord.clientOrderId) &&
        ord.type !== "STOP_MARKET" &&
        ord.type !== "TAKE_PROFIT_MARKET"
      ) {
        snap = await adapter.queryOrder({
          instrument,
          clientOrderId: ord.clientOrderId,
          ...(ord.exchangeOrderId ? { exchangeOrderId: ord.exchangeOrderId } : {}),
          ...(ord.algoOrderId ? { algoOrderId: ord.algoOrderId } : {}),
          isAlgo: true,
        });
      }
      if (!isIntentActive()) {
        return {
          abortedUnknown: true,
          anyStillOpen,
          anyFilled,
          anyPreCancelFill,
          ...(lastOrder ? { lastOrder } : {}),
        };
      }
      if (!snap) {
        let cancelledOrd!: ExecutionOrder;
        let voided: LedgerTransfer | null = null;
        let aborted = false;
        this.ledger.runInTransaction(() => {
          if (!isIntentActive()) {
            aborted = true;
            return;
          }
          cancelledOrd = {
            ...ord,
            status: "CANCELLED",
            updatedTs: checkedTs,
          };
          this.ledger.saveOrder(cancelledOrd);
          if (ord.planId) {
            const pendId = `pend-${ord.planId}`;
            const tx = this.ledger.getTransfer(pendId);
            if (tx && tx.status === "pending") {
              voided = this.ledger.voidPendingReserve(pendId, checkedTs, "void");
            }
          }
        });
        if (aborted) {
          return {
            abortedUnknown: true,
            anyStillOpen,
            anyFilled,
            anyPreCancelFill,
            ...(lastOrder ? { lastOrder } : {}),
          };
        }
        this.eventStream.emit({
          type: "execution.order_updated",
          tsUtc: checkedTs,
          order: cancelledOrd,
        });
        if (voided) {
          this.eventStream.emit({
            type: "execution.ledger_posted",
            tsUtc: checkedTs,
            transfer: voided,
          });
        }
        lastOrder = cancelledOrd;
        continue;
      }

      let latestOrd: ExecutionOrder = ord;
      const needsDeltaCheck =
        snap.status === "FILLED" ||
        snap.status === "PARTIALLY_FILLED" ||
        dec(snap.filledQty).gt("0") ||
        dec(snap.filledQty).lt(dec(ord.filledQty));
      if (needsDeltaCheck) {
        const deltaResult = computeIncrementalFillPrice({
          prevFilledQty: ord.filledQty,
          prevAvgFillPrice: ord.avgFillPrice,
          venueCumFilledQty: snap.filledQty,
          venueAvgFillPrice: snap.avgFillPrice,
        });
        if (deltaResult.kind === "invalid") {
          let unknownOrd!: ExecutionOrder;
          let aborted = false;
          this.ledger.runInTransaction(() => {
            if (!isIntentActive()) {
              aborted = true;
              return;
            }
            unknownOrd = {
              ...ord,
              status: "UNKNOWN",
              updatedTs: snap.updatedTs,
            };
            this.ledger.saveOrder(unknownOrd);
            this.ledger.saveInterventionIntent({
              ...intent,
              phase: "UNKNOWN",
              previousRound,
              message: `Invalid venue fill data for ${ord.clientOrderId}: ${deltaResult.reason}`,
              updatedTs: checkedTs,
            });
          });
          if (aborted) {
            return {
              abortedUnknown: true,
              anyStillOpen,
              anyFilled,
              anyPreCancelFill,
              ...(lastOrder ? { lastOrder } : {}),
            };
          }
          this.eventStream.emit({
            type: "execution.order_updated",
            tsUtc: snap.updatedTs,
            order: unknownOrd,
          });
          this.healthReporter.reportAnomaly({
            code: "INTERVENTION_FILL_DATA_INVALID",
            category: "gateway",
            severity: "critical",
            sourceLayer: "core",
            venue: subAccount.venue,
            instrumentId: ord.instrumentId,
            message: `Reconciling ${intent.commandId} found invalid fill data for ${ord.clientOrderId}: ${deltaResult.reason}`,
            ts: checkedTs,
          });
          return {
            abortedUnknown: true,
            anyStillOpen,
            anyFilled,
            anyPreCancelFill,
            lastOrder: unknownOrd,
          };
        }
        if (deltaResult.kind === "fill") {
          const fillRes = await this.handleFillInternal({
            roundId: round.roundId,
            orderId: ord.orderId,
            fillPrice: deltaResult.fillPrice,
            fillQty: deltaResult.deltaQty,
            fee: ZERO_DEC,
            feeAsset: instrument.quoteAsset,
            isMaker: false,
            tsUtc: snap.updatedTs,
            subAccount,
            instrument,
            pendingTransferId: ord.planId ? `pend-${ord.planId}` : undefined,
            skipVenueMutations: true,
            deferUnprotectedLatch: true,
          });
          latestOrd = fillRes.order;
          hadNewFill = true;
        }
      }

      if (
        snap.status === "CANCELLED" ||
        snap.status === "EXPIRED" ||
        snap.status === "REJECTED"
      ) {
        let terminalOrd!: ExecutionOrder;
        let voided: LedgerTransfer | null = null;
        let aborted = false;
        this.ledger.runInTransaction(() => {
          if (!isIntentActive()) {
            aborted = true;
            return;
          }
          terminalOrd = {
            ...latestOrd,
            ...(snap.exchangeOrderId ? { exchangeOrderId: snap.exchangeOrderId } : {}),
            status: snap.status,
            updatedTs: snap.updatedTs,
          };
          this.ledger.saveOrder(terminalOrd);
          if (ord.planId) {
            const pendId = `pend-${ord.planId}`;
            const tx = this.ledger.getTransfer(pendId);
            if (tx && tx.status === "pending") {
              voided = this.ledger.voidPendingReserve(pendId, snap.updatedTs, "void");
            }
          }
        });
        if (aborted) {
          return {
            abortedUnknown: true,
            anyStillOpen,
            anyFilled,
            anyPreCancelFill,
            ...(lastOrder ? { lastOrder } : {}),
          };
        }
        this.eventStream.emit({
          type: "execution.order_updated",
          tsUtc: snap.updatedTs,
          order: terminalOrd,
        });
        if (voided) {
          this.eventStream.emit({
            type: "execution.ledger_posted",
            tsUtc: snap.updatedTs,
            transfer: voided,
          });
        }
        if (dec(terminalOrd.filledQty).gt("0")) {
          anyPreCancelFill = true;
        }
        lastOrder = terminalOrd;
        continue;
      }

      if (snap.status === "FILLED") {
        anyFilled = true;
        lastOrder = latestOrd;
        continue;
      }

      anyStillOpen = true;
      lastOrder = latestOrd;
    }

    const refreshedRound = this.ledger.getRound(round.roundId) ?? round;
    if (
      !deferUnprotectedLatch &&
      refreshedRound.status !== "CLOSED" &&
      refreshedRound.status !== "LIQUIDATED" &&
      dec(refreshedRound.currentQty).gt("0") &&
      (hadNewFill || anyPreCancelFill || anyFilled) &&
      !this.hasConfirmedProtection(refreshedRound)
    ) {
      this.markRoundUnprotectedAndLatch({
        round: refreshedRound,
        subAccount,
        tsUtc: checkedTs,
        source: "reconciler",
        anomalyMessage: `Read-only recovery booked entry fill on ${refreshedRound.instrumentId} (${refreshedRound.roundId}) leaving qty=${refreshedRound.currentQty} without confirmed venueStopOrderId; triggering LATCHED_STOP`,
        latchReason: `Unprotected position discovered while reconciling intervention ${intent.commandId}`,
      });
    }

    return {
      abortedUnknown: false,
      anyStillOpen,
      anyFilled,
      anyPreCancelFill,
      ...(lastOrder ? { lastOrder } : {}),
    };
  }

  private async reconcileSingleInterventionIntent(
    intent: InterventionIntentRecord,
    subAccount: SubAccountConfig,
    adapter: ReadOnlyExecutionVenuePort,
    checkedTs: number,
  ): Promise<void> {
    const isIntentStillOpen = (): InterventionIntentRecord | null => {
      const latest = this.ledger.getInterventionIntent(intent.commandId);
      if (!latest || (latest.phase !== "PENDING" && latest.phase !== "UNKNOWN")) {
        return null;
      }
      return latest;
    };
    const isClosedOrZeroQty = (r: PositionRound): boolean =>
      r.status === "CLOSED" || r.status === "LIQUIDATED" || dec(r.currentQty).lte("0");
    if (!isIntentStillOpen()) {
      return;
    }
    const round = this.ledger.getRound(intent.roundId);
    const previousRound = intent.previousRound ?? round;
    const kind = (intent.kind ?? intent.action?.kind ?? intent.receipt?.kind ?? "CLOSE_ALL") as ExecutionIntervention["kind"];
    if (!round || !previousRound) {
      return;
    }
    const instrument = this.instrumentCatalog?.get(round.instrumentId) ?? null;
    if (!instrument) {
      return;
    }
    const isVerifiedStopCoverage = (
      ao: VenueOrderSnapshot,
      targetRound: PositionRound,
      expectedStopPrice?: DecimalStr,
    ): boolean => {
      const targetStopSide = targetRound.direction === "long" ? "SELL" : "BUY";
      const remainingQty = dec(ao.qty).minus(dec(ao.filledQty));
      return (
        (ao.instrumentId === targetRound.instrumentId || ao.symbol === instrument.symbol) &&
        ao.status === "OPEN" &&
        dec(ao.filledQty).eq("0") &&
        ao.side === targetStopSide &&
        ao.type === "STOP_MARKET" &&
        ao.reduceOnly === true &&
        ao.stopPrice !== undefined &&
        dec(ao.stopPrice).gt("0") &&
        (expectedStopPrice === undefined || dec(ao.stopPrice).eq(dec(expectedStopPrice))) &&
        remainingQty.gte(dec(targetRound.currentQty))
      );
    };
    const reportOrphanStopOnClosedRound = (
      targetRound: PositionRound,
      orphanSnap: VenueOrderSnapshot,
    ): void => {
      this.healthReporter.reportAnomaly({
        code: "ORPHAN_VENUE_STOP_ON_CLOSED_ROUND",
        category: "gateway",
        severity: "critical",
        sourceLayer: "core",
        venue: subAccount.venue,
        instrumentId: targetRound.instrumentId,
        message: `Venue stop order ${orphanSnap.algoOrderId ?? orphanSnap.clientOrderId} remains OPEN on already-closed round ${targetRound.roundId} (${targetRound.status}, qty=${targetRound.currentQty})`,
        ts: checkedTs,
      });
    };
    const buildRestore = () => {
      const current = this.ledger.getRound(previousRound.roundId);
      const allowFromCancelled =
        (kind === "CANCEL_ENTRY" || kind === "CLOSE_ALL") &&
        previousRound.status === "PENDING_ENTRY";
      if (
        current &&
        dec(current.currentQty).eq(dec(previousRound.currentQty)) &&
        current.status !== "CLOSED" &&
        current.status !== "LIQUIDATED" &&
        (current.status !== "CANCELLED" || allowFromCancelled) &&
        (allowFromCancelled || dec(current.currentQty).gt("0"))
      ) {
        const { closedTs: _dropped, ...withoutClosed } = current;
        const restored: PositionRound = {
          ...(previousRound.closedTs !== undefined
            ? { ...current, closedTs: previousRound.closedTs }
            : withoutClosed),
          status: previousRound.status,
          stopLossPrice: previousRound.stopLossPrice,
          interventionCount: previousRound.interventionCount,
          complianceStatus: previousRound.complianceStatus,
          ledgerSeq: this.ledger.getCurrentSeq(),
        };
        this.ledger.saveRound(restored, checkedTs);
        return restored;
      }
      return current ?? previousRound;
    };
    const baseReceipt = (
      status: ExecutionInterventionReceipt["status"],
      message: string,
      ord?: ExecutionOrder,
      r: PositionRound = this.ledger.getRound(round.roundId) ?? round,
    ): ExecutionInterventionReceipt => ({
      commandId: intent.commandId,
      roundId: intent.roundId,
      kind,
      status,
      message,
      ledgerSeq: r.ledgerSeq,
      round: r,
      ...(ord ? { order: ord } : {}),
    });

    const roundOrders = this.ledger.listOrders({ roundId: intent.roundId });

    if (kind === "CANCEL_ENTRY") {
      const resolvedEntries = this.resolveEntryOrdersForIntentCancel({
        intent,
        round,
        subAccount,
        checkedTs,
        quoteAsset: instrument.quoteAsset,
        includeAllActiveForCloseAll: false,
        isIntentStillOpen,
      });
      if (resolvedEntries.aborted) {
        return;
      }
      const cancelCheck = await this.reconcileEntryOrdersForCancel({
        intent,
        round,
        previousRound,
        entryOrders: resolvedEntries.entryOrders,
        subAccount,
        instrument,
        adapter,
        checkedTs,
        reconstructedCids: resolvedEntries.reconstructedCids,
      });
      if (cancelCheck.abortedUnknown) {
        return;
      }
      this.ledger.runInTransaction(() => {
        if (!isIntentStillOpen()) {
          return;
        }
        const postRound = this.ledger.getRound(round.roundId);
        if (!postRound) {
          return;
        }
        if (postRound.status === "CLOSED" || postRound.status === "LIQUIDATED") {
          this.finalizeInterventionOutcome({
            subAccountId: subAccount.subAccountId,
            phase: "REJECTED",
            previousRound,
            action: intent.action,
            tsUtc: checkedTs,
            receipt: baseReceipt(
              "REJECTED",
              "Reconciled: round already closed before cancel confirmation",
              cancelCheck.lastOrder,
              postRound,
            ),
          });
          return;
        }
        if (cancelCheck.anyStillOpen) {
          const canRollback =
            previousRound.status === "PENDING_ENTRY" &&
            !cancelCheck.anyFilled &&
            !cancelCheck.anyPreCancelFill &&
            dec(postRound.currentQty).eq(dec(previousRound.currentQty));
          this.finalizeInterventionOutcome({
            subAccountId: subAccount.subAccountId,
            phase: "REJECTED",
            previousRound,
            action: intent.action,
            ...(canRollback ? { rollback: buildRestore } : {}),
            tsUtc: checkedTs,
            receipt: baseReceipt(
              "REJECTED",
              "Reconciled: pending entry order remains open on venue",
              cancelCheck.lastOrder,
              postRound,
            ),
          });
          return;
        }
        if (cancelCheck.anyFilled) {
          this.finalizeInterventionOutcome({
            subAccountId: subAccount.subAccountId,
            phase: "REJECTED",
            previousRound,
            action: intent.action,
            tsUtc: checkedTs,
            receipt: baseReceipt(
              "REJECTED",
              "Reconciled: entry order already filled before cancel",
              cancelCheck.lastOrder,
              postRound,
            ),
          });
          return;
        }
        this.finalizeInterventionOutcome({
          subAccountId: subAccount.subAccountId,
          phase: "APPLIED",
          previousRound,
          action: intent.action,
          tsUtc: checkedTs,
          receipt: baseReceipt(
            "APPLIED",
            cancelCheck.anyPreCancelFill
              ? `Reconciled: entry order partially filled before cancel (position qty=${postRound.currentQty}); remaining qty cancelled`
              : "Reconciled: entry order(s) confirmed cancelled on venue",
            cancelCheck.lastOrder,
            postRound,
          ),
        });
      });
      return;
    }

    if (kind === "CLOSE_ALL" || kind === "REDUCE_RATIO") {
      const targetPurpose = kind === "CLOSE_ALL" ? "INTERVENTION_CLOSE" : "INTERVENTION_REDUCE";
      const exitOrder =
        (intent.action?.exitClientOrderId
          ? (this.ledger.getOrderByClientOrderId(intent.action.exitClientOrderId) ??
            roundOrders.find((o) => o.clientOrderId === intent.action!.exitClientOrderId))
          : undefined) ??
        [...roundOrders]
          .filter((o) => o.purpose === targetPurpose && o.createdTs >= intent.tsUtc)
          .sort((a, b) => b.createdTs - a.createdTs)[0];

      if (!exitOrder) {
        if (kind === "CLOSE_ALL") {
          const targetCids = intent.action?.cancelClientOrderIds;
          const resolvedEntries = this.resolveEntryOrdersForIntentCancel({
            intent,
            round,
            subAccount,
            checkedTs,
            quoteAsset: instrument.quoteAsset,
            includeAllActiveForCloseAll: true,
            isIntentStillOpen,
          });
          if (resolvedEntries.aborted) {
            return;
          }
          const entryOrders = resolvedEntries.entryOrders;
          const hasUnreconciledEntry = entryOrders.some(
            (o) =>
              o.status !== "FILLED" &&
              o.status !== "CANCELLED" &&
              o.status !== "EXPIRED" &&
              o.status !== "REJECTED",
          );
          const shouldVerifyEntries =
            entryOrders.length > 0 &&
            (intent.action?.cancelPendingEntryOrders === true ||
              (targetCids !== undefined && targetCids.length > 0) ||
              hasUnreconciledEntry ||
              dec(previousRound.currentQty).lte("0"));
          let cancelCheck:
            | Awaited<ReturnType<ExecutionEngine["reconcileEntryOrdersForCancel"]>>
            | undefined;
          if (shouldVerifyEntries) {
            cancelCheck = await this.reconcileEntryOrdersForCancel({
              intent,
              round,
              previousRound,
              entryOrders,
              subAccount,
              instrument,
              adapter,
              checkedTs,
              deferUnprotectedLatch: true,
              reconstructedCids: resolvedEntries.reconstructedCids,
            });
            if (cancelCheck.abortedUnknown) {
              return;
            }
          }
          const postRound = this.ledger.getRound(round.roundId);
          if (!postRound) {
            return;
          }
          if (dec(postRound.currentQty).gt("0")) {
            let verifiedCoveringStop: VenueOrderSnapshot | null = null;
            if (postRound.venueStopOrderId) {
              const targetVenueStopId = postRound.venueStopOrderId;
              const activeForStop = this.ledger.listOrders({
                roundId: intent.roundId,
                activeOnly: true,
              });
              const directStop = this.ledger.getOrderByClientOrderId(targetVenueStopId);
              const localStop =
                (directStop &&
                directStop.roundId === intent.roundId &&
                (directStop.purpose === "HARD_STOP" || directStop.purpose === "TRAILING_STOP")
                  ? directStop
                  : undefined) ??
                [...activeForStop, ...roundOrders].find(
                  (o) =>
                    (o.purpose === "HARD_STOP" || o.purpose === "TRAILING_STOP") &&
                    (o.algoOrderId === targetVenueStopId ||
                      o.exchangeOrderId === targetVenueStopId ||
                      o.clientOrderId === targetVenueStopId),
                );
              const matchesPostStopId = (ao: VenueOrderSnapshot): boolean =>
                ao.algoOrderId === targetVenueStopId ||
                ao.exchangeOrderId === targetVenueStopId ||
                ao.clientOrderId === targetVenueStopId ||
                (localStop !== undefined && ao.clientOrderId === localStop.clientOrderId);
              const openAlgos = await adapter.queryOpenAlgoOrders(instrument);
              const matchedAlgo = openAlgos.find(matchesPostStopId) ?? null;
              if (matchedAlgo && isVerifiedStopCoverage(matchedAlgo, postRound, postRound.stopLossPrice)) {
                verifiedCoveringStop = matchedAlgo;
              } else if (!matchedAlgo) {
                const stopSnap = await adapter.queryOrder({
                  instrument,
                  clientOrderId: localStop?.clientOrderId ?? "",
                  algoOrderId: localStop?.algoOrderId ?? targetVenueStopId,
                  isAlgo: true,
                });
                if (stopSnap && isVerifiedStopCoverage(stopSnap, postRound, postRound.stopLossPrice)) {
                  verifiedCoveringStop = stopSnap;
                }
              }
            }
            let unprotectedToNotify:
              | {
                  readonly round: PositionRound;
                  readonly anomalyMessage: string;
                  readonly latchReason: string;
                }
              | undefined;
            let promotedToEmit: PositionRound | undefined;
            this.ledger.runInTransaction(() => {
              if (!isIntentStillOpen()) {
                return;
              }
              const latestRound = this.ledger.getRound(round.roundId);
              if (!latestRound) {
                return;
              }
              if (isClosedOrZeroQty(latestRound)) {
                this.finalizeInterventionOutcome({
                  subAccountId: subAccount.subAccountId,
                  phase: "REJECTED",
                  previousRound,
                  action: intent.action,
                  tsUtc: checkedTs,
                  receipt: baseReceipt(
                    "REJECTED",
                    "Reconciled: round already closed before CLOSE_ALL recovery",
                    cancelCheck?.lastOrder,
                    latestRound,
                  ),
                });
                return;
              }
              const stillCovered =
                verifiedCoveringStop !== null &&
                isVerifiedStopCoverage(verifiedCoveringStop, latestRound, latestRound.stopLossPrice);
              const qtyIncreased = dec(latestRound.currentQty).gt(dec(previousRound.currentQty));
              if (!stillCovered) {
                const { venueStopOrderId: _removedStopId, ...roundWithoutStop } = latestRound;
                const unprotectedRound: PositionRound = {
                  ...roundWithoutStop,
                  status: this.resolveUnprotectedStatus(latestRound.roundId),
                  ledgerSeq: this.ledger.getCurrentSeq(),
                };
                this.ledger.saveRound(unprotectedRound, checkedTs);
                unprotectedToNotify = {
                  round: unprotectedRound,
                  anomalyMessage: `CLOSE_ALL recovery on ${latestRound.instrumentId} (${latestRound.roundId}) left qty=${latestRound.currentQty} without covering venue stop (venueStopOrderId=${latestRound.venueStopOrderId ?? "<none>"}); triggering LATCHED_STOP`,
                  latchReason: `Unprotected position qty=${latestRound.currentQty} after CLOSE_ALL recovery on round ${latestRound.roundId}`,
                };
                this.finalizeInterventionOutcome({
                  subAccountId: subAccount.subAccountId,
                  phase: "REJECTED",
                  previousRound,
                  action: intent.action,
                  tsUtc: checkedTs,
                  receipt: baseReceipt(
                    "REJECTED",
                    cancelCheck?.anyPreCancelFill && !cancelCheck.anyFilled
                      ? `Reconciled: entry order partially filled (qty=${unprotectedRound.currentQty}) before CLOSE_ALL cancel; position unprotected and LATCHED_STOP triggered`
                      : cancelCheck?.anyFilled
                        ? `Reconciled: entry order already filled (qty=${unprotectedRound.currentQty}) before CLOSE_ALL cancel; position unprotected and LATCHED_STOP triggered`
                        : `Reconciled: no exit order submitted and position qty=${unprotectedRound.currentQty} lacks covering venue stop; LATCHED_STOP triggered`,
                    cancelCheck?.lastOrder,
                    unprotectedRound,
                  ),
                });
                return;
              }
              if (qtyIncreased) {
                const protectedRound: PositionRound = {
                  ...latestRound,
                  status:
                    latestRound.status === "EXITING"
                      ? this.resolveProtectedStatus(latestRound.roundId)
                      : latestRound.status,
                  venueStopOrderId:
                    verifiedCoveringStop!.algoOrderId ??
                    verifiedCoveringStop!.exchangeOrderId ??
                    verifiedCoveringStop!.clientOrderId,
                  ledgerSeq: this.ledger.getCurrentSeq(),
                };
                this.ledger.saveRound(protectedRound, checkedTs);
                promotedToEmit = protectedRound;
                this.finalizeInterventionOutcome({
                  subAccountId: subAccount.subAccountId,
                  phase: "REJECTED",
                  previousRound,
                  action: intent.action,
                  tsUtc: checkedTs,
                  receipt: baseReceipt(
                    "REJECTED",
                    `Reconciled: entry fill increased position to qty=${protectedRound.currentQty} before CLOSE_ALL cancel; verified venue stop covers position`,
                    cancelCheck?.lastOrder,
                    protectedRound,
                  ),
                });
                return;
              }
              this.finalizeInterventionOutcome({
                subAccountId: subAccount.subAccountId,
                phase: "REJECTED",
                previousRound,
                action: intent.action,
                rollback: () => {
                  const restored = buildRestore();
                  if (!isClosedOrZeroQty(restored) && cancelCheck && !cancelCheck.anyStillOpen) {
                    const normalized: PositionRound = {
                      ...restored,
                      status: this.resolveProtectedStatus(restored.roundId),
                      ledgerSeq: this.ledger.getCurrentSeq(),
                    };
                    this.ledger.saveRound(normalized, checkedTs);
                    return normalized;
                  }
                  return restored;
                },
                tsUtc: checkedTs,
                receipt: baseReceipt(
                  "REJECTED",
                  cancelCheck?.anyPreCancelFill && !cancelCheck.anyFilled
                    ? `Reconciled: entry order partially filled (qty=${latestRound.currentQty}) before CLOSE_ALL cancel; existing stop remains valid`
                    : "Reconciled: no exit order submitted on venue; existing stop remains valid",
                  cancelCheck?.lastOrder,
                  latestRound,
                ),
              });
            });
            if (unprotectedToNotify) {
              this.eventStream.emit({
                type: "execution.round_updated",
                tsUtc: checkedTs,
                round: unprotectedToNotify.round,
              });
              this.healthReporter.reportAnomaly({
                code: "UNPROTECTED_POSITION_STOP_MISSING",
                category: "gateway",
                severity: "critical",
                sourceLayer: "core",
                venue: subAccount.venue,
                instrumentId: unprotectedToNotify.round.instrumentId,
                message: unprotectedToNotify.anomalyMessage,
                ts: checkedTs,
              });
              this.transitionMode("LATCHED_STOP", "reconciler", unprotectedToNotify.latchReason);
            } else if (promotedToEmit) {
              this.eventStream.emit({
                type: "execution.round_updated",
                tsUtc: checkedTs,
                round: promotedToEmit,
              });
            }
            return;
          }
          this.ledger.runInTransaction(() => {
            if (!isIntentStillOpen()) {
              return;
            }
            const latestRound = this.ledger.getRound(round.roundId);
            if (!latestRound) {
              return;
            }
            if (latestRound.status === "CLOSED" || latestRound.status === "LIQUIDATED") {
              this.finalizeInterventionOutcome({
                subAccountId: subAccount.subAccountId,
                phase: "REJECTED",
                previousRound,
                action: intent.action,
                tsUtc: checkedTs,
                receipt: baseReceipt(
                  "REJECTED",
                  "Reconciled: round already closed before CLOSE_ALL recovery",
                  cancelCheck?.lastOrder,
                  latestRound,
                ),
              });
              return;
            }
            if (
              cancelCheck &&
              !cancelCheck.anyStillOpen &&
              !cancelCheck.anyFilled &&
              !cancelCheck.anyPreCancelFill
            ) {
              this.finalizeInterventionOutcome({
                subAccountId: subAccount.subAccountId,
                phase: "APPLIED",
                previousRound,
                action: intent.action,
                tsUtc: checkedTs,
                receipt: baseReceipt(
                  "APPLIED",
                  "Reconciled: unfilled round entry cancelled on venue",
                  cancelCheck.lastOrder,
                  latestRound,
                ),
              });
              return;
            }
            const canRollbackPending =
              previousRound.status === "PENDING_ENTRY" &&
              (!cancelCheck ||
                (cancelCheck.anyStillOpen &&
                  !cancelCheck.anyFilled &&
                  !cancelCheck.anyPreCancelFill));
            this.finalizeInterventionOutcome({
              subAccountId: subAccount.subAccountId,
              phase: "REJECTED",
              previousRound,
              action: intent.action,
              ...(canRollbackPending ? { rollback: buildRestore } : {}),
              tsUtc: checkedTs,
              receipt: baseReceipt(
                "REJECTED",
                "Reconciled: no exit order submitted on venue",
                cancelCheck?.lastOrder,
                latestRound,
              ),
            });
          });
          return;
        }
        this.ledger.runInTransaction(() => {
          if (!isIntentStillOpen()) {
            return;
          }
          const latestRound = this.ledger.getRound(round.roundId);
          if (!latestRound) {
            return;
          }
          this.finalizeInterventionOutcome({
            subAccountId: subAccount.subAccountId,
            phase: "REJECTED",
            previousRound,
            action: intent.action,
            ...(!isClosedOrZeroQty(latestRound) ? { rollback: buildRestore } : {}),
            tsUtc: checkedTs,
            receipt: baseReceipt(
              "REJECTED",
              "Reconciled: no exit order submitted on venue",
              undefined,
              latestRound,
            ),
          });
        });
        return;
      }

      const snap = await adapter.queryOrder({
        instrument,
        clientOrderId: exitOrder.clientOrderId,
        isAlgo: false,
      });
      if (!isIntentStillOpen()) {
        return;
      }
      if (!snap) {
        this.ledger.runInTransaction(() => {
          if (!isIntentStillOpen()) {
            return;
          }
          const latestRound = this.ledger.getRound(round.roundId);
          if (!latestRound) {
            return;
          }
          const voidedExit: ExecutionOrder = {
            ...exitOrder,
            status: "CANCELLED",
            updatedTs: checkedTs,
          };
          this.ledger.saveOrder(voidedExit);
          this.finalizeInterventionOutcome({
            subAccountId: subAccount.subAccountId,
            phase: "REJECTED",
            previousRound,
            action: intent.action,
            ...(!isClosedOrZeroQty(latestRound) || previousRound.status === "PENDING_ENTRY"
              ? { rollback: buildRestore }
              : {}),
            tsUtc: checkedTs,
            receipt: baseReceipt(
              "REJECTED",
              `Reconciled: exit order ${exitOrder.clientOrderId} absent on venue`,
              voidedExit,
              latestRound,
            ),
          });
        });
        return;
      }
      const deltaResult = computeIncrementalFillPrice({
        prevFilledQty: exitOrder.filledQty,
        prevAvgFillPrice: exitOrder.avgFillPrice,
        venueCumFilledQty: snap.filledQty,
        venueAvgFillPrice: snap.avgFillPrice,
      });
      if (deltaResult.kind === "invalid") {
        return;
      }
      let latestOrd: ExecutionOrder = exitOrder;
      let latestRound: PositionRound = this.ledger.getRound(round.roundId) ?? round;
      if (deltaResult.kind === "fill") {
        const fillRes = await this.handleFillInternal({
          roundId: round.roundId,
          orderId: exitOrder.orderId,
          fillPrice: deltaResult.fillPrice,
          fillQty: deltaResult.deltaQty,
          fee: ZERO_DEC,
          feeAsset: instrument.quoteAsset,
          isMaker: false,
          tsUtc: snap.updatedTs,
          subAccount,
          instrument,
          skipVenueMutations: true,
        });
        latestOrd = fillRes.order;
        latestRound = fillRes.round;
      }
      if (snap.status === "FILLED") {
        this.ledger.runInTransaction(() => {
          if (!isIntentStillOpen()) {
            return;
          }
          const currentRound = this.ledger.getRound(round.roundId) ?? latestRound;
          this.finalizeInterventionOutcome({
            subAccountId: subAccount.subAccountId,
            phase: "APPLIED",
            previousRound,
            action: intent.action,
            tsUtc: checkedTs,
            receipt: baseReceipt(
              "APPLIED",
              `Reconciled: exit order ${exitOrder.clientOrderId} confirmed FILLED on venue`,
              latestOrd,
              currentRound,
            ),
          });
        });
        return;
      }
      if (snap.status === "REJECTED" || snap.status === "CANCELLED" || snap.status === "EXPIRED") {
        this.ledger.runInTransaction(() => {
          if (!isIntentStillOpen()) {
            return;
          }
          const currentRound = this.ledger.getRound(round.roundId) ?? latestRound;
          const terminalOrd: ExecutionOrder = {
            ...latestOrd,
            ...(snap.exchangeOrderId ? { exchangeOrderId: snap.exchangeOrderId } : {}),
            status: snap.status,
            updatedTs: snap.updatedTs,
          };
          this.ledger.saveOrder(terminalOrd);
          const hadFill = dec(terminalOrd.filledQty).gt("0");
          this.finalizeInterventionOutcome({
            subAccountId: subAccount.subAccountId,
            phase: hadFill ? "APPLIED" : "REJECTED",
            previousRound,
            action: intent.action,
            ...(!hadFill &&
            (!isClosedOrZeroQty(currentRound) || previousRound.status === "PENDING_ENTRY")
              ? { rollback: buildRestore }
              : {}),
            tsUtc: checkedTs,
            receipt: baseReceipt(
              hadFill ? "APPLIED" : "REJECTED",
              hadFill
                ? `Reconciled: exit order ${exitOrder.clientOrderId} partially filled (${terminalOrd.filledQty}) before ${snap.status}`
                : `Reconciled: exit order ${exitOrder.clientOrderId} confirmed ${snap.status} with zero fill`,
              terminalOrd,
              currentRound,
            ),
          });
        });
      }
      return;
    }

    if (kind === "TIGHTEN_STOP" || kind === "MOVE_TO_BREAKEVEN" || kind === "WIDEN_STOP") {
      const boundStopCid = intent.action?.stopClientOrderId;
      const prevStopCid = intent.action?.previousStopClientOrderId;
      const prevVenueStopId =
        intent.action?.previousVenueStopOrderId ??
        (!prevStopCid && previousRound.venueStopOrderId !== undefined
          ? previousRound.venueStopOrderId
          : undefined);
      const directBoundStop = boundStopCid
        ? this.ledger.getOrderByClientOrderId(boundStopCid)
        : null;
      const existingStopOrder =
        directBoundStop && directBoundStop.roundId === intent.roundId
          ? directBoundStop
          : boundStopCid
            ? roundOrders.find((o) => o.clientOrderId === boundStopCid)
            : undefined;
      const targetStopCid = boundStopCid;
      let boundSnap: VenueOrderSnapshot | null = null;
      let boundStopConfirmedAbsent = false;
      const rejectAbsentBoundStopInTx = (): ExecutionOrder | undefined => {
        if (!boundStopConfirmedAbsent || !targetStopCid) {
          return undefined;
        }
        const outboxRec = this.ledger.getOutboxRecord(targetStopCid);
        if (outboxRec && (outboxRec.status === "DISPATCHED" || outboxRec.status === "UNKNOWN")) {
          this.ledger.upsertOutboxRecord({
            ...outboxRec,
            status: "VOIDED",
            updatedTs: checkedTs,
          });
        }
        const latestBoundOrd = this.ledger.getOrderByClientOrderId(targetStopCid);
        if (
          latestBoundOrd &&
          latestBoundOrd.roundId === intent.roundId &&
          (latestBoundOrd.status === "PENDING_SUBMIT" || latestBoundOrd.status === "UNKNOWN")
        ) {
          const rejectedStop: ExecutionOrder = {
            ...latestBoundOrd,
            status: "REJECTED",
            updatedTs: checkedTs,
          };
          this.ledger.saveOrder(rejectedStop);
          return rejectedStop;
        }
        return undefined;
      };

      if (isClosedOrZeroQty(round)) {
        if (targetStopCid) {
          boundSnap = await adapter.queryOrder({
            instrument,
            clientOrderId: targetStopCid,
            ...(existingStopOrder?.algoOrderId
              ? { algoOrderId: existingStopOrder.algoOrderId }
              : {}),
            isAlgo: true,
          });
          if (boundSnap === null) {
            boundStopConfirmedAbsent = true;
          }
        }
        let orphanToReport:
          | { readonly round: PositionRound; readonly snap: VenueOrderSnapshot }
          | undefined;
        let rejectedBoundStopToEmit: ExecutionOrder | undefined;
        this.ledger.runInTransaction(() => {
          if (!isIntentStillOpen()) {
            return;
          }
          const latestRound = this.ledger.getRound(round.roundId);
          if (!latestRound) {
            return;
          }
          rejectedBoundStopToEmit = rejectAbsentBoundStopInTx();
          if (boundSnap?.status === "OPEN") {
            orphanToReport = { round: latestRound, snap: boundSnap };
          }
          this.desiredStopPriceByRoundId.delete(latestRound.roundId);
          this.finalizeInterventionOutcome({
            subAccountId: subAccount.subAccountId,
            phase: "REJECTED",
            previousRound,
            action: intent.action,
            tsUtc: checkedTs,
            receipt: baseReceipt(
              "REJECTED",
              "Reconciled: round already closed before stop confirmation",
              rejectedBoundStopToEmit ?? existingStopOrder,
              latestRound,
            ),
          });
        });
        if (rejectedBoundStopToEmit) {
          this.eventStream.emit({
            type: "execution.order_updated",
            tsUtc: checkedTs,
            order: rejectedBoundStopToEmit,
          });
        }
        if (orphanToReport) {
          reportOrphanStopOnClosedRound(orphanToReport.round, orphanToReport.snap);
        }
        return;
      }

      if (targetStopCid) {
        boundSnap = await adapter.queryOrder({
          instrument,
          clientOrderId: targetStopCid,
          ...(existingStopOrder?.algoOrderId
            ? { algoOrderId: existingStopOrder.algoOrderId }
            : {}),
          isAlgo: true,
        });
        if (boundSnap === null) {
          boundStopConfirmedAbsent = true;
        }
        const snap = boundSnap;
        const postQueryRound = this.ledger.getRound(round.roundId);
        if (!postQueryRound) {
          return;
        }
        if (isClosedOrZeroQty(postQueryRound)) {
          let orphanToReport:
            | { readonly round: PositionRound; readonly snap: VenueOrderSnapshot }
            | undefined;
          let rejectedBoundStopToEmit: ExecutionOrder | undefined;
          let handledClosed = false;
          this.ledger.runInTransaction(() => {
            if (!isIntentStillOpen()) {
              handledClosed = true;
              return;
            }
            const latestRound = this.ledger.getRound(round.roundId);
            if (!latestRound) {
              handledClosed = true;
              return;
            }
            rejectedBoundStopToEmit = rejectAbsentBoundStopInTx();
            if (isClosedOrZeroQty(latestRound)) {
              if (snap?.status === "OPEN") {
                orphanToReport = { round: latestRound, snap };
              }
              this.desiredStopPriceByRoundId.delete(latestRound.roundId);
              this.finalizeInterventionOutcome({
                subAccountId: subAccount.subAccountId,
                phase: "REJECTED",
                previousRound,
                action: intent.action,
                tsUtc: checkedTs,
                receipt: baseReceipt(
                  "REJECTED",
                  "Reconciled: round already closed before stop confirmation",
                  rejectedBoundStopToEmit ?? existingStopOrder,
                  latestRound,
                ),
              });
              handledClosed = true;
            }
          });
          if (rejectedBoundStopToEmit) {
            this.eventStream.emit({
              type: "execution.order_updated",
              tsUtc: checkedTs,
              order: rejectedBoundStopToEmit,
            });
          }
          if (orphanToReport) {
            reportOrphanStopOnClosedRound(orphanToReport.round, orphanToReport.snap);
          }
          if (handledClosed) {
            return;
          }
        }

        const latestBeforeBuild = this.ledger.getRound(round.roundId) ?? postQueryRound;
        const stopSide = latestBeforeBuild.direction === "long" ? "SELL" : "BUY";
        const stopOrder: ExecutionOrder =
          existingStopOrder ?? {
            orderId: `ord-${randomUUID()}`,
            clientOrderId: targetStopCid,
            ...(snap?.algoOrderId ? { algoOrderId: snap.algoOrderId } : {}),
            ...(snap?.exchangeOrderId ? { exchangeOrderId: snap.exchangeOrderId } : {}),
            subAccountId: latestBeforeBuild.subAccountId,
            roundId: latestBeforeBuild.roundId,
            instrumentId: latestBeforeBuild.instrumentId,
            side: stopSide,
            type: "STOP_MARKET",
            purpose: "HARD_STOP",
            status: "UNKNOWN",
            stopPrice: snap?.stopPrice ?? latestBeforeBuild.stopLossPrice,
            requestedQty: snap?.qty ?? latestBeforeBuild.currentQty,
            filledQty: ZERO_DEC,
            fee: ZERO_DEC,
            feeAsset: instrument.quoteAsset,
            reduceOnly: true,
            postOnly: false,
            createdTs: intent.tsUtc,
            updatedTs: snap?.updatedTs ?? checkedTs,
          };

        if (
          snap &&
          (snap.status === "FILLED" ||
            snap.status === "PARTIALLY_FILLED" ||
            dec(snap.filledQty).gt("0"))
        ) {
          if (!isIntentStillOpen()) {
            return;
          }
          if (!existingStopOrder) {
            this.ledger.saveOrder(stopOrder);
          }
          const deltaResult = computeIncrementalFillPrice({
            prevFilledQty: stopOrder.filledQty,
            prevAvgFillPrice: stopOrder.avgFillPrice,
            venueCumFilledQty: snap.filledQty,
            venueAvgFillPrice: snap.avgFillPrice,
          });
          if (deltaResult.kind === "invalid") {
            let unknownOrd!: ExecutionOrder;
            let aborted = false;
            this.ledger.runInTransaction(() => {
              if (!isIntentStillOpen()) {
                aborted = true;
                return;
              }
              unknownOrd = {
                ...stopOrder,
                ...(snap.algoOrderId ? { algoOrderId: snap.algoOrderId } : {}),
                status: "UNKNOWN",
                updatedTs: snap.updatedTs,
              };
              this.ledger.saveOrder(unknownOrd);
              this.ledger.saveInterventionIntent({
                ...intent,
                phase: "UNKNOWN",
                previousRound,
                message: `Invalid venue fill data for stop ${targetStopCid}: ${deltaResult.reason}`,
                updatedTs: checkedTs,
              });
            });
            if (aborted) {
              return;
            }
            this.eventStream.emit({
              type: "execution.order_updated",
              tsUtc: snap.updatedTs,
              order: unknownOrd,
            });
            this.healthReporter.reportAnomaly({
              code: "INTERVENTION_FILL_DATA_INVALID",
              category: "gateway",
              severity: "critical",
              sourceLayer: "core",
              venue: subAccount.venue,
              instrumentId: latestBeforeBuild.instrumentId,
              message: `Reconciling stop ${targetStopCid} found invalid fill data: ${deltaResult.reason}`,
              ts: checkedTs,
            });
            return;
          }
          let postFillOrder: ExecutionOrder = stopOrder;
          if (deltaResult.kind === "fill") {
            const fillRes = await this.handleFillInternal({
              roundId: latestBeforeBuild.roundId,
              orderId: stopOrder.orderId,
              fillPrice: deltaResult.fillPrice,
              fillQty: deltaResult.deltaQty,
              fee: ZERO_DEC,
              feeAsset: instrument.quoteAsset,
              isMaker: false,
              tsUtc: snap.updatedTs,
              subAccount,
              instrument,
              skipVenueMutations: true,
            });
            postFillOrder = fillRes.order;
          }
          let syncedOrderToEmit: ExecutionOrder | undefined;
          let roundToEmit: PositionRound | undefined;
          let unprotectedToNotify:
            | {
                readonly round: PositionRound;
                readonly anomalyMessage: string;
                readonly latchReason: string;
              }
            | undefined;
          this.ledger.runInTransaction(() => {
            if (!isIntentStillOpen()) {
              return;
            }
            const refreshedRound = this.ledger.getRound(round.roundId);
            if (!refreshedRound) {
              return;
            }
            const syncedOrder: ExecutionOrder = {
              ...postFillOrder,
              ...(snap.algoOrderId ? { algoOrderId: snap.algoOrderId } : {}),
              ...(snap.exchangeOrderId ? { exchangeOrderId: snap.exchangeOrderId } : {}),
              status: snap.status,
              updatedTs: snap.updatedTs,
            };
            this.ledger.saveOrder(syncedOrder);
            syncedOrderToEmit = syncedOrder;
            this.desiredStopPriceByRoundId.delete(refreshedRound.roundId);
            let finalRound: PositionRound = refreshedRound;
            if (
              refreshedRound.status !== "CLOSED" &&
              refreshedRound.status !== "LIQUIDATED" &&
              dec(refreshedRound.currentQty).gt("0")
            ) {
              const { venueStopOrderId: _removedStopId, ...roundWithoutStop } = refreshedRound;
              finalRound = {
                ...roundWithoutStop,
                status: this.resolveUnprotectedStatus(refreshedRound.roundId),
                ledgerSeq: this.ledger.getCurrentSeq(),
              };
              this.ledger.saveRound(finalRound, checkedTs);
              roundToEmit = finalRound;
              unprotectedToNotify = {
                round: finalRound,
                anomalyMessage: `Stop order ${targetStopCid} executed (${snap.status}, filledQty=${snap.filledQty}) on ${refreshedRound.instrumentId} (${refreshedRound.roundId}) leaving qty=${refreshedRound.currentQty} with no verified active stop; triggering LATCHED_STOP`,
                latchReason: `Stop executed leaving unprotected residual position while reconciling intervention ${intent.commandId}`,
              };
            } else if (refreshedRound.venueStopOrderId) {
              const { venueStopOrderId: _clearedStop, ...withoutStop } = refreshedRound;
              finalRound = {
                ...withoutStop,
                ledgerSeq: this.ledger.getCurrentSeq(),
              };
              this.ledger.saveRound(finalRound, checkedTs);
              roundToEmit = finalRound;
            }
            if (snap.status === "FILLED" || dec(finalRound.currentQty).lte("0")) {
              this.finalizeInterventionOutcome({
                subAccountId: subAccount.subAccountId,
                phase: "APPLIED",
                previousRound,
                action: intent.action,
                tsUtc: checkedTs,
                receipt: baseReceipt(
                  "APPLIED",
                  dec(finalRound.currentQty).gt("0")
                    ? `Reconciled: stop order ${targetStopCid} ${snap.status} on venue; residual position unprotected and LATCHED_STOP triggered`
                    : `Reconciled: stop order ${targetStopCid} confirmed ${snap.status} on venue and position closed`,
                  syncedOrder,
                  finalRound,
                ),
              });
            } else {
              this.ledger.saveInterventionIntent({
                ...intent,
                phase: "UNKNOWN",
                previousRound,
                message: `Reconciled: stop order ${targetStopCid} is ${snap.status} leaving qty=${finalRound.currentQty} unprotected`,
                updatedTs: checkedTs,
              });
            }
          });
          if (syncedOrderToEmit) {
            this.eventStream.emit({
              type: "execution.order_updated",
              tsUtc: snap.updatedTs,
              order: syncedOrderToEmit,
            });
          }
          if (unprotectedToNotify) {
            this.eventStream.emit({
              type: "execution.round_updated",
              tsUtc: checkedTs,
              round: unprotectedToNotify.round,
            });
            this.healthReporter.reportAnomaly({
              code: "UNPROTECTED_POSITION_STOP_MISSING",
              category: "gateway",
              severity: "critical",
              sourceLayer: "core",
              venue: subAccount.venue,
              instrumentId: unprotectedToNotify.round.instrumentId,
              message: unprotectedToNotify.anomalyMessage,
              ts: checkedTs,
            });
            this.transitionMode("LATCHED_STOP", "reconciler", unprotectedToNotify.latchReason);
          } else if (roundToEmit) {
            this.eventStream.emit({
              type: "execution.round_updated",
              tsUtc: checkedTs,
              round: roundToEmit,
            });
          }
          return;
        }

        if (snap) {
          let handledOpenOrClosed = false;
          let confirmedOrderToEmit: ExecutionOrder | undefined;
          let updatedRoundToEmit: PositionRound | undefined;
          let orphanToReport:
            | { readonly round: PositionRound; readonly snap: VenueOrderSnapshot }
            | undefined;
          this.ledger.runInTransaction(() => {
            if (!isIntentStillOpen()) {
              handledOpenOrClosed = true;
              return;
            }
            const latestRound = this.ledger.getRound(round.roundId);
            if (!latestRound) {
              handledOpenOrClosed = true;
              return;
            }
            if (isClosedOrZeroQty(latestRound)) {
              if (snap.status === "OPEN") {
                orphanToReport = { round: latestRound, snap };
              }
              this.desiredStopPriceByRoundId.delete(latestRound.roundId);
              this.finalizeInterventionOutcome({
                subAccountId: subAccount.subAccountId,
                phase: "REJECTED",
                previousRound,
                action: intent.action,
                tsUtc: checkedTs,
                receipt: baseReceipt(
                  "REJECTED",
                  "Reconciled: round already closed before stop confirmation",
                  existingStopOrder,
                  latestRound,
                ),
              });
              handledOpenOrClosed = true;
              return;
            }
            const expectedStopPrice = existingStopOrder?.stopPrice;
            if (isVerifiedStopCoverage(snap, latestRound, expectedStopPrice)) {
              const confirmedOrder: ExecutionOrder = {
                ...stopOrder,
                ...(snap.algoOrderId ? { algoOrderId: snap.algoOrderId } : {}),
                ...(snap.exchangeOrderId ? { exchangeOrderId: snap.exchangeOrderId } : {}),
                stopPrice: snap.stopPrice!,
                status: "OPEN",
                updatedTs: snap.updatedTs,
              };
              this.ledger.saveOrder(confirmedOrder);
              const updatedRound: PositionRound = {
                ...latestRound,
                status:
                  latestRound.status === "EXITING"
                    ? "EXITING"
                    : this.resolveProtectedStatus(latestRound.roundId),
                stopLossPrice: snap.stopPrice!,
                venueStopOrderId: snap.algoOrderId ?? snap.exchangeOrderId ?? targetStopCid,
                ledgerSeq: this.ledger.getCurrentSeq(),
              };
              this.ledger.saveRound(updatedRound, checkedTs);
              this.desiredStopPriceByRoundId.delete(latestRound.roundId);
              confirmedOrderToEmit = confirmedOrder;
              updatedRoundToEmit = updatedRound;
              this.finalizeInterventionOutcome({
                subAccountId: subAccount.subAccountId,
                phase: "APPLIED",
                previousRound,
                action: intent.action,
                tsUtc: checkedTs,
                receipt: baseReceipt(
                  "APPLIED",
                  `Reconciled: stop order ${targetStopCid} confirmed OPEN on venue`,
                  confirmedOrder,
                  updatedRound,
                ),
              });
              handledOpenOrClosed = true;
            }
          });
          if (orphanToReport) {
            reportOrphanStopOnClosedRound(orphanToReport.round, orphanToReport.snap);
          }
          if (confirmedOrderToEmit) {
            this.eventStream.emit({
              type: "execution.order_updated",
              tsUtc: snap.updatedTs,
              order: confirmedOrderToEmit,
            });
          }
          if (updatedRoundToEmit) {
            this.eventStream.emit({
              type: "execution.round_updated",
              tsUtc: checkedTs,
              round: updatedRoundToEmit,
            });
          }
          if (handledOpenOrClosed) {
            return;
          }
        }

        if (
          existingStopOrder &&
          snap &&
          (snap.status === "CANCELLED" || snap.status === "EXPIRED" || snap.status === "REJECTED")
        ) {
          let terminalStopToEmit: ExecutionOrder | undefined;
          let aborted = false;
          this.ledger.runInTransaction(() => {
            if (!isIntentStillOpen()) {
              aborted = true;
              return;
            }
            const terminalStop: ExecutionOrder = {
              ...existingStopOrder,
              ...(snap.algoOrderId ? { algoOrderId: snap.algoOrderId } : {}),
              status: snap.status,
              updatedTs: snap.updatedTs,
            };
            this.ledger.saveOrder(terminalStop);
            terminalStopToEmit = terminalStop;
          });
          if (aborted) {
            return;
          }
          if (terminalStopToEmit) {
            this.eventStream.emit({
              type: "execution.order_updated",
              tsUtc: snap.updatedTs,
              order: terminalStopToEmit,
            });
          }
        }
      }

      const matchesKnownPrevId = (ao: VenueOrderSnapshot): boolean => {
        if (targetStopCid && ao.clientOrderId === targetStopCid) return false;
        return (
          (prevStopCid !== undefined && ao.clientOrderId === prevStopCid) ||
          (prevVenueStopId !== undefined &&
            (ao.algoOrderId === prevVenueStopId ||
              ao.exchangeOrderId === prevVenueStopId ||
              ao.clientOrderId === prevVenueStopId))
        );
      };
      const isVerifiedPrevStop = (ao: VenueOrderSnapshot, targetRound: PositionRound): boolean => {
        if (!matchesKnownPrevId(ao)) return false;
        return isVerifiedStopCoverage(ao, targetRound, previousRound.stopLossPrice);
      };
      const openAlgos = await adapter.queryOpenAlgoOrders(instrument);
      const preQueryRound = this.ledger.getRound(round.roundId) ?? round;
      let matchedPrevStopIdentity: VenueOrderSnapshot | null =
        openAlgos.find((ao) => matchesKnownPrevId(ao)) ?? null;
      let verifiedPrevStop: VenueOrderSnapshot | null =
        openAlgos.find((ao) => isVerifiedPrevStop(ao, preQueryRound)) ?? null;
      if (!verifiedPrevStop && (prevStopCid || prevVenueStopId)) {
        const prevSnap = await adapter.queryOrder({
          instrument,
          clientOrderId: prevStopCid ?? "",
          ...(prevVenueStopId ? { algoOrderId: prevVenueStopId } : {}),
          isAlgo: true,
        });
        if (prevSnap && matchesKnownPrevId(prevSnap)) {
          matchedPrevStopIdentity = matchedPrevStopIdentity ?? prevSnap;
          if (isVerifiedPrevStop(prevSnap, preQueryRound)) {
            verifiedPrevStop = prevSnap;
          }
        }
      }

      let orphanToReport:
        | { readonly round: PositionRound; readonly snap: VenueOrderSnapshot }
        | undefined;
      let rejectedBoundStopToEmit: ExecutionOrder | undefined;
      let restoredToEmit: PositionRound | undefined;
      let unprotectedToNotify:
        | {
            readonly round: PositionRound;
            readonly anomalyMessage: string;
            readonly latchReason: string;
          }
        | undefined;

      this.ledger.runInTransaction(() => {
        if (!isIntentStillOpen()) {
          return;
        }
        const latestRound = this.ledger.getRound(round.roundId);
        if (!latestRound) {
          return;
        }
        rejectedBoundStopToEmit = rejectAbsentBoundStopInTx();
        if (isClosedOrZeroQty(latestRound)) {
          const orphanSnap =
            boundSnap?.status === "OPEN"
              ? boundSnap
              : verifiedPrevStop?.status === "OPEN"
                ? verifiedPrevStop
                : undefined;
          if (orphanSnap) {
            orphanToReport = { round: latestRound, snap: orphanSnap };
          }
          this.desiredStopPriceByRoundId.delete(latestRound.roundId);
          this.finalizeInterventionOutcome({
            subAccountId: subAccount.subAccountId,
            phase: "REJECTED",
            previousRound,
            action: intent.action,
            tsUtc: checkedTs,
            receipt: baseReceipt(
              "REJECTED",
              "Reconciled: round already closed before stop confirmation",
              rejectedBoundStopToEmit ?? existingStopOrder,
              latestRound,
            ),
          });
          return;
        }
        const stillVerifiedPrev =
          verifiedPrevStop !== null && isVerifiedPrevStop(verifiedPrevStop, latestRound);
        if (stillVerifiedPrev && verifiedPrevStop) {
          this.desiredStopPriceByRoundId.delete(latestRound.roundId);
          const restoredRound = buildRestore();
          if (isClosedOrZeroQty(restoredRound)) {
            this.finalizeInterventionOutcome({
              subAccountId: subAccount.subAccountId,
              phase: "REJECTED",
              previousRound,
              action: intent.action,
              tsUtc: checkedTs,
              receipt: baseReceipt(
                "REJECTED",
                "Reconciled: round already closed before stop confirmation",
                rejectedBoundStopToEmit ?? existingStopOrder,
                restoredRound,
              ),
            });
            return;
          }
          const protectedRestored: PositionRound = {
            ...restoredRound,
            status:
              restoredRound.status === "EXITING"
                ? "EXITING"
                : this.resolveProtectedStatus(restoredRound.roundId),
            venueStopOrderId:
              verifiedPrevStop.algoOrderId ??
              verifiedPrevStop.exchangeOrderId ??
              verifiedPrevStop.clientOrderId,
            ledgerSeq: this.ledger.getCurrentSeq(),
          };
          this.ledger.saveRound(protectedRestored, checkedTs);
          restoredToEmit = protectedRestored;
          this.finalizeInterventionOutcome({
            subAccountId: subAccount.subAccountId,
            phase: "REJECTED",
            previousRound,
            action: intent.action,
            tsUtc: checkedTs,
            receipt: baseReceipt(
              "REJECTED",
              targetStopCid
                ? `Reconciled: replacement stop ${targetStopCid} absent/rejected; previous stop remains active`
                : "Reconciled: unbound stop intent never bound a replacement stop; previous stop remains active",
              rejectedBoundStopToEmit ?? existingStopOrder,
              protectedRestored,
            ),
          });
          return;
        }
        this.desiredStopPriceByRoundId.delete(latestRound.roundId);
        const { venueStopOrderId: _removedStopId, ...roundWithoutStop } = latestRound;
        const unprotected: PositionRound = {
          ...roundWithoutStop,
          status: this.resolveUnprotectedStatus(latestRound.roundId),
          ledgerSeq: this.ledger.getCurrentSeq(),
        };
        this.ledger.saveRound(unprotected, checkedTs);
        const deviationDetail = matchedPrevStopIdentity
          ? ` (previous stop ${matchedPrevStopIdentity.algoOrderId ?? matchedPrevStopIdentity.clientOrderId} failed coverage/price check: expected stopPrice=${previousRound.stopLossPrice}, actual=${matchedPrevStopIdentity.stopPrice ?? "<missing>"}, qty=${matchedPrevStopIdentity.qty}, type=${matchedPrevStopIdentity.type}, reduceOnly=${String(matchedPrevStopIdentity.reduceOnly)})`
          : "";
        unprotectedToNotify = {
          round: unprotected,
          anomalyMessage: `Reconciliation found no verified active protective stop for ${latestRound.instrumentId} (${latestRound.roundId})${deviationDetail}; triggering LATCHED_STOP`,
          latchReason: `Missing or deviated protective stop while reconciling intervention ${intent.commandId}${deviationDetail}`,
        };
        this.finalizeInterventionOutcome({
          subAccountId: subAccount.subAccountId,
          phase: "REJECTED",
          previousRound,
          action: intent.action,
          tsUtc: checkedTs,
          receipt: baseReceipt(
            "REJECTED",
            matchedPrevStopIdentity
              ? `Reconciled: previous stop deviated from expected protection${deviationDetail}; position unprotected and LATCHED_STOP triggered`
              : "Reconciled: no active stop on venue; position unprotected and LATCHED_STOP triggered",
            rejectedBoundStopToEmit ?? existingStopOrder,
            unprotected,
          ),
        });
      });

      if (rejectedBoundStopToEmit) {
        this.eventStream.emit({
          type: "execution.order_updated",
          tsUtc: checkedTs,
          order: rejectedBoundStopToEmit,
        });
      }

      if (orphanToReport) {
        reportOrphanStopOnClosedRound(orphanToReport.round, orphanToReport.snap);
      }
      if (restoredToEmit) {
        this.eventStream.emit({
          type: "execution.round_updated",
          tsUtc: checkedTs,
          round: restoredToEmit,
        });
      }
      if (unprotectedToNotify) {
        this.eventStream.emit({
          type: "execution.round_updated",
          tsUtc: checkedTs,
          round: unprotectedToNotify.round,
        });
        this.healthReporter.reportAnomaly({
          code: "UNPROTECTED_POSITION_STOP_MISSING",
          category: "gateway",
          severity: "critical",
          sourceLayer: "core",
          venue: subAccount.venue,
          instrumentId: unprotectedToNotify.round.instrumentId,
          message: unprotectedToNotify.anomalyMessage,
          ts: checkedTs,
        });
        this.transitionMode("LATCHED_STOP", "reconciler", unprotectedToNotify.latchReason);
      }
    }
  }

  async reconcileWithVenue(
    subAccountId = "paper-default",
    trigger: ReconciliationReport["trigger"] = "manual",
  ): Promise<ReconciliationReport> {
    return this.enqueue(async () => {
      await this.sweepExpiredPendingReservesInternal(this.now());
      if (this.reconcileHandler) {
        return this.reconcileHandler(subAccountId, trigger);
      }
      const sub = this.ledger.getSubAccount(subAccountId);
      if (sub && sub.mode === "live") {
        try {
          const adapter = this.getReadOnlyVenueAdapter(sub);
          await this.reconcilePendingInterventionIntents(sub, adapter, this.now());
          const report = await this.reconciliationEngine.reconcile({
            subAccount: sub,
            adapter,
            trigger,
            currentMode: this.currentMode,
          });
          for (const d of report.discrepancies) {
            if (d.kind === "MISSING_PROTECTIVE_STOP" && d.roundId) {
              const r = this.ledger.getRound(d.roundId);
              if (
                r &&
                (r.status === "ACTIVE_PROTECTED" || r.status === "PARTIALLY_FILLED_PROTECTED") &&
                dec(r.currentQty).gt("0")
              ) {
                this.markRoundUnprotectedAndLatch({
                  round: r,
                  subAccount: sub,
                  tsUtc: report.checkedTs,
                  source: "reconciler",
                  anomalyMessage: d.message,
                  latchReason: d.message,
                });
              }
            }
          }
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
      if (sub) {
        await this.reconcilePendingInterventionIntents(
          sub,
          this.getReadOnlyVenueAdapter(sub),
          this.now(),
        );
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
    });
  }

  getLatestIndependentQuote(instrumentId: string): IndependentMarketQuote | undefined {
    const mark = this.latestMarkQuoteByInstrument.get(instrumentId);
    const bar = this.latestBarQuoteByInstrument.get(instrumentId);
    if (mark && bar) {
      if (bar.tsAvailable - mark.tsAvailable > MARK_PRICE_MAX_STALE_MS) {
        return bar;
      }
      return mark;
    }
    return mark ?? bar;
  }

  getLatestMarketPrice(instrumentId: string): DecimalStr | undefined {
    return this.getLatestIndependentQuote(instrumentId)?.price;
  }

  async getLedgerSeq(): Promise<number> {
    return this.ledger.getCurrentSeq();
  }

  async listSubAccounts(): Promise<readonly SubAccountConfig[]> {
    return this.ledger.listSubAccounts();
  }

  async upsertSubAccount(config: SubAccountConfig): Promise<SubAccountConfig> {
    const existing = this.ledger.getSubAccount(config.subAccountId);
    if (!this.allowLiveTrading && config.mode === "live") {
      if (!existing || config.active || existing.mode !== "live") {
        throw new Error(
          `LIVE_TRADING_DISABLED: creating or activating live sub-account '${config.subAccountId}' is disabled when allowLiveTrading is false`,
        );
      }
    }
    return existing ? this.ledger.upsertSubAccount(config) : this.ledger.ensureSubAccount(config);
  }

  upsertScriptAuthorization(auth: ScriptLiveAuthorization): ScriptLiveAuthorization {
    return this.ledger.upsertScriptAuthorization(auth);
  }

  async getAccountSummary(subAccountId = "paper-default"): Promise<SubAccountSummary | null> {
    if (!this.ledger.getSubAccount(subAccountId)) return null;
    const nowTs = this.now();
    await this.sweepExpiredPendingReserves(nowTs);
    const config = this.ledger.getSubAccount(subAccountId);
    if (!config) return null;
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
    const { unrealized, notional } = this.computeActiveRoundsUnrealizedAndNotional(activeRounds);
    const equity = dec(snap.balances.ASSET_AVAILABLE)
      .plus(dec(snap.balances.ASSET_PENDING_RESERVE))
      .plus(dec(snap.balances.ASSET_MARGIN_LOCKED))
      .plus(unrealized);
    let openRiskR = dec("0");
    const oneR = equity.gt("0")
      ? equity.times(dec(config.defaultRUnitPct).dividedBy(dec("100")))
      : dec("0");
    for (const r of activeRounds) {
      const q = dec(r.currentQty);
      if (q.gt("0")) {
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
    const stats = this.ledger.getSubAccountRiskStats(subAccountId, nowTs);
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
