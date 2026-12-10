import { z } from "zod";
import { IndicatorAlertConditionSchema } from "./alert.js";
import {
  DecimalStrSchema,
  ResearchCoverageWarningSchema,
  TimeframeSchema,
} from "./market.js";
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
