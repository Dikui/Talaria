import {
  DEFAULT_DESKTOP_NOTIFICATION_CONFIG,
  DesktopNotificationConfigSchema,
  resolveAlertSource,
  resolveAlertStatus,
  type AnomalySeverity,
  type ChartOverlay,
  type CoreEvent,
  type DesktopNotificationConfig,
  type NotificationDomain,
} from "@talaria/types";
import type {
  DesktopLocale,
  DesktopNotificationTarget,
  TalariaConnectionConfig,
} from "../shared/bridge.js";
import type { TrayExternalAiState } from "./tray-controller.js";

export interface WindowVisibilityLike {
  isDestroyed?(): boolean;
  isVisible?(): boolean;
  isFocused?(): boolean;
  isMinimized?(): boolean;
}

export const DEFAULT_ANOMALY_NOTIFICATION_COOLDOWN_MS = 300_000;

export const DESKTOP_DOMAIN_SOUNDS: Readonly<Record<NotificationDomain, string>> = {
  trading_alerts: "Glass",
  ai_updates: "Pop",
  system_health: "Basso",
};

const ANOMALY_SEVERITY_RANK: Readonly<Record<AnomalySeverity, number>> = {
  info: 0,
  warn: 1,
  error: 2,
  critical: 3,
};

export interface AnomalyNotificationTrackState {
  readonly severity?: AnomalySeverity;
  readonly lastNotifiedTs?: number;
}

export interface NotificationDedupState {
  readonly triggerIds: Set<string>;
  readonly overlayIds: Set<string>;
  readonly briefingIds: Set<string>;
  readonly alertIds: Set<string>;
  readonly anomalyStates: Map<string, AnomalyNotificationTrackState>;
}

export interface DesktopNotificationPayload {
  readonly domain: NotificationDomain;
  readonly title: string;
  readonly body: string;
  readonly silent: boolean;
  readonly sound?: string;
  readonly target: DesktopNotificationTarget;
}

export interface MonitorSnapshotUpdate {
  readonly externalAi?: TrayExternalAiState;
  readonly waitingWakeupCount?: number;
  readonly unreadAlertCount?: number;
}

export interface WebSocketLike {
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(type: "close", listener: () => void): void;
  addEventListener(type: "error", listener: () => void): void;
  close(): void;
}

export interface DesktopRuntimeMonitorDeps {
  readonly getConnection: () => TalariaConnectionConfig;
  readonly getLocale: () => DesktopLocale;
  readonly getWindow: () => WindowVisibilityLike | null;
  readonly showNotification: (payload: {
    readonly domain?: NotificationDomain;
    readonly title: string;
    readonly body: string;
    readonly silent?: boolean;
    readonly sound?: string;
    readonly onClick: () => void;
  }) => void;
  readonly onNotificationClick: (target: DesktopNotificationTarget) => void;
  readonly onStateUpdate: (update: MonitorSnapshotUpdate) => void;
  readonly onDaemonHealthLost: () => void;
  readonly fetchImpl?: typeof fetch;
  readonly createWebSocket?: (url: string) => WebSocketLike;
  readonly pollIntervalMs?: number;
  readonly reconnectDelayMs?: number;
  readonly anomalyNotificationCooldownMs?: number;
  readonly now?: () => number;
}

export function createNotificationDedupState(): NotificationDedupState {
  return {
    triggerIds: new Set<string>(),
    overlayIds: new Set<string>(),
    briefingIds: new Set<string>(),
    alertIds: new Set<string>(),
    anomalyStates: new Map<string, AnomalyNotificationTrackState>(),
  };
}

/**
 * Emits OS notifications only when the workbench window is absent, hidden,
 * minimized, or unfocused so foreground work is never interrupted.
 */
export function shouldEmitDesktopNotification(win: WindowVisibilityLike | null): boolean {
  if (!win || win.isDestroyed?.()) {
    return true;
  }
  if (win.isVisible && !win.isVisible()) {
    return true;
  }
  if (win.isMinimized && win.isMinimized()) {
    return true;
  }
  if (win.isFocused && !win.isFocused()) {
    return true;
  }
  return false;
}

