import { z } from "zod";
import { IndicatorAlertConditionSchema } from "./alert.js";
import {
  DecimalStrSchema,
  MarginModeSchema,
  ResearchCoverageWarningSchema,
  TimeframeSchema,
} from "./market.js";
import {
  EntryOrderTypeSchema,
  PositionRoundStatusSchema,
  SixDimCostWaterfallSchema,
  SizingModeSchema,
  TradeDirectionSchema,
  TrailingStopConfigSchema,
} from "./execution.js";
import {
  ChartOverlayKindSchema,
  PluginKindSchema,
  PluginSignalDirectionSchema,
} from "./overlay.js";

export const SCAN_HIT_KINDS = ["structure", "signal"] as const;
export const ScanHitKindSchema = z.enum(SCAN_HIT_KINDS);
export type ScanHitKind = z.infer<typeof ScanHitKindSchema>;

export const ScanHitRecordSchema = z.object({
  hitId: z.string().min(1),
  pluginId: z.string().min(1),
  pluginKind: PluginKindSchema,
  hitKind: ScanHitKindSchema,
  key: z.string().min(1),
  title: z.string().min(1),
  direction: PluginSignalDirectionSchema,
  structureKind: ChartOverlayKindSchema.optional(),
  activationTs: z.number().int().nonnegative(),
  activationAvailableTs: z.number().int().nonnegative(),
  referencePrice: DecimalStrSchema,
  touched: z.boolean(),
  bounced: z.boolean(),
  broken: z.boolean(),
  touchTs: z.number().int().nonnegative().optional(),
  resolutionTs: z.number().int().nonnegative().optional(),
  evaluatedForwardBars: z.number().int().nonnegative(),
  mfePct: DecimalStrSchema,
  maePct: DecimalStrSchema,
});
export type ScanHitRecord = z.infer<typeof ScanHitRecordSchema>;

export const ReactionMetricsSummarySchema = z.object({
  totalEvents: z.number().int().nonnegative(),
  evaluatedCount: z.number().int().nonnegative(),
  touches: z.number().int().nonnegative(),
  bounces: z.number().int().nonnegative(),
  breaks: z.number().int().nonnegative(),
  touchRate: DecimalStrSchema,
  bounceRate: DecimalStrSchema,
  breakRate: DecimalStrSchema,
  meanMfePct: DecimalStrSchema,
  medianMfePct: DecimalStrSchema,
  meanMaePct: DecimalStrSchema,
  medianMaePct: DecimalStrSchema,
});
export type ReactionMetricsSummary = z.infer<typeof ReactionMetricsSummarySchema>;

export const PluginScanBreakdownSchema = z.object({
  pluginId: z.string().min(1),
  pluginKind: PluginKindSchema,
  barsEvaluated: z.number().int().nonnegative(),
  summary: ReactionMetricsSummarySchema,
});
export type PluginScanBreakdown = z.infer<typeof PluginScanBreakdownSchema>;

export const HistoricalScanReportSchema = z.object({
  instrumentId: z.string().min(1),
  timeframe: TimeframeSchema,
  startTs: z.number().int().nonnegative(),
  endTs: z.number().int().nonnegative(),
  barsScanned: z.number().int().nonnegative(),
  horizonBars: z.number().int().positive(),
  warmupBars: z.number().int().nonnegative(),
  touchTolerancePct: DecimalStrSchema,
  summary: ReactionMetricsSummarySchema,
  byPlugin: z.record(z.string(), PluginScanBreakdownSchema),
  hits: z.array(ScanHitRecordSchema).readonly(),
  warnings: z.array(ResearchCoverageWarningSchema).readonly(),
  truncated: z.boolean().optional(),
});
export type HistoricalScanReport = z.infer<typeof HistoricalScanReportSchema>;

export const RESEARCH_SCAN_JOB_STATUSES = [
  "queued",
  "running",
  "completed",
  "cancelled",
  "failed",
] as const;
export const ResearchScanJobStatusSchema = z.enum(RESEARCH_SCAN_JOB_STATUSES);
export type ResearchScanJobStatus = z.infer<typeof ResearchScanJobStatusSchema>;

export const MAX_RESEARCH_PARAMETER_SETS = 5 as const;

export const ResearchScanParameterSetSchema = z.object({
  label: z.string().trim().min(1),
  pluginParams: z.record(z.string().min(1), z.record(z.string(), z.unknown())).optional(),
  indicatorConditions: z.array(IndicatorAlertConditionSchema).min(1).optional(),
});
export type ResearchScanParameterSet = z.infer<typeof ResearchScanParameterSetSchema>;

