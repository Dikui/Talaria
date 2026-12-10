/**
 * Integration & contract tests for PermissionGateway + GatewayServer background research scan jobs.
 * Provenance: Task 06 (research-panel), spec.md §3.4.
 * Scale: medium | Kind: spec
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord, type ResearchScanJobRecord, type ResearchScanJobSummary } from "@talaria/types";
import { FixtureMarketFeed, TalariaDataFoundation } from "@talaria/data-foundation";
import { DeterministicCore } from "@talaria/core";
import { PermissionGateway } from "../src/permission-gateway.js";
import { GatewayServer } from "../src/http-server.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-gw-research-jobs-"));
  tempDirs.push(dir);
  return dir;
}

function makeBar(idx: number, low: string, high: string, close: string): BarRecord {
  const tsEvent = 1_700_000_000_000 + idx * 60_000;
  return {
    instrumentId: "BTC-USDT-PERP",
    timeframe: "1m",
    tsEvent,
    tsAvailable: tsEvent + 60_000,
    open: assertDecimalStr(close),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("10"),
    isClosed: true,
  };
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

describe("Gateway background research scan jobs", () => {
  it("supports POST /api/research/jobs (202), GET list/detail, POST cancel, audits, and preserves POST /api/research/scan", async () => {
    const dir = makeTempDir();
    const baseTs = 1_700_000_000_000;
    const bars = Array.from({ length: 12 }, (_, i) =>
      makeBar(i, "49900", "50200", String(50000 + i * 10)),
    );
    let clock = baseTs + 900_000;
    const now = () => {
      clock += 100;
      return clock;
    };

    const feed = new FixtureMarketFeed({ bars });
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
      await dataFoundation.close();
    });

    // Unauthenticated rejected
    const unauthRes = await fetch(`${descriptor.baseUrl}/api/research/jobs`);
    expect(unauthRes.status).toBe(401);

    // Sync /api/research/scan remains 503 when researchScanner is omitted,
    // while background jobs use the auto-constructed ResearchJobManager
    const unconfiguredSyncRes = await fetch(`${descriptor.baseUrl}/api/research/scan`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.RESEARCH_SCRIPT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        startTs: baseTs,
        endTs: baseTs + 600_000,
        horizonBars: 2,
      }),
    });
    expect(unconfiguredSyncRes.status).toBe(503);

    // Submit 2-set background scan job -> 202
    const submitRes = await fetch(`${descriptor.baseUrl}/api/research/jobs`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        startTs: baseTs,
        endTs: baseTs + 600_000,
        horizonBars: 2,
        warmupBars: 2,
        parameterSets: [{ label: "Set 1" }, { label: "Set 2" }],
      }),
    });
    expect(submitRes.status).toBe(202);
    const created = (await submitRes.json()) as ResearchScanJobRecord;
    expect(created.jobId).toMatch(/^scan-/);
    expect(created.progress.totalSets).toBe(2);

    // Poll until completed
    let latest = created;
    for (let i = 0; i < 60; i += 1) {
      if (latest.status === "completed" || latest.status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 15));
      const detailRes = await fetch(`${descriptor.baseUrl}/api/research/jobs/${created.jobId}`, {
        headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` },
      });
      expect(detailRes.status).toBe(200);
      latest = (await detailRes.json()) as ResearchScanJobRecord;
    }
    expect(latest.status).toBe("completed");
    expect(latest.sets).toHaveLength(2);
    expect(latest.progress.percent).toBe(100);

    // List jobs
    const listRes = await fetch(`${descriptor.baseUrl}/api/research/jobs?limit=5`, {
      headers: { authorization: `Bearer ${descriptor.tokens.RESEARCH_SCRIPT}` },
    });
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as ResearchScanJobSummary[];
    expect(list.some((j) => j.jobId === created.jobId)).toBe(true);

    // Cancel unknown job -> 404 + DENY audit
    const cancelMissingRes = await fetch(
      `${descriptor.baseUrl}/api/research/jobs/nonexistent/cancel`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${descriptor.tokens.HUMAN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      },
    );
    expect(cancelMissingRes.status).toBe(404);

    // Cancel existing job (idempotent)
    const cancelDoneRes = await fetch(
      `${descriptor.baseUrl}/api/research/jobs/${created.jobId}/cancel`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${descriptor.tokens.HUMAN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      },
    );
    expect(cancelDoneRes.status).toBe(200);
    const cancelledBody = (await cancelDoneRes.json()) as ResearchScanJobRecord;
    expect(cancelledBody.jobId).toBe(created.jobId);

    // Audit trail recorded ALLOW + DENY for research.scan
    const auditsRes = await fetch(`${descriptor.baseUrl}/api/audit?limit=30`, {
      headers: { authorization: `Bearer ${descriptor.tokens.HUMAN}` },
    });
    expect(auditsRes.status).toBe(200);
    const audits = (await auditsRes.json()) as Array<{
      action: string;
      decision: string;
      resource: string;
    }>;
    expect(
      audits.some(
        (a) =>
          a.action === "research.scan" &&
          a.decision === "ALLOW" &&
          a.resource === `research:job:${created.jobId}`,
      ),
    ).toBe(true);
    expect(
      audits.some(
        (a) =>
          a.action === "research.scan" &&
          a.decision === "DENY" &&
          a.resource === "research:job:nonexistent",
      ),
    ).toBe(true);
  });

  // Provenance: Ticket 04, ADR-0011 | Scale: medium | Kind: spec
  it("POST /api/research/jobs accepts and forwards indicatorConditions to ResearchJobManager", async () => {
    const dir = makeTempDir();
    const baseTs = 1_700_000_000_000;
    const bars = Array.from({ length: 12 }, (_, i) =>
      makeBar(i, "49900", "50200", String(50000 + i * 10)),
    );
    let clock = baseTs + 900_000;
    const now = () => {
      clock += 100;
      return clock;
    };

    const feed = new FixtureMarketFeed({ bars });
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
      await dataFoundation.close();
    });

    const submitRes = await fetch(`${descriptor.baseUrl}/api/research/jobs`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        startTs: baseTs,
        endTs: baseTs + 600_000,
        horizonBars: 2,
        warmupBars: 2,
        indicatorConditions: [
          {
            kind: "indicator_condition",
            lhs: {
              kind: "series",
              pluginId: "classic.ema",
              seriesKey: "ema",
              params: { length: 5 },
            },
            op: "cross_above",
            rhs: {
              kind: "series",
              pluginId: "classic.ema",
              seriesKey: "ema",
              params: { length: 10 },
            },
            evaluationMode: "on_bar_close",
          },
        ],
      }),
    });
    expect(submitRes.status).toBe(202);
    const created = (await submitRes.json()) as ResearchScanJobRecord;
    expect(created.request.indicatorConditions).toHaveLength(1);

    // Invalid evaluationMode must be rejected with 400 BAD_REQUEST
    const badRes = await fetch(`${descriptor.baseUrl}/api/research/jobs`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.tokens.HUMAN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        startTs: baseTs,
        endTs: baseTs + 600_000,
        indicatorConditions: [
          {
            kind: "indicator_condition",
            lhs: { kind: "price", field: "close" },
            op: "gt",
            rhs: { kind: "constant", value: "50000" },
            evaluationMode: "on_tick",
          },
        ],
      }),
    });
    expect(badRes.status).toBe(400);
  });
});
