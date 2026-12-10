import { z } from "zod";
import { BarRecordSchema, DecimalStrSchema, TimeframeSchema } from "./market.js";
import { OutputSourceSchema, type OutputSource } from "./overlay.js";

export const ALERT_CONDITION_KINDS = [
  "price_cross_above",
  "price_cross_below",
  "overlay_touch",
  "plugin_signal",
  "indicator_condition",
] as const;

export const AlertConditionKindSchema = z.enum(ALERT_CONDITION_KINDS);
export type AlertConditionKind = z.infer<typeof AlertConditionKindSchema>;

export const INDICATOR_CONDITION_OPERATORS = [
  "cross_above",
  "cross_below",
  "gt",
  "lt",
] as const;
export const IndicatorConditionOperatorSchema = z.enum(INDICATOR_CONDITION_OPERATORS);
export type IndicatorConditionOperator = z.infer<typeof IndicatorConditionOperatorSchema>;

export const INDICATOR_PRICE_FIELDS = ["open", "high", "low", "close"] as const;
export const IndicatorPriceFieldSchema = z.enum(INDICATOR_PRICE_FIELDS);
export type IndicatorPriceField = z.infer<typeof IndicatorPriceFieldSchema>;

export const IndicatorOperandSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("constant"),
    value: DecimalStrSchema,
  }),
  z.object({
    kind: z.literal("price"),
    field: IndicatorPriceFieldSchema,
  }),
  z.object({
    kind: z.literal("series"),
    pluginId: z.string().min(1),
    seriesKey: z.string().min(1),
    params: z.record(z.string(), z.unknown()),
  }),
]);
export type IndicatorOperand = z.infer<typeof IndicatorOperandSchema>;

export const IndicatorAlertConditionSchema = z.object({
  kind: z.literal("indicator_condition"),
  lhs: IndicatorOperandSchema,
  op: IndicatorConditionOperatorSchema,
  rhs: IndicatorOperandSchema,
  evaluationMode: z.literal("on_bar_close"),
});
export type IndicatorAlertCondition = z.infer<typeof IndicatorAlertConditionSchema>;

export const ALERT_RULE_STATUSES = ["active", "paused", "deactivated"] as const;
export const AlertRuleStatusSchema = z.enum(ALERT_RULE_STATUSES);
export type AlertRuleStatus = z.infer<typeof AlertRuleStatusSchema>;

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
  IndicatorAlertConditionSchema,
]);

export type AlertCondition = z.infer<typeof AlertConditionSchema>;

export const AlertRuleSchema = z.object({
  alertId: z.string().min(1),
  instrumentId: z.string().min(1),
  timeframe: TimeframeSchema,
  name: z.string().min(1),
  condition: AlertConditionSchema,
  source: OutputSourceSchema.optional(),
  status: AlertRuleStatusSchema.optional(),
  enabled: z.boolean(),
  cooldownMs: z.number().int().nonnegative(),
  snapshotId: z.string().min(1).optional(),
  actorId: z.string().min(1).optional(),
  traceRef: z.string().min(1).optional(),
  createdTs: z.number().int().nonnegative(),
  updatedTs: z.number().int().nonnegative(),
});

export type AlertRule = z.infer<typeof AlertRuleSchema>;

export function resolveAlertSource(rule: Pick<AlertRule, "source">): OutputSource {
  return rule.source ?? "HUMAN";
}

export function resolveAlertStatus(
  rule: Pick<AlertRule, "status" | "enabled">,
): AlertRuleStatus {
  if (rule.status !== undefined) {
    return rule.status;
  }
  return rule.enabled ? "active" : "paused";
}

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
