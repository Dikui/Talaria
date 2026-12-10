import {
  DEFAULT_DESKTOP_NOTIFICATION_CONFIG,
  DesktopNotificationConfigSchema,
  type CoreEvent,
  type DesktopNotificationConfig,
  type NotificationDomain,
} from "@talaria/types";
import type {
  DesktopLocale,
  DesktopNotificationTarget,
  TalariaConnectionConfig,
} from "../shared/bridge.js";
import {
  DEFAULT_ANOMALY_NOTIFICATION_COOLDOWN_MS,
  DESKTOP_DOMAIN_SOUNDS,
  MAX_DESKTOP_SEEN_IDS,
  MAX_DESKTOP_TRACKED_ANOMALIES,
  buildDesktopNotificationPayload,
  createNotificationDedupState,
  extractOverlayAnchorTs,
  type AnomalyNotificationTrackState,
  type BuildDesktopNotificationOptions,
  type DesktopNotificationPayload,
  type NotificationDedupState,
} from "../shared/notification-payload.js";
import type { TrayExternalAiState } from "./tray-controller.js";

export {
  DEFAULT_ANOMALY_NOTIFICATION_COOLDOWN_MS,
  DESKTOP_DOMAIN_SOUNDS,
  MAX_DESKTOP_SEEN_IDS,
  MAX_DESKTOP_TRACKED_ANOMALIES,
  buildDesktopNotificationPayload,
  createNotificationDedupState,
  extractOverlayAnchorTs,
  type AnomalyNotificationTrackState,
  type BuildDesktopNotificationOptions,
  type DesktopNotificationPayload,
  type NotificationDedupState,
};

export interface WindowVisibilityLike {
  isDestroyed?(): boolean;
  isVisible?(): boolean;
  isFocused?(): boolean;
  isMinimized?(): boolean;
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
      if (event.type !== "wakeup.updated" || event.wakeup.status !== "COMPLETED") {
        return;
      }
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
