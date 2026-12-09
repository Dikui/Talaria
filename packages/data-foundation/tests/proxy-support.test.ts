import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  ConnectProxyAgent,
  buildCcxtProxyOptions,
  buildDaemonProxyEnv,
  detectSystemHttpProxy,
  mergeNoProxyList,
  normalizeHttpProxyUrl,
  parseElectronProxyString,
  parseScutilProxyOutput,
  resetSystemProxyCacheForTests,
  resolveUpstreamProxyUrl,
} from "../src/proxy-support.js";

describe("proxy-support", () => {
  afterEach(() => {
    resetSystemProxyCacheForTests();
  });

  it("normalizes HTTP/HTTPS proxy URLs and rejects unsupported or malformed schemes", () => {
    expect(normalizeHttpProxyUrl("127.0.0.1:7897")).toBe("http://127.0.0.1:7897");
    expect(normalizeHttpProxyUrl("  http://127.0.0.1:7897/  ")).toBe("http://127.0.0.1:7897");
    const authedProxy = new URL("https://proxy.example.com:8443/");
    authedProxy.username = "u1";
    authedProxy.password = "pw12";
    expect(normalizeHttpProxyUrl(authedProxy.toString())).toBe(authedProxy.toString().slice(0, -1));
    expect(normalizeHttpProxyUrl("socks5://127.0.0.1:7897")).toBeNull();
    expect(normalizeHttpProxyUrl("   ")).toBeNull();
    expect(normalizeHttpProxyUrl("http://127.0.0.1:99999")).toBeNull();
  });

  it("parses macOS scutil --proxy output preferring HTTPS over HTTP", () => {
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

    const disabledAndInvalid = `
<dictionary> {
  HTTPEnable : 0
  HTTPPort : 7897
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 99999
  HTTPSProxy : 127.0.0.1
}
`;
    expect(parseScutilProxyOutput(disabledAndInvalid)).toBeNull();
  });

  it("parses Electron session.resolveProxy PAC directive strings", () => {
    expect(parseElectronProxyString("PROXY 127.0.0.1:7897; DIRECT")).toBe("http://127.0.0.1:7897");
    expect(parseElectronProxyString("HTTPS proxy.local:8443; DIRECT")).toBe(
      "https://proxy.local:8443",
    );
    expect(parseElectronProxyString("DIRECT")).toBeNull();
    expect(parseElectronProxyString("SOCKS5 127.0.0.1:7897; PROXY 127.0.0.1:7898")).toBe(
      "http://127.0.0.1:7898",
    );
    expect(parseElectronProxyString("")).toBeNull();
  });

  it("merges NO_PROXY with loopback hosts without duplicates", () => {
    expect(mergeNoProxyList(undefined)).toBe("127.0.0.1,localhost,::1");
    expect(mergeNoProxyList("example.com, LOCALHOST, 127.0.0.1")).toBe(
      "example.com,LOCALHOST,127.0.0.1,::1",
    );
  });

  it("resolves proxy precedence and respects TALARIA_DISABLE_SYSTEM_PROXY and VITEST guard", () => {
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
        },
      }),
    ).toBe("http://127.0.0.1:9003");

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

  it("builds daemon proxy env with NODE_USE_ENV_PROXY=1 and safe NO_PROXY", () => {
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
      buildDaemonProxyEnv({}, null, { allowSystemDetect: false }),
    ).toEqual({});
  });

  it("builds ccxt proxy options with httpsProxy and ConnectProxyAgent without wsProxy", () => {
    const opts = buildCcxtProxyOptions("http://127.0.0.1:7897");
    expect(opts.httpsProxy).toBe("http://127.0.0.1:7897");
    expect(opts.agent).toBeInstanceOf(ConnectProxyAgent);
    expect("wsProxy" in opts).toBe(false);
    expect(buildCcxtProxyOptions(null)).toEqual({});
  });

  it("ConnectProxyAgent sends HTTP CONNECT with optional auth and propagates non-200 errors", async () => {
    const seenRequests: Array<{ url: string; auth?: string }> = [];
    let responseCode = 403;

    const proxyServer = http.createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    proxyServer.on("connect", (req, socket) => {
      seenRequests.push({
        url: req.url ?? "",
        auth: req.headers["proxy-authorization"],
      });
      socket.write(`HTTP/1.1 ${responseCode} Forbidden\r\n\r\n`);
      socket.destroy();
    });

    await new Promise<void>((resolve) => {
      proxyServer.listen(0, "127.0.0.1", () => resolve());
    });

    try {
      const addr = proxyServer.address() as AddressInfo;
      const proxyUrl = new URL(`http://127.0.0.1:${addr.port}`);
      proxyUrl.username = "alice";
      proxyUrl.password = "p123";
      const agent = new ConnectProxyAgent(proxyUrl.toString());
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
          auth: `Basic ${Buffer.from("alice:p123").toString("base64")}`,
        },
      ]);
      responseCode = 502;
    } finally {
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    }
  });
});