export const ResearchScanJobRequestSchema = z
  .object({
    instrumentId: z.string().min(1),
    timeframe: TimeframeSchema,
    startTs: z.number().int().nonnegative(),
    endTs: z.number().int().nonnegative(),
    pluginIds: z.array(z.string().min(1)).optional(),
    pluginParams: z.record(z.string().min(1), z.record(z.string(), z.unknown())).optional(),
    indicatorConditions: z.array(IndicatorAlertConditionSchema).min(1).optional(),
    parameterSets: z
      .array(ResearchScanParameterSetSchema)
      .min(1)
      .max(MAX_RESEARCH_PARAMETER_SETS)
      .optional(),
    horizonBars: z.number().int().positive().optional(),
    warmupBars: z.number().int().nonnegative().optional(),
    touchTolerancePct: DecimalStrSchema.optional(),
    referenceTs: z.number().int().nonnegative().optional(),
  })
  .refine((value) => value.endTs >= value.startTs, {
    message: "endTs must be >= startTs",
    path: ["endTs"],
  });
export type ResearchScanJobRequest = z.infer<typeof ResearchScanJobRequestSchema>;

export const ResearchScanJobProgressSchema = z.object({
  completedSets: z.number().int().nonnegative(),
  totalSets: z.number().int().positive(),
  currentSetIndex: z.number().int().nonnegative(),
  currentSetLabel: z.string().nullable(),
  barsProcessed: z.number().int().nonnegative(),
  totalBars: z.number().int().nonnegative(),
  percent: z.number().int().min(0).max(100),
});
export type ResearchScanJobProgress = z.infer<typeof ResearchScanJobProgressSchema>;

export const ResearchScanJobSetResultSchema = z.object({
  label: z.string().min(1),
  pluginParams: z.record(z.string(), z.record(z.string(), z.unknown())),
  indicatorConditions: z.array(IndicatorAlertConditionSchema).readonly().optional(),
  report: HistoricalScanReportSchema,
});
export type ResearchScanJobSetResult = z.infer<typeof ResearchScanJobSetResultSchema>;

export const ResearchScanJobSummarySchema = z.object({
  jobId: z.string().min(1),
  instrumentId: z.string().min(1),
  timeframe: TimeframeSchema,
  startTs: z.number().int().nonnegative(),
  endTs: z.number().int().nonnegative(),
  pluginIds: z.array(z.string().min(1)).optional(),
  horizonBars: z.number().int().positive(),
  status: ResearchScanJobStatusSchema,
  progress: ResearchScanJobProgressSchema,
  createdTs: z.number().int().nonnegative(),
  startedTs: z.number().int().nonnegative().optional(),
  completedTs: z.number().int().nonnegative().optional(),
  totalHits: z.number().int().nonnegative().optional(),
  warningCount: z.number().int().nonnegative().optional(),
  error: z.string().optional(),
});
export type ResearchScanJobSummary = z.infer<typeof ResearchScanJobSummarySchema>;

export const ResearchScanJobRecordSchema = ResearchScanJobSummarySchema.extend({
  request: ResearchScanJobRequestSchema,
  sets: z.array(ResearchScanJobSetResultSchema),
});
export type ResearchScanJobRecord = z.infer<typeof ResearchScanJobRecordSchema>;

export const BACKTEST_AVAILABILITY_MODES = ["event_clock", "strict_pit"] as const;
export const BacktestAvailabilityModeSchema = z.enum(BACKTEST_AVAILABILITY_MODES);
export type BacktestAvailabilityMode = z.infer<typeof BacktestAvailabilityModeSchema>;

export const DEFAULT_BACKTEST_AVAILABILITY_MODE: BacktestAvailabilityMode = "event_clock";

export function resolveBacktestAvailabilityMode(input: {
  readonly availabilityMode?: BacktestAvailabilityMode;
}): BacktestAvailabilityMode {
  return input.availabilityMode ?? DEFAULT_BACKTEST_AVAILABILITY_MODE;
}

export const BACKTEST_SLIPPAGE_MODES = ["fixed_bps", "impact"] as const;
export const BacktestSlippageModeSchema = z.enum(BACKTEST_SLIPPAGE_MODES);
export type BacktestSlippageMode = z.infer<typeof BacktestSlippageModeSchema>;

export const BacktestSlippageModelSchema = z.object({
  mode: BacktestSlippageModeSchema,
  fixedBps: DecimalStrSchema,
  impactFactor: DecimalStrSchema.optional(),
  probFillOnLimit: DecimalStrSchema.optional(),
});
export type BacktestSlippageModel = z.infer<typeof BacktestSlippageModelSchema>;

export const BacktestTakeProfitRuleSchema = z.object({
  rrMultiple: DecimalStrSchema,
  ratioPct: DecimalStrSchema,
  label: z.string().min(1).optional(),
});
export type BacktestTakeProfitRule = z.infer<typeof BacktestTakeProfitRuleSchema>;

