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
import { ColdStore, FixtureMarketFeed, TalariaDataFoundation, ViewingCacheStore } from "@talaria/data-foundation";
import { DeterministicCore, PluginRegistry } from "@talaria/core";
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
    df.registerInstrument({
      instrumentId: "OKX:SOL-USDT-PERP",
      venue: "okx",
      symbol: "SOL/USDT:USDT",
      baseAsset: "SOL",
      quoteAsset: "USDT",
      contractType: "perpetual",
      priceTick: assertDecimalStr("0.01"),
      qtyStep: assertDecimalStr("0.1"),
      priceScale: 2,
      qtyScale: 1,
      active: true,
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

    // Create a HUMAN watchlist with 3 perpetuals
    const wlRes = await fetch(`${desc.baseUrl}/api/watchlists`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({
        watchlistId: "wl-main",
        name: "Main",
        instrumentIds: [
          "BINANCE:BTC-USDT-PERP",
          "BINANCE:ETH-USDT-PERP",
          "OKX:SOL-USDT-PERP",
        ],
      }),
    });
    expect(wlRes.status).toBe(201);

    // Create HUMAN WatchlistAlertRule via HTTP (short 50ms batch window, cap=2 to test suppression)
    const createRes = await fetch(`${desc.baseUrl}/api/watchlist-alerts`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({
        watchlistAlertId: "walert-human-1",
        name: "Human Breakout",
        target: { kind: "watchlist", watchlistId: "wl-main" },
        timeframe: "1m",
        condition: { kind: "price_cross_above", threshold: "95000" },
        batchWindowMs: 50,
        maxTriggersPerWindow: 2,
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

    // Drive real public ticks through core -> aggregator timer -> store -> WakeupHub -> NotificationHub
    const makeBarTick = (inst: string, ts: number, o: string, h: string, l: string, c: string) => ({
      instrumentId: inst,
      timeframe: "1m" as const,
      tsEvent: ts,
      tsAvailable: ts + 60_000,
      isBarClosed: true,
      bar: {
        instrumentId: inst,
        timeframe: "1m" as const,
        tsEvent: ts,
        tsAvailable: ts + 60_000,
        open: assertDecimalStr(o),
        high: assertDecimalStr(h),
        low: assertDecimalStr(l),
        close: assertDecimalStr(c),
        volume: assertDecimalStr("1"),
        isClosed: true,
      },
    });
    const tPrev = 1_699_999_880_000;
    const tHit = 1_699_999_940_000;
    for (const inst of [
      "BINANCE:BTC-USDT-PERP",
      "BINANCE:ETH-USDT-PERP",
      "OKX:SOL-USDT-PERP",
    ]) {
      await core.processMarketTick(makeBarTick(inst, tPrev, "94000", "94500", "93900", "94500"));
    }
    await core.processMarketTick(
      makeBarTick("BINANCE:BTC-USDT-PERP", tHit, "94500", "95200", "94500", "95100"),
    );
    await core.processMarketTick(
      makeBarTick("BINANCE:ETH-USDT-PERP", tHit + 10, "94500", "95300", "94500", "95200"),
    );
    await core.processMarketTick(
      makeBarTick("OKX:SOL-USDT-PERP", tHit + 20, "94500", "95400", "94500", "95300"),
    );

    await new Promise((r) => setTimeout(r, 120));

    // Focus stays on HUMAN wakeup
    const afterFocus = await gateway.getActiveWakeupFocus(humanCtx, { markRead: false });
    expect(afterFocus.activeWakeup?.wakeupId).toBe(beforeFocus.activeWakeup?.wakeupId);

    // Batch WakeupEvent persisted with all batchHits & distinct snapshotIds
    const wakeups = await gateway.listWakeupEvents(humanCtx, { limit: 10 });
    const batchWakeup = wakeups.find((w) => w.watchlistAlertId === "walert-human-1");
    expect(batchWakeup).toBeDefined();
    expect(batchWakeup?.suppressedCount).toBe(1);
    expect(batchWakeup?.batchHits).toHaveLength(2);
    expect(new Set(batchWakeup?.batchHits?.map((h) => h.snapshotId)).size).toBe(2);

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
    expect(batchesJson[0]!.batchId).toBe(batchWakeup?.batchId);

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

  it("isolates archived warmup strictly to Viewing Cache and never runs REST backfill on pure-price rules", async () => {
    const dir = makeTempDir();
    const restCalls: Array<{ inst: string; tf: string }> = [];
    const nowTs = 1_700_000_000_000;
    const feed = new FixtureMarketFeed({ bars: [] });
    feed.fetchHistoricalBars = async (inst, tf) => {
      restCalls.push({ inst: inst.instrumentId, tf });
      const stepMs = tf === "5m" ? 300_000 : 60_000;
      const alignedEnd = nowTs - (nowTs % stepMs);
      return Array.from({ length: 250 }, (_, idx) => {
        const tsEvent = alignedEnd - (250 - idx) * stepMs;
        return {
          instrumentId: inst.instrumentId,
          timeframe: tf,
          tsEvent,
          tsAvailable: tsEvent + stepMs,
          open: assertDecimalStr("100"),
          high: assertDecimalStr("120"),
          low: assertDecimalStr("90"),
          close: assertDecimalStr(idx === 249 ? "115" : "95"),
          volume: assertDecimalStr("1"),
          isClosed: true,
        };
      });
    };

    const df = new TalariaDataFoundation({
      dataDir: dir,
      feed,
      autoBackfillOnEmpty: true,
      now: () => nowTs,
    });
    cleanups.push(() => df.close());
    await df.promoteToArchivedDataset("BINANCE:BTC-USDT-PERP", "manual_ingest");
    const hotBefore = df.getHotStats().hotBarCount;

    const core = new DeterministicCore({
      dataFoundation: df,
      dbPath: path.join(dir, "core_state.sqlite"),
      includeClassicIndicators: false,
      now: () => nowTs,
    });
    await core.initialize();
    cleanups.push(() => core.close());

    const batches: WatchlistAlertBatchEvent[] = [];
    core.eventStream.subscribe((e) => {
      if (e.type === "watchlist_alert.triggered") batches.push(e.batch);
    });

    await core.upsertWatchlist({
      watchlistId: "wl-real",
      name: "Real",
      source: "HUMAN",
      instrumentIds: ["BINANCE:BTC-USDT-PERP"],
      createdTs: nowTs,
      updatedTs: nowTs,
      active: true,
    });
    await core.upsertWatchlistAlertRule({
      watchlistAlertId: "walert-real-5m",
      name: "Real 5m Price",
      source: "HUMAN",
      target: { kind: "watchlist", watchlistId: "wl-real" },
      timeframe: "5m",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("110") },
      enabled: true,
      status: "active",
      perInstrumentCooldownMs: 900_000,
      batchWindowMs: 0,
      rateLimitWindowMs: 180_000,
      maxTriggersPerWindow: 30,
      createdTs: nowTs,
      updatedTs: nowTs,
    });

    // Pure-price watchlist rule + 1m warmup must NOT trigger live 5m alerts
    await df.warmupViewingHistory("BINANCE:BTC-USDT-PERP", "1m", 250);
    await new Promise((r) => setTimeout(r, 20));
    expect(batches).toHaveLength(0);
    expect(df.getHotStats().hotBarCount).toBe(hotBefore);
    expect(df.getViewingCacheStats().barCount).toBe(250);

    // Warmup of 5m bars on an archived instrument stays strictly in Viewing Cache
    const warmBars = await df.warmupViewingHistory("BINANCE:BTC-USDT-PERP", "5m", 250);
    expect(warmBars).toBe(250);
    expect(df.getHotStats().hotBarCount).toBe(hotBefore);
    const merged = await df.queryPit({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "5m",
      cutoffTs: nowTs,
      limitBars: 10,
      includeDerivatives: false,
      localOnly: true,
    });
    expect(merged.bars).toHaveLength(10);

    // Pure-price watchlist tick evaluation does NOT call REST history even with autoBackfillOnEmpty=true
    const evalTs = nowTs - (nowTs % 300_000);
    restCalls.length = 0;
    await core.processMarketTick({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "5m",
      tsEvent: evalTs,
      tsAvailable: evalTs + 300_000,
      isBarClosed: true,
      bar: {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "5m",
        tsEvent: evalTs,
        tsAvailable: evalTs + 300_000,
        open: assertDecimalStr("104"),
        high: assertDecimalStr("112"),
        low: assertDecimalStr("104"),
        close: assertDecimalStr("111"),
        volume: assertDecimalStr("2"),
        isClosed: true,
      },
    });
    expect(restCalls).toEqual([]);
  });

  it("keeps archived unpinned watchlist-only live subscribeRealtime writes strictly in Viewing Cache and skips pre-subscription gap/derivative backfill", async () => {
    const dir = makeTempDir();
    const nowTs = 1_700_000_000_000;
    const restBarCalls: Array<{ sinceTs?: number; untilTs?: number }> = [];
    const restDerivCalls: number[] = [];
    const feed = new FixtureMarketFeed({ bars: [] });
    feed.fetchHistoricalBars = async (_inst, _tf, opts) => {
      restBarCalls.push({ sinceTs: opts?.sinceTs, untilTs: opts?.untilTs });
      return [];
    };
    feed.fetchHistoricalDerivatives = async () => {
      restDerivCalls.push(Date.now());
      return [];
    };
    feed.streamBars = async function* (inst, tf) {
      yield {
        instrumentId: inst.instrumentId,
        timeframe: tf,
        tsEvent: nowTs,
        tsAvailable: nowTs + 60_000,
        isBarClosed: true,
        bar: {
          instrumentId: inst.instrumentId,
          timeframe: tf,
          tsEvent: nowTs,
          tsAvailable: nowTs + 60_000,
          open: assertDecimalStr("100"),
          high: assertDecimalStr("105"),
          low: assertDecimalStr("99"),
          close: assertDecimalStr("104"),
          volume: assertDecimalStr("3"),
          isClosed: true,
        },
      };
      await new Promise<void>(() => {});
    };

    // Seed an older bar in Viewing Cache so pre-subscription gap would otherwise look like a gap
    const seedStore = new ViewingCacheStore(dir);
    seedStore.appendBar({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: nowTs - 600_000,
      tsAvailable: nowTs - 540_000,
      open: assertDecimalStr("90"),
      high: assertDecimalStr("92"),
      low: assertDecimalStr("89"),
      close: assertDecimalStr("91"),
      volume: assertDecimalStr("1"),
      isClosed: true,
    });
    seedStore.recordBarCoverage("BINANCE:BTC-USDT-PERP", "1m", [
      { startTs: nowTs - 600_000, endTs: nowTs - 540_000 },
    ]);
    seedStore.close();

    const df = new TalariaDataFoundation({ dataDir: dir, feed, now: () => nowTs });
    cleanups.push(() => df.close());
    await df.promoteToArchivedDataset("BINANCE:BTC-USDT-PERP", "manual_ingest");
    const hotBefore = df.getHotStats().hotBarCount;

    const core = new DeterministicCore({
      dataFoundation: df,
      dbPath: path.join(dir, "core_state.sqlite"),
      includeClassicIndicators: false,
      now: () => nowTs,
    });
    await core.initialize();
    cleanups.push(() => core.close());

    await core.upsertWatchlist({
      watchlistId: "wl-live-tier",
      name: "Live Tier",
      source: "HUMAN",
      instrumentIds: ["BINANCE:BTC-USDT-PERP"],
      createdTs: nowTs,
      updatedTs: nowTs,
      active: true,
    });
    await core.upsertWatchlistAlertRule({
      watchlistAlertId: "walert-live-price",
      name: "Live 1m Price",
      source: "HUMAN",
      target: { kind: "watchlist", watchlistId: "wl-live-tier" },
      timeframe: "1m",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("200") },
      enabled: true,
      status: "active",
      perInstrumentCooldownMs: 900_000,
      batchWindowMs: 0,
      rateLimitWindowMs: 180_000,
      maxTriggersPerWindow: 30,
      createdTs: nowTs,
      updatedTs: nowTs,
    });

    await new Promise((r) => setTimeout(r, 60));
    expect(df.getHotStats().hotBarCount).toBe(hotBefore);
    expect(restBarCalls).toEqual([]);
    expect(restDerivCalls).toEqual([]);
    expect(df.listDownloadJobs()).toHaveLength(0);
  });

  it("immediately switches archived instrument bar and derivative writes from hot to viewing on unpin downgrade", async () => {
    const dir = makeTempDir();
    const nowTs = 1_700_000_000_000;
    let pushBar!: (barTs: number, close: string) => void;
    let pushDeriv!: (ts: number, value: string) => void;

    const feed = new FixtureMarketFeed({ bars: [] });
    feed.fetchHistoricalBars = async () => [];
    feed.fetchHistoricalDerivatives = async () => [];
    feed.streamBars = async function* (inst, tf, signal) {
      const queue: Array<{ ts: number; close: string }> = [];
      let wake: (() => void) | null = null;
      if (tf === "1m") {
        pushBar = (ts, close) => {
          queue.push({ ts, close });
          wake?.();
          wake = null;
        };
      }
      const onAbort = () => {
        wake?.();
        wake = null;
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        while (!signal?.aborted) {
          if (queue.length === 0) {
            await new Promise<void>((r) => {
              wake = r;
            });
            continue;
          }
          const item = queue.shift()!;
          yield {
            instrumentId: inst.instrumentId,
            timeframe: tf,
            tsEvent: item.ts,
            tsAvailable: item.ts + 60_000,
            isBarClosed: true,
            bar: {
              instrumentId: inst.instrumentId,
              timeframe: tf,
              tsEvent: item.ts,
              tsAvailable: item.ts + 60_000,
              open: assertDecimalStr(item.close),
              high: assertDecimalStr(item.close),
              low: assertDecimalStr(item.close),
              close: assertDecimalStr(item.close),
              volume: assertDecimalStr("2"),
              isClosed: true,
            },
          };
        }
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    };
    feed.streamDerivatives = async function* (inst, _kinds, signal) {
      const queue: Array<{ ts: number; value: string }> = [];
      let wake: (() => void) | null = null;
      pushDeriv = (ts, value) => {
        queue.push({ ts, value });
        wake?.();
        wake = null;
      };
      const onAbort = () => {
        wake?.();
        wake = null;
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        while (!signal?.aborted) {
          if (queue.length === 0) {
            await new Promise<void>((r) => {
              wake = r;
            });
            continue;
          }
          const item = queue.shift()!;
          yield {
            instrumentId: inst.instrumentId,
            kind: "mark_price",
            granularity: "1m",
            tsEvent: item.ts,
            tsAvailable: item.ts,
            value: assertDecimalStr(item.value),
          };
        }
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    };

    const df = new TalariaDataFoundation({ dataDir: dir, feed, now: () => nowTs });
    cleanups.push(() => df.close());
    await df.promoteToArchivedDataset("BINANCE:BTC-USDT-PERP", "manual_ingest");

    const registry = new PluginRegistry();
    registry.registerPlugin({
      manifest: {
        id: "signal.deriv-probe",
        version: "1.0.0",
        kind: "signal",
        displayName: "Deriv Probe",
        paramsSchema: {},
        seriesSchema: {},
        dataRequirements: { derivativeKinds: ["mark_price"] },
      },
      compute: () => ({ series: {}, overlays: [], signals: [] }),
    });

    const core = new DeterministicCore({
      dataFoundation: df,
      registry,
      dbPath: path.join(dir, "core_state.sqlite"),
      includeClassicIndicators: false,
      now: () => nowTs,
    });
    await core.initialize();
    cleanups.push(() => core.close());

    await core.setPinnedCollectors(["BINANCE:BTC-USDT-PERP"]);
    await core.upsertWatchlist({
      watchlistId: "wl-deriv-down",
      name: "Deriv Downgrade",
      source: "HUMAN",
      instrumentIds: ["BINANCE:BTC-USDT-PERP"],
      createdTs: nowTs,
      updatedTs: nowTs,
      active: true,
    });
    await core.upsertWatchlistAlertRule({
      watchlistAlertId: "walert-deriv-down",
      name: "Deriv Signal",
      source: "HUMAN",
      target: { kind: "watchlist", watchlistId: "wl-deriv-down" },
      timeframe: "1m",
      condition: { kind: "plugin_signal", pluginId: "signal.deriv-probe", signalName: "deriv_hit" },
      enabled: true,
      status: "active",
      perInstrumentCooldownMs: 0,
      batchWindowMs: 0,
      rateLimitWindowMs: 180_000,
      maxTriggersPerWindow: 10,
      createdTs: nowTs,
      updatedTs: nowTs,
    });

    await new Promise((r) => setTimeout(r, 30));
    const hotBars0 = df.getHotStats().hotBarCount;
    const hotDerivs0 = df.getHotStats().hotDerivativeCount;
    pushBar(nowTs, "100");
    pushDeriv(nowTs, "100");
    await new Promise((r) => setTimeout(r, 40));
    expect(df.getHotStats().hotBarCount).toBe(hotBars0 + 1);
    expect(df.getHotStats().hotDerivativeCount).toBe(hotDerivs0 + 1);

    // Unpin so ONLY the watchlist rule owns the bar & derivative subscriptions
    const hotBarsAfterPin = df.getHotStats().hotBarCount;
    const hotDerivsAfterPin = df.getHotStats().hotDerivativeCount;
    const viewBarsBefore = df.getViewingCacheStats().barCount;
    await core.setPinnedCollectors([]);
    await new Promise((r) => setTimeout(r, 30));

    // Very first bar & derivative after downgrade must go strictly to Viewing Cache, never hot
    pushBar(nowTs + 60_000, "101");
    pushDeriv(nowTs + 60_000, "101");
    await new Promise((r) => setTimeout(r, 40));
    expect(df.getHotStats().hotBarCount).toBe(hotBarsAfterPin);
    expect(df.getHotStats().hotDerivativeCount).toBe(hotDerivsAfterPin);
    expect(df.getViewingCacheStats().barCount).toBeGreaterThan(viewBarsBefore);

    // S4-1a: Archived PIT query & snapshot MUST merge viewing-cache derivatives written post-downgrade
    const pitAfterDowngrade = await df.queryPit({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      cutoffTs: nowTs + 120_000,
      limitBars: 10,
      includeDerivatives: true,
      localOnly: true,
    });
    expect(
      pitAfterDowngrade.derivatives.some(
        (d) => d.kind === "mark_price" && d.value === "101",
      ),
    ).toBe(true);
    const snapAfterDowngrade = await df.freezeEvidenceSnapshot(
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: nowTs + 120_000,
        limitBars: 10,
        includeDerivatives: true,
        localOnly: true,
      },
      "ALERT_TRIGGER",
    );
    expect(snapAfterDowngrade.derivativeCount).toBeGreaterThanOrEqual(2);
  });

  it("dynamically upgrades auto derivative subscription writes to hot after archive promotion", async () => {
    const dir = makeTempDir();
    const nowTs = 1_700_000_000_000;
    let pushDeriv!: (ts: number, value: string) => void;
    const feed = new FixtureMarketFeed({ bars: [] });
    feed.streamDerivatives = async function* (inst, _kinds, signal) {
      const queue: Array<{ ts: number; value: string }> = [];
      let wake: (() => void) | null = null;
      pushDeriv = (ts, value) => {
        queue.push({ ts, value });
        wake?.();
        wake = null;
      };
      const onAbort = () => {
        wake?.();
        wake = null;
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        while (!signal?.aborted) {
          if (queue.length === 0) {
            await new Promise<void>((r) => {
              wake = r;
            });
            continue;
          }
          const item = queue.shift()!;
          yield {
            instrumentId: inst.instrumentId,
            kind: "mark_price",
            granularity: "1m",
            tsEvent: item.ts,
            tsAvailable: item.ts,
            value: assertDecimalStr(item.value),
          };
        }
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    };
    const df = new TalariaDataFoundation({ dataDir: dir, feed, now: () => nowTs });
    cleanups.push(() => df.close());
    const ac = new AbortController();
    cleanups.push(() => ac.abort());
    const iter = df.subscribeDerivatives("BINANCE:ETH-USDT-PERP", undefined, ac.signal)[
      Symbol.asyncIterator
    ]();
    const firstNext = iter.next();
    await new Promise((r) => setTimeout(r, 20));
    pushDeriv(nowTs, "2000");
    const firstStep = await firstNext;
    expect(firstStep.done).toBe(false);
    expect(firstStep.value?.value).toBe("2000");
    expect(df.getHotStats().hotDerivativeCount).toBe(0);

    await df.promoteToArchivedDataset("BINANCE:ETH-USDT-PERP", "manual_ingest");
    const hotAfterPromote = df.getHotStats().hotDerivativeCount;
    const secondNext = iter.next();
    pushDeriv(nowTs + 60_000, "2010");
    const secondStep = await secondNext;
    expect(secondStep.done).toBe(false);
    expect(secondStep.value?.value).toBe("2010");
    expect(df.getHotStats().hotDerivativeCount).toBe(hotAfterPromote + 1);
    const hotDb = new DatabaseSync(path.join(dir, "data_hot.sqlite"));
    try {
      const rows = hotDb
        .prepare("SELECT value FROM hot_derivatives WHERE instrument_id = ?")
        .all("BINANCE:ETH-USDT-PERP") as Array<{ value: string }>;
      expect(rows.some((r) => r.value === "2010")).toBe(true);
    } finally {
      hotDb.close();
    }
    await iter.return?.();
  });

  it("prevents a cancelled pump awaiting gap heal from broadcasting or creating bridge jobs on a resubscribed same-key channel", async () => {
    const dir = makeTempDir();
    const nowTs = 1_700_000_000_000;
    let releaseGap!: () => void;
    let gapStartedResolve!: () => void;
    const gapStarted = new Promise<void>((r) => {
      gapStartedResolve = r;
    });
    let streamCount = 0;
    const feed = new FixtureMarketFeed({ bars: [] });
    feed.fetchHistoricalBars = async () => {
      gapStartedResolve();
      await new Promise<void>((r) => {
        releaseGap = r;
      });
      return [];
    };
    feed.streamBars = async function* (inst, tf, signal) {
      streamCount += 1;
      if (streamCount === 1) {
        yield {
          instrumentId: inst.instrumentId,
          timeframe: tf,
          tsEvent: nowTs,
          tsAvailable: nowTs + 60_000,
          isBarClosed: true,
          bar: {
            instrumentId: inst.instrumentId,
            timeframe: tf,
            tsEvent: nowTs,
            tsAvailable: nowTs + 60_000,
            open: assertDecimalStr("100"),
            high: assertDecimalStr("101"),
            low: assertDecimalStr("99"),
            close: assertDecimalStr("100"),
            volume: assertDecimalStr("1"),
            isClosed: true,
          },
        };
        yield {
          instrumentId: inst.instrumentId,
          timeframe: tf,
          tsEvent: nowTs + 10 * 60_000,
          tsAvailable: nowTs + 11 * 60_000,
          isBarClosed: true,
          bar: {
            instrumentId: inst.instrumentId,
            timeframe: tf,
            tsEvent: nowTs + 10 * 60_000,
            tsAvailable: nowTs + 11 * 60_000,
            open: assertDecimalStr("102"),
            high: assertDecimalStr("103"),
            low: assertDecimalStr("101"),
            close: assertDecimalStr("102"),
            volume: assertDecimalStr("1"),
            isClosed: true,
          },
        };
      }
      await new Promise<void>((r) => {
        signal?.addEventListener("abort", () => r(), { once: true });
      });
    };

    const df = new TalariaDataFoundation({
      dataDir: dir,
      feed,
      maxGapBars: 2,
      now: () => nowTs + 11 * 60_000,
    });
    cleanups.push(() => df.close());
    await df.promoteToArchivedDataset("BINANCE:BTC-USDT-PERP", "manual_ingest");
    const hotBefore = df.getHotStats().hotBarCount;

    const ac1 = new AbortController();
    const iter1 = df.subscribeRealtime("BINANCE:BTC-USDT-PERP", "1m", {
      signal: ac1.signal,
    })[Symbol.asyncIterator]();
    await iter1.next(); // consumes bar 1
    void iter1.next(); // pump proceeds to bar 2 and blocks in gap heal
    await gapStarted;

    // Cancel old subscription and immediately resubscribe same key before gap heal resolves
    ac1.abort();
    await iter1.return?.();
    const ac2 = new AbortController();
    const receivedOnNew: unknown[] = [];
    const iter2 = df.subscribeRealtime("BINANCE:BTC-USDT-PERP", "1m", {
      signal: ac2.signal,
    })[Symbol.asyncIterator]();
    const readNew = (async () => {
      const step = await iter2.next();
      if (!step.done) receivedOnNew.push(step.value);
    })();

    releaseGap();
    await new Promise((r) => setTimeout(r, 60));
    expect(receivedOnNew).toHaveLength(0);
    expect(df.getHotStats().hotBarCount).toBe(hotBefore + 1); // only bar 1 before cancel
    expect(df.listDownloadJobs()).toHaveLength(0);
    ac2.abort();
    await iter2.return?.();
    await readNew;
  });

  it("holds batch window open for matching ticks buffered inside upstream DataFoundation queue behind a non-matching tick", async () => {
    const dir = makeTempDir();
    const nowTs = 1_700_000_000_000;
    const pushByInst = new Map<string, (tsEvent: number, close: string, availOffset: number) => void>();
    const feed = new FixtureMarketFeed({ bars: [] });
    feed.fetchHistoricalBars = async () => [];
    feed.streamBars = async function* (inst, tf, signal) {
      const queue: Array<{ tsEvent: number; close: string; availOffset: number }> = [];
      let wake: (() => void) | null = null;
      pushByInst.set(inst.instrumentId, (tsEvent, close, availOffset) => {
        queue.push({ tsEvent, close, availOffset });
        wake?.();
        wake = null;
      });
      const onAbort = () => {
        wake?.();
        wake = null;
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        while (!signal?.aborted) {
          if (queue.length === 0) {
            await new Promise<void>((r) => {
              wake = r;
            });
            continue;
          }
          const item = queue.shift()!;
          yield {
            instrumentId: inst.instrumentId,
            timeframe: tf,
            tsEvent: item.tsEvent,
            tsAvailable: item.tsEvent + item.availOffset,
            isBarClosed: true,
            bar: {
              instrumentId: inst.instrumentId,
              timeframe: tf,
              tsEvent: item.tsEvent,
              tsAvailable: item.tsEvent + item.availOffset,
              open: assertDecimalStr("98"),
              high: assertDecimalStr(item.close),
              low: assertDecimalStr("97"),
              close: assertDecimalStr(item.close),
              volume: assertDecimalStr("1"),
              isClosed: true,
            },
          };
        }
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    };

    const df = new TalariaDataFoundation({ dataDir: dir, feed, now: () => nowTs });
    cleanups.push(() => df.close());
    const origFreeze = df.freezeEvidenceSnapshot.bind(df);
    let slowFirst = true;
    df.freezeEvidenceSnapshot = async (opts, reason, fOpts) => {
      if (slowFirst) {
        slowFirst = false;
        await new Promise((r) => setTimeout(r, 78));
      }
      return origFreeze(opts, reason, fOpts);
    };

    const core = new DeterministicCore({
      dataFoundation: df,
      dbPath: path.join(dir, "core_state.sqlite"),
      includeClassicIndicators: false,
      now: () => nowTs,
    });
    await core.initialize();
    cleanups.push(() => core.close());
    const batches: WatchlistAlertBatchEvent[] = [];
    core.eventStream.subscribe((e) => {
      if (e.type === "watchlist_alert.triggered") batches.push(e.batch);
    });

    await core.upsertWatchlist({
      watchlistId: "wl-upstream-q",
      name: "Upstream Q",
      source: "HUMAN",
      instrumentIds: ["BINANCE:BTC-USDT-PERP", "BINANCE:ETH-USDT-PERP"],
      createdTs: nowTs,
      updatedTs: nowTs,
      active: true,
    });
    await core.upsertWatchlistAlertRule({
      watchlistAlertId: "walert-upstream-q",
      name: "Cross 100",
      source: "HUMAN",
      target: { kind: "watchlist", watchlistId: "wl-upstream-q" },
      timeframe: "1m",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("100") },
      enabled: true,
      status: "active",
      perInstrumentCooldownMs: 0,
      batchWindowMs: 50,
      rateLimitWindowMs: 180_000,
      maxTriggersPerWindow: 5,
      createdTs: nowTs,
      updatedTs: nowTs,
    });
    await new Promise((r) => setTimeout(r, 30));

    const pushBtc = pushByInst.get("BINANCE:BTC-USDT-PERP")!;
    const pushEth = pushByInst.get("BINANCE:ETH-USDT-PERP")!;
    pushBtc(nowTs - 60_000, "98", 60_000);
    pushEth(nowTs - 60_000, "98", 60_000);
    await new Promise((r) => setTimeout(r, 30));

    // A hits and blocks serial queue in 78ms freeze
    pushBtc(nowTs, "104", 60_000);
    await new Promise((r) => setTimeout(r, 10));
    // B emits a non-matching tick first, then a matching tick at +25ms that sits in DF's internal queue
    pushEth(nowTs, "99", 60_010);
    await new Promise((r) => setTimeout(r, 15));
    pushEth(nowTs + 60_000, "104", 25);

    await new Promise((r) => setTimeout(r, 180));
    expect(batches).toHaveLength(1);
    expect(batches[0]!.hits.map((h) => h.instrumentId).sort()).toEqual([
      "BINANCE:BTC-USDT-PERP",
      "BINANCE:ETH-USDT-PERP",
    ]);
  });

  it("aborts late hot writes, catchup emits, and bridge jobs when cancelled during watchdog catchup or hot dedup", async () => {
    // (a) Watchdog ensureRecentHistory cancelled mid-flight
    const dirA = makeTempDir();
    const nowA = Date.UTC(2026, 2, 1, 1, 0, 0);
    let releaseRestA!: () => void;
    let restStartedA!: () => void;
    const restStartedAP = new Promise<void>((r) => {
      restStartedA = r;
    });
    const feedA = new FixtureMarketFeed({ bars: [] });
    feedA.fetchHistoricalBars = async () => {
      restStartedA();
      await new Promise<void>((r) => {
        releaseRestA = r;
      });
      return [
        {
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1m",
          tsEvent: nowA - 60_000,
          tsAvailable: nowA,
          open: assertDecimalStr("100"),
          high: assertDecimalStr("101"),
          low: assertDecimalStr("99"),
          close: assertDecimalStr("100"),
          volume: assertDecimalStr("1"),
          isClosed: true,
        },
      ];
    };
    feedA.streamBars = async function* (_inst, _tf, signal) {
      await new Promise<void>((r) => {
        signal?.addEventListener("abort", () => r(), { once: true });
      });
    };
    const startRealA = Date.now();
    const dfA = new TalariaDataFoundation({
      dataDir: dirA,
      feed: feedA,
      feedMode: "LIVE",
      maxGapBars: 2,
      barStreamWatchdogIntervalMs: 15,
      barStreamInitialTickTimeoutMs: 25,
      now: () => nowA + (Date.now() - startRealA),
    });
    cleanups.push(() => dfA.close());
    await dfA.promoteToArchivedDataset("BINANCE:BTC-USDT-PERP", "manual_ingest");
    await dfA.ingestBar({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: nowA - 10 * 60_000,
      tsAvailable: nowA - 9 * 60_000,
      open: assertDecimalStr("99"),
      high: assertDecimalStr("100"),
      low: assertDecimalStr("98"),
      close: assertDecimalStr("99"),
      volume: assertDecimalStr("1"),
      isClosed: true,
    });
    const hotBeforeA = dfA.getHotStats().hotBarCount;
    const catchupsA: unknown[] = [];
    dfA.onBarsBackfilled((e) => {
      if (e.reason === "catchup") catchupsA.push(e);
    });
    const acA = new AbortController();
    const iterA = dfA.subscribeRealtime("BINANCE:BTC-USDT-PERP", "1m", {
      persistTarget: "auto",
      healPreSubscriptionGap: true,
      signal: acA.signal,
    })[Symbol.asyncIterator]();
    void iterA.next();
    await restStartedAP;
    acA.abort();
    await iterA.return?.();
    releaseRestA();
    await new Promise((r) => setTimeout(r, 50));
    expect(dfA.getHotStats().hotBarCount).toBe(hotBeforeA);
    expect(catchupsA).toHaveLength(0);
    expect(dfA.listDownloadJobs()).toHaveLength(0);

    // (b) Normal gap heal cancelled while real overlapping cold-partition dedup read awaits
    const dirB = makeTempDir();
    const nowB = Date.UTC(2026, 2, 1, 2, 0, 0);
    let releaseColdRead!: () => void;
    let coldReadStarted!: () => void;
    const coldReadStartedP = new Promise<void>((r) => {
      coldReadStarted = r;
    });
    let releaseTick2!: () => void;
    const tick2Gate = new Promise<void>((r) => {
      releaseTick2 = r;
    });
    class DelayedColdStore extends ColdStore {
      pauseNextQueryPit = false;
      pausedQueryCount = 0;

      public override async queryPit(
        ...args: Parameters<ColdStore["queryPit"]>
      ): ReturnType<ColdStore["queryPit"]> {
        if (this.pauseNextQueryPit) {
          this.pauseNextQueryPit = false;
          this.pausedQueryCount += 1;
          coldReadStarted();
          await new Promise<void>((r) => {
            releaseColdRead = r;
          });
        }
        return super.queryPit(...args);
      }
    }
    const coldStoreB = new DelayedColdStore(dirB);
    const feedB = new FixtureMarketFeed({ bars: [] });
    feedB.fetchHistoricalBars = async (_inst, _tf, opts) => {
      if (opts?.sinceTs === nowB + 120_000) {
        return [
          {
            instrumentId: "BINANCE:BTC-USDT-PERP",
            timeframe: "1m",
            tsEvent: nowB + 120_000,
            tsAvailable: nowB + 180_000,
            open: assertDecimalStr("101"),
            high: assertDecimalStr("102"),
            low: assertDecimalStr("100"),
            close: assertDecimalStr("101"),
            volume: assertDecimalStr("1"),
            isClosed: true,
          },
        ];
      }
      return [
        {
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1m",
          tsEvent: nowB + 60_000,
          tsAvailable: nowB + 120_000,
          open: assertDecimalStr("100"),
          high: assertDecimalStr("106"),
          low: assertDecimalStr("99"),
          close: assertDecimalStr("105"),
          volume: assertDecimalStr("1"),
          isClosed: true,
        },
      ];
    };
    feedB.streamBars = async function* (inst, tf, signal) {
      yield {
        instrumentId: inst.instrumentId,
        timeframe: tf,
        tsEvent: nowB,
        tsAvailable: nowB + 60_000,
        isBarClosed: true,
        bar: {
          instrumentId: inst.instrumentId,
          timeframe: tf,
          tsEvent: nowB,
          tsAvailable: nowB + 60_000,
          open: assertDecimalStr("100"),
          high: assertDecimalStr("101"),
          low: assertDecimalStr("99"),
          close: assertDecimalStr("100"),
          volume: assertDecimalStr("1"),
          isClosed: true,
        },
      };
      await tick2Gate;
      yield {
        instrumentId: inst.instrumentId,
        timeframe: tf,
        tsEvent: nowB + 120_000,
        tsAvailable: nowB + 180_000,
        isBarClosed: true,
        bar: {
          instrumentId: inst.instrumentId,
          timeframe: tf,
          tsEvent: nowB + 120_000,
          tsAvailable: nowB + 180_000,
          open: assertDecimalStr("101"),
          high: assertDecimalStr("102"),
          low: assertDecimalStr("100"),
          close: assertDecimalStr("101"),
          volume: assertDecimalStr("1"),
          isClosed: true,
        },
      };
      await new Promise<void>((r) => {
        signal?.addEventListener("abort", () => r(), { once: true });
      });
    };
    const dfB = new TalariaDataFoundation({
      dataDir: dirB,
      feed: feedB,
      coldStore: coldStoreB,
      now: () => nowB + 180_000,
    });
    cleanups.push(() => dfB.close());
    await dfB.promoteToArchivedDataset("BINANCE:BTC-USDT-PERP", "manual_ingest");
    const acB = new AbortController();
    const iterB = dfB.subscribeRealtime("BINANCE:BTC-USDT-PERP", "1m", {
      signal: acB.signal,
    })[Symbol.asyncIterator]();
    await iterB.next();
    await dfB.backfill({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      sinceTs: nowB + 120_000,
      untilTs: nowB + 120_000,
      strictSince: true,
    });
    await dfB.flushColdStore();
    const hotBeforeB = dfB.getHotStats().hotBarCount;
    coldStoreB.pauseNextQueryPit = true;
    releaseTick2();
    void iterB.next();
    await coldReadStartedP;
    acB.abort();
    await iterB.return?.();
    releaseColdRead();
    await new Promise((r) => setTimeout(r, 50));
    expect(coldStoreB.pausedQueryCount).toBe(1);
    expect(dfB.getHotStats().hotBarCount).toBe(hotBeforeB);
    const pitAfterB = await dfB.queryPit({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      cutoffTs: nowB + 180_000,
      limitBars: 10,
      includeDerivatives: false,
      localOnly: true,
    });
    expect(pitAfterB.bars.some((b) => b.tsEvent === nowB + 60_000)).toBe(false);
  });

  it("groups out-of-order 5-symbol hits chronologically by event time into [X], [A, B], [C, D]", async () => {
    const dir = makeTempDir();
    const baseTs = 1_700_000_000_000;
    const pushByInst = new Map<string, (tsEvent: number, close: string, availOffset: number) => void>();
    const feed = new FixtureMarketFeed({ bars: [] });
    feed.fetchHistoricalBars = async () => [];
    feed.streamBars = async function* (inst, tf, signal) {
      const queue: Array<{ tsEvent: number; close: string; availOffset: number }> = [];
      let wake: (() => void) | null = null;
      pushByInst.set(inst.instrumentId, (tsEvent, close, availOffset) => {
        queue.push({ tsEvent, close, availOffset });
        wake?.();
        wake = null;
      });
      const onAbort = () => {
        wake?.();
        wake = null;
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        while (!signal?.aborted) {
          if (queue.length === 0) {
            await new Promise<void>((r) => {
              wake = r;
            });
            continue;
          }
          const item = queue.shift()!;
          yield {
            instrumentId: inst.instrumentId,
            timeframe: tf,
            tsEvent: item.tsEvent,
            tsAvailable: item.tsEvent + item.availOffset,
            isBarClosed: true,
            bar: {
              instrumentId: inst.instrumentId,
              timeframe: tf,
              tsEvent: item.tsEvent,
              tsAvailable: item.tsEvent + item.availOffset,
              open: assertDecimalStr("98"),
              high: assertDecimalStr(item.close),
              low: assertDecimalStr("97"),
              close: assertDecimalStr(item.close),
              volume: assertDecimalStr("1"),
              isClosed: true,
            },
          };
        }
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    };

    const df = new TalariaDataFoundation({ dataDir: dir, feed, now: () => baseTs });
    cleanups.push(() => df.close());
    for (const [id, venue, base] of [
      ["BINANCE:XRP-USDT-PERP", "binance", "XRP"],
      ["OKX:SOL-USDT-PERP", "okx", "SOL"],
      ["OKX:DOGE-USDT-PERP", "okx", "DOGE"],
    ] as const) {
      df.registerInstrument({
        instrumentId: id,
        venue,
        symbol: `${base}/USDT:USDT`,
        baseAsset: base,
        quoteAsset: "USDT",
        contractType: "perpetual",
        priceTick: assertDecimalStr("0.01"),
        qtyStep: assertDecimalStr("0.1"),
        priceScale: 2,
        qtyScale: 1,
        active: true,
      });
    }
    const origFreeze = df.freezeEvidenceSnapshot.bind(df);
    let slowFirst = true;
    df.freezeEvidenceSnapshot = async (opts, reason, fOpts) => {
      if (slowFirst) {
        slowFirst = false;
        await new Promise((r) => setTimeout(r, 130));
      }
      return origFreeze(opts, reason, fOpts);
    };

    const core = new DeterministicCore({
      dataFoundation: df,
      dbPath: path.join(dir, "core_state.sqlite"),
      includeClassicIndicators: false,
      now: () => baseTs,
    });
    await core.initialize();
    cleanups.push(() => core.close());
    const batches: WatchlistAlertBatchEvent[] = [];
    core.eventStream.subscribe((e) => {
      if (e.type === "watchlist_alert.triggered") batches.push(e.batch);
    });

    const allIds = [
      "BINANCE:XRP-USDT-PERP",
      "BINANCE:BTC-USDT-PERP",
      "BINANCE:ETH-USDT-PERP",
      "OKX:SOL-USDT-PERP",
      "OKX:DOGE-USDT-PERP",
    ];
    await core.upsertWatchlist({
      watchlistId: "wl-5sym",
      name: "Five Symbols",
      source: "HUMAN",
      instrumentIds: allIds,
      createdTs: baseTs,
      updatedTs: baseTs,
      active: true,
    });
    await core.upsertWatchlistAlertRule({
      watchlistAlertId: "walert-5sym",
      name: "Cross 100",
      source: "HUMAN",
      target: { kind: "watchlist", watchlistId: "wl-5sym" },
      timeframe: "1m",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("100") },
      enabled: true,
      status: "active",
      perInstrumentCooldownMs: 0,
      batchWindowMs: 50,
      rateLimitWindowMs: 180_000,
      maxTriggersPerWindow: 10,
      createdTs: baseTs,
      updatedTs: baseTs,
    });
    await new Promise((r) => setTimeout(r, 30));

    const pushA = pushByInst.get("BINANCE:BTC-USDT-PERP")!;
    pushA(baseTs - 180_000, "98", 60_000);
    for (const id of [
      "BINANCE:XRP-USDT-PERP",
      "BINANCE:ETH-USDT-PERP",
      "OKX:SOL-USDT-PERP",
      "OKX:DOGE-USDT-PERP",
    ]) {
      await core.processMarketTick({
        instrumentId: id,
        timeframe: "1m",
        tsEvent: baseTs - 180_000,
        tsAvailable: baseTs - 120_000,
        isBarClosed: true,
        bar: {
          instrumentId: id,
          timeframe: "1m",
          tsEvent: baseTs - 180_000,
          tsAvailable: baseTs - 120_000,
          open: assertDecimalStr("98"),
          high: assertDecimalStr("99"),
          low: assertDecimalStr("97"),
          close: assertDecimalStr("98"),
          volume: assertDecimalStr("1"),
          isClosed: true,
        },
      });
    }
    await new Promise((r) => setTimeout(r, 30));

    const directTick = (id: string, tsEvent: number, tsAvailable: number, close: string) =>
      core.processMarketTick({
        instrumentId: id,
        timeframe: "1m",
        tsEvent,
        tsAvailable,
        isBarClosed: true,
        bar: {
          instrumentId: id,
          timeframe: "1m",
          tsEvent,
          tsAvailable,
          open: assertDecimalStr("98"),
          high: assertDecimalStr(close),
          low: assertDecimalStr("97"),
          close: assertDecimalStr(close),
          volume: assertDecimalStr("1"),
          isClosed: true,
        },
      });

    // X (-100ms) freezes 130ms; A pushes non-match (+0ms) blocking A's match (+5ms) in DF queue;
    // B (+40ms), C (+70ms), D (+105ms) enter Core ahead of A (+5ms).
    const xP = directTick("BINANCE:XRP-USDT-PERP", baseTs - 120_000, baseTs - 100, "104");
    await new Promise((r) => setTimeout(r, 10));
    pushA(baseTs - 120_000, "99", 120_000);
    pushA(baseTs - 60_000, "104", 60_005);
    const bP = directTick("BINANCE:ETH-USDT-PERP", baseTs - 60_000, baseTs + 40, "104");
    const cP = directTick("OKX:SOL-USDT-PERP", baseTs - 60_000, baseTs + 70, "104");
    const dP = directTick("OKX:DOGE-USDT-PERP", baseTs - 60_000, baseTs + 105, "104");
    await Promise.all([xP, bP, cP, dP]);
    await new Promise((r) => setTimeout(r, 250));

    expect(batches).toHaveLength(3);
    expect(batches.map((b) => b.hits.map((h) => h.instrumentId).sort())).toEqual([
      ["BINANCE:XRP-USDT-PERP"],
      ["BINANCE:BTC-USDT-PERP", "BINANCE:ETH-USDT-PERP"],
      ["OKX:DOGE-USDT-PERP", "OKX:SOL-USDT-PERP"],
    ]);
  });

  it("keeps [A, B] together and isolates C into its own batch when C arrives out-of-order across windows while B is buffered behind a non-match", async () => {
    const dir = makeTempDir();
    const nowTs = 1_700_000_000_000;
    const pushByInst = new Map<string, (tsEvent: number, close: string, availOffset: number) => void>();
    const feed = new FixtureMarketFeed({ bars: [] });
    feed.fetchHistoricalBars = async () => [];
    feed.streamBars = async function* (inst, tf, signal) {
      const queue: Array<{ tsEvent: number; close: string; availOffset: number }> = [];
      let wake: (() => void) | null = null;
      pushByInst.set(inst.instrumentId, (tsEvent, close, availOffset) => {
        queue.push({ tsEvent, close, availOffset });
        wake?.();
        wake = null;
      });
      const onAbort = () => {
        wake?.();
        wake = null;
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        while (!signal?.aborted) {
          if (queue.length === 0) {
            await new Promise<void>((r) => {
              wake = r;
            });
            continue;
          }
          const item = queue.shift()!;
          yield {
            instrumentId: inst.instrumentId,
            timeframe: tf,
            tsEvent: item.tsEvent,
            tsAvailable: item.tsEvent + item.availOffset,
            isBarClosed: true,
            bar: {
              instrumentId: inst.instrumentId,
              timeframe: tf,
              tsEvent: item.tsEvent,
              tsAvailable: item.tsEvent + item.availOffset,
              open: assertDecimalStr("98"),
              high: assertDecimalStr(item.close),
              low: assertDecimalStr("97"),
              close: assertDecimalStr(item.close),
              volume: assertDecimalStr("1"),
              isClosed: true,
            },
          };
        }
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    };

    const df = new TalariaDataFoundation({ dataDir: dir, feed, now: () => nowTs });
    cleanups.push(() => df.close());
    df.registerInstrument({
      instrumentId: "OKX:SOL-USDT-PERP",
      venue: "okx",
      symbol: "SOL/USDT:USDT",
      baseAsset: "SOL",
      quoteAsset: "USDT",
      contractType: "perpetual",
      priceTick: assertDecimalStr("0.01"),
      qtyStep: assertDecimalStr("0.1"),
      priceScale: 2,
      qtyScale: 1,
      active: true,
    });
    const origFreeze = df.freezeEvidenceSnapshot.bind(df);
    let slowFirst = true;
    df.freezeEvidenceSnapshot = async (opts, reason, fOpts) => {
      if (slowFirst) {
        slowFirst = false;
        await new Promise((r) => setTimeout(r, 110));
      }
      return origFreeze(opts, reason, fOpts);
    };

    const core = new DeterministicCore({
      dataFoundation: df,
      dbPath: path.join(dir, "core_state.sqlite"),
      includeClassicIndicators: false,
      now: () => nowTs,
    });
    await core.initialize();
    cleanups.push(() => core.close());
    const batches: WatchlistAlertBatchEvent[] = [];
    core.eventStream.subscribe((e) => {
      if (e.type === "watchlist_alert.triggered") batches.push(e.batch);
    });

    await core.upsertWatchlist({
      watchlistId: "wl-3sym",
      name: "Three Symbols",
      source: "HUMAN",
      instrumentIds: ["BINANCE:BTC-USDT-PERP", "BINANCE:ETH-USDT-PERP", "OKX:SOL-USDT-PERP"],
      createdTs: nowTs,
      updatedTs: nowTs,
      active: true,
    });
    await core.upsertWatchlistAlertRule({
      watchlistAlertId: "walert-3sym",
      name: "Cross 100",
      source: "HUMAN",
      target: { kind: "watchlist", watchlistId: "wl-3sym" },
      timeframe: "1m",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("100") },
      enabled: true,
      status: "active",
      perInstrumentCooldownMs: 0,
      batchWindowMs: 50,
      rateLimitWindowMs: 180_000,
      maxTriggersPerWindow: 5,
      createdTs: nowTs,
      updatedTs: nowTs,
    });
    await new Promise((r) => setTimeout(r, 30));

    const pushBtc = pushByInst.get("BINANCE:BTC-USDT-PERP")!;
    const pushEth = pushByInst.get("BINANCE:ETH-USDT-PERP")!;
    pushBtc(nowTs - 60_000, "98", 60_000);
    pushEth(nowTs - 60_000, "98", 60_000);
    await core.processMarketTick({
      instrumentId: "OKX:SOL-USDT-PERP",
      timeframe: "1m",
      tsEvent: nowTs - 60_000,
      tsAvailable: nowTs,
      isBarClosed: true,
      bar: {
        instrumentId: "OKX:SOL-USDT-PERP",
        timeframe: "1m",
        tsEvent: nowTs - 60_000,
        tsAvailable: nowTs,
        open: assertDecimalStr("98"),
        high: assertDecimalStr("99"),
        low: assertDecimalStr("97"),
        close: assertDecimalStr("98"),
        volume: assertDecimalStr("1"),
        isClosed: true,
      },
    });
    await new Promise((r) => setTimeout(r, 30));

    // A (BTC, +0ms) freezes 110ms; B (ETH) pushes non-match (+10ms) then match (+25ms);
    // C (SOL, +90ms) enters Core ahead of B's +25ms match and MUST NOT split [A, B].
    pushBtc(nowTs, "104", 60_000);
    await new Promise((r) => setTimeout(r, 10));
    pushEth(nowTs, "99", 60_010);
    await new Promise((r) => setTimeout(r, 15));
    pushEth(nowTs + 60_000, "104", 25);
    const solP = core.processMarketTick({
      instrumentId: "OKX:SOL-USDT-PERP",
      timeframe: "1m",
      tsEvent: nowTs,
      tsAvailable: nowTs + 60_090,
      isBarClosed: true,
      bar: {
        instrumentId: "OKX:SOL-USDT-PERP",
        timeframe: "1m",
        tsEvent: nowTs,
        tsAvailable: nowTs + 60_090,
        open: assertDecimalStr("98"),
        high: assertDecimalStr("105"),
        low: assertDecimalStr("97"),
        close: assertDecimalStr("104"),
        volume: assertDecimalStr("1"),
        isClosed: true,
      },
    });
    await solP;
    await new Promise((r) => setTimeout(r, 200));
    expect(batches).toHaveLength(2);
    const grouped = batches
      .map((b) => b.hits.map((h) => h.instrumentId).sort().join(","))
      .sort();
    expect(grouped).toEqual([
      "BINANCE:BTC-USDT-PERP,BINANCE:ETH-USDT-PERP",
      "OKX:SOL-USDT-PERP",
    ]);
  });
});
