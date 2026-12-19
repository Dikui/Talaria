import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type { NotificationDomain } from "@talaria/types";
import {
  TALARIA_IPC_CHANNELS,
  type DesktopDaemonStatus,
  type DesktopLocale,
  type DesktopNotificationResult,
  type DesktopNotificationTarget,
  type DesktopTheme,
  type EncryptedCredentialSlotSummary,
  type SaveEncryptedCredentialInput,
  type TalariaBridge,
  type TalariaConnectionConfig,
} from "../shared/bridge.js";

function subscribeIpcEvent<T>(
  channel: string,
  listener: (payload: T) => void,
): () => void {
  const wrapped = (_event: IpcRendererEvent, payload: T) => {
    listener(payload);
  };
  ipcRenderer.on(channel, wrapped);
  return () => {
    ipcRenderer.removeListener(channel, wrapped);
  };
}

const bridge: TalariaBridge = {
  macosTitleBarInset: process.platform === "darwin",
  getConnectionConfig(): Promise<TalariaConnectionConfig> {
    return ipcRenderer.invoke(TALARIA_IPC_CHANNELS.GET_CONNECTION_CONFIG) as Promise<
      TalariaConnectionConfig
    >;
  },
  setKeepDaemonOnClose(keep: boolean): Promise<void> {
    return ipcRenderer.invoke(TALARIA_IPC_CHANNELS.SET_KEEP_DAEMON_ON_CLOSE, keep) as Promise<void>;
  },
  getKeepDaemonOnClose(): Promise<boolean> {
    return ipcRenderer.invoke(TALARIA_IPC_CHANNELS.GET_KEEP_DAEMON_ON_CLOSE) as Promise<boolean>;
  },
  setLocale(locale: DesktopLocale): Promise<void> {
    return ipcRenderer.invoke(TALARIA_IPC_CHANNELS.SET_LOCALE, locale) as Promise<void>;
  },
  setTheme(theme: DesktopTheme): Promise<void> {
    return ipcRenderer.invoke(TALARIA_IPC_CHANNELS.SET_THEME, theme) as Promise<void>;
  },
  isFullScreen(): Promise<boolean> {
    return ipcRenderer.invoke(TALARIA_IPC_CHANNELS.GET_FULL_SCREEN) as Promise<boolean>;
  },
  setUnreadAlertCount(count: number): Promise<void> {
    return ipcRenderer.invoke(TALARIA_IPC_CHANNELS.SET_UNREAD_ALERT_COUNT, count) as Promise<void>;
  },
  getDaemonStatus(): Promise<DesktopDaemonStatus> {
    return ipcRenderer.invoke(TALARIA_IPC_CHANNELS.GET_DAEMON_STATUS) as Promise<
      DesktopDaemonStatus
    >;
  },
  recoverDaemon(): Promise<TalariaConnectionConfig> {
    return ipcRenderer.invoke(TALARIA_IPC_CHANNELS.RECOVER_DAEMON) as Promise<
      TalariaConnectionConfig
    >;
  },
  sendTestNotification(domain?: NotificationDomain): Promise<DesktopNotificationResult> {
    return ipcRenderer.invoke(
      TALARIA_IPC_CHANNELS.SEND_TEST_NOTIFICATION,
      domain,
    ) as Promise<DesktopNotificationResult>;
  },
  consumePendingNotificationNavigation(): Promise<DesktopNotificationTarget | null> {
    return ipcRenderer.invoke(
      TALARIA_IPC_CHANNELS.CONSUME_PENDING_NOTIFICATION_NAVIGATION,
    ) as Promise<DesktopNotificationTarget | null>;
  },
  listCredentialSlots(): Promise<readonly EncryptedCredentialSlotSummary[]> {
    return ipcRenderer.invoke(
      TALARIA_IPC_CHANNELS.CREDENTIAL_LIST_SLOTS,
    ) as Promise<readonly EncryptedCredentialSlotSummary[]>;
  },
  saveCredentialSlot(
    input: SaveEncryptedCredentialInput,
  ): Promise<EncryptedCredentialSlotSummary> {
    return ipcRenderer.invoke(
      TALARIA_IPC_CHANNELS.CREDENTIAL_SET,
      input,
    ) as Promise<EncryptedCredentialSlotSummary>;
  },
  deleteCredentialSlot(slotId: string): Promise<boolean> {
    return ipcRenderer.invoke(
      TALARIA_IPC_CHANNELS.CREDENTIAL_DELETE,
      slotId,
    ) as Promise<boolean>;
  },
  onKeepDaemonOnCloseChanged(listener: (keep: boolean) => void): () => void {
    return subscribeIpcEvent(TALARIA_IPC_CHANNELS.KEEP_DAEMON_ON_CLOSE_CHANGED, listener);
  },
  onFullScreenChanged(listener: (isFullScreen: boolean) => void): () => void {
    return subscribeIpcEvent(TALARIA_IPC_CHANNELS.FULL_SCREEN_CHANGED, listener);
  },
  onNotificationNavigate(listener: (target: DesktopNotificationTarget) => void): () => void {
    return subscribeIpcEvent(TALARIA_IPC_CHANNELS.NOTIFICATION_NAVIGATE, listener);
  },
  onDaemonStatusChanged(listener: (status: DesktopDaemonStatus) => void): () => void {
    return subscribeIpcEvent(TALARIA_IPC_CHANNELS.DAEMON_STATUS_CHANGED, listener);
  },
  onConnectionUpdated(listener: (config: TalariaConnectionConfig) => void): () => void {
    return subscribeIpcEvent(TALARIA_IPC_CHANNELS.CONNECTION_UPDATED, listener);
  },
};

contextBridge.exposeInMainWorld("talariaBridge", bridge);