export const BacktestStrategyConfigSchema = z.object({
  pluginId: z.string().min(1).optional(),
  signalName: z.string().min(1).optional(),
  pluginParams: z.record(z.string(), z.unknown()).optional(),
  indicatorConditions: z.array(IndicatorAlertConditionSchema).min(1).optional(),
  extraSignalPlugins: z
    .array(
      z.object({
        pluginId: z.string().min(1),
        signalName: z.string().min(1).optional(),
        pluginParams: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .max(8)
    .optional(),
  directionFilter: z.enum(["both", "long", "short"]).optional(),
  stopLossAtrMultiplier: DecimalStrSchema.optional(),
  fixedStopLossPct: DecimalStrSchema.optional(),
  takeProfitRR: DecimalStrSchema.optional(),
  takeProfitTargets: z.array(BacktestTakeProfitRuleSchema).optional(),
  trailingStop: TrailingStopConfigSchema.optional(),
  maxHoldingMs: z.number().int().positive().optional(),
  sizingMode: SizingModeSchema.optional(),
  rUnitPct: DecimalStrSchema.optional(),
  fixedNotional: DecimalStrSchema.optional(),
  fixedQty: DecimalStrSchema.optional(),
  leverage: z.number().int().positive().optional(),
  marginMode: MarginModeSchema.optional(),
  entryType: EntryOrderTypeSchema.optional(),
  limitOffsetBps: DecimalStrSchema.optional(),
  probeRatio: DecimalStrSchema.optional(),
  maxConsecutiveLosses: z.number().int().min(1).max(10_000).optional(),
  consecutiveLossCooldownBars: z.number().int().min(0).max(1_000).optional(),
});
export type BacktestStrategyConfig = z.infer<typeof BacktestStrategyConfigSchema>;

export const BacktestParameterSetSchema = z.object({
  label: z.string().trim().min(1),
  strategyOverrides: BacktestStrategyConfigSchema.partial().optional(),
});
export type BacktestParameterSet = z.infer<typeof BacktestParameterSetSchema>;

export const BacktestValidationConfigSchema = z.object({
  enableTrainValidationOos: z.boolean().optional(),
  trainRatioPct: z.number().int().positive().max(90).optional(),
  validationRatioPct: z.number().int().positive().max(80).optional(),
  embargoMs: z.number().int().nonnegative().optional(),
  walkForwardWindows: z.number().int().min(2).max(12).optional(),
  sensitivityPerturbPct: z.array(DecimalStrSchema).optional(),
});
export type BacktestValidationConfig = z.infer<typeof BacktestValidationConfigSchema>;

export const BacktestRequestSchema = z
  .object({
    instrumentId: z.string().min(1),
    timeframe: TimeframeSchema,
    startTs: z.number().int().nonnegative(),
    endTs: z.number().int().nonnegative(),
    initialCapital: DecimalStrSchema.optional(),
    warmupBars: z.number().int().nonnegative().optional(),
    orderLatencyMs: z.number().int().nonnegative().optional(),
    eventClockDelayMs: z.number().int().nonnegative().max(3_600_000).optional(),
    strictPitMaxFirstArrivalDelayMs: z.number().int().positive().max(3_600_000).optional(),
    availabilityMode: BacktestAvailabilityModeSchema.optional(),
    makerFeeRate: DecimalStrSchema.optional(),
    takerFeeRate: DecimalStrSchema.optional(),
    liquidationFeeRate: DecimalStrSchema.optional(),
    slippageModel: BacktestSlippageModelSchema.optional(),
    strategy: BacktestStrategyConfigSchema,
    parameterSets: z
      .array(BacktestParameterSetSchema)
      .min(1)
      .max(MAX_RESEARCH_PARAMETER_SETS)
      .optional(),
    validation: BacktestValidationConfigSchema.optional(),
    runLookAheadAudit: z.boolean().optional(),
    runWarmupDriftAudit: z.boolean().optional(),
    seed: z.number().int().nonnegative().optional(),
    persistLedger: z.boolean().optional(),
  })
  .refine((value) => value.endTs >= value.startTs, {
    message: "endTs must be >= startTs",
    path: ["endTs"],
  });
export type BacktestRequest = z.infer<typeof BacktestRequestSchema>;

export const BacktestTradeExitFillSchema = z.object({
  ts: z.number().int().nonnegative(),
  price: DecimalStrSchema,
  qty: DecimalStrSchema,
  reason: z.string().min(1),
});
export type BacktestTradeExitFill = z.infer<typeof BacktestTradeExitFillSchema>;

export const BacktestTradeRecordSchema = z.object({
  roundId: z.string().min(1),
  side: TradeDirectionSchema,
  entryTs: z.number().int().nonnegative(),
  exitTs: z.number().int().nonnegative(),
  entryPrice: DecimalStrSchema,
  exitPrice: DecimalStrSchema,
  qty: DecimalStrSchema,
  stopLossPrice: DecimalStrSchema,
  takeProfitPrice: DecimalStrSchema.optional(),
  status: PositionRoundStatusSchema,
  grossPnl: DecimalStrSchema,
  netPnl: DecimalStrSchema,
  fees: DecimalStrSchema,
  slippageCost: DecimalStrSchema,
  latencyDriftCost: DecimalStrSchema,
  netFunding: DecimalStrSchema,
  liquidationPenalty: DecimalStrSchema,
  rMultiple: DecimalStrSchema,
  mfePct: DecimalStrSchema,
  maePct: DecimalStrSchema,
  holdingMs: z.number().int().nonnegative(),
  exitReason: z.string().min(1),
  exitFills: z.array(BacktestTradeExitFillSchema).optional(),
});
export type BacktestTradeRecord = z.infer<typeof BacktestTradeRecordSchema>;

export const BacktestEquityPointSchema = z.object({
  tsEvent: z.number().int().nonnegative(),
  equity: DecimalStrSchema,
  drawdown: DecimalStrSchema,
  drawdownPct: DecimalStrSchema,
  benchmarkEquity: DecimalStrSchema,
});
export type BacktestEquityPoint = z.infer<typeof BacktestEquityPointSchema>;

export const BacktestPerformanceMetricsSchema = z.object({
  netPnl: DecimalStrSchema,
  netReturnPct: DecimalStrSchema,
  cagrPct: DecimalStrSchema,
  maxDrawdown: DecimalStrSchema,
  maxDrawdownPct: DecimalStrSchema,
  maxUnderwaterMs: z.number().int().nonnegative(),
  calmarRatio: DecimalStrSchema,
  sharpeRatio: DecimalStrSchema,
  sortinoRatio: DecimalStrSchema,
  profitFactor: DecimalStrSchema,
  totalRounds: z.number().int().nonnegative(),
  wins: z.number().int().nonnegative(),
  losses: z.number().int().nonnegative(),
  even: z.number().int().nonnegative(),
  winRatePct: DecimalStrSchema,
  payoffRatio: DecimalStrSchema,
  meanR: DecimalStrSchema,
  medianR: DecimalStrSchema,
  maxConsecutiveLosses: z.number().int().nonnegative(),
  meanMfePct: DecimalStrSchema,
  meanMaePct: DecimalStrSchema,
  meanHoldingMs: z.number().int().nonnegative(),
  costToGrossRatio: DecimalStrSchema,
  turnoverNotional: DecimalStrSchema,
  buyHoldReturnPct: DecimalStrSchema,
  buyHoldPnl: DecimalStrSchema,
  outperformancePct: DecimalStrSchema,
});
export type BacktestPerformanceMetrics = z.infer<typeof BacktestPerformanceMetricsSchema>;

export const BacktestValidationSplitResultSchema = z.object({
  name: z.enum(["train", "validation", "holdout_oos"]),
  startTs: z.number().int().nonnegative(),
  endTs: z.number().int().nonnegative(),
  netReturnPct: DecimalStrSchema,
  sharpeRatio: DecimalStrSchema,
  totalRounds: z.number().int().nonnegative(),
});
export type BacktestValidationSplitResult = z.infer<typeof BacktestValidationSplitResultSchema>;

export const BacktestWalkForwardWindowResultSchema = z.object({
  windowIndex: z.number().int().nonnegative(),
  trainStartTs: z.number().int().nonnegative(),
  trainEndTs: z.number().int().nonnegative(),
  testStartTs: z.number().int().nonnegative(),
  testEndTs: z.number().int().nonnegative(),
  netReturnPct: DecimalStrSchema,
  sharpeRatio: DecimalStrSchema,
  totalRounds: z.number().int().nonnegative(),
});
export type BacktestWalkForwardWindowResult = z.infer<
  typeof BacktestWalkForwardWindowResultSchema
>;

export const BacktestNeighborhoodPointSchema = z.object({
  label: z.string().min(1),
  perturbPct: DecimalStrSchema,
  netReturnPct: DecimalStrSchema,
  sharpeRatio: DecimalStrSchema,
});
export type BacktestNeighborhoodPoint = z.infer<typeof BacktestNeighborhoodPointSchema>;

export const BacktestValidationSummarySchema = z.object({
  lookAheadAuditPassed: z.boolean(),
  warmupDriftAuditPassed: z.boolean(),
  warmupDriftDeltaPct: DecimalStrSchema.optional(),
  splits: z.array(BacktestValidationSplitResultSchema).optional(),
  walkForward: z.array(BacktestWalkForwardWindowResultSchema).optional(),
  neighborhoodFlatness: z
    .object({
      flatnessScore: DecimalStrSchema,
      neighbors: z.array(BacktestNeighborhoodPointSchema),
    })
    .optional(),
});
export type BacktestValidationSummary = z.infer<typeof BacktestValidationSummarySchema>;

export const BacktestReportSchema = z.object({
  runId: z.string().min(1),
  deterministicDigest: z.string().min(1),
  instrumentId: z.string().min(1),
  timeframe: TimeframeSchema,
  startTs: z.number().int().nonnegative(),
  endTs: z.number().int().nonnegative(),
  initialCapital: DecimalStrSchema,
  finalEquity: DecimalStrSchema,
  waterfall: SixDimCostWaterfallSchema,
  metrics: BacktestPerformanceMetricsSchema,
  trades: z.array(BacktestTradeRecordSchema),
  equityCurve: z.array(BacktestEquityPointSchema),
  warnings: z.array(ResearchCoverageWarningSchema),
  validation: BacktestValidationSummarySchema.optional(),
  availabilityMode: BacktestAvailabilityModeSchema.optional(),
  availabilityAssumption: z.string().min(1).optional(),
});
export type BacktestReport = z.infer<typeof BacktestReportSchema>;

export const BacktestJobSetResultSchema = z.object({
  label: z.string().min(1),
  strategy: BacktestStrategyConfigSchema,
  report: BacktestReportSchema,
});
export type BacktestJobSetResult = z.infer<typeof BacktestJobSetResultSchema>;

export const BacktestJobSummarySchema = z.object({
  jobId: z.string().min(1),
  instrumentId: z.string().min(1),
  timeframe: TimeframeSchema,
  startTs: z.number().int().nonnegative(),
  endTs: z.number().int().nonnegative(),
  status: ResearchScanJobStatusSchema,
  progress: ResearchScanJobProgressSchema,
  createdTs: z.number().int().nonnegative(),
  startedTs: z.number().int().nonnegative().optional(),
  completedTs: z.number().int().nonnegative().optional(),
  totalTrades: z.number().int().nonnegative().optional(),
  netReturnPct: DecimalStrSchema.optional(),
  warningCount: z.number().int().nonnegative().optional(),
  error: z.string().optional(),
});
export type BacktestJobSummary = z.infer<typeof BacktestJobSummarySchema>;

export const BacktestJobRecordSchema = BacktestJobSummarySchema.extend({
  request: BacktestRequestSchema,
  sets: z.array(BacktestJobSetResultSchema),
});
export type BacktestJobRecord = z.infer<typeof BacktestJobRecordSchema>;

export const AGENT_REPLAY_DRIVER_MODES = [
  "built_in_stochastic",
  "external_mcp",
  "llm_endpoint",
] as const;
export const AgentReplayDriverModeSchema = z.enum(AGENT_REPLAY_DRIVER_MODES);
export type AgentReplayDriverMode = z.infer<typeof AgentReplayDriverModeSchema>;

export const AGENT_REPLAY_TRIGGER_MODES = [
  "bar_close",
  "signal_plugin",
  "signal_and_position",
  "key_level_and_signal",
  "hybrid",
] as const;
export const AgentReplayTriggerModeSchema = z.enum(AGENT_REPLAY_TRIGGER_MODES);
export type AgentReplayTriggerMode = z.infer<typeof AgentReplayTriggerModeSchema>;

export const AGENT_REPLAY_ACTION_TYPES = [
  "HOLD",
  "OPEN_PLAN",
  "TIGHTEN_STOP",
  "MOVE_TO_BREAKEVEN",
  "REDUCE_POSITION",
  "CLOSE_POSITION",
] as const;
export const AgentReplayActionTypeSchema = z.enum(AGENT_REPLAY_ACTION_TYPES);
export type AgentReplayActionType = z.infer<typeof AgentReplayActionTypeSchema>;

export const AGENT_REPLAY_SESSION_STATUSES = [
  "queued",
  "running",
  "awaiting_decision",
  "completed",
  "cancelled",
  "failed",
] as const;
export const AgentReplaySessionStatusSchema = z.enum(AGENT_REPLAY_SESSION_STATUSES);
export type AgentReplaySessionStatus = z.infer<typeof AgentReplaySessionStatusSchema>;

export const AGENT_REPLAY_OUTCOMES = [
  "APPLIED",
  "HOLD",
  "RISK_DENIED",
  "NO_ACTIVE_POSITION",
  "INVALID_STOP",
  "RESIZED",
] as const;
export const AgentReplayExecutionOutcomeSchema = z.enum(AGENT_REPLAY_OUTCOMES);
export type AgentReplayExecutionOutcome = z.infer<typeof AgentReplayExecutionOutcomeSchema>;

export const AgentReplayAnonymizeConfigSchema = z
  .object({
    enabled: z.boolean(),
    aliasSymbol: z.string().min(1).optional(),
    timeOffsetMs: z.number().int().optional(),
    normalizePriceBase: DecimalStrSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.enabled && value.timeOffsetMs === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["timeOffsetMs"],
        message: "timeOffsetMs must be non-zero when anonymize.enabled is true",
      });
    }
  });
