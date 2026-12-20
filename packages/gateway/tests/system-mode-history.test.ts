/**
 * Integration tests for SystemTradingMode append-only transition history and
 * Permission Gateway GET /api/system/mode-history (clamping, fallback, authz, audit).
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord, type SystemTradingModeInterval } from "@talaria/types";
import { FixtureMarketFeed, TalariaDataFoundation } from "@talaria/data-foundation";
import { DeterministicCore } from "@talaria/core";
import { PermissionGateway } from "../src/permission-gateway.js";
import { GatewayServer } from "../src/http-server.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-mode-hist-"));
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

function makeBar(tsEvent: number, close: string): BarRecord {
  return {
    instrumentId: "BTC-USDT-PERP",
    timeframe: "1m",
    tsEvent,
    tsAvailable: tsEvent + 60_000,
    open: assertDecimalStr(close),
    high: assertDecimalStr(close),
    low: assertDecimalStr(close),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("10"),
    isClosed: true,
  };
}

async function setupEnv() {
  const dir = makeTempDir();
  const baseTs = 1_700_000_000_000;
  let clock = baseTs;
  const now = () => {
    clock += 10_000;
    return clock;
  };
  const feed = new FixtureMarketFeed({
    bars: [makeBar(baseTs, "50000"), makeBar(baseTs + 60_000, "50100")],
  });
  const dataFoundation = new TalariaDataFoundation({ dataDir: dir, feed, now });
  await dataFoundation.backfill({ instrumentId: "BTC-USDT-PERP", timeframe: "1m" });

  const core = new DeterministicCore({
    dataFoundation,
    dbPath: path.join(dir, "core_state.sqlite"),
    now,
  });
  const gateway = new PermissionGateway({
    dataFoundation,
    core,
    dbPath: path.join(dir, "gateway.sqlite"),
    now,
  });
  const server = new GatewayServer({
    gateway,
    dataDir: dir,
    port: 0,
    now,
  });
  const descriptor = await server.start();

  cleanups.push(async () => {
    await server.stop();
    gateway.close();
    core.close();
  });

  return { baseTs, core, gateway, descriptor, setClock: (v: number) => (clock = v) };
}

describe("SystemTradingMode history and GET /api/system/mode-history", () => {
  it("falls back to current mode when history is empty and enforces authz/validation/audit", async () => {
    const { baseTs, gateway, descriptor } = await setupEnv();
    const fromTs = baseTs;
    const toTs = baseTs + 60_000;

    // Unauthenticated request -> 401 + DENY audit
    const unauth = await fetch(
      `${descriptor.baseUrl}/api/system/mode-history?fromTs=${fromTs}&toTs=${toTs}`,
    );
    expect(unauth.status).toBe(401);

    // Invalid window -> 400 + DENY audit
    const badRange = await fetch(
      `${descriptor.baseUrl}/api/system/mode-history?fromTs=${toTs}&toTs=${fromTs}`,
      {
        headers: {
          authorization: `Bearer ${descriptor.tokens.HUMAN}`,
          "x-talaria-actor": "human:reviewer",
        },
      },
    );
    expect(badRange.status).toBe(400);

    // Empty history synthesizes single interval from current mode without throwing.
    const res = await fetch(
      `${descriptor.baseUrl}/api/system/mode-history?fromTs=${fromTs}&toTs=${toTs}`,
      {
        headers: {
          authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
          "x-talaria-actor": "agent:observer",
        },
      },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as SystemTradingModeInterval[];
    expect(body).toEqual([
      {
        mode: "ANALYSIS_ONLY",
        startTs: fromTs,
        endTs: toTs,
        reason: "Current system mode (no transition history)",
        actorId: "system",
      },
    ]);

    const audits = gateway.store.listAuditRecords({ limit: 20 });
    expect(
      audits.some((a) => a.resource === "system:mode_history" && a.decision === "DENY"),
    ).toBe(true);
    expect(
      audits.some(
        (a) =>
          a.resource === "system:mode_history" &&
          a.decision === "ALLOW" &&
          a.principal === "EXTERNAL_AGENT",
      ),
    ).toBe(true);
  });

  it("records manual mode changes, latching stop, and release stop with clamped interval queries", async () => {
    const { core, descriptor, setClock } = await setupEnv();
    const humanHeaders = {
      authorization: `Bearer ${descriptor.tokens.HUMAN}`,
      "content-type": "application/json",
      "x-talaria-actor": "human:ops",
    };
    const agentHeaders = {
      authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}`,
      "content-type": "application/json",
      "x-talaria-actor": "agent:sentinel",
    };

    const t0 = 1_700_100_000_000;
    setClock(t0); // next now() returns t0 + 10_000
    const modeRes = await fetch(`${descriptor.baseUrl}/api/system/mode`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({ mode: "ACTIVE", reason: "Start session" }),
    });
    expect(modeRes.status).toBe(200);

    setClock(t0 + 50_000);
    const stopRes = await fetch(`${descriptor.baseUrl}/api/system/latching-stop`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({ reason: "Feed anomaly detected" }),
    });
    expect(stopRes.status).toBe(200);

    setClock(t0 + 110_000);
    const releaseRes = await fetch(`${descriptor.baseUrl}/api/system/release-stop`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({}),
    });
    expect(releaseRes.status).toBe(200);

    const history = await core.listSystemModeHistory();
    expect(history).toHaveLength(3);
    expect(history.map((h) => ({ from: h.fromMode, to: h.toMode, reason: h.reason }))).toEqual([
      { from: "ANALYSIS_ONLY", to: "ACTIVE", reason: "Start session" },
      { from: "ACTIVE", to: "LATCHED_STOP", reason: "Feed anomaly detected" },
      { from: "LATCHED_STOP", to: "ANALYSIS_ONLY", reason: "Human released latching stop" },
    ]);

    const tActive = history[0]!.changedTs;
    const tStop = history[1]!.changedTs;
    const tRelease = history[2]!.changedTs;
    const qFrom = tActive - 30_000;
    const qTo = tRelease + 30_000;

    const queryRes = await fetch(
      `${descriptor.baseUrl}/api/system/mode-history?fromTs=${qFrom}&toTs=${qTo}`,
      { headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` } },
    );
    expect(queryRes.status).toBe(200);
    const intervals = (await queryRes.json()) as SystemTradingModeInterval[];
    expect(intervals).toEqual([
      {
        mode: "ANALYSIS_ONLY",
        startTs: qFrom,
        endTs: tActive,
        reason: `Initial mode prior to transition at ${tActive}`,
        actorId: "system",
      },
      {
        mode: "ACTIVE",
        startTs: tActive,
        endTs: tStop,
        reason: "Start session",
        actorId: history[0]!.actorId,
      },
      {
        mode: "LATCHED_STOP",
        startTs: tStop,
        endTs: tRelease,
        reason: "Feed anomaly detected",
        actorId: history[1]!.actorId,
      },
      {
        mode: "ANALYSIS_ONLY",
        startTs: tRelease,
        endTs: qTo,
        reason: "Human released latching stop",
        actorId: history[2]!.actorId,
      },
    ]);
  });

  it("synthesizes current mode when core does not implement getSystemModeIntervals", async () => {
    const dir = makeTempDir();
    const baseTs = 1_700_000_000_000;
    const dataFoundation = new TalariaDataFoundation({
      dataDir: dir,
      feed: new FixtureMarketFeed({ bars: [makeBar(baseTs, "50000")] }),
      now: () => baseTs,
    });
    const core = new DeterministicCore({
      dataFoundation,
      dbPath: path.join(dir, "core_state.sqlite"),
      now: () => baseTs,
    });
    const shimCore = Object.assign(Object.create(core), {
      getSystemModeIntervals: undefined,
    });
    const gateway = new PermissionGateway({
      dataFoundation,
      core: shimCore,
      dbPath: path.join(dir, "gateway.sqlite"),
      now: () => baseTs + 5_000,
    });

    const intervals = await gateway.getSystemModeIntervals(
      { principal: "HUMAN", actorId: "human:test" },
      { fromTs: baseTs, toTs: baseTs + 5_000 },
    );
    expect(intervals).toEqual([
      {
        mode: "ANALYSIS_ONLY",
        startTs: baseTs,
        endTs: baseTs + 5_000,
        reason: "Current system mode (no transition history)",
        actorId: "system",
      },
    ]);

    gateway.close();
    core.close();
  });
});
