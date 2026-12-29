import { z } from "zod";
import { TradePlanPayloadSchema } from "./execution.js";
import { ChartOverlayGeometrySchema, OutputSourceSchema } from "./overlay.js";

export const PRINCIPALS = ["HUMAN", "EXTERNAL_AGENT", "RESEARCH_SCRIPT"] as const;
export const PrincipalSchema = z.enum(PRINCIPALS);
export type Principal = z.infer<typeof PrincipalSchema>;

export const AUDIT_PRINCIPALS = [...PRINCIPALS, "ANONYMOUS"] as const;
export const AuditPrincipalSchema = z.enum(AUDIT_PRINCIPALS);
export type AuditPrincipal = z.infer<typeof AuditPrincipalSchema>;

export const AUDIT_DECISIONS = ["ALLOW", "DENY"] as const;
export const AuditDecisionSchema = z.enum(AUDIT_DECISIONS);
export type AuditDecision = z.infer<typeof AuditDecisionSchema>;

export const AuditRecordSchema = z.object({
  requestId: z.string().min(1),
  tsUtc: z.number().int().nonnegative(),
  principal: AuditPrincipalSchema,
  actorId: z.string().min(1),
  action: z.string().min(1),
  resource: z.string().min(1),
  snapshotId: z.string().min(1).nullable(),
  decision: AuditDecisionSchema,
  reason: z.string().min(1),
});

export type AuditRecord = z.infer<typeof AuditRecordSchema>;

export const PROPOSAL_DRAFT_KINDS = ["chart_overlay", "market_brief", "trade_plan"] as const;
export const ProposalDraftKindSchema = z.enum(PROPOSAL_DRAFT_KINDS);
export type ProposalDraftKind = z.infer<typeof ProposalDraftKindSchema>;

export const PROPOSAL_DRAFT_STATUSES = [
  "PENDING_REVIEW",
  "APPROVED",
  "REJECTED",
  "EXPIRED",
] as const;
export const ProposalDraftStatusSchema = z.enum(PROPOSAL_DRAFT_STATUSES);
export type ProposalDraftStatus = z.infer<typeof ProposalDraftStatusSchema>;

export const ProposalDraftPayloadSchema = z.union([
  ChartOverlayGeometrySchema,
  z.object({
    summary: z.string().min(1),
    keyFindings: z.array(z.string().min(1)),
  }),
  TradePlanPayloadSchema,
  z.record(z.string(), z.unknown()),
]);

export const ProposalDraftSchema = z.object({
  draftId: z.string().min(1),
  source: OutputSourceSchema,
  principal: PrincipalSchema,
  instrumentId: z.string().min(1),
  snapshotId: z.string().min(1),
  kind: ProposalDraftKindSchema,
  title: z.string().min(1),
  rationale: z.string().min(1),
  evidenceRefs: z.array(z.string().min(1)).min(1),
  payload: ProposalDraftPayloadSchema,
  adoptedWithHumanEdits: z.boolean().optional(),
  editedTradePlan: TradePlanPayloadSchema.optional(),
  status: ProposalDraftStatusSchema,
  version: z.number().int().positive().optional(),
  contentHash: z.string().min(1).optional(),
  executionPlanId: z.string().min(1).optional(),
  executionRoundId: z.string().min(1).optional(),
  deliberationMs: z.number().int().nonnegative().optional(),
  createdTs: z.number().int().nonnegative(),
  reviewedTs: z.number().int().nonnegative().optional(),
  reviewedBy: z.string().min(1).optional(),
  reviewNote: z.string().optional(),
});

export type ProposalDraft = z.infer<typeof ProposalDraftSchema>;

export const SYSTEM_TRADING_MODES = [
  "ANALYSIS_ONLY",
  "ACTIVE",
  "REDUCING",
  "LATCHED_STOP",
] as const;
export const SystemTradingModeSchema = z.enum(SYSTEM_TRADING_MODES);
export type SystemTradingMode = z.infer<typeof SystemTradingModeSchema>;

export const SystemTradingModeTransitionSchema = z.object({
  seq: z.number().int().positive().optional(),
  fromMode: SystemTradingModeSchema,
  toMode: SystemTradingModeSchema,
  reason: z.string().min(1),
  actorId: z.string().min(1),
  changedTs: z.number().int().nonnegative(),
});
export type SystemTradingModeTransition = z.infer<typeof SystemTradingModeTransitionSchema>;

export const SystemTradingModeIntervalSchema = z.object({
  mode: SystemTradingModeSchema,
  startTs: z.number().int().nonnegative(),
  endTs: z.number().int().nonnegative(),
  reason: z.string().min(1),
  actorId: z.string().min(1),
});
export type SystemTradingModeInterval = z.infer<typeof SystemTradingModeIntervalSchema>;

export interface SystemTradingModeIntervalQuery {
  readonly fromTs: number;
  readonly toTs: number;
}

export type GatewayAction =
  | "snapshot.read"
  | "core.read"
  | "execution.read"
  | "overlay.write"
  | "watchlist.write"
  | "download.write"
  | "catalog.write"
  | "draft.submit"
  | "draft.review"
  | "trade_plan.approve"
  | "paper_agent.execute"
  | "paper_agent.intervene"
  | "execution.intervene"
  | "execution.mode.set"
  | "execution.account.write"
  | "execution.reconcile"
  | "research.scan"
  | "research.backtest"
  | "stop.latch"
  | "stop.release";
