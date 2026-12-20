/**
 * Tests for Electron DaemonManager and renderer connection config resolution.
 * Provenance: Ticket 06, docs/architecture.md §4.4, ADR-0001.
 * Scale: medium | Kind: spec
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonManager } from "../src/electron/daemon-manager.js";
import {
  MACOS_TRAFFIC_LIGHT_POSITION,
  WORKBENCH_WINDOW_BACKGROUND_COLORS,
  applyWorkbenchWindowTheme,
  createWorkbenchWindowOptions,
  parseDesktopCliArgs,
  resolveElectronSystemProxy,
  suppressNativeWindowTitle,
} from "../src/electron/main.js";
import { acquireGlobalSingleInstance } from "../src/electron/single-instance.js";
import { resolveConnectionConfig } from "../src/renderer/lib/connection.js";
import { HttpGatewayClient } from "../src/renderer/lib/gateway-client.js";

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
  it("defaults Desktop CLI and DaemonManager to live mode and keepDaemonOnClose=true while supporting --demo-fixtures and --no-keep-daemon", () => {
    const dataDir = makeTempDir();
    const manager = new DaemonManager({ dataDir });
    expect(manager.mode).toBe("live");
    expect(manager.getKeepDaemonOnClose()).toBe(true);
    expect(parseDesktopCliArgs([]).mode).toBe("live");
    expect(parseDesktopCliArgs([]).keepDaemonOnClose).toBe(true);
    expect(parseDesktopCliArgs(["--no-keep-daemon"]).keepDaemonOnClose).toBe(false);
    expect(parseDesktopCliArgs(["--demo-fixtures"]).mode).toBe("demo");
    expect(parseDesktopCliArgs(["--demo"]).mode).toBe("demo");

    manager.setKeepDaemonOnClose(false);
    expect(new DaemonManager({ dataDir }).getKeepDaemonOnClose()).toBe(false);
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

  it("defaults demo mode to ~/.talaria/v2-demo-data and live mode to ~/.talaria/v2-data when dataDir is omitted", () => {
    const prevEnv = process.env.TALARIA_DATA_DIR;
    delete process.env.TALARIA_DATA_DIR;
    try {
      expect(new DaemonManager({ mode: "demo" }).dataDir).toBe(
        path.join(os.homedir(), ".talaria", "v2-demo-data"),
      );
      expect(new DaemonManager({ mode: "live" }).dataDir).toBe(
        path.join(os.homedir(), ".talaria", "v2-data"),
      );
    } finally {
      if (prevEnv !== undefined) {
        process.env.TALARIA_DATA_DIR = prevEnv;
      } else {
        delete process.env.TALARIA_DATA_DIR;
      }
    }
  });

  it("does not reuse an existing daemon whose descriptor or /health mode mismatches this.mode", async () => {
    const dataDir = makeTempDir();
    const pluginsDir = path.resolve(import.meta.dirname, "../../../plugins");
    let healthMode: "demo" | "live" = "demo";
    const mockServer = http.createServer((req, res) => {
      if (req.url === "/health") {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true, mode: healthMode }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          mockServer.close(() => resolve());
        }),
    );

    const mockAddr = mockServer.address() as { port: number };
    const mockBaseUrl = `http://127.0.0.1:${mockAddr.port}`;
    const runtimeDir = path.join(dataDir, "runtime");
    mkdirSync(runtimeDir, { recursive: true });
    writeFileSync(
      path.join(runtimeDir, "service-descriptor.json"),
      JSON.stringify({
        pid: process.pid,
        host: "127.0.0.1",
        port: mockAddr.port,
        baseUrl: mockBaseUrl,
        wsUrl: `ws://127.0.0.1:${mockAddr.port}/ws/events`,
        mcpUrl: `${mockBaseUrl}/mcp`,
        mode: "demo",
        startedTs: Date.now(),
        tokens: {
          HUMAN: "tok-demo-mismatch",
          EXTERNAL_AGENT: "tok-a",
          RESEARCH_SCRIPT: "tok-r",
        },
      }),
      "utf8",
    );

    // Live manager must NOT reuse the demo daemon even though its /health returns 200
    const liveManager = new DaemonManager({
      dataDir,
      pluginsDir,
      port: 0,
      mode: "live",
      inProcess: true,
    });
    cleanups.push(() => liveManager.forceStop());

    const liveConn = await liveManager.ensureDaemon();
    expect(liveConn.baseUrl).not.toBe(mockBaseUrl);
    expect(liveConn.humanToken).not.toBe("tok-demo-mismatch");
    expect(liveManager.isOwnedProcess()).toBe(true);
    await liveManager.forceStop();

    // Also reject when descriptor omits mode, /health initially matches "live" for activeConfig,
    // and then /health switches to "demo" on a subsequent ensureDaemon() call.
    const dataDir2 = makeTempDir();
    const runtimeDir2 = path.join(dataDir2, "runtime");
    mkdirSync(runtimeDir2, { recursive: true });
    healthMode = "live";
    writeFileSync(
      path.join(runtimeDir2, "service-descriptor.json"),
      JSON.stringify({
        pid: process.pid,
        host: "127.0.0.1",
        port: mockAddr.port,
        baseUrl: mockBaseUrl,
        wsUrl: `ws://127.0.0.1:${mockAddr.port}/ws/events`,
        mcpUrl: `${mockBaseUrl}/mcp`,
        startedTs: Date.now(),
        tokens: {
          HUMAN: "tok-switched",
          EXTERNAL_AGENT: "tok-a",
          RESEARCH_SCRIPT: "tok-r",
        },
      }),
      "utf8",
    );
    const liveManager2 = new DaemonManager({
      dataDir: dataDir2,
      pluginsDir,
      port: 0,
      mode: "live",
      inProcess: true,
    });
    cleanups.push(() => liveManager2.forceStop());

    const firstConn = await liveManager2.ensureDaemon();
    expect(firstConn.baseUrl).toBe(mockBaseUrl);

    healthMode = "demo";
    const secondConn = await liveManager2.ensureDaemon();
    expect(secondConn.baseUrl).not.toBe(mockBaseUrl);
    expect(liveManager2.isOwnedProcess()).toBe(true);
  });

  it("spawns in-process daemon fallback in demo mode and respects keepDaemonOnClose", async () => {
    const dataDir = makeTempDir();
    const pluginsDir = path.resolve(import.meta.dirname, "../../../plugins");

    const manager = new DaemonManager({
      dataDir,
      pluginsDir,
      port: 0,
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

  it("uses fixed gateway port (TALARIA_GATEWAY_PORT / default 47821) when DaemonManager port is omitted", async () => {
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const fixedPort = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const dataDir = makeTempDir();
    const pluginsDir = path.resolve(import.meta.dirname, "../../../plugins");
    const prevEnv = process.env.TALARIA_GATEWAY_PORT;
    process.env.TALARIA_GATEWAY_PORT = String(fixedPort);
    try {
      const manager = new DaemonManager({
        dataDir,
        pluginsDir,
        mode: "demo",
        inProcess: true,
        keepDaemonOnClose: false,
      });
      cleanups.push(() => manager.forceStop());

      const conn = await manager.ensureDaemon();
      expect(conn.baseUrl).toBe(`http://127.0.0.1:${fixedPort}`);
      expect(conn.wsUrl).toBe(`ws://127.0.0.1:${fixedPort}/ws/events`);
    } finally {
      if (prevEnv === undefined) {
        delete process.env.TALARIA_GATEWAY_PORT;
      } else {
        process.env.TALARIA_GATEWAY_PORT = prevEnv;
      }
    }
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

  it("detects unexpected daemon child exit, recovers cleanly, and shuts down discovered daemons on forceStop({ includeDiscovered: true })", async () => {
    const dataDir = makeTempDir();
    const cliDir = makeTempDir();
    const mockDaemonScript = path.join(cliDir, "mock-daemon.mjs");
    writeFileSync(
      mockDaemonScript,
      `
import { mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";

const args = process.argv.slice(2);
const dataDir = args[args.indexOf("--data-dir") + 1];
const runtimeDir = path.join(dataDir, "runtime");
mkdirSync(runtimeDir, { recursive: true });

const server = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, mode: "demo" }));
    return;
  }
  res.statusCode = 404;
  res.end();
});

server.listen(0, "127.0.0.1", () => {
  const port = server.address().port;
  writeFileSync(
    path.join(runtimeDir, "service-descriptor.json"),
    JSON.stringify({
      pid: process.pid,
      host: "127.0.0.1",
      port,
      baseUrl: "http://127.0.0.1:" + port,
      wsUrl: "ws://127.0.0.1:" + port + "/ws/events",
      mcpUrl: "http://127.0.0.1:" + port + "/mcp",
      mode: "demo",
      startedTs: Date.now(),
      tokens: { HUMAN: "tok-h-" + process.pid, EXTERNAL_AGENT: "tok-a", RESEARCH_SCRIPT: "tok-r" }
    }),
    "utf8",
  );
});

process.once("SIGTERM", () => {
  server.close(() => process.exit(0));
});
`,
      "utf8",
    );

    const manager = new DaemonManager({
      dataDir,
      mode: "demo",
      daemonCliPath: mockDaemonScript,
      startupTimeoutMs: 5_000,
    });
    cleanups.push(() => manager.forceStop({ includeDiscovered: true }));

    const unexpectedExits: Array<{ code: number | null; signal: NodeJS.Signals | null }> = [];
    manager.onUnexpectedExit((info) => {
      unexpectedExits.push(info);
    });

    const firstConn = await manager.ensureDaemon();
    const firstDesc = JSON.parse(
      readFileSync(manager.getDescriptorPath(), "utf8"),
    ) as { pid: number };
    expect(await manager.checkHealth()).toBe(true);

    // Simulate unexpected daemon crash (SIGKILL)
    process.kill(firstDesc.pid, "SIGKILL");
    await vi.waitFor(() => {
      expect(unexpectedExits.length).toBe(1);
    });
    expect(await manager.checkHealth()).toBe(false);

    // Recover cleanly onto a fresh daemon child
    const recoveredConn = await manager.recoverDaemon();
    expect(recoveredConn.humanToken).not.toBe(firstConn.humanToken);
    expect(await manager.checkHealth()).toBe(true);

    // A second manager discovering the running daemon can shut it down via forceStop({ includeDiscovered: true })
    await manager.handleAppQuit(); // detaches ownedProcess because keepDaemonOnClose defaults to true
    const secondManager = new DaemonManager({
      dataDir,
      mode: "demo",
      daemonCliPath: mockDaemonScript,
    });
    await secondManager.ensureDaemon();
    expect(secondManager.isOwnedProcess()).toBe(false);
    await secondManager.forceStop({ includeDiscovered: true });
    await expect(fetch(`${recoveredConn.baseUrl}/health`)).rejects.toThrow();
  });

  it("injects NODE_USE_ENV_PROXY=1, HTTP_PROXY, HTTPS_PROXY, and loopback-safe NO_PROXY into spawned daemon child env", async () => {
    const dataDir = makeTempDir();
    const envOutputPath = path.join(dataDir, "captured-env.json");
    const mockDaemonScript = path.join(dataDir, "mock-daemon-proxy.mjs");
    writeFileSync(
      mockDaemonScript,
      `
import http from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const dataDirArgIdx = process.argv.indexOf("--data-dir");
const dataDir = dataDirArgIdx >= 0 ? process.argv[dataDirArgIdx + 1] : process.env.TALARIA_DATA_DIR;
writeFileSync(${JSON.stringify(envOutputPath)}, JSON.stringify({
  NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY ?? null,
  HTTP_PROXY: process.env.HTTP_PROXY ?? null,
  HTTPS_PROXY: process.env.HTTPS_PROXY ?? null,
  NO_PROXY: process.env.NO_PROXY ?? null,
}), "utf8");

const runtimeDir = path.join(dataDir, "runtime");
mkdirSync(runtimeDir, { recursive: true });
const server = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, mode: "demo" }));
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(0, "127.0.0.1", () => {
  const port = server.address().port;
  writeFileSync(
    path.join(runtimeDir, "service-descriptor.json"),
    JSON.stringify({
      pid: process.pid,
      host: "127.0.0.1",
      port,
      baseUrl: "http://127.0.0.1:" + port,
      wsUrl: "ws://127.0.0.1:" + port + "/ws/events",
      mcpUrl: "http://127.0.0.1:" + port + "/mcp",
      mode: "demo",
      startedTs: Date.now(),
      tokens: { HUMAN: "tok-h-" + process.pid, EXTERNAL_AGENT: "tok-a", RESEARCH_SCRIPT: "tok-r" }
    }),
    "utf8",
  );
});
process.once("SIGTERM", () => server.close(() => process.exit(0)));
`,
      "utf8",
    );

    const manager = new DaemonManager({
      dataDir,
      mode: "demo",
      daemonCliPath: mockDaemonScript,
      startupTimeoutMs: 5_000,
      resolveSystemProxy: async () => "http://127.0.0.1:7897",
    });
    cleanups.push(() => manager.forceStop({ includeDiscovered: true }));

    await manager.ensureDaemon();
    const captured = JSON.parse(readFileSync(envOutputPath, "utf8")) as {
      NODE_USE_ENV_PROXY: string | null;
      HTTP_PROXY: string | null;
      HTTPS_PROXY: string | null;
      NO_PROXY: string | null;
    };
    expect(captured.NODE_USE_ENV_PROXY).toBe("1");
    expect(captured.HTTP_PROXY).toBe("http://127.0.0.1:7897");
    expect(captured.HTTPS_PROXY).toBe("http://127.0.0.1:7897");
    expect(captured.NO_PROXY).toContain("127.0.0.1");
    expect(captured.NO_PROXY).toContain("localhost");
    expect(captured.NO_PROXY).toContain("::1");
  });

  it("prioritizes explicit HTTPS_PROXY/ALL_PROXY over resolveSystemProxy and preserves loopback NO_PROXY", async () => {
    const dataDir = makeTempDir();
    const envOutputPath = path.join(dataDir, "captured-priority-env.json");
    const mockDaemonScript = path.join(dataDir, "mock-daemon-priority.mjs");
    writeFileSync(
      mockDaemonScript,
      `
import http from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const dataDirArgIdx = process.argv.indexOf("--data-dir");
const dataDir = dataDirArgIdx >= 0 ? process.argv[dataDirArgIdx + 1] : process.env.TALARIA_DATA_DIR;
writeFileSync(${JSON.stringify(envOutputPath)}, JSON.stringify({
  NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY ?? null,
  HTTP_PROXY: process.env.HTTP_PROXY ?? null,
  HTTPS_PROXY: process.env.HTTPS_PROXY ?? null,
  ALL_PROXY: process.env.ALL_PROXY ?? null,
  NO_PROXY: process.env.NO_PROXY ?? null,
}), "utf8");

const runtimeDir = path.join(dataDir, "runtime");
mkdirSync(runtimeDir, { recursive: true });
const server = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, mode: "demo" }));
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(0, "127.0.0.1", () => {
  const port = server.address().port;
  writeFileSync(
    path.join(runtimeDir, "service-descriptor.json"),
    JSON.stringify({
      pid: process.pid,
      host: "127.0.0.1",
      port,
      baseUrl: "http://127.0.0.1:" + port,
      wsUrl: "ws://127.0.0.1:" + port + "/ws/events",
      mcpUrl: "http://127.0.0.1:" + port + "/mcp",
      mode: "demo",
      startedTs: Date.now(),
      tokens: { HUMAN: "tok-h-" + process.pid, EXTERNAL_AGENT: "tok-a", RESEARCH_SCRIPT: "tok-r" }
    }),
    "utf8",
  );
});
process.once("SIGTERM", () => server.close(() => process.exit(0)));
`,
      "utf8",
    );

    const prevAllProxy = process.env.ALL_PROXY;
    const prevNoProxy = process.env.NO_PROXY;
    process.env.ALL_PROXY = "socks5://127.0.0.1:1080";
    process.env.NO_PROXY = "corp.internal";

    try {
      const manager = new DaemonManager({
        dataDir,
        mode: "demo",
        daemonCliPath: mockDaemonScript,
        startupTimeoutMs: 5_000,
        resolveSystemProxy: async () => "http://127.0.0.1:7897",
      });
      cleanups.push(() => manager.forceStop({ includeDiscovered: true }));

      await manager.ensureDaemon();
      const captured = JSON.parse(readFileSync(envOutputPath, "utf8")) as {
        NODE_USE_ENV_PROXY: string | null;
        HTTP_PROXY: string | null;
        HTTPS_PROXY: string | null;
        ALL_PROXY: string | null;
        NO_PROXY: string | null;
      };
      expect(captured.NODE_USE_ENV_PROXY).toBe("1");
      expect(captured.HTTP_PROXY).toBe("socks5://127.0.0.1:1080");
      expect(captured.HTTPS_PROXY).toBe("socks5://127.0.0.1:1080");
      expect(captured.ALL_PROXY).toBe("socks5://127.0.0.1:1080");
      expect(captured.NO_PROXY).toBe("corp.internal,127.0.0.1,localhost,::1");
    } finally {
      if (prevAllProxy === undefined) {
        delete process.env.ALL_PROXY;
      } else {
        process.env.ALL_PROXY = prevAllProxy;
      }
      if (prevNoProxy === undefined) {
        delete process.env.NO_PROXY;
      } else {
        process.env.NO_PROXY = prevNoProxy;
      }
    }
  });

  it("overrides HTTPS_PROXY and https_proxy with TALARIA_PROXY in spawned daemon child env", async () => {
    const dataDir = makeTempDir();
    const envOutputPath = path.join(dataDir, "captured-talaria-proxy-env.json");
    const mockDaemonScript = path.join(dataDir, "mock-daemon-talaria-proxy.mjs");
    writeFileSync(
      mockDaemonScript,
      `
import http from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const dataDirArgIdx = process.argv.indexOf("--data-dir");
const dataDir = dataDirArgIdx >= 0 ? process.argv[dataDirArgIdx + 1] : process.env.TALARIA_DATA_DIR;
writeFileSync(${JSON.stringify(envOutputPath)}, JSON.stringify({
  TALARIA_PROXY: process.env.TALARIA_PROXY ?? null,
  HTTP_PROXY: process.env.HTTP_PROXY ?? null,
  HTTPS_PROXY: process.env.HTTPS_PROXY ?? null,
  http_proxy: process.env.http_proxy ?? null,
  https_proxy: process.env.https_proxy ?? null,
}), "utf8");

const runtimeDir = path.join(dataDir, "runtime");
mkdirSync(runtimeDir, { recursive: true });
const server = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, mode: "demo" }));
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(0, "127.0.0.1", () => {
  const port = server.address().port;
  writeFileSync(
    path.join(runtimeDir, "service-descriptor.json"),
    JSON.stringify({
      pid: process.pid,
      host: "127.0.0.1",
      port,
      baseUrl: "http://127.0.0.1:" + port,
      wsUrl: "ws://127.0.0.1:" + port + "/ws/events",
      mcpUrl: "http://127.0.0.1:" + port + "/mcp",
      mode: "demo",
      startedTs: Date.now(),
      tokens: { HUMAN: "tok-h-" + process.pid, EXTERNAL_AGENT: "tok-a", RESEARCH_SCRIPT: "tok-r" }
    }),
    "utf8",
  );
});
process.once("SIGTERM", () => server.close(() => process.exit(0)));
`,
      "utf8",
    );

    const saved = {
      TALARIA_PROXY: process.env.TALARIA_PROXY,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      https_proxy: process.env.https_proxy,
      HTTP_PROXY: process.env.HTTP_PROXY,
      http_proxy: process.env.http_proxy,
    };
    process.env.TALARIA_PROXY = "http://127.0.0.1:9002";
    process.env.HTTPS_PROXY = "http://127.0.0.1:9003";
    process.env.https_proxy = "http://127.0.0.1:9004";
    process.env.HTTP_PROXY = "http://127.0.0.1:9005";
    process.env.http_proxy = "http://127.0.0.1:9006";

    try {
      const manager = new DaemonManager({
        dataDir,
        mode: "demo",
        daemonCliPath: mockDaemonScript,
        startupTimeoutMs: 5_000,
        resolveSystemProxy: async () => "http://127.0.0.1:7897",
      });
      cleanups.push(() => manager.forceStop({ includeDiscovered: true }));

      await manager.ensureDaemon();
      const captured = JSON.parse(readFileSync(envOutputPath, "utf8")) as {
        TALARIA_PROXY: string | null;
        HTTP_PROXY: string | null;
        HTTPS_PROXY: string | null;
        http_proxy: string | null;
        https_proxy: string | null;
      };
      expect(captured).toEqual({
        TALARIA_PROXY: "http://127.0.0.1:9002",
        HTTP_PROXY: "http://127.0.0.1:9002",
        HTTPS_PROXY: "http://127.0.0.1:9002",
        http_proxy: "http://127.0.0.1:9002",
        https_proxy: "http://127.0.0.1:9002",
      });
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }
    }
  });

  it("resolveElectronSystemProxy probes exchange URLs and supports HTTP, SOCKS5, DIRECT, and errors", async () => {
    expect(
      await resolveElectronSystemProxy(async () => "PROXY 127.0.0.1:7897; DIRECT"),
    ).toBe("http://127.0.0.1:7897");

    expect(
      await resolveElectronSystemProxy(async (url) =>
        url.includes("binance") ? "DIRECT" : "SOCKS5 127.0.0.1:1080",
      ),
    ).toBe("socks5://127.0.0.1:1080");

    expect(await resolveElectronSystemProxy(async () => "DIRECT")).toBeNull();

    expect(
      await resolveElectronSystemProxy(async () => {
        throw new Error("session unavailable");
      }),
    ).toBeNull();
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

  it("configures frameless macOS title bar, traffic lights, and theme-matched background", () => {
    const darwinDark = createWorkbenchWindowOptions("/path/to/preload.js", null, "darwin");
    expect(darwinDark.titleBarStyle).toBe("hidden");
    expect(darwinDark.trafficLightPosition).toEqual(MACOS_TRAFFIC_LIGHT_POSITION);
    expect(darwinDark.backgroundColor).toBe(WORKBENCH_WINDOW_BACKGROUND_COLORS.dark);

    const darwinLight = createWorkbenchWindowOptions(
      "/path/to/preload.js",
      null,
      "darwin",
      "light",
    );
    expect(darwinLight.titleBarStyle).toBe("hidden");
    expect(darwinLight.trafficLightPosition).toEqual(MACOS_TRAFFIC_LIGHT_POSITION);
    expect(darwinLight.backgroundColor).toBe(WORKBENCH_WINDOW_BACKGROUND_COLORS.light);

    const win32Dark = createWorkbenchWindowOptions("/path/to/preload.js", null, "win32");
    expect(win32Dark.titleBarStyle).toBeUndefined();
    expect(win32Dark.trafficLightPosition).toBeUndefined();
    expect(win32Dark.backgroundColor).toBe(WORKBENCH_WINDOW_BACKGROUND_COLORS.dark);

    const fakeNativeTheme: { themeSource: "system" | "light" | "dark" } = {
      themeSource: "system",
    };
    const setBackgroundColor = vi.fn();
    applyWorkbenchWindowTheme("dark", {
      nativeTheme: fakeNativeTheme,
      mainWindow: { isDestroyed: () => false, setBackgroundColor },
    });
    expect(fakeNativeTheme.themeSource).toBe("dark");
    expect(setBackgroundColor).toHaveBeenLastCalledWith("#0d1118");

    applyWorkbenchWindowTheme("light", {
      nativeTheme: fakeNativeTheme,
      mainWindow: { isDestroyed: () => false, setBackgroundColor },
    });
    expect(fakeNativeTheme.themeSource).toBe("light");
    expect(setBackgroundColor).toHaveBeenLastCalledWith("#f8fafc");

    setBackgroundColor.mockClear();
    applyWorkbenchWindowTheme("dark", {
      nativeTheme: fakeNativeTheme,
      mainWindow: { isDestroyed: () => true, setBackgroundColor },
    });
    expect(setBackgroundColor).not.toHaveBeenCalled();

    applyWorkbenchWindowTheme("light", {
      nativeTheme: fakeNativeTheme,
      mainWindow: null,
    });
    expect(fakeNativeTheme.themeSource).toBe("light");
    expect(setBackgroundColor).not.toHaveBeenCalled();
  });

  it("rejects empty humanToken locally in HttpGatewayClient without calling fetch", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const client = new HttpGatewayClient({
        baseUrl: "http://127.0.0.1:47821",
        wsUrl: "ws://127.0.0.1:47821/ws/events",
        humanToken: "   ",
      });
      await expect(client.getSystemState()).rejects.toMatchObject({
        statusCode: 401,
        code: "MISSING_AUTH_TOKEN",
      });
      await expect(client.exportConclusions({}, "json")).rejects.toMatchObject({
        statusCode: 401,
        code: "MISSING_AUTH_TOKEN",
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
