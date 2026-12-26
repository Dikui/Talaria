import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ConnectProxyAgent,
  ConnectSocks5ProxyAgent,
  attachWebSocketKeepalive,
  buildCcxtProxyOptions,
  buildDaemonProxyEnv,
  createProxiedFetch,
  createProxiedWebSocket,
  destroyCachedProxyAgentsForTests,
  detectSystemHttpProxy,
  mergeNoProxyList,
  normalizeHttpProxyUrl,
  normalizeProxyUrl,
  parseElectronProxyString,
  parseScutilProxyOutput,
  resetSystemProxyCacheForTests,
  resolveUpstreamProxyUrl,
  shouldBypassProxy,
} from "../src/proxy-support.js";

function startMockSocks5Server(options: {
  readonly expectedAuth?: { readonly user: string; readonly pass: string };
  readonly replyCode?: number;
  readonly onConnect?: (destHost: string, destPort: number, clientSocket: net.Socket) => void;
}): Promise<{ readonly server: net.Server; readonly port: number; readonly seenTargets: string[] }> {
  const seenTargets: string[] = [];
  const server = net.createServer((clientSocket) => {
    let buf = Buffer.alloc(0);
    let stage: "greeting" | "auth" | "request" | "tunnel" = "greeting";

    const onData = (chunk: Buffer): void => {
      buf = Buffer.concat([buf, chunk]);

      if (stage === "greeting") {
        if (buf.length < 2) return;
        const nMethods = buf[1]!;
        if (buf.length < 2 + nMethods) return;
        const methods = buf.subarray(2, 2 + nMethods);
        buf = buf.subarray(2 + nMethods);
        if (options.expectedAuth) {
          if (!methods.includes(0x02)) {
            clientSocket.end(Buffer.from([0x05, 0xff]));
            return;
          }
          stage = "auth";
          clientSocket.write(Buffer.from([0x05, 0x02]));
        } else {
          stage = "request";
          clientSocket.write(Buffer.from([0x05, 0x00]));
        }
      }

      if (stage === "auth") {
        if (buf.length < 2) return;
        const ulen = buf[1]!;
        if (buf.length < 2 + ulen + 1) return;
        const plen = buf[2 + ulen]!;
        if (buf.length < 3 + ulen + plen) return;
        const user = buf.subarray(2, 2 + ulen).toString("utf8");
        const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString("utf8");
        buf = buf.subarray(3 + ulen + plen);
        if (
          user !== options.expectedAuth?.user ||
          pass !== options.expectedAuth?.pass
        ) {
          clientSocket.end(Buffer.from([0x01, 0x01]));
          return;
        }
        stage = "request";
        clientSocket.write(Buffer.from([0x01, 0x00]));
      }

      if (stage === "request") {
        if (buf.length < 4) return;
        const atyp = buf[3]!;
        let offset = 4;
        let destHost = "";
        if (atyp === 0x01) {
          if (buf.length < offset + 4 + 2) return;
          destHost = Array.from(buf.subarray(offset, offset + 4)).join(".");
          offset += 4;
        } else if (atyp === 0x03) {
          if (buf.length < offset + 1) return;
          const len = buf[offset]!;
          if (buf.length < offset + 1 + len + 2) return;
          destHost = buf.subarray(offset + 1, offset + 1 + len).toString("utf8");
          offset += 1 + len;
        } else if (atyp === 0x04) {
          if (buf.length < offset + 16 + 2) return;
          destHost = "ipv6";
          offset += 16;
        } else {
          clientSocket.destroy();
          return;
        }
        const destPort = buf.readUInt16BE(offset);
        buf = buf.subarray(offset + 2);
        seenTargets.push(`${destHost}:${destPort}`);

        const rep = options.replyCode ?? 0x00;
        clientSocket.write(Buffer.from([0x05, rep, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
        if (rep !== 0x00) {
          clientSocket.destroy();
          return;
        }
        stage = "tunnel";
        clientSocket.removeListener("data", onData);
        if (buf.length > 0) {
          clientSocket.unshift(buf);
        }
        options.onConnect?.(destHost, destPort, clientSocket);
      }
    };

    clientSocket.on("data", onData);
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        server,
        port: (server.address() as AddressInfo).port,
        seenTargets,
      });
    });
  });
}

