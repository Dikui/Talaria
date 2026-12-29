import { z } from "zod";
import {
  DecimalStrSchema,
  MarginModeSchema,
  PositionModeSchema,
} from "./market.js";
import { OutputSourceSchema } from "./output-source.js";

export const TRADE_DIRECTIONS = ["long", "short"] as const;
export const TradeDirectionSchema = z.enum(TRADE_DIRECTIONS);
export type TradeDirection = z.infer<typeof TradeDirectionSchema>;

export const EXECUTION_ACCOUNT_MODES = ["backtest", "paper", "live"] as const;
export const ExecutionAccountModeSchema = z.enum(EXECUTION_ACCOUNT_MODES);
export type ExecutionAccountMode = z.infer<typeof ExecutionAccountModeSchema>;

export const ORDER_SIDES = ["BUY", "SELL"] as const;
export const OrderSideSchema = z.enum(ORDER_SIDES);
export type OrderSide = z.infer<typeof OrderSideSchema>;

export const ENTRY_ORDER_TYPES = ["MARKET", "LIMIT", "POST_ONLY", "STOP_MARKET"] as const;
export const EntryOrderTypeSchema = z.enum(ENTRY_ORDER_TYPES);
export type EntryOrderType = z.infer<typeof EntryOrderTypeSchema>;

export const ORDER_TYPES = [
  "MARKET",
  "LIMIT",
  "POST_ONLY",
  "STOP_MARKET",
  "TAKE_PROFIT_MARKET",
] as const;
export const OrderTypeSchema = z.enum(ORDER_TYPES);
export type OrderType = z.infer<typeof OrderTypeSchema>;

export const ORDER_PURPOSES = [
  "ENTRY",
  "ADD_ON",
  "HARD_STOP",
  "TAKE_PROFIT",
  "TRAILING_STOP",
  "TIME_STOP",
  "INTERVENTION_REDUCE",
  "INTERVENTION_CLOSE",
  "LIQUIDATION",
] as const;
export const OrderPurposeSchema = z.enum(ORDER_PURPOSES);
export type OrderPurpose = z.infer<typeof OrderPurposeSchema>;

export const EXECUTION_ORDER_STATUSES = [
  "PENDING_SUBMIT",
  "OPEN",
  "PARTIALLY_FILLED",
  "FILLED",
  "CANCELLED",
  "REJECTED",
  "EXPIRED",
  "UNKNOWN",
] as const;
export const ExecutionOrderStatusSchema = z.enum(EXECUTION_ORDER_STATUSES);
export type ExecutionOrderStatus = z.infer<typeof ExecutionOrderStatusSchema>;

export const POSITION_ROUND_STATUSES = [
  "PENDING_ENTRY",
  "PARTIALLY_FILLED_PROTECTED",
  "PARTIALLY_FILLED_UNPROTECTED",
  "ACTIVE_PROTECTED",
  "ACTIVE_UNPROTECTED",
  "EXITING",
  "CLOSED",
  "CANCELLED",
  "LIQUIDATED",
] as const;
export const PositionRoundStatusSchema = z.enum(POSITION_ROUND_STATUSES);
export type PositionRoundStatus = z.infer<typeof PositionRoundStatusSchema>;

export const SIZING_MODES = ["r_unit", "fixed_notional", "fixed_qty"] as const;
export const SizingModeSchema = z.enum(SIZING_MODES);
export type SizingMode = z.infer<typeof SizingModeSchema>;

export const LEDGER_ACCOUNT_CODES = [
  "EQUITY_CAPITAL",
  "ASSET_AVAILABLE",
  "ASSET_PENDING_RESERVE",
  "ASSET_MARGIN_LOCKED",
  "PNL_REALIZED",
  "EXPENSE_TRADING_FEE",
  "REBATE_TRADING_FEE",
  "INCOME_FUNDING",
  "EXPENSE_FUNDING",
  "EXPENSE_LIQUIDATION_PENALTY",
] as const;
export const LedgerAccountCodeSchema = z.enum(LEDGER_ACCOUNT_CODES);
export type LedgerAccountCode = z.infer<typeof LedgerAccountCodeSchema>;