export function extractOverlayAnchorTs(overlay: ChartOverlay): number | undefined {
  const geo = overlay.geometry;
  switch (geo.kind) {
    case "key_level":
    case "zone":
    case "confluence_band":
      return geo.startTs;
    case "trendline":
      return geo.start.ts;
    case "channel":
      return geo.upperStart.ts;
    case "annotation":
      return geo.anchor.ts;
    case "drawing":
      return geo.anchors[0]?.ts;
  }
}

export interface BuildDesktopNotificationOptions {
  readonly nowTs?: number;
  readonly anomalyCooldownMs?: number;
  readonly recordNotification?: boolean;
  readonly config?: DesktopNotificationConfig;
}

function finalizeDesktopNotificationPayload(
  domain: NotificationDomain,
  config: DesktopNotificationConfig,
  partial: Omit<DesktopNotificationPayload, "domain" | "silent" | "sound">,
): DesktopNotificationPayload | null {
  if (!config.enabled) {
    return null;
  }
  const mode = config.domains[domain];
  if (mode === "off") {
    return null;
  }
  const silent = mode === "silent";
  const sound = !silent && config.distinctSounds ? DESKTOP_DOMAIN_SOUNDS[domain] : undefined;
  return {
    domain,
    ...partial,
    silent,
    ...(sound !== undefined ? { sound } : {}),
  };
}

/**
 * Maps a live `CoreEvent` into a localized OS notification + navigation target
 * across the 3 domains (`trading_alerts`, `ai_updates`, `system_health`) according to `config`.
 */
