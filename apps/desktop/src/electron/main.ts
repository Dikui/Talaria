import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  safeStorage,
  session,
  Tray,
  type BrowserWindowConstructorOptions,
} from "electron";
import { NOTIFICATION_DOMAINS, type NotificationDomain } from "@talaria/types";
import { parseElectronProxyString } from "@talaria/daemon";
import {
  TALARIA_IPC_CHANNELS,
  type DesktopDaemonStatus,
  type DesktopLocale,
  type DesktopNotificationResult,
  type DesktopNotificationTarget,
  type DesktopTheme,
  type EncryptedCredentialSlotSummary,
  type SaveEncryptedCredentialInput,
  type TalariaConnectionConfig,
} from "../shared/bridge.js";
import { SafeStorageCredentialVault } from "./credential-vault.js";
import { DaemonManager, type DaemonRunMode } from "./daemon-manager.js";
import { DESKTOP_DOMAIN_SOUNDS, DesktopRuntimeMonitor } from "./desktop-monitor.js";
import { acquireGlobalSingleInstance } from "./single-instance.js";
import { buildTalariaTrayIconPng, TrayController } from "./tray-controller.js";

export interface ElectronCommandLineLike {
  getSwitchValue(name: string): string;
  appendSwitch(name: string, value?: string): void;
}

export const MACOS_DISABLED_CHROMIUM_FEATURES = ["MacWebContentsOcclusion"] as const;

/**
 * Disables Chromium's MacWebContentsOcclusion before `app.whenReady()` on macOS
 * to prevent covered / Stage Manager windows from silently dropping mouse and
 * keyboard input after returning to the foreground (Electron #56266).
 * Preserves and merges any pre-existing `--disable-features` values.
 */
export function configureElectronRuntimeSwitches(
  commandLine: ElectronCommandLineLike = app.commandLine,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== "darwin") {
    return;
  }
  const existing = commandLine
    .getSwitchValue("disable-features")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  const merged = Array.from(new Set([...existing, ...MACOS_DISABLED_CHROMIUM_FEATURES]));
  commandLine.appendSwitch("disable-features", merged.join(","));
}

export function configureElectronSingleInstanceIdentity(): void {
  app.setName("Talaria");
  const customUserData = process.env.TALARIA_USER_DATA_DIR?.trim();
  const userDataDir =
    customUserData && customUserData.length > 0
      ? path.resolve(customUserData)
      : path.join(app.getPath("appData"), "Talaria");
  app.setPath("userData", userDataDir);
}

export interface DesktopCliArgs {
  readonly mode: DaemonRunMode;
  readonly dataDir?: string;
  readonly keepDaemonOnClose: boolean;
  readonly explicitKeepDaemonOnClose?: boolean;
}

export function resolveInitialDesktopLocale(systemLocale: string): DesktopLocale {
  return systemLocale.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

export function parseDesktopCliArgs(argv: readonly string[]): DesktopCliArgs {
  let mode: DaemonRunMode = "live";
  let dataDir: string | undefined;
  let keepDaemonOnClose = true;
  let explicitKeepDaemonOnClose: boolean | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--live") {
      mode = "live";
    } else if (arg === "--demo" || arg === "--demo-fixtures") {
      mode = "demo";
    } else if (arg === "--keep-daemon") {
      keepDaemonOnClose = true;
      explicitKeepDaemonOnClose = true;
    } else if (arg === "--no-keep-daemon") {
      keepDaemonOnClose = false;
      explicitKeepDaemonOnClose = false;
    } else if (arg === "--data-dir") {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        dataDir = next;
        i += 1;
      }
    }
  }

  return {
    mode,
    ...(dataDir !== undefined ? { dataDir } : {}),
    keepDaemonOnClose,
    ...(explicitKeepDaemonOnClose !== undefined ? { explicitKeepDaemonOnClose } : {}),
  };
}

export function resolveDesktopAppIconPath(
  fromDir = path.dirname(fileURLToPath(import.meta.url)),
): string | null {
  const iconPath = path.resolve(fromDir, "../../assets/talaria-icon.png");
  return existsSync(iconPath) ? iconPath : null;
}

export function createTalariaTrayNativeImage(): Electron.NativeImage {
  const image = nativeImage.createEmpty();
  image.addRepresentation({
    scaleFactor: 1,
    width: 18,
    height: 18,
    buffer: buildTalariaTrayIconPng(1),
  });
  image.addRepresentation({
    scaleFactor: 2,
    width: 36,
    height: 36,
    buffer: buildTalariaTrayIconPng(2),
  });
  return image;
}

export const WORKBENCH_WINDOW_BACKGROUND_COLORS: Readonly<Record<DesktopTheme, string>> = {
  dark: "#0d1118",
  light: "#f8fafc",
};

export const MACOS_TRAFFIC_LIGHT_POSITION = { x: 14, y: 13 } as const;

export function resolveWorkbenchWindowBackgroundColor(theme: DesktopTheme = "dark"): string {
  return WORKBENCH_WINDOW_BACKGROUND_COLORS[theme];
}

