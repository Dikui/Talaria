import { deflateSync } from "node:zlib";
import type { MenuItemConstructorOptions } from "electron";
import type { DesktopDaemonState, DesktopLocale } from "../shared/bridge.js";

export interface TrayExternalAiState {
  readonly status: "online" | "idle";
  readonly activeClientCount: number;
  readonly latestActor?: string | null;
}

export interface TrayStateSnapshot {
  readonly locale: DesktopLocale;
  readonly daemonStatus: DesktopDaemonState;
  readonly windowVisible: boolean;
  readonly keepDaemonOnClose: boolean;
  readonly externalAi: TrayExternalAiState;
  readonly unreadAlertCount: number;
  readonly waitingWakeupCount: number;
}

export interface TrayMenuCallbacks {
  readonly onOpenWorkbench: () => void;
  readonly onToggleKeepDaemonOnClose: (next: boolean) => void;
  readonly onRestartDaemon?: () => void;
  readonly onSendTestNotification?: () => void;
  readonly onQuitTalaria: () => void;
}

export interface TrayLike {
  setContextMenu(menu: unknown): void;
  setToolTip(tooltip: string): void;
  setTitle?(title: string): void;
  on(event: "double-click" | "click", listener: () => void): unknown;
  destroy(): void;
}

export interface TrayImageLike {
  setTemplateImage?(option: boolean): void;
}

export interface TrayControllerDeps {
  readonly createTray: (image: TrayImageLike) => TrayLike;
  readonly buildMenu: (template: MenuItemConstructorOptions[]) => unknown;
  readonly createTemplateImage: () => TrayImageLike;
  readonly callbacks: TrayMenuCallbacks;
  readonly initialState?: Partial<TrayStateSnapshot>;
  readonly platform?: NodeJS.Platform;
}

const DEFAULT_TRAY_STATE: TrayStateSnapshot = {
  locale: "zh-CN",
  daemonStatus: "running",
  windowVisible: true,
  keepDaemonOnClose: true,
  externalAi: {
    status: "idle",
    activeClientCount: 0,
    latestActor: null,
  },
  unreadAlertCount: 0,
  waitingWakeupCount: 0,
};

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/**
 * Generates an 18x18 monochrome template PNG representing three Talaria candles
 * for macOS menu bar rendering (dark/light adaptive via `setTemplateImage(true)`).
 */
