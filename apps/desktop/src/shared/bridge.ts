import type { NotificationDomain, Timeframe } from "@talaria/types";

export type DesktopLocale = "zh-CN" | "en";

export type DesktopTheme = "dark" | "light";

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

export interface EncryptedCredentialSlotSummary {
  readonly slotId: string;
  readonly venue: "binance" | "okx";
  readonly label: string;
  readonly updatedTs: number;
  readonly encryptedWithSafeStorage: boolean;
}

export interface SaveEncryptedCredentialInput {
  readonly slotId: string;
  readonly venue: "binance" | "okx";
  readonly label: string;
  readonly apiKey: string;
  readonly apiSecret: string;
  readonly passphrase?: string;
}

export interface TalariaBridge {
  readonly macosTitleBarInset?: boolean;
  getConnectionConfig(): Promise<TalariaConnectionConfig>;
  setKeepDaemonOnClose(keep: boolean): Promise<void>;
  getKeepDaemonOnClose?: () => Promise<boolean>;
  setLocale?: (locale: DesktopLocale) => Promise<void>;
  setTheme?: (theme: DesktopTheme) => Promise<void>;
  isFullScreen?: () => Promise<boolean>;
  setUnreadAlertCount?: (count: number) => Promise<void>;
  getDaemonStatus?: () => Promise<DesktopDaemonStatus>;
  recoverDaemon?: () => Promise<TalariaConnectionConfig>;
  sendTestNotification?: (domain?: NotificationDomain) => Promise<DesktopNotificationResult>;
  consumePendingNotificationNavigation?: () => Promise<DesktopNotificationTarget | null>;
  listCredentialSlots?: () => Promise<readonly EncryptedCredentialSlotSummary[]>;
  saveCredentialSlot?: (
    input: SaveEncryptedCredentialInput,
  ) => Promise<EncryptedCredentialSlotSummary>;
  deleteCredentialSlot?: (slotId: string) => Promise<boolean>;
  onKeepDaemonOnCloseChanged?: (listener: (keep: boolean) => void) => () => void;
  onFullScreenChanged?: (listener: (isFullScreen: boolean) => void) => () => void;
  onNotificationNavigate?: (listener: (target: DesktopNotificationTarget) => void) => () => void;
  onDaemonStatusChanged?: (listener: (status: DesktopDaemonStatus) => void) => () => void;
  onConnectionUpdated?: (listener: (config: TalariaConnectionConfig) => void) => () => void;
}

export const TALARIA_IPC_CHANNELS = {
  GET_CONNECTION_CONFIG: "talaria:getConnectionConfig",
  SET_KEEP_DAEMON_ON_CLOSE: "talaria:setKeepDaemonOnClose",
  GET_KEEP_DAEMON_ON_CLOSE: "talaria:getKeepDaemonOnClose",
  SET_LOCALE: "talaria:setLocale",
  SET_THEME: "talaria:setTheme",
  GET_FULL_SCREEN: "talaria:getFullScreen",
  SET_UNREAD_ALERT_COUNT: "talaria:setUnreadAlertCount",
  GET_DAEMON_STATUS: "talaria:getDaemonStatus",
  RECOVER_DAEMON: "talaria:recoverDaemon",
  SEND_TEST_NOTIFICATION: "talaria:sendTestNotification",
  CONSUME_PENDING_NOTIFICATION_NAVIGATION: "talaria:consumePendingNotificationNavigation",
  CREDENTIAL_LIST_SLOTS: "talaria:credential:listSlots",
  CREDENTIAL_SET: "talaria:credential:set",
  CREDENTIAL_DELETE: "talaria:credential:delete",
  KEEP_DAEMON_ON_CLOSE_CHANGED: "talaria:keepDaemonOnCloseChanged",
  FULL_SCREEN_CHANGED: "talaria:fullScreenChanged",
  NOTIFICATION_NAVIGATE: "talaria:notificationNavigate",
  DAEMON_STATUS_CHANGED: "talaria:daemonStatusChanged",
  CONNECTION_UPDATED: "talaria:connectionUpdated",
} as const;
