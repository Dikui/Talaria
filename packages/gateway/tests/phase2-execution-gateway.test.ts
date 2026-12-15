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
import { afterEach, describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type AuditRecord,
  type BacktestJobRecord,
  type BarRecord,
  type CoreEvent,
  type MarketTickEvent,
  type ProposalDraft,
  type SubAccountConfig,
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

function makeBar(tsEvent: number, price: string, tf: "1m" | "15m" = "1m"): BarRecord {
  const step = tf === "1m" ? 60_000 : 900_000;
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

async function setupPhase2Gateway(barCount = 30) {
  const dir = makeTempDir();
  const baseTs = 1_700_000_400_000;
  const bars: BarRecord[] = [];
  for (let i = 0; i < barCount; i += 1) {
    bars.push(makeBar(baseTs + i * 60_000, "50000", "1m"));
  }
  const feed = new FixtureMarketFeed({ bars });
  let clock = baseTs + barCount * 60_000;
  const now = () => clock;

  const df = new TalariaDataFoundation({
    dataDir: dir,
    feed,
    now,
  });
  await df.backfill({
    instrumentId: "BTC-USDT-PERP",
    timeframe: "1m",
  });

  const core = new DeterministicCore({
    dataFoundation: df,
    dbPath: path.join(dir, "core_state.sqlite"),
    includeClassicIndicators: false,
    execution: {
      enabled: true,
      ledgerDbPath: path.join(dir, "execution_ledger.sqlite"),
    },
    now,
  });
  await core.initialize();
  await core.processMarketTick(makeTick(clock - 60_000, "50000"));

  const gateway = new PermissionGateway({
    dataFoundation: df,
    core,
    dbPath: path.join(dir, "gateway.sqlite"),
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

    // 6. DRAFT_STALE check: market moves +200 bps (50000 -> 51000 > 50 bps)
    await core.processMarketTick(makeTick(nowTs + 5_000, "51000"));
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

    // 3. HUMAN approves trade_plan with version/hash/deliberationMs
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
    const env = await setupPhase2Gateway(36);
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

    // 4. Execute autonomously on paper-agent-lab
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
    setClock(nowTs + 1_000);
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

    setClock(nowTs + 2_000);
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
});
