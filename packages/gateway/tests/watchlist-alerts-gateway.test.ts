import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type WatchlistAlertBatchEvent,
  type WatchlistAlertRule,
} from "@talaria/types";
import { FixtureMarketFeed, TalariaDataFoundation } from "@talaria/data-foundation";
import { DeterministicCore } from "@talaria/core";
import { GatewayServer } from "../src/http-server.js";
import { createMcpServer } from "../src/mcp-server.js";
import { PermissionGateway } from "../src/permission-gateway.js";
import { WakeupHub } from "../src/wakeup-hub.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-walert-gw-"));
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

describe("Watchlist Alerts Gateway, WakeupHub, NotificationHub, and MCP", () => {
  it("handles HTTP CRUD, 3-source isolation, batch wakeup focus preservation, notifications, and MCP tools/resource", async () => {
    const dir = makeTempDir();
    const webhookBodies: Array<{ title?: string; message?: string; eventType?: string }> = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      if (init?.body) {
        webhookBodies.push(
          JSON.parse(String(init.body)) as { title?: string; message?: string; eventType?: string },
        );
      }
      return new Response("ok", { status: 200 });
    };

    const feed = new FixtureMarketFeed({});
    const df = new TalariaDataFoundation({ dataDir: dir, feed });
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
      webhookFetch: mockFetch,
    });
    cleanups.push(() => gateway.dispose());

    const humanCtx = { principal: "HUMAN" as const, actorId: "human-1" };
    await gateway.createNotificationReceiver(humanCtx, {
      name: "Trading Hook",
      enabled: true,
      format: "generic",
      targetUrl: "https://example.com/hook",
      domains: ["trading_alerts"],
    });

    const server = new GatewayServer({ gateway, dataDir: dir, port: 0, mode: "demo" });
    const desc = await server.start();
    cleanups.push(() => server.stop());

    const humanHeaders = {
      authorization: `Bearer ${desc.tokens.HUMAN}`,
      "content-type": "application/json",
    };
    const aiHeaders = {
      authorization: `Bearer ${desc.tokens.EXTERNAL_AGENT}`,
      "content-type": "application/json",
    };

    // Create a HUMAN watchlist
    const wlRes = await fetch(`${desc.baseUrl}/api/watchlists`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({
        watchlistId: "wl-main",
        name: "Main",
        instrumentIds: ["BINANCE:BTC-USDT-PERP", "BINANCE:ETH-USDT-PERP"],
      }),
    });
    expect(wlRes.status).toBe(201);

    // Create HUMAN WatchlistAlertRule via HTTP
    const createRes = await fetch(`${desc.baseUrl}/api/watchlist-alerts`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({
        watchlistAlertId: "walert-human-1",
        name: "Human Breakout",
        target: { kind: "watchlist", watchlistId: "wl-main" },
        timeframe: "1m",
        condition: { kind: "price_cross_above", threshold: "95000" },
        batchWindowMs: 0,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as WatchlistAlertRule;
    expect(created.source).toBe("HUMAN");
    expect(created.perInstrumentCooldownMs).toBe(900_000);

    // Cross-source AI mutation forbidden
    const aiMutateRes = await fetch(`${desc.baseUrl}/api/watchlist-alerts/walert-human-1/pause`, {
      method: "POST",
      headers: aiHeaders,
    });
    expect(aiMutateRes.status).toBe(403);

    // Active HUMAN wakeup focus must be preserved when batch fires
    await gateway.triggerWakeup(humanCtx, {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      analysisMode: "LIVE",
      anchor: {
        kind: "single_bar",
        startTs: 1_700_000_000_000,
        endTs: 1_700_000_000_000,
        label: "Manual check",
      },
    });
    const beforeFocus = await gateway.getActiveWakeupFocus(humanCtx, { markRead: false });
    expect(beforeFocus.activeWakeup?.source).toBe("HUMAN");

    // Emit a multi-hit WatchlistAlertBatchEvent into core store/stream via direct trigger path
    const batch: WatchlistAlertBatchEvent = {
      batchId: "wbatch-test-multi",
      watchlistAlertId: "walert-human-1",
      watchlistAlertName: "Human Breakout",
      target: { kind: "watchlist", watchlistId: "wl-main" },
      timeframe: "1m",
      source: "HUMAN",
      windowStartedTs: 1_700_000_000_000,
      windowEndedTs: 1_700_000_010_000,
      suppressedCount: 2,
      summaryMessage: "Human Breakout matched 2 instruments (BINANCE:BTC-USDT-PERP, BINANCE:ETH-USDT-PERP) (2 suppressed)",
      hits: [
        {
          triggerId: "wtrig-1",
          instrumentId: "BINANCE:BTC-USDT-PERP",
          snapshotId: "snap-btc-1",
          triggerPrice: assertDecimalStr("95100"),
          tsTriggered: 1_700_000_001_000,
          message: "Price crossed above 95000",
        },
        {
          triggerId: "wtrig-2",
          instrumentId: "BINANCE:ETH-USDT-PERP",
          snapshotId: "snap-eth-1",
          triggerPrice: assertDecimalStr("3600"),
          tsTriggered: 1_700_000_003_000,
          message: "Price crossed above 95000",
        },
      ],
    };
    const coreInternal = core as unknown as {
      handleWatchlistAlertBatchFlushed: (b: WatchlistAlertBatchEvent) => void;
    };
    coreInternal.handleWatchlistAlertBatchFlushed(batch);

    await new Promise((r) => setTimeout(r, 30));

    // Focus stays on HUMAN wakeup
    const afterFocus = await gateway.getActiveWakeupFocus(humanCtx, { markRead: false });
    expect(afterFocus.activeWakeup?.wakeupId).toBe(beforeFocus.activeWakeup?.wakeupId);

    // Batch WakeupEvent persisted with all batchHits & distinct snapshotIds
    const wakeups = await gateway.listWakeupEvents(humanCtx, { limit: 10 });
    const batchWakeup = wakeups.find((w) => w.batchId === "wbatch-test-multi");
    expect(batchWakeup).toBeDefined();
    expect(batchWakeup?.watchlistAlertId).toBe("walert-human-1");
    expect(batchWakeup?.suppressedCount).toBe(2);
    expect(batchWakeup?.batchHits).toHaveLength(2);
    expect(batchWakeup?.batchHits?.map((h) => h.snapshotId)).toEqual(["snap-btc-1", "snap-eth-1"]);

    // NotificationHub delivered under trading_alerts (single batch notification)
    const batchHooks = webhookBodies.filter((b) => b.eventType === "watchlist_alert.triggered");
    expect(batchHooks).toHaveLength(1);
    expect(batchHooks[0]!.title).toContain("2 symbols");

    // Batch history API works
    const batchesRes = await fetch(`${desc.baseUrl}/api/watchlist-alerts/batches?limit=10`, {
      headers: humanHeaders,
    });
    expect(batchesRes.status).toBe(200);
    const batchesJson = (await batchesRes.json()) as WatchlistAlertBatchEvent[];
    expect(batchesJson).toHaveLength(1);
    expect(batchesJson[0]!.batchId).toBe("wbatch-test-multi");

    // Pause, resume, soft-deactivate, and conflict on re-modify
    expect(
      (
        await fetch(`${desc.baseUrl}/api/watchlist-alerts/walert-human-1/pause`, {
          method: "POST",
          headers: humanHeaders,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${desc.baseUrl}/api/watchlist-alerts/walert-human-1/resume`, {
          method: "POST",
          headers: humanHeaders,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${desc.baseUrl}/api/watchlist-alerts/walert-human-1`, {
          method: "DELETE",
          headers: humanHeaders,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${desc.baseUrl}/api/watchlist-alerts/walert-human-1`, {
          method: "PATCH",
          headers: humanHeaders,
          body: JSON.stringify({ name: "Cannot edit" }),
        })
      ).status,
    ).toBe(409);

    // MCP tools + resource end-to-end
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpServer = createMcpServer(gateway, { actorId: "agent-test" });
    const mcpClient = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);
    cleanups.push(async () => {
      await mcpClient.close();
      await mcpServer.close();
    });

    const upsertOut = await mcpClient.callTool({
      name: "upsert_watchlist_alert",
      arguments: {
        watchlistAlertId: "walert-ai-1",
        name: "AI Pool Watch",
        target: { kind: "dynamic_candidate_pool" },
        timeframe: "15m",
        condition: { kind: "price_cross_above", threshold: "100" },
      },
    });
    expect(upsertOut.isError).toBeFalsy();

    const listOut = await mcpClient.callTool({
      name: "list_watchlist_alerts",
      arguments: { targetKind: "dynamic_candidate_pool" },
    });
    const listText = (listOut.content as Array<{ text: string }>)[0]!.text;
    expect(listText).toContain("walert-ai-1");

    const controlOut = await mcpClient.callTool({
      name: "control_watchlist_alert",
      arguments: { watchlistAlertId: "walert-ai-1", action: "pause" },
    });
    expect(controlOut.isError).toBeFalsy();

    const forbiddenOut = await mcpClient.callTool({
      name: "control_watchlist_alert",
      arguments: { watchlistAlertId: "walert-human-1", action: "pause" },
    });
    expect(forbiddenOut.isError).toBe(true);

    const resource = await mcpClient.readResource({ uri: "talaria://watchlist-alerts" });
    const resourcePayload = JSON.parse(
      (resource.contents[0] as { text: string }).text,
    ) as { rules: WatchlistAlertRule[]; batches: WatchlistAlertBatchEvent[] };
    expect(resourcePayload.rules.some((r) => r.watchlistAlertId === "walert-ai-1")).toBe(true);
    expect(resourcePayload.batches).toHaveLength(1);
  });

  it("migrates legacy wakeup_events tables without batch columns cleanly", () => {
    const db = new DatabaseSync(":memory:");
    cleanups.push(() => db.close());
    db.exec(`
      CREATE TABLE wakeup_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        wakeup_id TEXT NOT NULL UNIQUE,
        source TEXT NOT NULL CHECK (source IN ('HUMAN', 'SCRIPT')),
        instrument_id TEXT NOT NULL,
        timeframe TEXT NOT NULL,
        snapshot_id TEXT NOT NULL,
        cutoff_ts INTEGER NOT NULL,
        analysis_mode TEXT NOT NULL CHECK (analysis_mode IN ('LIVE', 'BACKTEST')),
        anchor_json TEXT NOT NULL,
        note TEXT,
        status TEXT NOT NULL CHECK (status IN ('WAITING_AGENT', 'READ_BY_AGENT', 'COMPLETED')),
        alert_id TEXT,
        trigger_id TEXT,
        created_ts INTEGER NOT NULL,
        updated_ts INTEGER NOT NULL,
        read_ts INTEGER,
        completed_ts INTEGER,
        read_by TEXT,
        completed_by TEXT,
        result_summary TEXT
      );
      INSERT INTO wakeup_events (
        wakeup_id, source, instrument_id, timeframe, snapshot_id,
        cutoff_ts, analysis_mode, anchor_json, status, created_ts, updated_ts
      ) VALUES (
        'wk-legacy-1', 'HUMAN', 'BINANCE:BTC-USDT-PERP', '1m', 'snap-legacy',
        1700000000000, 'LIVE',
        '{"kind":"single_bar","startTs":1700000000000,"endTs":1700000000000,"label":"Legacy"}',
        'WAITING_AGENT', 1700000000000, 1700000000000
      );
    `);

    const hub = new WakeupHub({ db, now: () => 1_700_000_000_000 });
    const legacy = hub.getWakeup("wk-legacy-1");
    expect(legacy?.wakeupId).toBe("wk-legacy-1");
    expect(legacy?.batchHits).toBeUndefined();
    expect(legacy?.watchlistAlertId).toBeUndefined();
  });
});
