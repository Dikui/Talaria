import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { app, BrowserWindow, ipcMain } from "electron";
import { TALARIA_IPC_CHANNELS } from "../shared/bridge.js";
import { DaemonManager, type DaemonRunMode } from "./daemon-manager.js";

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

export async function startElectronWorkbench(
  argv: readonly string[] = process.argv.slice(1),
): Promise<void> {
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

  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 390,
    minHeight: 640,
    title: "Talaria Workbench",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      preload: preloadPath,
    },
  });

  const devUrl = process.env.TALARIA_DESKTOP_DEV_URL ?? process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    const url = new URL(devUrl);
    url.searchParams.set("baseUrl", connection.baseUrl);
    url.searchParams.set("wsUrl", connection.wsUrl);
    url.searchParams.set("token", connection.humanToken);
    await win.loadURL(url.toString());
  } else {
    const rendererHtml = path.resolve(currentDir, "../renderer/index.html");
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

  let quitting = false;
  app.on("before-quit", (event) => {
    if (quitting) return;
    quitting = true;
    event.preventDefault();
    void manager.handleAppQuit().finally(() => {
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
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  void app.whenReady().then(() => startElectronWorkbench());
}
