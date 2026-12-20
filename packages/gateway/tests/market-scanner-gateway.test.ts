import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { assertDecimalStr, type DynamicCandidatePool, type ScannerConfig } from "@talaria/types";
import { FixtureMarketFeed, TalariaDataFoundation } from "@talaria/data-foundation";
import { DeterministicCore } from "@talaria/core";
import { GatewayServer } from "../src/http-server.js";
import { createMcpServer } from "../src/mcp-server.js";
import { PermissionGateway } from "../src/permission-gateway.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-scanner-gw-"));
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
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Market Scanner Gateway HTTP, WS, and MCP", () => {
  it("exposes /api/scanner*, broadcasts WS updates, supports MCP tools/resource, and records audits", async () => {
    const dir = makeTempDir();
    const feed = new FixtureMarketFeed({
      marketTickers: [
        {
          instrumentId: "BINANCE:BTC-USDT-PERP",
          venue: "binance",
          symbol: "BTC/USDT:USDT",
          contractType: "perpetual",
          lastPrice: assertDecimalStr("95000"),
          priceChangePct24h: assertDecimalStr("3.2"),
          quoteVolume24h: assertDecimalStr("1500000000"),
          tsEvent: 1_700_000_000_000,
          tsAvailable: 1_700_000_000_000,
        },
        {
          instrumentId: "OKX:SOL-USDT-PERP",
          venue: "okx",
          symbol: "SOL/USDT:USDT",
          contractType: "perpetual",
          lastPrice: assertDecimalStr("210"),
          priceChangePct24h: assertDecimalStr("9.5"),
          quoteVolume24h: assertDecimalStr("220000000"),
          fundingRate: assertDecimalStr("0.0008"),
          tsEvent: 1_700_000_000_000,
          tsAvailable: 1_700_000_000_000,
        },
      ],
    });
    const df = new TalariaDataFoundation({ dataDir: dir, feed });
    cleanups.push(() => df.close());
    const core = new DeterministicCore({
      dataFoundation: df,
      dbPath: path.join(dir, "core_state.sqlite"),
      includeClassicIndicators: false,
      enableMarketScanner: true,
      now: () => 1_700_000_000_000,
    });
    await core.initialize();
    cleanups.push(() => core.close());

    const gateway = new PermissionGateway({
      dataFoundation: df,
      core,
      dbPath: path.join(dir, "gateway.sqlite"),
      now: () => 1_700_000_000_000,
    });
    cleanups.push(() => gateway.dispose());

    const server = new GatewayServer({ gateway, dataDir: dir, port: 0, mode: "demo" });
    const desc = await server.start();
    cleanups.push(() => server.stop());

    // Wait for initial ticker load
    await new Promise((r) => setTimeout(r, 30));

    const ws = new WebSocket(`${desc.wsUrl}?token=${encodeURIComponent(desc.tokens.HUMAN)}`);
    cleanups.push(() => ws.close());
    const wsEvents: Array<{ type: string }> = [];
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    ws.on("message", (raw) => {
      wsEvents.push(JSON.parse(String(raw)) as { type: string });
    });

    const headers = {
      authorization: `Bearer ${desc.tokens.HUMAN}`,
      "content-type": "application/json",
    };

    const getRes = await fetch(`${desc.baseUrl}/api/scanner`, { headers });
    expect(getRes.status).toBe(200);
    const initial = (await getRes.json()) as { config: ScannerConfig; pool: DynamicCandidatePool };
    expect(initial.pool.entries.length).toBeGreaterThanOrEqual(1);

    const tickersRes = await fetch(`${desc.baseUrl}/api/scanner/tickers?venue=okx&limit=1`, {
      headers,
    });
    expect(tickersRes.status).toBe(200);
    const okxTickers = (await tickersRes.json()) as Array<{ instrumentId: string }>;
    expect(okxTickers).toEqual([expect.objectContaining({ instrumentId: "OKX:SOL-USDT-PERP" })]);

    const patchRes = await fetch(`${desc.baseUrl}/api/scanner/config`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ maxPoolSize: 1, topVolumeCount: 1, anomalyCount: 0 }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { config: ScannerConfig; pool: DynamicCandidatePool };
    expect(patched.config.maxPoolSize).toBe(1);
    expect(patched.pool.entries).toHaveLength(1);

    const refreshRes = await fetch(`${desc.baseUrl}/api/scanner/refresh`, {
      method: "POST",
      headers,
    });
    expect(refreshRes.status).toBe(200);

    await new Promise((r) => setTimeout(r, 30));
    expect(wsEvents.some((e) => e.type === "scanner.config_updated")).toBe(true);
    expect(wsEvents.some((e) => e.type === "scanner.pool_updated")).toBe(true);

    // MCP tools + resource check
    const mcpServer = createMcpServer(gateway, {
      actorId: "mcp-test-agent",
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);
    const client = new Client({ name: "scanner-test", version: "1.0.0" });
    await client.connect(clientTransport);
    cleanups.push(async () => {
      await client.close();
      await mcpServer.close();
    });

    const scanToolRes = await client.callTool({ name: "get_market_scanner", arguments: {} });
    expect(scanToolRes.isError).toBeFalsy();
    const scanText = (scanToolRes.content as Array<{ text: string }>)[0]!.text;
    expect(JSON.parse(scanText).config.maxPoolSize).toBe(1);

    const cfgToolRes = await client.callTool({
      name: "update_scanner_config",
      arguments: { maxPoolSize: 2, anomalyCount: 1 },
    });
    expect(cfgToolRes.isError).toBeFalsy();

    const tickersToolRes = await client.callTool({
      name: "get_market_tickers",
      arguments: { venue: "binance" },
    });
    expect(tickersToolRes.isError).toBeFalsy();
    const tickersJson = JSON.parse((tickersToolRes.content as Array<{ text: string }>)[0]!.text);
    expect(tickersJson).toHaveLength(1);

    const resourceRes = await client.readResource({ uri: "talaria://scanner/pool" });
    expect(resourceRes.contents).toHaveLength(1);
    const resourcePayload = JSON.parse((resourceRes.contents[0] as { text: string }).text);
    expect(resourcePayload.config.maxPoolSize).toBe(2);

    const audits = await gateway.listAuditRecords(
      { principal: "HUMAN", actorId: "human-test" },
      { limit: 20 },
    );
    expect(audits.some((a) => a.resource === "scanner:config" && a.decision === "ALLOW")).toBe(true);
    expect(audits.some((a) => a.resource === "scanner:refresh" && a.decision === "ALLOW")).toBe(true);
  });
});