export function buildDesktopNotificationPayload(
  event: CoreEvent,
  locale: DesktopLocale,
  dedup: NotificationDedupState,
  options: BuildDesktopNotificationOptions = {},
): DesktopNotificationPayload | null {
  const isZh = locale === "zh-CN";
  const config = options.config ?? DEFAULT_DESKTOP_NOTIFICATION_CONFIG;

  if (event.type === "alert.triggered") {
    const trig = event.trigger;
    if (dedup.triggerIds.has(trig.triggerId)) {
      return null;
    }
    dedup.triggerIds.add(trig.triggerId);
    const title = isZh
      ? `盘面预警触发 · ${trig.instrumentId}`
      : `Alert Triggered · ${trig.instrumentId}`;
    const body = `${trig.message} (${trig.timeframe} @ ${trig.triggerPrice})`;
    return finalizeDesktopNotificationPayload("trading_alerts", config, {
      title,
      body,
      target: {
        kind: "alert_triggered",
        instrumentId: trig.instrumentId,
        timeframe: trig.timeframe,
        panel: "triggers",
        eventId: trig.triggerId,
        snapshotId: trig.snapshotId,
        ts: trig.triggerBar?.tsEvent ?? trig.tsTriggered,
      },
    });
  }

  if (event.type === "overlay.updated") {
    const ov = event.overlay;
    const alreadySeen = dedup.overlayIds.has(ov.overlayId);
    dedup.overlayIds.add(ov.overlayId);
    if (
      alreadySeen ||
      ov.source !== "AI" ||
      !ov.active ||
      ov.createdTs !== ov.updatedTs
    ) {
      return null;
    }
    const title = isZh
      ? `AI 新增图表标记 · ${ov.instrumentId}`
      : `New AI Overlay · ${ov.instrumentId}`;
    const body = `${ov.title} (${ov.timeframe} · ${ov.kind})`;
    const anchorTs = extractOverlayAnchorTs(ov);
    return finalizeDesktopNotificationPayload("ai_updates", config, {
      title,
      body,
      target: {
        kind: "ai_overlay_created",
        instrumentId: ov.instrumentId,
        timeframe: ov.timeframe,
        panel: "overlays",
        eventId: ov.overlayId,
        ...(ov.snapshotId !== undefined ? { snapshotId: ov.snapshotId } : {}),
        ...(anchorTs !== undefined ? { ts: anchorTs } : {}),
      },
    });
  }

  if (event.type === "briefing.updated") {
    const brief = event.briefing;
    const alreadySeen = dedup.briefingIds.has(brief.briefingId);
    dedup.briefingIds.add(brief.briefingId);
    if (
      alreadySeen ||
      brief.source !== "AI" ||
      !brief.active ||
      brief.createdTs !== brief.updatedTs
    ) {
      return null;
    }
    const title = isZh
      ? `AI 新增市场简报 · ${brief.instrumentId}`
      : `New AI Briefing · ${brief.instrumentId}`;
    const summarySnippet = brief.summary.trim().slice(0, 120);
    const body = summarySnippet ? `${brief.title} — ${summarySnippet}` : brief.title;
    return finalizeDesktopNotificationPayload("ai_updates", config, {
      title,
      body,
      target: {
        kind: "ai_briefing_created",
        instrumentId: brief.instrumentId,
        ...(brief.timeframe !== undefined ? { timeframe: brief.timeframe } : {}),
        panel: "briefings",
        eventId: brief.briefingId,
        snapshotId: brief.snapshotId,
        ts: brief.createdTs,
      },
    });
  }

  if (event.type === "alert.updated") {
    const rule = event.alert;
    const alreadySeen = dedup.alertIds.has(rule.alertId);
    dedup.alertIds.add(rule.alertId);
    if (
      alreadySeen ||
      resolveAlertSource(rule) !== "AI" ||
      resolveAlertStatus(rule) !== "active" ||
      rule.createdTs !== rule.updatedTs
    ) {
      return null;
    }
    const title = isZh
      ? `AI 新增盘面预警 · ${rule.instrumentId}`
      : `New AI Alert · ${rule.instrumentId}`;
    const body = `${rule.name} (${rule.timeframe})`;
    return finalizeDesktopNotificationPayload("ai_updates", config, {
      title,
      body,
      target: {
        kind: "ai_alert_created",
        instrumentId: rule.instrumentId,
        timeframe: rule.timeframe,
        panel: "alerts",
        eventId: rule.alertId,
        ...(rule.snapshotId !== undefined ? { snapshotId: rule.snapshotId } : {}),
        ts: rule.createdTs,
      },
    });
  }

  if (event.type === "system.anomaly") {
    const { action, anomaly } = event;
    const prev = dedup.anomalyStates.get(anomaly.fingerprint);

    if (action === "resolved" || anomaly.status === "resolved") {
      dedup.anomalyStates.set(anomaly.fingerprint, {
        ...(prev?.lastNotifiedTs !== undefined ? { lastNotifiedTs: prev.lastNotifiedTs } : {}),
      });
      return null;
    }

    const meetsMinSeverity =
      ANOMALY_SEVERITY_RANK[anomaly.severity] >=
      ANOMALY_SEVERITY_RANK[config.minHealthSeverity];
    const domainActive = config.enabled && config.domains.system_health !== "off";
    const isOpened = action === "opened";
    const isEscalated =
      action === "updated" &&
      prev?.severity !== undefined &&
      ANOMALY_SEVERITY_RANK[anomaly.severity] > ANOMALY_SEVERITY_RANK[prev.severity];

    const nowTs = options.nowTs ?? event.tsUtc;
    const cooldownMs = Math.max(
      0,
      options.anomalyCooldownMs ?? DEFAULT_ANOMALY_NOTIFICATION_COOLDOWN_MS,
    );
    const inCooldown =
      prev?.lastNotifiedTs !== undefined && nowTs - prev.lastNotifiedTs < cooldownMs;

    if (!domainActive || !meetsMinSeverity || (!isOpened && !isEscalated) || inCooldown) {
      dedup.anomalyStates.set(anomaly.fingerprint, {
        severity: anomaly.severity,
        ...(prev?.lastNotifiedTs !== undefined ? { lastNotifiedTs: prev.lastNotifiedTs } : {}),
      });
      return null;
    }

    const recordNotification = options.recordNotification ?? true;
    dedup.anomalyStates.set(anomaly.fingerprint, {
      severity: anomaly.severity,
      ...(recordNotification
        ? { lastNotifiedTs: nowTs }
        : prev?.lastNotifiedTs !== undefined
          ? { lastNotifiedTs: prev.lastNotifiedTs }
          : {}),
    });

    const scopeLabel = anomaly.instrumentId ?? anomaly.venue ?? anomaly.code;
    const severityText = isZh
      ? anomaly.severity === "critical"
        ? "严重"
        : anomaly.severity === "error"
          ? "错误"
          : "警告"
      : anomaly.severity.toUpperCase();
    const title = isZh
      ? `系统异常 (${severityText}) · ${scopeLabel}`
      : `System Anomaly (${severityText}) · ${scopeLabel}`;
    const body = `[${anomaly.code}] ${anomaly.message}`;
    return finalizeDesktopNotificationPayload("system_health", config, {
      title,
      body,
      target: {
        kind: "system_anomaly",
        instrumentId: anomaly.instrumentId ?? "",
        panel: "system_health",
        eventId: anomaly.anomalyId,
        ts: anomaly.lastSeenTs,
      },
    });
  }

  if (event.type === "system.mode_changed") {
    let severity: AnomalySeverity | null = null;
    if (event.nextMode === "LATCHED_STOP") {
      severity = "critical";
    } else if (event.previousMode === "LATCHED_STOP") {
      severity = "warn";
    }
    if (!severity) {
      return null;
    }
    if (
      ANOMALY_SEVERITY_RANK[severity] <
      ANOMALY_SEVERITY_RANK[config.minHealthSeverity]
    ) {
      return null;
    }
    const isLatched = event.nextMode === "LATCHED_STOP";
    const title = isZh
      ? isLatched
        ? "单向停止已触发 (LATCHED_STOP)"
        : `系统模式已恢复 · ${event.nextMode}`
      : isLatched
        ? "Latching Stop Triggered (LATCHED_STOP)"
        : `System Mode Restored · ${event.nextMode}`;
    const body = `${event.previousMode} -> ${event.nextMode}: ${event.reason}`;
    return finalizeDesktopNotificationPayload("system_health", config, {
      title,
      body,
      target: {
        kind: "system_mode_changed",
        instrumentId: "",
        panel: "system_health",
        eventId: `mode-${event.nextMode}-${event.tsUtc}`,
        ts: event.tsUtc,
      },
    });
  }

  return null;
}

