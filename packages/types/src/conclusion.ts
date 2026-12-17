import { z } from "zod";
import { PrincipalSchema, type Principal } from "./gateway.js";
import { TimeframeSchema, type Timeframe } from "./market.js";
import {
  AnalysisModeSchema,
  OutputSourceSchema,
  type AnalysisMode,
  type OutputSource,
} from "./output-source.js";

export const ANALYSIS_CONCLUSION_SCOPE_KINDS = [
  "single_instrument",
  "multi_instrument",
  "market_wide",
  "account",
  "research",
  "replay",
] as const;
export const AnalysisConclusionScopeKindSchema = z.enum(ANALYSIS_CONCLUSION_SCOPE_KINDS);
export type AnalysisConclusionScopeKind = z.infer<typeof AnalysisConclusionScopeKindSchema>;

export const ANALYSIS_CONCLUSION_VERDICTS = [
  "bullish",
  "bearish",
  "neutral",
  "stand_aside",
  "action_proposed",
  "action_executed",
  "risk_alert",
  "review",
] as const;
export const AnalysisConclusionVerdictSchema = z.enum(ANALYSIS_CONCLUSION_VERDICTS);
export type AnalysisConclusionVerdict = z.infer<typeof AnalysisConclusionVerdictSchema>;

export const ANALYSIS_CONCLUSION_EXPORT_FORMATS = ["markdown", "json"] as const;
export const AnalysisConclusionExportFormatSchema = z.enum(ANALYSIS_CONCLUSION_EXPORT_FORMATS);
export type AnalysisConclusionExportFormat = z.infer<typeof AnalysisConclusionExportFormatSchema>;

export const AnalysisConclusionSchema = z.object({
  conclusionId: z.string().min(1),
  seq: z.number().int().positive().optional(),
  analysisId: z.string().min(1),
  idempotencyKey: z.string().min(1).optional(),
  source: OutputSourceSchema,
  principal: PrincipalSchema,
  actorId: z.string().min(1),
  reportedActor: z.string().min(1).optional(),
  mcpSessionId: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  scopeKind: AnalysisConclusionScopeKindSchema,
  verdict: AnalysisConclusionVerdictSchema,
  analysisMode: AnalysisModeSchema.default("LIVE"),
  cutoffTs: z.number().int().nonnegative().optional(),
  instrumentIds: z.array(z.string().trim().min(1)).default([]),
  timeframes: z.array(TimeframeSchema).default([]),
  title: z.string().trim().min(1),
  summary: z.string().trim().min(1),
  keyFindings: z.array(z.string().trim().min(1)).default([]),
  rationale: z.string().trim().min(1).optional(),
  evidenceRefs: z.array(z.string().trim().min(1)).default([]),
  snapshotIds: z.array(z.string().trim().min(1)).default([]),
  wakeupId: z.string().min(1).optional(),
  briefingId: z.string().min(1).optional(),
  draftId: z.string().min(1).optional(),
  roundId: z.string().min(1).optional(),
  replaySessionId: z.string().min(1).optional(),
  triggerId: z.string().min(1).optional(),
  createdTs: z.number().int().nonnegative(),
});
export type AnalysisConclusion = z.infer<typeof AnalysisConclusionSchema>;

export const RecordAnalysisConclusionInputSchema = z.object({
  analysisId: z.string().trim().min(1).optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
  source: OutputSourceSchema.optional(),
  reportedActor: z.string().trim().min(1).optional(),
  mcpSessionId: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).optional(),
  scopeKind: AnalysisConclusionScopeKindSchema,
  verdict: AnalysisConclusionVerdictSchema,
  analysisMode: AnalysisModeSchema.optional(),
  cutoffTs: z.number().int().nonnegative().optional(),
  instrumentIds: z.array(z.string().trim().min(1)).optional(),
  timeframes: z.array(TimeframeSchema).optional(),
  title: z.string().trim().min(1),
  summary: z.string().trim().min(1),
  keyFindings: z.array(z.string().trim().min(1)).optional(),
  rationale: z.string().trim().min(1).optional(),
  evidenceRefs: z.array(z.string().trim().min(1)).optional(),
  snapshotIds: z.array(z.string().trim().min(1)).optional(),
  wakeupId: z.string().trim().min(1).optional(),
  briefingId: z.string().trim().min(1).optional(),
  draftId: z.string().trim().min(1).optional(),
  roundId: z.string().trim().min(1).optional(),
  replaySessionId: z.string().trim().min(1).optional(),
  triggerId: z.string().trim().min(1).optional(),
});
export type RecordAnalysisConclusionInput = z.infer<typeof RecordAnalysisConclusionInputSchema>;

export interface AnalysisConclusionListFilter {
  readonly instrumentId?: string;
  readonly source?: OutputSource;
  readonly principal?: Principal;
  readonly scopeKind?: AnalysisConclusionScopeKind;
  readonly verdict?: AnalysisConclusionVerdict;
  readonly analysisMode?: AnalysisMode;
  readonly wakeupId?: string;
  readonly snapshotId?: string;
  readonly draftId?: string;
  readonly roundId?: string;
  readonly replaySessionId?: string;
  readonly fromTs?: number;
  readonly toTs?: number;
  readonly maxCutoffTs?: number;
  readonly search?: string;
  readonly beforeSeq?: number;
  readonly limit?: number;
}

export interface AnalysisConclusionPage {
  readonly items: readonly AnalysisConclusion[];
  readonly nextCursor: number | null;
  readonly totalCount: number;
}

export interface AnalysisConclusionExportResult {
  readonly format: AnalysisConclusionExportFormat;
  readonly filename: string;
  readonly mimeType: string;
  readonly content: string;
  readonly count: number;
}