export function applyWorkbenchWindowTheme(
  theme: DesktopTheme,
  targets: {
    readonly nativeTheme?: { themeSource: "system" | "light" | "dark" };
    readonly mainWindow?: { isDestroyed?(): boolean; setBackgroundColor(color: string): void } | null;
  },
): void {
  if (targets.nativeTheme) {
    targets.nativeTheme.themeSource = theme;
  }
  if (targets.mainWindow && !targets.mainWindow.isDestroyed?.()) {
    targets.mainWindow.setBackgroundColor(resolveWorkbenchWindowBackgroundColor(theme));
  }
}

export function createWorkbenchWindowOptions(
  preloadPath: string,
  iconPath?: string | null,
  platform: NodeJS.Platform = process.platform,
  theme: DesktopTheme = "dark",
): BrowserWindowConstructorOptions {
  return {
    width: 1440,
    height: 900,
    minWidth: 390,
    minHeight: 640,
    title: "",
    backgroundColor: resolveWorkbenchWindowBackgroundColor(theme),
    ...(platform === "darwin"
      ? {
          titleBarStyle: "hidden" as const,
          trafficLightPosition: { ...MACOS_TRAFFIC_LIGHT_POSITION },
        }
      : {}),
    ...(iconPath ? { icon: iconPath } : {}),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      preload: preloadPath,
    },
  };
}

export function suppressNativeWindowTitle(win: {
  setTitle(title: string): void;
  on(event: "page-title-updated", listener: (event: { preventDefault(): void }) => void): unknown;
}): void {
  win.setTitle("");
  win.on("page-title-updated", (event) => {
    event.preventDefault();
  });
}

export interface IpcEventSenderLike {
  readonly sender?: unknown;
  readonly senderFrame?: unknown;
}

export interface MainWindowLike {
  isDestroyed?(): boolean;
  readonly webContents: {
    readonly mainFrame: unknown;
  };
}

export interface NavigationGuardWindowLike {
  readonly webContents: {
    on(
      event: "will-navigate",
      listener: (event: { preventDefault(): void }, url: string) => void,
    ): unknown;
    setWindowOpenHandler(
      handler: (details: { readonly url: string }) => { readonly action: "deny" },
    ): void;
  };
}

export type RendererLoadTarget =
  | { readonly type: "url"; readonly url: string }
  | {
      readonly type: "file";
      readonly filePath: string;
      readonly query: Readonly<Record<string, string>>;
    };

/** Validates that an IPC call originates from the active workbench main frame. */
export function isTrustedIpcSender(
  event: IpcEventSenderLike,
  mainWindow: MainWindowLike | null,
): boolean {
  if (!mainWindow || mainWindow.isDestroyed?.()) {
    return false;
  }
  return (
    event.sender != null &&
    event.senderFrame != null &&
    event.sender === mainWindow.webContents &&
    event.senderFrame === mainWindow.webContents.mainFrame
  );
}