/**
 * Watches the daemon's HTTP/WS endpoints from the Electron main process so tray state
 * and OS desktop notifications remain live even when the workbench window is hidden.
 */
export class DesktopRuntimeMonitor {
  private readonly deps: DesktopRuntimeMonitorDeps;
  private readonly fetchImpl: typeof fetch;
  private readonly createWebSocket: ((url: string) => WebSocketLike) | null;
  private readonly pollIntervalMs: number;
  private readonly reconnectDelayMs: number;
  private readonly anomalyNotificationCooldownMs: number;
  private readonly now: () => number;
  private readonly dedup = createNotificationDedupState();
  private readonly waitingWakeupIds = new Set<string>();

  private started = false;
  private stopped = false;
  private unreadAlertCount = 0;
  private notificationConfig: DesktopNotificationConfig = DEFAULT_DESKTOP_NOTIFICATION_CONFIG;
  private ws: WebSocketLike | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private healthLostNotified = false;

  constructor(deps: DesktopRuntimeMonitorDeps) {
    this.deps = deps;
    this.fetchImpl = deps.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.createWebSocket =
      deps.createWebSocket ??
      (typeof globalThis.WebSocket === "function"
        ? (url: string) => new globalThis.WebSocket(url) as unknown as WebSocketLike
        : null);
    this.pollIntervalMs = deps.pollIntervalMs ?? 10_000;
    this.reconnectDelayMs = deps.reconnectDelayMs ?? 2_000;
    this.anomalyNotificationCooldownMs =
      deps.anomalyNotificationCooldownMs ?? DEFAULT_ANOMALY_NOTIFICATION_COOLDOWN_MS;
    this.now = deps.now ?? (() => Date.now());
  }

