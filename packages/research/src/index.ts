export const RESEARCH_PACKAGE = "@talaria/research" as const;

export { auditFutureAppendInvariance } from "./audit.js";
export { runResearchCli, type CliIo } from "./cli.js";
export {
  FinDecimal,
  computeMean,
  computeMedian,
  computePctExcursion,
  computeRatio,
  formatFinDecimal,
  interpolateLinePrice,
} from "./decimal-stats.js";
export {
  evaluateIndicatorConditionReaction,
  evaluateSignalEmissionReaction,
  evaluateStructureOverlayReaction,
  isEvaluableStructureKind,
  summarizeHits,
  type EvaluateIndicatorConditionReactionInput,
  type EvaluateSignalReactionInput,
  type EvaluateStructureReactionInput,
} from "./evaluator.js";
export {
  describeIndicatorOperand,
  evaluateIndicatorConditionsOnBar,
  resolveIndicatorConditionsPlan,
  seriesInstanceCacheKey,
  type MatchedIndicatorCondition,
  type ResolvedConditionEntry,
  type ResolvedIndicatorConditionsPlan,
  type ValidatedConditionSeriesSpec,
} from "./indicator-condition.js";
export {
  evaluateScanCoverage,
  resolvePluginDataRequirements,
  type AggregatedPluginRequirements,
  type EvaluateScanCoverageParams,
} from "./coverage-guard.js";
export {
  ResearchJobManager,
  type BacktestJobRunner,
  type ResearchJobManagerOptions,
  type ResearchJobScanner,
} from "./job-manager.js";
export {
  BacktestCancelledError,
  BacktestEngine,
  BacktestMatchingAdapter,
  BacktestPreFlightAuditError,
  computeBacktestMetrics,
  computeSixDimWaterfall,
  type BacktestEngineOptions,
  type BacktestPendingOrder,
  type BacktestRejectedOrder,
  type BacktestRunOptions,
  type BacktestSignal,
  type BacktestSignalGenerator,
  type BacktestSimulatedFill,
} from "./backtest/index.js";
export {
  ResearchScanCancelledError,
  ResearchScanner,
  createResearchScanner,
} from "./scanner.js";
export {
  aggregateSyntheticBars,
  createInMemorySyntheticDataFoundation,
  createSeededPrng,
  createSyntheticInstrument,
  generateRandomWalkBars,
  permuteBars,
  runSyntheticNoiseBenchmark,
  type InMemorySyntheticDataFoundationOptions,
  type PermuteBarsOptions,
  type SeededPrng,
  type SyntheticNoiseBenchmarkMode,
  type SyntheticNoiseBenchmarkOptions,
  type SyntheticNoiseBenchmarkReport,
  type SyntheticNoiseTrialSummary,
  type SyntheticRandomWalkOptions,
} from "./synthetic-noise.js";
export type {
  IndicatorAlertCondition,
  IndicatorConditionOperator,
  IndicatorOperand,
  IndicatorPriceField,
  PluginDescriptor,
  ResearchCoverageDataKind,
  ResearchCoverageWarning,
  ResearchCoverageWarningCode,
  ResearchCoverageWarningSeverity,
  ResearchScanJobProgress,
  ResearchScanJobRecord,
  ResearchScanJobRequest,
  ResearchScanJobSetResult,
  ResearchScanJobStatus,
  ResearchScanJobSummary,
  ResearchScanParameterSet,
} from "@talaria/types";
export type {
  FutureAppendInvarianceRequest,
  HistoricalScanReport,
  HistoricalScanRequest,
  LookAheadAuditReport,
  LookAheadAuditRequest,
  LookAheadMismatch,
  PluginScanBreakdown,
  ReactionMetricsSummary,
  ResearchScanExecutionOptions,
  ResearchScanProgress,
  ResearchScannerOptions,
  ScanHitRecord,
} from "./types.js";