export type AgentReplayAnonymizeConfig = z.infer<typeof AgentReplayAnonymizeConfigSchema>;

export const AgentReplayLlmEndpointConfigSchema = z.object({
  baseUrl: z.string().url(),
  model: z.string().min(1),
  apiKey: z.string().optional(),
  temperature: DecimalStrSchema.optional(),
  systemPrompt: z.string().max(4000).optional(),
  timeoutMs: z.number().int().min(1000).max(120_000).optional(),
});
export type AgentReplayLlmEndpointConfig = z.infer<typeof AgentReplayLlmEndpointConfigSchema>;

export const AgentReplayRequestSchema = z
  .object({
    instrumentId: z.string().min(1),
    timeframe: TimeframeSchema,
    startTs: z.number().int().nonnegative(),
    endTs: z.number().int().nonnegative(),
    initialCapital: DecimalStrSchema.optional(),
    warmupBars: z.number().int().nonnegative().optional(),
    driverMode: AgentReplayDriverModeSchema,
    triggerMode: AgentReplayTriggerModeSchema.optional(),
    decisionStrideBars: z.number().int().min(1).max(200).optional(),
    positionStrideBars: z.number().int().min(1).max(200).optional(),
    maxWakeups: z.number().int().min(1).max(1000).optional(),
    thinkingLatencyMs: z.number().int().nonnegative().max(3_600_000).optional(),
    orderLatencyMs: z.number().int().nonnegative().optional(),
    eventClockDelayMs: z.number().int().nonnegative().max(3_600_000).optional(),
    strictPitMaxFirstArrivalDelayMs: z.number().int().positive().max(3_600_000).optional(),
    availabilityMode: BacktestAvailabilityModeSchema.optional(),
    makerFeeRate: DecimalStrSchema.optional(),
    takerFeeRate: DecimalStrSchema.optional(),
    liquidationFeeRate: DecimalStrSchema.optional(),
    slippageModel: BacktestSlippageModelSchema.optional(),
    strategy: BacktestStrategyConfigSchema,
    runs: z.number().int().min(1).max(10).optional(),
    temperature: DecimalStrSchema.optional(),
    seed: z.number().int().nonnegative().optional(),
    anonymize: AgentReplayAnonymizeConfigSchema.optional(),
    compareWithDeterministicBaseline: z.boolean().optional(),
    llmEndpoint: AgentReplayLlmEndpointConfigSchema.optional(),
    promptPersona: z.string().max(1000).optional(),
  })
  .refine((value) => value.endTs >= value.startTs, {
    message: "endTs must be >= startTs",
    path: ["endTs"],
  })
  .refine(
    (value) => value.driverMode !== "llm_endpoint" || Boolean(value.llmEndpoint),
    {
      message: "llmEndpoint is required when driverMode is llm_endpoint",
      path: ["llmEndpoint"],
    },
  );