  start(): void {
    if (this.started && !this.stopped) return;
    this.started = true;
    this.stopped = false;
    this.healthLostNotified = false;
    this.connectWebSocket();
    void this.pollNow();
    if (this.pollTimer === null) {
      this.pollTimer = setInterval(() => {
        void this.pollNow();
      }, this.pollIntervalMs);
    }
  }

  reconnectWithCurrentConnection(): void {
    if (this.stopped) return;
    this.healthLostNotified = false;
    this.closeWebSocketOnly();
    this.connectWebSocket();
    void this.pollNow();
  }

  setUnreadAlertCount(count: number): void {
    const normalized = Math.max(0, Math.floor(count));
    if (this.unreadAlertCount === normalized) return;
    this.unreadAlertCount = normalized;
    this.deps.onStateUpdate({ unreadAlertCount: this.unreadAlertCount });
  }

  getUnreadAlertCount(): number {
    return this.unreadAlertCount;
  }

  getNotificationConfig(): DesktopNotificationConfig {
    return this.notificationConfig;
  }

  async pollNow(): Promise<void> {
    if (this.stopped) return;
    const conn = this.deps.getConnection();
    const authHeaders = {
      accept: "application/json",
      authorization: `Bearer ${conn.humanToken}`,
    };

    try {
      const healthRes = await this.fetchImpl(`${conn.baseUrl}/health`, {
        headers: { accept: "application/json" },
      });
      if (!healthRes.ok) {
        this.notifyHealthLostOnce();
        return;
      }
      this.healthLostNotified = false;
    } catch {
      this.notifyHealthLostOnce();
      return;
    }

    try {
      const [activityRes, focusRes, wakeupsRes, notifConfigRes] = await Promise.all([
        this.fetchImpl(`${conn.baseUrl}/api/external-agent/activity`, {
          headers: authHeaders,
        }).catch(() => null),
        this.fetchImpl(`${conn.baseUrl}/api/wakeups/focus`, {
          headers: authHeaders,
        }).catch(() => null),
        this.fetchImpl(`${conn.baseUrl}/api/wakeups?status=WAITING_AGENT&limit=50`, {
          headers: authHeaders,
        }).catch(() => null),
        this.fetchImpl(`${conn.baseUrl}/api/notifications/config?deliveryLimit=1`, {
          headers: authHeaders,
        }).catch(() => null),
      ]);

      if (this.stopped) return;

      if (notifConfigRes && notifConfigRes.ok) {
        const notifBody = (await notifConfigRes.json().catch(() => null)) as {
          readonly desktop?: unknown;
        } | null;
        const parsedDesktop = DesktopNotificationConfigSchema.safeParse(notifBody?.desktop);
        if (parsedDesktop.success) {
          this.notificationConfig = parsedDesktop.data;
        }
      }

      const update: {
        externalAi?: TrayExternalAiState;
        waitingWakeupCount?: number;
      } = {};

      if (activityRes && activityRes.ok) {
        const body = (await activityRes.json()) as {
          readonly status?: "online" | "idle";
          readonly activeClientCount?: number;
          readonly latestActor?: string | null;
        };
        update.externalAi = {
          status: body.status === "online" ? "online" : "idle",
          activeClientCount:
            typeof body.activeClientCount === "number" ? body.activeClientCount : 0,
          latestActor: body.latestActor ?? null,
        };
      }

      if (wakeupsRes && wakeupsRes.ok) {
        const list = (await wakeupsRes.json()) as ReadonlyArray<{
          readonly wakeupId?: string;
          readonly status?: string;
        }>;
        if (Array.isArray(list)) {
          this.waitingWakeupIds.clear();
          for (const item of list) {
            if (item.wakeupId && item.status === "WAITING_AGENT") {
              this.waitingWakeupIds.add(item.wakeupId);
            }
          }
          update.waitingWakeupCount = this.waitingWakeupIds.size;
        }
      } else if (focusRes && focusRes.ok) {
        const focusBody = (await focusRes.json()) as { readonly waitingCount?: number };
        if (typeof focusBody.waitingCount === "number") {
          update.waitingWakeupCount = focusBody.waitingCount;
        }
      }

      if (update.externalAi !== undefined || update.waitingWakeupCount !== undefined) {
        this.deps.onStateUpdate(update);
      }
    } catch {
      // Non-fatal transient polling error
    }
  }

