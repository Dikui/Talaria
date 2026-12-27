// Regression: a failed SSH handshake used to leave every local Hub client offline.
import { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer, get, type IncomingMessage } from "node:http";
import { dirname } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openHubTunnel, parseArgs } from "../deploy/ssh-tunnel.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()?.();
});

// Stand in for the two OpenSSH forwards. Use real loopback and Unix sockets for
// both the probe and client traffic, without using the machine's SSH settings.
async function start(primaryStatus: number | Promise<number> = 401) {
  const children: ChildProcess[] = [];
  const paths: string[] = [];
  const requests: number[] = [];
  const probes: Array<string | undefined> = [];
  const log: string[] = [];
  const tunnel = await openHubTunnel(0, (path, index) => {
    const child = new ChildProcess();
    const server = createServer(async (req, res) => {
      if (req.url === "/api/v1/health") {
        probes.push(req.headers.authorization);
        res.writeHead(index === 0 ? await primaryStatus : 401).end();
        return;
      }
      requests.push(index);
      res.writeHead(200, { "x-route": index });
      res.write("open");
      if (req.url !== "/stream") res.end();
    });
    server.listen(path);
    child.kill = () => {
      server.close();
      server.closeAllConnections();
      process.nextTick(() => child.emit("exit", 255, null));
      return true;
    };
    children[index] = child;
    paths[index] = path;
    return child;
  }, (message) => log.push(message));
  cleanup.push(tunnel.close);
  const { address } = tunnel;
  if (!address || typeof address === "string") throw new Error("Expected TCP listener");

  const read = (path = "/") => new Promise<IncomingMessage>((resolve, reject) => {
    get({ host: "127.0.0.1", port: address.port, path, agent: false }, (response) => {
      response.on("error", () => {});
      response.resume();
      resolve(response);
    }).on("error", reject);
  });
  return {
    address, children, log, paths, probes, read, requests,
    failProbe() { primaryStatus = 503; },
  };
}

describe("local Hub SSH tunnel", () => {
  it("prefers the first primary handshake when the backup finishes slightly earlier", async () => {
    const primary = Promise.withResolvers<number>();
    const hub = await start(primary.promise);
    const request = hub.read();
    await expect.poll(() => hub.log.some((s) => s.includes("backup ready"))).toBe(true);
    primary.resolve(401);
    expect((await request).headers["x-route"]).toBe("0");
    expect(hub.requests).toEqual([0]);
  });

  it("waits for the Hub authentication challenge before forwarding a cold-start request", async () => {
    const hub = await start(503);
    const response = await hub.read();
    expect(response.headers["x-route"]).toBe("1");
    expect(hub.requests).toEqual([1]);
    expect(hub.probes.length).toBeGreaterThan(0);
    expect(hub.probes.every((auth) => auth === undefined)).toBe(true);
    expect(hub.address.address).toBe("127.0.0.1");
  });

  it("sends only new connections to a recovered route without replaying the lost stream", async () => {
    const hub = await start();
    await expect.poll(() => hub.log.filter((s) => s.includes(" ready ")).length).toBe(2);
    const first = await hub.read("/stream");
    expect(first.headers["x-route"]).toBe("0");
    const disconnected = new Promise<void>((resolve) => first.once("close", resolve));
    hub.children[0]!.kill();
    await disconnected;
    const next = await hub.read("/stream");
    expect(next.headers["x-route"]).toBe("1");
    await expect.poll(() => hub.log.filter((s) => s.includes("primary ready")).length, {
      timeout: 3_000,
    }).toBe(2);
    expect((await hub.read()).headers["x-route"]).toBe("0");
    expect(next.destroyed).toBe(false);
    expect(hub.requests).toEqual([0, 1, 0]);
  });

  it("holds a new request across simultaneous SSH exits until the first route recovers", async () => {
    const hub = await start();
    await expect.poll(() => hub.log.filter((s) => s.includes(" ready ")).length).toBe(2);
    const exits = hub.children.map((child) => once(child, "exit"));
    hub.children.forEach((child) => child.kill());
    await Promise.all(exits);
    expect((await hub.read()).statusCode).toBe(200);
    expect(hub.requests).toHaveLength(1);
  });

  it("retires an unresponsive forward even if SSH is still listening", async () => {
    const hub = await start();
    const first = await hub.read("/stream");
    expect(first.headers["x-route"]).toBe("0");
    hub.failProbe();
    await new Promise<void>((resolve) => first.once("close", resolve));
    expect((await hub.read()).headers["x-route"]).toBe("1");
    expect(hub.requests).toEqual([0, 1]);
  }, 10_000);

  it("removes its private sockets and terminates both forwards on shutdown", async () => {
    const hub = await start();
    await hub.read();
    const exits = hub.children.map((child) => once(child, "exit"));
    cleanup.pop()?.();
    await Promise.all(exits);
    expect(hub.paths.every((path) => !existsSync(dirname(path)))).toBe(true);
    await expect(hub.read()).rejects.toMatchObject({ code: "ECONNREFUSED" });
  });

  it("rejects duplicate proxies and non-literal ProxyCommand inputs", () => {
    const args = ["8787", "8001", "8002", "-i", "/tmp/example", "user@127.0.0.1"];
    expect(parseArgs(args).port).toBe(8787);
    expect(() => parseArgs(args.with(2, "8001"))).toThrow();
    expect(() => parseArgs(args.with(2, "8787"))).toThrow();
    expect(() => parseArgs(args.with(2, "8002 extra"))).toThrow();
    expect(() => parseArgs(args.with(5, "user@host extra"))).toThrow();
  });
});
