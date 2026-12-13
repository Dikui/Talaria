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

export const BACKTEST_SLIPPAGE_MODES = ["fixed_bps", "impact", "orderbook_enhanced"] as const;
export const BacktestSlippageModeSchema = z.enum(BACKTEST_SLIPPAGE_MODES);
export type BacktestSlippageMode = z.infer<typeof BacktestSlippageModeSchema>;

export const BacktestSlippageModelSchema = z.object({
  mode: BacktestSlippageModeSchema,
  fixedBps: DecimalStrSchema,
  impactFactor: DecimalStrSchema.optional(),
  useOrderBookSummaryWhenAvailable: z.boolean().optional(),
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
  orderBookCoveragePct: DecimalStrSchema,
  warnings: z.array(ResearchCoverageWarningSchema),
  validation: BacktestValidationSummarySchema.optional(),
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