/** Registers hardened workbench IPC handlers that reject untrusted senders/frames. */
export function registerWorkbenchIpcHandlers(
  ipc: {
    handle(
      channel: string,
      listener: (event: IpcEventSenderLike, ...args: unknown[]) => unknown,
    ): void;
  },
  deps: {
    readonly getMainWindow: () => MainWindowLike | null;
    readonly getConnection: () => TalariaConnectionConfig;
    readonly getKeepDaemonOnClose: () => boolean;
    readonly setKeepDaemonOnClose: (keep: boolean) => void;
    readonly getLocale?: () => DesktopLocale;
    readonly setLocale?: (locale: DesktopLocale) => void;
    readonly setTheme?: (theme: DesktopTheme) => void;
    readonly isFullScreen?: () => boolean;
    readonly setUnreadAlertCount?: (count: number) => void;
    readonly getDaemonStatus?: () => DesktopDaemonStatus;
    readonly recoverDaemon?: () => Promise<TalariaConnectionConfig>;
    readonly sendTestNotification?: (
      domain?: NotificationDomain,
    ) => Promise<DesktopNotificationResult>;
    readonly consumePendingNotificationNavigation?: () => DesktopNotificationTarget | null;
    readonly credentialVault?: Pick<
      SafeStorageCredentialVault,
      "listSlots" | "saveSlot" | "deleteSlot"
    >;
  },
): void {
  const assertTrusted = (event: IpcEventSenderLike): void => {
    if (!isTrustedIpcSender(event, deps.getMainWindow())) {
      throw new Error("Untrusted IPC sender");
    }
  };

  ipc.handle(TALARIA_IPC_CHANNELS.GET_CONNECTION_CONFIG, (event) => {
    assertTrusted(event);
    return {
      ...deps.getConnection(),
      keepDaemonOnClose: deps.getKeepDaemonOnClose(),
      ...(deps.getLocale ? { locale: deps.getLocale() } : {}),
    };
  });

  ipc.handle(TALARIA_IPC_CHANNELS.SET_KEEP_DAEMON_ON_CLOSE, (event, keep: unknown) => {
    assertTrusted(event);
    deps.setKeepDaemonOnClose(Boolean(keep));
  });

  ipc.handle(TALARIA_IPC_CHANNELS.GET_KEEP_DAEMON_ON_CLOSE, (event) => {
    assertTrusted(event);
    return deps.getKeepDaemonOnClose();
  });

  ipc.handle(TALARIA_IPC_CHANNELS.SET_LOCALE, (event, locale: unknown) => {
    assertTrusted(event);
    if (locale === "zh-CN" || locale === "en") {
      deps.setLocale?.(locale);
    }
  });

  ipc.handle(TALARIA_IPC_CHANNELS.SET_THEME, (event, theme: unknown) => {
    assertTrusted(event);
    if (theme === "dark" || theme === "light") {
      deps.setTheme?.(theme);
    }
  });

  ipc.handle(TALARIA_IPC_CHANNELS.GET_FULL_SCREEN, (event) => {
    assertTrusted(event);
    return Boolean(deps.isFullScreen?.());
  });

  ipc.handle(TALARIA_IPC_CHANNELS.SET_UNREAD_ALERT_COUNT, (event, count: unknown) => {
    assertTrusted(event);
    if (typeof count === "number" && Number.isFinite(count) && count >= 0) {
      deps.setUnreadAlertCount?.(Math.floor(count));
    }
  });

  ipc.handle(TALARIA_IPC_CHANNELS.GET_DAEMON_STATUS, (event) => {
    assertTrusted(event);
    return (
      deps.getDaemonStatus?.() ?? {
        state: "running",
        restartAttempts: 0,
      }
    );
  });

  ipc.handle(TALARIA_IPC_CHANNELS.RECOVER_DAEMON, (event) => {
    assertTrusted(event);
    if (deps.recoverDaemon) {
      return deps.recoverDaemon();
    }
    return Promise.resolve({
      ...deps.getConnection(),
      keepDaemonOnClose: deps.getKeepDaemonOnClose(),
    });
  });

  ipc.handle(TALARIA_IPC_CHANNELS.SEND_TEST_NOTIFICATION, (event, rawDomain?: unknown) => {
    assertTrusted(event);
    if (deps.sendTestNotification) {
      const domain =
        typeof rawDomain === "string" &&
        (NOTIFICATION_DOMAINS as readonly string[]).includes(rawDomain)
          ? (rawDomain as NotificationDomain)
          : undefined;
      return deps.sendTestNotification(domain);
    }
    const isZh = (deps.getLocale?.() ?? "zh-CN") === "zh-CN";
    return Promise.resolve({
      ok: false,
      error: isZh ? "系统通知功能不可用" : "Notifications unavailable",
    });
  });

  ipc.handle(TALARIA_IPC_CHANNELS.CONSUME_PENDING_NOTIFICATION_NAVIGATION, (event) => {
    assertTrusted(event);
    return deps.consumePendingNotificationNavigation?.() ?? null;
  });

  ipc.handle(TALARIA_IPC_CHANNELS.CREDENTIAL_LIST_SLOTS, (event): readonly EncryptedCredentialSlotSummary[] => {
    assertTrusted(event);
    return deps.credentialVault?.listSlots() ?? [];
  });

  ipc.handle(TALARIA_IPC_CHANNELS.CREDENTIAL_SET, (event, input: unknown): EncryptedCredentialSlotSummary => {
    assertTrusted(event);
    if (!deps.credentialVault) {
      throw new Error("Credential vault unavailable");
    }
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("Invalid credential payload");
    }
    return deps.credentialVault.saveSlot(input as SaveEncryptedCredentialInput);
  });

  ipc.handle(TALARIA_IPC_CHANNELS.CREDENTIAL_DELETE, (event, slotId: unknown): boolean => {
    assertTrusted(event);
    if (!deps.credentialVault || typeof slotId !== "string") {
      return false;
    }
    return deps.credentialVault.deleteSlot(slotId);
  });
}

export interface BackgroundCloseWindowLike {
  on(event: "close", listener: (event: { preventDefault(): void }) => void): unknown;
  hide(): void;
}

/**
 * Intercepts window close to hide into the menu bar tray when background mode is active
 * and the user did not trigger an explicit quit.
 */
export function attachBackgroundCloseBehavior(
  win: BackgroundCloseWindowLike,
  deps: {
    readonly isQuitting: () => boolean;
    readonly getKeepDaemonOnClose: () => boolean;
    readonly onWindowHidden?: () => void;
  },
): void {
  win.on("close", (event) => {
    if (!deps.isQuitting() && deps.getKeepDaemonOnClose()) {
      event.preventDefault();
      win.hide();
      deps.onWindowHidden?.();
    }
  });
}

/** Builds renderer load target without embedding auth tokens in URL/file query parameters. */
export function buildRendererLoadTarget(
  connection: Pick<TalariaConnectionConfig, "baseUrl" | "wsUrl">,
  rendererHtml: string,
  devUrl?: string,
): RendererLoadTarget {
  if (devUrl) {
    const url = new URL(devUrl);
    url.searchParams.set("baseUrl", connection.baseUrl);
    url.searchParams.set("wsUrl", connection.wsUrl);
    url.searchParams.delete("token");
    url.searchParams.delete("humanToken");
    return { type: "url", url: url.toString() };
  }
  return {
    type: "file",
    filePath: rendererHtml,
    query: {
      baseUrl: connection.baseUrl,
      wsUrl: connection.wsUrl,
    },
  };
}

