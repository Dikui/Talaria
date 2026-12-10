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
  WebhookNotificationReceiverSchema,
  resolveAlertSource,
  resolveAlertStatus,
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

interface NotificationReceiverRow {
  readonly receiver_id: string;
  readonly name: string;
  readonly enabled: number;
  readonly target_url: string;
  readonly domains_json: string;
  readonly min_health_severity: string;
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
  return WebhookNotificationReceiverSchema.parse({
    receiverId: row.receiver_id,
    name: row.name,
    enabled: row.enabled === 1,
    targetUrl: row.target_url,
    domains: Array.isArray(parsedDomains) ? parsedDomains : [],
    minHealthSeverity: row.min_health_severity as NotificationHealthMinSeverity,
    timeoutMs: row.timeout_ms,
    createdTs: row.created_ts,
    updatedTs: row.updated_ts,
  });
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
      target_url TEXT NOT NULL,
      domains_json TEXT NOT NULL,
      min_health_severity TEXT NOT NULL CHECK (min_health_severity IN ('warn', 'error', 'critical')),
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
  private readonly seenOverlayIds = new Set<string>();
  private readonly seenBriefingIds = new Set<string>();
  private readonly seenAlertIds = new Set<string>();
  private readonly receiverAnomalyStates = new Map<string, ReceiverAnomalyState>();
  private readonly consecutiveFailuresByReceiver = new Map<string, number>();
  private readonly inFlightDeliveries = new Set<AbortController>();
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
        `SELECT receiver_id, name, enabled, target_url, domains_json, min_health_severity, timeout_ms, created_ts, updated_ts
         FROM notification_receivers
         ORDER BY created_ts ASC, receiver_id ASC`,
      )
      .all() as unknown as NotificationReceiverRow[];
    return rows.map(rowToReceiver);
  }

  getReceiver(receiverId: string): WebhookNotificationReceiver | null {
    const row = this.db
      .prepare(
        `SELECT receiver_id, name, enabled, target_url, domains_json, min_health_severity, timeout_ms, created_ts, updated_ts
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
           receiver_id, name, enabled, target_url, domains_json, min_health_severity, timeout_ms, created_ts, updated_ts
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        receiver.receiverId,
        receiver.name,
        receiver.enabled ? 1 : 0,
        receiver.targetUrl,
        JSON.stringify(receiver.domains),
        receiver.minHealthSeverity,
        receiver.timeoutMs,
        receiver.createdTs,
        receiver.updatedTs,
      );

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
             target_url = ?,
             domains_json = ?,
             min_health_severity = ?,
             timeout_ms = ?,
             updated_ts = ?
         WHERE receiver_id = ?`,
      )
      .run(
        updated.name,
        updated.enabled ? 1 : 0,
        updated.targetUrl,
        JSON.stringify(updated.domains),
        updated.minHealthSeverity,
        updated.timeoutMs,
        updated.updatedTs,
        receiverId,
      );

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
    }

    return this.getState();
  }

  deleteReceiver(receiverId: string): NotificationRoutingState {
    const existing = this.getReceiver(receiverId);
    if (!existing) {
      throw new NotificationReceiverNotFoundError(receiverId);
    }
    this.db.prepare("DELETE FROM notification_receivers WHERE receiver_id = ?").run(receiverId);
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
      ts: this.now(),
    });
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
    const body = {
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

    if (event.type === "notification.config_updated") {
      return;
    }

    const receivers = this.listReceivers().filter((r) => r.enabled && r.domains.length > 0);
    if (receivers.length === 0) {
      // Still track system anomaly transitions? No receiver enabled; only update seen sets if needed.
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
          message: `${ov.title} (${ov.timeframe} · ${ov.kind})`,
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
          this.receiverAnomalyStates.set(key, {
            ...(prev?.lastNotifiedTs !== undefined ? { lastNotifiedTs: prev.lastNotifiedTs } : {}),
          });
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

        if (!meetsSeverity || (!isOpened && !isEscalated) || inCooldown) {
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
      } else if (event.previousMode === "LATCHED_STOP") {
        severity = "warn";
      }
      if (!severity) {
        return;
      }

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
          title:
            event.nextMode === "LATCHED_STOP"
              ? "Latching Stop Triggered"
              : "Latching Stop Released",
          message: `${event.previousMode} -> ${event.nextMode}: ${event.reason}`,
          data: {
            previousMode: event.previousMode,
            nextMode: event.nextMode,
            actorId: event.actorId,
            reason: event.reason,
          },
        });
      }
    }
  }

  private validateReceiverInput(input: UpsertNotificationReceiverInput): {
    readonly name: string;
    readonly enabled: boolean;
    readonly targetUrl: string;
    readonly domains: NotificationDomain[];
    readonly minHealthSeverity: NotificationHealthMinSeverity;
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
    const targetUrl = validateNotificationReceiverUrl(parsed.data.targetUrl);
    const domains = normalizeDomains(parsed.data.domains);
    return {
      name,
      enabled: parsed.data.enabled,
      targetUrl,
      domains,
      minHealthSeverity: parsed.data.minHealthSeverity ?? "error",
      timeoutMs: clampTimeoutMs(parsed.data.timeoutMs),
    };
  }

  private scheduleDispatch(
    receiver: WebhookNotificationReceiver,
    domain: NotificationDomain,
    eventType: string,
    payload: unknown,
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
    payload: unknown,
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
      const response = await this.webhookFetch(receiver.targetUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "Talaria-Notification-Hub/1.0",
          "x-talaria-notification-domain": domain,
          "x-talaria-notification-event": eventType,
          "x-talaria-receiver-id": receiver.receiverId,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      statusCode = response.status;
      if (response.ok) {
        status = "DELIVERED";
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
      this.healthReporter.recordComponentCheck({
        componentId: NOTIFICATION_WEBHOOK_COMPONENT_ID,
        sourceLayer: "gateway",
        status: "pass",
        checkedTs: ts,
        message: `Notification webhook "${receiver.name}" delivered (${delivery.statusCode ?? 200}) to ${delivery.targetUrl}`,
      });
      this.healthReporter.resolveAnomaly({
        code: NOTIFICATION_WEBHOOK_ANOMALY_CODE,
        streamKey,
        immediate: true,
        reason: prevFailures > 0 ? "webhook_delivered" : "webhook_healthy",
        ts,
      });
      return;
    }

    const nextFailures = (this.consecutiveFailuresByReceiver.get(receiver.receiverId) ?? 0) + 1;
    this.consecutiveFailuresByReceiver.set(receiver.receiverId, nextFailures);
    const isDegraded = nextFailures >= WEBHOOK_FAILURE_ANOMALY_THRESHOLD;

    this.healthReporter.recordComponentCheck({
      componentId: NOTIFICATION_WEBHOOK_COMPONENT_ID,
      sourceLayer: "gateway",
      status: isDegraded ? "warn" : "pass",
      checkedTs: ts,
      message: isDegraded
        ? `Notification webhook "${receiver.name}" failed ${nextFailures} consecutive times (${errorMessage ?? "unknown error"})`
        : `Notification webhook "${receiver.name}" failed (${nextFailures}/${WEBHOOK_FAILURE_ANOMALY_THRESHOLD})`,
      details: {
        receiverId: receiver.receiverId,
        consecutiveFailures: nextFailures,
        targetUrl: delivery.targetUrl,
        ...(delivery.statusCode !== undefined ? { statusCode: delivery.statusCode } : {}),
      },
    });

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
  }
}
