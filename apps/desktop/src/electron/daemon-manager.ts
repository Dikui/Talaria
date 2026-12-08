import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  resolveDefaultDataDir,
  startTalariaDaemon,
  type TalariaDaemon,
} from "@talaria/daemon";
import type { TalariaConnectionConfig } from "../shared/bridge.js";

export type DaemonRunMode = "demo" | "live";

export interface DaemonManagerOptions {
  readonly dataDir?: string;
  readonly pluginsDir?: string;
  readonly userPluginsDir?: string;
  readonly port?: number;
  readonly mode?: DaemonRunMode;
  readonly keepDaemonOnClose?: boolean;
  readonly inProcess?: boolean;
  readonly daemonCliPath?: string;
  readonly startupTimeoutMs?: number;
}

interface RawServiceDescriptor {
  readonly pid: number;
  readonly baseUrl: string;
  readonly wsUrl: string;
  readonly mode?: DaemonRunMode;
  readonly tokens: {
    readonly HUMAN: string;
  };
}

/** Resolves the default Talaria data directory isolated by daemon run mode. */
export function resolveDesktopDataDir(mode: DaemonRunMode, explicitDataDir?: string): string {
  if (explicitDataDir) {
    return path.resolve(explicitDataDir);
  }
  const fromEnv = process.env.TALARIA_DATA_DIR?.trim();
  if (fromEnv && fromEnv.length > 0) {
    return path.resolve(fromEnv);
  }
  return mode === "demo"
    ? path.join(os.homedir(), ".talaria", "v2-demo-data")
    : resolveDefaultDataDir();
}

function resolveDefaultPluginsDir(): string | undefined {
  const cwdCandidate = path.resolve(process.cwd(), "plugins");
  if (existsSync(cwdCandidate)) {
    return cwdCandidate;
  }
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const repoCandidate = path.resolve(moduleDir, "../../../../plugins");
  if (existsSync(repoCandidate)) {
    return repoCandidate;
  }
  return undefined;
}

function resolveDaemonCliPath(explicitPath?: string): string {
  if (explicitPath) {
    return path.resolve(explicitPath);
  }
  try {
    const require = createRequire(import.meta.url);
    const daemonPkg = require.resolve("@talaria/daemon/package.json");
    const candidate = path.resolve(path.dirname(daemonPkg), "dist", "cli.js");
    if (existsSync(candidate)) {
      return candidate;
    }
  } catch {
    // Fallback to relative monorepo path
  }
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(moduleDir, "../../../daemon/dist/cli.js");
}

async function isHealthOk(baseUrl: string, expectedMode: DaemonRunMode): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1_200);
    try {
      const res = await fetch(`${baseUrl}/health`, { signal: controller.signal });
      if (!res.ok) {
        return false;
      }
      const body = (await res.json()) as { readonly ok?: unknown; readonly mode?: unknown };
      if (body?.ok !== true) {
        return false;
      }
      if ((body.mode === "live" || body.mode === "demo") && body.mode !== expectedMode) {
        return false;
      }
      return true;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}