export function buildTalariaTrayIconPng(): Buffer {
  const size = 18;
  const rows = Buffer.alloc(size * (1 + size * 4));
  const setPx = (x: number, y: number, alpha = 255) => {
    if (x < 0 || x >= size || y < 0 || y >= size) return;
    const offset = y * (1 + size * 4) + 1 + x * 4;
    rows[offset] = 0;
    rows[offset + 1] = 0;
    rows[offset + 2] = 0;
    rows[offset + 3] = alpha;
  };
  const fillRect = (x0: number, y0: number, w: number, h: number, alpha = 255) => {
    for (let y = y0; y < y0 + h; y += 1) {
      for (let x = x0; x < x0 + w; x += 1) {
        setPx(x, y, alpha);
      }
    }
  };

  // Left candle
  fillRect(4, 4, 1, 10);
  fillRect(3, 6, 3, 5);
  // Center taller candle
  fillRect(9, 2, 1, 14);
  fillRect(8, 4, 3, 8);
  // Right candle
  fillRect(14, 5, 1, 9);
  fillRect(13, 7, 3, 5);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(rows)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function formatDaemonStatusLabel(state: TrayStateSnapshot): string {
  const isZh = state.locale === "zh-CN";
  switch (state.daemonStatus) {
    case "running":
      if (!state.windowVisible && state.keepDaemonOnClose) {
        return isZh ? "守护进程：后台运行中" : "Daemon: Running (Background)";
      }
      return isZh ? "守护进程：运行中" : "Daemon: Running";
    case "recovering":
      return isZh ? "守护进程：正在重连恢复..." : "Daemon: Recovering...";
    case "stopped":
      return isZh ? "守护进程：已停止" : "Daemon: Stopped";
  }
}

function formatExternalAiLabel(state: TrayStateSnapshot): string {
  const isZh = state.locale === "zh-CN";
  const { status, activeClientCount, latestActor } = state.externalAi;
  if (status === "online" && activeClientCount > 0) {
    return isZh
      ? `外部 AI：在线 (${activeClientCount} 个连接)`
      : `External AI: Online (${activeClientCount} active)`;
  }
  if (latestActor) {
    return isZh ? `外部 AI：空闲 (${latestActor})` : `External AI: Idle (${latestActor})`;
  }
  return isZh ? "外部 AI：空闲" : "External AI: Idle";
}

function formatPendingAlertsLabel(state: TrayStateSnapshot): string {
  const isZh = state.locale === "zh-CN";
  if (state.waitingWakeupCount > 0) {
    return isZh
      ? `未读预警：${state.unreadAlertCount} · 待响应唤醒：${state.waitingWakeupCount}`
      : `Unread Alerts: ${state.unreadAlertCount} · Pending Wakeups: ${state.waitingWakeupCount}`;
  }
  return isZh
    ? `未读预警：${state.unreadAlertCount}`
    : `Unread Alerts: ${state.unreadAlertCount}`;
}

export function buildTrayTooltip(state: TrayStateSnapshot): string {
  const isZh = state.locale === "zh-CN";
  const daemonPart = formatDaemonStatusLabel(state);
  const aiPart = formatExternalAiLabel(state);
  const unreadPart = formatPendingAlertsLabel(state);
  return isZh
    ? `Talaria — ${daemonPart} | ${aiPart} | ${unreadPart}`
    : `Talaria — ${daemonPart} | ${aiPart} | ${unreadPart}`;
}

export function buildTrayMenuTemplate(
  state: TrayStateSnapshot,
  callbacks: TrayMenuCallbacks,
): MenuItemConstructorOptions[] {
  const isZh = state.locale === "zh-CN";
  const items: MenuItemConstructorOptions[] = [
    {
      id: "daemon-status",
      label: formatDaemonStatusLabel(state),
      enabled: false,
    },
    {
      id: "external-ai-status",
      label: formatExternalAiLabel(state),
      enabled: false,
    },
    {
      id: "unread-alerts",
      label: formatPendingAlertsLabel(state),
      enabled: false,
    },
    { type: "separator" },
    {
      id: "open-workbench",
      label: isZh ? "打开工作台" : "Open Workbench",
      click: () => {
        callbacks.onOpenWorkbench();
      },
    },
    {
      id: "keep-running-on-close",
      label: isZh ? "关窗保留后台运行" : "Keep Running When Window Closed",
      type: "checkbox",
      checked: state.keepDaemonOnClose,
      click: () => {
        callbacks.onToggleKeepDaemonOnClose(!state.keepDaemonOnClose);
      },
    },
  ];

  if (callbacks.onSendTestNotification) {
    items.push({
      id: "test-notification",
      label: isZh ? "测试系统通知" : "Send Test Notification",
      click: () => {
        callbacks.onSendTestNotification?.();
      },
    });
  }

  if (state.daemonStatus === "stopped" && callbacks.onRestartDaemon) {
    items.push({
      id: "restart-daemon",
      label: isZh ? "重启守护进程" : "Restart Daemon",
      click: () => {
        callbacks.onRestartDaemon?.();
      },
    });
  }

  items.push(
    { type: "separator" },
    {
      id: "quit-talaria",
      label: isZh ? "退出 Talaria" : "Quit Talaria",
      click: () => {
        callbacks.onQuitTalaria();
      },
    },
  );

  return items;
}

/**
 * Manages the macOS/desktop menu bar Tray icon and live status menu lifecycle.
 */
export class TrayController {
  private readonly deps: TrayControllerDeps;
  private readonly platform: NodeJS.Platform;
  private state: TrayStateSnapshot;
  private tray: TrayLike | null = null;

  constructor(deps: TrayControllerDeps) {
    this.deps = deps;
    this.platform = deps.platform ?? process.platform;
    this.state = {
      ...DEFAULT_TRAY_STATE,
      ...deps.initialState,
      externalAi: {
        ...DEFAULT_TRAY_STATE.externalAi,
        ...deps.initialState?.externalAi,
      },
    };
  }

  init(): void {
    if (this.tray) return;
    const image = this.deps.createTemplateImage();
    if (this.platform === "darwin") {
      image.setTemplateImage?.(true);
    }
    const tray = this.deps.createTray(image);
    tray.on("double-click", () => {
      this.deps.callbacks.onOpenWorkbench();
    });
    this.tray = tray;
    this.render();
  }

  getState(): TrayStateSnapshot {
    return this.state;
  }

  updateState(patch: Partial<TrayStateSnapshot>): void {
    const next: TrayStateSnapshot = {
      ...this.state,
      ...patch,
      externalAi: patch.externalAi
        ? { ...this.state.externalAi, ...patch.externalAi }
        : this.state.externalAi,
    };
    const unchanged =
      next.locale === this.state.locale &&
      next.daemonStatus === this.state.daemonStatus &&
      next.windowVisible === this.state.windowVisible &&
      next.keepDaemonOnClose === this.state.keepDaemonOnClose &&
      next.unreadAlertCount === this.state.unreadAlertCount &&
      next.waitingWakeupCount === this.state.waitingWakeupCount &&
      next.externalAi.status === this.state.externalAi.status &&
      next.externalAi.activeClientCount === this.state.externalAi.activeClientCount &&
      next.externalAi.latestActor === this.state.externalAi.latestActor;
    if (unchanged) return;
    this.state = next;
    this.render();
  }

  render(): void {
    if (!this.tray) return;
    const template = buildTrayMenuTemplate(this.state, this.deps.callbacks);
    const menu = this.deps.buildMenu(template);
    this.tray.setContextMenu(menu);
    this.tray.setToolTip(buildTrayTooltip(this.state));
    if (this.platform === "darwin" && this.tray.setTitle) {
      const badge =
        this.state.unreadAlertCount > 0
          ? String(this.state.unreadAlertCount)
          : this.state.daemonStatus === "recovering"
            ? "!"
            : "";
      this.tray.setTitle(badge);
    }
  }

  destroy(): void {
    if (!this.tray) return;
    this.tray.destroy();
    this.tray = null;
  }
}
