/**
 * Phase 2B Gateway & MCP Integration Tests:
 * - TradePlanPayload validation & canonical contentHash
 * - EXTERNAL_AGENT RBAC denials (approve, intervene, mode switch, sub-account write, reconcile, release stop, raw /api/orders bypass) with DENY audits
 * - DRAFT_EXPIRED, DRAFT_STALE (price drift > maxPriceDriftBps + acknowledgeStale override), optimistic concurrency conflict
 * - Full HUMAN trade_plan approval -> paper fill -> risk-reducing interventions (TIGHTEN_STOP, MOVE_TO_BREAKEVEN, REDUCE_RATIO, CLOSE_ALL) + commandId idempotency + COMMAND_STALE
 * - Read-only MCP execution & journal tools + async BacktestJob HTTP & MCP lifecycle
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertDecimalStr,
  thesisAt, TradePlanPayloadSchema,
  buildAnomalyFingerprint,
  type AnomalyListFilter,
  type AnomalyReportInput,
  type AnomalyResolveInput,
  type AuditRecord,
  type BacktestJobRecord,
  type BarRecord,
  type ComponentHealthCheck,
  type ComponentHealthCheckInput,
  type CoreEvent,
  type FeedStreamStatus,
  type HealthReader,
  type HealthReporter,
  type HealthState,
  type InstrumentHealthStatus,
  type MarketTickEvent,
  type ProposalDraft,
  type SubAccountConfig,
  type SystemAnomalyRecord,
  type SystemHealthEvent,
  type SystemHealthSummary,
  type WakeupEvent,
} from "@talaria/types";
import { FixtureMarketFeed, TalariaDataFoundation } from "@talaria/data-foundation";
import { DeterministicCore } from "@talaria/core";
import { PermissionGateway } from "../src/permission-gateway.js";
import { MCP_TOOL_NAMES } from "../src/mcp-server.js";
import { GatewayServer } from "../src/http-server.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-p2-gw-"));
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

function makeBar(tsEvent: number, price: string, tf: "1m" | "15m" | "30m" = "1m"): BarRecord {
  const step = tf === "1m" ? 60_000 : tf === "15m" ? 900_000 : 1_800_000;
  return {
    instrumentId: "BTC-USDT-PERP",
    timeframe: tf,
    tsEvent,
    tsAvailable: tsEvent + step,
    open: assertDecimalStr(price),
    high: assertDecimalStr(price),
    low: assertDecimalStr(price),
    close: assertDecimalStr(price),
    volume: assertDecimalStr("25"),
    isClosed: true,
  };
}

function makeTick(tsEvent: number, price: string): MarketTickEvent {
  return {
    instrumentId: "BTC-USDT-PERP",
    timeframe: "1m",
    tsEvent,
    tsAvailable: tsEvent + 60_000,
    isBarClosed: true,
    bar: makeBar(tsEvent, price, "1m"),
  };
}

function parseMcpText(result: { content: Array<{ type: string; text?: string }> }): unknown {
  const first = result.content[0];
  if (!first || first.type !== "text" || !first.text) {
    throw new Error("Missing MCP text content");
  }
  return JSON.parse(first.text);
}

function createTestHealthHub(now: () => number): HealthReporter & HealthReader {
  let seq = 0;
  const active = new Map<string, SystemAnomalyRecord>();
  const resolved: SystemAnomalyRecord[] = [];
  const checks = new Map<string, ComponentHealthCheck>();
  const listeners = new Set<(event: SystemHealthEvent) => void>();

  const buildSummary = (): SystemHealthSummary => {
    const bySeverity = { info: 0, warn: 0, error: 0, critical: 0 };
    const byCategory = {
      network: 0,
      rate_limit: 0,
      data_freshness: 0,
      data_integrity: 0,
      storage: 0,
      plugin: 0,
      gateway: 0,
    };
    const affected = new Set<string>();
    let hasSevere = false;
    let hasWarn = false;
    for (const rec of active.values()) {
      bySeverity[rec.severity] += 1;
      byCategory[rec.category] += 1;
      if (rec.instrumentId) affected.add(rec.instrumentId);
      if (rec.severity === "error" || rec.severity === "critical") hasSevere = true;
      else if (rec.severity === "warn") hasWarn = true;
    }
    for (const check of checks.values()) {
      if (check.status === "fail") hasSevere = true;
      else if (check.status === "warn") hasWarn = true;
    }
    const status: HealthState = hasSevere ? "unhealthy" : hasWarn ? "degraded" : "healthy";
    return {
      status,
      updatedTs: now(),
      counts: {
        activeTotal: active.size,
        resolvedTotal: resolved.length,
        bySeverity,
        byCategory,
      },
      checks: Array.from(checks.values()),
      affectedInstruments: Array.from(affected),
      summaryNotice: active.size > 0 ? Array.from(active.values())[0]!.message : null,
    };
  };

  const emitHealth = () => {
    const summary = buildSummary();
    for (const l of listeners) {
      l({ type: "system.health", tsUtc: summary.updatedTs, summary });
    }
  };

  return {
    reportAnomaly(input: AnomalyReportInput) {
      const ts = input.ts ?? now();
      const fp =
        input.fingerprint ??
        buildAnomalyFingerprint({
          code: input.code,
          venue: input.venue,
          instrumentId: input.instrumentId,
          streamKey: input.streamKey,
          pluginId: input.pluginId,
        });
      const existing = active.get(fp);
      const rec: SystemAnomalyRecord = existing
        ? {
            ...existing,
            severity: input.severity,
            message: input.message,
            occurrenceCount: existing.occurrenceCount + 1,
            lastSeenTs: ts,
          }
        : {
            anomalyId: `test-anom-${++seq}`,
            fingerprint: fp,
            code: input.code,
            category: input.category,
            severity: input.severity,
            status: "active",
            sourceLayer: input.sourceLayer,
            message: input.message,
            ...(input.venue ? { venue: input.venue } : {}),
            ...(input.instrumentId ? { instrumentId: input.instrumentId } : {}),
            ...(input.streamKey ? { streamKey: input.streamKey } : {}),
            ...(input.pluginId ? { pluginId: input.pluginId } : {}),
            occurrenceCount: 1,
            firstSeenTs: ts,
            lastSeenTs: ts,
          };
      active.set(fp, rec);
      for (const l of listeners) {
        l({ type: "system.anomaly", tsUtc: ts, action: existing ? "updated" : "opened", anomaly: rec });
      }
      emitHealth();
    },
    resolveAnomaly(input: AnomalyResolveInput) {
      const ts = input.ts ?? now();
      const fp =
        input.fingerprint ??
        (input.code
          ? buildAnomalyFingerprint({
              code: input.code,
              venue: input.venue,
              instrumentId: input.instrumentId,
              streamKey: input.streamKey,
              pluginId: input.pluginId,
            })
          : undefined);
      const targets: SystemAnomalyRecord[] = [];
      if (fp && active.has(fp)) {
        targets.push(active.get(fp)!);
      } else {
        for (const rec of active.values()) {
          if (
            (!input.code || rec.code === input.code) &&
            (!input.venue || rec.venue?.toLowerCase() === input.venue.toLowerCase()) &&
            (!input.instrumentId || rec.instrumentId === input.instrumentId) &&
            (!input.streamKey || rec.streamKey === input.streamKey)
          ) {
            targets.push(rec);
          }
        }
      }
      for (const rec of targets) {
        active.delete(rec.fingerprint);
        const closed: SystemAnomalyRecord = {
          ...rec,
          status: "resolved",
          resolvedTs: ts,
          resolutionReason: input.reason ?? "resolved",
        };
        resolved.push(closed);
        for (const l of listeners) {
          l({ type: "system.anomaly", tsUtc: ts, action: "resolved", anomaly: closed });
        }
      }
      if (targets.length > 0) {
        emitHealth();
      }
    },
    recordComponentCheck(check: ComponentHealthCheckInput) {
      checks.set(check.componentId, {
        ...check,
        checkedTs: check.checkedTs ?? now(),
      });
      emitHealth();
    },
    getSummary: buildSummary,
    listAnomalies(filter?: AnomalyListFilter) {
      const all = [
        ...(filter?.status === "resolved" ? [] : Array.from(active.values())),
        ...(filter?.status === "active" ? [] : resolved),
      ].filter((r) => {
        if (filter?.category && r.category !== filter.category) return false;
        if (filter?.severity && r.severity !== filter.severity) return false;
        if (filter?.sourceLayer && r.sourceLayer !== filter.sourceLayer) return false;
        if (filter?.venue && r.venue !== filter.venue) return false;
        if (filter?.instrumentId && r.instrumentId !== filter.instrumentId) return false;
        if (filter?.code && r.code !== filter.code) return false;
        return true;
      });
      all.sort((a, b) => b.lastSeenTs - a.lastSeenTs);
      return filter?.limit ? all.slice(0, filter.limit) : all;
    },
    getInstrumentHealth(instrumentId: string): InstrumentHealthStatus {
      const colonIdx = instrumentId.indexOf(":");
      const venuePrefix = colonIdx > 0 ? instrumentId.slice(0, colonIdx).toLowerCase() : "";
      const matching = Array.from(active.values()).filter(
        (r) =>
          r.instrumentId === instrumentId ||
          (!r.instrumentId && venuePrefix.length > 0 && r.venue?.toLowerCase() === venuePrefix),
      );
      if (matching.length === 0) {
        return {
          instrumentId,
          status: "healthy",
          pauseAlerts: false,
          degradedNotice: null,
          activeAnomalyCount: 0,
          activeAnomalies: [],
        };
      }
      const hasSevere = matching.some((r) => r.severity === "error" || r.severity === "critical");
      const pauseAlerts = matching.some(
        (r) =>
          (r.severity === "error" || r.severity === "critical") &&
          (r.category === "network" ||
            r.category === "data_freshness" ||
            r.category === "data_integrity"),
      );
      return {
        instrumentId,
        status: hasSevere ? "unhealthy" : "degraded",
        pauseAlerts,
        degradedNotice: `[${matching[0]!.severity.toUpperCase()}] ${matching[0]!.code}: ${matching[0]!.message}`,
        activeAnomalyCount: matching.length,
        activeAnomalies: matching,
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

async function setupPhase2Gateway(
  barCountOrOptions:
    | number
    | {
        readonly barCount?: number;
        readonly bars?: BarRecord[];
        readonly ingestDirectly?: boolean;
        readonly feedMode?: "LIVE" | "DEMO";
        readonly healthReader?: HealthReader;
        readonly allowLiveTrading?: boolean;
      } = 30,
) {
  const opts =
    typeof barCountOrOptions === "number" ? { barCount: barCountOrOptions } : barCountOrOptions;
  const barCount = opts.barCount ?? 30;
  const dir = makeTempDir();
  const baseTs = 1_700_000_400_000;
  const bars: BarRecord[] =
    opts.bars ??
    Array.from({ length: barCount }, (_, i) => makeBar(baseTs + i * 60_000, "50000", "1m"));
  const feed = new FixtureMarketFeed({ bars });
  let clock = bars.length > 0 ? bars[bars.length - 1]!.tsEvent + 60_000 : baseTs;
  const now = () => clock;

  const df = new TalariaDataFoundation({
    dataDir: dir,
    feed,
    ...(opts.feedMode ? { feedMode: opts.feedMode } : {}),
    now,
  });
  if (opts.ingestDirectly) {
    for (const bar of bars) {
      await df.ingestBar(bar);
    }
  } else {
    await df.backfill({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
    });
  }

  const core = new DeterministicCore({
    dataFoundation: df,
    dbPath: path.join(dir, "core_state.sqlite"),
    includeClassicIndicators: false,
    ...(opts.healthReader ? { healthReader: opts.healthReader } : {}),
    execution: {
      enabled: true,
      ledgerDbPath: path.join(dir, "execution_ledger.sqlite"),
      ...(opts.allowLiveTrading !== undefined ? { allowLiveTrading: opts.allowLiveTrading } : {}),
    },
    now,
  });
  await core.initialize();
  const lastBar = bars[bars.length - 1];
  await core.processMarketTick(makeTick(lastBar ? lastBar.tsEvent : clock - 60_000, "50000"));

  const gateway = new PermissionGateway({
    dataFoundation: df,
    core,
    dbPath: path.join(dir, "gateway.sqlite"),
    ...(opts.healthReader ? { healthReader: opts.healthReader } : {}),
    now,
  });
  const server = new GatewayServer({
    gateway,
    dataDir: dir,
    port: 0,
    mode: "demo",
    now,
  });
  const descriptor = await server.start();

  cleanups.push(async () => {
    await server.stop();
    await gateway.dispose();
    core.close();
    await df.close();
  });

  const snapshot = await df.freezeEvidenceSnapshot(
    {
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      cutoffTs: clock,
      limitBars: 10,
      includeDerivatives: false,
    },
    "MANUAL_VIEW",
  );

  return {
    dir,
    baseTs,
    getClock: () => clock,
    setClock: (v: number) => {
      clock = v;
    },
    df,
    core,
    gateway,
    server,
    descriptor,
    snapshot,
  };
}

// ADR-0012: both approval paths check decision drift before sizing a resting order.
describe("Trade plan price drift", () => {
  const human = { principal: "HUMAN", actorId: "reviewer" } as const;
  const agent = { principal: "EXTERNAL_AGENT", actorId: "paper-agent" } as const;

  async function setupTrade() {
    const env = await setupPhase2Gateway();
    const { gateway, snapshot, getClock } = env;
    const [account] = await gateway.listSubAccounts(human);
    await gateway.upsertSubAccount(human, { ...account!, agentAutonomyMode: "PAPER_AUTONOMOUS" });
    await gateway.setTradingMode(human, "ACTIVE", "Price drift test");
    const plan = {
      kind: "trade_plan" as const,
      instrumentId: snapshot.instrumentId,
      snapshotId: snapshot.snapshotId,
      title: "Short on retest",
      rationale: "Rest above the 50000 snapshot close",
      evidenceRefs: [`${snapshot.snapshotId}#close`],
      payload: {
        instrumentId: snapshot.instrumentId,
        direction: "short",
        entryType: "LIMIT",
        entryPrice: "51000",
        stopLossPrice: "52000",
        takeProfitTargets: [{ price: "48000", ratioPct: "100" }],
        sizingMode: "r_unit",
        rUnitPct: "0.5",
        validUntilTs: getClock() + 600_000,
      },
    };
    return { ...env, plan };
  }

  async function emitFreshQuoteTick(
    env: Awaited<ReturnType<typeof setupPhase2Gateway>>,
    price: string,
    tsEvent = env.getClock(),
  ): Promise<void> {
    const tick = makeTick(tsEvent, price);
    await env.df.ingestBar(tick.bar!);
    await env.core.processMarketTick(tick);
    if (env.getClock() < tick.tsAvailable) {
      env.setClock(tick.tsAvailable);
    }
  }

  // canvas-ai-collaboration 05: the original is immutable even after review.
  it.each([true, false])("attributes the approved plan when human price edits = %s", async edited => {
    const env = await setupTrade();
    const { gateway, plan } = env;
    const draft = await gateway.submitDraft(agent, plan);
    const editedTradePlan = {
      ...plan.payload, stopLossPrice: edited ? "51900" : "52000.0",
    } as import("@talaria/types").TradePlanPayload;
    await expect(gateway.reviewDraft(agent, draft.draftId, { decision: "APPROVED", editedTradePlan })).rejects.toThrow();
    await expect(gateway.reviewDraft(human, draft.draftId, { decision: "APPROVED",
      editedTradePlan: { ...editedTradePlan, leverage: 42 } })).rejects.toMatchObject({ code: "INVALID_TRADE_PLAN" });
    await emitFreshQuoteTick(env, "50000");
    const result = await gateway.reviewDraft(human, draft.draftId, { decision: "APPROVED", editedTradePlan });
    expect(result.riskVerdict).toMatchObject({ approvedPlan: {
      source: edited ? "HUMAN" : "AI", draftId: draft.draftId,
      ...(edited ? { originDraftId: draft.draftId } : {}),
    }});
    expect(result.draft.payload).toEqual(draft.payload);
    expect(Boolean(result.draft.adoptedWithHumanEdits)).toBe(edited);
    if (edited) expect(result.draft.editedTradePlan?.stopLossPrice).toBe("51900");
  });

  it("checks edited prices against the original draft drift and expiry limits", async () => {
    const env = await setupTrade();
    const { gateway, plan } = env;
    const draft = await gateway.submitDraft(agent, plan);
    const editedTradePlan = { ...plan.payload, entryPrice:"50100" } as import("@talaria/types").TradePlanPayload;
    await emitFreshQuoteTick(env, "50750");
    await expect(gateway.reviewDraft(human, draft.draftId, { decision:"APPROVED", editedTradePlan }))
      .rejects.toMatchObject({code:"DRAFT_STALE"});
    env.setClock(plan.payload.validUntilTs);
    await expect(gateway.reviewDraft(human, draft.draftId, { decision:"APPROVED", editedTradePlan }))
      .rejects.toMatchObject({code:"DRAFT_EXPIRED"});
  });

  it("recovers the first closed breach from local bars missed while disconnected", async () => {
    const env = await setupTrade();
    const { snapshot, gateway, core, df } = env;
    const t = env.getClock();
    await gateway.publishBriefing(agent, {
      instrumentId:snapshot.instrumentId, snapshotId:snapshot.snapshotId, timeframe:"1m",
      title:"Resistance",summary:"Test",keyFindings:[],
      invalidation:{kind:"close_above",price:assertDecimalStr("50000")}
    });
    await df.ingestBar(makeBar(t,"50001","1m"));
    await df.ingestBar(makeBar(t+60000,"49999","1m"));
    env.setClock(t+120000);
    expect((await core.listBriefings(snapshot.instrumentId,"1m"))[0]).toMatchObject({
      status:"dormant",dormantReason:"close_above",dormantAtTs:t+60000
    });
  });

  it("previews the weighted risk verdict without consuming the reservation", async () => {
    const env = await setupTrade();
    await emitFreshQuoteTick(env, "50000");
    const { gateway, plan } = env;
    const payload = TradePlanPayloadSchema.parse({ ...plan.payload, takeProfitTargets: [
      { price: "50000", ratioPct: "50" }, { price: "47000", ratioPct: "50" },
    ] });
    const draft = await gateway.submitDraft(agent, { ...plan, payload });
    const preview = await gateway.previewSizing(human, { ...payload, entryPrice: payload.entryPrice!, plan: { ...payload, draftId: draft.draftId } });
    expect(preview.denial).toBeUndefined();
    expect(Number(preview.netRR)).toBeGreaterThan(1.5);
    expect(Number(preview.riskPct)).toBeGreaterThan(0);
    const reviewed = await gateway.reviewDraft(human, draft.draftId, { decision: "APPROVED" });
    expect(reviewed.riskVerdict).toMatchObject({ sizing: { qty: preview.qty, riskPct: preview.riskPct, netRR: preview.netRR } });
  });

  it("keeps the hourly expiry after a one-minute breach of an unscoped briefing", async () => {
    const env = await setupTrade();
    const { core, gateway, snapshot, setClock, getClock } = env;
    const { instrumentId, snapshotId } = snapshot;
    const t = getClock();
    await core.setFocusedStreams([{ instrumentId, timeframe:"1m" }, { instrumentId, timeframe:"1h" }]);
    const seen: CoreEvent[] = [];
    const stop = core.eventStream.subscribe(e => seen.push(e));
    vi.useFakeTimers({toFake:["setTimeout","clearTimeout"]});
    try {
      await gateway.publishBriefing(agent, { instrumentId, snapshotId, title:"Scoped", summary:"Test", keyFindings:[],
        invalidation:{kind:"close_below",price:assertDecimalStr("50000")},validUntilTs:t+120000 });
      setClock(t+60000);
      await core.processMarketTick(makeTick(t,"49900"));
      expect(seen).toContainEqual(expect.objectContaining({type:"briefing.updated",
        briefing:expect.objectContaining({dormantReason:"close_below",evaluationTimeframe:"1m"})}));
      expect((await core.replayBriefings(instrumentId,"1h",t+60000))[0]?.dormantAtTs).toBeUndefined();
      setClock(t+120000);
      await vi.advanceTimersByTimeAsync(120000);
      expect(seen).toContainEqual(expect.objectContaining({type:"briefing.updated",
        briefing:expect.objectContaining({dormantReason:"expired",evaluationTimeframe:"1h"})}));
    } finally { stop(); vi.useRealTimers(); }
  });

  it("projects only available breaches across real snapshots and late backfill", async () => {
    const { core, gateway, getClock, setClock, df, snapshot } = await setupTrade();
    const t = getClock(), instrumentId = snapshot.instrumentId;
    const price = assertDecimalStr("50000");
    await core.upsertOverlay({ instrumentId, timeframe: "1m", title: "Level", source: "AI", overlayId: "late",
      kind: "key_level", geometry: { kind: "key_level", price, startTs: t }, lineage: [],
      createdTs: t, updatedTs: t, active: true, lifecycle: { status: "active", reason: "level",
        purposes: [{ kind: "structure", description: "test" }], invalidation: { kind: "close_below", price } } });
    const freeze = (cutoffTs: number) => df.freezeEvidenceSnapshot({
      instrumentId, timeframe: "1m", cutoffTs, limitBars: 10, includeDerivatives: false,
    }, "MANUAL_VIEW");
    setClock(t+120000);
    await df.ingestBar(makeBar(t+60000, "49998", "1m"));
    const first = await freeze(t+120000);
    const get = async (id: string) => (await gateway.replaySnapshot(human, id)).overlays.find(o=>o.overlayId==="late");
    expect((await get(first.snapshotId))?.lifecycle?.dormantAtTs).toBe(t+120000);
    setClock(t+180000);
    await df.ingestBar({ ...makeBar(t, "49999", "1m"), tsAvailable: t+180000 });
    const live = (await core.listOverlays(instrumentId, "1m")).find(o=>o.overlayId==="late")!;
    expect(live.lifecycle?.dormantAtTs).toBe(t+60000);
    expect(thesisAt(live, t+60000).lifecycle?.status).toBe("active");
    expect(thesisAt(live, t+120000).lifecycle?.dormantAtTs).toBe(t+120000);
    expect((await get(first.snapshotId))?.lifecycle?.dormantAtTs).toBe(t+120000);
    expect((await get(snapshot.snapshotId))?.lifecycle?.status).toBe("active");
    const brief = await gateway.publishBriefing(agent, { instrumentId, timeframe: "1m", snapshotId:snapshot.snapshotId,
      title:"Later", summary:"Linked", keyFindings:[], evidenceRefs:["overlay:late"] });
    expect(brief.dormantAtTs).toBe(t+60000);
    const frozen = await freeze(t+180000);
    setClock(t+240000);
    await core.deactivateBriefing(brief.briefingId);
    const historical = (await gateway.replaySnapshot(human, frozen.snapshotId)).briefings?.find(b=>b.briefingId===brief.briefingId);
    expect(historical).toMatchObject({active:true, status:"dormant", dormantAtTs:t+60000});
    expect(historical?.deactivatedTs).toBeUndefined();
    await core.upsertOverlay({...core.getOverlay("late")!,timeframe:"1h",updatedTs:t+240000});
    expect((await get(first.snapshotId))?.timeframe).toBe("1m");
    expect((await get(first.snapshotId))?.lifecycle?.dormantAtTs).toBe(t+120000);
  });

  // canvas-ai-collaboration 03
  it("archives AI analysis on the first closed breach and leaves the original overlay active", async () => {
    const env = await setupTrade();
    const { core, gateway, plan, getClock } = env;
    const t = getClock();
    const common = { instrumentId: plan.instrumentId, snapshotId: plan.snapshotId,
      timeframe: "1m" as const, title: "Support" };
    const invalidation = { kind: "close_below" as const, price: assertDecimalStr("50000") };
    await core.upsertOverlay({ ...common, kind: "zone", overlayId: "support", source: "AI",
      geometry: { kind: "zone", lowerPrice: invalidation.price, upperPrice: assertDecimalStr("50100"), startTs: t },
      lineage: [], lifecycle: { status: "active", invalidation, reason: "test",
        purposes: [{kind: "structure", description: "support"}] }, createdTs: t, updatedTs: t, active: true });
    await gateway.publishBriefing(agent, { ...common, evidenceRefs: ["overlay:support"], summary: "Test", keyFindings: [] });
    const overlay = async () => (await core.listOverlays(plan.instrumentId, "1m")).find(o => o.overlayId === "support");
    const expiring = await gateway.publishBriefing(agent, {
      ...common, title:"Deadline",validUntilTs: t+30000,summary:"Expiry",keyFindings:[]
    });
    const wick = makeTick(t,"49999");
    await core.processMarketTick({ ...wick, isBarClosed:false, bar: { ...wick.bar, isClosed:false } });
    await emitFreshQuoteTick(env,"50000");
    expect((await overlay())?.lifecycle?.status).toBe("active");
    await emitFreshQuoteTick(env,"49999");
    await emitFreshQuoteTick(env,"49998");
    const expected = { status: "dormant", dormantAtTs: t + 120000, dormantReason: "close_below" };
    expect((await overlay())?.lifecycle).toMatchObject(expected);
    const briefs = await core.listBriefings(plan.instrumentId,"1m");
    expect(briefs.find(b=>b.title==="Support")).toMatchObject(expected);
    expect(briefs.find(b=>b.briefingId===expiring.briefingId)).toMatchObject({
      status:"dormant", dormantAtTs:t+30000, dormantReason:"expired"
    });
    expect(core.getOverlay("support")).toMatchObject({active:true, lifecycle:{status:"active"}});
  });

  it.each(["LIMIT", "POST_ONLY"])("rests a distant %s at its own price at exactly 50 bps of drift", async (entryType) => {
    const env = await setupTrade();
    const { gateway, plan } = env;
    await emitFreshQuoteTick(env, "50250");
    const result = await gateway.executePaperTradePlan(agent, {
      ...plan, payload: { ...plan.payload, entryType },
    });
    expect(result.executionResult).toMatchObject({
      round: { status: "PENDING_ENTRY" },
      order: { type: entryType, price: "51000", status: "OPEN", filledQty: "0" },
    });
  });

  it("blocks autonomous execution when the market drifts close to the limit but far from the snapshot", async () => {
    const env = await setupTrade();
    const { gateway, plan } = env;
    await emitFreshQuoteTick(env, "50750");
    await expect(gateway.executePaperTradePlan(agent, plan)).rejects.toMatchObject({
      code: "DRAFT_STALE",
      details: { referencePrice: "50000", latestPrice: "50750", driftBps: "150.00", maxPriceDriftBps: 50 },
    });
  });

  it("fills a reviewed buy limit at its target only after the market trades through it", async () => {
    const env = await setupTrade();
    const { gateway, core, getClock, plan } = env;
    const draft = await gateway.submitDraft(agent, {
      ...plan,
      title: "Long on pullback",
      rationale: "Rest below the 50000 snapshot close",
      payload: {
        ...plan.payload,
        direction: "long",
        entryPrice: "49000",
        stopLossPrice: "48000",
        takeProfitTargets: [{ price: "52000", ratioPct: "100" }],
      },
    });
    await emitFreshQuoteTick(env, "50000");
    await gateway.reviewDraft(human, draft.draftId, { decision: "APPROVED" });
    await core.processMarketTick(makeTick(getClock(), "49000"));
    expect(await gateway.listExecutionFills(human)).toHaveLength(0);
    const tick = makeTick(getClock() + 60_000, "49000");
    await core.processMarketTick({
      ...tick,
      bar: { ...tick.bar, low: assertDecimalStr("48999.9") },
    });
    expect(await gateway.listExecutionFills(human)).toMatchObject([
      { side: "BUY", price: "49000", isMaker: true },
    ]);
  });

  it("checks human approval against the snapshot with the configured threshold and explicit override", async () => {
    const env = await setupTrade();
    const { gateway, plan } = env;
    const draft = await gateway.submitDraft(agent, {
      ...plan, payload: { ...plan.payload, maxPriceDriftBps: 10 },
    });
    await emitFreshQuoteTick(env, "50100");
    await expect(gateway.reviewDraft(human, draft.draftId, { decision: "APPROVED" })).rejects.toMatchObject({
      code: "DRAFT_STALE",
      details: { referencePrice: "50000", driftBps: "20.00", maxPriceDriftBps: 10 },
    });
    const result = await gateway.reviewDraft(human, draft.draftId, {
      decision: "APPROVED", acknowledgeStale: true,
    });
    expect(result.executionResult).toMatchObject({ order: { price: "51000", status: "OPEN" } });
  });

  it("keeps an explicit MARKET reference price ahead of the snapshot close", async () => {
    const env = await setupTrade();
    const { gateway, plan } = env;
    await emitFreshQuoteTick(env, "50000");
    await expect(gateway.executePaperTradePlan(agent, {
      ...plan, payload: { ...plan.payload, entryType: "MARKET" },
    })).rejects.toMatchObject({ code: "DRAFT_STALE", details: { referencePrice: "51000" } });
  });

  it("rejects a limit without a snapshot close even when the reviewer acknowledges drift", async () => {
    const { gateway, df, plan, snapshot } = await setupTrade();
    const draft = await gateway.submitDraft(agent, plan);
    // Simulate a snapshot whose bar data is unavailable at review time.
    vi.spyOn(df, "getEvidenceSnapshot").mockResolvedValueOnce({ ...snapshot, view: undefined });
    await expect(gateway.reviewDraft(human, draft.draftId, {
      decision: "APPROVED", acknowledgeStale: true,
    })).rejects.toMatchObject({ code: "SNAPSHOT_INVALID" });
  });

  it("never substitutes the limit snapshot for a missing current quote", async () => {
    const { gateway, core, df, plan } = await setupTrade();
    const draft = await gateway.submitDraft(agent, plan);
    // Neither the execution engine nor the historical feed can supply a quote.
    const seamWithQuote = core.executionSeam as {
      getLatestIndependentQuote?: (id: string) => unknown;
    };
    if (typeof seamWithQuote.getLatestIndependentQuote === "function") {
      vi.spyOn(seamWithQuote, "getLatestIndependentQuote").mockReturnValue(undefined);
    }
    vi.spyOn(core.executionSeam, "getLatestMarketPrice").mockReturnValue(undefined);
    vi.spyOn(df, "queryPit").mockRejectedValue(new Error("Feed unavailable"));
    await expect(gateway.reviewDraft(human, draft.draftId, {
      decision: "APPROVED",
    })).rejects.toMatchObject({ code: "NO_MARKET_PRICE" });
  });
});

describe("Phase 2B Execution & Backtest Gateway + MCP Integration", () => {
  it("enforces EXTERNAL_AGENT RBAC boundaries, bypass denials, DRAFT_EXPIRED, DRAFT_STALE, and optimistic concurrency", async () => {
    const env = await setupPhase2Gateway();
    const { descriptor, snapshot, core, baseTs, setClock, getClock } = env;
    const baseUrl = descriptor.baseUrl;
    const humanAuth = { authorization: `Bearer ${descriptor.tokens.HUMAN}` };
    const agentAuth = { authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}` };

    // 1. Malformed trade_plan draft rejected with 400
    const badDraftRes = await fetch(`${baseUrl}/api/drafts`, {
      method: "POST",
      headers: { ...agentAuth, "content-type": "application/json" },
      body: JSON.stringify({
        instrumentId: "BTC-USDT-PERP",
        snapshotId: snapshot.snapshotId,
        kind: "trade_plan",
        title: "Invalid",
        rationale: "Missing stop",
        evidenceRefs: [`${snapshot.snapshotId}#1`],
        payload: { instrumentId: "BTC-USDT-PERP", direction: "long" },
      }),
    });
    expect(badDraftRes.status).toBe(400);

    // 2. Direct order / trade bypass routes forbidden (403 DIRECT_ORDER_FORBIDDEN)
    const bypassRes = await fetch(`${baseUrl}/api/orders`, {
      method: "POST",
      headers: { ...agentAuth, "content-type": "application/json" },
      body: JSON.stringify({ symbol: "BTCUSDT" }),
    });
    expect(bypassRes.status).toBe(403);
    expect(((await bypassRes.json()) as { code: string }).code).toBe("DIRECT_ORDER_FORBIDDEN");

    // 3. Submit valid AI trade_plan draft
    const nowTs = getClock();
    const validPayload = {
      instrumentId: "BTC-USDT-PERP",
      direction: "long",
      entryType: "MARKET",
      entryPrice: "50000",
      stopLossPrice: "49000",
      takeProfitTargets: [{ price: "52000", ratioPct: "100" }],
      sizingMode: "r_unit",
      rUnitPct: "1",
      leverage: 10,
      marginMode: "isolated",
      validUntilTs: nowTs + 60_000,
      maxPriceDriftBps: 50,
    };
    const draftRes = await fetch(`${baseUrl}/api/drafts`, {
      method: "POST",
      headers: { ...agentAuth, "content-type": "application/json" },
      body: JSON.stringify({
        instrumentId: "BTC-USDT-PERP",
        snapshotId: snapshot.snapshotId,
        kind: "trade_plan",
        title: "AI Long Plan",
        rationale: "Breakout hold",
        evidenceRefs: [`${snapshot.snapshotId}#bar`],
        payload: validPayload,
      }),
    });
    expect(draftRes.status).toBe(201);
    const draft = (await draftRes.json()) as ProposalDraft;
    expect(draft.version).toBe(1);
    expect(draft.contentHash).toMatch(/^[a-f0-9]{64}$/);

    // 4. EXTERNAL_AGENT denied approve / intervene / mode switch / account write / reconcile / release stop
    const agentModeRes = await fetch(`${baseUrl}/api/system/mode`, {
      method: "POST",
      headers: { ...agentAuth, "content-type": "application/json" },
      body: JSON.stringify({ mode: "ACTIVE", reason: "agent attempt" }),
    });
    expect(agentModeRes.status).toBe(403);

    const agentApproveRes = await fetch(`${baseUrl}/api/drafts/${draft.draftId}/review`, {
      method: "POST",
      headers: { ...agentAuth, "content-type": "application/json" },
      body: JSON.stringify({ decision: "APPROVED" }),
    });
    expect(agentApproveRes.status).toBe(403);

    const agentInterveneRes = await fetch(`${baseUrl}/api/execution/intervene`, {
      method: "POST",
      headers: { ...agentAuth, "content-type": "application/json" },
      body: JSON.stringify({
        commandId: "cmd-agent-1",
        subAccountId: "paper-default",
        roundId: "r-none",
        kind: "CLOSE_ALL",
        basedOnLedgerSeq: 0,
        actorId: "agent",
        tsUtc: nowTs,
      }),
    });
    expect(agentInterveneRes.status).toBe(403);

    const agentReconcileRes = await fetch(`${baseUrl}/api/execution/reconcile`, {
      method: "POST",
      headers: { ...agentAuth, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(agentReconcileRes.status).toBe(403);

    const agentUpsertAcctRes = await fetch(`${baseUrl}/api/execution/accounts`, {
      method: "PUT",
      headers: { ...agentAuth, "content-type": "application/json" },
      body: JSON.stringify({
        subAccountId: "rogue",
        displayName: "Rogue",
        mode: "paper",
        venue: "binance",
        marginMode: "isolated",
        initialBalance: "10000",
        quoteAsset: "USDT",
        maxLeverage: 10,
        defaultRUnitPct: "1",
        maxOpenRiskRPct: "5",
        maxDailyDrawdownPct: "5",
        consecutiveLossReduceThreshold: 3,
        minNetRR: "1",
        createdTs: nowTs,
      }),
    });
    expect(agentUpsertAcctRes.status).toBe(403);

    // Switch HUMAN to ACTIVE so trade_plan.approve reaches conflict/stale/expiry gates
    const modeRes = await fetch(`${baseUrl}/api/system/mode`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({ mode: "ACTIVE", reason: "Human enables paper execution" }),
    });
    expect(modeRes.status).toBe(200);

    // 5. Optimistic concurrency conflict (wrong expectedVersion & wrong contentHash)
    const conflictRes = await fetch(`${baseUrl}/api/drafts/${draft.draftId}/review`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({
        decision: "APPROVED",
        expectedVersion: 99,
      }),
    });
    expect(conflictRes.status).toBe(409);

    // 6. DRAFT_STALE check: market moves +200 bps (50000 -> 51000 > 50 bps) via fresh mark_price quote before validUntilTs
    await core.executionEngine!.processDerivativeRecord({
      instrumentId: "BTC-USDT-PERP",
      kind: "mark_price",
      tsEvent: nowTs + 5_000,
      tsAvailable: nowTs + 5_000,
      value: assertDecimalStr("51000"),
    });
    setClock(nowTs + 5_000);
    const staleRes = await fetch(`${baseUrl}/api/drafts/${draft.draftId}/review`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({
        decision: "APPROVED",
        expectedVersion: draft.version,
        expectedContentHash: draft.contentHash,
      }),
    });
    expect(staleRes.status).toBe(409);
    const staleBody = (await staleRes.json()) as { code: string };
    expect(staleBody.code).toBe("DRAFT_STALE");

    // 7. DRAFT_EXPIRED check: advance clock past validUntilTs -> auto-EXPIRED
    setClock(nowTs + 120_000);
    const expiredRes = await fetch(`${baseUrl}/api/drafts/${draft.draftId}/review`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({
        decision: "APPROVED",
        acknowledgeStale: true,
      }),
    });
    expect(expiredRes.status).toBe(409);
    expect(((await expiredRes.json()) as { code: string }).code).toBe("DRAFT_EXPIRED");

    // Verify all EXTERNAL_AGENT DENY audits were recorded
    const auditRes = await fetch(`${baseUrl}/api/audit?principal=EXTERNAL_AGENT&decision=DENY`, {
      headers: humanAuth,
    });
    expect(auditRes.status).toBe(200);
    const denyAudits = (await auditRes.json()) as AuditRecord[];
    expect(denyAudits.length).toBeGreaterThanOrEqual(6);

    // MCP exposed tool surface MUST NOT expose any execution / approve / intervene / mode / release tools
    const mcpTransport = new StreamableHTTPClientTransport(new URL(descriptor.mcpUrl), {
      requestInit: { headers: agentAuth },
    });
    const mcpClient = new Client({ name: "phase2-mcp-audit", version: "1.0.0" });
    await mcpClient.connect(mcpTransport);
    cleanups.push(() => mcpClient.close());
    const { tools } = await mcpClient.listTools();
    const toolNames = tools.map((t) => t.name);
    expect(toolNames.sort()).toEqual([...MCP_TOOL_NAMES].sort());
    for (const forbidden of [
      "approve_trade_plan",
      "review_draft",
      "intervene_execution",
      "set_trading_mode",
      "release_latching_stop",
      "submit_order",
      "reconcile_execution",
    ]) {
      expect(toolNames).not.toContain(forbidden);
    }
    expect(baseTs).toBeGreaterThan(0);
  });

  it("executes HUMAN trade_plan -> fill -> interventions -> ledger/journal queries + MCP BacktestJob", async () => {
    const env = await setupPhase2Gateway(36);
    const { descriptor, snapshot, getClock } = env;
    const baseUrl = descriptor.baseUrl;
    const humanAuth = { authorization: `Bearer ${descriptor.tokens.HUMAN}` };
    const agentAuth = { authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}` };
    const nowTs = getClock();

    // Activate execution
    await fetch(`${baseUrl}/api/system/mode`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({ mode: "ACTIVE", reason: "Start paper trading" }),
    });

    // Connect MCP client as EXTERNAL_AGENT
    const mcpTransport = new StreamableHTTPClientTransport(new URL(descriptor.mcpUrl), {
      requestInit: { headers: agentAuth },
    });
    const mcpClient = new Client({ name: "phase2-mcp-flow", version: "1.0.0" });
    await mcpClient.connect(mcpTransport);
    cleanups.push(() => mcpClient.close());

    // 1. Preview sizing via HTTP & MCP
    const sizingRes = await fetch(`${baseUrl}/api/execution/sizing-preview`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({
        instrumentId: "BTC-USDT-PERP",
        direction: "long",
        entryPrice: "50000",
        stopLossPrice: "49000",
        takeProfitPrice: "53000",
        sizingMode: "r_unit",
        rUnitPct: "1",
        leverage: 10,
      }),
    });
    expect(sizingRes.status).toBe(200);
    const sizingJson = (await sizingRes.json()) as { qty: string };
    expect(Number(sizingJson.qty)).toBeGreaterThan(0);

    const mcpSizing = parseMcpText(
      (await mcpClient.callTool({
        name: "preview_position_sizing",
        arguments: {
          instrumentId: "BTC-USDT-PERP",
          direction: "long",
          entryPrice: "50000",
          stopLossPrice: "49000",
          takeProfitPrice: "53000",
          sizingMode: "r_unit",
          rUnitPct: "1",
        },
      })) as never,
    ) as { qty: string };
    expect(mcpSizing.qty).toBe(sizingJson.qty);

    // 2. AI submits trade_plan draft via MCP `submit_trade_plan_draft`
    const submittedDraft = parseMcpText(
      (await mcpClient.callTool({
        name: "submit_trade_plan_draft",
        arguments: {
          instrumentId: "BTC-USDT-PERP",
          snapshotId: snapshot.snapshotId,
          title: "MCP Long BTC",
          rationale: "Verified support hold",
          evidenceRefs: [`${snapshot.snapshotId}#close`],
          payload: {
            instrumentId: "BTC-USDT-PERP",
            direction: "long",
            entryType: "MARKET",
            entryPrice: "50000",
            stopLossPrice: "49000",
            takeProfitTargets: [{ price: "53000", ratioPct: "100" }],
            sizingMode: "r_unit",
            rUnitPct: "1",
            leverage: 10,
            marginMode: "isolated",
            validUntilTs: nowTs + 600_000,
          },
        },
      })) as never,
    ) as ProposalDraft;
    expect(submittedDraft.status).toBe("PENDING_REVIEW");

    // 3. HUMAN approves trade_plan with version/hash/deliberationMs after fresh post-snapshot quote
    const freshTick = makeTick(getClock(), "50000");
    await env.df.ingestBar(freshTick.bar!);
    await env.core.processMarketTick(freshTick);
    env.setClock(freshTick.tsAvailable);
    const approveRes = await fetch(`${baseUrl}/api/drafts/${submittedDraft.draftId}/review`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({
        decision: "APPROVED",
        expectedVersion: submittedDraft.version,
        expectedContentHash: submittedDraft.contentHash,
        deliberationMs: 1200,
      }),
    });
    expect(approveRes.status).toBe(200);
    const approvedBody = (await approveRes.json()) as {
      draft: ProposalDraft;
      executionResult: { round: { roundId: string; ledgerSeq: number; currentQty: string } };
    };
    expect(approvedBody.draft.status).toBe("APPROVED");
    expect(approvedBody.draft.executionRoundId).toBeTruthy();
    const roundId = approvedBody.executionResult.round.roundId;
    expect(Number(approvedBody.executionResult.round.currentQty)).toBeGreaterThan(0);

    // 4. Stale basedOnLedgerSeq intervention rejected with 409 COMMAND_STALE
    const staleIntRes = await fetch(`${baseUrl}/api/execution/intervene`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({
        commandId: "cmd-stale-1",
        subAccountId: "paper-default",
        roundId,
        kind: "TIGHTEN_STOP",
        basedOnLedgerSeq: 0,
        newStopLossPrice: "49500",
        actorId: "human-1",
        tsUtc: nowTs + 1000,
      }),
    });
    expect(staleIntRes.status).toBe(409);

    // Fetch fresh summary/rounds to get latest ledgerSeq
    const mcpSummary = parseMcpText(
      (await mcpClient.callTool({
        name: "get_execution_account_summary",
        arguments: { subAccountId: "paper-default" },
      })) as never,
    ) as { ledgerSeq: number };

    // 5. Tighten stop + duplicate commandId idempotency NOOP -> then CLOSE_ALL
    const tightenCmd = {
      commandId: "cmd-tighten-1",
      subAccountId: "paper-default",
      roundId,
      kind: "TIGHTEN_STOP",
      basedOnLedgerSeq: mcpSummary.ledgerSeq,
      newStopLossPrice: "49500",
      actorId: "human-1",
      tsUtc: nowTs + 2000,
    };
    const tightenRes1 = await fetch(`${baseUrl}/api/execution/intervene`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify(tightenCmd),
    });
    expect(tightenRes1.status).toBe(200);
    const tightenBody1 = (await tightenRes1.json()) as { status: string; ledgerSeq: number };
    expect(tightenBody1.status).toBe("APPLIED");

    const tightenRes2 = await fetch(`${baseUrl}/api/execution/intervene`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify(tightenCmd),
    });
    expect(tightenRes2.status).toBe(200);
    const tightenBody2 = (await tightenRes2.json()) as {
      status: string;
      ledgerSeq: number;
      round?: { interventionCount: number };
    };
    expect(tightenBody2.ledgerSeq).toBe(tightenBody1.ledgerSeq);
    expect(tightenBody2.round?.interventionCount).toBe(1);

    // Refresh ledgerSeq then CLOSE_ALL
    const roundsAfter = (await (
      await fetch(`${baseUrl}/api/execution/rounds?subAccountId=paper-default`, {
        headers: humanAuth,
      })
    ).json()) as Array<{ roundId: string; ledgerSeq: number }>;
    const closeRes = await fetch(`${baseUrl}/api/execution/intervene`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({
        commandId: "cmd-close-1",
        subAccountId: "paper-default",
        roundId,
        kind: "CLOSE_ALL",
        basedOnLedgerSeq: roundsAfter[0]!.ledgerSeq,
        actorId: "human-1",
        tsUtc: nowTs + 3000,
      }),
    });
    expect(closeRes.status).toBe(200);

    // Check read-only ledger & MCP trade journal queries
    const ledgerRes = await fetch(`${baseUrl}/api/execution/ledger?subAccountId=paper-default`, {
      headers: humanAuth,
    });
    expect(ledgerRes.status).toBe(200);
    expect(((await ledgerRes.json()) as unknown[]).length).toBeGreaterThanOrEqual(2);

    const mcpJournal = parseMcpText(
      (await mcpClient.callTool({
        name: "list_trade_journal",
        arguments: { subAccountId: "paper-default" },
      })) as never,
    ) as { entries: unknown[]; summary: { totalTrades: number } };
    expect(mcpJournal.summary.totalTrades).toBeGreaterThanOrEqual(1);

    // 6. Async BacktestJob via MCP + poll via HTTP
    const firstBarTs = nowTs - 36 * 60_000;
    const btSubmit = parseMcpText(
      (await mcpClient.callTool({
        name: "submit_backtest_job",
        arguments: {
          instrumentId: "BTC-USDT-PERP",
          timeframe: "1m",
          startTs: firstBarTs,
          endTs: nowTs,
          warmupBars: 5,
          strategy: {
            fixedStopLossPct: "2",
            takeProfitRR: "2",
            rUnitPct: "1",
          },
        },
      })) as never,
    ) as BacktestJobRecord;
    expect(btSubmit.jobId).toBeTruthy();

    let finalBt: BacktestJobRecord | null = null;
    for (let i = 0; i < 40; i += 1) {
      const pollRes = await fetch(`${baseUrl}/api/research/backtests/${btSubmit.jobId}`, {
        headers: humanAuth,
      });
      finalBt = (await pollRes.json()) as BacktestJobRecord;
      if (finalBt.status === "completed" || finalBt.status === "failed" || finalBt.status === "cancelled") {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(finalBt?.status).toBe("completed");
    expect(finalBt?.sets[0]?.report.waterfall.identityResidual).toBe("0");
  });

  it("enforces paper-only AI autonomy on PAPER_AUTONOMOUS sub-account with lifecycle reverse wakeups while blocking DRAFT_ONLY, live, and WIDEN_STOP", async () => {
    const env = await setupPhase2Gateway({ barCount: 36, allowLiveTrading: true });
    const { descriptor, snapshot, core, gateway, getClock, setClock } = env;
    const baseUrl = descriptor.baseUrl;
    const humanAuth = { authorization: `Bearer ${descriptor.tokens.HUMAN}` };
    const agentAuth = { authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}` };
    const nowTs = getClock();

    const mcpTransport = new StreamableHTTPClientTransport(new URL(descriptor.mcpUrl), {
      requestInit: { headers: agentAuth },
    });
    const mcpClient = new Client({ name: "phase2-paper-autonomy", version: "1.0.0" });
    await mcpClient.connect(mcpTransport);
    cleanups.push(() => mcpClient.close());

    // 1. Live sub-account cannot enable PAPER_AUTONOMOUS (rejected at HTTP/schema gate)
    const baseSub = parseMcpText(
      (await mcpClient.callTool({
        name: "list_execution_sub_accounts",
        arguments: {},
      })) as never,
    ) as SubAccountConfig[];
    expect(baseSub.some((s) => s.subAccountId === "paper-default")).toBe(true);
    const templateSub = baseSub[0]!;

    const forbiddenLiveAutoRes = await fetch(`${baseUrl}/api/execution/accounts`, {
      method: "PUT",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({
        ...templateSub,
        subAccountId: "live-bad",
        displayName: "Bad Live Auto",
        mode: "live",
        agentAutonomyMode: "PAPER_AUTONOMOUS",
        updatedTs: nowTs,
      }),
    });
    expect(forbiddenLiveAutoRes.status).toBe(400);

    // 2. Create valid live (DRAFT_ONLY) and opted-in autonomous paper sub-account
    const createLiveRes = await fetch(`${baseUrl}/api/execution/accounts`, {
      method: "PUT",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({
        ...templateSub,
        subAccountId: "live-acct",
        displayName: "Live Account",
        mode: "live",
        agentAutonomyMode: "DRAFT_ONLY",
        updatedTs: nowTs,
      }),
    });
    expect(createLiveRes.status).toBe(200);

    const createAutoPaperRes = await fetch(`${baseUrl}/api/execution/accounts`, {
      method: "PUT",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({
        ...templateSub,
        subAccountId: "paper-agent-lab",
        displayName: "Paper Agent Lab",
        mode: "paper",
        agentAutonomyMode: "PAPER_AUTONOMOUS",
        maxDailyAutonomousTrades: 10,
        maxHourlyAutonomousTrades: 4,
        updatedTs: nowTs,
      }),
    });
    expect(createAutoPaperRes.status).toBe(200);

    core.executionEngine?.setReconcileHandler(async (subAccountId, trigger) => ({
      reportId: `rec-${subAccountId}`,
      subAccountId,
      venue: "binance",
      trigger,
      status: "MATCHED",
      checkedTs: getClock(),
      venuePositionCount: 0,
      venueOpenOrderCount: 0,
      venueAlgoOrderCount: 0,
      voidedPendingOrders: 0,
      resolvedUnknownOutbox: 0,
      discrepancies: [],
      recommendedMode: "ACTIVE",
    }));

    // Switch mode ACTIVE
    const modeRes = await fetch(`${baseUrl}/api/system/mode`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({ mode: "ACTIVE", reason: "Enable autonomous paper test" }),
    });
    expect(modeRes.status).toBe(200);

    // 3. Autonomous execution rejected on DRAFT_ONLY paper-default and live-acct
    for (const blockedSubId of ["paper-default", "live-acct"] as const) {
      const blockedRes = await mcpClient.callTool({
        name: "execute_paper_trade_plan",
        arguments: {
          instrumentId: "BTC-USDT-PERP",
          snapshotId: snapshot.snapshotId,
          title: `Attempt on ${blockedSubId}`,
          rationale: "Should be blocked",
          evidenceRefs: [`${snapshot.snapshotId}#close`],
          payload: {
            subAccountId: blockedSubId,
            instrumentId: "BTC-USDT-PERP",
            direction: "long",
            entryType: "MARKET",
            entryPrice: "50000",
            stopLossPrice: "49000",
            takeProfitTargets: [{ price: "53000", ratioPct: "100" }],
            sizingMode: "r_unit",
            rUnitPct: "1",
            leverage: 5,
            marginMode: "isolated",
            validUntilTs: nowTs + 600_000,
          },
        },
      });
      expect(blockedRes.isError).toBe(true);
      const errBody = parseMcpText(blockedRes as never) as { code?: string };
      expect(errBody.code).toBe("PAPER_AUTONOMY_REQUIRED");
    }

    // 4. Execute autonomously on paper-agent-lab after fresh post-snapshot quote
    const autoFreshTick = makeTick(getClock(), "50000");
    await env.df.ingestBar(autoFreshTick.bar!);
    await core.processMarketTick(autoFreshTick);
    setClock(autoFreshTick.tsAvailable);
    const execRes = await mcpClient.callTool({
      name: "execute_paper_trade_plan",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        snapshotId: snapshot.snapshotId,
        title: "Autonomous Paper Long",
        rationale: "Breakout above 50000",
        evidenceRefs: [`${snapshot.snapshotId}#close`],
        payload: {
          subAccountId: "paper-agent-lab",
          instrumentId: "BTC-USDT-PERP",
          direction: "long",
          entryType: "MARKET",
          entryPrice: "50000",
          stopLossPrice: "49000",
          takeProfitTargets: [{ price: "53000", ratioPct: "100" }],
          sizingMode: "r_unit",
          rUnitPct: "1",
          leverage: 5,
          marginMode: "isolated",
          validUntilTs: nowTs + 600_000,
        },
      },
    });
    expect(execRes.isError).toBeFalsy();
    const execBody = parseMcpText(execRes as never) as {
      draft: ProposalDraft;
      executionResult: { round: { roundId: string; ledgerSeq: number; status: string } };
    };
    expect(execBody.draft.status).toBe("APPROVED");
    const roundId = execBody.executionResult.round.roundId;
    expect(roundId).toBeTruthy();

    // Reverse wakeup on fill must be created
    const wakeupsAfterFill = parseMcpText(
      (await mcpClient.callTool({
        name: "list_wakeup_events",
        arguments: { limit: 10 },
      })) as never,
    ) as { wakeups: WakeupEvent[] };
    expect(wakeupsAfterFill.wakeups.some((w) => w.note?.includes("[EXECUTION_ROUND_FILLED]"))).toBe(
      true,
    );

    // 5. WIDEN_STOP is forbidden via direct gateway call and MCP schema
    await expect(
      gateway.intervenePaperPosition(
        { principal: "EXTERNAL_AGENT", actorId: "mcp-test" },
        {
          commandId: "cmd-widen-denied",
          subAccountId: "paper-agent-lab",
          roundId,
          kind: "WIDEN_STOP" as never,
          newStopLossPrice: assertDecimalStr("48000"),
        },
      ),
    ).rejects.toThrow(/FORBIDDEN_AUTONOMOUS_INTERVENTION/);

    // 6. TIGHTEN_STOP -> REDUCE_RATIO -> CLOSE_ALL succeed on paper-agent-lab and emit lifecycle wakeups
    setClock(getClock() + 1_000);
    const tightenRes = await mcpClient.callTool({
      name: "intervene_paper_position",
      arguments: {
        commandId: "cmd-auto-tighten",
        subAccountId: "paper-agent-lab",
        roundId,
        kind: "TIGHTEN_STOP",
        newStopLossPrice: "49500",
      },
    });
    expect(tightenRes.isError).toBeFalsy();
    expect((parseMcpText(tightenRes as never) as { status: string }).status).toBe("APPLIED");

    setClock(getClock() + 1_000);
    const reduceRes = await mcpClient.callTool({
      name: "intervene_paper_position",
      arguments: {
        commandId: "cmd-auto-reduce",
        subAccountId: "paper-agent-lab",
        roundId,
        kind: "REDUCE_RATIO",
        reduceRatioPct: "50",
      },
    });
    expect(reduceRes.isError).toBeFalsy();
    expect((parseMcpText(reduceRes as never) as { status: string }).status).toBe("APPLIED");

    setClock(nowTs + 3_000);
    const closeRes = await mcpClient.callTool({
      name: "intervene_paper_position",
      arguments: {
        commandId: "cmd-auto-close",
        subAccountId: "paper-agent-lab",
        roundId,
        kind: "CLOSE_ALL",
      },
    });
    expect(closeRes.isError).toBeFalsy();
    expect((parseMcpText(closeRes as never) as { status: string }).status).toBe("APPLIED");

    const wakeupsAfterClose = parseMcpText(
      (await mcpClient.callTool({
        name: "list_wakeup_events",
        arguments: { limit: 20 },
      })) as never,
    ) as { wakeups: WakeupEvent[] };
    expect(
      wakeupsAfterClose.wakeups.some((w) => w.note?.includes("[EXECUTION_ROUND_REDUCED]")),
    ).toBe(true);
    expect(
      wakeupsAfterClose.wakeups.some((w) => w.note?.includes("[EXECUTION_ROUND_CLOSED]")),
    ).toBe(true);

    // Audits contain both DENY (PAPER_AUTONOMY_REQUIRED / FORBIDDEN_AUTONOMOUS_INTERVENTION) and ALLOW entries
    const auditsRes = await fetch(`${baseUrl}/api/audit?limit=50`, { headers: humanAuth });
    expect(auditsRes.status).toBe(200);
    const audits = (await auditsRes.json()) as AuditRecord[];
    expect(audits.some((a) => a.action === "paper_agent.execute" && a.decision === "ALLOW")).toBe(true);
    expect(audits.some((a) => a.action === "paper_agent.execute" && a.decision === "DENY")).toBe(true);
    expect(audits.some((a) => a.action === "paper_agent.intervene" && a.decision === "ALLOW")).toBe(true);
    expect(audits.some((a) => a.action === "paper_agent.intervene" && a.decision === "DENY")).toBe(true);
  });

  it("blocks EXTERNAL_AGENT new/add-on entries, drafts, and sizing preview on degraded/unhealthy health while allowing escape hatches, reads/downloads, and HUMAN mild-degraded trading", async () => {
    let clockRef = () => 1_700_000_400_000;
    const healthHub = createTestHealthHub(() => clockRef());
    const env = await setupPhase2Gateway({ barCount: 36, healthReader: healthHub });
    clockRef = env.getClock;
    const { descriptor, snapshot, core, baseTs, getClock, setClock } = env;
    const baseUrl = descriptor.baseUrl;
    const humanAuth = { authorization: `Bearer ${descriptor.tokens.HUMAN}` };
    const agentAuth = { authorization: `Bearer ${descriptor.tokens.EXTERNAL_AGENT}` };
    const nowTs = getClock();

    const mcpTransport = new StreamableHTTPClientTransport(new URL(descriptor.mcpUrl), {
      requestInit: { headers: agentAuth },
    });
    const mcpClient = new Client({ name: "phase2-health-guard", version: "1.0.0" });
    await mcpClient.connect(mcpTransport);
    cleanups.push(() => mcpClient.close());

    // Create PAPER_AUTONOMOUS sub-account and activate trading mode
    const baseSubs = (await (
      await fetch(`${baseUrl}/api/execution/accounts`, { headers: humanAuth })
    ).json()) as SubAccountConfig[];
    const templateSub = baseSubs[0]!;
    const createAutoRes = await fetch(`${baseUrl}/api/execution/accounts`, {
      method: "PUT",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({
        ...templateSub,
        subAccountId: "paper-agent-lab",
        displayName: "Paper Agent Lab",
        mode: "paper",
        agentAutonomyMode: "PAPER_AUTONOMOUS",
        maxDailyAutonomousTrades: 10,
        maxHourlyAutonomousTrades: 5,
        updatedTs: nowTs,
      }),
    });
    expect(createAutoRes.status).toBe(200);

    const modeRes = await fetch(`${baseUrl}/api/system/mode`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({ mode: "ACTIVE", reason: "Health guard integration test" }),
    });
    expect(modeRes.status).toBe(200);

    // 1. Open an active round on paper-agent-lab while healthy after fresh post-snapshot quote, then push +20 bps profitable tick (within 50 bps drift)
    const healthyFreshTick = makeTick(getClock(), "50000");
    await env.df.ingestBar(healthyFreshTick.bar!);
    await core.processMarketTick(healthyFreshTick);
    setClock(healthyFreshTick.tsAvailable);
    const openRes = await mcpClient.callTool({
      name: "execute_paper_trade_plan",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        snapshotId: snapshot.snapshotId,
        title: "Healthy Entry",
        rationale: "Initial healthy breakout",
        evidenceRefs: [`${snapshot.snapshotId}#close`],
        payload: {
          subAccountId: "paper-agent-lab",
          instrumentId: "BTC-USDT-PERP",
          direction: "long",
          entryType: "MARKET",
          entryPrice: "50000",
          stopLossPrice: "49000",
          takeProfitTargets: [{ price: "53000", ratioPct: "100" }],
          sizingMode: "r_unit",
          rUnitPct: "1",
          leverage: 5,
          marginMode: "isolated",
          validUntilTs: nowTs + 600_000,
        },
      },
    });
    expect(openRes.isError).toBeFalsy();
    const agentRoundId = (
      parseMcpText(openRes as never) as { executionResult: { round: { roundId: string } } }
    ).executionResult.round.roundId;

    await core.processMarketTick(makeTick(getClock(), "50100"));

    // 2. Global degraded state (warn anomaly on another venue) -> EXTERNAL_AGENT entry/draft/sizing BLOCKED
    healthHub.reportAnomaly({
      code: "RATE_LIMIT_APPROACHING",
      category: "rate_limit",
      severity: "warn",
      sourceLayer: "data-foundation",
      venue: "okx",
      message: "OKX REST weight at 85%",
    });

    const degradedSizing = await mcpClient.callTool({
      name: "preview_position_sizing",
      arguments: {
        subAccountId: "paper-agent-lab",
        instrumentId: "BTC-USDT-PERP",
        direction: "long",
        entryPrice: "50100",
        stopLossPrice: "49000",
        takeProfitPrice: "53000",
        sizingMode: "r_unit",
        rUnitPct: "1",
      },
    });
    expect(degradedSizing.isError).toBe(true);
    expect(parseMcpText(degradedSizing as never)).toMatchObject({
      code: "HEALTH_DEGRADED_ENTRY_BLOCKED",
      statusCode: 503,
    });

    const degradedDraft = await mcpClient.callTool({
      name: "submit_trade_plan_draft",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        snapshotId: snapshot.snapshotId,
        title: "Blocked Draft Under Degraded",
        rationale: "Should be blocked",
        evidenceRefs: [`${snapshot.snapshotId}#close`],
        payload: {
          subAccountId: "paper-default",
          instrumentId: "BTC-USDT-PERP",
          direction: "long",
          entryType: "MARKET",
          entryPrice: "50100",
          stopLossPrice: "49000",
          takeProfitTargets: [{ price: "53000", ratioPct: "100" }],
          sizingMode: "r_unit",
          rUnitPct: "1",
          leverage: 5,
          marginMode: "isolated",
          validUntilTs: nowTs + 600_000,
        },
      },
    });
    expect(degradedDraft.isError).toBe(true);
    expect(parseMcpText(degradedDraft as never)).toMatchObject({
      code: "HEALTH_DEGRADED_ENTRY_BLOCKED",
      statusCode: 503,
    });

    const degradedAddOn = await mcpClient.callTool({
      name: "execute_paper_trade_plan",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        snapshotId: snapshot.snapshotId,
        title: "Blocked Add-On Under Degraded",
        rationale: "Should be blocked",
        evidenceRefs: [`${snapshot.snapshotId}#close`],
        payload: {
          subAccountId: "paper-agent-lab",
          instrumentId: "BTC-USDT-PERP",
          direction: "long",
          isAddOn: true,
          targetRoundId: agentRoundId,
          entryType: "MARKET",
          entryPrice: "50100",
          stopLossPrice: "49200",
          takeProfitTargets: [{ price: "53000", ratioPct: "100" }],
          sizingMode: "r_unit",
          rUnitPct: "0.4",
          leverage: 5,
          marginMode: "isolated",
          validUntilTs: nowTs + 600_000,
        },
      },
    });
    expect(degradedAddOn.isError).toBe(true);
    expect(parseMcpText(degradedAddOn as never)).toMatchObject({
      code: "HEALTH_DEGRADED_ENTRY_BLOCKED",
      statusCode: 503,
    });

    // Non-trading tools, market_brief drafts, and enqueue_download_job remain ALLOWED during degraded
    const healthToolRes = await mcpClient.callTool({
      name: "get_system_health",
      arguments: { status: "active" },
    });
    expect(healthToolRes.isError).toBeFalsy();
    expect((parseMcpText(healthToolRes as never) as { summary: SystemHealthSummary }).summary.status).toBe(
      "degraded",
    );

    const overlayRes = await mcpClient.callTool({
      name: "upsert_chart_overlay",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        snapshotId: snapshot.snapshotId,
        title: "AI Stand-Aside Support",
        geometry: {
          kind: "key_level",
          price: "50000",
          startTs: baseTs,
        },
      },
    });
    expect(overlayRes.isError).toBeFalsy();

    const briefingRes = await mcpClient.callTool({
      name: "publish_briefing",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        snapshotId: snapshot.snapshotId,
        title: "Degraded Stand-Aside Briefing",
        summary: "System degraded; standing aside from new entries.",
        keyFindings: ["Global health degraded", "Awaiting recovery"],
      },
    });
    expect(briefingRes.isError).toBeFalsy();

    const alertRes = await mcpClient.callTool({
      name: "upsert_alert",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        name: "AI Degraded Watch",
        condition: { kind: "price_cross_above", threshold: "52000" },
        snapshotId: snapshot.snapshotId,
      },
    });
    expect(alertRes.isError).toBeFalsy();

    const dlRes = await mcpClient.callTool({
      name: "enqueue_download_job",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        timeframes: ["1m"],
        rangePreset: "7d",
        includeDerivatives: false,
      },
    });
    expect(dlRes.isError).toBeFalsy();

    const briefDraftRes = await fetch(`${baseUrl}/api/drafts`, {
      method: "POST",
      headers: { ...agentAuth, "content-type": "application/json" },
      body: JSON.stringify({
        instrumentId: "BTC-USDT-PERP",
        snapshotId: snapshot.snapshotId,
        kind: "market_brief",
        title: "AI Brief Draft Under Degraded",
        rationale: "Non-trade brief allowed",
        evidenceRefs: [`${snapshot.snapshotId}#close`],
        payload: { summary: "Stand aside", keyFindings: ["Wait for recovery"] },
      }),
    });
    expect(briefDraftRes.status).toBe(201);

    // HUMAN mild-degraded path (sizing-preview, trade_plan draft submit & approve) remains ALLOWED
    const humanSizingRes = await fetch(`${baseUrl}/api/execution/sizing-preview`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({
        instrumentId: "BTC-USDT-PERP",
        direction: "long",
        entryPrice: "50100",
        stopLossPrice: "49000",
        takeProfitPrice: "53000",
        sizingMode: "r_unit",
        rUnitPct: "1",
        leverage: 5,
      }),
    });
    expect(humanSizingRes.status).toBe(200);

    const humanDraftRes = await fetch(`${baseUrl}/api/drafts`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({
        instrumentId: "BTC-USDT-PERP",
        snapshotId: snapshot.snapshotId,
        kind: "trade_plan",
        title: "HUMAN Trade Plan In Mild Degraded",
        rationale: "Trader manual entry",
        evidenceRefs: [`${snapshot.snapshotId}#close`],
        payload: {
          subAccountId: "paper-default",
          instrumentId: "BTC-USDT-PERP",
          direction: "long",
          entryType: "MARKET",
          entryPrice: "50100",
          stopLossPrice: "49000",
          takeProfitTargets: [{ price: "53000", ratioPct: "100" }],
          sizingMode: "r_unit",
          rUnitPct: "1",
          leverage: 5,
          marginMode: "isolated",
          validUntilTs: nowTs + 600_000,
        },
      }),
    });
    expect(humanDraftRes.status).toBe(201);
    const humanDraft = (await humanDraftRes.json()) as ProposalDraft;

    const humanApproveRes = await fetch(`${baseUrl}/api/drafts/${humanDraft.draftId}/review`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({
        decision: "APPROVED",
        expectedVersion: humanDraft.version,
        expectedContentHash: humanDraft.contentHash,
      }),
    });
    expect(humanApproveRes.status).toBe(200);
    const humanRoundId = (
      (await humanApproveRes.json()) as { executionResult: { round: { roundId: string } } }
    ).executionResult.round.roundId;

    // 3. Escalate target instrument to unhealthy (STREAM_STALE, pauseAlerts=true)
    healthHub.resolveAnomaly({ code: "RATE_LIMIT_APPROACHING", venue: "okx" });
    healthHub.reportAnomaly({
      code: "STREAM_STALE",
      category: "data_freshness",
      severity: "error",
      sourceLayer: "data-foundation",
      venue: "binance",
      instrumentId: "BTC-USDT-PERP",
      streamKey: "BTC-USDT-PERP:1m",
      message: "Bar stream stale",
    });

    const unhealthySizing = await mcpClient.callTool({
      name: "preview_position_sizing",
      arguments: {
        subAccountId: "paper-agent-lab",
        instrumentId: "BTC-USDT-PERP",
        direction: "long",
        entryPrice: "50100",
        stopLossPrice: "49000",
        takeProfitPrice: "53000",
        sizingMode: "r_unit",
        rUnitPct: "1",
      },
    });
    expect(unhealthySizing.isError).toBe(true);
    expect(parseMcpText(unhealthySizing as never)).toMatchObject({
      code: "INSTRUMENT_HEALTH_UNSAFE",
      statusCode: 503,
    });

    const unhealthyDraft = await mcpClient.callTool({
      name: "submit_trade_plan_draft",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        snapshotId: snapshot.snapshotId,
        title: "Blocked Draft Under Unhealthy",
        rationale: "Should be blocked",
        evidenceRefs: [`${snapshot.snapshotId}#close`],
        payload: {
          subAccountId: "paper-default",
          instrumentId: "BTC-USDT-PERP",
          direction: "long",
          entryType: "MARKET",
          entryPrice: "50100",
          stopLossPrice: "49000",
          takeProfitTargets: [{ price: "53000", ratioPct: "100" }],
          sizingMode: "r_unit",
          rUnitPct: "1",
          leverage: 5,
          marginMode: "isolated",
          validUntilTs: nowTs + 600_000,
        },
      },
    });
    expect(unhealthyDraft.isError).toBe(true);
    expect(parseMcpText(unhealthyDraft as never)).toMatchObject({
      code: "INSTRUMENT_HEALTH_UNSAFE",
      statusCode: 503,
    });

    const unhealthyExec = await mcpClient.callTool({
      name: "execute_paper_trade_plan",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        snapshotId: snapshot.snapshotId,
        title: "Blocked Exec Under Unhealthy",
        rationale: "Should be blocked",
        evidenceRefs: [`${snapshot.snapshotId}#close`],
        payload: {
          subAccountId: "paper-agent-lab",
          instrumentId: "BTC-USDT-PERP",
          direction: "long",
          entryType: "MARKET",
          entryPrice: "50100",
          stopLossPrice: "49000",
          takeProfitTargets: [{ price: "53000", ratioPct: "100" }],
          sizingMode: "r_unit",
          rUnitPct: "1",
          leverage: 5,
          marginMode: "isolated",
          validUntilTs: nowTs + 600_000,
        },
      },
    });
    expect(unhealthyExec.isError).toBe(true);
    expect(parseMcpText(unhealthyExec as never)).toMatchObject({
      code: "INSTRUMENT_HEALTH_UNSAFE",
      statusCode: 503,
    });

    // Escape hatches MUST remain strictly unblocked under unhealthy
    setClock(nowTs + 1_000);
    const tightenRes = await mcpClient.callTool({
      name: "intervene_paper_position",
      arguments: {
        commandId: "cmd-health-tighten",
        subAccountId: "paper-agent-lab",
        roundId: agentRoundId,
        kind: "TIGHTEN_STOP",
        newStopLossPrice: "49500",
      },
    });
    expect(tightenRes.isError).toBeFalsy();
    expect((parseMcpText(tightenRes as never) as { status: string }).status).toBe("APPLIED");

    setClock(nowTs + 2_000);
    const reduceRes = await mcpClient.callTool({
      name: "intervene_paper_position",
      arguments: {
        commandId: "cmd-health-reduce",
        subAccountId: "paper-agent-lab",
        roundId: agentRoundId,
        kind: "REDUCE_RATIO",
        reduceRatioPct: "50",
      },
    });
    expect(reduceRes.isError).toBeFalsy();
    expect((parseMcpText(reduceRes as never) as { status: string }).status).toBe("APPLIED");

    const humanRounds = (await (
      await fetch(`${baseUrl}/api/execution/rounds?subAccountId=paper-default&activeOnly=true`, {
        headers: humanAuth,
      })
    ).json()) as Array<{ roundId: string; ledgerSeq: number }>;
    const humanSeq = humanRounds.find((r) => r.roundId === humanRoundId)!.ledgerSeq;
    const humanCloseRes = await fetch(`${baseUrl}/api/execution/intervene`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({
        commandId: "cmd-human-unhealthy-close",
        subAccountId: "paper-default",
        roundId: humanRoundId,
        kind: "CLOSE_ALL",
        basedOnLedgerSeq: humanSeq,
        actorId: "human-1",
        tsUtc: nowTs + 2_500,
      }),
    });
    expect(humanCloseRes.status).toBe(200);
    expect(((await humanCloseRes.json()) as { status: string }).status).toBe("APPLIED");

    setClock(nowTs + 3_000);
    const closeRes = await mcpClient.callTool({
      name: "intervene_paper_position",
      arguments: {
        commandId: "cmd-health-close",
        subAccountId: "paper-agent-lab",
        roundId: agentRoundId,
        kind: "CLOSE_ALL",
      },
    });
    expect(closeRes.isError).toBeFalsy();
    expect((parseMcpText(closeRes as never) as { status: string }).status).toBe("APPLIED");

    const latchRes = await mcpClient.callTool({
      name: "trigger_latching_stop",
      arguments: { reason: "Emergency latch under unhealthy stream" },
    });
    expect(latchRes.isError).toBeFalsy();
    expect((parseMcpText(latchRes as never) as { mode: string }).mode).toBe("LATCHED_STOP");

    // 4. Recover health, release latching stop -> entries allowed again
    healthHub.resolveAnomaly({ code: "STREAM_STALE", instrumentId: "BTC-USDT-PERP" });
    const releaseRes = await fetch(`${baseUrl}/api/system/release-stop`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(releaseRes.status).toBe(200);
    const reactivateRes = await fetch(`${baseUrl}/api/system/mode`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({ mode: "ACTIVE", reason: "Health recovered" }),
    });
    expect(reactivateRes.status).toBe(200);

    const recoveredSizing = await mcpClient.callTool({
      name: "preview_position_sizing",
      arguments: {
        subAccountId: "paper-agent-lab",
        instrumentId: "BTC-USDT-PERP",
        direction: "long",
        entryPrice: "50100",
        stopLossPrice: "49000",
        takeProfitPrice: "53000",
        sizingMode: "r_unit",
        rUnitPct: "1",
      },
    });
    expect(recoveredSizing.isError).toBeFalsy();

    const recoveredDraft = await mcpClient.callTool({
      name: "submit_trade_plan_draft",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        snapshotId: snapshot.snapshotId,
        title: "Recovered Draft",
        rationale: "Health recovered",
        evidenceRefs: [`${snapshot.snapshotId}#close`],
        payload: {
          subAccountId: "paper-default",
          instrumentId: "BTC-USDT-PERP",
          direction: "long",
          entryType: "MARKET",
          entryPrice: "50100",
          stopLossPrice: "49000",
          takeProfitTargets: [{ price: "53000", ratioPct: "100" }],
          sizingMode: "r_unit",
          rUnitPct: "1",
          leverage: 5,
          marginMode: "isolated",
          validUntilTs: getClock() + 600_000,
        },
      },
    });
    expect(recoveredDraft.isError).toBeFalsy();

    const recoveredTick = makeTick(getClock(), "50100");
    await env.df.ingestBar(recoveredTick.bar!);
    await core.processMarketTick(recoveredTick);
    setClock(recoveredTick.tsAvailable);
    const recoveredExec = await mcpClient.callTool({
      name: "execute_paper_trade_plan",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        snapshotId: snapshot.snapshotId,
        title: "Recovered Exec",
        rationale: "Health recovered",
        evidenceRefs: [`${snapshot.snapshotId}#close`],
        payload: {
          subAccountId: "paper-agent-lab",
          instrumentId: "BTC-USDT-PERP",
          direction: "long",
          entryType: "MARKET",
          entryPrice: "50100",
          stopLossPrice: "49000",
          takeProfitTargets: [{ price: "53000", ratioPct: "100" }],
          sizingMode: "r_unit",
          rUnitPct: "1",
          leverage: 5,
          marginMode: "isolated",
          validUntilTs: getClock() + 600_000,
        },
      },
    });
    expect(recoveredExec.isError).toBeFalsy();

    const denyAudits = (await (
      await fetch(`${baseUrl}/api/audit?principal=EXTERNAL_AGENT&decision=DENY&limit=50`, {
        headers: humanAuth,
      })
    ).json()) as AuditRecord[];
    expect(denyAudits.some((a) => a.action === "execution.read")).toBe(true);
    expect(denyAudits.some((a) => a.action === "draft.submit")).toBe(true);
    expect(denyAudits.some((a) => a.action === "paper_agent.execute")).toBe(true);
  });

  it("blocks EXTERNAL_AGENT entry paths on unrepaired internal gaps, degraded FeedStreamStatus, and LIVE unsynced tail gaps beyond 15s grace while unblocking after repair", async () => {
    const baseSeedTs = 1_700_000_400_000;
    const gappedBars: BarRecord[] = [];
    for (let i = 0; i < 30; i += 1) {
      if (i === 15) continue;
      gappedBars.push(makeBar(baseSeedTs + i * 60_000, "50000", "1m"));
    }

    const setupAutoAndMcp = async (env: Awaited<ReturnType<typeof setupPhase2Gateway>>) => {
      const humanAuth = { authorization: `Bearer ${env.descriptor.tokens.HUMAN}` };
      const agentAuth = { authorization: `Bearer ${env.descriptor.tokens.EXTERNAL_AGENT}` };
      const nowTs = env.getClock();

      const subs = (await (
        await fetch(`${env.descriptor.baseUrl}/api/execution/accounts`, { headers: humanAuth })
      ).json()) as SubAccountConfig[];
      await fetch(`${env.descriptor.baseUrl}/api/execution/accounts`, {
        method: "PUT",
        headers: { ...humanAuth, "content-type": "application/json" },
        body: JSON.stringify({
          ...subs[0]!,
          subAccountId: "paper-agent-lab",
          displayName: "Paper Agent Lab",
          mode: "paper",
          agentAutonomyMode: "PAPER_AUTONOMOUS",
          maxDailyAutonomousTrades: 10,
          maxHourlyAutonomousTrades: 5,
          updatedTs: nowTs,
        }),
      });
      await fetch(`${env.descriptor.baseUrl}/api/system/mode`, {
        method: "POST",
        headers: { ...humanAuth, "content-type": "application/json" },
        body: JSON.stringify({ mode: "ACTIVE", reason: "Data gap guard test" }),
      });

      const transport = new StreamableHTTPClientTransport(new URL(env.descriptor.mcpUrl), {
        requestInit: { headers: agentAuth },
      });
      const client = new Client({ name: "phase2-gap-guard", version: "1.0.0" });
      await client.connect(transport);
      cleanups.push(() => client.close());
      return { client, humanAuth };
    };

    // Part 1: Unrepaired internal bar gap (gapWindows.length > 0) blocks sizing/draft/execute in DEMO mode
    const gapEnv = await setupPhase2Gateway({ bars: gappedBars, ingestDirectly: true });
    const { client: gapClient, humanAuth: gapHumanAuth } = await setupAutoAndMcp(gapEnv);

    const expectAllEntryPathsDenied = async (
      client: Client,
      snapshotId: string,
      validUntilTs: number,
      expectedCode: string,
    ) => {
      const sizingRes = await client.callTool({
        name: "preview_position_sizing",
        arguments: {
          subAccountId: "paper-agent-lab",
          instrumentId: "BTC-USDT-PERP",
          direction: "long",
          entryPrice: "50000",
          stopLossPrice: "49000",
          takeProfitPrice: "53000",
          sizingMode: "r_unit",
          rUnitPct: "1",
        },
      });
      expect(sizingRes.isError).toBe(true);
      expect(parseMcpText(sizingRes as never)).toMatchObject({ code: expectedCode, statusCode: 503 });

      const draftRes = await client.callTool({
        name: "submit_trade_plan_draft",
        arguments: {
          instrumentId: "BTC-USDT-PERP",
          snapshotId,
          title: `Blocked Draft ${expectedCode}`,
          rationale: "Blocked by guard",
          evidenceRefs: [`${snapshotId}#close`],
          payload: {
            subAccountId: "paper-default",
            instrumentId: "BTC-USDT-PERP",
            direction: "long",
            entryType: "MARKET",
            entryPrice: "50000",
            stopLossPrice: "49000",
            takeProfitTargets: [{ price: "53000", ratioPct: "100" }],
            sizingMode: "r_unit",
            rUnitPct: "1",
            leverage: 5,
            marginMode: "isolated",
            validUntilTs,
          },
        },
      });
      expect(draftRes.isError).toBe(true);
      expect(parseMcpText(draftRes as never)).toMatchObject({ code: expectedCode, statusCode: 503 });

      const execRes = await client.callTool({
        name: "execute_paper_trade_plan",
        arguments: {
          instrumentId: "BTC-USDT-PERP",
          snapshotId,
          title: `Blocked Exec ${expectedCode}`,
          rationale: "Blocked by guard",
          evidenceRefs: [`${snapshotId}#close`],
          payload: {
            subAccountId: "paper-agent-lab",
            instrumentId: "BTC-USDT-PERP",
            direction: "long",
            entryType: "MARKET",
            entryPrice: "50000",
            stopLossPrice: "49000",
            takeProfitTargets: [{ price: "53000", ratioPct: "100" }],
            sizingMode: "r_unit",
            rUnitPct: "1",
            leverage: 5,
            marginMode: "isolated",
            validUntilTs,
          },
        },
      });
      expect(execRes.isError).toBe(true);
      expect(parseMcpText(execRes as never)).toMatchObject({ code: expectedCode, statusCode: 503 });
    };

    await expectAllEntryPathsDenied(
      gapClient,
      gapEnv.snapshot.snapshotId,
      gapEnv.getClock() + 600_000,
      "DATA_GAP_UNREPAIRED",
    );

    // Repair missing bar -> unblocked
    await gapEnv.df.ingestBar(makeBar(baseSeedTs + 15 * 60_000, "50000", "1m"));
    const repairedSizing = await gapClient.callTool({
      name: "preview_position_sizing",
      arguments: {
        subAccountId: "paper-agent-lab",
        instrumentId: "BTC-USDT-PERP",
        direction: "long",
        entryPrice: "50000",
        stopLossPrice: "49000",
        takeProfitPrice: "53000",
        sizingMode: "r_unit",
        rUnitPct: "1",
      },
    });
    expect(repairedSizing.isError).toBeFalsy();

    // Part 2: Active degraded FeedStreamStatus (BACKFILLING -> DATA_GAP_UNREPAIRED; RECONNECTING -> HEALTH_DEGRADED_ENTRY_BLOCKED)
    const feedStatusBase: FeedStreamStatus = {
      streamKey: "BTC-USDT-PERP:1m",
      instrumentId: "BTC-USDT-PERP",
      timeframe: "1m",
      kind: "bars",
      mode: "BACKFILLING",
      reconnectAttempt: 0,
      gapCount: 1,
      updatedTs: gapEnv.getClock(),
    };
    const feedSpy = vi.spyOn(gapEnv.df, "getFeedStatuses").mockReturnValue([feedStatusBase]);
    await expectAllEntryPathsDenied(
      gapClient,
      gapEnv.snapshot.snapshotId,
      gapEnv.getClock() + 600_000,
      "DATA_GAP_UNREPAIRED",
    );

    feedSpy.mockReturnValue([{ ...feedStatusBase, mode: "RECONNECTING", reconnectAttempt: 1, gapCount: 0 }]);
    await expectAllEntryPathsDenied(
      gapClient,
      gapEnv.snapshot.snapshotId,
      gapEnv.getClock() + 600_000,
      "HEALTH_DEGRADED_ENTRY_BLOCKED",
    );

    feedSpy.mockRestore();
    const gapDenyAudits = (await (
      await fetch(`${gapEnv.descriptor.baseUrl}/api/audit?principal=EXTERNAL_AGENT&decision=DENY&limit=50`, {
        headers: gapHumanAuth,
      })
    ).json()) as AuditRecord[];
    expect(gapDenyAudits.some((a) => a.action === "execution.read")).toBe(true);
    expect(gapDenyAudits.some((a) => a.action === "draft.submit")).toBe(true);
    expect(gapDenyAudits.some((a) => a.action === "paper_agent.execute")).toBe(true);

    // Part 3: LIVE mode unsynced tail gap with 15s close-arrival grace window
    let liveClockRef = () => Date.now();
    const liveHealthHub = createTestHealthHub(() => liveClockRef());
    const liveEnv = await setupPhase2Gateway({
      barCount: 30,
      feedMode: "LIVE",
      healthReader: liveHealthHub,
    });
    liveClockRef = liveEnv.getClock;
    const { client: liveClient, humanAuth: liveHumanAuth } = await setupAutoAndMcp(liveEnv);
    const lastLiveBarTs = liveEnv.baseTs + 29 * 60_000;

    // Inside 15s close grace (5s after next bar close) -> ALLOWED
    liveEnv.setClock(lastLiveBarTs + 2 * 60_000 + 5_000);
    const graceSizing = await liveClient.callTool({
      name: "preview_position_sizing",
      arguments: {
        subAccountId: "paper-agent-lab",
        instrumentId: "BTC-USDT-PERP",
        direction: "long",
        entryPrice: "50000",
        stopLossPrice: "49000",
        takeProfitPrice: "53000",
        sizingMode: "r_unit",
        rUnitPct: "1",
      },
    });
    expect(graceSizing.isError).toBeFalsy();

    // Past 15s close grace (20s after next bar close) -> BLOCKED (DATA_GAP_UNREPAIRED), enqueue_download_job ALLOWED
    liveEnv.setClock(lastLiveBarTs + 2 * 60_000 + 20_000);
    await expectAllEntryPathsDenied(
      liveClient,
      liveEnv.snapshot.snapshotId,
      liveEnv.getClock() + 600_000,
      "DATA_GAP_UNREPAIRED",
    );

    const liveDlRes = await liveClient.callTool({
      name: "enqueue_download_job",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        timeframes: ["1m"],
        rangePreset: "7d",
        includeDerivatives: false,
      },
    });
    expect(liveDlRes.isError).toBeFalsy();

    // Sync missing closed tail bar -> ALLOWED again
    await liveEnv.df.ingestBar(makeBar(lastLiveBarTs + 60_000, "50000", "1m"));
    const liveRecoveredSizing = await liveClient.callTool({
      name: "preview_position_sizing",
      arguments: {
        subAccountId: "paper-agent-lab",
        instrumentId: "BTC-USDT-PERP",
        direction: "long",
        entryPrice: "50000",
        stopLossPrice: "49000",
        takeProfitPrice: "53000",
        sizingMode: "r_unit",
        rUnitPct: "1",
      },
    });
    expect(liveRecoveredSizing.isError).toBeFalsy();

    // Part 4: Non-key timeframe (30m) BACKFILLING check/feed and tail gaps must NOT block
    // entries on BTC or ETH key snapshots, while a 30m snapshot itself remains guarded;
    // single-instrument stream faults isolate to that instrument; missing key TF coverage blocks.
    const btcInst = liveEnv.df.instruments.get("BTC-USDT-PERP")!;
    liveEnv.df.registerInstrument({
      ...btcInst,
      instrumentId: "ETH-USDT-PERP",
      symbol: "ETH/USDT:USDT",
      baseAsset: "ETH",
    });
    await liveEnv.df.ingestBar({
      ...makeBar(lastLiveBarTs + 60_000, "3000", "1m"),
      instrumentId: "ETH-USDT-PERP",
    });

    const live30mBarTs = liveEnv.baseTs - 120 * 60_000;
    await liveEnv.df.ingestBar(makeBar(live30mBarTs, "50000", "30m"));
    liveHealthHub.recordComponentCheck({
      componentId: "stream:BTC-USDT-PERP:30m",
      sourceLayer: "data-foundation",
      status: "warn",
      checkedTs: liveEnv.getClock(),
      venue: btcInst.venue,
      instrumentId: "BTC-USDT-PERP",
      streamKey: "BTC-USDT-PERP:30m",
      message: "Backfilling 30m viewing stream",
      details: { kind: "bars", mode: "BACKFILLING", timeframe: "30m" },
    });
    expect(liveHealthHub.getSummary().status).toBe("degraded");
    const nonKeyFeedSpy = vi.spyOn(liveEnv.df, "getFeedStatuses").mockReturnValue([
      {
        streamKey: "BTC-USDT-PERP:30m",
        instrumentId: "BTC-USDT-PERP",
        timeframe: "30m",
        kind: "bars",
        mode: "BACKFILLING",
        reconnectAttempt: 0,
        gapCount: 1,
        updatedTs: liveEnv.getClock(),
      },
    ]);
    const nonKeySizing = await liveClient.callTool({
      name: "preview_position_sizing",
      arguments: {
        subAccountId: "paper-agent-lab",
        instrumentId: "BTC-USDT-PERP",
        direction: "long",
        entryPrice: "50000",
        stopLossPrice: "49000",
        takeProfitPrice: "53000",
        sizingMode: "r_unit",
        rUnitPct: "1",
      },
    });
    expect(nonKeySizing.isError).toBeFalsy();

    const ethUnblockedByBtc30m = await liveClient.callTool({
      name: "preview_position_sizing",
      arguments: {
        subAccountId: "paper-agent-lab",
        instrumentId: "ETH-USDT-PERP",
        direction: "long",
        entryPrice: "3000",
        stopLossPrice: "2900",
        takeProfitPrice: "3300",
        sizingMode: "r_unit",
        rUnitPct: "1",
      },
    });
    expect(ethUnblockedByBtc30m.isError).toBeFalsy();

    const nonKeyDraft = await liveClient.callTool({
      name: "submit_trade_plan_draft",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        snapshotId: liveEnv.snapshot.snapshotId,
        title: "Allowed Draft Despite 30m Tail Gap",
        rationale: "Non-key 30m gap should not block 1m snapshot draft",
        evidenceRefs: [`${liveEnv.snapshot.snapshotId}#close`],
        payload: {
          subAccountId: "paper-default",
          instrumentId: "BTC-USDT-PERP",
          direction: "long",
          entryType: "MARKET",
          entryPrice: "50000",
          stopLossPrice: "49000",
          takeProfitTargets: [{ price: "53000", ratioPct: "100" }],
          sizingMode: "r_unit",
          rUnitPct: "1",
          leverage: 5,
          marginMode: "isolated",
          validUntilTs: liveEnv.getClock() + 600_000,
        },
      },
    });
    expect(nonKeyDraft.isError).toBeFalsy();

    const nonKeyExec = await liveClient.callTool({
      name: "execute_paper_trade_plan",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        snapshotId: liveEnv.snapshot.snapshotId,
        title: "Allowed Exec Despite 30m Tail Gap",
        rationale: "Non-key 30m gap should not block 1m snapshot execute",
        evidenceRefs: [`${liveEnv.snapshot.snapshotId}#close`],
        payload: {
          subAccountId: "paper-agent-lab",
          instrumentId: "BTC-USDT-PERP",
          direction: "long",
          entryType: "MARKET",
          entryPrice: "50000",
          stopLossPrice: "49000",
          takeProfitTargets: [{ price: "53000", ratioPct: "100" }],
          sizingMode: "r_unit",
          rUnitPct: "1",
          leverage: 5,
          marginMode: "isolated",
          validUntilTs: liveEnv.getClock() + 600_000,
        },
      },
    });
    expect(nonKeyExec.isError).toBeFalsy();

    const snap30m = await liveEnv.df.freezeEvidenceSnapshot(
      {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "30m",
        cutoffTs: liveEnv.getClock(),
        limitBars: 10,
        includeDerivatives: false,
      },
      "AGENT_PROPOSAL",
    );
    const blocked30mExec = await liveClient.callTool({
      name: "execute_paper_trade_plan",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        snapshotId: snap30m.snapshotId,
        title: "Blocked 30m Snapshot Exec",
        rationale: "Snapshot on 30m must still fail when 30m is degraded/gapped",
        evidenceRefs: [`${snap30m.snapshotId}#close`],
        payload: {
          subAccountId: "paper-agent-lab",
          instrumentId: "BTC-USDT-PERP",
          direction: "long",
          entryType: "MARKET",
          entryPrice: "50000",
          stopLossPrice: "49000",
          takeProfitTargets: [{ price: "53000", ratioPct: "100" }],
          sizingMode: "r_unit",
          rUnitPct: "1",
          leverage: 5,
          marginMode: "isolated",
          validUntilTs: liveEnv.getClock() + 600_000,
        },
      },
    });
    expect(blocked30mExec.isError).toBe(true);
    expect(parseMcpText(blocked30mExec as never)).toMatchObject({
      code: "DATA_GAP_UNREPAIRED",
      statusCode: 503,
    });
    nonKeyFeedSpy.mockRestore();

    // Single-instrument ETH fault blocks ETH only; BTC remains allowed
    liveHealthHub.reportAnomaly({
      code: "STREAM_STALE",
      category: "data_freshness",
      severity: "error",
      sourceLayer: "data-foundation",
      venue: btcInst.venue,
      instrumentId: "ETH-USDT-PERP",
      streamKey: "ETH-USDT-PERP:1m",
      message: "ETH 1m stream stale",
    });
    liveHealthHub.recordComponentCheck({
      componentId: "stream:ETH-USDT-PERP:1m",
      sourceLayer: "data-foundation",
      status: "fail",
      checkedTs: liveEnv.getClock(),
      venue: btcInst.venue,
      instrumentId: "ETH-USDT-PERP",
      streamKey: "ETH-USDT-PERP:1m",
      message: "ETH 1m stream stale",
      details: { kind: "bars", mode: "STALE", timeframe: "1m" },
    });
    const ethBlockedSizing = await liveClient.callTool({
      name: "preview_position_sizing",
      arguments: {
        subAccountId: "paper-agent-lab",
        instrumentId: "ETH-USDT-PERP",
        direction: "long",
        entryPrice: "3000",
        stopLossPrice: "2900",
        takeProfitPrice: "3300",
        sizingMode: "r_unit",
        rUnitPct: "1",
      },
    });
    expect(ethBlockedSizing.isError).toBe(true);
    expect(parseMcpText(ethBlockedSizing as never)).toMatchObject({
      code: "INSTRUMENT_HEALTH_UNSAFE",
      statusCode: 503,
    });
    const btcStillAllowedSizing = await liveClient.callTool({
      name: "preview_position_sizing",
      arguments: {
        subAccountId: "paper-agent-lab",
        instrumentId: "BTC-USDT-PERP",
        direction: "long",
        entryPrice: "50000",
        stopLossPrice: "49000",
        takeProfitPrice: "53000",
        sizingMode: "r_unit",
        rUnitPct: "1",
      },
    });
    expect(btcStillAllowedSizing.isError).toBeFalsy();

    liveHealthHub.resolveAnomaly({
      code: "STREAM_STALE",
      venue: btcInst.venue,
      instrumentId: "ETH-USDT-PERP",
      streamKey: "ETH-USDT-PERP:1m",
      reason: "recovered",
    });
    liveHealthHub.recordComponentCheck({
      componentId: "stream:ETH-USDT-PERP:1m",
      sourceLayer: "data-foundation",
      status: "pass",
      checkedTs: liveEnv.getClock(),
      venue: btcInst.venue,
      instrumentId: "ETH-USDT-PERP",
      streamKey: "ETH-USDT-PERP:1m",
      details: { kind: "bars", mode: "LIVE", timeframe: "1m" },
    });

    // Unpinned ETH snapshot on 15m with 0 bars must be denied with DATA_GAP_UNREPAIRED
    const ethEmpty15mSnap = await liveEnv.df.freezeEvidenceSnapshot(
      {
        instrumentId: "ETH-USDT-PERP",
        timeframe: "15m",
        cutoffTs: liveEnv.getClock(),
        limitBars: 10,
        includeDerivatives: false,
      },
      "AGENT_PROPOSAL",
    );
    const ethEmpty15mDraft = await liveClient.callTool({
      name: "submit_trade_plan_draft",
      arguments: {
        instrumentId: "ETH-USDT-PERP",
        snapshotId: ethEmpty15mSnap.snapshotId,
        title: "Blocked Empty 15m Snapshot",
        rationale: "0-bar 15m snapshot must be denied",
        evidenceRefs: [`${ethEmpty15mSnap.snapshotId}#close`],
        payload: {
          subAccountId: "paper-default",
          instrumentId: "ETH-USDT-PERP",
          direction: "long",
          entryType: "MARKET",
          entryPrice: "3000",
          stopLossPrice: "2900",
          takeProfitTargets: [{ price: "3300", ratioPct: "100" }],
          sizingMode: "r_unit",
          rUnitPct: "1",
          leverage: 5,
          marginMode: "isolated",
          validUntilTs: liveEnv.getClock() + 600_000,
        },
      },
    });
    expect(ethEmpty15mDraft.isError).toBe(true);
    expect(parseMcpText(ethEmpty15mDraft as never)).toMatchObject({
      code: "DATA_GAP_UNREPAIRED",
      statusCode: 503,
    });

    // Pinned BTC missing archived 15m/1h/4h/1d bars must be denied even on sizing & 1m snapshot
    await liveEnv.core.setPinnedCollectors(["BTC-USDT-PERP"]);
    const pinnedMissingTfSizing = await liveClient.callTool({
      name: "preview_position_sizing",
      arguments: {
        subAccountId: "paper-agent-lab",
        instrumentId: "BTC-USDT-PERP",
        direction: "long",
        entryPrice: "50000",
        stopLossPrice: "49000",
        takeProfitPrice: "53000",
        sizingMode: "r_unit",
        rUnitPct: "1",
      },
    });
    expect(pinnedMissingTfSizing.isError).toBe(true);
    expect(parseMcpText(pinnedMissingTfSizing as never)).toMatchObject({
      code: "DATA_GAP_UNREPAIRED",
      statusCode: 503,
    });
    const pinnedMissingTfDraft = await liveClient.callTool({
      name: "submit_trade_plan_draft",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        snapshotId: liveEnv.snapshot.snapshotId,
        title: "Blocked Draft Missing Key TF",
        rationale: "Pinned BTC missing 15m/1h/4h/1d bars must be denied",
        evidenceRefs: [`${liveEnv.snapshot.snapshotId}#close`],
        payload: {
          subAccountId: "paper-default",
          instrumentId: "BTC-USDT-PERP",
          direction: "long",
          entryType: "MARKET",
          entryPrice: "50000",
          stopLossPrice: "49000",
          takeProfitTargets: [{ price: "53000", ratioPct: "100" }],
          sizingMode: "r_unit",
          rUnitPct: "1",
          leverage: 5,
          marginMode: "isolated",
          validUntilTs: liveEnv.getClock() + 600_000,
        },
      },
    });
    expect(pinnedMissingTfDraft.isError).toBe(true);
    expect(parseMcpText(pinnedMissingTfDraft as never)).toMatchObject({
      code: "DATA_GAP_UNREPAIRED",
      statusCode: 503,
    });
    await liveEnv.core.setPinnedCollectors([]);

    const liveAudits = (await (
      await fetch(`${liveEnv.descriptor.baseUrl}/api/audit?principal=EXTERNAL_AGENT&decision=DENY&limit=50`, {
        headers: liveHumanAuth,
      })
    ).json()) as AuditRecord[];
    expect(liveAudits.length).toBeGreaterThanOrEqual(3);
  });
});