export const LEDGER_TRANSFER_STATUSES = ["pending", "posted", "void", "expired"] as const;
export const LedgerTransferStatusSchema = z.enum(LEDGER_TRANSFER_STATUSES);
export type LedgerTransferStatus = z.infer<typeof LedgerTransferStatusSchema>;

export const RISK_DECISION_STATUSES = ["ALLOW", "RESIZE", "DENY"] as const;
export const RiskDecisionStatusSchema = z.enum(RISK_DECISION_STATUSES);
export type RiskDecisionStatus = z.infer<typeof RISK_DECISION_STATUSES>;

export const INTERVENTION_KINDS = [
  "TIGHTEN_STOP",
  "MOVE_TO_BREAKEVEN",
  "CANCEL_ENTRY",
  "REDUCE_RATIO",
  "CLOSE_ALL",
  "WIDEN_STOP",
  "UPDATE_TAKE_PROFIT",
] as const;
export const InterventionKindSchema = z.enum(INTERVENTION_KINDS);
export type InterventionKind = z.infer<typeof InterventionKindSchema>;

export const AGENT_AUTONOMY_MODES = ["DRAFT_ONLY", "PAPER_AUTONOMOUS"] as const;
export const AgentAutonomyModeSchema = z.enum(AGENT_AUTONOMY_MODES);
export type AgentAutonomyMode = z.infer<typeof AgentAutonomyModeSchema>;

export const AUTONOMOUS_INTERVENTION_KINDS = [
  "TIGHTEN_STOP",
  "MOVE_TO_BREAKEVEN",
  "CANCEL_ENTRY",
  "REDUCE_RATIO",
  "CLOSE_ALL",
] as const;
export const AutonomousInterventionKindSchema = z.enum(AUTONOMOUS_INTERVENTION_KINDS);
export type AutonomousInterventionKind = z.infer<typeof AutonomousInterventionKindSchema>;

export const INTERVENTION_RECEIPT_STATUSES = [
  "APPLIED",
  "NOOP",
  "COMMAND_STALE",
  "REJECTED",
] as const;
export const InterventionReceiptStatusSchema = z.enum(INTERVENTION_RECEIPT_STATUSES);
export type InterventionReceiptStatus = z.infer<typeof InterventionReceiptStatusSchema>;

export const TRADE_JOURNAL_COMPLIANCE_STATUSES = [
  "COMPLIANT",
  "VIOLATION_WIDENED_STOP",
  "VIOLATION_PREMATURE_EXIT",
  "VIOLATION_OVER_RISK",
  "VIOLATION_MANUAL_OVERRIDE",
] as const;
export const TradeJournalComplianceStatusSchema = z.enum(TRADE_JOURNAL_COMPLIANCE_STATUSES);
export type TradeJournalComplianceStatus = z.infer<typeof TradeJournalComplianceStatusSchema>;

export const TakeProfitTargetSchema = z.object({
  price: DecimalStrSchema,
  ratioPct: DecimalStrSchema,
  label: z.string().min(1).optional(),
});
export type TakeProfitTarget = z.infer<typeof TakeProfitTargetSchema>;

export const TrailingStopConfigSchema = z.object({
  enabled: z.boolean(),
  activationR: DecimalStrSchema.optional(),
  callbackPct: DecimalStrSchema.optional(),
  stepPct: DecimalStrSchema.optional(),
});
export type TrailingStopConfig = z.infer<typeof TrailingStopConfigSchema>;

