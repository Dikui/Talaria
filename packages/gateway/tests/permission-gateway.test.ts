/**
 * Contract tests for PermissionGateway hard gates, draft promotion, audit logging, and latching stop.
 * Provenance: Ticket 04, docs/architecture.md §4.3, GLOSSARY.md (Proposal Draft, Audit Record, Latching Stop).
 * Scale: medium | Kind: spec
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type ChartOverlay,
  type ChartOverlayGeometry,
  type DataFoundationPort,
  type DownloadJob,
  type LocalDatasetSummary,
  type MarketTickEvent,
} from "@talaria/types";
import {
  BINANCE_EXCHANGE_MARKETS,
  FixtureMarketFeed,
  TalariaDataFoundation,
} from "@talaria/data-foundation";
import { DeterministicCore } from "@talaria/core";
import {
  GatewayError,
  PermissionGateway,
  type GatewayCallerContext,
  type GatewayHistoricalScanRequest,
} from "../src/permission-gateway.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-gateway-test-"));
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

function makeBar(tsEvent: number, low: string, high: string, close: string): BarRecord {
  return {
    instrumentId: "BTC-USDT-PERP",
    timeframe: "1m",
    tsEvent,
    tsAvailable: tsEvent + 60_000,
    open: assertDecimalStr(close),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("10.000"),
    isClosed: true,
  };
}

async function setupGateway(options?: {
  maxPendingDraftsPerInstrument?: number;
  focusHistoryWarmupTimeoutMs?: number;
  withScanner?: boolean;
  disableExecution?: boolean;
  dataFoundationOverrides?: Partial<DataFoundationPort>;
}) {
  const dir = makeTempDir();
  const baseTs = 1_700_000_000_000;
  const bars: BarRecord[] = [
    makeBar(baseTs, "49800.0", "50200.0", "50000.0"),
    makeBar(baseTs + 60_000, "49900.0", "50500.0", "50300.0"),
    makeBar(baseTs + 120_000, "50100.0", "50800.0", "50600.0"),
  ];
  const feed = new FixtureMarketFeed({ bars });
  let nowTs = baseTs + 300_000;
  const now = () => {
    nowTs += 1_000;
    return nowTs;
  };

  const baseDataFoundation = new TalariaDataFoundation({
    dataDir: dir,
    feed,
    now,
  });
  await baseDataFoundation.backfill({
    instrumentId: "BTC-USDT-PERP",
    timeframe: "1m",
  });
  const dataFoundation: DataFoundationPort = options?.dataFoundationOverrides
    ? Object.assign(Object.create(baseDataFoundation), options.dataFoundationOverrides)
    : baseDataFoundation;

  const core = new DeterministicCore({
    dataFoundation,
    dbPath: path.join(dir, "core_state.sqlite"),
    ...(options?.disableExecution ? { execution: { enabled: false } } : {}),
    now,
  });

  const scanRequests: GatewayHistoricalScanRequest[] = [];
  const gateway = new PermissionGateway({
    dataFoundation,
    core,
    dbPath: path.join(dir, "gateway.sqlite"),
    maxPendingDraftsPerInstrument: options?.maxPendingDraftsPerInstrument,
    focusHistoryWarmupTimeoutMs: options?.focusHistoryWarmupTimeoutMs,
    now,
    ...(options?.withScanner
      ? {
          researchScanner: {
            async runHistoricalScan(req) {
              scanRequests.push(req);
              return { status: "ok", instrumentId: req.instrumentId, matches: 2 };
            },
          },
        }
      : {}),
  });

  cleanups.push(async () => {
    gateway.close();
    core.close();
    await baseDataFoundation.close();
  });

  const snapshot = await gateway.freezeSnapshot(
    { principal: "EXTERNAL_AGENT", actorId: "agent-1" },
    {
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      cutoffTs: baseTs + 240_000,
      limitBars: 10,
      includeDerivatives: false,
    },
    "AGENT_PROPOSAL",
  );

  return { gateway, core, dataFoundation: baseDataFoundation, snapshot, scanRequests, baseTs };
}

const HUMAN_CTX: GatewayCallerContext = { principal: "HUMAN", actorId: "trader-1" };
const AGENT_CTX: GatewayCallerContext = { principal: "EXTERNAL_AGENT", actorId: "claude-mcp" };
const SCRIPT_CTX: GatewayCallerContext = { principal: "RESEARCH_SCRIPT", actorId: "scan-cli" };

describe("PermissionGateway", () => {
  it("keeps the latest chart focus when an earlier history warmup finishes last", async () => {
    let release!: () => void;
    const pendingHistory = new Promise<void>((resolve) => { release = resolve; });
    const { gateway, core } = await setupGateway({
      dataFoundationOverrides: {
        async ensureRecentHistory(_, timeframe) {
          if (timeframe === "15m") await pendingHistory;
        },
      },
    });
    const instrumentId = "BTC-USDT-PERP";
    const earlier = gateway.setFocusedStreams(HUMAN_CTX, {
      targets: [{ instrumentId, timeframe: "15m" }],
    });
    await gateway.setFocusedStreams(HUMAN_CTX, {
      targets: [{ instrumentId, timeframe: "30m" }],
    });
    release();
    await earlier;
    expect(core.getManagedStreamKeys()).toContain(instrumentId + ":30m");
    expect(core.getManagedStreamKeys()).not.toContain(instrumentId + ":15m");
  });

  it("applies core focus immediately without blocking on a slow ensureRecentHistory warmup", async () => {
    let releaseWarmup!: () => void;
    const slowWarmup = new Promise<void>((resolve) => {
      releaseWarmup = resolve;
    });
    const { gateway, core } = await setupGateway({
      dataFoundationOverrides: {
        async ensureRecentHistory() {
          await slowWarmup;
        },
      },
      focusHistoryWarmupTimeoutMs: 40,
    });
    const instrumentId = "BTC-USDT-PERP";
    const startedAt = Date.now();
    await gateway.setFocusedStreams(HUMAN_CTX, {
      targets: [{ instrumentId, timeframe: "30m" }],
    });
    const elapsedMs = Date.now() - startedAt;
    expect(elapsedMs).toBeLessThan(1_000);
    expect(core.getManagedStreamKeys()).toContain(`${instrumentId}:30m`);
    releaseWarmup();
  });

  it("aborts superseded focus warmup immediately without overwriting newer audit, and drains warmup on dispose and close()+dispose()", async () => {
    const signals: AbortSignal[] = [];
    let releaseFirst!: () => void;
    let firstEntered!: () => void;
    const firstEnteredPromise = new Promise<void>((r) => { firstEntered = r; });
    let thirdEntered!: () => void;
    const thirdEnteredPromise = new Promise<void>((r) => { thirdEntered = r; });
    let disposedDuringWarmup = false;
    let warmupCleanupDone = false;
    const { gateway, core } = await setupGateway({
      dataFoundationOverrides: {
        async ensureRecentHistory(_id, tf, _limit, options) {
          if (options?.signal) {
            signals.push(options.signal as AbortSignal);
          }
          if (tf === "15m") {
            firstEntered();
            await new Promise<void>((resolve) => {
              releaseFirst = resolve;
              options?.signal?.addEventListener?.("abort", () => resolve(), { once: true });
            });
          } else if (tf === "1h") {
            thirdEntered();
            await new Promise<void>((resolve) => {
              options?.signal?.addEventListener?.(
                "abort",
                () => {
                  disposedDuringWarmup = true;
                  setTimeout(() => {
                    warmupCleanupDone = true;
                    resolve();
                  }, 20);
                },
                { once: true },
              );
            });
          }
        },
      },
      focusHistoryWarmupTimeoutMs: 5_000,
    });
    const instrumentId = "BTC-USDT-PERP";
    const first = gateway.setFocusedStreams(HUMAN_CTX, {
      targets: [{ instrumentId, timeframe: "15m" }],
    });
    await firstEnteredPromise;
    const startedSecond = Date.now();
    await gateway.setFocusedStreams(HUMAN_CTX, {
      targets: [{ instrumentId, timeframe: "30m" }],
    });
    await first;
    releaseFirst?.();
    expect(Date.now() - startedSecond).toBeLessThan(1_000);
    expect(signals[0]?.aborted).toBe(true);
    expect(core.getManagedStreamKeys()).toContain(`${instrumentId}:30m`);
    const audits = await gateway.listAuditRecords(HUMAN_CTX, { limit: 10 });
    const focusAudits = audits.filter((a) => a.resource === "streams:focus");
    expect(focusAudits.some((a) => a.reason?.includes("Superseded by a newer focus request"))).toBe(true);
    expect(focusAudits.some((a) => a.reason?.includes("15m"))).toBe(false);

    // close() followed by await dispose() aborts and drains 20ms async warmup cleanup before returning
    const pendingThird = gateway.setFocusedStreams(HUMAN_CTX, {
      targets: [{ instrumentId, timeframe: "1h" }],
    });
    await thirdEnteredPromise;
    gateway.close();
    await gateway.dispose();
    await pendingThird;
    expect(disposedDuringWarmup).toBe(true);
    expect(warmupCleanupDone).toBe(true);
  });

  it("records ALLOW and DENY audit records synchronously for every request", async () => {
    const { gateway } = await setupGateway();

    // EXTERNAL_AGENT cannot write HUMAN overlays (cross-source / forbidden source -> DENY audit)
    await expect(
      gateway.upsertOverlay(AGENT_CTX, {
        overlayId: "ov-illegit",
        instrumentId: "BTC-USDT-PERP",
        kind: "key_level",
        source: "HUMAN",
        title: "Illegal source spoof",
        geometry: {
          kind: "key_level",
          price: assertDecimalStr("50000.0"),
          startTs: 1_700_000_000_000,
        },
        lineage: [],
        createdTs: 1_700_000_000_000,
        updatedTs: 1_700_000_000_000,
        active: true,
      }),
    ).rejects.toThrow(GatewayError);

    const audits = await gateway.listAuditRecords(HUMAN_CTX);
    expect(audits.some((r) => r.decision === "DENY" && r.principal === "EXTERNAL_AGENT" && r.action === "overlay.write")).toBe(true);
    expect(audits.some((r) => r.decision === "ALLOW" && r.principal === "EXTERNAL_AGENT" && r.action === "snapshot.read")).toBe(true);
  });

  it("enforces ProposalDraft hard gates: snapshot existence, evidenceRefs, tick alignment, plausible bounds, and quota", async () => {
    const { gateway, snapshot, baseTs } = await setupGateway({ maxPendingDraftsPerInstrument: 2 });

    const validGeometry: ChartOverlayGeometry = {
      kind: "key_level",
      price: assertDecimalStr("50200.0"),
      startTs: baseTs,
    };

    // 1. Missing snapshotId in DataFoundation
    await expect(
      gateway.submitDraft(AGENT_CTX, {
        instrumentId: "BTC-USDT-PERP",
        snapshotId: "snap-missing",
        kind: "chart_overlay",
        title: "Level",
        rationale: "Test",
        evidenceRefs: ["bar:1"],
        payload: validGeometry,
      }),
    ).rejects.toThrow(/snapshot/i);

    // 2. Empty evidenceRefs
    await expect(
      gateway.submitDraft(AGENT_CTX, {
        instrumentId: "BTC-USDT-PERP",
        snapshotId: snapshot.snapshotId,
        kind: "chart_overlay",
        title: "Level",
        rationale: "Test",
        evidenceRefs: [],
        payload: validGeometry,
      }),
    ).rejects.toThrow(/evidence/i);

    // 3. Unaligned tickSize (BTC-USDT-PERP priceTick is 0.1)
    await expect(
      gateway.submitDraft(AGENT_CTX, {
        instrumentId: "BTC-USDT-PERP",
        snapshotId: snapshot.snapshotId,
        kind: "chart_overlay",
        title: "Bad Tick",
        rationale: "Unaligned",
        evidenceRefs: ["snap#1"],
        payload: {
          kind: "key_level",
          price: assertDecimalStr("50200.05"),
          startTs: baseTs,
        },
      }),
    ).rejects.toThrow(/tick/i);

    // 4. Non-positive or out-of-bounds price ("0" and "999999999")
    await expect(
      gateway.submitDraft(AGENT_CTX, {
        instrumentId: "BTC-USDT-PERP",
        snapshotId: snapshot.snapshotId,
        kind: "chart_overlay",
        title: "Zero",
        rationale: "Zero price",
        evidenceRefs: ["snap#1"],
        payload: {
          kind: "key_level",
          price: assertDecimalStr("0"),
          startTs: baseTs,
        },
      }),
    ).rejects.toThrow(/positive|bounds/i);

    await expect(
      gateway.submitDraft(AGENT_CTX, {
        instrumentId: "BTC-USDT-PERP",
        snapshotId: snapshot.snapshotId,
        kind: "chart_overlay",
        title: "Absurd",
        rationale: "Too high",
        evidenceRefs: ["snap#1"],
        payload: {
          kind: "key_level",
          price: assertDecimalStr("999999999"),
          startTs: baseTs,
        },
      }),
    ).rejects.toThrow(/bounds/i);

    // 5. Quota enforcement (maxPendingDraftsPerInstrument = 2)
    await gateway.submitDraft(AGENT_CTX, {
      instrumentId: "BTC-USDT-PERP",
      snapshotId: snapshot.snapshotId,
      kind: "chart_overlay",
      title: "Valid 1",
      rationale: "Swing high",
      evidenceRefs: ["snap#1"],
      payload: validGeometry,
    });
    await gateway.submitDraft(AGENT_CTX, {
      instrumentId: "BTC-USDT-PERP",
      snapshotId: snapshot.snapshotId,
      kind: "market_brief",
      title: "Brief 2",
      rationale: "Momentum",
      evidenceRefs: ["snap#2"],
      payload: { summary: "Bullish structure", keyFindings: ["Higher low"] },
    });
    await expect(
      gateway.submitDraft(AGENT_CTX, {
        instrumentId: "BTC-USDT-PERP",
        snapshotId: snapshot.snapshotId,
        kind: "chart_overlay",
        title: "Over Quota 3",
        rationale: "Should fail",
        evidenceRefs: ["snap#3"],
        payload: validGeometry,
      }),
    ).rejects.toThrow(/quota/i);
  });

  it("allows ONLY HUMAN to review drafts and promotes approved chart_overlay into DeterministicCore with source and lineage", async () => {
    const { gateway, core, snapshot, baseTs } = await setupGateway();

    const draft = await gateway.submitDraft(AGENT_CTX, {
      instrumentId: "BTC-USDT-PERP",
      snapshotId: snapshot.snapshotId,
      source: "AI",
      kind: "chart_overlay",
      title: "AI Support",
      rationale: "Confirmed sweep",
      evidenceRefs: ["snap#0"],
      payload: {
        kind: "key_level",
        price: assertDecimalStr("50100.0"),
        startTs: baseTs,
      },
    });

    await expect(
      gateway.reviewDraft(AGENT_CTX, draft.draftId, { decision: "APPROVED" }),
    ).rejects.toThrow(GatewayError);

    await expect(
      gateway.reviewDraft(SCRIPT_CTX, draft.draftId, { decision: "REJECTED" }),
    ).rejects.toThrow(GatewayError);

    const reviewed = await gateway.reviewDraft(HUMAN_CTX, draft.draftId, {
      decision: "APPROVED",
      reviewNote: "Looks clean",
    });

    expect(reviewed.draft.status).toBe("APPROVED");
    expect(reviewed.promotedOverlay).toBeDefined();
    expect(reviewed.promotedOverlay?.source).toBe("AI");
    expect(reviewed.promotedOverlay?.snapshotId).toBe(snapshot.snapshotId);
    expect(reviewed.promotedOverlay?.lineage[0]?.parentOverlayId).toBe(draft.draftId);
    expect(reviewed.promotedOverlay?.lineage[0]?.rootOverlayId).toBe(draft.draftId);

    const coreOverlays = await core.listOverlays("BTC-USDT-PERP");
    expect(coreOverlays.some((ov) => ov.overlayId === reviewed.promotedOverlay?.overlayId)).toBe(true);
  });

  it("blocks approving trade_plan drafts when Phase-1 disabled seam is configured", async () => {
    const { gateway, snapshot, baseTs } = await setupGateway({ disableExecution: true });

    const tradeDraft = await gateway.submitDraft(AGENT_CTX, {
      instrumentId: "BTC-USDT-PERP",
      snapshotId: snapshot.snapshotId,
      kind: "trade_plan",
      title: "Long setup",
      rationale: "Breakout",
      evidenceRefs: ["snap#1"],
      payload: {
        instrumentId: "BTC-USDT-PERP",
        direction: "long",
        entryType: "MARKET",
        entryPrice: "50600",
        stopLossPrice: "49800",
        sizingMode: "r_unit",
        rUnitPct: "1",
        validUntilTs: baseTs + 1_000_000,
      },
    });

    await expect(
      gateway.reviewDraft(HUMAN_CTX, tradeDraft.draftId, { decision: "APPROVED" }),
    ).rejects.toThrow(/PHASE1_EXECUTION_DISABLED|disabled/i);

    const stillPending = (await gateway.listDrafts(HUMAN_CTX)).find(
      (d) => d.draftId === tradeDraft.draftId,
    );
    expect(stillPending?.status).toBe("PENDING_REVIEW");
  });

  it("wires HistoricalScanHandler and rejects when not configured; enforces LatchingStop asymmetry", async () => {
    const unconfigured = await setupGateway({ withScanner: false });
    await expect(
      unconfigured.gateway.runHistoricalScan(SCRIPT_CTX, {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        startTs: unconfigured.baseTs,
        endTs: unconfigured.baseTs + 120_000,
      }),
    ).rejects.toThrow(/not configured/i);

    const configured = await setupGateway({ withScanner: true });
    const scanResult = await configured.gateway.runHistoricalScan(SCRIPT_CTX, {
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      startTs: configured.baseTs,
      endTs: configured.baseTs + 120_000,
    });
    expect(scanResult).toEqual({ status: "ok", instrumentId: "BTC-USDT-PERP", matches: 2 });
    expect(configured.scanRequests).toHaveLength(1);

    // SCRIPT cannot latch stop, AGENT can latch stop, ONLY HUMAN can release
    await expect(
      configured.gateway.triggerLatchingStop(SCRIPT_CTX, "script stop"),
    ).rejects.toThrow(GatewayError);

    await configured.gateway.triggerLatchingStop(AGENT_CTX, "volatility spike");
    expect((await configured.gateway.getSystemState(HUMAN_CTX)).mode).toBe("LATCHED_STOP");

    await expect(configured.gateway.releaseLatchingStop(AGENT_CTX)).rejects.toThrow(GatewayError);
    expect((await configured.gateway.getSystemState(HUMAN_CTX)).mode).toBe("LATCHED_STOP");

    await configured.gateway.releaseLatchingStop(HUMAN_CTX);
    expect((await configured.gateway.getSystemState(HUMAN_CTX)).mode).toBe("ANALYSIS_ONLY");
  });

  it("denies non-HUMAN persistOverlays=true on computeChartState and rejects chart_overlay drafts on empty snapshots", async () => {
    const { gateway, baseTs } = await setupGateway();

    await expect(
      gateway.computeChartState(AGENT_CTX, {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: baseTs + 120_000,
        options: { persistOverlays: true },
      }),
    ).rejects.toThrow(GatewayError);

    const emptySnap = await gateway.freezeSnapshot(
      AGENT_CTX,
      {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: baseTs - 1_000,
        limitBars: 10,
        includeDerivatives: false,
      },
      "AGENT_PROPOSAL",
    );
    expect(emptySnap.barCount).toBe(0);

    await expect(
      gateway.submitDraft(AGENT_CTX, {
        instrumentId: "BTC-USDT-PERP",
        snapshotId: emptySnap.snapshotId,
        kind: "chart_overlay",
        title: "Unbounded",
        rationale: "Empty snapshot",
        evidenceRefs: ["snap#empty"],
        payload: {
          kind: "key_level",
          price: assertDecimalStr("999999999.0"),
          startTs: baseTs,
        },
      }),
    ).rejects.toThrow(/empty snapshot/i);
  });

  it("enforces HUMAN-only pinned-collector mutations with AuditRecords", async () => {
    const { gateway } = await setupGateway();

    expect(await gateway.listPinnedCollectors(AGENT_CTX)).toEqual({ instrumentIds: [] });

    await expect(
      gateway.setPinnedCollectors(SCRIPT_CTX, { instrumentIds: ["OKX:BTC-USDT-PERP"] }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });

    const agentPinned = await gateway.setPinnedCollectors(AGENT_CTX, {
      instrumentIds: ["OKX:BTC-USDT-PERP"],
    });
    expect(agentPinned).toEqual({ instrumentIds: ["OKX:BTC-USDT-PERP"] });

    const saved = await gateway.setPinnedCollectors(HUMAN_CTX, {
      instrumentIds: ["OKX:BTC-USDT-PERP"],
    });
    expect(saved).toEqual({ instrumentIds: ["OKX:BTC-USDT-PERP"] });
    expect(await gateway.listPinnedCollectors(SCRIPT_CTX)).toEqual({
      instrumentIds: ["OKX:BTC-USDT-PERP"],
    });

    await expect(
      gateway.setPinnedCollectors(HUMAN_CTX, {
        instrumentIds: ["OKX:BTC-USDT-SPOT"],
      }),
    ).rejects.toThrow(GatewayError);

    const tooMany = Array.from({ length: 11 }, (_, i) => `INST-${i}`);
    await expect(
      gateway.setPinnedCollectors(HUMAN_CTX, { instrumentIds: tooMany }),
    ).rejects.toThrow(GatewayError);

    const audits = await gateway.listAuditRecords(HUMAN_CTX, { limit: 20 });
    expect(
      audits.some(
        (a) =>
          a.principal === "RESEARCH_SCRIPT" &&
          a.action === "watchlist.write" &&
          a.resource === "streams:pinned" &&
          a.decision === "DENY",
      ),
    ).toBe(true);
    expect(
      audits.some(
        (a) =>
          a.principal === "EXTERNAL_AGENT" &&
          a.action === "watchlist.write" &&
          a.resource === "streams:pinned" &&
          a.decision === "ALLOW",
      ),
    ).toBe(true);
    expect(
      audits.some(
        (a) =>
          a.principal === "HUMAN" &&
          a.action === "watchlist.write" &&
          a.resource === "streams:pinned" &&
          a.decision === "ALLOW",
      ),
    ).toBe(true);
  });

  it("lists local datasets and enforces HUMAN-only incremental sync with validation and AuditRecords", async () => {
    const sampleDatasets: LocalDatasetSummary[] = [
      {
        instrumentId: "BTC-USDT-PERP",
        venue: "okx",
        contractType: "perpetual",
        timeframes: [
          {
            timeframe: "1m",
            earliestBarTs: 1_700_000_000_000,
            latestBarTs: 1_700_000_120_000,
            barCount: 3,
            gapWindows: [{ startTs: 1_700_000_060_000, endTs: 1_700_000_120_000 }],
          },
        ],
        hasDerivatives: false,
        bytesOnDisk: 4096,
        hasGaps: true,
      },
    ];
    const sampleJob: DownloadJob = {
      jobId: "dl-sync-1",
      venue: "okx",
      instrumentId: "BTC-USDT-PERP",
      timeframes: ["1m"],
      includeDerivatives: false,
      rangePreset: "incremental",
      startTs: 1_700_000_060_000,
      endTs: 1_700_000_300_000,
      state: "QUEUED",
      progressPct: 0,
      barsDownloaded: 0,
      derivativesDownloaded: 0,
      coverage: { bytesOnDisk: 4096 },
      createdTs: 1_700_000_300_000,
      updatedTs: 1_700_000_300_000,
    };
    const receivedInputs: Array<unknown> = [];
    const { gateway } = await setupGateway({
      dataFoundationOverrides: {
        async listLocalDatasets() {
          return sampleDatasets;
        },
        async syncLocalDatasets(input) {
          receivedInputs.push(input);
          if (input?.instrumentId === "UNKNOWN:INST") {
            throw new Error("Unknown instrument: UNKNOWN:INST");
          }
          return {
            enqueuedJobs: input?.instrumentId ? [sampleJob] : [],
            skippedUpToDate: input?.instrumentId ? [] : ["BTC-USDT-PERP"],
          };
        },
      },
    });

    expect(await gateway.listLocalDatasets(AGENT_CTX)).toEqual({ datasets: sampleDatasets });
    expect(await gateway.listLocalDatasets(SCRIPT_CTX)).toEqual({ datasets: sampleDatasets });
    expect(await gateway.listLocalDatasets(HUMAN_CTX)).toEqual({ datasets: sampleDatasets });

    await expect(gateway.syncLocalDatasets(AGENT_CTX)).rejects.toMatchObject({
      code: "FORBIDDEN",
      statusCode: 403,
    });
    await expect(
      gateway.syncLocalDatasets(SCRIPT_CTX, { instrumentId: "BTC-USDT-PERP" }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      statusCode: 403,
    });

    await expect(
      gateway.syncLocalDatasets(HUMAN_CTX, { instrumentId: "" }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      statusCode: 400,
    });
    await expect(
      gateway.syncLocalDatasets(HUMAN_CTX, { instrumentId: "UNKNOWN:INST" }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      statusCode: 400,
    });

    const syncAllResult = await gateway.syncLocalDatasets(HUMAN_CTX);
    expect(syncAllResult).toEqual({
      enqueuedJobs: [],
      skippedUpToDate: ["BTC-USDT-PERP"],
    });
    const syncOneResult = await gateway.syncLocalDatasets(HUMAN_CTX, {
      instrumentId: "BTC-USDT-PERP",
      endTs: 1_700_000_300_000,
    });
    expect(syncOneResult).toEqual({
      enqueuedJobs: [sampleJob],
      skippedUpToDate: [],
    });
    expect(receivedInputs).toEqual([
      { instrumentId: "UNKNOWN:INST" },
      {},
      { instrumentId: "BTC-USDT-PERP", endTs: 1_700_000_300_000 },
    ]);

    const audits = await gateway.listAuditRecords(HUMAN_CTX, { limit: 30 });
    expect(
      audits.some(
        (a) =>
          a.principal === "EXTERNAL_AGENT" &&
          a.action === "catalog.write" &&
          a.resource === "downloads:sync:all" &&
          a.decision === "DENY",
      ),
    ).toBe(true);
    expect(
      audits.some(
        (a) =>
          a.principal === "RESEARCH_SCRIPT" &&
          a.action === "catalog.write" &&
          a.resource === "downloads:sync:BTC-USDT-PERP" &&
          a.decision === "DENY",
      ),
    ).toBe(true);
    expect(
      audits.some(
        (a) =>
          a.principal === "HUMAN" &&
          a.action === "catalog.write" &&
          a.resource === "downloads:sync:BTC-USDT-PERP" &&
          a.decision === "ALLOW",
      ),
    ).toBe(true);

    const { gateway: unavailableGateway } = await setupGateway({
      dataFoundationOverrides: {
        listLocalDatasets: undefined,
        syncLocalDatasets: undefined,
      },
    });
    expect(await unavailableGateway.listLocalDatasets(HUMAN_CTX)).toEqual({ datasets: [] });
    await expect(unavailableGateway.syncLocalDatasets(HUMAN_CTX)).rejects.toMatchObject({
      code: "DOWNLOAD_UNAVAILABLE",
      statusCode: 503,
    });
  });

  it("exposes listVenueCapabilities and getVenueCapability across principals with AuditRecords", async () => {
    const { gateway } = await setupGateway();

    const agentCaps = await gateway.listVenueCapabilities(AGENT_CTX);
    const humanCaps = await gateway.listVenueCapabilities(HUMAN_CTX);
    const scriptCaps = await gateway.listVenueCapabilities(SCRIPT_CTX);
    expect(agentCaps.map((c) => c.venue)).toEqual(["binance", "okx"]);
    expect(humanCaps).toEqual(agentCaps);
    expect(scriptCaps).toEqual(agentCaps);

    const okxCap = await gateway.getVenueCapability(AGENT_CTX, "okx");
    expect(okxCap.venue).toBe("okx");

    await expect(gateway.getVenueCapability(HUMAN_CTX, "")).rejects.toMatchObject({
      code: "BAD_REQUEST",
      statusCode: 400,
    });
    await expect(gateway.getVenueCapability(HUMAN_CTX, "bybit")).rejects.toMatchObject({
      code: "NOT_FOUND",
      statusCode: 404,
    });

    const audits = await gateway.listAuditRecords(HUMAN_CTX, { limit: 30 });
    expect(
      audits.some(
        (a) =>
          a.principal === "EXTERNAL_AGENT" &&
          a.action === "core.read" &&
          a.resource === "venues:capabilities" &&
          a.decision === "ALLOW",
      ),
    ).toBe(true);
    expect(
      audits.some(
        (a) =>
          a.principal === "HUMAN" &&
          a.action === "core.read" &&
          a.resource === "venues:capability:bybit" &&
          a.decision === "DENY",
      ),
    ).toBe(true);
  });

  it("enforces HUMAN-only clearViewingCache and deleteArchivedDataset with AuditRecords on ALLOW and DENY", async () => {
    const emptyStats = {
      instrumentIds: [],
      instrumentCount: 0,
      barCount: 0,
      derivativeCount: 0,
      totalRowCount: 0,
      bytesOnDisk: 4096,
      maxRetentionDays: 7,
      maxBarsPerInstrument: 1000,
    };
    const populatedStats = {
      ...emptyStats,
      instrumentIds: ["BINANCE:SOL-USDT-PERP"],
      instrumentCount: 1,
      barCount: 50,
      totalRowCount: 50,
      bytesOnDisk: 16384,
    };

    const { gateway } = await setupGateway({
      dataFoundationOverrides: {
        getViewingCacheStats() {
          return populatedStats;
        },
        async clearViewingCache(instrumentId) {
          return {
            clearedInstrumentIds: instrumentId ? [instrumentId] : ["BINANCE:SOL-USDT-PERP"],
            clearedRowCount: 50,
            remainingStats: emptyStats,
          };
        },
        async deleteArchivedDataset(instrumentId) {
          if (instrumentId === "UNKNOWN:MISSING") {
            return {
              instrumentId,
              deletedColdPartitions: 0,
              deletedColdFiles: 0,
              deletedHotRows: 0,
              freedBytesOnDisk: 0,
              removed: false,
            };
          }
          return {
            instrumentId,
            deletedColdPartitions: 1,
            deletedColdFiles: 1,
            deletedHotRows: 4,
            freedBytesOnDisk: 8192,
            removed: true,
          };
        },
      },
    });

    // Read stats allowed for all principals
    expect(await gateway.getViewingCacheStats(AGENT_CTX)).toEqual(populatedStats);
    expect(await gateway.getViewingCacheStats(SCRIPT_CTX)).toEqual(populatedStats);

    // Clear viewing cache & delete archived dataset DENIED for EXTERNAL_AGENT and RESEARCH_SCRIPT
    await expect(gateway.clearViewingCache(AGENT_CTX)).rejects.toMatchObject({
      code: "FORBIDDEN",
      statusCode: 403,
    });
    await expect(gateway.clearViewingCache(SCRIPT_CTX)).rejects.toMatchObject({
      code: "FORBIDDEN",
      statusCode: 403,
    });
    await expect(
      gateway.deleteArchivedDataset(AGENT_CTX, "OKX:BTC-USDT-PERP"),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      statusCode: 403,
    });
    await expect(
      gateway.deleteArchivedDataset(SCRIPT_CTX, "OKX:BTC-USDT-PERP"),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      statusCode: 403,
    });

    // HUMAN succeeds with audit records
    const cleared = await gateway.clearViewingCache(HUMAN_CTX);
    expect(cleared.clearedRowCount).toBe(50);

    const deleted = await gateway.deleteArchivedDataset(HUMAN_CTX, "OKX:BTC-USDT-PERP");
    expect(deleted.removed).toBe(true);
    expect(deleted.freedBytesOnDisk).toBe(8192);

    await expect(
      gateway.deleteArchivedDataset(HUMAN_CTX, "UNKNOWN:MISSING"),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      statusCode: 404,
    });

    const audits = await gateway.listAuditRecords(HUMAN_CTX, { limit: 30 });
    expect(
      audits.some(
        (a) =>
          a.principal === "EXTERNAL_AGENT" &&
          a.action === "catalog.write" &&
          a.resource === "viewing_cache:clear:all" &&
          a.decision === "DENY",
      ),
    ).toBe(true);
    expect(
      audits.some(
        (a) =>
          a.principal === "RESEARCH_SCRIPT" &&
          a.action === "catalog.write" &&
          a.resource === "archived_dataset:delete:OKX:BTC-USDT-PERP" &&
          a.decision === "DENY",
      ),
    ).toBe(true);
    expect(
      audits.some(
        (a) =>
          a.principal === "HUMAN" &&
          a.action === "catalog.write" &&
          a.resource === "viewing_cache:clear:all" &&
          a.decision === "ALLOW",
      ),
    ).toBe(true);
    expect(
      audits.some(
        (a) =>
          a.principal === "HUMAN" &&
          a.action === "catalog.write" &&
          a.resource === "archived_dataset:delete:OKX:BTC-USDT-PERP" &&
          a.decision === "ALLOW",
      ),
    ).toBe(true);
  });

  it("integrates DataFoundation + DeterministicCore + PermissionGateway for viewing isolation, overlay non-promotion, snapshot permanence, alert/pin promotion, and deletion", async () => {
    const dir = makeTempDir();
    const baseTs = 1_760_000_040_000;
    const solInst = BINANCE_EXCHANGE_MARKETS.find(
      (m) => m.instrumentId === "BINANCE:SOL-USDT-PERP",
    )!;
    const ethInst = BINANCE_EXCHANGE_MARKETS.find(
      (m) => m.instrumentId === "BINANCE:ETH-USDT-PERP",
    )!;

    const feed = new FixtureMarketFeed({
      bars: [
        {
          instrumentId: solInst.instrumentId,
          timeframe: "1m",
          tsEvent: baseTs,
          tsAvailable: baseTs + 60_000,
          open: assertDecimalStr("180.0"),
          high: assertDecimalStr("182.0"),
          low: assertDecimalStr("179.0"),
          close: assertDecimalStr("181.5"),
          volume: assertDecimalStr("100"),
          isClosed: true,
        },
        {
          instrumentId: ethInst.instrumentId,
          timeframe: "1m",
          tsEvent: baseTs,
          tsAvailable: baseTs + 60_000,
          open: assertDecimalStr("3000.0"),
          high: assertDecimalStr("3020.0"),
          low: assertDecimalStr("2990.0"),
          close: assertDecimalStr("3010.0"),
          volume: assertDecimalStr("50"),
          isClosed: true,
        },
      ],
    });
    const nowTs = baseTs + 120_000;
    const dataFoundation = new TalariaDataFoundation({
      dataDir: dir,
      feed,
      initialInstruments: [solInst, ethInst],
      now: () => nowTs,
    });
    const core = new DeterministicCore({
      dataFoundation,
      dbPath: path.join(dir, "core_state.sqlite"),
      now: () => nowTs,
    });
    const gateway = new PermissionGateway({
      dataFoundation,
      core,
      dbPath: path.join(dir, "gateway.sqlite"),
      now: () => nowTs,
    });
    cleanups.push(async () => {
      gateway.close();
      core.close();
      await dataFoundation.close();
    });

    // 1. Casual focus viewing of SOL & ETH writes ONLY to Viewing Cache
    await gateway.setFocusedStreams(HUMAN_CTX, {
      targets: [
        { instrumentId: solInst.instrumentId, timeframe: "1m" },
        { instrumentId: ethInst.instrumentId, timeframe: "1m" },
      ],
    });
    expect(dataFoundation.isArchivedInstrument(solInst.instrumentId)).toBe(false);
    expect(dataFoundation.isArchivedInstrument(ethInst.instrumentId)).toBe(false);
    expect((await gateway.listLocalDatasets(HUMAN_CTX)).datasets).toEqual([]);
    expect((await gateway.getViewingCacheStats(HUMAN_CTX)).instrumentIds).toEqual([
      ethInst.instrumentId,
      solInst.instrumentId,
    ]);

    // 2. Creating & editing a ChartOverlay on SOL does NOT promote it to Archived Dataset
    const createdOverlay = await gateway.upsertOverlay(HUMAN_CTX, {
      overlayId: "ov-sol-1",
      instrumentId: solInst.instrumentId,
      timeframe: "1m",
      kind: "key_level",
      source: "HUMAN",
      title: "SOL Support",
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("179.5"),
        startTs: baseTs,
      },
      lineage: [],
      createdTs: baseTs,
      updatedTs: baseTs,
      active: true,
    });
    await gateway.editOverlayAsHuman(HUMAN_CTX, createdOverlay.overlayId, {
      title: "SOL Support Adjusted",
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("179.6"),
        startTs: baseTs,
      },
    });
    expect(dataFoundation.isArchivedInstrument(solInst.instrumentId)).toBe(false);
    expect((await gateway.listLocalDatasets(HUMAN_CTX)).datasets).toEqual([]);

    // 3. Freezing an EvidenceSnapshot on non-archived SOL remains intact after clearViewingCache
    const snap = await gateway.freezeSnapshot(
      HUMAN_CTX,
      {
        instrumentId: solInst.instrumentId,
        timeframe: "1m",
        cutoffTs: nowTs,
        limitBars: 10,
        includeDerivatives: false,
      },
      "MANUAL_VIEW",
    );
    expect(snap.barCount).toBe(1);
    expect(dataFoundation.isArchivedInstrument(solInst.instrumentId)).toBe(false);

    const cleared = await gateway.clearViewingCache(HUMAN_CTX);
    expect(cleared.clearedInstrumentIds).toContain(solInst.instrumentId);
    expect((await gateway.getViewingCacheStats(HUMAN_CTX)).totalRowCount).toBe(0);

    const readBackSnap = await gateway.getSnapshot(HUMAN_CTX, snap.snapshotId);
    expect(readBackSnap?.sha256).toBe(snap.sha256);
    expect(readBackSnap?.view?.bars).toHaveLength(1);

    // 4. Re-view SOL & ETH; per ADR-0016 alert_rule does NOT auto-promote, only explicit archive or PinnedCollector does
    await gateway.setFocusedStreams(HUMAN_CTX, {
      targets: [
        { instrumentId: solInst.instrumentId, timeframe: "1m" },
        { instrumentId: ethInst.instrumentId, timeframe: "1m" },
      ],
    });
    await gateway.upsertAlertRule(HUMAN_CTX, {
      alertId: "alert-sol-1",
      instrumentId: solInst.instrumentId,
      timeframe: "1m",
      name: "SOL > 185",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("185") },
      enabled: true,
      cooldownMs: 60_000,
      createdTs: nowTs,
      updatedTs: nowTs,
    });
    expect(dataFoundation.isArchivedInstrument(solInst.instrumentId)).toBe(false);
    expect(dataFoundation.isArchivedInstrument(ethInst.instrumentId)).toBe(false);

    await dataFoundation.promoteToArchivedDataset(solInst.instrumentId, "manual_ingest");
    expect(dataFoundation.isArchivedInstrument(solInst.instrumentId)).toBe(true);

    await gateway.setPinnedCollectors(HUMAN_CTX, {
      instrumentIds: [ethInst.instrumentId],
    });
    expect(dataFoundation.isArchivedInstrument(ethInst.instrumentId)).toBe(true);
    expect((await gateway.getViewingCacheStats(HUMAN_CTX)).totalRowCount).toBe(0);

    const archivedList = await gateway.listLocalDatasets(HUMAN_CTX);
    expect(archivedList.datasets.map((d) => d.instrumentId)).toEqual([
      ethInst.instrumentId,
      solInst.instrumentId,
    ]);

    // 5. Delete archived dataset SOL -> removed from listLocalDatasets
    const delRes = await gateway.deleteArchivedDataset(HUMAN_CTX, solInst.instrumentId);
    expect(delRes.removed).toBe(true);
    expect(dataFoundation.isArchivedInstrument(solInst.instrumentId)).toBe(false);
    expect(
      (await gateway.listLocalDatasets(HUMAN_CTX)).datasets.map((d) => d.instrumentId),
    ).toEqual([ethInst.instrumentId]);
  });

  it("P1-12: resolves concurrent reviewDraft calls atomically so only one wins and losers receive 409 CONFLICT + DENY audit", async () => {
    const { gateway, core, snapshot, baseTs } = await setupGateway();

    const draftApproveFirst = await gateway.submitDraft(AGENT_CTX, {
      instrumentId: "BTC-USDT-PERP",
      snapshotId: snapshot.snapshotId,
      kind: "chart_overlay",
      title: "Race Test 1",
      rationale: "Concurrent approve vs reject",
      evidenceRefs: ["bar:0"],
      payload: {
        kind: "key_level",
        price: assertDecimalStr("50100.0"),
        startTs: baseTs,
      },
    });

    const firstRace = await Promise.allSettled([
      gateway.reviewDraft(HUMAN_CTX, draftApproveFirst.draftId, { decision: "APPROVED" }),
      gateway.reviewDraft(HUMAN_CTX, draftApproveFirst.draftId, { decision: "REJECTED" }),
    ]);
    const fulfilled1 = firstRace.filter((r) => r.status === "fulfilled");
    const rejected1 = firstRace.filter((r) => r.status === "rejected");
    expect(fulfilled1).toHaveLength(1);
    expect(rejected1).toHaveLength(1);
    expect((rejected1[0] as PromiseRejectedResult).reason).toMatchObject({
      code: "CONFLICT",
      statusCode: 409,
    });

    // Reverse order: REJECTED first concurrently with APPROVED -> APPROVED loses and must not persist overlay
    const draftRejectFirst = await gateway.submitDraft(AGENT_CTX, {
      instrumentId: "BTC-USDT-PERP",
      snapshotId: snapshot.snapshotId,
      kind: "chart_overlay",
      title: "Race Test 2",
      rationale: "Concurrent reject vs approve",
      evidenceRefs: ["bar:0"],
      payload: {
        kind: "key_level",
        price: assertDecimalStr("50200.0"),
        startTs: baseTs,
      },
    });

    const secondRace = await Promise.allSettled([
      gateway.reviewDraft(HUMAN_CTX, draftRejectFirst.draftId, { decision: "REJECTED" }),
      gateway.reviewDraft(HUMAN_CTX, draftRejectFirst.draftId, { decision: "APPROVED" }),
    ]);
    const fulfilled2 = secondRace.filter((r) => r.status === "fulfilled");
    const rejected2 = secondRace.filter((r) => r.status === "rejected");
    expect(fulfilled2).toHaveLength(1);
    expect(rejected2).toHaveLength(1);
    expect((rejected2[0] as PromiseRejectedResult).reason).toMatchObject({
      code: "CONFLICT",
      statusCode: 409,
    });
    expect(gateway.store.getDraft(draftRejectFirst.draftId)?.status).toBe("REJECTED");
    const overlays = await core.listOverlays("BTC-USDT-PERP", "1m");
    expect(overlays.some((o) => o.overlayId === `ov-${draftRejectFirst.draftId}`)).toBe(false);

    const audits = await gateway.listAuditRecords(HUMAN_CTX, { decision: "DENY", limit: 20 });
    expect(
      audits.filter(
        (a) =>
          a.action === "draft.review" &&
          (a.resource === `draft:review:${draftApproveFirst.draftId}` ||
            a.resource === `draft:review:${draftRejectFirst.draftId}`),
      ).length,
    ).toBeGreaterThanOrEqual(2);
  });

  it("P2-1: read-only computeChartState does not persist overlays, emit plugin.evaluated, or overwrite trackedViews", async () => {
    const dir = makeTempDir();
    const baseTs = 1_700_000_000_000;
    const feed = new FixtureMarketFeed({
      bars: [
        makeBar(baseTs, "49800.0", "50200.0", "50000.0"),
        makeBar(baseTs + 60_000, "49900.0", "50500.0", "50300.0"),
      ],
    });
    let nowTs = baseTs + 200_000;
    const now = () => {
      nowTs += 1_000;
      return nowTs;
    };
    const dataFoundation = new TalariaDataFoundation({ dataDir: dir, feed, now });
    await dataFoundation.backfill({ instrumentId: "BTC-USDT-PERP", timeframe: "1m" });

    const { PluginRegistry } = await import("@talaria/core");
    const registry = new PluginRegistry();
    registry.registerPlugin({
      manifest: {
        id: "test.p21.level",
        version: "1.0.0",
        kind: "indicator",
        displayName: "P2-1 Test Level",
        paramsSchema: {},
      },
      compute(ctx) {
        const lastBar = ctx.bars[ctx.bars.length - 1];
        return {
          series: { line: lastBar ? [{ tsEvent: lastBar.tsEvent, value: lastBar.close }] : [] },
          overlays: lastBar
            ? [
                {
                  key: "last",
                  kind: "key_level" as const,
                  title: "Last Close",
                  geometry: {
                    kind: "key_level" as const,
                    price: lastBar.close,
                    startTs: lastBar.tsEvent,
                  },
                },
              ]
            : [],
        };
      },
    });

    const core = new DeterministicCore({
      dataFoundation,
      registry,
      dbPath: path.join(dir, "core_state.sqlite"),
      now,
    });
    const gateway = new PermissionGateway({
      dataFoundation,
      core,
      dbPath: path.join(dir, "gateway.sqlite"),
      now,
    });
    cleanups.push(async () => {
      gateway.close();
      core.close();
      await dataFoundation.close();
    });

    await gateway.setPluginConfig(HUMAN_CTX, {
      pluginId: "test.p21.level",
      enabled: true,
      params: {},
      updatedTs: now(),
    });

    const events: string[] = [];
    const unsubscribe = gateway.eventStream.subscribe((evt) => {
      events.push(evt.type);
    });

    const readOnlyProj = await gateway.computeChartState(AGENT_CTX, {
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      cutoffTs: baseTs + 180_000,
      options: { persistOverlays: false },
    });
    expect(readOnlyProj.overlays).toHaveLength(1);
    expect(events).not.toContain("plugin.evaluated");
    expect(await core.listOverlays("BTC-USDT-PERP", "1m")).toHaveLength(0);

    // Changing plugin config must NOT re-evaluate the read-only view as if it were tracked live
    await gateway.setPluginConfig(HUMAN_CTX, {
      pluginId: "test.p21.level",
      enabled: true,
      params: {},
      updatedTs: now(),
    });
    expect(events).not.toContain("plugin.evaluated");
    unsubscribe();

    await expect(
      gateway.computeChartState(AGENT_CTX, {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: baseTs + 180_000,
        options: { persistOverlays: true },
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });
  });

  it("enforces 3-source isolation: AI direct overlays/briefings, HUMAN/AI soft-deactivation, SCRIPT protection, and cross-source DENY audits", async () => {
    const { gateway, core, snapshot, baseTs } = await setupGateway();

    const mkOverlay = (
      overlayId: string,
      source: ChartOverlay["source"],
      extra: Partial<ChartOverlay> = {},
    ): ChartOverlay => ({
      overlayId,
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      kind: "key_level",
      source,
      title: `Overlay ${overlayId}`,
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("50100.0"),
        startTs: baseTs,
      },
      lineage: [],
      createdTs: baseTs,
      updatedTs: baseTs,
      active: true,
      ...extra,
    });

    const lineageEntry = {
      parentOverlayId: "draft-99",
      rootOverlayId: "draft-99",
      previousSource: "AI" as const,
      editedBy: "human",
      editedTs: baseTs + 500,
    };

    await core.upsertOverlay(mkOverlay("ov-human", "HUMAN", { lineage: [lineageEntry] }));
    await core.upsertOverlay(
      mkOverlay("ov-script", "SCRIPT", { pluginId: "structure.swing-key-level" }),
    );

    const emitted: Array<{ overlayId: string; active: boolean }> = [];
    const unsubscribe = gateway.eventStream.subscribe((evt) => {
      if (evt.type === "overlay.updated") {
        emitted.push({ overlayId: evt.overlay.overlayId, active: evt.overlay.active });
      }
    });

    // EXTERNAL_AGENT can directly create, update, and soft-deactivate AI overlays (bound to snapshot)
    const aiCreated = await gateway.upsertOverlay(AGENT_CTX, {
      overlayId: "ov-ai-direct",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      kind: "key_level",
      source: "AI",
      title: "AI Resistance",
      geometry: { kind: "key_level", price: assertDecimalStr("50300.0"), startTs: baseTs },
      snapshotId: snapshot.snapshotId,
    });
    expect(aiCreated.source).toBe("AI");
    expect(aiCreated.snapshotId).toBe(snapshot.snapshotId);

    const aiUpdated = await gateway.editOverlayAsAi(AGENT_CTX, "ov-ai-direct", {
      title: "AI Resistance Updated",
      geometry: { kind: "key_level", price: assertDecimalStr("50310.0"), startTs: baseTs },
      snapshotId: snapshot.snapshotId,
    });
    expect(aiUpdated.title).toBe("AI Resistance Updated");

    // EXTERNAL_AGENT can directly publish and soft-deactivate AI market briefings
    const aiBrief = await gateway.publishBriefing(AGENT_CTX, {
      briefingId: "brief-ai-1",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      snapshotId: snapshot.snapshotId,
      title: "BTC 1m AI Brief",
      summary: "Support holding at 50100",
      keyFindings: ["Higher low formed"],
    });
    expect(aiBrief.source).toBe("AI");
    expect(aiBrief.snapshotId).toBe(snapshot.snapshotId);

    // Cross-source mutations by EXTERNAL_AGENT (on HUMAN or SCRIPT) & RESEARCH_SCRIPT -> 403 + DENY audit
    await expect(gateway.deactivateOverlay(AGENT_CTX, "ov-human")).rejects.toMatchObject({
      code: "CROSS_SOURCE_MUTATION_DENIED",
      statusCode: 403,
    });
    await expect(gateway.deactivateOverlay(AGENT_CTX, "ov-script")).rejects.toMatchObject({
      code: "SCRIPT_OVERLAY_PROTECTED",
      statusCode: 403,
    });
    await expect(
      gateway.editOverlayAsAi(AGENT_CTX, "ov-human", {
        title: "Spoof",
        snapshotId: snapshot.snapshotId,
      }),
    ).rejects.toMatchObject({
      code: "CROSS_SOURCE_MUTATION_DENIED",
      statusCode: 403,
    });
    await expect(gateway.deactivateOverlay(SCRIPT_CTX, "ov-human")).rejects.toMatchObject({
      code: "FORBIDDEN",
      statusCode: 403,
    });
    await expect(gateway.deactivateOverlay(AGENT_CTX, "ov-missing")).rejects.toMatchObject({
      code: "NOT_FOUND",
      statusCode: 404,
    });

    // HUMAN deactivating missing overlay -> 404 NOT_FOUND + DENY audit
    await expect(gateway.deactivateOverlay(HUMAN_CTX, "ov-missing")).rejects.toMatchObject({
      code: "NOT_FOUND",
      statusCode: 404,
    });

    // HUMAN deactivating SCRIPT overlay -> 403 SCRIPT_OVERLAY_PROTECTED + DENY audit
    await expect(gateway.deactivateOverlay(HUMAN_CTX, "ov-script")).rejects.toMatchObject({
      code: "SCRIPT_OVERLAY_PROTECTED",
      statusCode: 403,
    });

    // EXTERNAL_AGENT soft-deactivates its own AI overlay and briefing
    const aiDeact = await gateway.deactivateOverlay(AGENT_CTX, "ov-ai-direct");
    expect(aiDeact.active).toBe(false);
    const aiBriefDeact = await gateway.deactivateBriefing(AGENT_CTX, "brief-ai-1");
    expect(aiBriefDeact.active).toBe(false);

    // HUMAN deactivates HUMAN overlay -> succeeds, preserves lineage, emits overlay.updated
    const humanDeact = await gateway.deactivateOverlay(HUMAN_CTX, "ov-human");
    expect(humanDeact.active).toBe(false);

    expect(emitted).toContainEqual({ overlayId: "ov-ai-direct", active: false });
    expect(emitted).toContainEqual({ overlayId: "ov-human", active: false });

    const active = await gateway.listOverlays(HUMAN_CTX, "BTC-USDT-PERP", "1m");
    expect(active.map((o) => o.overlayId)).toEqual(["ov-script"]);

    const allWithInactive = await gateway.listOverlays(HUMAN_CTX, "BTC-USDT-PERP", "1m", {
      includeInactive: true,
    });
    expect(allWithInactive).toHaveLength(3);
    expect(allWithInactive.find((o) => o.overlayId === "ov-human")?.lineage).toEqual([lineageEntry]);

    const audits = await gateway.listAuditRecords(HUMAN_CTX, { limit: 50 });
    const allowDeactivates = audits.filter(
      (a) => a.action === "overlay.write" && a.decision === "ALLOW" && a.reason.startsWith("Deactivated "),
    );
    expect(allowDeactivates.map((a) => a.resource).sort()).toEqual([
      "briefing:brief-ai-1",
      "overlay:ov-ai-direct",
      "overlay:ov-human",
    ]);

    const denyAudits = audits.filter((a) => a.action === "overlay.write" && a.decision === "DENY");
    expect(denyAudits.some((a) => a.principal === "EXTERNAL_AGENT" && a.resource === "overlay:ov-human")).toBe(true);
    expect(denyAudits.some((a) => a.principal === "RESEARCH_SCRIPT" && a.resource === "overlay:ov-human")).toBe(true);
    expect(denyAudits.some((a) => a.principal === "HUMAN" && a.resource === "overlay:ov-script")).toBe(true);
    expect(denyAudits.some((a) => a.principal === "HUMAN" && a.resource === "overlay:ov-missing")).toBe(true);

    unsubscribe();
  });

  // Provenance: Ticket 01 (Part 3), spec.md §3.3 | Scale: medium | Kind: spec
  it("records and verifies pluginContext when freezing EvidenceSnapshot through PermissionGateway", async () => {
    const { gateway, core, baseTs } = await setupGateway();
    core.registry.registerPlugin({
      manifest: {
        id: "indicator.gateway-ctx",
        version: "0.2.0",
        kind: "indicator",
        displayName: "Gateway Ctx",
        paramsSchema: {
          period: { type: "integer", label: "Period", defaultValue: 10, min: 1, max: 100 },
        },
      },
      compute: () => ({}),
    });
    await core.setPluginConfig({
      pluginId: "indicator.gateway-ctx",
      enabled: true,
      params: { period: 30 },
      updatedTs: baseTs + 120_000,
    });

    const frozen = await gateway.freezeSnapshot(
      HUMAN_CTX,
      {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: baseTs + 120_000,
        limitBars: 10,
        includeDerivatives: false,
      },
      "MANUAL_VIEW",
    );
    expect(frozen.pluginContext).toEqual([
      {
        pluginId: "indicator.gateway-ctx",
        version: "0.2.0",
        enabled: true,
        params: { period: 30 },
      },
    ]);

    const loaded = await gateway.getSnapshot(HUMAN_CTX, frozen.snapshotId);
    expect(loaded?.sha256).toBe(frozen.sha256);
    expect(loaded?.pluginContext).toEqual(frozen.pluginContext);
  });

  // Provenance: Ticket 02 (Part 4), ADR-0009 | Scale: medium | Kind: spec
  it("enforces 3-source AlertRule lifecycle isolation, cross-source FORBIDDEN + DENY audits, and Watchlist + Pinned Collector management", async () => {
    const { gateway, core, snapshot, baseTs } = await setupGateway();

    core.registry.registerPlugin({
      manifest: {
        id: "signal.test-breakout",
        version: "0.1.0",
        kind: "signal",
        displayName: "Test Breakout",
        paramsSchema: {},
        signalsSchema: {
          break_up: { label: "Break Up", direction: "bullish", description: "Breakout" },
        },
      },
      compute: () => ({}),
    });

    // Seed HUMAN, SCRIPT, and AI overlays/alerts
    await gateway.upsertAlertRule(HUMAN_CTX, {
      alertId: "alert-human-1",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      name: "Human Price Alert",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("52000") },
      enabled: true,
      cooldownMs: 60_000,
      createdTs: baseTs,
      updatedTs: baseTs,
    });

    await core.upsertAlertRule({
      alertId: "alert-script-1",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      name: "Script Signal Alert",
      condition: { kind: "plugin_signal", pluginId: "signal.test-breakout", signalName: "break_up" },
      source: "SCRIPT",
      status: "active",
      enabled: true,
      cooldownMs: 60_000,
      createdTs: baseTs,
      updatedTs: baseTs,
    });

    const aiOverlay = await gateway.upsertOverlay(AGENT_CTX, {
      overlayId: "ov-ai-touch-1",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      kind: "key_level",
      source: "AI",
      title: "AI Level",
      geometry: { kind: "key_level", price: assertDecimalStr("50200.0"), startTs: baseTs },
      snapshotId: snapshot.snapshotId,
    });

    // EXTERNAL_AGENT creates AI alerts (price, overlay_touch, plugin_signal) with attribution
    const aiPrice = await gateway.upsertAlertRule(AGENT_CTX, {
      alertId: "alert-ai-price",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      name: "AI Cross Above",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("51000") },
      snapshotId: snapshot.snapshotId,
      traceRef: "trace-ai-1",
    });
    expect(aiPrice.source).toBe("AI");
    expect(aiPrice.status).toBe("active");
    expect(aiPrice.snapshotId).toBe(snapshot.snapshotId);
    expect(aiPrice.traceRef).toBe("trace-ai-1");

    const aiTouch = await gateway.upsertAlertRule(AGENT_CTX, {
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      name: "AI Touch",
      condition: { kind: "overlay_touch", overlayId: aiOverlay.overlayId },
    });
    expect(aiTouch.source).toBe("AI");

    const aiSig = await gateway.upsertAlertRule(AGENT_CTX, {
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      name: "AI Plugin Signal",
      condition: { kind: "plugin_signal", pluginId: "signal.test-breakout", signalName: "break_up" },
    });
    expect(aiSig.source).toBe("AI");

    // Readable across all sources
    const allForAgent = await gateway.listAlertRules(AGENT_CTX, "BTC-USDT-PERP");
    expect(allForAgent.map((r) => r.source).sort()).toEqual(["AI", "AI", "AI", "HUMAN", "SCRIPT"]);

    // Modify, pause, resume, soft-deactivate AI alert
    const patched = await gateway.patchAlertRule(AGENT_CTX, "alert-ai-price", {
      name: "AI Cross Above Refined",
      cooldownMs: 30_000,
    });
    expect(patched.name).toBe("AI Cross Above Refined");
    expect(patched.cooldownMs).toBe(30_000);

    const paused = await gateway.pauseAlertRule(AGENT_CTX, "alert-ai-price");
    expect(paused.status).toBe("paused");
    expect(paused.enabled).toBe(false);

    const resumed = await gateway.resumeAlertRule(AGENT_CTX, "alert-ai-price");
    expect(resumed.status).toBe("active");
    expect(resumed.enabled).toBe(true);

    const deactivated = await gateway.deactivateAlertRule(AGENT_CTX, "alert-ai-price");
    expect(deactivated.status).toBe("deactivated");
    expect(deactivated.enabled).toBe(false);
    expect(
      (await gateway.listAlertRules(AGENT_CTX, "BTC-USDT-PERP")).some(
        (a) => a.alertId === "alert-ai-price",
      ),
    ).toBe(false);
    expect(
      (await gateway.listAlertRules(AGENT_CTX, "BTC-USDT-PERP", { includeDeactivated: true })).some(
        (a) => a.alertId === "alert-ai-price" && a.status === "deactivated",
      ),
    ).toBe(true);

    // Cross-source mutations rejected with FORBIDDEN + DENY audit
    await expect(gateway.pauseAlertRule(AGENT_CTX, "alert-human-1")).rejects.toMatchObject({
      code: "FORBIDDEN",
      statusCode: 403,
    });
    await expect(gateway.deactivateAlertRule(AGENT_CTX, "alert-script-1")).rejects.toMatchObject({
      code: "FORBIDDEN",
      statusCode: 403,
    });
    await expect(
      gateway.patchAlertRule(AGENT_CTX, "alert-human-1", { name: "Hijack" }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      statusCode: 403,
    });
    await expect(gateway.pauseAlertRule(HUMAN_CTX, aiTouch.alertId)).rejects.toMatchObject({
      code: "FORBIDDEN",
      statusCode: 403,
    });
    await expect(gateway.deactivateAlertRule(HUMAN_CTX, "alert-script-1")).rejects.toMatchObject({
      code: "FORBIDDEN",
      statusCode: 403,
    });

    // Watchlists + Pinned Collector management by EXTERNAL_AGENT
    await gateway.selectVenueInstrument(HUMAN_CTX, {
      venue: "okx",
      instrumentId: "OKX:BTC-USDT-SPOT",
    });

    const humanWl = await gateway.upsertWatchlist(HUMAN_CTX, {
      watchlistId: "wl-human-main",
      name: "Human Core Watch",
      instrumentIds: ["OKX:BTC-USDT-PERP"],
    });
    expect(humanWl.source).toBe("HUMAN");

    const aiWl = await gateway.upsertWatchlist(AGENT_CTX, {
      watchlistId: "wl-ai-scan",
      name: "AI Scan Candidates",
      instrumentIds: ["OKX:BTC-USDT-PERP", "OKX:BTC-USDT-SPOT"],
      snapshotId: snapshot.snapshotId,
    });
    expect(aiWl.source).toBe("AI");

    const patchedWl = await gateway.patchWatchlist(AGENT_CTX, "wl-ai-scan", {
      addInstrumentIds: ["BINANCE:BTC-USDT-PERP"],
      removeInstrumentIds: ["OKX:BTC-USDT-SPOT"],
    });
    expect(patchedWl.instrumentIds).toEqual(["OKX:BTC-USDT-PERP", "BINANCE:BTC-USDT-PERP"]);

    expect((await gateway.listWatchlists(AGENT_CTX)).map((w) => w.watchlistId).sort()).toEqual([
      "wl-ai-scan",
      "wl-human-main",
    ]);

    await expect(
      gateway.patchWatchlist(AGENT_CTX, "wl-human-main", { addInstrumentIds: ["BINANCE:BTC-USDT-PERP"] }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });
    await expect(
      gateway.upsertWatchlist(AGENT_CTX, {
        name: "Bad",
        instrumentIds: ["UNKNOWN:INST"],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", statusCode: 400 });

    // Pinned collector add/remove + perpetual-only & 10-cap
    const addedPins = await gateway.addPinnedCollectors(AGENT_CTX, {
      instrumentIds: ["OKX:BTC-USDT-PERP", "BINANCE:BTC-USDT-PERP"],
    });
    expect(addedPins.instrumentIds).toEqual(["BINANCE:BTC-USDT-PERP", "OKX:BTC-USDT-PERP"]);

    const removedPins = await gateway.removePinnedCollectors(AGENT_CTX, {
      instrumentIds: ["OKX:BTC-USDT-PERP"],
    });
    expect(removedPins.instrumentIds).toEqual(["BINANCE:BTC-USDT-PERP"]);

    await expect(
      gateway.addPinnedCollectors(AGENT_CTX, { instrumentIds: ["OKX:BTC-USDT-SPOT"] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", statusCode: 400 });

    const audits = await gateway.listAuditRecords(HUMAN_CTX, { limit: 100 });
    expect(
      audits.some(
        (a) =>
          a.principal === "EXTERNAL_AGENT" &&
          a.resource === "alert:alert-human-1" &&
          a.decision === "DENY",
      ),
    ).toBe(true);
    expect(
      audits.some(
        (a) =>
          a.principal === "EXTERNAL_AGENT" &&
          a.resource === "alert:alert-script-1" &&
          a.decision === "DENY",
      ),
    ).toBe(true);
    expect(
      audits.some(
        (a) =>
          a.principal === "EXTERNAL_AGENT" &&
          a.resource === "watchlist:wl-human-main" &&
          a.decision === "DENY",
      ),
    ).toBe(true);
  });

  // Provenance: Ticket 02 (Unified Indicator & Alert Engine), ADR-0011 | Scale: medium | Kind: spec
  it("freezes, verifies, and replays multi-instance pluginInstances & instanceParams while preserving OutputSource, RBAC, and audits", async () => {
    const { gateway, core, baseTs } = await setupGateway();
    core.registry.registerPlugin({
      manifest: {
        id: "classic.ema-test",
        version: "1.0.0",
        kind: "indicator",
        displayName: "EMA Test",
        paramsSchema: {
          length: { type: "integer", label: "Length", defaultValue: 20, min: 1, max: 500 },
        },
        seriesSchema: {
          ema: { label: "EMA", pane: "price" },
        },
      },
      compute: (ctx, params) => ({
        series: {
          ema: ctx.bars.map((b) => ({
            tsEvent: b.tsEvent,
            value: assertDecimalStr(String(Number(b.close) + Number(params.length ?? 20))),
          })),
        },
      }),
    });

    // Reject invalid pluginInstances with BAD_REQUEST + DENY audit
    await expect(
      gateway.freezeSnapshot(
        AGENT_CTX,
        {
          instrumentId: "BTC-USDT-PERP",
          timeframe: "1m",
          cutoffTs: baseTs + 120_000,
          limitBars: 10,
          includeDerivatives: false,
        },
        "MANUAL_VIEW",
        {
          pluginInstances: [
            {
              pluginId: "",
              instanceId: "bad",
            },
          ],
        },
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", statusCode: 400 });

    const frozen = await gateway.freezeSnapshot(
      HUMAN_CTX,
      {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: baseTs + 120_000,
        limitBars: 10,
        includeDerivatives: false,
      },
      "MANUAL_VIEW",
      {
        pluginInstances: [
          {
            pluginId: "classic.ema-test",
            instanceId: "ema-50",
            params: { length: 50 },
            classic: true,
            displayName: "EMA (50)",
            source: "HUMAN",
          },
          {
            pluginId: "classic.ema-test",
            instanceId: "ema-20",
            params: { length: 20 },
            classic: true,
            displayName: "EMA (20)",
            source: "AI",
          },
        ],
        instanceParams: {
          "ema-20": { length: 21 },
        },
      },
    );

    expect(frozen.pluginContext).toEqual([
      {
        pluginId: "classic.ema-test",
        instanceId: "ema-20",
        version: "1.0.0",
        enabled: true,
        params: { length: 21 },
        classic: true,
        displayName: "EMA (20)",
        source: "AI",
      },
      {
        pluginId: "classic.ema-test",
        instanceId: "ema-50",
        version: "1.0.0",
        enabled: true,
        params: { length: 50 },
        classic: true,
        displayName: "EMA (50)",
        source: "HUMAN",
      },
    ]);

    const loaded = await gateway.getSnapshot(AGENT_CTX, frozen.snapshotId);
    expect(loaded?.sha256).toBe(frozen.sha256);
    expect(loaded?.pluginContext).toEqual(frozen.pluginContext);

    const replayed = await gateway.replaySnapshot(AGENT_CTX, frozen.snapshotId);
    expect(replayed.parameterSource).toBe("SNAPSHOT_CONTEXT");
    expect(replayed.snapshot.pluginContext).toEqual(frozen.pluginContext);
    expect(replayed.seriesByInstance?.["ema-20"]).toBeTruthy();
    expect(replayed.seriesByInstance?.["ema-50"]).toBeTruthy();
    expect(replayed.seriesByInstance?.["ema-20"]?.[0]?.values.ema).not.toBe(
      replayed.seriesByInstance?.["ema-50"]?.[0]?.values.ema,
    );
    expect(replayed.instances).toHaveLength(2);

    const audits = await gateway.listAuditRecords(HUMAN_CTX, { limit: 20 });
    expect(
      audits.some(
        (a) =>
          a.principal === "EXTERNAL_AGENT" &&
          a.decision === "DENY" &&
          a.resource === "snapshot:freeze:BTC-USDT-PERP:1m",
      ),
    ).toBe(true);
    expect(
      audits.some(
        (a) =>
          a.principal === "HUMAN" &&
          a.decision === "ALLOW" &&
          a.snapshotId === frozen.snapshotId,
      ),
    ).toBe(true);
    expect(
      audits.some(
        (a) =>
          a.principal === "EXTERNAL_AGENT" &&
          a.decision === "ALLOW" &&
          a.resource === `snapshot:${frozen.snapshotId}:replay`,
      ),
    ).toBe(true);
  });

  // Provenance: Ticket 03 (Generic Indicator Condition Alert Engine), ADR-0011 | Scale: medium | Kind: spec
  it("validates, persists, and isolates indicator_condition AlertRules across HUMAN/SCRIPT/AI sources", async () => {
    const { gateway, core, snapshot, baseTs } = await setupGateway();

    const humanIndAlert = await gateway.upsertAlertRule(HUMAN_CTX, {
      alertId: "alert-ind-human-1",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      name: "EMA 20 cross above EMA 50",
      condition: {
        kind: "indicator_condition",
        lhs: {
          kind: "series",
          pluginId: "classic.ema",
          seriesKey: "ema",
          params: { length: 20, source: "Close" },
        },
        op: "cross_above",
        rhs: {
          kind: "series",
          pluginId: "classic.ema",
          seriesKey: "ema",
          params: { length: 50, source: "Close" },
        },
        evaluationMode: "on_bar_close",
      },
      createdTs: baseTs,
      updatedTs: baseTs,
    });
    expect(humanIndAlert.source).toBe("HUMAN");
    expect(humanIndAlert.condition.kind).toBe("indicator_condition");

    // AI creates its own indicator_condition rule bound to a snapshot
    const aiIndAlert = await gateway.upsertAlertRule(AGENT_CTX, {
      alertId: "alert-ind-ai-1",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      name: "RSI > 70",
      condition: {
        kind: "indicator_condition",
        lhs: {
          kind: "series",
          pluginId: "classic.rsi",
          seriesKey: "rsi",
          params: { length: 14 },
        },
        op: "gt",
        rhs: {
          kind: "constant",
          value: assertDecimalStr("70"),
        },
        evaluationMode: "on_bar_close",
      },
      snapshotId: snapshot.snapshotId,
      traceRef: "ai-ind-trace",
    });
    expect(aiIndAlert.source).toBe("AI");

    // SCRIPT rule cannot be mutated by HUMAN or EXTERNAL_AGENT
    await core.upsertAlertRule({
      alertId: "alert-ind-script-1",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      name: "Script EMA vs Close",
      condition: {
        kind: "indicator_condition",
        lhs: { kind: "price", field: "close" },
        op: "gt",
        rhs: {
          kind: "series",
          pluginId: "classic.ema",
          seriesKey: "ema",
          params: { length: 200 },
        },
        evaluationMode: "on_bar_close",
      },
      source: "SCRIPT",
      status: "active",
      enabled: true,
      cooldownMs: 60_000,
      createdTs: baseTs,
      updatedTs: baseTs,
    });

    await expect(
      gateway.patchAlertRule(AGENT_CTX, "alert-ind-human-1", { name: "Hijack" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });
    await expect(
      gateway.pauseAlertRule(HUMAN_CTX, "alert-ind-script-1"),
    ).rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });

    // Reject unknown pluginId, unknown seriesKey, invalid params, and invalid evaluationMode
    await expect(
      gateway.upsertAlertRule(HUMAN_CTX, {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        name: "Bad Plugin",
        condition: {
          kind: "indicator_condition",
          lhs: { kind: "series", pluginId: "classic.nonexistent", seriesKey: "val", params: {} },
          op: "gt",
          rhs: { kind: "constant", value: assertDecimalStr("10") },
          evaluationMode: "on_bar_close",
        },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", statusCode: 400 });

    await expect(
      gateway.upsertAlertRule(HUMAN_CTX, {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        name: "Bad SeriesKey",
        condition: {
          kind: "indicator_condition",
          lhs: { kind: "series", pluginId: "classic.ema", seriesKey: "missing_line", params: { length: 20 } },
          op: "gt",
          rhs: { kind: "constant", value: assertDecimalStr("10") },
          evaluationMode: "on_bar_close",
        },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", statusCode: 400 });

    await expect(
      gateway.upsertAlertRule(HUMAN_CTX, {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        name: "Bad EvalMode",
        condition: {
          kind: "indicator_condition",
          lhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 20 } },
          op: "gt",
          rhs: { kind: "constant", value: assertDecimalStr("10") },
          evaluationMode: "on_tick" as "on_bar_close",
        },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", statusCode: 400 });

    const allAlerts = await gateway.listAlertRules(AGENT_CTX, "BTC-USDT-PERP");
    expect(allAlerts.some((a) => a.alertId === "alert-ind-human-1")).toBe(true);
    expect(allAlerts.some((a) => a.alertId === "alert-ind-ai-1")).toBe(true);
    expect(allAlerts.some((a) => a.alertId === "alert-ind-script-1")).toBe(true);
  });
});
