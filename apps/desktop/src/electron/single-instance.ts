import { chmodSync, mkdirSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export interface GlobalSingleInstanceOptions {
  readonly lockPath?: string;
  readonly onFocusRequest?: () => void;
  readonly connectTimeoutMs?: number;
}

export interface GlobalSingleInstanceGuard {
  readonly lockPath: string;
  release(): Promise<void>;
}

export function resolveDefaultDesktopLockPath(): string {
  const fromEnv = process.env.TALARIA_DESKTOP_LOCK_PATH?.trim();
  if (fromEnv && fromEnv.length > 0) {
    return path.resolve(fromEnv);
  }
  if (process.platform === "win32") {
    return "\\\\.\\pipe\\talaria-desktop-singleton-v2";
  }
  return path.join(os.homedir(), ".talaria", "runtime", "desktop-singleton.sock");
}

function tryNotifyExistingPrimary(lockPath: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean, socket: net.Socket, timer: NodeJS.Timeout) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };

    const socket = net.createConnection(lockPath);
    const timer = setTimeout(() => {
      finish(false, socket, timer);
    }, timeoutMs);

    socket.once("connect", () => {
      socket.write("FOCUS\n");
      const ackTimer = setTimeout(() => {
        finish(true, socket, timer);
      }, 150);
      socket.on("data", (chunk) => {
        if (chunk.toString("utf8").includes("OK")) {
          clearTimeout(ackTimer);
          finish(true, socket, timer);
        }
      });
      socket.once("end", () => {
        clearTimeout(ackTimer);
        finish(true, socket, timer);
      });
    });

    socket.once("error", () => {
      finish(false, socket, timer);
    });
  });
}

export async function acquireGlobalSingleInstance(
  options: GlobalSingleInstanceOptions = {},
): Promise<GlobalSingleInstanceGuard | null> {
  const lockPath = options.lockPath
    ? path.resolve(options.lockPath)
    : resolveDefaultDesktopLockPath();
  const connectTimeoutMs = options.connectTimeoutMs ?? 500;

  if (await tryNotifyExistingPrimary(lockPath, connectTimeoutMs)) {
    return null;
  }

  if (process.platform !== "win32") {
    mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
    rmSync(lockPath, { force: true });
  }

  const server = net.createServer((socket) => {
    let buffer = "";
    let handled = false;
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      if (handled) return;
      buffer += chunk.toString("utf8");
      if (buffer.includes("FOCUS")) {
        handled = true;
        try {
          options.onFocusRequest?.();
        } finally {
          socket.end("OK\n");
        }
      }
    });
  });

  const bound = await new Promise<boolean>((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.off("listening", onListening);
      if (err.code === "EADDRINUSE") {
        resolve(false);
        return;
      }
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      if (process.platform !== "win32") {
        try {
          chmodSync(lockPath, 0o600);
        } catch {
          // Ignore chmod error if filesystem does not support POSIX permissions
        }
      }
      resolve(true);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(lockPath);
  });

  if (!bound) {
    try {
      server.close();
    } catch {
      // Ignore close error
    }
    await tryNotifyExistingPrimary(lockPath, connectTimeoutMs);
    return null;
  }

  let released = false;
  return {
    lockPath,
    async release(): Promise<void> {
      if (released) return;
      released = true;
      await new Promise<void>((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
      if (process.platform !== "win32") {
        rmSync(lockPath, { force: true });
      }
    },
  };
}