function readDescriptorFile(descriptorPath: string): RawServiceDescriptor | null {
  if (!existsSync(descriptorPath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(descriptorPath, "utf8")) as Partial<RawServiceDescriptor>;
    if (
      typeof parsed.baseUrl === "string" &&
      typeof parsed.wsUrl === "string" &&
      parsed.tokens &&
      typeof parsed.tokens.HUMAN === "string"
    ) {
      return parsed as RawServiceDescriptor;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Discovers an active Talaria daemon via `<data-dir>/runtime/service-descriptor.json`
 * or starts one (`--live` with Binance default venue by default, or `--demo-fixtures` in demo mode),
 * managing lifecycle according to the `keepDaemonOnClose` preference.
 */
export class DaemonManager {
  readonly dataDir: string;
  readonly pluginsDir: string | undefined;
  readonly userPluginsDir: string;
  readonly port: number | undefined;
  readonly mode: DaemonRunMode;
  private keepDaemonOnClose: boolean;
  private readonly inProcess: boolean;
  private readonly daemonCliPath: string;
  private readonly startupTimeoutMs: number;

  private ownedProcess: ChildProcess | null = null;
  private ownedInProcess: TalariaDaemon | null = null;
  private activeConfig: TalariaConnectionConfig | null = null;

  constructor(options: DaemonManagerOptions = {}) {
    this.mode = options.mode ?? "live";
    this.dataDir = resolveDesktopDataDir(this.mode, options.dataDir);
    this.pluginsDir = options.pluginsDir
      ? path.resolve(options.pluginsDir)
      : resolveDefaultPluginsDir();
    this.userPluginsDir = options.userPluginsDir
      ? path.resolve(options.userPluginsDir)
      : path.join(this.dataDir, "user-plugins");
    this.port = options.port;
    this.keepDaemonOnClose = options.keepDaemonOnClose ?? false;
    this.inProcess = options.inProcess ?? false;
    this.daemonCliPath = resolveDaemonCliPath(options.daemonCliPath);
    this.startupTimeoutMs = options.startupTimeoutMs ?? 15_000;
  }

  getKeepDaemonOnClose(): boolean {
    return this.keepDaemonOnClose;
  }

  setKeepDaemonOnClose(keep: boolean): void {
    this.keepDaemonOnClose = keep;
  }

  isOwnedProcess(): boolean {
    return this.ownedProcess !== null || this.ownedInProcess !== null;
  }

  getDescriptorPath(): string {
    return path.join(this.dataDir, "runtime", "service-descriptor.json");
  }

  private toConnectionConfig(baseUrl: string, wsUrl: string, humanToken: string): TalariaConnectionConfig {
    return {
      baseUrl,
      wsUrl,
      humanToken,
      keepDaemonOnClose: this.keepDaemonOnClose,
    };
  }

  private isMatchingModeDescriptor(descriptor: RawServiceDescriptor | null): descriptor is RawServiceDescriptor {
    if (!descriptor) return false;
    if (descriptor.mode !== undefined && descriptor.mode !== this.mode) {
      return false;
    }
    return true;
  }

  async ensureDaemon(): Promise<TalariaConnectionConfig> {
    if (this.activeConfig && (await isHealthOk(this.activeConfig.baseUrl, this.mode))) {
      return {
        ...this.activeConfig,
        keepDaemonOnClose: this.keepDaemonOnClose,
      };
    }
    this.activeConfig = null;

    const descriptor = readDescriptorFile(this.getDescriptorPath());
    if (
      this.isMatchingModeDescriptor(descriptor) &&
      (await isHealthOk(descriptor.baseUrl, this.mode))
    ) {
      this.activeConfig = this.toConnectionConfig(
        descriptor.baseUrl,
        descriptor.wsUrl,
        descriptor.tokens.HUMAN,
      );
      return this.activeConfig;
    }

    if (this.inProcess || !existsSync(this.daemonCliPath)) {
      const daemon = await startTalariaDaemon({
        dataDir: this.dataDir,
        pluginsDir: this.pluginsDir,
        userPluginsDir: this.userPluginsDir,
        ...(this.port !== undefined ? { port: this.port } : {}),
        demoFixtures: this.mode === "demo",
        live: this.mode === "live",
        demoTickIntervalMs: this.mode === "demo" ? 1_000 : 0,
      });
      this.ownedInProcess = daemon;
      this.activeConfig = this.toConnectionConfig(
        daemon.descriptor.baseUrl,
        daemon.descriptor.wsUrl,
        daemon.descriptor.tokens.HUMAN,
      );
      return this.activeConfig;
    }

    return this.spawnDaemonChild();
  }

  private async spawnDaemonChild(): Promise<TalariaConnectionConfig> {
    const args = [
      this.daemonCliPath,
      "--data-dir",
      this.dataDir,
      this.mode === "live" ? "--live" : "--demo-fixtures",
    ];
    if (this.port !== undefined) {
      args.push("--port", String(this.port));
    }
    if (this.pluginsDir) {
      args.push("--plugins-dir", this.pluginsDir);
    }
    if (this.userPluginsDir) {
      args.push("--user-plugins-dir", this.userPluginsDir);
    }

    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: ["ignore", "ignore", "pipe"],
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        TALARIA_DATA_DIR: this.dataDir,
      },
    });
    this.ownedProcess = child;

    let stderrBuf = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
    });

    const deadline = Date.now() + this.startupTimeoutMs;
    const descriptorPath = this.getDescriptorPath();

    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        this.ownedProcess = null;
        throw new Error(
          `Daemon process exited early with code ${child.exitCode}: ${stderrBuf.trim()}`,
        );
      }

      const descriptor = readDescriptorFile(descriptorPath);
      if (
        this.isMatchingModeDescriptor(descriptor) &&
        (await isHealthOk(descriptor.baseUrl, this.mode))
      ) {
        this.activeConfig = this.toConnectionConfig(
          descriptor.baseUrl,
          descriptor.wsUrl,
          descriptor.tokens.HUMAN,
        );
        return this.activeConfig;
      }

      await delay(100);
    }

    await this.forceStop();
    throw new Error(`Timed out waiting for Talaria daemon descriptor at ${descriptorPath}`);
  }

  async handleAppQuit(): Promise<void> {
    if (this.keepDaemonOnClose) {
      if (this.ownedProcess) {
        this.ownedProcess.stdout?.destroy();
        this.ownedProcess.stderr?.destroy();
        this.ownedProcess.unref();
        this.ownedProcess = null;
      }
      return;
    }
    await this.forceStop();
  }

  async forceStop(): Promise<void> {
    if (this.ownedInProcess) {
      const daemon = this.ownedInProcess;
      this.ownedInProcess = null;
      await daemon.stop();
    }

    if (this.ownedProcess) {
      const child = this.ownedProcess;
      this.ownedProcess = null;
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        await Promise.race([
          new Promise<void>((resolve) => {
            child.once("exit", () => resolve());
          }),
          delay(4_000).then(() => {
            if (child.exitCode === null) {
              child.kill("SIGKILL");
            }
          }),
        ]);
      }
    }

    this.activeConfig = null;
  }
}
