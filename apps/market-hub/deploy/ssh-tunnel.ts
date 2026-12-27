// Local macOS entry point. Keep standalone so launchd needs only Node and the system SSH client.
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { get } from "node:http";
import { createConnection, createServer, type Socket } from "node:net";

type Route = {
  name: string;
  path: string;
  ready: boolean;
  lastReceive: number;
  clients: Set<Socket>;
};
type Log = (message: string) => void;
type Forward = (path: string, index: number) => ChildProcess;

function terminate(ssh: ChildProcess) {
  ssh.kill();
  const force = setTimeout(() => ssh.kill("SIGKILL"), 1_000);
  force.unref();
  ssh.once("exit", () => clearTimeout(force));
}

// The Hub challenges unauthenticated requests before its rate limiter. No token
// or subscription is needed to check the entire forward, including its far end.
function probe(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const request = get({
      socketPath: path,
      path: "/api/v1/health",
      agent: false,
      signal: AbortSignal.timeout(2_000),
    }, (response) => {
      response.on("error", () => resolve(false));
      response.on("end", () => resolve(response.statusCode === 401));
      response.resume();
    });
    request.on("error", () => resolve(false));
  });
}

function supervise(route: Route, start: () => ChildProcess, changed: () => void, log: Log) {
  let child: ChildProcess | undefined;
  let timer: NodeJS.Timeout;
  let backoff = 1_000;

  function offline() {
    route.ready = false;
    route.lastReceive = 0;
    for (const client of route.clients) client.destroy();
  }

  function launch() {
    rmSync(route.path, { force: true });
    const ssh = start();
    child = ssh;
    const startedAt = Date.now();
    let readyAt = 0;
    let failures = 0;
    let reason = "ssh exited";
    // Never log raw SSH stderr (may contain addresses, usernames or file paths).
    ssh.stderr?.on("data", (data: Buffer) => {
      const message = data.toString();
      if (/timed out|timeout/i.test(message)) reason = "timeout";
      else if (/closed|broken pipe|reset/i.test(message)) reason = "connection closed";
      else if (/permission denied|host key verification/i.test(message)) reason = "authentication failed";
    });

    function exited() {
      if (child !== ssh) return;
      child = undefined;
      clearTimeout(timer);
      offline();
      if (readyAt && Date.now() - readyAt >= 30_000) backoff = 1_000;
      log(`${route.name} down (${reason}), retry in ${backoff}ms`);
      timer = setTimeout(launch, backoff);
      backoff = Math.min(15_000, backoff * 2);
      changed();
    }
    ssh.once("error", exited);
    ssh.once("exit", exited);

    async function check() {
      if (!existsSync(route.path) && !route.ready && Date.now() - startedAt < 12_000) {
        timer = setTimeout(check, 100);
        return;
      }
      // Live downstream traffic is stronger evidence than a separate probe.
      // Avoid tearing down a working feed when a new HTTP channel is slow.
      const idle = () => Date.now() - route.lastReceive;
      const remaining = 2_000 - idle();
      if (route.ready && remaining > 0) {
        timer = setTimeout(check, remaining);
        return;
      }
      const ok = await probe(route.path) || (route.ready && idle() < 2_000);
      if (child !== ssh) return;
      if (ok) {
        failures = 0;
        if (!route.ready) {
          route.ready = true;
          readyAt = Date.now();
          log(`${route.name} ready in ${readyAt - startedAt}ms`);
          changed();
        }
      } else if (++failures >= 2) {
        // A listening SSH socket can survive a silent network blackhole.
        reason = "forward unresponsive";
        offline();
        terminate(ssh);
        return;
      }
      timer = setTimeout(check, ok ? 3_000 : 250);
    }
    timer = setTimeout(check, 100);
  }

  launch();
  return () => {
    clearTimeout(timer);
    offline();
    const ssh = child;
    child = undefined;
    if (ssh) terminate(ssh);
  };
}

