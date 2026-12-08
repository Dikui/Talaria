/**
 * Integration tests for TalariaDaemon (`startTalariaDaemon`, `--demo-fixtures`, research hook, and CLI args).
 * Provenance: Ticket 04, docs/architecture.md §5.1, ADR-0002.
 * Scale: medium | Kind: spec
 */
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parseDaemonCliArgs } from "../src/cli.js";
import { resolveDefaultDataDir, startTalariaDaemon } from "../src/daemon.js";
import { DEMO_BASE_TS } from "../src/demo-fixtures.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-daemon-test-"));
  tempDirs.push(dir);
  return dir;
}

const WORKSPACE_PLUGINS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../plugins",
);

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

describe("TalariaDaemon", () => {
  it("starts offline in --demo-fixtures mode, loads plugins & bars, serves REST + MCP, and cleans up on stop()", async () => {
    const dataDir = makeTempDir();
    const daemon = await startTalariaDaemon({
      dataDir,
      pluginsDir: WORKSPACE_PLUGINS_DIR,
      demoFixtures: true,
      port: 0,
      demoTickIntervalMs: 0,
      researchScanner: async (req) => ({
        status: "scanned",
        instrumentId: req.instrumentId,
        timeframe: req.timeframe,
      }),
    });
    cleanups.push(() => daemon.stop());

    const descriptorPath = path.join(dataDir, "runtime", "service-descriptor.json");
    expect(existsSync(descriptorPath)).toBe(true);
    expect(statSync(descriptorPath).mode & 0o777).toBe(0o600);

    expect(daemon.core.getManagedStreamKeys()).toContain("BINANCE:BTC-USDT-PERP:1m");

    // Query bars loaded from demo fixtures (default Binance primary market)
    const barsRes = await fetch(
      `${daemon.descriptor.baseUrl}/api/bars?instrumentId=BINANCE:BTC-USDT-PERP&timeframe=1m&cutoffTs=${daemon.demoCutoffTs}&limitBars=100`,
      { headers: { authorization: `Bearer ${daemon.descriptor.tokens.HUMAN}` } },
    );
    expect(barsRes.status).toBe(200);
    const barsView = (await barsRes.json()) as { bars: Array<{ tsEvent: number }> };
    expect(barsView.bars.length).toBeGreaterThanOrEqual(20);

    // Chart state computes plugin series + overlays
    const stateRes = await fetch(
      `${daemon.descriptor.baseUrl}/api/chart-state?instrumentId=BINANCE:BTC-USDT-PERP&timeframe=1m&cutoffTs=${daemon.demoCutoffTs}`,
      { headers: { authorization: `Bearer ${daemon.descriptor.tokens.HUMAN}` } },
    );
    expect(stateRes.status).toBe(200);
    const state = (await stateRes.json()) as {
      seriesByPlugin: Record<string, unknown[]>;
      activePlugins: Array<{ manifest: { id: string } }>;
    };
    expect(state.activePlugins.length).toBeGreaterThanOrEqual(1);

    // Research scan hook wired
    const scanRes = await fetch(`${daemon.descriptor.baseUrl}/api/research/scan`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.descriptor.tokens.RESEARCH_SCRIPT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        startTs: 1_700_000_000_000,
        endTs: daemon.demoCutoffTs,
      }),
    });
    expect(scanRes.status).toBe(200);
    expect(await scanRes.json()).toEqual({
      status: "scanned",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
    });

    // External MCP client initializes session over /mcp and freezes a snapshot
    const initRes = await fetch(daemon.descriptor.mcpUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.descriptor.tokens.EXTERNAL_AGENT}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "daemon-mcp-test", version: "1.0.0" },
        },
      }),
    });
    expect(initRes.status).toBe(200);
    const sessionId = initRes.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();

    const toolsRes = await fetch(daemon.descriptor.mcpUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.descriptor.tokens.EXTERNAL_AGENT}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-session-id": sessionId!,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      }),
    });
    expect(toolsRes.status).toBe(200);

    await daemon.stop();
    expect(existsSync(descriptorPath)).toBe(false);
  });

  it("wires default ResearchScanner automatically when options.researchScanner is omitted", async () => {
    const dataDir = makeTempDir();
    const daemon = await startTalariaDaemon({
      dataDir,
      pluginsDir: WORKSPACE_PLUGINS_DIR,
      demoFixtures: true,
      port: 0,
      demoTickIntervalMs: 0,
      now: () => DEMO_BASE_TS + 30 * 60_000,
    });
    cleanups.push(() => daemon.stop());

    const scanRes = await fetch(`${daemon.descriptor.baseUrl}/api/research/scan`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.descriptor.tokens.RESEARCH_SCRIPT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        startTs: 1_700_000_000_000,
        endTs: daemon.demoCutoffTs,
        warmupBars: 5,
        horizonBars: 5,
      }),
    });
    expect(scanRes.status).toBe(200);
    const report = (await scanRes.json()) as {
      instrumentId: string;
      barsScanned: number;
      summary: { totalEvents: number };
    };
    expect(report.instrumentId).toBe("BTC-USDT-PERP");
    expect(report.barsScanned).toBeGreaterThanOrEqual(10);
    expect(typeof report.summary.totalEvents).toBe("number");

    // On-demand backfill populates higher timeframes (4h, 1d, 1w, 1M) with 60 closed bars + EMA
    for (const tf of ["4h", "1d", "1w", "1M"] as const) {
      const tfBarsRes = await fetch(
        `${daemon.descriptor.baseUrl}/api/bars?instrumentId=BTC-USDT-PERP&timeframe=${tf}&cutoffTs=${daemon.demoCutoffTs}&limitBars=200`,
        { headers: { authorization: `Bearer ${daemon.descriptor.tokens.HUMAN}` } },
      );
      expect(tfBarsRes.status).toBe(200);
      const tfBars = (await tfBarsRes.json()) as { bars: Array<{ tsEvent: number }> };
      expect(tfBars.bars).toHaveLength(60);

      const tfStateRes = await fetch(
        `${daemon.descriptor.baseUrl}/api/chart-state?instrumentId=BTC-USDT-PERP&timeframe=${tf}&cutoffTs=${daemon.demoCutoffTs}`,
        { headers: { authorization: `Bearer ${daemon.descriptor.tokens.HUMAN}` } },
      );
      expect(tfStateRes.status).toBe(200);
      const tfState = (await tfStateRes.json()) as {
        seriesByPlugin: Record<string, Array<{ value: string | null }>>;
      };
      expect((tfState.seriesByPlugin["indicator.orderflow-cvd"] ?? []).length).toBeGreaterThan(0);
    }

    // Venue listing (OKX & Binance ACTIVE, Bybit RESERVED), market discovery, and HUMAN-only selection
    const venuesRes = await fetch(`${daemon.descriptor.baseUrl}/api/venues`, {
      headers: { authorization: `Bearer ${daemon.descriptor.tokens.HUMAN}` },
    });
    expect(venuesRes.status).toBe(200);
    const venues = (await venuesRes.json()) as Array<{ venue: string; status: string }>;
    expect(venues[0]?.venue).toBe("binance");
    expect(venues.some((v) => v.venue === "binance" && v.status === "ACTIVE")).toBe(true);
    expect(venues.some((v) => v.venue === "okx" && v.status === "ACTIVE")).toBe(true);
    expect(venues.some((v) => v.venue === "bybit" && v.status === "RESERVED")).toBe(true);

    const okxPerpRes = await fetch(
      `${daemon.descriptor.baseUrl}/api/venues/okx/markets?contractType=perpetual&search=btc`,
      { headers: { authorization: `Bearer ${daemon.descriptor.tokens.HUMAN}` } },
    );
    expect(okxPerpRes.status).toBe(200);
    const okxPerps = (await okxPerpRes.json()) as Array<{ instrumentId: string }>;
    expect(okxPerps.map((m) => m.instrumentId)).toEqual(["OKX:BTC-USDT-PERP"]);

    const spotMarketsRes = await fetch(
      `${daemon.descriptor.baseUrl}/api/venues/binance/markets?contractType=spot&search=sol`,
      { headers: { authorization: `Bearer ${daemon.descriptor.tokens.HUMAN}` } },
    );
    expect(spotMarketsRes.status).toBe(200);
    const spotMarkets = (await spotMarketsRes.json()) as Array<{ instrumentId: string }>;
    expect(spotMarkets.map((m) => m.instrumentId)).toEqual(["BINANCE:SOL-USDT-SPOT"]);

    // EXTERNAL_AGENT cannot mutate catalog via /api/instruments/select, focus streams, or enqueue downloads
    const agentSelectRes = await fetch(`${daemon.descriptor.baseUrl}/api/instruments/select`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ venue: "okx", instrumentId: "OKX:SOL-USDT-PERP" }),
    });
    expect(agentSelectRes.status).toBe(403);

    const agentFocusRes = await fetch(`${daemon.descriptor.baseUrl}/api/streams/focus`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.descriptor.tokens.EXTERNAL_AGENT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ targets: [{ instrumentId: "OKX:BTC-USDT-PERP", timeframe: "1m" }] }),
    });
    expect(agentFocusRes.status).toBe(403);

    // HUMAN queries preloaded Binance & OKX latest derivatives
    for (const targetId of ["BINANCE:BTC-USDT-PERP", "OKX:BTC-USDT-PERP"] as const) {
      const latestDerivRes = await fetch(
        `${daemon.descriptor.baseUrl}/api/derivatives/latest?instrumentId=${encodeURIComponent(targetId)}`,
        { headers: { authorization: `Bearer ${daemon.descriptor.tokens.HUMAN}` } },
      );
      expect(latestDerivRes.status).toBe(200);
      const latestDeriv = (await latestDerivRes.json()) as {
        instrumentId: string;
        latest: Record<string, { value: string }>;
      };
      expect(latestDeriv.latest.mark_price?.value).toBeTruthy();
      expect(latestDeriv.latest.funding_rate?.value).toBeTruthy();
    }

    // HUMAN selects OKX:SOL-USDT-PERP and BINANCE:SOL-USDT-SPOT cleanly without mixing venues
    for (const entry of [
      { venue: "okx", instrumentId: "OKX:SOL-USDT-PERP" },
      { venue: "binance", instrumentId: "BINANCE:SOL-USDT-SPOT" },
    ] as const) {
      const humanSelectRes = await fetch(`${daemon.descriptor.baseUrl}/api/instruments/select`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${daemon.descriptor.tokens.HUMAN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(entry),
      });
      expect(humanSelectRes.status).toBe(200);

      const barsResForTarget = await fetch(
        `${daemon.descriptor.baseUrl}/api/bars?instrumentId=${encodeURIComponent(entry.instrumentId)}&timeframe=4h&cutoffTs=${daemon.demoCutoffTs}&limitBars=200`,
        { headers: { authorization: `Bearer ${daemon.descriptor.tokens.HUMAN}` } },
      );
      expect(barsResForTarget.status).toBe(200);
      const barsPayload = (await barsResForTarget.json()) as { bars: Array<{ tsEvent: number }> };
      // Non-archived casual viewing retains up to max(7d, 220*4h) in Viewing Cache (all 60 fixture bars)
      expect(barsPayload.bars).toHaveLength(60);
    }

    const datasetsRes = await fetch(`${daemon.descriptor.baseUrl}/api/downloads/datasets`, {
      headers: { authorization: `Bearer ${daemon.descriptor.tokens.HUMAN}` },
    });
    expect(datasetsRes.status).toBe(200);
    const datasetsPayload = (await datasetsRes.json()) as {
      datasets: Array<{ instrumentId: string }>;
    };
    expect(datasetsPayload.datasets.some((d) => d.instrumentId === "OKX:SOL-USDT-PERP")).toBe(
      false,
    );
    expect(datasetsPayload.datasets.some((d) => d.instrumentId === "BINANCE:SOL-USDT-SPOT")).toBe(
      false,
    );
  }, 15_000);

  it("parses CLI flags cleanly and rejects invalid combinations", () => {
    expect(
      parseDaemonCliArgs([
        "--data-dir",
        "/tmp/talaria-cli-test",
        "--plugins-dir",
        "/tmp/plugins",
        "--port",
        "9123",
        "--demo-fixtures",
      ]),
    ).toEqual({
      dataDir: "/tmp/talaria-cli-test",
      pluginsDir: "/tmp/plugins",
      port: 9123,
      demoFixtures: true,
      live: false,
      help: false,
    });

    expect(() => parseDaemonCliArgs(["--demo-fixtures", "--live"])).toThrow(/mutually exclusive/i);
    expect(() => parseDaemonCliArgs(["--port", "not-a-number"])).toThrow(/port/i);
  });

  it("populates OKX & Binance microstructure demo fixtures (walls + whale liqs + quiet bars) and restores pinned collectors on restart", async () => {
    const dataDir = makeTempDir();
    const daemon = await startTalariaDaemon({
      dataDir,
      pluginsDir: WORKSPACE_PLUGINS_DIR,
      demoFixtures: true,
      port: 0,
      demoTickIntervalMs: 0,
      now: () => DEMO_BASE_TS + 30 * 60_000,
    });
    cleanups.push(() => daemon.stop());

    for (const targetId of [
      "BINANCE:BTC-USDT-PERP",
      "OKX:BTC-USDT-PERP",
      "BINANCE:ETH-USDT-PERP",
      "OKX:ETH-USDT-PERP",
    ] as const) {
      const microRes = await fetch(
        `${daemon.descriptor.baseUrl}/api/microstructure/latest?instrumentId=${encodeURIComponent(targetId)}&limit=50`,
        { headers: { authorization: `Bearer ${daemon.descriptor.tokens.HUMAN}` } },
      );
      expect(microRes.status).toBe(200);
      const micro = (await microRes.json()) as {
        latestOrderBook: { spreadBps: string; bidWallNotional: string } | null;
        recentLiquidations: Array<{ notional: string }>;
        coverage: { earliestLiquidationTs?: number; earliestOrderBookTs?: number } | null;
      };
      expect(micro.latestOrderBook).not.toBeNull();
      expect(micro.recentLiquidations.some((l) => Number(l.notional) >= 150_000)).toBe(true);
      expect(micro.coverage?.earliestLiquidationTs).toBeTypeOf("number");
      expect(micro.coverage?.earliestOrderBookTs).toBeTypeOf("number");
    }

    const stateRes = await fetch(
      `${daemon.descriptor.baseUrl}/api/chart-state?instrumentId=BINANCE:BTC-USDT-PERP&timeframe=1m&cutoffTs=${daemon.demoCutoffTs}`,
      { headers: { authorization: `Bearer ${daemon.descriptor.tokens.HUMAN}` } },
    );
    expect(stateRes.status).toBe(200);
    const state = (await stateRes.json()) as {
      seriesByPlugin: Record<string, Array<{ values: Record<string, string | null> }>>;
      overlays: Array<{ pluginId?: string; kind: string; title: string }>;
    };

    const obOverlays = state.overlays.filter((o) => o.pluginId === "indicator.orderbook-liquidity");
    expect(obOverlays.some((o) => o.title.includes("Bid Wall"))).toBe(true);
    expect(obOverlays.some((o) => o.title.includes("Ask Wall"))).toBe(true);

    const liqOverlays = state.overlays.filter((o) => o.pluginId === "indicator.liquidation-flow");
    expect(liqOverlays.some((o) => o.kind === "annotation")).toBe(true);

    const liqSeries = state.seriesByPlugin["indicator.liquidation-flow"] ?? [];
    expect(liqSeries.some((pt) => pt.values.longLiqNotional === "0" && pt.values.shortLiqNotional === "0")).toBe(true);
    expect(liqSeries.some((pt) => Number(pt.values.longLiqNotional ?? "0") >= 150_000)).toBe(true);

    // Pin BINANCE:BTC-USDT-PERP, restart daemon on same dataDir, verify restoration
    const pinRes = await fetch(`${daemon.descriptor.baseUrl}/api/streams/pinned`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ instrumentIds: ["BINANCE:BTC-USDT-PERP"] }),
    });
    expect(pinRes.status).toBe(200);
    await daemon.stop();

    const restarted = await startTalariaDaemon({
      dataDir,
      pluginsDir: WORKSPACE_PLUGINS_DIR,
      demoFixtures: true,
      port: 0,
      demoTickIntervalMs: 0,
    });
    cleanups.push(() => restarted.stop());

    const pinnedRes = await fetch(`${restarted.descriptor.baseUrl}/api/streams/pinned`, {
      headers: { authorization: `Bearer ${restarted.descriptor.tokens.HUMAN}` },
    });
    expect(pinnedRes.status).toBe(200);
    expect(await pinnedRes.json()).toEqual({ instrumentIds: ["BINANCE:BTC-USDT-PERP"] });
    expect(restarted.core.getManagedStreamKeys()).toContain("BINANCE:BTC-USDT-PERP:1m");
  });

  it("P1-14: separates default demo vs live data dirs, exposes mode on descriptor/health, and rejects mixing modes on one dataDir", async () => {
    const prevEnv = process.env.TALARIA_DATA_DIR;
    try {
      delete process.env.TALARIA_DATA_DIR;
      expect(resolveDefaultDataDir()).toBe(path.join(os.homedir(), ".talaria", "v2-data"));
      expect(resolveDefaultDataDir("live")).toBe(path.join(os.homedir(), ".talaria", "v2-data"));
      expect(resolveDefaultDataDir("demo")).toBe(
        path.join(os.homedir(), ".talaria", "v2-demo-data"),
      );

      process.env.TALARIA_DATA_DIR = "/tmp/talaria-custom-env-dir";
      expect(resolveDefaultDataDir("demo")).toBe(path.resolve("/tmp/talaria-custom-env-dir"));
    } finally {
      if (prevEnv === undefined) {
        delete process.env.TALARIA_DATA_DIR;
      } else {
        process.env.TALARIA_DATA_DIR = prevEnv;
      }
    }

    const demoDir = makeTempDir();
    const demoDaemon = await startTalariaDaemon({
      dataDir: demoDir,
      pluginsDir: WORKSPACE_PLUGINS_DIR,
      demoFixtures: true,
      port: 0,
      demoTickIntervalMs: 0,
    });
    cleanups.push(() => demoDaemon.stop());

    expect(demoDaemon.descriptor.mode).toBe("demo");
    const demoHealth = (await (await fetch(`${demoDaemon.descriptor.baseUrl}/health`)).json()) as {
      ok: boolean;
      mode: string;
    };
    expect(demoHealth).toMatchObject({ ok: true, mode: "demo" });
    await demoDaemon.stop();

    // Reusing demoDir in live mode must fail clearly
    await expect(
      startTalariaDaemon({
        dataDir: demoDir,
        pluginsDir: WORKSPACE_PLUGINS_DIR,
        live: true,
        port: 0,
      }),
    ).rejects.toThrow(/demo.*live|cannot be used/i);

    const liveDir = makeTempDir();
    const liveDaemon = await startTalariaDaemon({
      dataDir: liveDir,
      pluginsDir: WORKSPACE_PLUGINS_DIR,
      marketFeed: {
        async fetchHistoricalBars() {
          return [];
        },
        async fetchHistoricalDerivatives() {
          return [];
        },
        async *streamBars() {},
        async *streamDerivatives() {},
      },
      port: 0,
    });
    cleanups.push(() => liveDaemon.stop());
    expect(liveDaemon.descriptor.mode).toBe("live");
    const liveHealth = (await (await fetch(`${liveDaemon.descriptor.baseUrl}/health`)).json()) as {
      ok: boolean;
      mode: string;
    };
    expect(liveHealth).toMatchObject({ ok: true, mode: "live" });
    await liveDaemon.stop();

    await expect(
      startTalariaDaemon({
        dataDir: liveDir,
        pluginsDir: WORKSPACE_PLUGINS_DIR,
        demoFixtures: true,
        port: 0,
        demoTickIntervalMs: 0,
      }),
    ).rejects.toThrow(/live.*demo|cannot be used/i);
  });

  it("P1-1: online POST /api/research/scan uses read-only DataFoundation wrapper and triggers zero auto-backfill or archive mutation", async () => {
    const dataDir = makeTempDir();
    let historicalBarFetches = 0;
    let historicalDerivFetches = 0;
    const nowTs = Date.UTC(2026, 11, 10, 12, 0, 0);

    const daemon = await startTalariaDaemon({
      dataDir,
      pluginsDir: WORKSPACE_PLUGINS_DIR,
      live: true,
      port: 0,
      now: () => nowTs,
      marketFeed: {
        async fetchHistoricalBars() {
          historicalBarFetches += 1;
          return [];
        },
        async fetchHistoricalDerivatives() {
          historicalDerivFetches += 1;
          return [];
        },
        async *streamBars() {},
        async *streamDerivatives() {},
      },
    });
    cleanups.push(() => daemon.stop());

    // Scan an unarchived instrument with zero local bars near `nowTs`:
    // autoBackfillOnEmpty is true on daemon.dataFoundation, yet scanner MUST NOT fetch or write!
    const scanRes = await fetch(`${daemon.descriptor.baseUrl}/api/research/scan`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.descriptor.tokens.RESEARCH_SCRIPT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        instrumentId: "OKX:BTC-USDT-PERP",
        timeframe: "1m",
        startTs: nowTs - 3_600_000,
        endTs: nowTs,
      }),
    });
    expect(scanRes.status).toBe(200);
    const report = (await scanRes.json()) as { barsScanned: number };
    expect(report.barsScanned).toBe(0);
    expect(historicalBarFetches).toBe(0);
    expect(historicalDerivFetches).toBe(0);
    expect(daemon.dataFoundation.isArchivedInstrument("OKX:BTC-USDT-PERP")).toBe(false);
    expect(daemon.dataFoundation.getViewingCacheStats().totalRowCount).toBe(0);
    expect(await daemon.dataFoundation.listLocalDatasets()).toEqual([]);
  });

  it("supports background research scan jobs via /api/research/jobs in read-only mode", async () => {
    const dataDir = makeTempDir();
    const daemon = await startTalariaDaemon({
      dataDir,
      pluginsDir: WORKSPACE_PLUGINS_DIR,
      demoFixtures: true,
      port: 0,
      demoTickIntervalMs: 0,
      now: () => DEMO_BASE_TS + 30 * 60_000,
    });
    cleanups.push(() => daemon.stop());

    const submitRes = await fetch(`${daemon.descriptor.baseUrl}/api/research/jobs`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        startTs: DEMO_BASE_TS,
        endTs: DEMO_BASE_TS + 59 * 60_000,
        pluginIds: ["structure.swing-key-level"],
        horizonBars: 5,
        warmupBars: 5,
        parameterSets: [
          { label: "Confirm 1", pluginParams: { "structure.swing-key-level": { confirmBars: 1 } } },
          { label: "Confirm 2", pluginParams: { "structure.swing-key-level": { confirmBars: 2 } } },
        ],
      }),
    });
    expect(submitRes.status).toBe(202);
    const created = (await submitRes.json()) as { jobId: string; status: string };

    let status = created.status;
    let setCount = 0;
    for (let i = 0; i < 100; i += 1) {
      const pollRes = await fetch(
        `${daemon.descriptor.baseUrl}/api/research/jobs/${created.jobId}`,
        { headers: { authorization: `Bearer ${daemon.descriptor.tokens.HUMAN}` } },
      );
      expect(pollRes.status).toBe(200);
      const body = (await pollRes.json()) as { status: string; sets: unknown[] };
      status = body.status;
      setCount = body.sets.length;
      if (status === "completed" || status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    expect(status).toBe("completed");
    expect(setCount).toBe(2);
  });

  it("uses TALARIA_GATEWAY_PORT when options.port is omitted and persists EXTERNAL_AGENT token across restarts", async () => {
    const httpMod = await import("node:http");
    const probe = httpMod.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const fixedPort = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const dataDir = makeTempDir();
    const prevEnv = process.env.TALARIA_GATEWAY_PORT;
    process.env.TALARIA_GATEWAY_PORT = String(fixedPort);
    try {
      const daemon1 = await startTalariaDaemon({
        dataDir,
        pluginsDir: WORKSPACE_PLUGINS_DIR,
        demoFixtures: true,
        demoTickIntervalMs: 0,
      });
      expect(daemon1.descriptor.port).toBe(fixedPort);
      const token1 = daemon1.descriptor.tokens.EXTERNAL_AGENT;
      await daemon1.stop();

      const daemon2 = await startTalariaDaemon({
        dataDir,
        pluginsDir: WORKSPACE_PLUGINS_DIR,
        demoFixtures: true,
        demoTickIntervalMs: 0,
      });
      cleanups.push(() => daemon2.stop());
      expect(daemon2.descriptor.port).toBe(fixedPort);
      expect(daemon2.descriptor.tokens.EXTERNAL_AGENT).toBe(token1);
      expect(daemon2.registry.getUserPluginsDir()).toBe(path.join(dataDir, "user-plugins"));
    } finally {
      if (prevEnv === undefined) {
        delete process.env.TALARIA_GATEWAY_PORT;
      } else {
        process.env.TALARIA_GATEWAY_PORT = prevEnv;
      }
    }
  });
});
