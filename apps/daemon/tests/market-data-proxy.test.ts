import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readMarketDataProxy } from "../src/market-data-proxy.js";

describe("public market data proxy", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "talaria-market-proxy-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("keeps normal proxy detection when no dedicated port is configured", () => {
    expect(readMarketDataProxy(dir)).toBeUndefined();
  });

  it("uses a loopback HTTP proxy without changing the process proxy", () => {
    const previous = process.env.HTTPS_PROXY;
    writeFileSync(path.join(dir, "market-data-proxy.json"), '{"port":17987}');
    expect(readMarketDataProxy(dir)).toEqual({ proxyUrl: "http://127.0.0.1:17987" });
    expect(process.env.HTTPS_PROXY).toBe(previous);
  });

  it("separates REST and WebSockets when the REST port is configured", () => {
    writeFileSync(path.join(dir, "market-data-proxy.json"), '{"port":17987,"restPort":7897}');
    expect(readMarketDataProxy(dir)).toEqual({
      proxyUrl: "http://127.0.0.1:7897",
      wsProxyUrl: "http://127.0.0.1:17987",
      retryRestPoll: true,
      restTimeoutMs: 10_000,
      batchRestTimeoutMs: 15_000,
    });
  });

  it("rejects invalid REST ports instead of sending REST to the streaming proxy", () => {
    writeFileSync(path.join(dir, "market-data-proxy.json"), '{"port":17987,"restPort":0}');
    expect(() => readMarketDataProxy(dir)).toThrow(/restPort/);
  });

  it.each([0, 65536, 1.5, "80@remote", null])("rejects invalid port %j", (port) => {
    writeFileSync(path.join(dir, "market-data-proxy.json"), JSON.stringify({ port }));
    expect(() => readMarketDataProxy(dir)).toThrow(/port/);
  });
});
