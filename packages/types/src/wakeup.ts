import { z } from "zod";
import { DecimalStrSchema, TimeframeSchema } from "./market.js";
import { ChartOverlayKindSchema, OutputSourceSchema } from "./overlay.js";
import {
  InstanceParamsMapSchema,
  PluginInstanceDescriptorSchema,
  SnapshotPluginContextEntrySchema,
} from "./pit.js";

import {
  ANALYSIS_MODES,
  AnalysisModeSchema,
  type AnalysisMode,
} from "./output-source.js";

export { ANALYSIS_MODES, AnalysisModeSchema, type AnalysisMode };

export const WAKEUP_SOURCES = ["HUMAN", "SCRIPT"] as const;
export const WakeupSourceSchema = z.enum(WAKEUP_SOURCES);
export type WakeupSource = z.infer<typeof WakeupSourceSchema>;

export const WAKEUP_STATUSES = [
  "WAITING_AGENT",
  "READ_BY_AGENT",
  "COMPLETED",
] as const;
export const WakeupStatusSchema = z.enum(WAKEUP_STATUSES);
export type WakeupStatus = z.infer<typeof WakeupStatusSchema>;

export const WAKEUP_ANCHOR_KINDS = ["single_bar", "bar_range", "overlay"] as const;
export const WakeupAnchorKindSchema = z.enum(WAKEUP_ANCHOR_KINDS);
export type WakeupAnchorKind = z.infer<typeof WakeupAnchorKindSchema>;

const focus = z.object({
  kind: z.enum(["climate", "resonance", "breach"]),
  summary: z.string().trim().min(1),
  signalNames: z.array(z.string()).optional(),
  anchorTs: z.number().int().nonnegative(),
}).optional();

export const WakeupAnchorSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("single_bar"),
    focus,
    startTs: z.number().int().nonnegative(),
    endTs: z.number().int().nonnegative(),
    barCount: z.literal(1).optional(),
    price: DecimalStrSchema.optional(),
    label: z.string().min(1),
  }),
  z.object({
    kind: z.literal("bar_range"),
    focus,
    startTs: z.number().int().nonnegative(),
    endTs: z.number().int().nonnegative(),
    barCount: z.number().int().positive().optional(),
    label: z.string().min(1),
  }),
  z.object({
    kind: z.literal("overlay"),
    focus,
    overlayId: z.string().min(1),
    overlayTitle: z.string().min(1),
    overlaySource: OutputSourceSchema,
    overlayKind: ChartOverlayKindSchema.optional(),
    startTs: z.number().int().nonnegative(),
    endTs: z.number().int().nonnegative(),
    price: DecimalStrSchema.optional(),
    label: z.string().min(1),
  }),
]);

export type WakeupAnchor = z.infer<typeof WakeupAnchorSchema>;

export const WakeupBatchHitSchema = z.object({
  triggerId: z.string().min(1),
  instrumentId: z.string().min(1),
  snapshotId: z.string().min(1),
  triggerPrice: DecimalStrSchema,
  tsTriggered: z.number().int().nonnegative(),
  message: z.string().min(1),
});

export type WakeupBatchHit = z.infer<typeof WakeupBatchHitSchema>;

export const WakeupEventSchema = z.object({
  wakeupId: z.string().min(1),
  seq: z.number().int().positive().optional(),
  source: WakeupSourceSchema,
  instrumentId: z.string().min(1),
  timeframe: TimeframeSchema,
  snapshotId: z.string().min(1),
  cutoffTs: z.number().int().nonnegative(),
  analysisMode: AnalysisModeSchema,
  anchor: WakeupAnchorSchema,
  note: z.string().optional(),
  status: WakeupStatusSchema,
  alertId: z.string().min(1).optional(),
  triggerId: z.string().min(1).optional(),
  watchlistAlertId: z.string().min(1).optional(),
  batchId: z.string().min(1).optional(),
  batchHits: z.array(WakeupBatchHitSchema).min(1).optional(),
  suppressedCount: z.number().int().nonnegative().optional(),
  createdTs: z.number().int().nonnegative(),
  updatedTs: z.number().int().nonnegative(),
  readTs: z.number().int().nonnegative().optional(),
  completedTs: z.number().int().nonnegative().optional(),
  readBy: z.string().min(1).optional(),
  completedBy: z.string().min(1).optional(),
  resultSummary: z.string().optional(),
  conclusionId: z.string().min(1).optional(),
  closedWithoutConclusion: z.boolean().optional(),
});

export type WakeupEvent = z.infer<typeof WakeupEventSchema>;

export const WakeupFocusStatusSchema = z.enum(["IDLE", ...WAKEUP_STATUSES]);
export type WakeupFocusStatus = z.infer<typeof WakeupFocusStatusSchema>;

export interface WakeupFocusState {
  readonly status: WakeupFocusStatus;
  readonly activeWakeup: WakeupEvent | null;
  readonly waitingCount: number;
}

export const TriggerWakeupInputSchema = z.object({
  instrumentId: z.string().min(1),
  timeframe: TimeframeSchema,
  analysisMode: AnalysisModeSchema,
  anchor: WakeupAnchorSchema,
  cutoffTs: z.number().int().nonnegative().optional(),
  snapshotId: z.string().min(1).optional(),
  note: z.string().optional(),
  pluginContext: z.array(SnapshotPluginContextEntrySchema).readonly().optional(),
  pluginInstances: z.array(PluginInstanceDescriptorSchema).readonly().optional(),
  instanceParams: InstanceParamsMapSchema.optional(),
});

export type TriggerWakeupInput = z.infer<typeof TriggerWakeupInputSchema>;

export interface TriggerWakeupResult {
  readonly wakeup: WakeupEvent;
  readonly snapshotId: string;
  readonly webhookQueued: boolean;
}

export const UpdateWakeupStatusInputSchema = z.object({
  status: z.enum(["READ_BY_AGENT", "COMPLETED"]),
  resultSummary: z.string().optional(),
  conclusionId: z.string().trim().min(1).optional(),
  closeWithoutConclusion: z.boolean().optional(),
});

export type UpdateWakeupStatusInput = z.infer<typeof UpdateWakeupStatusInputSchema>;

export const WebhookConfigSchema = z.object({
  enabled: z.boolean(),
  targetUrl: z.string(),
  timeoutMs: z.number().int().positive().optional(),
  updatedTs: z.number().int().nonnegative(),
});

export type WebhookConfig = z.infer<typeof WebhookConfigSchema>;

export const SetWebhookConfigInputSchema = z.object({
  enabled: z.boolean(),
  targetUrl: z.string(),
  timeoutMs: z.number().int().positive().optional(),
});

export type SetWebhookConfigInput = z.infer<typeof SetWebhookConfigInputSchema>;

export const WEBHOOK_DELIVERY_STATUSES = ["DELIVERED", "FAILED"] as const;
export const WebhookDeliveryStatusSchema = z.enum(WEBHOOK_DELIVERY_STATUSES);
export type WebhookDeliveryStatus = z.infer<typeof WebhookDeliveryStatusSchema>;

export const WebhookDeliveryRecordSchema = z.object({
  deliveryId: z.string().min(1),
  wakeupId: z.string().min(1),
  targetUrl: z.string().min(1),
  status: WebhookDeliveryStatusSchema,
  statusCode: z.number().int().positive().optional(),
  error: z.string().optional(),
  attemptedTs: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
});

export type WebhookDeliveryRecord = z.infer<typeof WebhookDeliveryRecordSchema>;

export interface WebhookState {
  readonly config: WebhookConfig;
  readonly deliveries: readonly WebhookDeliveryRecord[];
}