export const TradePlanPayloadSchema = z.object({
  subAccountId: z.string().min(1).optional(),
  instrumentId: z.string().min(1),
  direction: TradeDirectionSchema,
  entryType: EntryOrderTypeSchema,
  entryPrice: DecimalStrSchema.optional(),
  entryBandLow: DecimalStrSchema.optional(),
  entryBandHigh: DecimalStrSchema.optional(),
  stopLossPrice: DecimalStrSchema,
  takeProfitTargets: z.array(TakeProfitTargetSchema).optional(),
  trailingStop: TrailingStopConfigSchema.optional(),
  maxHoldingMs: z.number().int().positive().optional(),
  sizingMode: SizingModeSchema,
  rUnitPct: DecimalStrSchema.optional(),
  fixedNotional: DecimalStrSchema.optional(),
  fixedQty: DecimalStrSchema.optional(),
  leverage: z.number().int().positive().optional(),
  marginMode: MarginModeSchema.optional(),
  probeRatio: DecimalStrSchema.optional(),
  isAddOn: z.boolean().optional(),
  targetRoundId: z.string().min(1).optional(),
  validUntilTs: z.number().int().positive(),
  maxPriceDriftBps: z.number().int().positive().optional(),
  volatilityPercentile: DecimalStrSchema.optional(),
  correlationCluster: z.string().min(1).optional(),
  strategyId: z.string().min(1).optional(),
  strategyVersionHash: z.string().min(1).optional(),
  source: OutputSourceSchema.optional(),
  originDraftId: z.string().min(1).optional(),
  draftId: z.string().min(1).optional(),
  snapshotId: z.string().min(1).optional(),
  note: z.string().optional(),
});
export type TradePlanPayload = z.infer<typeof TradePlanPayloadSchema>;

export const SizingPreviewRequestSchema = z.object({
  /** Request the same full risk checks as approval, without reserving funds. */
  plan: TradePlanPayloadSchema.optional(),
  subAccountId: z.string().min(1).optional(),
  instrumentId: z.string().min(1),
  direction: TradeDirectionSchema,
  entryPrice: DecimalStrSchema,
  stopLossPrice: DecimalStrSchema,
  takeProfitPrice: DecimalStrSchema.optional(),
  sizingMode: SizingModeSchema,
  rUnitPct: DecimalStrSchema.optional(),
  fixedNotional: DecimalStrSchema.optional(),
  fixedQty: DecimalStrSchema.optional(),
  leverage: z.number().int().positive().optional(),
  marginMode: MarginModeSchema.optional(),
  probeRatio: DecimalStrSchema.optional(),
  volatilityPercentile: DecimalStrSchema.optional(),
  makerEntry: z.boolean().optional(),
  slippageBps: DecimalStrSchema.optional(),
});
export type SizingPreviewRequest = z.infer<typeof SizingPreviewRequestSchema>;

export const SizingDecisionSchema = z.object({
  riskPct: DecimalStrSchema.optional(),
  denial: z.string().optional(),
  denialCode: z.string().optional(),
  instrumentId: z.string().min(1),
  direction: TradeDirectionSchema,
  sizingMode: SizingModeSchema,
  entryPrice: DecimalStrSchema,
  stopLossPrice: DecimalStrSchema,
  qty: DecimalStrSchema,
  notional: DecimalStrSchema,
  initialMargin: DecimalStrSchema,
  feeReserve: DecimalStrSchema,
  slippageBuffer: DecimalStrSchema,
  riskAmount: DecimalStrSchema,
  rUnitPctEffective: DecimalStrSchema,
  volatilityDownshiftFactor: DecimalStrSchema,
  probeRatioApplied: DecimalStrSchema,
  /** This position's notional / account equity (its contribution to composite leverage). */
  estimatedLeverage: DecimalStrSchema,
  /** Order (margin) leverage actually applied; only decides locked isolated margin. */
  appliedLeverage: z.number().int().positive(),
  /** "auto" when the request omitted leverage and it was derived from the stop distance. */
  leverageMode: z.enum(["auto", "manual"]),
  estimatedLiquidationPrice: DecimalStrSchema,
  liquidationSafetyDistancePct: DecimalStrSchema,
  grossRR: DecimalStrSchema.optional(),
  netRR: DecimalStrSchema.optional(),
  clampedByLeverageRedline: z.boolean(),
});
export type SizingDecision = z.infer<typeof SizingDecisionSchema>;