export type AgentReplayRequest = z.infer<typeof AgentReplayRequestSchema>;

export const AgentReplayDecisionTakeProfitTargetSchema = z.object({
  price: DecimalStrSchema,
  ratioPct: DecimalStrSchema,
  label: z.string().min(1).optional(),
});
export type AgentReplayDecisionTakeProfitTarget = z.infer<
  typeof AgentReplayDecisionTakeProfitTargetSchema
>;

export const AgentReplayDecisionInputSchema = z.object({
  action: AgentReplayActionTypeSchema,
  direction: TradeDirectionSchema.optional(),
  entryType: EntryOrderTypeSchema.optional(),
  entryExpiryBars: z.number().int().min(1).max(20).optional(),
  entryPrice: DecimalStrSchema.optional(),
  stopLossPrice: DecimalStrSchema.optional(),
  takeProfitPrice: DecimalStrSchema.optional(),
  takeProfitTargets: z.array(AgentReplayDecisionTakeProfitTargetSchema).min(1).max(4).optional(),
  trailingStop: TrailingStopConfigSchema.optional(),
  probeRatio: DecimalStrSchema.optional(),
  rUnitPct: DecimalStrSchema.optional(),
  reduceRatioPct: DecimalStrSchema.optional(),
  rationale: z.string().min(1).max(2000),
  confidence: DecimalStrSchema.optional(),
  thinkingLatencyMs: z.number().int().nonnegative().max(3_600_000).optional(),
  actorId: z.string().min(1).optional(),
  expectedWakeupIndex: z.number().int().positive().optional(),
  isFallback: z.boolean().optional(),
});
export type AgentReplayDecisionInput = z.infer<typeof AgentReplayDecisionInputSchema>;

