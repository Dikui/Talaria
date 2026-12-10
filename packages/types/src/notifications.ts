import { z } from "zod";

export const NOTIFICATION_DOMAINS = [
  "trading_alerts",
  "ai_updates",
  "system_health",
] as const;
export const NotificationDomainSchema = z.enum(NOTIFICATION_DOMAINS);
export type NotificationDomain = z.infer<typeof NotificationDomainSchema>;

export const DESKTOP_DOMAIN_MODES = ["on", "silent", "off"] as const;
export const DesktopDomainModeSchema = z.enum(DESKTOP_DOMAIN_MODES);
export type DesktopDomainMode = z.infer<typeof DesktopDomainModeSchema>;

export const NOTIFICATION_HEALTH_MIN_SEVERITIES = ["warn", "error", "critical"] as const;
export const NotificationHealthMinSeveritySchema = z.enum(NOTIFICATION_HEALTH_MIN_SEVERITIES);
export type NotificationHealthMinSeverity = z.infer<typeof NotificationHealthMinSeveritySchema>;

export const DesktopNotificationDomainsSchema = z.object({
  trading_alerts: DesktopDomainModeSchema,
  ai_updates: DesktopDomainModeSchema,
  system_health: DesktopDomainModeSchema,
});
export type DesktopNotificationDomains = z.infer<typeof DesktopNotificationDomainsSchema>;

export const DesktopNotificationConfigSchema = z.object({
  enabled: z.boolean(),
  domains: DesktopNotificationDomainsSchema,
  minHealthSeverity: NotificationHealthMinSeveritySchema,
  distinctSounds: z.boolean(),
  updatedTs: z.number().int().nonnegative(),
});
export type DesktopNotificationConfig = z.infer<typeof DesktopNotificationConfigSchema>;

export const DEFAULT_DESKTOP_NOTIFICATION_CONFIG: DesktopNotificationConfig = {
  enabled: true,
  domains: {
    trading_alerts: "on",
    ai_updates: "on",
    system_health: "on",
  },
  minHealthSeverity: "error",
  distinctSounds: true,
  updatedTs: 0,
};

export const UpdateDesktopNotificationConfigInputSchema = z.object({
  enabled: z.boolean().optional(),
  domains: DesktopNotificationDomainsSchema.partial().optional(),
  minHealthSeverity: NotificationHealthMinSeveritySchema.optional(),
  distinctSounds: z.boolean().optional(),
});
export type UpdateDesktopNotificationConfigInput = z.infer<
  typeof UpdateDesktopNotificationConfigInputSchema
>;

export const WEBHOOK_RECEIVER_FORMATS = [
  "generic",
  "feishu",
  "dingtalk",
  "telegram",
  "slack",
  "discord",
] as const;
export const WebhookReceiverFormatSchema = z.enum(WEBHOOK_RECEIVER_FORMATS);
export type WebhookReceiverFormat = z.infer<typeof WebhookReceiverFormatSchema>;

export const WebhookNotificationReceiverSchema = z.object({
  receiverId: z.string().min(1),
  name: z.string().min(1),
  enabled: z.boolean(),
  format: WebhookReceiverFormatSchema.default("generic"),
  targetUrl: z.string().min(1),
  chatId: z.string().min(1).optional(),
  domains: z.array(NotificationDomainSchema),
  minHealthSeverity: NotificationHealthMinSeveritySchema,
  notifyOnResolved: z.boolean().default(false),
  timeoutMs: z.number().int().positive(),
  createdTs: z.number().int().nonnegative(),
  updatedTs: z.number().int().nonnegative(),
});
export type WebhookNotificationReceiver = z.infer<typeof WebhookNotificationReceiverSchema>;

export const UpsertNotificationReceiverInputSchema = z.object({
  name: z.string().trim().min(1),
  enabled: z.boolean(),
  format: WebhookReceiverFormatSchema.optional(),
  targetUrl: z.string().trim().min(1),
  chatId: z.string().trim().optional(),
  domains: z.array(NotificationDomainSchema),
  minHealthSeverity: NotificationHealthMinSeveritySchema.optional(),
  notifyOnResolved: z.boolean().optional(),
  timeoutMs: z.number().int().positive().optional(),
});
export type UpsertNotificationReceiverInput = z.infer<
  typeof UpsertNotificationReceiverInputSchema
>;

export const NOTIFICATION_DELIVERY_STATUSES = ["DELIVERED", "FAILED"] as const;
export const NotificationDeliveryStatusSchema = z.enum(NOTIFICATION_DELIVERY_STATUSES);
export type NotificationDeliveryStatus = z.infer<typeof NotificationDeliveryStatusSchema>;

export const NotificationDeliveryRecordSchema = z.object({
  deliveryId: z.string().min(1),
  receiverId: z.string().min(1),
  receiverName: z.string().min(1),
  domain: NotificationDomainSchema,
  eventType: z.string().min(1),
  targetUrl: z.string().min(1),
  status: NotificationDeliveryStatusSchema,
  statusCode: z.number().int().positive().optional(),
  error: z.string().optional(),
  attemptedTs: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
});
export type NotificationDeliveryRecord = z.infer<typeof NotificationDeliveryRecordSchema>;

export const NotificationRoutingStateSchema = z.object({
  desktop: DesktopNotificationConfigSchema,
  receivers: z.array(WebhookNotificationReceiverSchema),
  deliveries: z.array(NotificationDeliveryRecordSchema),
});
export type NotificationRoutingState = z.infer<typeof NotificationRoutingStateSchema>;

export const TestNotificationReceiverInputSchema = z.object({
  domain: NotificationDomainSchema.optional(),
});
export type TestNotificationReceiverInput = z.infer<
  typeof TestNotificationReceiverInputSchema
>;

export const TestNotificationReceiverResultSchema = z.object({
  delivery: NotificationDeliveryRecordSchema,
  state: NotificationRoutingStateSchema,
});
export type TestNotificationReceiverResult = z.infer<
  typeof TestNotificationReceiverResultSchema
>;
