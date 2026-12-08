import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, type BrowserWindowConstructorOptions } from "electron";
import { TALARIA_IPC_CHANNELS, type TalariaConnectionConfig } from "../shared/bridge.js";
import { DaemonManager, type DaemonRunMode } from "./daemon-manager.js";
import { acquireGlobalSingleInstance } from "./single-instance.js";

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
}

export function parseDesktopCliArgs(argv: readonly string[]): DesktopCliArgs {
  let mode: DaemonRunMode = "live";
  let dataDir: string | undefined;
  let keepDaemonOnClose = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--live") {
      mode = "live";
    } else if (arg === "--demo" || arg === "--demo-fixtures") {
      mode = "demo";
    } else if (arg === "--keep-daemon") {
      keepDaemonOnClose = true;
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
  };
}

export function createWorkbenchWindowOptions(preloadPath: string): BrowserWindowConstructorOptions {
  return {
    width: 1440,
    height: 900,
    minWidth: 390,
    minHeight: 640,
    title: "",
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
 * Bridges `file://` renderer requests in Electron from ambiguous `Origin: null` to the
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
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === "origin" && headers[key] === "null") {
        headers[key] = gatewayOrigin;
      }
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
    keepDaemonOnClose: args.keepDaemonOnClose,
  });

  const connection = await manager.ensureDaemon();

  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const preloadPath = path.join(currentDir, "preload.js");
  const devUrl = process.env.TALARIA_DESKTOP_DEV_URL ?? process.env.VITE_DEV_SERVER_URL;
  const rendererHtml = path.resolve(currentDir, "../renderer/index.html");

  let mainWindow: BrowserWindow | null = null;
  let originBridgeInstalled = false;

  registerWorkbenchIpcHandlers(ipcMain, {
    getMainWindow: () => mainWindow,
    getConnection: () => connection,
    getKeepDaemonOnClose: () => manager.getKeepDaemonOnClose(),
    setKeepDaemonOnClose: (keep) => {
      manager.setKeepDaemonOnClose(keep);
    },
  });

  async function openWorkbenchWindow(): Promise<void> {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) {
        mainWindow.restore();
      }
      mainWindow.focus();
      return;
    }

    const win = new BrowserWindow(createWorkbenchWindowOptions(preloadPath));
    suppressNativeWindowTitle(win);
    attachWindowSecurityGuards(win, { rendererHtml, devUrl });
    if (!devUrl && !originBridgeInstalled) {
      originBridgeInstalled = true;
      installDesktopRendererOriginBridge(win.webContents.session, {
        baseUrl: connection.baseUrl,
        wsUrl: connection.wsUrl,
        rendererHtml,
        getTrustedWebContents: () =>
          mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null,
      });
    }

    mainWindow = win;
    win.on("closed", () => {
      if (mainWindow === win) {
        mainWindow = null;
      }
    });

    const loadTarget = buildRendererLoadTarget(connection, rendererHtml, devUrl);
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
  }

  focusHandler = () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) {
        mainWindow.restore();
      }
      mainWindow.show();
      app.focus({ steal: true });
      mainWindow.focus();
    } else {
      void openWorkbenchWindow();
    }
  };

  app.on("second-instance", () => {
    focusHandler?.();
  });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void openWorkbenchWindow();
    }
  });

  await openWorkbenchWindow();

  let quitting = false;
  app.on("before-quit", (event) => {
    if (quitting) return;
    quitting = true;
    event.preventDefault();
    void Promise.allSettled([manager.handleAppQuit(), instanceGuard.release()]).finally(() => {
      app.exit(0);
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  configureElectronSingleInstanceIdentity();
  if (!app.requestSingleInstanceLock()) {
    app.exit(0);
  } else {
    void app.whenReady().then(() =>
      startElectronWorkbench().catch((error: unknown) => {
        const msg = error instanceof Error ? (error.stack ?? error.message) : String(error);
        dialog.showErrorBox("Talaria 启动失败", msg);
        app.quit();
      }),
    );
  }
}
