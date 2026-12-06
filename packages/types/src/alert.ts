import { z } from "zod";
import { BarRecordSchema, DecimalStrSchema, TimeframeSchema } from "./market.js";

export const ALERT_CONDITION_KINDS = [
  "price_cross_above",
  "price_cross_below",
  "overlay_touch",
  "plugin_signal",
] as const;

export const AlertConditionKindSchema = z.enum(ALERT_CONDITION_KINDS);
export type AlertConditionKind = z.infer<typeof AlertConditionKindSchema>;

export const AlertConditionSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("price_cross_above"),
    threshold: DecimalStrSchema,
  }),
  z.object({
    kind: z.literal("price_cross_below"),
    threshold: DecimalStrSchema,
  }),
  z.object({
    kind: z.literal("overlay_touch"),
    overlayId: z.string().min(1),
    toleranceTicks: z.number().int().nonnegative().optional(),
  }),
  z.object({
    kind: z.literal("plugin_signal"),
    pluginId: z.string().min(1),
    signalName: z.string().min(1),
  }),
]);

export type AlertCondition = z.infer<typeof AlertConditionSchema>;

export const AlertRuleSchema = z.object({
  alertId: z.string().min(1),
  instrumentId: z.string().min(1),
  timeframe: TimeframeSchema,
  name: z.string().min(1),
  condition: AlertConditionSchema,
  enabled: z.boolean(),
  cooldownMs: z.number().int().nonnegative(),
  createdTs: z.number().int().nonnegative(),
  updatedTs: z.number().int().nonnegative(),
});

export type AlertRule = z.infer<typeof AlertRuleSchema>;

export const AlertTriggerEventSchema = z.object({
  triggerId: z.string().min(1),
  alertId: z.string().min(1),
  instrumentId: z.string().min(1),
  timeframe: TimeframeSchema,
  snapshotId: z.string().min(1),
  triggerPrice: DecimalStrSchema,
  tsTriggered: z.number().int().nonnegative(),
  message: z.string().min(1),
  overlayId: z.string().min(1).optional(),
  pluginId: z.string().min(1).optional(),
  triggerBar: BarRecordSchema.optional(),
  prevClose: DecimalStrSchema.optional(),
});

export type AlertTriggerEvent = z.infer<typeof AlertTriggerEventSchema>;
