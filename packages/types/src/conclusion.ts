import { z } from "zod";
import { PrincipalSchema, type Principal } from "./gateway.js";
import { DecimalStrSchema, TimeframeSchema, type Timeframe } from "./market.js";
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

export const DECISION_TRACE_ACTION_TAGS = [
  "HOLD",
  "ENTER_LONG",
  "ENTER_SHORT",
  "REDUCE",
  "TIGHTEN_STOP",
  "MOVE_TO_BREAKEVEN",
  "CLOSE_ALL",
  "ONBOARDED",
  "SKIPPED",
  "ERROR",
] as const;
export const DecisionTraceActionTagSchema = z.enum(DECISION_TRACE_ACTION_TAGS);
export type DecisionTraceActionTag = z.infer<typeof DecisionTraceActionTagSchema>;

export const DECISION_GATE_STAGES = [
  "TRIGGER",
  "SYSTEM_HEALTH",
  "REGIME",
  "STRUCTURE",
  "SIZING",
  "OUTPUT",
] as const;
export const DecisionGateStageSchema = z.enum(DECISION_GATE_STAGES);
export type DecisionGateStage = z.infer<typeof DecisionGateStageSchema>;

export const DECISION_GATE_STATUSES = ["PASS", "WARN", "BLOCK", "SKIP"] as const;
export const DecisionGateStatusSchema = z.enum(DECISION_GATE_STATUSES);
export type DecisionGateStatus = z.infer<typeof DecisionGateStatusSchema>;

export const DECISION_TRACE_SETUP_DIRECTIONS = ["long", "short"] as const;
export const DecisionTraceSetupDirectionSchema = z.enum(DECISION_TRACE_SETUP_DIRECTIONS);
export type DecisionTraceSetupDirection = z.infer<typeof DecisionTraceSetupDirectionSchema>;

export const DECISION_TRACE_MAX_GATES = 6;
export const DECISION_TRACE_SUMMARY_MAX_LEN = 240;
export const DECISION_TRACE_DETAIL_MAX_LEN = 500;
export const DECISION_TRACE_REJECTION_REASON_MAX_LEN = 240;

export const DecisionGateRecordSchema = z
  .object({
    stage: DecisionGateStageSchema,
    status: DecisionGateStatusSchema,
    summary: z.string().trim().min(1).max(DECISION_TRACE_SUMMARY_MAX_LEN),
    detail: z.string().trim().min(1).max(DECISION_TRACE_DETAIL_MAX_LEN).optional(),
  })
  .strict();
export type DecisionGateRecord = z.infer<typeof DecisionGateRecordSchema>;

export const DecisionConsideredSetupSchema = z
  .object({
    direction: DecisionTraceSetupDirectionSchema,
    entryPrice: DecimalStrSchema,
    stopLossPrice: DecimalStrSchema,
    targetPrice: DecimalStrSchema,
    rewardToRisk: DecimalStrSchema,
    minRequiredRR: DecimalStrSchema.optional(),
    rejectionReason: z
      .string()
      .trim()
      .min(1)
      .max(DECISION_TRACE_REJECTION_REASON_MAX_LEN)
      .optional(),
  })
  .strict();
export type DecisionConsideredSetup = z.infer<typeof DecisionConsideredSetupSchema>;

export const DecisionOpsSummarySchema = z
  .object({
    readCalls: z.number().int().nonnegative().optional(),
    snapshotFrozen: z.boolean().optional(),
    overlaysUpserted: z.number().int().nonnegative().optional(),
    overlaysDeactivated: z.number().int().nonnegative().optional(),
    alertsUpserted: z.number().int().nonnegative().optional(),
    alertsControlled: z.number().int().nonnegative().optional(),
    previewSizingCalled: z.number().int().nonnegative().optional(),
    ordersSubmitted: z.number().int().nonnegative().optional(),
    toolErrors: z.number().int().nonnegative().optional(),
  })
  .strict();
export type DecisionOpsSummary = z.infer<typeof DecisionOpsSummarySchema>;

export const DecisionTraceSchema = z
  .object({
    actionTag: DecisionTraceActionTagSchema,
    gates: z
      .array(DecisionGateRecordSchema)
      .max(DECISION_TRACE_MAX_GATES)
      .superRefine((gates, ctx) => {
        const seen = new Set<DecisionGateStage>();
        for (let i = 0; i < gates.length; i += 1) {
          const stage = gates[i]!.stage;
          if (seen.has(stage)) {
            ctx.addIssue({
              code: "custom",
              path: [i, "stage"],
              message: `Duplicate gate stage: ${stage}`,
            });
          } else {
            seen.add(stage);
          }
        }
      }),
    consideredSetup: DecisionConsideredSetupSchema.optional(),
    opsSummary: DecisionOpsSummarySchema.optional(),
  })
  .strict();
export type DecisionTrace = z.infer<typeof DecisionTraceSchema>;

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
  decisionTrace: DecisionTraceSchema.optional(),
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
  decisionTrace: DecisionTraceSchema.optional(),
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
