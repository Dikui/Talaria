/**
 * End-to-end integration tests for Ticket 05 in @talaria/daemon:
 * - Single-writer SystemHealthMonitor Composition Root (`health.sqlite`)
 * - Demo-mode fault injection & recovery (`stream_stale`, `rate_limit_warn`, `venue_outage`)
 * - Alert auto-pause during severe anomaly and automatic resumption after recovery
 * - External Agent degraded notice over HTTP/MCP (and omission when healthy)
 * - Cross-restart persisted anomaly history via `health.sqlite` flush & restore
 *
 * Scale: medium | Kind: spec
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type SystemAnomalyRecord,
  type SystemHealthSummary,
} from "@talaria/types";
import { FixtureMarketFeed, MultiVenueMarketFeed, type BinanceFetchLike } from "@talaria/data-foundation";
import { startTalariaDaemon } from "../src/daemon.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-daemon-health-"));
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

describe("TalariaDaemon SystemHealthMonitor Composition Root (Ticket 05)", () => {
  it("wires single SystemHealthMonitor across layers, exercises demo fault injection + alert auto-pause + MCP notice + recovery", async () => {
    const dataDir = makeTempDir();
    const baseTs = 1_700_000_000_000;
    const feed = new FixtureMarketFeed({
      bars: [
        {
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1m",
          tsEvent: baseTs,
          tsAvailable: baseTs + 60_000,
          open: assertDecimalStr("50000.0"),
          high: assertDecimalStr("50100.0"),
          low: assertDecimalStr("49900.0"),
          close: assertDecimalStr("50050.0"),
          volume: assertDecimalStr("10.0"),
          isClosed: true,
        },
      ],
    });

    let clock = baseTs + 120_000;
    const daemon = await startTalariaDaemon({
      dataDir,
      pluginsDir: WORKSPACE_PLUGINS_DIR,
      marketFeed: feed,
      port: 0,
      now: () => {
        clock += 1_000;
        return clock;
      },
    });
    cleanups.push(() => daemon.stop());

    await daemon.dataFoundation.backfill({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
    });

    expect(existsSync(path.join(dataDir, "health.sqlite"))).toBe(true);
    expect(daemon.healthMonitor.journalMode).toBe("wal");

    // Register a price_cross_above alert on BINANCE:BTC-USDT-PERP and subscribe stream
    const ctx = { principal: "HUMAN" as const, actorId: "human" };
    await daemon.gateway.upsertAlertRule(ctx, {
      alertId: "alert-health-pause-test",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      name: "Break 50500",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("50500.0") },
      enabled: true,
      cooldownMs: 0,
    });
    await daemon.core.setFocusedStreams([{ instrumentId: "BINANCE:BTC-USDT-PERP", timeframe: "1m" }]);
    await new Promise((resolve) => setTimeout(resolve, 40));

    // Seed baseline tick below threshold so lastCloseByStream is established
    const seedBar: BarRecord = {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: baseTs + 30_000,
      tsAvailable: baseTs + 60_000,
      open: assertDecimalStr("50000.0"),
      high: assertDecimalStr("50100.0"),
      low: assertDecimalStr("49950.0"),
      close: assertDecimalStr("50050.0"),
      volume: assertDecimalStr("10.0"),
      isClosed: true,
    };
    feed.pushTick({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: seedBar.tsEvent,
      tsAvailable: seedBar.tsAvailable,
      bar: seedBar,
      isBarClosed: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    // 1. Healthy baseline: External Agent omits dataHealthNotice completely
    const healthyMarketRes = await fetch(
      `${daemon.descriptor.baseUrl}/api/market-data?instrumentId=BINANCE:BTC-USDT-PERP&timeframe=1m&analysisMode=LIVE`,
      { headers: { authorization: `Bearer ${daemon.descriptor.tokens.EXTERNAL_AGENT}` } },
    );
    expect(healthyMarketRes.status).toBe(200);
    const healthyMarket = (await healthyMarketRes.json()) as Record<string, unknown>;
    expect("dataHealthNotice" in healthyMarket).toBe(false);

    // 2. Inject warn-level rate limit: degraded, alerts NOT paused
    daemon.demoFaults.inject("rate_limit_warn", { instrumentId: "BINANCE:BTC-USDT-PERP" });
    expect(daemon.healthMonitor.getSummary().status).toBe("degraded");
    expect(daemon.healthMonitor.getInstrumentHealth("BINANCE:BTC-USDT-PERP").pauseAlerts).toBe(false);
    daemon.demoFaults.recover("rate_limit_warn", { instrumentId: "BINANCE:BTC-USDT-PERP" });

    // 3. Inject severe stream_stale fault: /health stays 200 ok:true, alerts pause, External Agent gets notice
    daemon.demoFaults.inject("stream_stale", { instrumentId: "BINANCE:BTC-USDT-PERP" });
    expect(daemon.healthMonitor.getInstrumentHealth("BINANCE:BTC-USDT-PERP").pauseAlerts).toBe(true);

    const probeRes = await fetch(`${daemon.descriptor.baseUrl}/health`);
    expect(probeRes.status).toBe(200);
    expect(await probeRes.json()).toMatchObject({
      ok: true,
      status: "unhealthy",
      counts: { activeTotal: 1 },
    });

    const degradedMarketRes = await fetch(
      `${daemon.descriptor.baseUrl}/api/market-data?instrumentId=BINANCE:BTC-USDT-PERP&timeframe=1m&analysisMode=LIVE`,
      { headers: { authorization: `Bearer ${daemon.descriptor.tokens.EXTERNAL_AGENT}` } },
    );
    expect(degradedMarketRes.status).toBe(200);
    const degradedMarket = (await degradedMarketRes.json()) as { dataHealthNotice?: string };
    expect(degradedMarket.dataHealthNotice).toContain("STREAM_STALE");

    // Push bar crossing 50500 while fault active -> alert evaluation MUST be paused
    const pausedBar: BarRecord = {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: baseTs + 60_000,
      tsAvailable: baseTs + 120_000,
      open: assertDecimalStr("50050.0"),
      high: assertDecimalStr("50650.0"),
      low: assertDecimalStr("50050.0"),
      close: assertDecimalStr("50600.0"),
      volume: assertDecimalStr("20.0"),
      isClosed: true,
    };
    feed.pushTick({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: pausedBar.tsEvent,
      tsAvailable: pausedBar.tsAvailable,
      bar: pausedBar,
      isBarClosed: true,
    });
    await vi.waitFor(() => {
      const checks = daemon.healthMonitor.getSummary().checks;
      expect(
        checks.some(
          (c) => c.componentId === "core:alerts:BINANCE:BTC-USDT-PERP" && c.status === "warn",
        ),
      ).toBe(true);
    });
    const pausedTriggers = await daemon.core.listAlertTriggers(20);
    expect(pausedTriggers.filter((t) => t.alertId === "alert-health-pause-test")).toHaveLength(0);

    // 4. Recover fault -> alert resumes and triggers on next crossing bar, and notice disappears
    daemon.demoFaults.recover("stream_stale", { instrumentId: "BINANCE:BTC-USDT-PERP" });
    expect(daemon.healthMonitor.getInstrumentHealth("BINANCE:BTC-USDT-PERP").pauseAlerts).toBe(false);

    const pullbackBar: BarRecord = {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: baseTs + 120_000,
      tsAvailable: baseTs + 180_000,
      open: assertDecimalStr("50600.0"),
      high: assertDecimalStr("50600.0"),
      low: assertDecimalStr("50350.0"),
      close: assertDecimalStr("50400.0"),
      volume: assertDecimalStr("15.0"),
      isClosed: true,
    };
    feed.pushTick({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: pullbackBar.tsEvent,
      tsAvailable: pullbackBar.tsAvailable,
      bar: pullbackBar,
      isBarClosed: true,
    });

    const resumedBar: BarRecord = {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: baseTs + 180_000,
      tsAvailable: baseTs + 240_000,
      open: assertDecimalStr("50400.0"),
      high: assertDecimalStr("50700.0"),
      low: assertDecimalStr("50350.0"),
      close: assertDecimalStr("50650.0"),
      volume: assertDecimalStr("25.0"),
      isClosed: true,
    };
    feed.pushTick({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: resumedBar.tsEvent,
      tsAvailable: resumedBar.tsAvailable,
      bar: resumedBar,
      isBarClosed: true,
    });
    await vi.waitFor(async () => {
      const resumedTriggers = await daemon.core.listAlertTriggers(20);
      expect(resumedTriggers.filter((t) => t.alertId === "alert-health-pause-test")).toHaveLength(1);
    });
    expect(daemon.healthMonitor.getSummary().status).toBe("healthy");

    const recoveredMarketRes = await fetch(
      `${daemon.descriptor.baseUrl}/api/market-data?instrumentId=BINANCE:BTC-USDT-PERP&timeframe=1m&analysisMode=LIVE`,
      { headers: { authorization: `Bearer ${daemon.descriptor.tokens.EXTERNAL_AGENT}` } },
    );
    const recoveredMarket = (await recoveredMarketRes.json()) as Record<string, unknown>;
    expect("dataHealthNotice" in recoveredMarket).toBe(false);
  });

  it("flushes health.sqlite on shutdown, starts healthy on restart, and preserves resolved anomaly history", async () => {
    const dataDir = makeTempDir();
    // Must be >= demoBundle.cutoffTs (1_700_000_000_000 + 30m) so historical demo bars do not trigger DATA_FUTURE_EVENT_TS
    let clock = 1_700_002_000_000;
    const now = () => clock;

    const daemon1 = await startTalariaDaemon({
      dataDir,
      pluginsDir: WORKSPACE_PLUGINS_DIR,
      demoFixtures: true,
      demoFaultScenario: "venue_outage",
      port: 0,
      demoTickIntervalMs: 0,
      now,
    });

    // Verify venue_outage rolled up NET_VENUE_UNREACHABLE
    const activeBeforeStop = daemon1.healthMonitor.listAnomalies({ status: "active" });
    expect(activeBeforeStop.some((a) => a.code === "NET_VENUE_UNREACHABLE")).toBe(true);

    // Also inject and resolve a data integrity anomaly so resolved history persists too
    daemon1.demoFaults.inject("data_integrity_reject", { instrumentId: "OKX:BTC-USDT-PERP" });
    daemon1.demoFaults.recover("data_integrity_reject", { instrumentId: "OKX:BTC-USDT-PERP" });

    // Clean shutdown flushes async health writes to health.sqlite
    await daemon1.stop();

    // Restart daemon on the same dataDir -> clean healthy live state with prior active faults archived
    const daemon2 = await startTalariaDaemon({
      dataDir,
      pluginsDir: WORKSPACE_PLUGINS_DIR,
      demoFixtures: true,
      port: 0,
      demoTickIntervalMs: 0,
      now,
    });
    cleanups.push(() => daemon2.stop());

    const sysHealthRes = await fetch(`${daemon2.descriptor.baseUrl}/api/system/health`, {
      headers: { authorization: `Bearer ${daemon2.descriptor.tokens.HUMAN}` },
    });
    expect(sysHealthRes.status).toBe(200);
    const summaryAfterRestart = (await sysHealthRes.json()) as SystemHealthSummary;
    expect(summaryAfterRestart.status).toBe("healthy");
    expect(summaryAfterRestart.counts.activeTotal).toBe(0);
    expect(summaryAfterRestart.counts.resolvedTotal).toBeGreaterThanOrEqual(2);

    const activeRes = await fetch(
      `${daemon2.descriptor.baseUrl}/api/system/anomalies?status=active`,
      { headers: { authorization: `Bearer ${daemon2.descriptor.tokens.HUMAN}` } },
    );
    expect(activeRes.status).toBe(200);
    expect(await activeRes.json()).toEqual([]);

    const archivedVenueRes = await fetch(
      `${daemon2.descriptor.baseUrl}/api/system/anomalies?status=resolved&code=NET_VENUE_UNREACHABLE`,
      { headers: { authorization: `Bearer ${daemon2.descriptor.tokens.HUMAN}` } },
    );
    expect(archivedVenueRes.status).toBe(200);
    const archivedVenue = (await archivedVenueRes.json()) as SystemAnomalyRecord[];
    expect(archivedVenue).toHaveLength(1);
    expect(archivedVenue[0]!.venue).toBe("binance");
    expect(archivedVenue[0]!.resolutionReason).toBe("process_restarted");

    const resolvedRes = await fetch(
      `${daemon2.descriptor.baseUrl}/api/system/anomalies?status=resolved&instrumentId=OKX:BTC-USDT-PERP`,
      { headers: { authorization: `Bearer ${daemon2.descriptor.tokens.HUMAN}` } },
    );
    expect(resolvedRes.status).toBe(200);
    const resolvedAfterRestart = (await resolvedRes.json()) as SystemAnomalyRecord[];
    expect(resolvedAfterRestart.some((a) => a.code === "DATA_BAR_OHLC_INVALID")).toBe(true);
  });

  it("wires healthMonitor into live MultiVenueMarketFeed, resolves HTTP 418 on clean probe, and archives active faults on restart", async () => {
    const dataDir = makeTempDir();
    let clock = Date.UTC(2026, 0, 15, 12, 0, 0);
    const now = () => clock;

    const makeHeaders = () => ({
      get: () => null,
      entries: () => [][Symbol.iterator](),
    });

    const daemon1 = await startTalariaDaemon({
      dataDir,
      pluginsDir: WORKSPACE_PLUGINS_DIR,
      port: 0,
      now,
    });

    try {
      const feed1 = (daemon1.dataFoundation as unknown as { feed: unknown }).feed;
      expect(feed1).toBeInstanceOf(MultiVenueMarketFeed);
      const binanceFeed1 = (
        feed1 as unknown as { binanceFeed: { fetchFn: BinanceFetchLike } }
      ).binanceFeed;
      let banActive = true;
      binanceFeed1.fetchFn = async () => {
        if (banActive) {
          return {
            ok: false,
            status: 418,
            headers: makeHeaders(),
            json: async () => ({ msg: `IP banned until ${clock + 60_000}.` }),
            text: async () => `IP banned until ${clock + 60_000}.`,
            arrayBuffer: async () => new ArrayBuffer(0),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: makeHeaders(),
          json: async () => [
            [
              clock - 60_000,
              "50000",
              "50100",
              "49900",
              "50050",
              "5",
              clock - 1,
              "250000",
              10,
              "3",
              "150000",
              "0",
            ],
          ],
          text: async () => "[]",
          arrayBuffer: async () => new ArrayBuffer(0),
        };
      };

      const btcPerp1 = daemon1.dataFoundation.instruments.get("BINANCE:BTC-USDT-PERP")!;
      await expect(
        (feed1 as MultiVenueMarketFeed).fetchHistoricalBars(btcPerp1, "1m", { limit: 1 }),
      ).rejects.toThrow(/418/);

      const active418 = daemon1.healthMonitor.listAnomalies({
        code: "RATE_LIMIT_IP_BANNED",
        status: "active",
      });
      expect(active418).toHaveLength(1);
      expect(active418[0]?.severity).toBe("critical");

      clock += 61_000;
      banActive = false;
      const recoveredBars = await (feed1 as MultiVenueMarketFeed).fetchHistoricalBars(
        btcPerp1,
        "1m",
        { limit: 1 },
      );
      expect(recoveredBars).toHaveLength(1);

      clock += 30_000;
      daemon1.healthMonitor.tick();
      expect(
        daemon1.healthMonitor.listAnomalies({
          code: "RATE_LIMIT_IP_BANNED",
          status: "active",
        }),
      ).toHaveLength(0);
      expect(
        daemon1.healthMonitor.listAnomalies({
          code: "RATE_LIMIT_IP_BANNED",
          status: "resolved",
        }),
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            streamKey: "binance:fapi",
            resolutionReason: "clean_response",
          }),
        ]),
      );

      // Leave an active fault on shutdown -> next process archives it as process_restarted
      banActive = true;
      await expect(
        (feed1 as MultiVenueMarketFeed).fetchHistoricalBars(btcPerp1, "1m", { limit: 1 }),
      ).rejects.toThrow(/418/);
      expect(
        daemon1.healthMonitor.listAnomalies({
          code: "RATE_LIMIT_IP_BANNED",
          status: "active",
        }),
      ).toHaveLength(1);
    } finally {
      await daemon1.stop();
    }

    clock += 1_000;
    const daemon2 = await startTalariaDaemon({
      dataDir,
      pluginsDir: WORKSPACE_PLUGINS_DIR,
      port: 0,
      now,
    });
    cleanups.push(() => daemon2.stop());

    expect(daemon2.healthMonitor.getSummary().status).toBe("healthy");
    expect(daemon2.healthMonitor.listAnomalies({ status: "active" })).toHaveLength(0);
    expect(
      daemon2.healthMonitor.listAnomalies({
        code: "RATE_LIMIT_IP_BANNED",
        status: "resolved",
      }),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          streamKey: "binance:fapi",
          resolutionReason: "process_restarted",
        }),
      ]),
    );
  });
});