/** Checks whether a navigation target belongs to the trusted workbench renderer origin/file. */
export function isAllowedRendererNavigation(
  targetUrl: string,
  allowed: { readonly rendererHtml: string; readonly devUrl?: string },
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return false;
  }

  if (allowed.devUrl) {
    try {
      const devParsed = new URL(allowed.devUrl);
      return (
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        parsed.origin === devParsed.origin
      );
    } catch {
      return false;
    }
  }

  if (parsed.protocol !== "file:") {
    return false;
  }
  try {
    return path.resolve(fileURLToPath(parsed)) === path.resolve(allowed.rendererHtml);
  } catch {
    return false;
  }
}

/** Installs navigation and popup-blocking security guards on a workbench BrowserWindow. */
export function attachWindowSecurityGuards(
  win: NavigationGuardWindowLike,
  allowed: { readonly rendererHtml: string; readonly devUrl?: string },
): void {
  win.webContents.on("will-navigate", (event, url) => {
    if (!isAllowedRendererNavigation(url, allowed)) {
      event.preventDefault();
    }
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
}

export interface WebRequestSessionLike {
  readonly webRequest: {
    onBeforeSendHeaders(
      filter: { readonly urls: string[] },
      listener: (
        details: {
          readonly url: string;
          readonly webContentsId?: number;
          readonly requestHeaders: Record<string, string>;
        },
        callback: (response: { cancel?: boolean; requestHeaders?: Record<string, string> }) => void,
      ) => void,
    ): void;
    onHeadersReceived(
      filter: { readonly urls: string[] },
      listener: (
        details: {
          readonly url: string;
          readonly webContentsId?: number;
          readonly responseHeaders?: Record<string, string[]>;
        },
        callback: (response: {
          cancel?: boolean;
          responseHeaders?: Record<string, string[]>;
        }) => void,
      ) => void,
    ): void;
  };
}

/**
 * Bridges `file://` renderer requests in Electron from opaque `Origin` (`"null"` / `"file://"`)
 * and `Sec-Fetch-Site: cross-site` (when Chromium omits `Origin` on `file://` fetch) to the
 * daemon loopback origin ONLY for the active trusted workbench webContents.
 */
export function installDesktopRendererOriginBridge(
  session: WebRequestSessionLike,
  deps: {
    readonly baseUrl: string;
    readonly wsUrl: string;
    readonly rendererHtml: string;
    readonly getTrustedWebContents: () => { readonly id: number; getURL(): string } | null;
  },
): void {
  const gatewayOrigin = new URL(deps.baseUrl).origin;
  const urlPatterns = [`${deps.baseUrl}/*`, `${deps.wsUrl}*`];

  const isTrustedFileRenderer = (webContentsId: number | undefined): boolean => {
    const trusted = deps.getTrustedWebContents();
    if (!trusted || webContentsId !== trusted.id) return false;
    return isAllowedRendererNavigation(trusted.getURL(), { rendererHtml: deps.rendererHtml });
  };

  session.webRequest.onBeforeSendHeaders({ urls: urlPatterns }, (details, callback) => {
    if (!isTrustedFileRenderer(details.webContentsId)) {
      callback({ requestHeaders: details.requestHeaders });
      return;
    }
    const headers = { ...details.requestHeaders };
    let originKey: string | undefined;
    let secFetchSiteKey: string | undefined;
    for (const key of Object.keys(headers)) {
      const lower = key.toLowerCase();
      if (lower === "origin") {
        originKey = key;
      } else if (lower === "sec-fetch-site") {
        secFetchSiteKey = key;
      }
    }
    const normalizedOrigin = originKey !== undefined ? headers[originKey]?.trim().toLowerCase() : undefined;
    const isOpaqueFileOrigin = normalizedOrigin === "null" || normalizedOrigin === "file://";
    if (originKey !== undefined && isOpaqueFileOrigin) {
      headers[originKey] = gatewayOrigin;
    }
    if (
      secFetchSiteKey !== undefined &&
      (originKey === undefined || isOpaqueFileOrigin) &&
      headers[secFetchSiteKey]?.trim().toLowerCase() === "cross-site"
    ) {
      headers[secFetchSiteKey] = "same-origin";
    }
    callback({ requestHeaders: headers });
  });

  session.webRequest.onHeadersReceived({ urls: urlPatterns }, (details, callback) => {
    const responseHeaders = details.responseHeaders ? { ...details.responseHeaders } : undefined;
    if (!responseHeaders || !isTrustedFileRenderer(details.webContentsId)) {
      callback({ responseHeaders });
      return;
    }
    for (const key of Object.keys(responseHeaders)) {
      if (key.toLowerCase() === "access-control-allow-origin") {
        const vals = responseHeaders[key] ?? [];
        if (vals.includes(gatewayOrigin)) {
          responseHeaders[key] = ["null"];
        }
      }
    }
    callback({ responseHeaders });
  });
}

/**
 * Probes Electron's Chromium proxy resolver for upstream exchange endpoints and
 * extracts the first HTTP/HTTPS/SOCKS5 proxy URL (or null for `DIRECT`).
 */
export async function resolveElectronSystemProxy(
  resolveProxyFn: (url: string) => Promise<string>,
  probeUrls: readonly string[] = ["https://fapi.binance.com", "https://www.okx.com"],
): Promise<string | null> {
  for (const url of probeUrls) {
    try {
      const raw = await resolveProxyFn(url);
      const parsed = parseElectronProxyString(raw);
      if (parsed) {
        return parsed;
      }
    } catch {
      // Try next probe URL or fall back to OS detection
    }
  }
  return null;
}

export function buildApplicationMenuTemplate(
  locale: DesktopLocale,
  platform: NodeJS.Platform = process.platform,
): Electron.MenuItemConstructorOptions[] {
  const isZh = locale === "zh-CN";
  const isMac = platform === "darwin";
  const menu: Electron.MenuItemConstructorOptions[] = [];

  if (isMac) {
    menu.push({
      label: app?.name || "Talaria",
      submenu: [
        { role: "about", label: isZh ? "关于 Talaria" : "About Talaria" },
        { type: "separator" },
        { role: "services", label: isZh ? "服务" : "Services" },
        { type: "separator" },
        { role: "hide", label: isZh ? "隐藏 Talaria" : "Hide Talaria" },
        { role: "hideOthers", label: isZh ? "隐藏其他" : "Hide Others" },
        { role: "unhide", label: isZh ? "全部显示" : "Show All" },
        { type: "separator" },
        { role: "quit", label: isZh ? "退出 Talaria" : "Quit Talaria" },
      ],
    });
  }

  menu.push({
    label: isZh ? "文件" : "File",
    submenu: [
      isMac
        ? { role: "close", label: isZh ? "关闭窗口" : "Close Window" }
        : { role: "quit", label: isZh ? "退出" : "Quit" },
    ],
  });

  menu.push({
    label: isZh ? "编辑" : "Edit",
    submenu: [
      { role: "undo", label: isZh ? "撤销" : "Undo" },
      { role: "redo", label: isZh ? "重做" : "Redo" },
      { type: "separator" },
      { role: "cut", label: isZh ? "剪切" : "Cut" },
      { role: "copy", label: isZh ? "复制" : "Copy" },
      { role: "paste", label: isZh ? "粘贴" : "Paste" },
      { role: "selectAll", label: isZh ? "全选" : "Select All" },
    ],
  });

  menu.push({
    label: isZh ? "视图" : "View",
    submenu: [
      { role: "reload", label: isZh ? "重新加载" : "Reload" },
      { role: "forceReload", label: isZh ? "强制重新加载" : "Force Reload" },
      { role: "toggleDevTools", label: isZh ? "开发者工具" : "Toggle Developer Tools" },
      { type: "separator" },
      { role: "resetZoom", label: isZh ? "实际大小" : "Actual Size" },
      { role: "zoomIn", label: isZh ? "放大" : "Zoom In" },
      { role: "zoomOut", label: isZh ? "缩小" : "Zoom Out" },
      { type: "separator" },
      { role: "togglefullscreen", label: isZh ? "切换全屏" : "Toggle Full Screen" },
    ],
  });

  menu.push({
    label: isZh ? "窗口" : "Window",
    submenu: [
      { role: "minimize", label: isZh ? "最小化" : "Minimize" },
      { role: "zoom", label: isZh ? "缩放" : "Zoom" },
      ...(isMac
        ? [
            { type: "separator" as const },
            { role: "front" as const, label: isZh ? "前置全部窗口" : "Bring All to Front" },
          ]
        : [{ role: "close" as const, label: isZh ? "关闭" : "Close" }]),
    ],
  });

  menu.push({
    label: isZh ? "帮助" : "Help",
    submenu: [],
  });

  return menu;
}

export async function startElectronWorkbench(
  argv: readonly string[] = process.argv.slice(1),
): Promise<void> {
  configureElectronSingleInstanceIdentity();
  const hasLock = app.requestSingleInstanceLock();
  if (!hasLock) {
    app.exit(0);
    return;
  }

  let focusHandler: (() => void) | null = null;
  const instanceGuard = await acquireGlobalSingleInstance({
    onFocusRequest: () => {
      focusHandler?.();
    },
  });
  if (!instanceGuard) {
    app.exit(0);
    return;
  }

  const args = parseDesktopCliArgs(argv);
  const manager = new DaemonManager({
    dataDir: args.dataDir,
    mode: args.mode,
    ...(args.explicitKeepDaemonOnClose !== undefined
      ? { keepDaemonOnClose: args.explicitKeepDaemonOnClose }
      : {}),
    resolveSystemProxy: () =>
      resolveElectronSystemProxy((url) => session.defaultSession.resolveProxy(url)),
  });

  let currentConnection = await manager.ensureDaemon();
  let currentLocale: DesktopLocale = resolveInitialDesktopLocale(app.getLocale());
  const syncApplicationMenu = (locale: DesktopLocale): void => {
    if (
      typeof Menu?.buildFromTemplate === "function" &&
      typeof Menu?.setApplicationMenu === "function"
    ) {
      Menu.setApplicationMenu(Menu.buildFromTemplate(buildApplicationMenuTemplate(locale)));
    }
  };
  syncApplicationMenu(currentLocale);
  let currentTheme: DesktopTheme = "dark";
  applyWorkbenchWindowTheme(currentTheme, { nativeTheme });
  let daemonStatus: DesktopDaemonStatus = {
    state: "running",
    restartAttempts: 0,
  };
  let pendingNavigation: DesktopNotificationTarget | null = null;
  let quitting = false;
  let windowLoaded = false;
  let recoveryInFlight: Promise<TalariaConnectionConfig> | null = null;

  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const preloadPath = path.join(currentDir, "preload.js");
  const devUrl = process.env.TALARIA_DESKTOP_DEV_URL ?? process.env.VITE_DEV_SERVER_URL;
  const rendererHtml = path.resolve(currentDir, "../renderer/index.html");
  const appIconPath = resolveDesktopAppIconPath(currentDir);

  if (process.platform === "darwin" && appIconPath && app.dock?.setIcon) {
    app.dock.setIcon(nativeImage.createFromPath(appIconPath));
  }

  let mainWindow: BrowserWindow | null = null;
  let originBridgeInstalled = false;

  const sendToRenderer = (channel: string, payload: unknown): boolean => {
    if (!mainWindow || mainWindow.isDestroyed() || !windowLoaded) {
      return false;
    }
    mainWindow.webContents.send(channel, payload);
    return true;
  };

  let trayController: TrayController;
  let monitor: DesktopRuntimeMonitor;

  const updateKeepDaemonPreference = (keep: boolean, fromTray = false): void => {
    manager.setKeepDaemonOnClose(keep);
    currentConnection = {
      ...currentConnection,
      keepDaemonOnClose: keep,
    };
    trayController.updateState({ keepDaemonOnClose: keep });
    if (fromTray) {
      sendToRenderer(TALARIA_IPC_CHANNELS.KEEP_DAEMON_ON_CLOSE_CHANGED, keep);
    }
  };

  const setDaemonStatusState = (next: DesktopDaemonStatus): void => {
    daemonStatus = next;
    trayController.updateState({ daemonStatus: next.state });
    sendToRenderer(TALARIA_IPC_CHANNELS.DAEMON_STATUS_CHANGED, next);
  };

  const triggerDaemonRecovery = (): Promise<TalariaConnectionConfig> => {
    if (recoveryInFlight) {
      return recoveryInFlight;
    }
    const attempt = daemonStatus.restartAttempts + 1;
    setDaemonStatusState({ state: "recovering", restartAttempts: attempt });

    recoveryInFlight = (async () => {
      try {
        const recovered = await manager.recoverDaemon();
        currentConnection = {
          ...recovered,
          keepDaemonOnClose: manager.getKeepDaemonOnClose(),
          locale: currentLocale,
        };
        sendToRenderer(TALARIA_IPC_CHANNELS.CONNECTION_UPDATED, currentConnection);
        setDaemonStatusState({ state: "running", restartAttempts: 0 });
        monitor.reconnectWithCurrentConnection();
        return currentConnection;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setDaemonStatusState({
          state: "stopped",
          restartAttempts: attempt,
          error: msg,
        });
        throw err;
      } finally {
        recoveryInFlight = null;
      }
    })();

    return recoveryInFlight;
  };

  const quitTalaria = (): void => {
    if (quitting) return;
    quitting = true;
    monitor.stop();
    trayController.destroy();
    void Promise.allSettled([
      manager.forceStop({ includeDiscovered: true }),
      instanceGuard.release(),
    ]).finally(() => {
      app.exit(0);
    });
  };

  const handleNotificationClick = (target: DesktopNotificationTarget): void => {
    pendingNavigation = target;
    if (target.panel === "triggers" || target.panel === "alerts") {
      monitor.setUnreadAlertCount(0);
    }
    focusHandler?.();
    if (sendToRenderer(TALARIA_IPC_CHANNELS.NOTIFICATION_NAVIGATE, target)) {
      pendingNavigation = null;
    }
  };

  const sendTestSystemNotification = (
    domain: NotificationDomain = "system_health",
  ): Promise<DesktopNotificationResult> => {
    if (!Notification.isSupported()) {
      return Promise.resolve({
        ok: false,
        error:
          currentLocale === "zh-CN"
            ? "当前平台不支持系统原生通知"
            : "OS notifications are not supported on this platform",
      });
    }
    const isZh = currentLocale === "zh-CN";
    const nowTs = Date.now();
    const cfg = monitor.getNotificationConfig();
    const forcedWhileDisabled = !cfg.enabled || cfg.domains[domain] === "off";
    const silent = cfg.domains[domain] === "silent";
    const sound = !silent && cfg.distinctSounds ? DESKTOP_DOMAIN_SOUNDS[domain] : undefined;

    let title: string;
    let body: string;
    let target: DesktopNotificationTarget;

    if (domain === "trading_alerts") {
      title = isZh
        ? "盘面预警触发 (测试) · BINANCE:BTC-USDT-PERP"
        : "Alert Triggered (Test) · BINANCE:BTC-USDT-PERP";
      body = isZh
        ? "[预警测试] 盘面预警通道测试通知，点击可跳转触发记录。"
        : "[ALERT_TEST] Test notification for Trading Alerts domain. Click to open Triggers.";
      target = {
        kind: "alert_triggered",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        panel: "triggers",
        eventId: `test-notif-${nowTs}`,
      };
    } else if (domain === "ai_updates") {
      title = isZh
        ? "AI 新增市场简报 (测试) · BINANCE:BTC-USDT-PERP"
        : "New AI Briefing (Test) · BINANCE:BTC-USDT-PERP";
      body = isZh
        ? "[AI 测试] AI 协同动态通道测试通知，点击可打开简报面板。"
        : "[AI_TEST] Test notification for AI Updates domain. Click to open Briefings.";
      target = {
        kind: "ai_briefing_created",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        panel: "briefings",
        eventId: `test-notif-${nowTs}`,
      };
    } else {
      title = isZh
        ? "系统异常 (测试) · BINANCE:BTC-USDT-PERP"
        : "System Anomaly (Test) · BINANCE:BTC-USDT-PERP";
      body = isZh
        ? "[健康测试] 这是来自 Talaria 系统健康监控的测试通知，点击可打开监控面板。"
        : "[HEALTH_TEST] Test notification from Talaria System Health Monitor. Click to open the health panel.";
      target = {
        kind: "system_anomaly",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        panel: "system_health",
        eventId: `test-notif-${nowTs}`,
        ts: nowTs,
      };
    }

    const notification = new Notification({
      title,
      body,
      silent,
      ...(sound !== undefined && process.platform === "darwin" ? { sound } : {}),
    });
    notification.on("click", () => {
      handleNotificationClick(target);
    });

    return new Promise<DesktopNotificationResult>((resolve) => {
      let settled = false;
      const finish = (result: DesktopNotificationResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => finish({ ok: true, forcedWhileDisabled }), 1_500);
      notification.once("show", () => finish({ ok: true, forcedWhileDisabled }));
      notification.once("failed", (_event, err) => {
        const fallbackErr = isZh ? "系统通知发送失败" : "Notification failed";
        const msg = typeof err === "string" ? err : String(err ?? fallbackErr);
        process.stderr.write(`[talaria-desktop] Test OS notification failed: ${msg}\n`);
        finish({ ok: false, error: msg });
      });
      try {
        notification.show();
      } catch (error) {
        finish({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  };

  trayController = new TrayController({
    createTray: (image) => new Tray(image as Electron.NativeImage),
    buildMenu: (template) => Menu.buildFromTemplate(template),
    createTemplateImage: () => createTalariaTrayNativeImage(),
    initialState: {
      locale: currentLocale,
      daemonStatus: daemonStatus.state,
      windowVisible: true,
      keepDaemonOnClose: manager.getKeepDaemonOnClose(),
    },
    callbacks: {
      onOpenWorkbench: () => {
        focusHandler?.();
      },
      onToggleKeepDaemonOnClose: (next) => {
        updateKeepDaemonPreference(next, true);
      },
      onSendTestNotification: () => {
        void sendTestSystemNotification();
      },
      onRestartDaemon: () => {
        void triggerDaemonRecovery().catch(() => {});
      },
      onQuitTalaria: () => {
        quitTalaria();
      },
    },
  });

  monitor = new DesktopRuntimeMonitor({
    getConnection: () => currentConnection,
    getLocale: () => currentLocale,
    getWindow: () => mainWindow,
    showNotification: ({ title, body, silent, sound, onClick }) => {
      if (!Notification.isSupported()) return;
      const notification = new Notification({
        title,
        body,
        silent: Boolean(silent),
        ...(sound && !silent && process.platform === "darwin" ? { sound } : {}),
      });
      notification.on("click", onClick);
      notification.on("failed", (_event, err) => {
        process.stderr.write(`[talaria-desktop] OS notification failed: ${String(err)}\n`);
      });
      notification.show();
    },
    onNotificationClick: handleNotificationClick,
    onStateUpdate: (update) => {
      trayController.updateState(update);
    },
    onDaemonHealthLost: () => {
      if (!quitting) {
        void triggerDaemonRecovery().catch(() => {});
      }
    },
  });

  manager.onUnexpectedExit(() => {
    if (!quitting) {
      void triggerDaemonRecovery().catch(() => {});
    }
  });

  const credentialVault = new SafeStorageCredentialVault({
    filePath: path.join(args.dataDir ?? app.getPath("userData"), "credentials.enc.json"),
    safeStorage,
  });

  registerWorkbenchIpcHandlers(ipcMain, {
    getMainWindow: () => mainWindow,
    getConnection: () => currentConnection,
    getKeepDaemonOnClose: () => manager.getKeepDaemonOnClose(),
    setKeepDaemonOnClose: (keep) => {
      updateKeepDaemonPreference(keep, false);
    },
    getLocale: () => currentLocale,
    setLocale: (locale) => {
      currentLocale = locale;
      trayController.updateState({ locale });
      syncApplicationMenu(locale);
    },
    setTheme: (theme) => {
      currentTheme = theme;
      applyWorkbenchWindowTheme(theme, { nativeTheme, mainWindow });
    },
    isFullScreen: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFullScreen()),
    setUnreadAlertCount: (count) => {
      monitor.setUnreadAlertCount(count);
    },
    getDaemonStatus: () => daemonStatus,
    recoverDaemon: () => triggerDaemonRecovery(),
    sendTestNotification: (domain) => sendTestSystemNotification(domain),
    consumePendingNotificationNavigation: () => {
      const target = pendingNavigation;
      pendingNavigation = null;
      return target;
    },
    credentialVault,
  });

  async function openWorkbenchWindow(): Promise<void> {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) {
        mainWindow.restore();
      }
      mainWindow.show();
      app.focus({ steal: true });
      mainWindow.focus();
      trayController.updateState({ windowVisible: true });
      return;
    }

    const win = new BrowserWindow(
      createWorkbenchWindowOptions(preloadPath, appIconPath, process.platform, currentTheme),
    );
    windowLoaded = false;
    suppressNativeWindowTitle(win);
    attachWindowSecurityGuards(win, { rendererHtml, devUrl });
    attachBackgroundCloseBehavior(win, {
      isQuitting: () => quitting,
      getKeepDaemonOnClose: () => manager.getKeepDaemonOnClose(),
      onWindowHidden: () => {
        trayController.updateState({ windowVisible: false });
      },
    });
    if (!devUrl && !originBridgeInstalled) {
      originBridgeInstalled = true;
      installDesktopRendererOriginBridge(win.webContents.session, {
        baseUrl: currentConnection.baseUrl,
        wsUrl: currentConnection.wsUrl,
        rendererHtml,
        getTrustedWebContents: () =>
          mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null,
      });
    }

    mainWindow = win;
    win.webContents.on("did-finish-load", () => {
      if (mainWindow === win) {
        windowLoaded = true;
        if (win.isFullScreen()) {
          sendToRenderer(TALARIA_IPC_CHANNELS.FULL_SCREEN_CHANGED, true);
        }
      }
    });
    win.on("enter-full-screen", () => {
      sendToRenderer(TALARIA_IPC_CHANNELS.FULL_SCREEN_CHANGED, true);
    });
    win.on("leave-full-screen", () => {
      sendToRenderer(TALARIA_IPC_CHANNELS.FULL_SCREEN_CHANGED, false);
    });
    win.on("show", () => {
      trayController.updateState({ windowVisible: true });
    });
    win.on("restore", () => {
      trayController.updateState({ windowVisible: true });
    });
    win.on("hide", () => {
      trayController.updateState({ windowVisible: false });
    });
    win.on("minimize", () => {
      trayController.updateState({ windowVisible: false });
    });
    win.on("closed", () => {
      if (mainWindow === win) {
        mainWindow = null;
        windowLoaded = false;
        trayController.updateState({ windowVisible: false });
      }
    });

    const loadTarget = buildRendererLoadTarget(currentConnection, rendererHtml, devUrl);
    if (loadTarget.type === "url") {
      await win.loadURL(loadTarget.url);
    } else {
      if (!existsSync(loadTarget.filePath)) {
        throw new Error(`Built renderer entrypoint not found: ${loadTarget.filePath}`);
      }
      await win.loadFile(loadTarget.filePath, {
        query: { ...loadTarget.query },
      });
    }
    trayController.updateState({ windowVisible: true });
  }

  focusHandler = () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) {
        mainWindow.restore();
      }
      mainWindow.show();
      app.focus({ steal: true });
      mainWindow.focus();
      trayController.updateState({ windowVisible: true });
    } else {
      void openWorkbenchWindow();
    }
  };

  app.on("second-instance", () => {
    focusHandler?.();
  });

  app.on("activate", () => {
    focusHandler?.();
  });

  trayController.init();
  monitor.start();
  await openWorkbenchWindow();

  app.on("before-quit", (event) => {
    event.preventDefault();
    quitTalaria();
  });

  app.on("window-all-closed", () => {
    if (!manager.getKeepDaemonOnClose()) {
      app.quit();
    }
  });
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  configureElectronRuntimeSwitches();
  configureElectronSingleInstanceIdentity();
  if (!app.requestSingleInstanceLock()) {
    app.exit(0);
  } else {
    void app.whenReady().then(() =>
      startElectronWorkbench().catch((error: unknown) => {
        const msg = error instanceof Error ? (error.stack ?? error.message) : String(error);
        const startupErrorTitle = app.getLocale().toLowerCase().startsWith("zh")
          ? "Talaria 启动失败"
          : "Talaria Startup Failed";
        dialog.showErrorBox(startupErrorTitle, msg);
        app.quit();
      }),
    );
  }
}