export const RiskCheckStepResultSchema = z.object({
  step: z.number().int().positive(),
  name: z.string().min(1),
  passed: z.boolean(),
  code: z.string().min(1).optional(),
  message: z.string().min(1),
});
export type RiskCheckStepResult = z.infer<typeof RiskCheckStepResultSchema>;

export const ExitBarrierSpecSchema = z.object({
  stopLossPrice: DecimalStrSchema,
  stopOrderType: z.literal("STOP_MARKET"),
  takeProfitTargets: z.array(TakeProfitTargetSchema),
  trailingStop: TrailingStopConfigSchema.optional(),
  maxHoldingMs: z.number().int().positive().optional(),
});
export type ExitBarrierSpec = z.infer<typeof ExitBarrierSpecSchema>;

export const ApprovedExecutionPlanSchema = z.object({
  planId: z.string().min(1),
  roundId: z.string().min(1),
  subAccountId: z.string().min(1),
  instrumentId: z.string().min(1),
  direction: TradeDirectionSchema,
  entryType: EntryOrderTypeSchema,
  entryPrice: DecimalStrSchema,
  entryBandLow: DecimalStrSchema.optional(),
  entryBandHigh: DecimalStrSchema.optional(),
  stopLossPrice: DecimalStrSchema,
  qty: DecimalStrSchema,
  notional: DecimalStrSchema,
  initialMargin: DecimalStrSchema,
  feeReserve: DecimalStrSchema,
  riskAmount: DecimalStrSchema,
  leverage: z.number().int().positive(),
  marginMode: MarginModeSchema,
  source: OutputSourceSchema,
  principal: z.enum(["HUMAN", "EXTERNAL_AGENT", "RESEARCH_SCRIPT"]),
  snapshotId: z.string().min(1).optional(),
  originDraftId: z.string().min(1).optional(),
  draftId: z.string().min(1).optional(),
  strategyId: z.string().min(1).optional(),
  strategyVersionHash: z.string().min(1).optional(),
  isAddOn: z.boolean(),
  probeRatio: DecimalStrSchema.optional(),
  exitBarriers: ExitBarrierSpecSchema,
  pendingTransferId: z.string().min(1),
  ledgerSeq: z.number().int().nonnegative(),
  tsDecision: z.number().int().nonnegative(),
  expiresAtTs: z.number().int().positive(),
});
export type ApprovedExecutionPlan = z.infer<typeof ApprovedExecutionPlanSchema>;

export const RiskVerdictSchema = z.object({
  status: RiskDecisionStatusSchema,
  code: z.string().min(1).optional(),
  reason: z.string().min(1),
  steps: z.array(RiskCheckStepResultSchema),
  sizing: SizingDecisionSchema.optional(),
  requestedQty: DecimalStrSchema.optional(),
  approvedQty: DecimalStrSchema.optional(),
  approvedPlan: ApprovedExecutionPlanSchema.optional(),
});
export type RiskVerdict = z.infer<typeof RiskVerdictSchema>;

