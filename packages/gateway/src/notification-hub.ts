import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_DESKTOP_NOTIFICATION_CONFIG,
  DesktopNotificationConfigSchema,
  NOTIFICATION_DOMAINS,
  NOOP_HEALTH_REPORTER,
  NotificationDeliveryRecordSchema,
  NotificationDomainSchema,
  NotificationRoutingStateSchema,
  UpdateDesktopNotificationConfigInputSchema,
  UpsertNotificationReceiverInputSchema,
  WEBHOOK_RECEIVER_FORMATS,
  WebhookNotificationReceiverSchema,
  resolveAlertSource,
  resolveAlertStatus,
  resolveWatchlistAlertSource,
  resolveWatchlistAlertStatus,
  type AnomalySeverity,
  type CoreEvent,
  type DesktopNotificationConfig,
  type HealthReporter,
  type NotificationDeliveryRecord,
  type NotificationDomain,
  type NotificationHealthMinSeverity,
  type NotificationRoutingState,
  type SystemAnomalyRecord,
  type TestNotificationReceiverInput,
  type TestNotificationReceiverResult,
  type UpdateDesktopNotificationConfigInput,
  type UpsertNotificationReceiverInput,
  type WebhookNotificationReceiver,
  type WebhookReceiverFormat,
} from "@talaria/types";
import { sanitizeWebhookUrlForAudit } from "./wakeup-hub.js";

const META_DESKTOP_CONFIG = "desktop_config_json";
const DEFAULT_RECEIVER_TIMEOUT_MS = 5_000;
const MIN_RECEIVER_TIMEOUT_MS = 500;
const MAX_RECEIVER_TIMEOUT_MS = 30_000;
const DEFAULT_ANOMALY_COOLDOWN_MS = 300_000;
const DELIVERY_RETENTION_LIMIT = 200;
const MAX_SEEN_IDS = 2_000;
const WEBHOOK_FAILURE_ANOMALY_THRESHOLD = 3;
const NOTIFICATION_WEBHOOK_COMPONENT_ID = "gateway:notification_webhook";
const NOTIFICATION_WEBHOOK_ANOMALY_CODE = "GATEWAY_NOTIFICATION_WEBHOOK_FAILED";

const SEVERITY_RANK: Readonly<Record<AnomalySeverity, number>> = {
  info: 0,
  warn: 1,
  error: 2,
  critical: 3,
};

const HANDLED_NOTIFICATION_EVENT_TYPES = new Set<CoreEvent["type"]>([
  "alert.triggered",
  "watchlist_alert.triggered",
  "overlay.updated",
  "briefing.updated",
  "alert.updated",
  "watchlist_alert.updated",
  "wakeup.updated",
  "plugin.reloaded",
  "system.anomaly",
  "system.mode_changed",
  "execution.round_updated",
  "execution.journal_recorded",
]);

interface NotificationPayloadEnvelope {
  readonly schema: "talaria.notification.v1";
  readonly domain: NotificationDomain;
  readonly eventType: string;
  readonly tsUtc: number;
  readonly severity?: AnomalySeverity;
  readonly title: string;
  readonly message: string;
  readonly data: unknown;
  readonly receiver?: {
    readonly receiverId: string;
    readonly name: string;
  };
}

interface NotificationReceiverRow {
  readonly receiver_id: string;
  readonly name: string;
  readonly enabled: number;
  readonly format: string;
  readonly target_url: string;
  readonly chat_id: string | null;
  readonly domains_json: string;
  readonly min_health_severity: string;
  readonly notify_on_resolved: number;
  readonly timeout_ms: number;
  readonly created_ts: number;
  readonly updated_ts: number;
}

interface NotificationDeliveryRow {
  readonly seq: number;
  readonly delivery_id: string;
  readonly receiver_id: string;
  readonly receiver_name: string;
  readonly domain: string;
  readonly event_type: string;
  readonly target_url: string;
  readonly status: string;
  readonly status_code: number | null;
  readonly error: string | null;
  readonly attempted_ts: number;
  readonly duration_ms: number;
}

interface ReceiverAnomalyState {
  readonly severity?: AnomalySeverity;
  readonly lastNotifiedTs?: number;
}

export class NotificationValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotificationValidationError";
  }
}

export class NotificationReceiverNotFoundError extends Error {
  constructor(receiverId: string) {
    super(`Notification receiver not found: ${receiverId}`);
    this.name = "NotificationReceiverNotFoundError";
  }
}

export interface NotificationHubOptions {
  readonly db: DatabaseSync;
  readonly now?: () => number;
  readonly emitEvent?: (event: CoreEvent) => void;
  readonly webhookFetch?: typeof fetch;
  readonly healthReporter?: HealthReporter;
  readonly anomalyCooldownMs?: number;
  readonly onDeliveryAudit?: (delivery: NotificationDeliveryRecord) => void;
}

export function validateNotificationReceiverUrl(rawUrl: string): string {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) {
    throw new NotificationValidationError("Notification receiver targetUrl is required");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new NotificationValidationError(`Invalid notification receiver targetUrl: ${trimmed}`);
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    throw new NotificationValidationError(
      `Notification receiver targetUrl must use http: or https: with a host, got ${trimmed}`,
    );
  }
  return parsed.toString();
}

function normalizeDomains(domains: readonly NotificationDomain[]): NotificationDomain[] {
  const seen = new Set<NotificationDomain>();
  const out: NotificationDomain[] = [];
  for (const raw of domains) {
    const parsed = NotificationDomainSchema.safeParse(raw);
    if (!parsed.success) {
      throw new NotificationValidationError(`Invalid notification domain: ${String(raw)}`);
    }
    if (!seen.has(parsed.data)) {
      seen.add(parsed.data);
      out.push(parsed.data);
    }
  }
  return out;
}

function clampTimeoutMs(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) {
    return DEFAULT_RECEIVER_TIMEOUT_MS;
  }
  return Math.min(MAX_RECEIVER_TIMEOUT_MS, Math.max(MIN_RECEIVER_TIMEOUT_MS, Math.trunc(timeoutMs)));
}

