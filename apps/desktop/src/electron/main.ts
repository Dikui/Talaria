import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, type BrowserWindowConstructorOptions } from "electron";
import { TALARIA_IPC_CHANNELS } from "../shared/bridge.js";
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

  ipcMain.handle(TALARIA_IPC_CHANNELS.GET_CONNECTION_CONFIG, () => ({
    ...connection,
    keepDaemonOnClose: manager.getKeepDaemonOnClose(),
  }));

  ipcMain.handle(TALARIA_IPC_CHANNELS.SET_KEEP_DAEMON_ON_CLOSE, (_event, keep: unknown) => {
    manager.setKeepDaemonOnClose(Boolean(keep));
  });

  ipcMain.handle(TALARIA_IPC_CHANNELS.GET_KEEP_DAEMON_ON_CLOSE, () =>
    manager.getKeepDaemonOnClose(),
  );

  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const preloadPath = path.join(currentDir, "preload.js");
  const devUrl = process.env.TALARIA_DESKTOP_DEV_URL ?? process.env.VITE_DEV_SERVER_URL;
  const rendererHtml = path.resolve(currentDir, "../renderer/index.html");

  let mainWindow: BrowserWindow | null = null;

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

    mainWindow = win;
    win.on("closed", () => {
      if (mainWindow === win) {
        mainWindow = null;
      }
    });

    if (devUrl) {
      const url = new URL(devUrl);
      url.searchParams.set("baseUrl", connection.baseUrl);
      url.searchParams.set("wsUrl", connection.wsUrl);
      url.searchParams.set("token", connection.humanToken);
      await win.loadURL(url.toString());
    } else {
      if (!existsSync(rendererHtml)) {
        throw new Error(`Built renderer entrypoint not found: ${rendererHtml}`);
      }
      await win.loadFile(rendererHtml, {
        query: {
          baseUrl: connection.baseUrl,
          wsUrl: connection.wsUrl,
          token: connection.humanToken,
        },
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