export const SubAccountConfigSchema = z
  .object({
    subAccountId: z.string().min(1),
    displayName: z.string().min(1),
    mode: ExecutionAccountModeSchema,
    venue: z.string().min(1),
    marginMode: MarginModeSchema,
    positionMode: PositionModeSchema,
    initialBalance: DecimalStrSchema,
    quoteAsset: z.string().min(1),
    maxLeverage: z.number().int().positive(),
    maxCompositeLeverage: DecimalStrSchema,
    defaultRUnitPct: DecimalStrSchema,
    maxSingleRPct: DecimalStrSchema,
    maxOpenRiskR: DecimalStrSchema,
    maxClusterRiskR: DecimalStrSchema,
    minNetRR: DecimalStrSchema,
    liqSafetyBufferPct: DecimalStrSchema,
    dailyLossLimitPct: DecimalStrSchema,
    peakDrawdownSoftPct: DecimalStrSchema,
    peakDrawdownHardPct: DecimalStrSchema,
    maxConsecutiveLosses: z.number().int().positive(),
    highVolPercentileThreshold: DecimalStrSchema,
    highVolRiskScale: DecimalStrSchema,
    minProfitRForBreakeven: DecimalStrSchema,
    agentAutonomyMode: AgentAutonomyModeSchema.optional(),
    maxDailyAutonomousTrades: z.number().int().positive().optional(),
    maxHourlyAutonomousTrades: z.number().int().positive().optional(),
    autonomousAllowedInstruments: z.array(z.string().min(1)).optional(),
    active: z.boolean(),
    createdTs: z.number().int().nonnegative(),
    updatedTs: z.number().int().nonnegative(),
  })
  .superRefine((data, ctx) => {
    if (data.agentAutonomyMode === "PAPER_AUTONOMOUS" && data.mode !== "paper") {
      ctx.addIssue({
        code: "custom",
        path: ["agentAutonomyMode"],
        message:
          "agentAutonomyMode='PAPER_AUTONOMOUS' is strictly forbidden unless sub-account mode is 'paper' (ADR-0012)",
      });
    }
  });
export type SubAccountConfig = z.infer<typeof SubAccountConfigSchema>;

export function resolveSubAccountAutonomyMode(
  config: Pick<SubAccountConfig, "mode" | "agentAutonomyMode">,
): AgentAutonomyMode {
  return config.mode === "paper" && config.agentAutonomyMode === "PAPER_AUTONOMOUS"
    ? "PAPER_AUTONOMOUS"
    : "DRAFT_ONLY";
}

export const ScriptLiveAuthorizationSchema = z.object({
  authId: z.string().min(1),
  subAccountId: z.string().min(1),
  strategyId: z.string().min(1),
  strategyVersionHash: z.string().min(1),
  maxSingleRPct: DecimalStrSchema,
  maxNotional: DecimalStrSchema,
  maxDailyTrades: z.number().int().positive(),
  enabled: z.boolean(),
  authorizedBy: z.string().min(1),
  authorizedTs: z.number().int().nonnegative(),
});
export type ScriptLiveAuthorization = z.infer<typeof ScriptLiveAuthorizationSchema>;

export const SubAccountSummarySchema = z.object({
  config: SubAccountConfigSchema,
  balances: z.record(LedgerAccountCodeSchema, DecimalStrSchema),
  equity: DecimalStrSchema,
  unrealizedPnl: DecimalStrSchema,
  compositeLeverage: DecimalStrSchema,
  openRiskR: DecimalStrSchema,
  dailyPnl: DecimalStrSchema,
  peakEquity: DecimalStrSchema,
  drawdownPct: DecimalStrSchema,
  consecutiveLosses: z.number().int().nonnegative(),
  activeRoundCount: z.number().int().nonnegative(),
  ledgerSeq: z.number().int().nonnegative(),
});
export type SubAccountSummary = z.infer<typeof SubAccountSummarySchema>;

export const ExecutionOrderSchema = z.object({
  originDraftId: z.string().optional(),
  orderId: z.string().min(1),
  clientOrderId: z.string().min(1),
  exchangeOrderId: z.string().min(1).optional(),
  algoOrderId: z.string().min(1).optional(),
  subAccountId: z.string().min(1),
  roundId: z.string().min(1),
  planId: z.string().min(1).optional(),
  instrumentId: z.string().min(1),
  side: OrderSideSchema,
  type: OrderTypeSchema,
  purpose: OrderPurposeSchema,
  status: ExecutionOrderStatusSchema,
  price: DecimalStrSchema.optional(),
  stopPrice: DecimalStrSchema.optional(),
  requestedQty: DecimalStrSchema,
  filledQty: DecimalStrSchema,
  avgFillPrice: DecimalStrSchema.optional(),
  fee: DecimalStrSchema,
  feeAsset: z.string().min(1),
  reduceOnly: z.boolean(),
  postOnly: z.boolean(),
  createdTs: z.number().int().nonnegative(),
  updatedTs: z.number().int().nonnegative(),
  rawVenueStatus: z.string().optional(),
});
export type ExecutionOrder = z.infer<typeof ExecutionOrderSchema>;