function isSelfNotificationAnomaly(anomaly: SystemAnomalyRecord): boolean {
  if (anomaly.code === NOTIFICATION_WEBHOOK_ANOMALY_CODE) {
    return true;
  }
  if (anomaly.metadata?.componentId === NOTIFICATION_WEBHOOK_COMPONENT_ID) {
    return true;
  }
  return anomaly.streamKey?.startsWith(NOTIFICATION_WEBHOOK_COMPONENT_ID) ?? false;
}

function addBoundedId(set: Set<string>, id: string): boolean {
  if (set.has(id)) {
    return false;
  }
  set.add(id);
  while (set.size > MAX_SEEN_IDS) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
  return true;
}

function rowToReceiver(row: NotificationReceiverRow): WebhookNotificationReceiver {
  const parsedDomains = JSON.parse(row.domains_json) as unknown;
  const formatCandidate = WEBHOOK_RECEIVER_FORMATS.includes(row.format as WebhookReceiverFormat)
    ? (row.format as WebhookReceiverFormat)
    : "generic";
  return WebhookNotificationReceiverSchema.parse({
    receiverId: row.receiver_id,
    name: row.name,
    enabled: row.enabled === 1,
    format: formatCandidate,
    targetUrl: row.target_url,
    ...(row.chat_id ? { chatId: row.chat_id } : {}),
    domains: Array.isArray(parsedDomains) ? parsedDomains : [],
    minHealthSeverity: row.min_health_severity as NotificationHealthMinSeverity,
    notifyOnResolved: row.notify_on_resolved === 1,
    timeoutMs: row.timeout_ms,
    createdTs: row.created_ts,
    updatedTs: row.updated_ts,
  });
}

export function formatNotificationWebhookBody(
  receiver: WebhookNotificationReceiver,
  envelope: NotificationPayloadEnvelope,
): unknown {
  const domainTag = `[Talaria · ${envelope.domain}]`;
  const textBody = `${domainTag} ${envelope.title}\n${envelope.message}`;
  switch (receiver.format) {
    case "feishu":
      return {
        msg_type: "text",
        content: {
          text: textBody,
        },
      };
    case "dingtalk":
      return {
        msgtype: "text",
        text: {
          content: textBody,
        },
      };
    case "telegram":
      return {
        ...(receiver.chatId ? { chat_id: receiver.chatId } : {}),
        text: textBody,
      };
    case "slack":
      return {
        text: `*${domainTag} ${envelope.title}*\n${envelope.message}`,
      };
    case "discord":
      return {
        content: `**${domainTag} ${envelope.title}**\n${envelope.message}`,
      };
    case "generic":
    default:
      return envelope;
  }
}

export function validateProviderWebhookResponse(
  format: WebhookReceiverFormat,
  rawBody: string,
): string | null {
  if (format === "generic") {
    return null;
  }
  const trimmed = rawBody.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith("{")) {
    let parsed: Record<string, unknown>;
    try {
      const candidate = JSON.parse(trimmed) as unknown;
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
        return null;
      }
      parsed = candidate as Record<string, unknown>;
    } catch {
      return null;
    }
    if (format === "feishu") {
      const code =
        typeof parsed.code === "number"
          ? parsed.code
          : typeof parsed.StatusCode === "number"
            ? parsed.StatusCode
            : undefined;
      if (code !== undefined && code !== 0) {
        const msg =
          typeof parsed.msg === "string"
            ? parsed.msg
            : typeof parsed.StatusMessage === "string"
              ? parsed.StatusMessage
              : "unknown error";
        return `Feishu error ${code}: ${msg}`;
      }
      return null;
    }
    if (format === "dingtalk") {
      if (typeof parsed.errcode === "number" && parsed.errcode !== 0) {
        const msg = typeof parsed.errmsg === "string" ? parsed.errmsg : "unknown error";
        return `DingTalk error ${parsed.errcode}: ${msg}`;
      }
      return null;
    }
    if (format === "telegram") {
      if (parsed.ok === false) {
        const code = typeof parsed.error_code === "number" ? ` ${parsed.error_code}` : "";
        const desc = typeof parsed.description === "string" ? parsed.description : "unknown error";
        return `Telegram error${code}: ${desc}`;
      }
      return null;
    }
    if (format === "slack") {
      if (parsed.ok === false) {
        const err = typeof parsed.error === "string" ? parsed.error : "unknown error";
        return `Slack error: ${err}`;
      }
      return null;
    }
  } else if (format === "slack" && trimmed.toLowerCase() !== "ok") {
    return `Slack error: ${trimmed}`;
  }
  return null;
}

function rowToDelivery(row: NotificationDeliveryRow): NotificationDeliveryRecord {
  return NotificationDeliveryRecordSchema.parse({
    deliveryId: row.delivery_id,
    receiverId: row.receiver_id,
    receiverName: row.receiver_name,
    domain: row.domain,
    eventType: row.event_type,
    targetUrl: row.target_url,
    status: row.status,
    ...(row.status_code !== null ? { statusCode: row.status_code } : {}),
    ...(row.error !== null ? { error: row.error } : {}),
    attemptedTs: row.attempted_ts,
    durationMs: row.duration_ms,
  });
}