export async function openHubTunnel(port: number, forward: Forward, log: Log) {
  const waiting = new Map<Socket, NodeJS.Timeout>();
  const server = createServer({ pauseOnConnect: true }, (client) => {
    client.on("error", () => client.destroy());
    if (connect(client)) return;
    if (waiting.size >= 64) return client.destroy();
    const timeout = setTimeout(() => client.destroy(), 6_000);
    waiting.set(client, timeout);
    client.once("close", () => {
      clearTimeout(timeout);
      waiting.delete(client);
    });
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  // Short private paths fit macOS sockaddr_un and expose no extra TCP ports.
  const dir = mkdtempSync("/tmp/talaria-hub-");
  const routes: Route[] = ["primary", "backup"].map((name) => ({
    name, path: `${dir}/${name}.sock`, ready: false, lastReceive: 0, clients: new Set(),
  }));
  // Wait only for the first primary attempt, bounded by the client's deadline.
  // Subsequent disconnects must never wait for a preferred route to reconnect.
  let starting = true;
  const startup = setTimeout(() => {
    starting = false;
    drain();
  }, 5_000);
  let active: Route | undefined;
  function connect(client: Socket) {
    const route = routes.find((item) => item.ready);
    if (!route || (starting && route !== routes[0])) return false;
    if (active !== route) {
      log(`new connections via ${route.name}`);
      active = route;
    }
    // Never replay a byte or move an established connection. The feed resumes
    // its own WebSocket from the last acknowledged Hub sequence on reconnect.
    const upstream = createConnection(route.path);
    route.clients.add(client);
    client.once("close", () => {
      route.clients.delete(client);
      upstream.destroy();
    });
    upstream.on("error", () => client.destroy());
    upstream.on("data", () => { route.lastReceive = Date.now(); });
    client.pipe(upstream).pipe(client);
    return true;
  }
  function drain() {
    for (const [client, timeout] of waiting) {
      if (!client.destroyed && !connect(client)) return;
      clearTimeout(timeout);
      waiting.delete(client);
    }
  }
  const stops = routes.map((route, index) =>
    supervise(route, () => forward(route.path, index), () => {
      if (index === 0) starting = false;
      drain();
    }, log),
  );
  return {
    address: server.address(),
    close() {
      clearTimeout(startup);
      server.close();
      for (const client of waiting.keys()) client.destroy();
      for (const stop of stops) stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function parsePort(value: string | undefined) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid port");
  return port;
}

export function parseArgs(args: string[]) {
  const [listen, primary, backup, flag, key, host] = args;
  const port = parsePort(listen);
  const proxies = [parsePort(primary), parsePort(backup)];
  if (
    args.length !== 6 || new Set([port, ...proxies]).size !== 3 || flag !== "-i" || !key?.startsWith("/") ||
    !host || !/^[\w][\w.-]*@[\w][\w.-]*$/.test(host)
  ) throw new Error("Expected listenPort primaryProxyPort backupProxyPort -i /identity user@host");
  const forward: Forward = (path, index) => spawn("/usr/bin/ssh", [
    "-F", "/dev/null", "-C", "-N", "-T", "-L", `${path}:127.0.0.1:8787`,
    "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes", "-o", "IdentitiesOnly=yes",
    "-o", "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no",
    "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=2", "-o", "ConnectTimeout=8",
    "-o", `ProxyCommand=/usr/bin/nc -G 8 -X connect -x 127.0.0.1:${proxies[index]} %h %p`,
    "-i", key, host,
  ], { stdio: ["ignore", "ignore", "pipe"] });
  return { port, forward };
}

if (import.meta.main) {
  const { port, forward } = parseArgs(process.argv.slice(2));
  const tunnel = await openHubTunnel(port, forward, (message) =>
    process.stdout.write(`${new Date().toISOString()} ${message}\n`),
  );
  process.once("SIGTERM", tunnel.close);
  process.once("SIGINT", tunnel.close);
}