export const ExecutionFillSchema = z.object({
  fillId: z.string().min(1),
  orderId: z.string().min(1),
  clientOrderId: z.string().min(1),
  exchangeTradeId: z.string().min(1).optional(),
  subAccountId: z.string().min(1),
  roundId: z.string().min(1),
  instrumentId: z.string().min(1),
  side: OrderSideSchema,
  price: DecimalStrSchema,
  qty: DecimalStrSchema,
  quoteQty: DecimalStrSchema,
  fee: DecimalStrSchema,
  feeAsset: z.string().min(1),
  isMaker: z.boolean(),
  realizedPnl: DecimalStrSchema,
  tsUtc: z.number().int().nonnegative(),
});
export type ExecutionFill = z.infer<typeof ExecutionFillSchema>;

export const PositionRoundSchema = z.object({
  editedAddOnDraftIds: z.array(z.string()).optional(),
  roundId: z.string().min(1),
  subAccountId: z.string().min(1),
  instrumentId: z.string().min(1),
  direction: TradeDirectionSchema,
  mode: ExecutionAccountModeSchema,
  marginMode: MarginModeSchema,
  status: PositionRoundStatusSchema,
  source: OutputSourceSchema,
  originDraftId: z.string().min(1).optional(),
  draftId: z.string().min(1).optional(),
  snapshotId: z.string().min(1).optional(),
  strategyId: z.string().min(1).optional(),
  entryAvgPrice: DecimalStrSchema,
  plannedEntryPrice: DecimalStrSchema,
  currentQty: DecimalStrSchema,
  peakQty: DecimalStrSchema,
  lastEntrySliceQty: DecimalStrSchema,
  addOnCount: z.number().int().nonnegative(),
  hasAddOnFill: z.boolean().optional(),
  stopLossPrice: DecimalStrSchema,
  initialStopLossPrice: DecimalStrSchema,
  initialTakeProfitTargets: z.array(TakeProfitTargetSchema).optional(),
  takeProfitTargets: z.array(TakeProfitTargetSchema),
  trailingStop: TrailingStopConfigSchema.optional(),
  trailingAnchorPrice: DecimalStrSchema.optional(),
  maxHoldingMs: z.number().int().positive().optional(),
  openedTs: z.number().int().nonnegative(),
  firstFillTs: z.number().int().nonnegative().optional(),
  closedTs: z.number().int().nonnegative().optional(),
  leverage: z.number().int().positive(),
  lockedMargin: DecimalStrSchema,
  plannedRiskAmount: DecimalStrSchema,
  initialRiskAmount: DecimalStrSchema,
  realizedPnl: DecimalStrSchema,
  unrealizedPnl: DecimalStrSchema,
  totalFees: DecimalStrSchema,
  netFunding: DecimalStrSchema,
  liquidationPenalty: DecimalStrSchema,
  slippageCost: DecimalStrSchema,
  latencyDriftCost: DecimalStrSchema,
  venueStopOrderId: z.string().min(1).optional(),
  interventionCount: z.number().int().nonnegative(),
  complianceStatus: TradeJournalComplianceStatusSchema,
  ledgerSeq: z.number().int().nonnegative(),
});
export type PositionRound = z.infer<typeof PositionRoundSchema>;

export const LedgerEntryLineSchema = z.object({
  entryId: z.string().min(1),
  transferId: z.string().min(1),
  subAccountId: z.string().min(1),
  venue: z.string().min(1),
  asset: z.string().min(1),
  accountCode: LedgerAccountCodeSchema,
  amount: DecimalStrSchema,
  tsUtc: z.number().int().nonnegative(),
});
export type LedgerEntryLine = z.infer<typeof LedgerEntryLineSchema>;

