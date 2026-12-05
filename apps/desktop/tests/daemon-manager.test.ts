/**
 * Tests for Electron DaemonManager and renderer connection config resolution.
 * Provenance: Ticket 06, docs/architecture.md §4.4, ADR-0001.
 * Scale: medium | Kind: spec
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonManager } from "../src/electron/daemon-manager.js";
import {
  createWorkbenchWindowOptions,
  parseDesktopCliArgs,
  suppressNativeWindowTitle,
} from "../src/electron/main.js";
import { acquireGlobalSingleInstance } from "../src/electron/single-instance.js";
import { resolveConnectionConfig } from "../src/renderer/lib/connection.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-desktop-dm-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("DaemonManager", () => {
  it("defaults Desktop CLI and DaemonManager to live mode while supporting --demo-fixtures", () => {
    const dataDir = makeTempDir();
    expect(new DaemonManager({ dataDir }).mode).toBe("live");
    expect(parseDesktopCliArgs([]).mode).toBe("live");
    expect(parseDesktopCliArgs(["--demo-fixtures"]).mode).toBe("demo");
    expect(parseDesktopCliArgs(["--demo"]).mode).toBe("demo");
  });

  it("discovers an already-running daemon via service-descriptor.json when /health is live", async () => {
    const dataDir = makeTempDir();
    const server = http.createServer((req, res) => {
      if (req.url === "/health") {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true, mode: "ANALYSIS_ONLY" }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    );
    const addr = server.address() as { port: number };
    const runtimeDir = path.join(dataDir, "runtime");
    mkdirSync(runtimeDir, { recursive: true });
    writeFileSync(
      path.join(runtimeDir, "service-descriptor.json"),
      JSON.stringify({
        pid: process.pid,
        host: "127.0.0.1",
        port: addr.port,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        wsUrl: `ws://127.0.0.1:${addr.port}/ws/events`,
        mcpUrl: `http://127.0.0.1:${addr.port}/mcp`,
        startedTs: Date.now(),
        tokens: {
          HUMAN: "tok-h",
          EXTERNAL_AGENT: "tok-a",
          RESEARCH_SCRIPT: "tok-r",
        },
      }),
      "utf8",
    );

    const manager = new DaemonManager({ dataDir });
    const conn = await manager.ensureDaemon();
    expect(conn.baseUrl).toBe(`http://127.0.0.1:${addr.port}`);
    expect(conn.wsUrl).toBe(`ws://127.0.0.1:${addr.port}/ws/events`);
    expect(conn.humanToken).toBe("tok-h");
    expect(manager.isOwnedProcess()).toBe(false);
  });

  it("spawns in-process daemon fallback in demo mode and respects keepDaemonOnClose", async () => {
    const dataDir = makeTempDir();
    const pluginsDir = path.resolve(import.meta.dirname, "../../../plugins");

    const manager = new DaemonManager({
      dataDir,
      pluginsDir,
      mode: "demo",
      inProcess: true,
      keepDaemonOnClose: false,
    });
    cleanups.push(() => manager.forceStop());

    const conn = await manager.ensureDaemon();
    expect(conn.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(conn.wsUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/ws\/events$/);
    expect(conn.humanToken.length).toBeGreaterThan(10);

    const healthRes = await fetch(`${conn.baseUrl}/health`);
    expect(healthRes.status).toBe(200);

    // When keepDaemonOnClose is true, handleWindowClose leaves daemon alive
    manager.setKeepDaemonOnClose(true);
    await manager.handleAppQuit();
    const stillAlive = await fetch(`${conn.baseUrl}/health`);
    expect(stillAlive.status).toBe(200);

    // When keepDaemonOnClose is false, handleAppQuit stops the daemon
    manager.setKeepDaemonOnClose(false);
    await manager.handleAppQuit();
    await expect(fetch(`${conn.baseUrl}/health`)).rejects.toThrow();
  });
});

describe("resolveConnectionConfig", () => {
  it("prefers window.talariaBridge, then URL query params, then dev endpoint", async () => {
    const fromBridge = await resolveConnectionConfig({
      bridge: {
        getConnectionConfig: async () => ({
          baseUrl: "http://127.0.0.1:4100",
          wsUrl: "ws://127.0.0.1:4100/ws/events",
          humanToken: "tok-b",
        }),
        setKeepDaemonOnClose: async () => {},
      },
      search: "?baseUrl=http://127.0.0.1:4200&wsUrl=ws://127.0.0.1:4200/ws/events&token=tok-q",
    });
    expect(fromBridge).toEqual({
      baseUrl: "http://127.0.0.1:4100",
      wsUrl: "ws://127.0.0.1:4100/ws/events",
      humanToken: "tok-b",
      source: "electron-bridge",
    });

    const fromQuery = await resolveConnectionConfig({
      search: "?baseUrl=http://127.0.0.1:4200&wsUrl=ws://127.0.0.1:4200/ws/events&token=tok-q",
    });
    expect(fromQuery).toEqual({
      baseUrl: "http://127.0.0.1:4200",
      wsUrl: "ws://127.0.0.1:4200/ws/events",
      humanToken: "tok-q",
      source: "query-params",
    });

    const fromEndpoint = await resolveConnectionConfig({
      search: "",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            baseUrl: "http://127.0.0.1:4300",
            wsUrl: "ws://127.0.0.1:4300/ws/events",
            humanToken: "tok-d",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    expect(fromEndpoint).toEqual({
      baseUrl: "http://127.0.0.1:4300",
      wsUrl: "ws://127.0.0.1:4300/ws/events",
      humanToken: "tok-d",
      source: "dev-endpoint",
    });
  });
});

describe("acquireGlobalSingleInstance", () => {
  function makeShortSockPath(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tlk-"));
    tempDirs.push(dir);
    return path.join(dir, "s.sock");
  }

  it("grants lock to primary, rejects secondary, and forwards focus signal", async () => {
    const lockPath = makeShortSockPath();
    const onFocusRequest = vi.fn();

    const primary = await acquireGlobalSingleInstance({ lockPath, onFocusRequest });
    expect(primary).not.toBeNull();
    cleanups.push(() => primary!.release());

    const secondary = await acquireGlobalSingleInstance({ lockPath });
    expect(secondary).toBeNull();
    expect(onFocusRequest).toHaveBeenCalledTimes(1);
  });

  it("cleans up a stale socket file and acquires lock for new primary", async () => {
    const lockPath = makeShortSockPath();
    writeFileSync(lockPath, "stale", "utf8");
    expect(existsSync(lockPath)).toBe(true);

    const guard = await acquireGlobalSingleInstance({ lockPath });
    expect(guard).not.toBeNull();
    cleanups.push(() => guard!.release());
  });

  it("releases lock cleanly so a subsequent launch can acquire primary ownership", async () => {
    const lockPath = makeShortSockPath();

    const first = await acquireGlobalSingleInstance({ lockPath });
    expect(first).not.toBeNull();
    await first!.release();
    expect(existsSync(lockPath)).toBe(false);

    const second = await acquireGlobalSingleInstance({ lockPath });
    expect(second).not.toBeNull();
    cleanups.push(() => second!.release());
  });
});

describe("workbench window title", () => {
  it("configures an empty window title and prevents page-title-updated overrides", () => {
    const options = createWorkbenchWindowOptions("/path/to/preload.js");
    expect(options.title).toBe("");
    expect(options.webPreferences?.preload).toBe("/path/to/preload.js");

    let pageTitleHandler: ((event: { preventDefault(): void }) => void) | undefined;
    const setTitle = vi.fn();
    const on = vi.fn(
      (event: "page-title-updated", listener: (event: { preventDefault(): void }) => void) => {
        if (event === "page-title-updated") {
          pageTitleHandler = listener;
        }
      },
    );

    suppressNativeWindowTitle({ setTitle, on });

    expect(setTitle).toHaveBeenCalledWith("");
    expect(on).toHaveBeenCalledWith("page-title-updated", expect.any(Function));

    const preventDefault = vi.fn();
    pageTitleHandler?.({ preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(1);
  });
});
