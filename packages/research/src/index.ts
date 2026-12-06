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
  evaluateSignalEmissionReaction,
  evaluateStructureOverlayReaction,
  isEvaluableStructureKind,
  summarizeHits,
  type EvaluateSignalReactionInput,
  type EvaluateStructureReactionInput,
} from "./evaluator.js";
export {
  evaluateScanCoverage,
  resolvePluginDataRequirements,
  type AggregatedPluginRequirements,
  type EvaluateScanCoverageParams,
} from "./coverage-guard.js";
export {
  ResearchJobManager,
  type ResearchJobManagerOptions,
  type ResearchJobScanner,
} from "./job-manager.js";
export {
  ResearchScanCancelledError,
  ResearchScanner,
  createResearchScanner,
} from "./scanner.js";
export type {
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