export const LedgerTransferSchema = z.object({
  transferId: z.string().min(1),
  subAccountId: z.string().min(1),
  venue: z.string().min(1),
  asset: z.string().min(1),
  status: LedgerTransferStatusSchema,
  purpose: z.string().min(1),
  roundId: z.string().min(1).optional(),
  orderId: z.string().min(1).optional(),
  amount: DecimalStrSchema,
  postedAmount: DecimalStrSchema.optional(),
  expiresAtTs: z.number().int().nonnegative().optional(),
  createdTs: z.number().int().nonnegative(),
  resolvedTs: z.number().int().nonnegative().optional(),
  seq: z.number().int().nonnegative(),
  entries: z.array(LedgerEntryLineSchema),
});
export type LedgerTransfer = z.infer<typeof LedgerTransferSchema>;

export const LedgerPostingSchema = LedgerTransferSchema;
export type LedgerPosting = LedgerTransfer;

export const LedgerBalanceSnapshotSchema = z.object({
  subAccountId: z.string().min(1),
  venue: z.string().min(1),
  asset: z.string().min(1),
  balances: z.record(LedgerAccountCodeSchema, DecimalStrSchema),
  ledgerSeq: z.number().int().nonnegative(),
  tsUtc: z.number().int().nonnegative(),
});
export type LedgerBalanceSnapshot = z.infer<typeof LedgerBalanceSnapshotSchema>;

export const ExecutionInterventionSchema = z.object({
  commandId: z.string().min(1),
  subAccountId: z.string().min(1),
  roundId: z.string().min(1),
  kind: InterventionKindSchema,
  basedOnLedgerSeq: z.number().int().nonnegative(),
  newStopLossPrice: DecimalStrSchema.optional(),
  reduceRatioPct: DecimalStrSchema.optional(),
  takeProfitTargets: z.array(TakeProfitTargetSchema).optional(),
  humanConfirmedRiskIncrease: z.boolean().optional(),
  reason: z.string().min(1).optional(),
  actorId: z.string().min(1),
  tsUtc: z.number().int().nonnegative(),
});
export type ExecutionIntervention = z.infer<typeof ExecutionInterventionSchema>;

export const ExecutionInterventionReceiptSchema = z.object({
  commandId: z.string().min(1),
  roundId: z.string().min(1),
  kind: InterventionKindSchema,
  status: InterventionReceiptStatusSchema,
  message: z.string().min(1),
  ledgerSeq: z.number().int().nonnegative(),
  round: PositionRoundSchema.optional(),
  order: ExecutionOrderSchema.optional(),
});
export type ExecutionInterventionReceipt = z.infer<typeof ExecutionInterventionReceiptSchema>;

export const OUTBOX_STATUSES = [
  "PENDING_DISPATCH",
  "DISPATCHED",
  "UNKNOWN",
  "CONFIRMED",
  "FAILED",
  "VOIDED",
] as const;
export const OutboxStatusSchema = z.enum(OUTBOX_STATUSES);
export type OutboxStatus = z.infer<typeof OutboxStatusSchema>;

export const OutboxRecordSchema = z.object({
  clientOrderId: z.string().min(1),
  subAccountId: z.string().min(1),
  venue: z.string().min(1),
  instrumentId: z.string().min(1),
  roundId: z.string().min(1),
  purpose: OrderPurposeSchema,
  requestPayloadJson: z.string().min(2),
  status: OutboxStatusSchema,
  attempts: z.number().int().nonnegative(),
  lastError: z.string().optional(),
  exchangeOrderId: z.string().optional(),
  algoOrderId: z.string().optional(),
  createdTs: z.number().int().nonnegative(),
  updatedTs: z.number().int().nonnegative(),
});
export type OutboxRecord = z.infer<typeof OutboxRecordSchema>;