describe("proxy-support", () => {
  afterEach(() => {
    resetSystemProxyCacheForTests();
  });

  it("normalizes HTTP/HTTPS/SOCKS5 proxy URLs and rejects invalid or unsupported inputs", () => {
    expect(normalizeHttpProxyUrl("127.0.0.1:7897")).toBe("http://127.0.0.1:7897");
    expect(normalizeHttpProxyUrl("  http://127.0.0.1:7897/  ")).toBe("http://127.0.0.1:7897");
    expect(normalizeHttpProxyUrl("https://user:pass@proxy.example.com:8443/")).toBe(
      "https://user:pass@proxy.example.com:8443",
    );
    expect(normalizeHttpProxyUrl("socks5://127.0.0.1:7897")).toBeNull();
    expect(normalizeHttpProxyUrl("   ")).toBeNull();
    expect(normalizeHttpProxyUrl("http://127.0.0.1:99999")).toBeNull();

    expect(normalizeProxyUrl("socks5://127.0.0.1:1080/")).toBe("socks5://127.0.0.1:1080");
    expect(normalizeProxyUrl("socks://127.0.0.1:1080")).toBe("socks5://127.0.0.1:1080");
    expect(normalizeProxyUrl("socks5h://user:pw@127.0.0.1:1080")).toBe(
      "socks5://user:pw@127.0.0.1:1080",
    );
    expect(normalizeProxyUrl("socks4://127.0.0.1:1080")).toBeNull();
  });

  it("parses macOS scutil --proxy output preferring HTTPS, then HTTP, then SOCKS5", () => {
    const bothEnabled = `
<dictionary> {
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7897
  HTTPSProxy : 127.0.0.1
}
`;
    expect(parseScutilProxyOutput(bothEnabled)).toBe("http://127.0.0.1:7897");

    const httpOnly = `
<dictionary> {
  HTTPEnable : 1
  HTTPPort : 8080
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 0
  HTTPSPort : 7897
  HTTPSProxy : 127.0.0.1
}
`;
    expect(parseScutilProxyOutput(httpOnly)).toBe("http://127.0.0.1:8080");

    const socksOnly = `
<dictionary> {
  HTTPEnable : 0
  HTTPSEnable : 0
  SOCKSEnable : 1
  SOCKSPort : 1080
  SOCKSProxy : 127.0.0.1
}
`;
    expect(parseScutilProxyOutput(socksOnly)).toBe("socks5://127.0.0.1:1080");

    const disabledAndInvalid = `
<dictionary> {
  HTTPEnable : 0
  HTTPPort : 7897
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 99999
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 0
  SOCKSPort : 1080
  SOCKSProxy : 127.0.0.1
}
`;
    expect(parseScutilProxyOutput(disabledAndInvalid)).toBeNull();
  });

  it("parses Electron session.resolveProxy PAC directive strings including SOCKS and multi-proxy fallback", () => {
    expect(parseElectronProxyString("PROXY 127.0.0.1:7897; DIRECT")).toBe("http://127.0.0.1:7897");
    expect(parseElectronProxyString("HTTPS proxy.local:8443; DIRECT")).toBe(
      "https://proxy.local:8443",
    );
    expect(parseElectronProxyString("DIRECT")).toBeNull();
    expect(parseElectronProxyString("DIRECT; PROXY 127.0.0.1:7897")).toBeNull();
    expect(parseElectronProxyString("SOCKS 127.0.0.1:1080")).toBe("socks5://127.0.0.1:1080");
    expect(parseElectronProxyString("SOCKS5 127.0.0.1:7897; PROXY 127.0.0.1:7898")).toBe(
      "socks5://127.0.0.1:7897",
    );
    expect(parseElectronProxyString("UNKNOWN 127.0.0.1:7896; PROXY 127.0.0.1:7898")).toBe(
      "http://127.0.0.1:7898",
    );
    expect(parseElectronProxyString("")).toBeNull();
  });

  it("merges NO_PROXY with loopback hosts and evaluates bypass rules accurately", () => {
    expect(mergeNoProxyList(undefined)).toBe("127.0.0.1,localhost,::1");
    expect(mergeNoProxyList("example.com, LOCALHOST, 127.0.0.1")).toBe(
      "example.com,LOCALHOST,127.0.0.1,::1",
    );

    expect(shouldBypassProxy("http://127.0.0.1:47821/health")).toBe(true);
    expect(shouldBypassProxy("ws://localhost:47821/ws/events")).toBe(true);
    expect(shouldBypassProxy("http://[::1]:47821/health")).toBe(true);
    expect(shouldBypassProxy("https://fapi.binance.com/fapi/v1/klines")).toBe(false);
    expect(shouldBypassProxy("https://sub.example.com/api", ".example.com")).toBe(true);
    expect(shouldBypassProxy("https://badexample.com/api", "example.com")).toBe(false);
    expect(shouldBypassProxy("https://gateway.local:8443/v1", "gateway.local:8443")).toBe(true);
    expect(shouldBypassProxy("https://gateway.local:9443/v1", "gateway.local:8443")).toBe(false);
  });

  it("resolves proxy precedence (explicit > TALARIA_PROXY > HTTPS_PROXY > HTTP_PROXY > ALL_PROXY > systemProxy > scutil)", () => {
    const scutilSample = `
<dictionary> {
  HTTPSEnable : 1
  HTTPSPort : 7897
  HTTPSProxy : 127.0.0.1
}
`;
    expect(
      resolveUpstreamProxyUrl({
        explicitProxy: "http://127.0.0.1:9001",
        env: { TALARIA_PROXY: "http://127.0.0.1:9002" },
        systemProxy: "http://127.0.0.1:9003",
        platform: "darwin",
        execScutil: () => scutilSample,
      }),
    ).toBe("http://127.0.0.1:9001");

    expect(
      resolveUpstreamProxyUrl({
        explicitProxy: null,
        env: { TALARIA_PROXY: "http://127.0.0.1:9002" },
      }),
    ).toBeNull();

    expect(
      resolveUpstreamProxyUrl({
        env: {
          TALARIA_PROXY: "http://127.0.0.1:9002",
          HTTPS_PROXY: "http://127.0.0.1:9003",
        },
        systemProxy: "http://127.0.0.1:9004",
      }),
    ).toBe("http://127.0.0.1:9002");

    expect(
      resolveUpstreamProxyUrl({
        env: {
          HTTPS_PROXY: "http://127.0.0.1:9003",
          HTTP_PROXY: "http://127.0.0.1:9004",
          ALL_PROXY: "socks5://127.0.0.1:9005",
        },
      }),
    ).toBe("http://127.0.0.1:9003");

    expect(
      resolveUpstreamProxyUrl({
        env: {
          ALL_PROXY: "socks5://127.0.0.1:9005",
        },
        systemProxy: "http://127.0.0.1:9004",
        platform: "darwin",
        execScutil: () => scutilSample,
      }),
    ).toBe("socks5://127.0.0.1:9005");

    expect(
      resolveUpstreamProxyUrl({
        env: { TALARIA_DISABLE_SYSTEM_PROXY: "1" },
        systemProxy: "http://127.0.0.1:9004",
        platform: "darwin",
        execScutil: () => scutilSample,
      }),
    ).toBeNull();

    expect(
      resolveUpstreamProxyUrl({
        env: {},
        systemProxy: "http://127.0.0.1:9004",
        platform: "darwin",
        execScutil: () => scutilSample,
      }),
    ).toBe("http://127.0.0.1:9004");

    expect(
      resolveUpstreamProxyUrl({
        env: {},
        platform: "darwin",
        execScutil: () => scutilSample,
      }),
    ).toBe("http://127.0.0.1:7897");

    expect(
      detectSystemHttpProxy({
        env: { TALARIA_DISABLE_SYSTEM_PROXY: "1" },
        platform: "darwin",
        execScutil: () => scutilSample,
      }),
    ).toBeNull();

    // Under VITEST without explicit execScutil, automatic scutil execution is skipped
    expect(
      detectSystemHttpProxy({
        env: { VITEST: "true" },
        platform: "darwin",
      }),
    ).toBeNull();
  });

  it("builds daemon proxy env honoring explicit env vars (including ALL_PROXY) and safe NO_PROXY", () => {
    expect(
      buildDaemonProxyEnv(
        { NO_PROXY: "internal.local" },
        "http://127.0.0.1:7897",
        { allowSystemDetect: false },
      ),
    ).toEqual({
      NODE_USE_ENV_PROXY: "1",
      HTTP_PROXY: "http://127.0.0.1:7897",
      HTTPS_PROXY: "http://127.0.0.1:7897",
      NO_PROXY: "internal.local,127.0.0.1,localhost,::1",
    });

    expect(
      buildDaemonProxyEnv(
        { ALL_PROXY: "socks5://127.0.0.1:1080" },
        "http://127.0.0.1:7897",
        { allowSystemDetect: false },
      ),
    ).toEqual({
      NODE_USE_ENV_PROXY: "1",
      HTTP_PROXY: "socks5://127.0.0.1:1080",
      HTTPS_PROXY: "socks5://127.0.0.1:1080",
      ALL_PROXY: "socks5://127.0.0.1:1080",
      NO_PROXY: "127.0.0.1,localhost,::1",
    });

    expect(
      buildDaemonProxyEnv(
        {
          TALARIA_PROXY: "http://127.0.0.1:9002",
          HTTPS_PROXY: "http://127.0.0.1:9003",
          https_proxy: "http://127.0.0.1:9004",
          HTTP_PROXY: "http://127.0.0.1:9005",
          http_proxy: "http://127.0.0.1:9006",
          ALL_PROXY: "socks5://127.0.0.1:9007",
          all_proxy: "socks5://127.0.0.1:9008",
          NO_PROXY: "corp.internal",
          no_proxy: "lan.internal",
        },
        "http://127.0.0.1:7897",
        { allowSystemDetect: false },
      ),
    ).toEqual({
      NODE_USE_ENV_PROXY: "1",
      HTTP_PROXY: "http://127.0.0.1:9002",
      HTTPS_PROXY: "http://127.0.0.1:9002",
      http_proxy: "http://127.0.0.1:9002",
      https_proxy: "http://127.0.0.1:9002",
      ALL_PROXY: "http://127.0.0.1:9002",
      all_proxy: "http://127.0.0.1:9002",
      NO_PROXY: "corp.internal,lan.internal,127.0.0.1,localhost,::1",
      no_proxy: "corp.internal,lan.internal,127.0.0.1,localhost,::1",
    });

    expect(buildDaemonProxyEnv({}, null, { allowSystemDetect: false })).toEqual({});
  });

  it("builds ccxt proxy options for HTTP/HTTPS and SOCKS5 without wsProxy/wsSocksProxy and respects NO_PROXY", () => {
    const httpOpts = buildCcxtProxyOptions("http://127.0.0.1:7897");
    expect(httpOpts.httpsProxy).toBe("http://127.0.0.1:7897");
    expect(httpOpts.agent).toBeInstanceOf(ConnectProxyAgent);
    expect("wsProxy" in httpOpts).toBe(false);

    const socksOpts = buildCcxtProxyOptions("socks5://127.0.0.1:1080");
    expect(socksOpts.socksProxy).toBe("socks5://127.0.0.1:1080");
    expect(socksOpts.agent).toBeInstanceOf(ConnectSocks5ProxyAgent);
    expect("wsSocksProxy" in socksOpts).toBe(false);

    expect(
      buildCcxtProxyOptions("http://127.0.0.1:7897", {
        targetUrl: "https://fapi.binance.com",
        noProxy: "*.binance.com",
      }),
    ).toEqual({});

    expect(buildCcxtProxyOptions(null)).toEqual({});
  });

  it("ConnectProxyAgent sends HTTP CONNECT with optional auth and propagates non-200 errors", async () => {
    const seenRequests: Array<{ url: string; auth?: string }> = [];
    const proxyServer = http.createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    proxyServer.on("connect", (req, socket) => {
      seenRequests.push({
        url: req.url ?? "",
        auth: req.headers["proxy-authorization"],
      });
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
    });

    await new Promise<void>((resolve) => {
      proxyServer.listen(0, "127.0.0.1", () => resolve());
    });

    try {
      const addr = proxyServer.address() as AddressInfo;
      const agent = new ConnectProxyAgent(`http://alice:secret@127.0.0.1:${addr.port}`);
      const err = await new Promise<Error | null>((resolve) => {
        agent.createConnection(
          { host: "fstream.binance.com", port: 443 },
          (connectionErr) => resolve(connectionErr),
        );
      });
      expect(err?.message).toContain("403");
      expect(seenRequests).toEqual([
        {
          url: "fstream.binance.com:443",
          auth: `Basic ${Buffer.from("alice:secret").toString("base64")}`,
        },
      ]);
    } finally {
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    }
  });

  it("ConnectSocks5ProxyAgent negotiates SOCKS5 auth + CONNECT and propagates failures", async () => {
    const socks = await startMockSocks5Server({
      expectedAuth: { user: "bob", pass: "pw123" },
      replyCode: 0x05,
    });
    try {
      const agent = new ConnectSocks5ProxyAgent(`socks5://bob:pw123@127.0.0.1:${socks.port}`);
      const err = await new Promise<Error | null>((resolve) => {
        agent.createConnection(
          { host: "www.okx.com", port: 443 },
          (connectionErr) => resolve(connectionErr),
        );
      });
      expect(err?.message).toContain("reply code 5");
      expect(socks.seenTargets).toEqual(["www.okx.com:443"]);
    } finally {
      await new Promise<void>((resolve) => socks.server.close(() => resolve()));
    }
  });

  it("createProxiedFetch routes external requests through HTTP or SOCKS5 proxy while bypassing loopback", async () => {
    const seenProxyUrls: string[] = [];
    const httpProxy = http.createServer((req, res) => {
      seenProxyUrls.push(req.url ?? "");
      const payload = gzipSync(Buffer.from(JSON.stringify({ via: "http-proxy", url: req.url })));
      res.writeHead(200, {
        "content-type": "application/json",
        "content-encoding": "gzip",
      });
      res.end(payload);
    });
    await new Promise<void>((resolve) => httpProxy.listen(0, "127.0.0.1", () => resolve()));
    const httpProxyPort = (httpProxy.address() as AddressInfo).port;

    let directHits = 0;
    const directServer = http.createServer((_req, res) => {
      directHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ direct: true }));
    });
    await new Promise<void>((resolve) => directServer.listen(0, "127.0.0.1", () => resolve()));
    const directPort = (directServer.address() as AddressInfo).port;

    const socks = await startMockSocks5Server({
      onConnect: (_host, _port, sock) => {
        sock.once("data", () => {
          const body = JSON.stringify({ via: "socks5-proxy" });
          sock.end(
            `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
          );
        });
      },
    });

    try {
      const proxiedFetch = createProxiedFetch({
        explicitProxy: `http://127.0.0.1:${httpProxyPort}`,
      });
      const extRes = await proxiedFetch("http://exchange.example.test/api/v1/time");
      expect(extRes.ok).toBe(true);
      expect(await extRes.json()).toEqual({
        via: "http-proxy",
        url: "http://exchange.example.test/api/v1/time",
      });
      expect(seenProxyUrls).toEqual(["http://exchange.example.test/api/v1/time"]);

      // Loopback address must bypass the proxy completely
      const loopbackRes = await proxiedFetch(`http://127.0.0.1:${directPort}/health`);
      expect(await loopbackRes.json()).toEqual({ direct: true });
      expect(directHits).toBe(1);
      expect(seenProxyUrls).toHaveLength(1);

      // SOCKS5 proxy fetch path
      const socksFetch = createProxiedFetch({
        explicitProxy: `socks5://127.0.0.1:${socks.port}`,
      });
      const socksRes = await socksFetch("http://okx.example.test/api/v5/public/time");
      expect(await socksRes.json()).toEqual({ via: "socks5-proxy" });
      expect(socks.seenTargets).toEqual(["okx.example.test:80"]);
    } finally {
      await Promise.all([
        new Promise<void>((resolve) => httpProxy.close(() => resolve())),
        new Promise<void>((resolve) => directServer.close(() => resolve())),
        new Promise<void>((resolve) => socks.server.close(() => resolve())),
      ]);
    }
  });

  it("createProxiedWebSocket tunnels through HTTP CONNECT proxy and delivers frames", async () => {
    const openSockets = new Set<net.Socket>();
    const wsTargetServer = http.createServer();
    wsTargetServer.on("upgrade", (req, socket) => {
      openSockets.add(socket as net.Socket);
      socket.once("close", () => openSockets.delete(socket as net.Socket));
      const key = req.headers["sec-websocket-key"] ?? "";
      const accept = crypto
        .createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      const payload = Buffer.from(JSON.stringify({ ok: true, via: "proxy-ws" }));
      socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
    });
    await new Promise<void>((resolve) => wsTargetServer.listen(0, "127.0.0.1", () => resolve()));
    const wsPort = (wsTargetServer.address() as AddressInfo).port;

    const connectTargets: string[] = [];
    const proxyServer = http.createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    proxyServer.on("connect", (req, clientSocket, head) => {
      openSockets.add(clientSocket as net.Socket);
      clientSocket.once("close", () => openSockets.delete(clientSocket as net.Socket));
      connectTargets.push(req.url ?? "");
      const upstream = net.connect(wsPort, "127.0.0.1", () => {
        openSockets.add(upstream);
        upstream.once("close", () => openSockets.delete(upstream));
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head && head.length > 0) {
          upstream.write(head);
        }
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstream.destroy());
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", () => resolve()));
    const proxyPort = (proxyServer.address() as AddressInfo).port;

    try {
      const ws = createProxiedWebSocket(`ws://stream.binance.example.test:${wsPort}/ws`, {
        explicitProxy: `http://127.0.0.1:${proxyPort}`,
      });
      const messageData = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("WebSocket frame timeout")), 2_000);
        ws.addEventListener("message", (event) => {
          clearTimeout(timer);
          resolve(String(event.data));
        });
        ws.addEventListener("error", () => {
          clearTimeout(timer);
          reject(new Error("WebSocket error"));
        });
      });
      ws.close();
      expect(JSON.parse(messageData)).toEqual({ ok: true, via: "proxy-ws" });
      expect(connectTargets).toEqual([`stream.binance.example.test:${wsPort}`]);
    } finally {
      for (const sock of openSockets) {
        sock.destroy();
      }
      proxyServer.closeAllConnections?.();
      wsTargetServer.closeAllConnections?.();
      await Promise.all([
        new Promise<void>((resolve) => proxyServer.close(() => resolve())),
        new Promise<void>((resolve) => wsTargetServer.close(() => resolve())),
      ]);
    }
  });

  it("supports keepAlive pooling on proxy tunnel agents (default false) and retries GET once on stale reusedSocket error", async () => {
    const defaultHttpAgent = new ConnectProxyAgent("http://127.0.0.1:7897");
    const defaultSocksAgent = new ConnectSocks5ProxyAgent("socks5://127.0.0.1:7897");
    const pooledHttpAgent = new ConnectProxyAgent("http://127.0.0.1:7897", {
      keepAlive: true,
      maxSockets: 16,
      maxFreeSockets: 8,
    });
    const pooledSocksAgent = new ConnectSocks5ProxyAgent("socks5://127.0.0.1:7897", {
      keepAlive: true,
      maxSockets: 16,
      maxFreeSockets: 8,
    });
    try {
      expect((defaultHttpAgent as unknown as { keepAlive: boolean }).keepAlive).toBe(false);
      expect((defaultSocksAgent as unknown as { keepAlive: boolean }).keepAlive).toBe(false);
      expect((pooledHttpAgent as unknown as { keepAlive: boolean }).keepAlive).toBe(true);
      expect((pooledSocksAgent as unknown as { keepAlive: boolean }).keepAlive).toBe(true);

      const usedAgents: unknown[] = [];
      let callCount = 0;
      const spy = vi.spyOn(https, "request").mockImplementation((options, callback) => {
        callCount += 1;
        usedAgents.push((options as https.RequestOptions).agent);
        const req = Object.assign(new EventEmitter(), {
          reusedSocket: callCount === 1,
          write: () => true,
          destroy: () => req,
          end: () => {
            if (callCount === 1) {
              queueMicrotask(() => req.emit("error", Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })));
              return req;
            }
            const res = new EventEmitter() as unknown as http.IncomingMessage;
            res.statusCode = 200;
            res.statusMessage = "OK";
            res.headers = { "content-type": "application/json" };
            queueMicrotask(() => {
              (callback as (r: http.IncomingMessage) => void)(res);
              res.emit("data", Buffer.from(JSON.stringify({ ok: true, attempt: callCount })));
              res.emit("end");
            });
            return req;
          },
        });
        return req as unknown as http.ClientRequest;
      });

      try {
        const proxiedFetch = createProxiedFetch({ explicitProxy: "http://127.0.0.1:7897" });
        const res = await proxiedFetch("https://fapi.binance.com/fapi/v1/ping");
        expect(res.ok).toBe(true);
        expect(await res.json()).toEqual({ ok: true, attempt: 2 });
        expect(callCount).toBe(2);
        expect(usedAgents[0]).toBe(usedAgents[1]);
        expect((usedAgents[0] as unknown as { keepAlive: boolean }).keepAlive).toBe(true);
      } finally {
        spy.mockRestore();
      }
    } finally {
      defaultHttpAgent.destroy();
      defaultSocksAgent.destroy();
      pooledHttpAgent.destroy();
      pooledSocksAgent.destroy();
      destroyCachedProxyAgentsForTests();
    }
  });

  it("attachWebSocketKeepalive sends real RFC 6455 Ping over loopback createProxiedWebSocket and detects silent server", async () => {
    let pingCount = 0;
    let replyPong = true;
    const openSockets = new Set<net.Socket>();
    const wsTargetServer = http.createServer();
    wsTargetServer.on("upgrade", (req, socket) => {
      openSockets.add(socket as net.Socket);
      socket.once("close", () => openSockets.delete(socket as net.Socket));
      const key = req.headers["sec-websocket-key"] ?? "";
      const accept = crypto
        .createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      socket.on("data", (buf: Buffer) => {
        if (buf.length < 2) return;
        const opcode = buf[0]! & 0x0f;
        if (opcode !== 0x09) return;
        pingCount += 1;
        if (!replyPong) return;
        const masked = (buf[1]! & 0x80) !== 0;
        const len = buf[1]! & 0x7f;
        const offset = masked ? 6 : 2;
        const payload = Buffer.alloc(len);
        for (let i = 0; i < len; i += 1) {
          payload[i] = masked ? buf[offset + i]! ^ buf[2 + (i % 4)]! : buf[offset + i]!;
        }
        socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload]));
      });
    });
    await new Promise<void>((resolve) => wsTargetServer.listen(0, "127.0.0.1", () => resolve()));
    const wsPort = (wsTargetServer.address() as AddressInfo).port;
    const ws = createProxiedWebSocket(`ws://127.0.0.1:${wsPort}/ws`);
    try {
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve());
        ws.addEventListener("error", (err) => reject(err));
      });
      let pongCount = 0;
      let timeoutErr: Error | null = null;
      const keepalive = attachWebSocketKeepalive(ws, {
        pingIntervalMs: 30,
        pongTimeoutMs: 60,
        onPong: () => {
          pongCount += 1;
        },
        onTimeout: (err) => {
          timeoutErr = err;
        },
      });
      keepalive.start();
      await new Promise((r) => setTimeout(r, 90));
      expect(pingCount).toBeGreaterThanOrEqual(1);
      expect(pongCount).toBeGreaterThanOrEqual(1);
      expect(timeoutErr).toBeNull();

      replyPong = false;
      for (let i = 0; i < 40 && timeoutErr === null; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(timeoutErr).toBeInstanceOf(Error);
      expect((timeoutErr as Error | null)?.message).toMatch(/pong timeout/i);
      keepalive.dispose();
    } finally {
      ws.close();
      for (const sock of openSockets) {
        sock.destroy();
      }
      wsTargetServer.closeAllConnections?.();
      await new Promise<void>((resolve) => wsTargetServer.close(() => resolve()));
    }
  });
});