export function initNotificationSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS notification_meta (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_ts INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS notification_receivers (
      receiver_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      format TEXT NOT NULL DEFAULT 'generic',
      target_url TEXT NOT NULL,
      chat_id TEXT,
      domains_json TEXT NOT NULL,
      min_health_severity TEXT NOT NULL CHECK (min_health_severity IN ('warn', 'error', 'critical')),
      notify_on_resolved INTEGER NOT NULL DEFAULT 0 CHECK (notify_on_resolved IN (0, 1)),
      timeout_ms INTEGER NOT NULL,
      created_ts INTEGER NOT NULL,
      updated_ts INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_notification_receivers_created
      ON notification_receivers (created_ts ASC, receiver_id ASC);

    CREATE TABLE IF NOT EXISTS notification_deliveries (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      delivery_id TEXT NOT NULL UNIQUE,
      receiver_id TEXT NOT NULL,
      receiver_name TEXT NOT NULL,
      domain TEXT NOT NULL CHECK (domain IN ('trading_alerts', 'ai_updates', 'system_health')),
      event_type TEXT NOT NULL,
      target_url TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('DELIVERED', 'FAILED')),
      status_code INTEGER,
      error TEXT,
      attempted_ts INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_notification_deliveries_ts
      ON notification_deliveries (attempted_ts DESC, seq DESC);
  `);

  const columns = db
    .prepare("PRAGMA table_info(notification_receivers)")
    .all() as Array<{ readonly name: string }>;
  const existingCols = new Set(columns.map((c) => c.name));
  if (!existingCols.has("format")) {
    db.exec("ALTER TABLE notification_receivers ADD COLUMN format TEXT NOT NULL DEFAULT 'generic'");
  }
  if (!existingCols.has("chat_id")) {
    db.exec("ALTER TABLE notification_receivers ADD COLUMN chat_id TEXT");
  }
  if (!existingCols.has("notify_on_resolved")) {
    db.exec(
      "ALTER TABLE notification_receivers ADD COLUMN notify_on_resolved INTEGER NOT NULL DEFAULT 0",
    );
  }
}

/**
 * Independent 3-domain notification router (`trading_alerts`, `ai_updates`, `system_health`)
 * managing local desktop domain preferences and multiple human-facing HTTP Webhook receivers.
 * Kept strictly separate from `WakeupHub` (External AI wakeup callbacks).
 */
export class NotificationHub {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly emitEvent?: (event: CoreEvent) => void;
  private readonly webhookFetch: typeof fetch;
  private readonly healthReporter: HealthReporter;
  private readonly anomalyCooldownMs: number;
  private readonly onDeliveryAudit?: (delivery: NotificationDeliveryRecord) => void;

  private readonly seenTriggerIds = new Set<string>();
  private readonly seenWatchlistBatchIds = new Set<string>();
  private readonly seenOverlayIds = new Set<string>();
  private readonly seenBriefingIds = new Set<string>();
  private readonly seenAlertIds = new Set<string>();
  private readonly seenWatchlistAlertIds = new Set<string>();
  private readonly seenCompletedWakeupIds = new Set<string>();
  private readonly seenPluginReloadKeys = new Set<string>();
  private readonly seenExecutionRoundTransitions = new Set<string>();
  private readonly seenJournalIds = new Set<string>();
  private readonly receiverAnomalyStates = new Map<string, ReceiverAnomalyState>();
  private readonly consecutiveFailuresByReceiver = new Map<string, number>();
  private readonly inFlightDeliveries = new Set<AbortController>();
  private cachedReceivers: WebhookNotificationReceiver[] | null = null;
  private disposed = false;

  constructor(options: NotificationHubOptions) {
    this.db = options.db;
    this.now = options.now ?? (() => Date.now());
    this.emitEvent = options.emitEvent;
    this.webhookFetch = options.webhookFetch ?? globalThis.fetch;
    this.healthReporter = options.healthReporter ?? NOOP_HEALTH_REPORTER;
    this.anomalyCooldownMs = Math.max(0, options.anomalyCooldownMs ?? DEFAULT_ANOMALY_COOLDOWN_MS);
    this.onDeliveryAudit = options.onDeliveryAudit;
    initNotificationSchema(this.db);
  }

  dispose(): void {
    this.disposed = true;
    for (const controller of Array.from(this.inFlightDeliveries)) {
      controller.abort();
    }
    this.inFlightDeliveries.clear();
  }

  getDesktopConfig(): DesktopNotificationConfig {
    const row = this.db
      .prepare("SELECT value_json FROM notification_meta WHERE key = ?")
      .get(META_DESKTOP_CONFIG) as { value_json: string } | undefined;
    if (!row) {
      return DEFAULT_DESKTOP_NOTIFICATION_CONFIG;
    }
    try {
      const parsed = DesktopNotificationConfigSchema.safeParse(JSON.parse(row.value_json) as unknown);
      if (parsed.success) {
        return parsed.data;
      }
    } catch {
      // Fall back to defaults on corrupted metadata
    }
    return DEFAULT_DESKTOP_NOTIFICATION_CONFIG;
  }

  updateDesktopConfig(input: UpdateDesktopNotificationConfigInput): NotificationRoutingState {
    const parsed = UpdateDesktopNotificationConfigInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new NotificationValidationError(parsed.error.message);
    }
    const current = this.getDesktopConfig();
    const ts = this.now();
    const nextConfig: DesktopNotificationConfig = DesktopNotificationConfigSchema.parse({
      enabled: parsed.data.enabled ?? current.enabled,
      domains: {
        trading_alerts: parsed.data.domains?.trading_alerts ?? current.domains.trading_alerts,
        ai_updates: parsed.data.domains?.ai_updates ?? current.domains.ai_updates,
        system_health: parsed.data.domains?.system_health ?? current.domains.system_health,
      },
      minHealthSeverity: parsed.data.minHealthSeverity ?? current.minHealthSeverity,
      distinctSounds: parsed.data.distinctSounds ?? current.distinctSounds,
      updatedTs: ts,
    });

    this.db
      .prepare(
        `INSERT INTO notification_meta (key, value_json, updated_ts)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_ts = excluded.updated_ts`,
      )
      .run(META_DESKTOP_CONFIG, JSON.stringify(nextConfig), ts);

    this.emitEvent?.({
      type: "notification.config_updated",
      tsUtc: ts,
      desktop: nextConfig,
    });

    return this.getState();
  }

  listReceivers(): WebhookNotificationReceiver[] {
    const rows = this.db
      .prepare(
        `SELECT receiver_id, name, enabled, format, target_url, chat_id, domains_json, min_health_severity, notify_on_resolved, timeout_ms, created_ts, updated_ts
         FROM notification_receivers
         ORDER BY created_ts ASC, receiver_id ASC`,
      )
      .all() as unknown as NotificationReceiverRow[];
    const list = rows.map(rowToReceiver);
    this.cachedReceivers = list;
    return list;
  }

  private getCachedReceivers(): WebhookNotificationReceiver[] {
    if (this.cachedReceivers !== null) {
      return this.cachedReceivers;
    }
    return this.listReceivers();
  }

  getReceiver(receiverId: string): WebhookNotificationReceiver | null {
    const row = this.db
      .prepare(
        `SELECT receiver_id, name, enabled, format, target_url, chat_id, domains_json, min_health_severity, notify_on_resolved, timeout_ms, created_ts, updated_ts
         FROM notification_receivers
         WHERE receiver_id = ?`,
      )
      .get(receiverId) as unknown as NotificationReceiverRow | undefined;
    return row ? rowToReceiver(row) : null;
  }

  createReceiver(input: UpsertNotificationReceiverInput): NotificationRoutingState {
    const normalized = this.validateReceiverInput(input);
    const ts = this.now();
    const receiver: WebhookNotificationReceiver = WebhookNotificationReceiverSchema.parse({
      receiverId: `nrx-${randomUUID()}`,
      ...normalized,
      createdTs: ts,
      updatedTs: ts,
    });

    this.db
      .prepare(
        `INSERT INTO notification_receivers (
           receiver_id, name, enabled, format, target_url, chat_id, domains_json, min_health_severity, notify_on_resolved, timeout_ms, created_ts, updated_ts
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        receiver.receiverId,
        receiver.name,
        receiver.enabled ? 1 : 0,
        receiver.format,
        receiver.targetUrl,
        receiver.chatId ?? null,
        JSON.stringify(receiver.domains),
        receiver.minHealthSeverity,
        receiver.notifyOnResolved ? 1 : 0,
        receiver.timeoutMs,
        receiver.createdTs,
        receiver.updatedTs,
      );

    this.cachedReceivers = null;
    return this.getState();
  }

  updateReceiver(receiverId: string, input: UpsertNotificationReceiverInput): NotificationRoutingState {
    const existing = this.getReceiver(receiverId);
    if (!existing) {
      throw new NotificationReceiverNotFoundError(receiverId);
    }
    const normalized = this.validateReceiverInput(input);
    const ts = this.now();
    const updated: WebhookNotificationReceiver = WebhookNotificationReceiverSchema.parse({
      receiverId: existing.receiverId,
      ...normalized,
      createdTs: existing.createdTs,
      updatedTs: ts,
    });

    this.db
      .prepare(
        `UPDATE notification_receivers
         SET name = ?,
             enabled = ?,
             format = ?,
             target_url = ?,
             chat_id = ?,
             domains_json = ?,
             min_health_severity = ?,
             notify_on_resolved = ?,
             timeout_ms = ?,
             updated_ts = ?
         WHERE receiver_id = ?`,
      )
      .run(
        updated.name,
        updated.enabled ? 1 : 0,
        updated.format,
        updated.targetUrl,
        updated.chatId ?? null,
        JSON.stringify(updated.domains),
        updated.minHealthSeverity,
        updated.notifyOnResolved ? 1 : 0,
        updated.timeoutMs,
        updated.updatedTs,
        receiverId,
      );

    this.cachedReceivers = null;
    if (!updated.enabled || updated.targetUrl !== existing.targetUrl) {
      this.consecutiveFailuresByReceiver.delete(receiverId);
      if (!updated.enabled) {
        this.healthReporter.resolveAnomaly({
          code: NOTIFICATION_WEBHOOK_ANOMALY_CODE,
          streamKey: `${NOTIFICATION_WEBHOOK_COMPONENT_ID}:${receiverId}`,
          immediate: true,
          reason: "receiver_disabled",
          ts,
        });
      }
      this.syncWebhookComponentHealth(
        ts,
        `Notification receiver "${updated.name}" ${updated.enabled ? "updated" : "disabled"}`,
      );
    }

    return this.getState();
  }

  deleteReceiver(receiverId: string): NotificationRoutingState {
    const existing = this.getReceiver(receiverId);
    if (!existing) {
      throw new NotificationReceiverNotFoundError(receiverId);
    }
    const ts = this.now();
    this.db.prepare("DELETE FROM notification_receivers WHERE receiver_id = ?").run(receiverId);
    this.cachedReceivers = null;
    this.consecutiveFailuresByReceiver.delete(receiverId);
    const prefix = `${receiverId}\0`;
    for (const key of Array.from(this.receiverAnomalyStates.keys())) {
      if (key.startsWith(prefix)) {
        this.receiverAnomalyStates.delete(key);
      }
    }
    this.healthReporter.resolveAnomaly({
      code: NOTIFICATION_WEBHOOK_ANOMALY_CODE,
      streamKey: `${NOTIFICATION_WEBHOOK_COMPONENT_ID}:${receiverId}`,
      immediate: true,
      reason: "receiver_deleted",
      ts,
    });
    this.syncWebhookComponentHealth(ts, `Notification receiver "${existing.name}" deleted`);
    return this.getState();
  }

  listDeliveries(limit = 20): NotificationDeliveryRecord[] {
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
    const rows = this.db
      .prepare(
        `SELECT seq, delivery_id, receiver_id, receiver_name, domain, event_type, target_url, status, status_code, error, attempted_ts, duration_ms
         FROM notification_deliveries
         ORDER BY seq DESC
         LIMIT ?`,
      )
      .all(safeLimit) as unknown as NotificationDeliveryRow[];
    return rows.map(rowToDelivery);
  }

  getState(deliveryLimit = 20): NotificationRoutingState {
    return NotificationRoutingStateSchema.parse({
      desktop: this.getDesktopConfig(),
      receivers: this.listReceivers(),
      deliveries: this.listDeliveries(deliveryLimit),
    });
  }

  async testReceiver(
    receiverId: string,
    input: TestNotificationReceiverInput = {},
  ): Promise<TestNotificationReceiverResult> {
    const receiver = this.getReceiver(receiverId);
    if (!receiver) {
      throw new NotificationReceiverNotFoundError(receiverId);
    }
    const requestedDomain = input.domain
      ? NotificationDomainSchema.parse(input.domain)
      : (receiver.domains[0] ?? NOTIFICATION_DOMAINS[2]);
    const ts = this.now();
    const body: NotificationPayloadEnvelope = {
      schema: "talaria.notification.v1",
      domain: requestedDomain,
      eventType: "notification.test",
      tsUtc: ts,
      receiver: {
        receiverId: receiver.receiverId,
        name: receiver.name,
      },
      title: `Talaria Test Notification · ${requestedDomain}`,
      message: `Test delivery from Talaria NotificationHub for domain "${requestedDomain}".`,
      data: {
        test: true,
        domain: requestedDomain,
      },
    };
    const delivery = await this.dispatchToReceiver(
      receiver,
      requestedDomain,
      "notification.test",
      body,
    );
    return {
      delivery,
      state: this.getState(),
    };
  }

  handleCoreEvent(event: CoreEvent): void {
    if (this.disposed) return;

    if (!HANDLED_NOTIFICATION_EVENT_TYPES.has(event.type)) {
      return;
    }

    const receivers = this.getCachedReceivers().filter((r) => r.enabled && r.domains.length > 0);
    if (receivers.length === 0) {
      return;
    }

    if (event.type === "alert.triggered") {
      if (!addBoundedId(this.seenTriggerIds, event.trigger.triggerId)) {
        return;
      }
      const subscribed = receivers.filter((r) => r.domains.includes("trading_alerts"));
      for (const receiver of subscribed) {
        this.scheduleDispatch(receiver, "trading_alerts", event.type, {
          schema: "talaria.notification.v1",
          domain: "trading_alerts",
          eventType: event.type,
          tsUtc: event.tsUtc,
          title: `Alert Triggered · ${event.trigger.instrumentId}`,
          message: `${event.trigger.message} (${event.trigger.timeframe} @ ${event.trigger.triggerPrice})`,
          data: event.trigger,
        });
      }
      return;
    }

    if (event.type === "watchlist_alert.triggered") {
      const batch = event.batch;
      if (!addBoundedId(this.seenWatchlistBatchIds, batch.batchId)) {
        return;
      }
      const subscribed = receivers.filter((r) => r.domains.includes("trading_alerts"));
      const primary = batch.hits[0]!;
      const title =
        batch.hits.length === 1
          ? `Watchlist Alert · ${primary.instrumentId}`
          : `Watchlist Alert Batch · ${batch.hits.length} symbols`;
      const message =
        batch.hits.length === 1
          ? `${batch.watchlistAlertName}: ${primary.message} (${batch.timeframe} @ ${primary.triggerPrice})`
          : batch.summaryMessage;
      for (const receiver of subscribed) {
        this.scheduleDispatch(receiver, "trading_alerts", event.type, {
          schema: "talaria.notification.v1",
          domain: "trading_alerts",
          eventType: event.type,
          tsUtc: event.tsUtc,
          title,
          message,
          data: batch,
        });
      }
      return;
    }

    if (event.type === "overlay.updated") {
      const ov = event.overlay;
      const isNew = addBoundedId(this.seenOverlayIds, ov.overlayId);
      if (!isNew || ov.source !== "AI" || !ov.active || ov.createdTs !== ov.updatedTs) {
        return;
      }
      const subscribed = receivers.filter((r) => r.domains.includes("ai_updates"));
      for (const receiver of subscribed) {
        this.scheduleDispatch(receiver, "ai_updates", event.type, {
          schema: "talaria.notification.v1",
          domain: "ai_updates",
          eventType: event.type,
          tsUtc: event.tsUtc,
          title: `New AI Overlay · ${ov.instrumentId}`,
          message: `${ov.title} (${ov.timeframe ?? "ALL"} · ${ov.kind})`,
          data: ov,
        });
      }
      return;
    }

    if (event.type === "briefing.updated") {
      const brief = event.briefing;
      const isNew = addBoundedId(this.seenBriefingIds, brief.briefingId);
      if (!isNew || brief.source !== "AI" || !brief.active || brief.createdTs !== brief.updatedTs) {
        return;
      }
      const subscribed = receivers.filter((r) => r.domains.includes("ai_updates"));
      for (const receiver of subscribed) {
        this.scheduleDispatch(receiver, "ai_updates", event.type, {
          schema: "talaria.notification.v1",
          domain: "ai_updates",
          eventType: event.type,
          tsUtc: event.tsUtc,
          title: `New AI Briefing · ${brief.instrumentId}`,
          message: brief.summary.trim() ? `${brief.title} — ${brief.summary.trim()}` : brief.title,
          data: brief,
        });
      }
      return;
    }

    if (event.type === "alert.updated") {
      const rule = event.alert;
      const isNew = addBoundedId(this.seenAlertIds, rule.alertId);
      if (
        !isNew ||
        resolveAlertSource(rule) !== "AI" ||
        resolveAlertStatus(rule) !== "active" ||
        rule.createdTs !== rule.updatedTs
      ) {
        return;
      }
      const subscribed = receivers.filter((r) => r.domains.includes("ai_updates"));
      for (const receiver of subscribed) {
        this.scheduleDispatch(receiver, "ai_updates", event.type, {
          schema: "talaria.notification.v1",
          domain: "ai_updates",
          eventType: event.type,
          tsUtc: event.tsUtc,
          title: `New AI Alert · ${rule.instrumentId}`,
          message: `${rule.name} (${rule.timeframe})`,
          data: rule,
        });
      }
      return;
    }

    if (event.type === "watchlist_alert.updated") {
      const rule = event.watchlistAlert;
      const isNew = addBoundedId(this.seenWatchlistAlertIds, rule.watchlistAlertId);
      if (
        !isNew ||
        resolveWatchlistAlertSource(rule) !== "AI" ||
        resolveWatchlistAlertStatus(rule) !== "active" ||
        rule.createdTs !== rule.updatedTs
      ) {
        return;
      }
      const targetLabel =
        rule.target.kind === "dynamic_candidate_pool"
          ? "Dynamic Candidate Pool"
          : `Watchlist ${rule.target.watchlistId}`;
      const subscribed = receivers.filter((r) => r.domains.includes("ai_updates"));
      for (const receiver of subscribed) {
        this.scheduleDispatch(receiver, "ai_updates", event.type, {
          schema: "talaria.notification.v1",
          domain: "ai_updates",
          eventType: event.type,
          tsUtc: event.tsUtc,
          title: `New AI Watchlist Alert · ${targetLabel}`,
          message: `${rule.name} (${rule.timeframe})`,
          data: rule,
        });
      }
      return;
    }

    if (event.type === "wakeup.updated") {
      const wakeup = event.wakeup;
      if (
        wakeup.status !== "COMPLETED" ||
        !addBoundedId(this.seenCompletedWakeupIds, wakeup.wakeupId)
      ) {
        return;
      }
      const subscribed = receivers.filter((r) => r.domains.includes("ai_updates"));
      for (const receiver of subscribed) {
        this.scheduleDispatch(receiver, "ai_updates", event.type, {
          schema: "talaria.notification.v1",
          domain: "ai_updates",
          eventType: event.type,
          tsUtc: event.tsUtc,
          title: `AI Collaboration Completed · ${wakeup.instrumentId}`,
          message:
            wakeup.resultSummary?.trim() ||
            wakeup.note?.trim() ||
            `${wakeup.timeframe} (${wakeup.analysisMode})`,
          data: wakeup,
        });
      }
      return;
    }

    if (event.type === "plugin.reloaded") {
      if (event.origin !== "AI" || !event.savedPluginId) {
        return;
      }
      const reloadKey = `${event.savedPluginId}:${event.tsUtc}`;
      if (!addBoundedId(this.seenPluginReloadKeys, reloadKey)) {
        return;
      }
      const subscribed = receivers.filter((r) => r.domains.includes("ai_updates"));
      const pluginLabel = event.savedPluginDisplayName ?? event.savedPluginId;
      for (const receiver of subscribed) {
        this.scheduleDispatch(receiver, "ai_updates", event.type, {
          schema: "talaria.notification.v1",
          domain: "ai_updates",
          eventType: event.type,
          tsUtc: event.tsUtc,
          title: `AI Plugin Saved · ${pluginLabel}`,
          message: `Hot-reloaded AI plugin "${pluginLabel}" (${event.savedPluginId})`,
          data: {
            pluginId: event.savedPluginId,
            displayName: pluginLabel,
            origin: event.origin,
            loaded: event.loaded,
            userCount: event.userCount,
          },
        });
      }
      return;
    }

    if (event.type === "system.anomaly") {
      const { action, anomaly } = event;
      if (isSelfNotificationAnomaly(anomaly)) {
        return;
      }
      const subscribed = receivers.filter((r) => r.domains.includes("system_health"));
      const nowTs = this.now();

      for (const receiver of subscribed) {
        const key = `${receiver.receiverId}\0${anomaly.fingerprint}`;
        const prev = this.receiverAnomalyStates.get(key);

        if (action === "resolved" || anomaly.status === "resolved") {
          if (receiver.notifyOnResolved && prev?.lastNotifiedTs !== undefined) {
            this.receiverAnomalyStates.delete(key);
            const scopeLabel = anomaly.instrumentId ?? anomaly.venue ?? anomaly.code;
            const reasonText = anomaly.resolutionReason ?? "recovered";
            this.scheduleDispatch(receiver, "system_health", "system.anomaly.resolved", {
              schema: "talaria.notification.v1",
              domain: "system_health",
              eventType: "system.anomaly.resolved",
              tsUtc: event.tsUtc,
              severity: "info",
              title: `System Anomaly Resolved · ${scopeLabel}`,
              message: `[${anomaly.code}] Resolved (${reasonText}): ${anomaly.message}`,
              data: {
                action: "resolved",
                anomaly,
              },
            });
          } else {
            this.receiverAnomalyStates.set(key, {
              ...(prev?.lastNotifiedTs !== undefined ? { lastNotifiedTs: prev.lastNotifiedTs } : {}),
            });
          }
          continue;
        }

        const meetsSeverity =
          SEVERITY_RANK[anomaly.severity] >= SEVERITY_RANK[receiver.minHealthSeverity];
        const isOpened = action === "opened";
        const isEscalated =
          action === "updated" &&
          prev?.severity !== undefined &&
          SEVERITY_RANK[anomaly.severity] > SEVERITY_RANK[prev.severity];
        const inCooldown =
          prev?.lastNotifiedTs !== undefined &&
          nowTs - prev.lastNotifiedTs < this.anomalyCooldownMs;

        // Escalating severity bypasses the repeat cooldown so worsening outages alert immediately.
        if (!meetsSeverity || (!isOpened && !isEscalated) || (!isEscalated && inCooldown)) {
          this.receiverAnomalyStates.set(key, {
            severity: anomaly.severity,
            ...(prev?.lastNotifiedTs !== undefined ? { lastNotifiedTs: prev.lastNotifiedTs } : {}),
          });
          continue;
        }

        this.receiverAnomalyStates.set(key, {
          severity: anomaly.severity,
          lastNotifiedTs: nowTs,
        });

        const scopeLabel = anomaly.instrumentId ?? anomaly.venue ?? anomaly.code;
        this.scheduleDispatch(receiver, "system_health", event.type, {
          schema: "talaria.notification.v1",
          domain: "system_health",
          eventType: event.type,
          tsUtc: event.tsUtc,
          severity: anomaly.severity,
          title: `System Anomaly (${anomaly.severity.toUpperCase()}) · ${scopeLabel}`,
          message: `[${anomaly.code}] ${anomaly.message}`,
          data: {
            action,
            anomaly,
          },
        });
      }
      return;
    }

    if (event.type === "system.mode_changed") {
      let severity: AnomalySeverity | null = null;
      if (event.nextMode === "LATCHED_STOP") {
        severity = "critical";
      } else if (
        event.previousMode === "LATCHED_STOP" ||
        (event.previousMode !== "REDUCING" && event.nextMode === "REDUCING")
      ) {
        severity = "warn";
      }
      if (!severity) {
        return;
      }

      const title =
        event.nextMode === "LATCHED_STOP"
          ? "Latching Stop Triggered"
          : event.previousMode === "LATCHED_STOP"
            ? "Latching Stop Released"
            : "Risk Reduction Mode Activated";

      const subscribed = receivers.filter(
        (r) =>
          r.domains.includes("system_health") &&
          SEVERITY_RANK[severity] >= SEVERITY_RANK[r.minHealthSeverity],
      );
      for (const receiver of subscribed) {
        this.scheduleDispatch(receiver, "system_health", event.type, {
          schema: "talaria.notification.v1",
          domain: "system_health",
          eventType: event.type,
          tsUtc: event.tsUtc,
          severity,
          title,
          message: `${event.previousMode} -> ${event.nextMode}: ${event.reason}`,
          data: {
            previousMode: event.previousMode,
            nextMode: event.nextMode,
            actorId: event.actorId,
            reason: event.reason,
          },
        });
      }
      return;
    }

    if (event.type === "execution.round_updated") {
      const round = event.round;
      const isProtectedOpen =
        round.status === "ACTIVE_PROTECTED" || round.status === "PARTIALLY_FILLED_PROTECTED";
      const isUnprotectedOpen =
        round.status === "ACTIVE_UNPROTECTED" || round.status === "PARTIALLY_FILLED_UNPROTECTED";
      if (
        round.mode === "backtest" ||
        (!isProtectedOpen &&
          !isUnprotectedOpen &&
          round.status !== "CLOSED" &&
          round.status !== "LIQUIDATED")
      ) {
        return;
      }
      const transitionKey = `${round.roundId}:${round.status}`;
      if (!addBoundedId(this.seenExecutionRoundTransitions, transitionKey)) {
        return;
      }
      const subscribed = receivers.filter((r) => r.domains.includes("trading_alerts"));
      const actionLabel =
        round.status === "ACTIVE_PROTECTED"
          ? "Opened"
          : round.status === "ACTIVE_UNPROTECTED"
            ? "Opened (UNPROTECTED)"
            : round.status === "PARTIALLY_FILLED_PROTECTED"
              ? "Partially Filled"
              : round.status === "PARTIALLY_FILLED_UNPROTECTED"
                ? "Partially Filled (UNPROTECTED)"
                : round.status === "LIQUIDATED"
                  ? "Liquidated"
                  : "Closed";
      for (const receiver of subscribed) {
        this.scheduleDispatch(receiver, "trading_alerts", event.type, {
          schema: "talaria.notification.v1",
          domain: "trading_alerts",
          eventType: event.type,
          tsUtc: event.tsUtc,
          ...(isUnprotectedOpen ? { severity: "critical" } : {}),
          title: `Execution Round ${actionLabel} · ${round.instrumentId}`,
          message: `[${round.subAccountId}] status=${round.status} ${round.direction.toUpperCase()} qty=${round.currentQty} entry=${round.entryAvgPrice} sl=${round.stopLossPrice} realizedPnl=${round.realizedPnl}`,
          data: round,
        });
      }
      return;
    }

    if (event.type === "execution.journal_recorded") {
      const entry = event.entry;
      if (!addBoundedId(this.seenJournalIds, entry.journalId)) {
        return;
      }
      const subscribed = receivers.filter((r) => r.domains.includes("trading_alerts"));
      for (const receiver of subscribed) {
        this.scheduleDispatch(receiver, "trading_alerts", event.type, {
          schema: "talaria.notification.v1",
          domain: "trading_alerts",
          eventType: event.type,
          tsUtc: event.tsUtc,
          title: `Trade Journal Recorded · ${entry.instrumentId}`,
          message: `[${entry.subAccountId}] ${entry.direction.toUpperCase()} netPnl=${entry.realizedNetPnl} actualR=${entry.actualR} (${entry.complianceStatus})`,
          data: entry,
        });
      }
    }
  }

  private validateReceiverInput(input: UpsertNotificationReceiverInput): {
    readonly name: string;
    readonly enabled: boolean;
    readonly format: WebhookReceiverFormat;
    readonly targetUrl: string;
    readonly chatId?: string;
    readonly domains: NotificationDomain[];
    readonly minHealthSeverity: NotificationHealthMinSeverity;
    readonly notifyOnResolved: boolean;
    readonly timeoutMs: number;
  } {
    const parsed = UpsertNotificationReceiverInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new NotificationValidationError(parsed.error.message);
    }
    const name = parsed.data.name.trim();
    if (!name) {
      throw new NotificationValidationError("Notification receiver name is required");
    }
    const format: WebhookReceiverFormat = parsed.data.format ?? "generic";
    const targetUrl = validateNotificationReceiverUrl(parsed.data.targetUrl);
    const trimmedChatId = parsed.data.chatId?.trim();
    const chatId = trimmedChatId && trimmedChatId.length > 0 ? trimmedChatId : undefined;
    if (format === "telegram" && !chatId) {
      const urlHasChatId = new URL(targetUrl).searchParams.get("chat_id")?.trim();
      if (!urlHasChatId) {
        throw new NotificationValidationError(
          "Telegram notification receiver requires chatId (or ?chat_id=... in targetUrl)",
        );
      }
    }
    const domains = normalizeDomains(parsed.data.domains);
    return {
      name,
      enabled: parsed.data.enabled,
      format,
      targetUrl,
      ...(chatId !== undefined ? { chatId } : {}),
      domains,
      minHealthSeverity: parsed.data.minHealthSeverity ?? "error",
      notifyOnResolved: parsed.data.notifyOnResolved ?? false,
      timeoutMs: clampTimeoutMs(parsed.data.timeoutMs),
    };
  }

  private scheduleDispatch(
    receiver: WebhookNotificationReceiver,
    domain: NotificationDomain,
    eventType: string,
    payload: NotificationPayloadEnvelope,
  ): void {
    if (this.disposed) return;
    queueMicrotask(() => {
      if (this.disposed) return;
      void this.dispatchToReceiver(receiver, domain, eventType, payload);
    });
  }

  private async dispatchToReceiver(
    receiver: WebhookNotificationReceiver,
    domain: NotificationDomain,
    eventType: string,
    payload: NotificationPayloadEnvelope,
  ): Promise<NotificationDeliveryRecord> {
    const startedTs = this.now();
    const timeoutMs = receiver.timeoutMs ?? DEFAULT_RECEIVER_TIMEOUT_MS;
    const controller = new AbortController();
    this.inFlightDeliveries.add(controller);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    let status: "DELIVERED" | "FAILED" = "FAILED";
    let statusCode: number | undefined;
    let errorMessage: string | undefined;

    try {
      const wireBody = formatNotificationWebhookBody(receiver, payload);
      const response = await this.webhookFetch(receiver.targetUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "Talaria-Notification-Hub/1.0",
          "x-talaria-notification-domain": domain,
          "x-talaria-notification-event": eventType,
          "x-talaria-receiver-id": receiver.receiverId,
          "x-talaria-webhook-format": receiver.format,
        },
        body: JSON.stringify(wireBody),
        signal: controller.signal,
      });
      statusCode = response.status;
      if (response.ok) {
        if (receiver.format !== "generic" && typeof response.text === "function") {
          const rawText = await response.text().catch(() => "");
          const providerError = validateProviderWebhookResponse(receiver.format, rawText);
          if (providerError) {
            errorMessage = providerError;
          } else {
            status = "DELIVERED";
          }
        } else {
          status = "DELIVERED";
        }
      } else {
        errorMessage = `HTTP ${response.status} ${response.statusText || ""}`.trim();
      }
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
    } finally {
      clearTimeout(timer);
      this.inFlightDeliveries.delete(controller);
    }

    const finishedTs = this.now();
    const durationMs = Math.max(0, finishedTs - startedTs);
    const delivery: NotificationDeliveryRecord = NotificationDeliveryRecordSchema.parse({
      deliveryId: `nwd-${randomUUID()}`,
      receiverId: receiver.receiverId,
      receiverName: receiver.name,
      domain,
      eventType,
      targetUrl: sanitizeWebhookUrlForAudit(receiver.targetUrl),
      status,
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(errorMessage !== undefined ? { error: errorMessage } : {}),
      attemptedTs: startedTs,
      durationMs,
    });

    if (!this.disposed) {
      try {
        this.db
          .prepare(
            `INSERT INTO notification_deliveries (
               delivery_id, receiver_id, receiver_name, domain, event_type, target_url, status, status_code, error, attempted_ts, duration_ms
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            delivery.deliveryId,
            delivery.receiverId,
            delivery.receiverName,
            delivery.domain,
            delivery.eventType,
            delivery.targetUrl,
            delivery.status,
            delivery.statusCode ?? null,
            delivery.error ?? null,
            delivery.attemptedTs,
            delivery.durationMs,
          );
        this.db
          .prepare(
            `DELETE FROM notification_deliveries
             WHERE seq NOT IN (
               SELECT seq FROM notification_deliveries ORDER BY seq DESC LIMIT ?
             )`,
          )
          .run(DELIVERY_RETENTION_LIMIT);
        this.onDeliveryAudit?.(delivery);
      } catch {
        // Ignore SQLite writes if store was closed concurrently during teardown
      }

      this.reportDeliveryHealth(receiver, delivery, errorMessage, finishedTs);
    }

    return delivery;
  }

  private syncWebhookComponentHealth(ts: number, contextMessage: string): void {
    const enabledReceivers = this.getCachedReceivers().filter((r) => r.enabled);
    const degraded = enabledReceivers.filter(
      (r) => (this.consecutiveFailuresByReceiver.get(r.receiverId) ?? 0) >= WEBHOOK_FAILURE_ANOMALY_THRESHOLD,
    );

    if (degraded.length > 0) {
      const summaryNames = degraded
        .map((r) => `${r.name} (${this.consecutiveFailuresByReceiver.get(r.receiverId) ?? 0} failures)`)
        .join(", ");
      this.healthReporter.recordComponentCheck({
        componentId: NOTIFICATION_WEBHOOK_COMPONENT_ID,
        sourceLayer: "gateway",
        status: "warn",
        checkedTs: ts,
        message: `Degraded notification receiver(s): ${summaryNames}`,
        details: {
          degradedCount: degraded.length,
          degradedReceiverIds: degraded.map((r) => r.receiverId),
          lastEvent: contextMessage,
        },
      });
      return;
    }

    this.healthReporter.recordComponentCheck({
      componentId: NOTIFICATION_WEBHOOK_COMPONENT_ID,
      sourceLayer: "gateway",
      status: "pass",
      checkedTs: ts,
      message: contextMessage,
      details: {
        enabledCount: enabledReceivers.length,
        degradedCount: 0,
      },
    });
  }

  private reportDeliveryHealth(
    receiver: WebhookNotificationReceiver,
    delivery: NotificationDeliveryRecord,
    errorMessage: string | undefined,
    ts: number,
  ): void {
    const streamKey = `${NOTIFICATION_WEBHOOK_COMPONENT_ID}:${receiver.receiverId}`;
    if (delivery.status === "DELIVERED") {
      const prevFailures = this.consecutiveFailuresByReceiver.get(receiver.receiverId) ?? 0;
      this.consecutiveFailuresByReceiver.set(receiver.receiverId, 0);
      this.healthReporter.resolveAnomaly({
        code: NOTIFICATION_WEBHOOK_ANOMALY_CODE,
        streamKey,
        immediate: true,
        reason: prevFailures > 0 ? "webhook_delivered" : "webhook_healthy",
        ts,
      });
      this.syncWebhookComponentHealth(
        ts,
        `Notification webhook "${receiver.name}" delivered (${delivery.statusCode ?? 200}) to ${delivery.targetUrl}`,
      );
      return;
    }

    const nextFailures = (this.consecutiveFailuresByReceiver.get(receiver.receiverId) ?? 0) + 1;
    this.consecutiveFailuresByReceiver.set(receiver.receiverId, nextFailures);
    const isDegraded = nextFailures >= WEBHOOK_FAILURE_ANOMALY_THRESHOLD;

    if (isDegraded) {
      this.healthReporter.reportAnomaly({
        code: NOTIFICATION_WEBHOOK_ANOMALY_CODE,
        category: "gateway",
        severity: "warn",
        sourceLayer: "gateway",
        streamKey,
        ts,
        message: `Notification webhook "${receiver.name}" failed ${nextFailures} consecutive times to ${delivery.targetUrl}: ${errorMessage ?? "unknown error"}`,
        metadata: {
          componentId: NOTIFICATION_WEBHOOK_COMPONENT_ID,
          receiverId: receiver.receiverId,
          consecutiveFailures: nextFailures,
          targetUrl: delivery.targetUrl,
          ...(delivery.statusCode !== undefined ? { statusCode: delivery.statusCode } : {}),
        },
      });
    }

    const msg = isDegraded
      ? `Notification webhook "${receiver.name}" failed ${nextFailures} consecutive times (${errorMessage ?? "unknown error"})`
      : `Notification webhook "${receiver.name}" failed (${nextFailures}/${WEBHOOK_FAILURE_ANOMALY_THRESHOLD})`;
    this.syncWebhookComponentHealth(ts, msg);
  }
}