export const ReconciliationDiscrepancySchema = z.object({
  kind: z.enum([
    "UNKNOWN_VENUE_POSITION",
    "POSITION_QTY_MISMATCH",
    "POSITION_SIDE_MISMATCH",
    "MISSING_PROTECTIVE_STOP",
    "STALE_LOCAL_PENDING_ORDER",
    "ORPHAN_VENUE_ORDER",
    "UNKNOWN_OUTBOX_RESOLVED",
    "BALANCE_DRIFT",
    "VENUE_UNAVAILABLE",
  ]),
  severity: z.enum(["info", "warn", "critical"]),
  instrumentId: z.string().optional(),
  roundId: z.string().optional(),
  clientOrderId: z.string().optional(),
  message: z.string().min(1),
  actionTaken: z.string().min(1),
});
export type ReconciliationDiscrepancy = z.infer<typeof ReconciliationDiscrepancySchema>;

export const ReconciliationReportSchema = z.object({
  reportId: z.string().min(1),
  subAccountId: z.string().min(1),
  venue: z.string().min(1),
  trigger: z.enum(["startup", "periodic", "reconnect", "manual"]),
  status: z.enum(["MATCHED", "REPAIRED", "DISCREPANCY_LATCHED", "FAILED_CLOSED"]),
  checkedTs: z.number().int().nonnegative(),
  venuePositionCount: z.number().int().nonnegative(),
  venueOpenOrderCount: z.number().int().nonnegative(),
  venueAlgoOrderCount: z.number().int().nonnegative(),
  voidedPendingOrders: z.number().int().nonnegative(),
  resolvedUnknownOutbox: z.number().int().nonnegative(),
  discrepancies: z.array(ReconciliationDiscrepancySchema),
  recommendedMode: z.enum(["ANALYSIS_ONLY", "ACTIVE", "REDUCING", "LATCHED_STOP"]),
});
export type ReconciliationReport = z.infer<typeof ReconciliationReportSchema>;

export const TradeJournalEntrySchema = z.object({
  editedAddOnDraftIds: z.array(z.string()).optional(),
  journalId: z.string().min(1),
  subAccountId: z.string().min(1),
  roundId: z.string().min(1),
  instrumentId: z.string().min(1),
  direction: TradeDirectionSchema,
  source: OutputSourceSchema,
  originDraftId: z.string().min(1).optional(),
  draftId: z.string().optional(),
  snapshotId: z.string().optional(),
  complianceStatus: TradeJournalComplianceStatusSchema,
  // Gross projection for a fully specified fixed exit plan.
  plannedR: DecimalStrSchema.nullable(),
  actualR: DecimalStrSchema,
  // Absent in legacy entries. Null until the unchanged plan's outcome can be evaluated.
  plannedCounterfactualR: DecimalStrSchema.nullable().optional(),
  complianceLeakageR: DecimalStrSchema.nullable(),
  realizedNetPnl: DecimalStrSchema,
  interventionCount: z.number().int().nonnegative(),
  interventionsSummary: z.string(),
  openedTs: z.number().int().nonnegative(),
  closedTs: z.number().int().nonnegative(),
});
export type TradeJournalEntry = z.infer<typeof TradeJournalEntrySchema>;

export const TradeJournalSummarySchema = z.object({
  subAccountId: z.string().min(1),
  totalTrades: z.number().int().nonnegative(),
  compliantTrades: z.number().int().nonnegative(),
  violationTrades: z.number().int().nonnegative(),
  compliantPnl: DecimalStrSchema,
  violationPnl: DecimalStrSchema,
  compliantTotalR: DecimalStrSchema,
  violationTotalR: DecimalStrSchema,
  totalComplianceLeakageR: DecimalStrSchema.nullable(),
  unevaluatedViolationTrades: z.number().int().nonnegative().optional(),
});
export type TradeJournalSummary = z.infer<typeof TradeJournalSummarySchema>;

export const SixDimCostWaterfallSchema = z.object({
  grossTheoreticalPnl: DecimalStrSchema,
  latencyDriftCost: DecimalStrSchema,
  slippageCost: DecimalStrSchema,
  tradingFees: DecimalStrSchema,
  netFunding: DecimalStrSchema,
  liquidationPenalty: DecimalStrSchema,
  netPnl: DecimalStrSchema,
  identityResidual: DecimalStrSchema,
});
export type SixDimCostWaterfall = z.infer<typeof SixDimCostWaterfallSchema>;