  handleCoreEvent(event: CoreEvent): void {
    if (this.stopped) return;

    if (event.type === "notification.config_updated") {
      this.notificationConfig = event.desktop;
      return;
    }

    if (event.type === "wakeup.created" || event.type === "wakeup.updated") {
      if (event.wakeup.status === "WAITING_AGENT") {
        this.waitingWakeupIds.add(event.wakeup.wakeupId);
      } else {
        this.waitingWakeupIds.delete(event.wakeup.wakeupId);
      }
      this.deps.onStateUpdate({ waitingWakeupCount: this.waitingWakeupIds.size });
      return;
    }

    const shouldNotify = shouldEmitDesktopNotification(this.deps.getWindow());
    const payload = buildDesktopNotificationPayload(
      event,
      this.deps.getLocale(),
      this.dedup,
      {
        nowTs: this.now(),
        anomalyCooldownMs: this.anomalyNotificationCooldownMs,
        recordNotification: shouldNotify,
        config: this.notificationConfig,
      },
    );
    if (!payload) return;

    if (event.type === "alert.triggered" && shouldNotify) {
      this.unreadAlertCount += 1;
      this.deps.onStateUpdate({ unreadAlertCount: this.unreadAlertCount });
    }

    if (shouldNotify) {
      this.deps.showNotification({
        domain: payload.domain,
        title: payload.title,
        body: payload.body,
        silent: payload.silent,
        ...(payload.sound !== undefined ? { sound: payload.sound } : {}),
        onClick: () => {
          this.deps.onNotificationClick(payload.target);
        },
      });
    }
  }

  stop(): void {
    this.stopped = true;
    this.started = false;
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.closeWebSocketOnly();
  }

  private notifyHealthLostOnce(): void {
    if (this.stopped || this.healthLostNotified) return;
    this.healthLostNotified = true;
    this.deps.onDaemonHealthLost();
  }

  private closeWebSocketOnly(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore close errors
      }
      this.ws = null;
    }
  }

  private connectWebSocket(): void {
    if (this.stopped || !this.createWebSocket) return;
    const conn = this.deps.getConnection();
    let wsUrl: string;
    try {
      const parsed = new URL(conn.wsUrl);
      parsed.searchParams.set("token", conn.humanToken);
      wsUrl = parsed.toString();
    } catch {
      return;
    }

    const socket = this.createWebSocket(wsUrl);
    this.ws = socket;

    socket.addEventListener("open", () => {
      if (this.stopped || this.ws !== socket) return;
      this.healthLostNotified = false;
      void this.pollNow();
    });

    socket.addEventListener("message", (msg) => {
      if (this.stopped || this.ws !== socket || typeof msg.data !== "string") return;
      try {
        const parsed = JSON.parse(msg.data) as CoreEvent;
        this.handleCoreEvent(parsed);
      } catch {
        // Ignore malformed event payloads
      }
    });

    socket.addEventListener("close", () => {
      if (this.stopped || this.ws !== socket) return;
      this.ws = null;
      void this.checkHealthOnDisconnect();
    });

    socket.addEventListener("error", () => {
      // Close handler handles health check and reconnect scheduling
    });
  }

  private async checkHealthOnDisconnect(): Promise<void> {
    if (this.stopped) return;
    const conn = this.deps.getConnection();
    let healthy = false;
    try {
      const res = await this.fetchImpl(`${conn.baseUrl}/health`, {
        headers: { accept: "application/json" },
      });
      healthy = res.ok;
    } catch {
      healthy = false;
    }

    if (this.stopped) return;
    if (!healthy) {
      this.notifyHealthLostOnce();
      return;
    }

    if (this.reconnectTimer === null) {
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.connectWebSocket();
      }, this.reconnectDelayMs);
    }
  }
}