export const AgentReplayWakeupBarSchema = z.object({
  displayTs: z.number().int(),
  open: DecimalStrSchema,
  high: DecimalStrSchema,
  low: DecimalStrSchema,
  close: DecimalStrSchema,
  volume: DecimalStrSchema,
});
export type AgentReplayWakeupBar = z.infer<typeof AgentReplayWakeupBarSchema>;

export const AgentReplayWakeupPositionSchema = z.object({
  roundId: z.string().min(1),
  direction: TradeDirectionSchema,
  qty: DecimalStrSchema,
  entryAvgPrice: DecimalStrSchema,
  stopLossPrice: DecimalStrSchema,
  takeProfitPrice: DecimalStrSchema.optional(),
  unrealizedPnl: DecimalStrSchema,
  openedDisplayTs: z.number().int(),
  initialRiskAmount: DecimalStrSchema.optional(),
  unrealizedR: DecimalStrSchema.optional(),
  mfePct: DecimalStrSchema.optional(),
});
export type AgentReplayWakeupPosition = z.infer<typeof AgentReplayWakeupPositionSchema>;

export const AGENT_REPLAY_REGIME_LABELS = [
  "TREND_EXPANSION",
  "TREND_MODERATE",
  "WIDE_RANGE",
  "COMPRESSION",
  "WHIPSAW_CHOP",
] as const;
export const AgentReplayRegimeLabelSchema = z.enum(AGENT_REPLAY_REGIME_LABELS);
export type AgentReplayRegimeLabel = z.infer<typeof AgentReplayRegimeLabelSchema>;

