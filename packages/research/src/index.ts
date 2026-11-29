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
export { ResearchScanner, createResearchScanner } from "./scanner.js";
export type {
  FutureAppendInvarianceRequest,
  HistoricalScanReport,
  HistoricalScanRequest,
  LookAheadAuditReport,
  LookAheadAuditRequest,
  LookAheadMismatch,
  PluginScanBreakdown,
  ReactionMetricsSummary,
  ResearchScannerOptions,
  ScanHitRecord,
} from "./types.js";
