import type { NotificationDomain, Timeframe } from "@talaria/types";

export type DesktopLocale = "zh-CN" | "en";

export type DesktopDaemonState = "running" | "recovering" | "stopped";

export interface DesktopDaemonStatus {
  readonly state: DesktopDaemonState;
  readonly error?: string;
  readonly restartAttempts: number;
}

export type DesktopNotificationKind =
  | "alert_triggered"
  | "ai_overlay_created"
  | "ai_briefing_created"
  | "ai_alert_created"
  | "ai_wakeup_completed"
  | "ai_plugin_saved"
  | "system_anomaly"
  | "system_mode_changed";

export type DesktopNotificationPanel =
  | "triggers"
  | "alerts"
  | "overlays"
  | "briefings"
  | "system_health";

export interface DesktopNotificationTarget {
  readonly kind: DesktopNotificationKind;
  readonly instrumentId: string;
  readonly timeframe?: Timeframe;
  readonly panel: DesktopNotificationPanel;
  readonly eventId: string;
  readonly snapshotId?: string;
  readonly ts?: number;
}

export interface TalariaConnectionConfig {
  readonly baseUrl: string;
  readonly wsUrl: string;
  readonly humanToken: string;
  readonly keepDaemonOnClose?: boolean;
  readonly locale?: DesktopLocale;
}

export interface DesktopNotificationResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly forcedWhileDisabled?: boolean;
}

export interface TalariaBridge {
  getConnectionConfig(): Promise<TalariaConnectionConfig>;
  setKeepDaemonOnClose(keep: boolean): Promise<void>;
  getKeepDaemonOnClose?: () => Promise<boolean>;
  setLocale?: (locale: DesktopLocale) => Promise<void>;
  setUnreadAlertCount?: (count: number) => Promise<void>;
  getDaemonStatus?: () => Promise<DesktopDaemonStatus>;
  recoverDaemon?: () => Promise<TalariaConnectionConfig>;
  sendTestNotification?: (domain?: NotificationDomain) => Promise<DesktopNotificationResult>;
  consumePendingNotificationNavigation?: () => Promise<DesktopNotificationTarget | null>;
  onKeepDaemonOnCloseChanged?: (listener: (keep: boolean) => void) => () => void;
  onNotificationNavigate?: (listener: (target: DesktopNotificationTarget) => void) => () => void;
  onDaemonStatusChanged?: (listener: (status: DesktopDaemonStatus) => void) => () => void;
  onConnectionUpdated?: (listener: (config: TalariaConnectionConfig) => void) => () => void;
}

export const TALARIA_IPC_CHANNELS = {
  GET_CONNECTION_CONFIG: "talaria:getConnectionConfig",
  SET_KEEP_DAEMON_ON_CLOSE: "talaria:setKeepDaemonOnClose",
  GET_KEEP_DAEMON_ON_CLOSE: "talaria:getKeepDaemonOnClose",
  SET_LOCALE: "talaria:setLocale",
  SET_UNREAD_ALERT_COUNT: "talaria:setUnreadAlertCount",
  GET_DAEMON_STATUS: "talaria:getDaemonStatus",
  RECOVER_DAEMON: "talaria:recoverDaemon",
  SEND_TEST_NOTIFICATION: "talaria:sendTestNotification",
  CONSUME_PENDING_NOTIFICATION_NAVIGATION: "talaria:consumePendingNotificationNavigation",
  KEEP_DAEMON_ON_CLOSE_CHANGED: "talaria:keepDaemonOnCloseChanged",
  NOTIFICATION_NAVIGATE: "talaria:notificationNavigate",
  DAEMON_STATUS_CHANGED: "talaria:daemonStatusChanged",
  CONNECTION_UPDATED: "talaria:connectionUpdated",
} as const;