export const AgentReplayRegimeContextSchema = z.object({
  timeframe: TimeframeSchema,
  regimeCode: z.number().int().min(-2).max(2),
  regimeLabel: AgentReplayRegimeLabelSchema,
  bftr: DecimalStrSchema,
  cleanScore: DecimalStrSchema,
  volRatio: DecimalStrSchema,
});
export type AgentReplayRegimeContext = z.infer<typeof AgentReplayRegimeContextSchema>;

export const AGENT_REPLAY_TREND_BIASES = ["bullish", "bearish", "range"] as const;
export const AgentReplayTrendBiasSchema = z.enum(AGENT_REPLAY_TREND_BIASES);
export type AgentReplayTrendBias = z.infer<typeof AgentReplayTrendBiasSchema>;

export const AgentReplayHigherTfStructureSchema = z.object({
  timeframe: TimeframeSchema,
  trendBias: AgentReplayTrendBiasSchema,
  lastBreakKind: z.enum(["bos", "choch"]).optional(),
  lastBreakDirection: z.enum(["bullish", "bearish"]).optional(),
  lastBreakLevel: DecimalStrSchema.optional(),
  recentSwingHigh: DecimalStrSchema.optional(),
  recentSwingLow: DecimalStrSchema.optional(),
  ema20SlopePct: DecimalStrSchema.optional(),
});
export type AgentReplayHigherTfStructure = z.infer<typeof AgentReplayHigherTfStructureSchema>;

export const AGENT_REPLAY_KEY_LEVEL_SOURCES = [
  "swing_high",
  "swing_low",
  "range_high",
  "range_low",
  "range_mid",
] as const;
export const AgentReplayKeyLevelSourceSchema = z.enum(AGENT_REPLAY_KEY_LEVEL_SOURCES);
export type AgentReplayKeyLevelSource = z.infer<typeof AgentReplayKeyLevelSourceSchema>;

export const AGENT_REPLAY_KEY_LEVEL_ROLES = [
  "resistance",
  "support",
  "pivot",
] as const;
export const AgentReplayKeyLevelRoleSchema = z.enum(AGENT_REPLAY_KEY_LEVEL_ROLES);
export type AgentReplayKeyLevelRole = z.infer<typeof AgentReplayKeyLevelRoleSchema>;

export const AgentReplayKeyLevelSchema = z.object({
  timeframe: TimeframeSchema,
  source: AgentReplayKeyLevelSourceSchema,
  role: AgentReplayKeyLevelRoleSchema,
  price: DecimalStrSchema,
  distancePct: DecimalStrSchema,
  touchCount: z.number().int().nonnegative().optional(),
  barsAgo: z.number().int().nonnegative().optional(),
});
export type AgentReplayKeyLevel = z.infer<typeof AgentReplayKeyLevelSchema>;

export const AgentReplayWakeupPacketSchema = z.object({
  wakeupIndex: z.number().int().positive(),
  runIndex: z.number().int().nonnegative(),
  displaySymbol: z.string().min(1),
  timeframe: TimeframeSchema,
  displayCutoffTs: z.number().int(),
  anonymized: z.boolean(),
  priceNormalized: z.boolean(),
  triggerReason: z.string().min(1),
  currentPrice: DecimalStrSchema,
  markPrice: DecimalStrSchema,
  atr14: DecimalStrSchema,
  fundingRate: DecimalStrSchema.optional(),
  equity: DecimalStrSchema,
  availableMargin: DecimalStrSchema,
  activePosition: AgentReplayWakeupPositionSchema.nullable(),
  recentBars: z.array(AgentReplayWakeupBarSchema),
  pluginSignals: z.array(
    z.object({
      pluginId: z.string().min(1),
      direction: TradeDirectionSchema,
      title: z.string().min(1),
    }),
  ),
  marketRegime: AgentReplayRegimeContextSchema.optional(),
  /** GAP means only the uninterrupted suffix after a missing native interval is visible. */
  higherTfWarning: z.object({
    timeframe: TimeframeSchema,
    reason: z.enum(["UNAVAILABLE", "STALE", "GAP"]),
  }).optional(),
  higherTfRegime: AgentReplayRegimeContextSchema.optional(),
  higherTfBars: z.array(AgentReplayWakeupBarSchema).optional(),
  higherTfStructure: AgentReplayHigherTfStructureSchema.optional(),
  keyLevels: z.array(AgentReplayKeyLevelSchema).optional(),
  tlbReversalPrice: DecimalStrSchema.optional(),
  auxiliarySignals: z
    .array(
      z.object({
        pluginId: z.string().min(1),
        signalName: z.string().min(1),
        direction: z.string().min(1),
      }),
    )
    .optional(),
  promptSummary: z.string(),
});
export type AgentReplayWakeupPacket = z.infer<typeof AgentReplayWakeupPacketSchema>;

