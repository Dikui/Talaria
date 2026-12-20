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
    const df = new TalariaDataFoundation({
      dataDir: dir,
      feed,
      now: () => 1_700_000_000_000,
    });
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

  it("enforces catalog.write on watchlist auto-registration, leaves zero side effects on invalid members, rejects fallback ticks, and preserves concurrent patchWatchlist edits", async () => {
    const dir = makeTempDir();
    const feed = new FixtureMarketFeed({
      marketTickers: [
        {
          instrumentId: "BINANCE:DOGE-USDC-PERP",
          venue: "binance",
          symbol: "DOGE/USDC:USDC",
          contractType: "perpetual",
          lastPrice: assertDecimalStr("0.42"),
          priceChangePct24h: assertDecimalStr("12"),
          quoteVolume24h: assertDecimalStr("80000000"),
          tsEvent: 1_700_000_000_000,
          tsAvailable: 1_700_000_000_000,
        },
        {
          instrumentId: "OKX:GHOST-USDT-PERP",
          venue: "okx",
          symbol: "GHOST/USDT:USDT",
          contractType: "perpetual",
          lastPrice: assertDecimalStr("1.5"),
          priceChangePct24h: assertDecimalStr("9"),
          quoteVolume24h: assertDecimalStr("20000000"),
          tsEvent: 1_700_000_000_000,
          tsAvailable: 1_700_000_000_000,
        },
      ],
    });
    const origDiscover = feed.discoverInstruments?.bind(feed);
    feed.discoverInstruments = async (venue) => {
      if (venue === "binance") {
        return [
          {
            instrumentId: "BINANCE:DOGE-USDC-PERP",
            venue: "binance",
            symbol: "DOGE/USDC:USDC",
            baseAsset: "DOGE",
            quoteAsset: "USDC",
            contractType: "perpetual",
            priceTick: assertDecimalStr("0.00001"),
            qtyStep: assertDecimalStr("1"),
            priceScale: 5,
            qtyScale: 0,
            active: true,
          },
        ];
      }
      return origDiscover ? origDiscover(venue) : [];
    };

    const df = new TalariaDataFoundation({
      dataDir: dir,
      feed,
      now: () => 1_700_000_000_000,
    });
    cleanups.push(() => df.close());
    const core = new DeterministicCore({
      dataFoundation: df,
      dbPath: path.join(dir, "core_state.sqlite"),
      includeClassicIndicators: false,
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

    const ac = new AbortController();
    const iter = df.subscribeMarketTickers(["binance", "okx"], ac.signal)[Symbol.asyncIterator]();
    await iter.next();
    cleanups.push(() => ac.abort());

    const humanCtx = { principal: "HUMAN" as const, actorId: "human-1" };
    const agentCtx = { principal: "EXTERNAL_AGENT" as const, actorId: "agent-1" };

    // Missing metadata (GHOST) must NOT register guessed fallback tick/step
    await expect(
      gateway.upsertWatchlist(humanCtx, {
        watchlistId: "wl-bad",
        name: "Bad",
        instrumentIds: ["BINANCE:DOGE-USDC-PERP", "OKX:GHOST-USDT-PERP"],
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(df.instruments.get("BINANCE:DOGE-USDC-PERP")).toBeNull();
    expect(df.instruments.get("OKX:GHOST-USDT-PERP")).toBeNull();

    // EXTERNAL_AGENT lacks catalog.write -> 403 when watchlist requires registering DOGE-USDC
    await expect(
      gateway.upsertWatchlist(agentCtx, {
        watchlistId: "wl-ai-unreg",
        name: "AI Unreg",
        instrumentIds: ["BINANCE:DOGE-USDC-PERP"],
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(df.instruments.get("BINANCE:DOGE-USDC-PERP")).toBeNull();

    // HUMAN succeeds (authorized for catalog.write) and records real USDC tick/step
    const created = await gateway.upsertWatchlist(humanCtx, {
      watchlistId: "wl-ok",
      name: "OK",
      instrumentIds: ["BINANCE:BTC-USDT-PERP"],
    });
    expect(created.instrumentIds).toEqual(["BINANCE:BTC-USDT-PERP"]);

    // Concurrent patchWatchlist: force first patch to suspend during discovery while second commits ETH-USDT
    let slowStartedResolve!: () => void;
    const slowStarted = new Promise<void>((r) => {
      slowStartedResolve = r;
    });
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((r) => {
      releaseSlow = r;
    });
    const origDfDiscover = df.discoverVenueInstruments.bind(df);
    df.discoverVenueInstruments = async (venue, opts) => {
      if (venue === "binance") {
        slowStartedResolve();
        await slowGate;
      }
      return origDfDiscover(venue, opts);
    };

    const patchSlow = gateway.patchWatchlist(humanCtx, "wl-ok", {
      addInstrumentIds: ["BINANCE:DOGE-USDC-PERP"],
    });
    await slowStarted;
    await gateway.patchWatchlist(humanCtx, "wl-ok", {
      addInstrumentIds: ["BINANCE:ETH-USDT-PERP"],
    });
    releaseSlow();
    const merged = await patchSlow;
    expect(merged.instrumentIds).toContain("BINANCE:ETH-USDT-PERP");
    expect(merged.instrumentIds).toContain("BINANCE:DOGE-USDC-PERP");
    expect(df.instruments.get("BINANCE:DOGE-USDC-PERP")?.priceTick).toBe("0.00001");

    // Deactivated watchlist cannot be patched OR revived via POST upsertWatchlist
    await gateway.deactivateWatchlist(humanCtx, "wl-ok");
    await expect(
      gateway.patchWatchlist(humanCtx, "wl-ok", { addInstrumentIds: ["BINANCE:BTC-USDT-PERP"] }),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      gateway.upsertWatchlist(humanCtx, {
        watchlistId: "wl-ok",
        name: "Revive Attempt",
        instrumentIds: ["BINANCE:BTC-USDT-PERP"],
      }),
    ).rejects.toMatchObject({ statusCode: 409 });

    // Slow PATCH where watchlist is deactivated during discovery leaves ZERO catalog writes
    await gateway.upsertWatchlist(humanCtx, {
      watchlistId: "wl-slow-deact",
      name: "Slow Deact",
      instrumentIds: ["BINANCE:BTC-USDT-PERP"],
    });
    const prevDiscover = df.discoverVenueInstruments.bind(df);
    let patchStarted!: () => void;
    const patchStartedP = new Promise<void>((r) => {
      patchStarted = r;
    });
    let releasePatch!: () => void;
    const patchGate = new Promise<void>((r) => {
      releasePatch = r;
    });
    df.discoverVenueInstruments = async (venue, opts) => {
      if (venue === "binance") {
        patchStarted();
        await patchGate;
        return [
          {
            instrumentId: "BINANCE:PEPE-USDC-PERP",
            venue: "binance",
            symbol: "PEPE/USDC:USDC",
            baseAsset: "PEPE",
            quoteAsset: "USDC",
            contractType: "perpetual",
            priceTick: assertDecimalStr("0.000001"),
            qtyStep: assertDecimalStr("1"),
            priceScale: 6,
            qtyScale: 0,
            active: true,
          },
        ];
      }
      return prevDiscover(venue, opts);
    };
    const origGetTickers = df.getLatestMarketTickers.bind(df);
    df.getLatestMarketTickers = (v) => [
      ...origGetTickers(v),
      {
        instrumentId: "BINANCE:PEPE-USDC-PERP",
        venue: "binance",
        symbol: "PEPE/USDC:USDC",
        contractType: "perpetual",
        lastPrice: assertDecimalStr("0.00002"),
        priceChangePct24h: assertDecimalStr("15"),
        quoteVolume24h: assertDecimalStr("50000000"),
        tsEvent: 1_700_000_000_000,
        tsAvailable: 1_700_000_000_000,
      },
    ];
    const slowPatchP = gateway.patchWatchlist(humanCtx, "wl-slow-deact", {
      addInstrumentIds: ["BINANCE:PEPE-USDC-PERP"],
    });
    await patchStartedP;
    await gateway.deactivateWatchlist(humanCtx, "wl-slow-deact");
    releasePatch();
    await expect(slowPatchP).rejects.toMatchObject({ statusCode: 409 });
    expect(df.instruments.get("BINANCE:PEPE-USDC-PERP")).toBeNull();

    // C6/7: Same unknown symbol in both addInstrumentIds and removeInstrumentIds must NOT register in catalog
    await gateway.upsertWatchlist(humanCtx, {
      watchlistId: "wl-add-rm",
      name: "Add Remove Same",
      instrumentIds: ["BINANCE:BTC-USDT-PERP"],
    });
    df.discoverVenueInstruments = async (venue, opts) => {
      if (venue === "binance") {
        return [
          {
            instrumentId: "BINANCE:WIF-USDC-PERP",
            venue: "binance",
            symbol: "WIF/USDC:USDC",
            baseAsset: "WIF",
            quoteAsset: "USDC",
            contractType: "perpetual",
            priceTick: assertDecimalStr("0.0001"),
            qtyStep: assertDecimalStr("1"),
            priceScale: 4,
            qtyScale: 0,
            active: true,
          },
        ];
      }
      return prevDiscover(venue, opts);
    };
    const addRmResult = await gateway.patchWatchlist(humanCtx, "wl-add-rm", {
      addInstrumentIds: ["BINANCE:WIF-USDC-PERP"],
      removeInstrumentIds: ["BINANCE:WIF-USDC-PERP"],
    });
    expect(addRmResult.instrumentIds).toEqual(["BINANCE:BTC-USDT-PERP"]);
    expect(df.instruments.get("BINANCE:WIF-USDC-PERP")).toBeNull();

    // C1: Forged/stale client updatedTs on upsertWatchlistAlertRule is ignored and bumped monotonically
    const r1 = await gateway.upsertWatchlistAlertRule(humanCtx, {
      watchlistAlertId: "walert-mono",
      name: "Mono Rule",
      target: { kind: "watchlist", watchlistId: "wl-add-rm" },
      timeframe: "1m",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("100") },
      updatedTs: 5_000,
    });
    const r2 = await gateway.upsertWatchlistAlertRule(humanCtx, {
      watchlistAlertId: "walert-mono",
      name: "Mono Rule",
      target: { kind: "watchlist", watchlistId: "wl-add-rm" },
      timeframe: "1m",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("200") },
      updatedTs: 1,
    });
    expect(r2.updatedTs).toBeGreaterThan(r1.updatedTs);

    // C12/13: Two same-ms patchWatchlist calls and deactivateWatchlist bump updatedTs monotonically
    const p1 = await gateway.patchWatchlist(humanCtx, "wl-add-rm", { name: "Same-ms 1" });
    const p2 = await gateway.patchWatchlist(humanCtx, "wl-add-rm", { name: "Same-ms 2" });
    expect(p2.updatedTs).toBeGreaterThan(p1.updatedTs);
    const deact = await gateway.deactivateWatchlist(humanCtx, "wl-add-rm");
    expect(deact.updatedTs).toBeGreaterThan(p2.updatedTs);
  });
});