export const AgentReplayTraceEntrySchema = z.object({
  traceId: z.string().min(1),
  runIndex: z.number().int().nonnegative(),
  wakeupIndex: z.number().int().positive(),
  tsEvent: z.number().int().nonnegative(),
  displayTs: z.number().int(),
  triggerReason: z.string().min(1),
  anonymized: z.boolean(),
  marketPrice: DecimalStrSchema,
  decision: AgentReplayDecisionInputSchema,
  effectiveLatencyMs: z.number().int().nonnegative(),
  executionOutcome: AgentReplayExecutionOutcomeSchema,
  outcomeDetail: z.string(),
  roundId: z.string().min(1).optional(),
  riskVerdictStatus: z.enum(["ALLOW", "RESIZE", "DENY"]).optional(),
  equityAtDecision: DecimalStrSchema,
});
export type AgentReplayTraceEntry = z.infer<typeof AgentReplayTraceEntrySchema>;

export const AgentReplayRunResultSchema = z.object({
  runIndex: z.number().int().nonnegative(),
  seed: z.number().int().nonnegative(),
  report: BacktestReportSchema,
  traces: z.array(AgentReplayTraceEntrySchema),
  wakeupCount: z.number().int().nonnegative(),
  actionCounts: z.record(z.string(), z.number().int().nonnegative()),
  meanThinkingLatencyMs: z.number().int().nonnegative(),
});
export type AgentReplayRunResult = z.infer<typeof AgentReplayRunResultSchema>;

export const AgentReplayBaselineComparisonSchema = z.object({
  baselineReport: BacktestReportSchema,
  medianAlphaReturnPct: DecimalStrSchema,
  medianAlphaNetPnl: DecimalStrSchema,
  winVsBaselineCount: z.number().int().nonnegative(),
  latencyCostDelta: DecimalStrSchema,
});
export type AgentReplayBaselineComparison = z.infer<typeof AgentReplayBaselineComparisonSchema>;

export const AgentReplayMonteCarloSummarySchema = z.object({
  completedRuns: z.number().int().nonnegative(),
  plannedRuns: z.number().int().positive(),
  medianReturnPct: DecimalStrSchema,
  meanReturnPct: DecimalStrSchema,
  p10ReturnPct: DecimalStrSchema,
  p90ReturnPct: DecimalStrSchema,
  bestReturnPct: DecimalStrSchema,
  worstReturnPct: DecimalStrSchema,
  medianMaxDrawdownPct: DecimalStrSchema,
  worstMaxDrawdownPct: DecimalStrSchema,
  medianSharpe: DecimalStrSchema,
  meanTradesPerRun: DecimalStrSchema,
  decisionAgreementRatePct: DecimalStrSchema,
  baselineComparison: AgentReplayBaselineComparisonSchema.optional(),
  availabilityMode: BacktestAvailabilityModeSchema.optional(),
  availabilityAssumption: z.string().min(1).optional(),
});
export type AgentReplayMonteCarloSummary = z.infer<typeof AgentReplayMonteCarloSummarySchema>;

export const AgentReplayProgressSchema = z.object({
  currentRunIndex: z.number().int().nonnegative(),
  totalRuns: z.number().int().positive(),
  wakeupsProcessed: z.number().int().nonnegative(),
  barsProcessed: z.number().int().nonnegative(),
  totalBars: z.number().int().nonnegative(),
  percent: z.number().int().min(0).max(100),
});
export type AgentReplayProgress = z.infer<typeof AgentReplayProgressSchema>;

export const AgentReplaySessionSummarySchema = z.object({
  sessionId: z.string().min(1),
  instrumentId: z.string().min(1),
  timeframe: TimeframeSchema,
  startTs: z.number().int().nonnegative(),
  endTs: z.number().int().nonnegative(),
  driverMode: AgentReplayDriverModeSchema,
  status: AgentReplaySessionStatusSchema,
  progress: AgentReplayProgressSchema,
  createdTs: z.number().int().nonnegative(),
  startedTs: z.number().int().nonnegative().optional(),
  completedTs: z.number().int().nonnegative().optional(),
  anonymized: z.boolean(),
  plannedRuns: z.number().int().positive(),
  completedRuns: z.number().int().nonnegative(),
  medianReturnPct: DecimalStrSchema.optional(),
  availabilityMode: BacktestAvailabilityModeSchema.optional(),
  availabilityAssumption: z.string().min(1).optional(),
  error: z.string().optional(),
});
export type AgentReplaySessionSummary = z.infer<typeof AgentReplaySessionSummarySchema>;

export const AgentReplaySessionRecordSchema = AgentReplaySessionSummarySchema.extend({
  request: AgentReplayRequestSchema,
  pendingWakeup: AgentReplayWakeupPacketSchema.nullable(),
  runs: z.array(AgentReplayRunResultSchema),
  activeRunTraces: z.array(AgentReplayTraceEntrySchema),
  monteCarlo: AgentReplayMonteCarloSummarySchema.optional(),
  baselineReport: BacktestReportSchema.optional(),
});
export type AgentReplaySessionRecord = z.infer<typeof AgentReplaySessionRecordSchema>;
