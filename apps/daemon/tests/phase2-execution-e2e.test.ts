/**
 * Phase 2B End-to-End Daemon Integration Tests:
 * - Isolated temp dataDir + ephemeral port (port: 0)
 * - Boots TalariaDaemon with `execution_ledger.sqlite` enabled
 * - Executes trade_plan -> fill -> intervention -> restarts daemon on same temp dir ->
 *   verifies zero-sum ledger persistence with no double-spend and no duplicate fill replay
 * - Executes asynchronous BacktestJob end-to-end via REST
 */
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type AgentReplaySessionRecord,
  type AuditRecord,
  type BacktestJobRecord,
  type DownloadJob,
  type ExecutionInterventionReceipt,
  type PositionRound,
  type ProposalDraft,
  type SubAccountConfig,
  type SubAccountSummary,
} from "@talaria/types";
import { TwoPhaseLedger } from "@talaria/core";
import { startTalariaDaemon } from "../src/daemon.js";

const WORKSPACE_PLUGINS_DIR = path.resolve(import.meta.dirname, "../../../plugins");

async function callDaemonMcp(params: {
  readonly url: string;
  readonly bearer: string;
  readonly sessionId?: string;
  readonly method: string;
  readonly rpcParams?: Record<string, unknown>;
  readonly id?: number;
}): Promise<{ readonly sessionId: string | null; readonly payload: Record<string, unknown> }> {
  const res = await fetch(params.url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${params.bearer}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...(params.sessionId ? { "mcp-session-id": params.sessionId } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      ...(params.id !== undefined ? { id: params.id } : {}),
      method: params.method,
      params: params.rpcParams ?? {},
    }),
  });
  expect(res.status).toBeGreaterThanOrEqual(200);
  expect(res.status).toBeLessThan(300);
  const nextSessionId = res.headers.get("mcp-session-id") ?? params.sessionId ?? null;
  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    const raw = await res.text();
    for (const line of raw.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        const jsonPart = line.slice("data:".length).trim();
        if (jsonPart) {
          return { sessionId: nextSessionId, payload: JSON.parse(jsonPart) as Record<string, unknown> };
        }
      }
    }
    return { sessionId: nextSessionId, payload: {} };
  }
  const text = await res.text();
  return {
    sessionId: nextSessionId,
    payload: text ? (JSON.parse(text) as Record<string, unknown>) : {},
  };
}

async function initMcpHttpSession(url: string, bearer: string): Promise<string> {
  const init = await callDaemonMcp({
    url,
    bearer,
    id: 1,
    method: "initialize",
    rpcParams: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "adaptive-commander-e2e", version: "1.0.0" },
    },
  });
  expect(init.sessionId).toBeTruthy();
  await callDaemonMcp({
    url,
    bearer,
    sessionId: init.sessionId!,
    method: "notifications/initialized",
  });
  return init.sessionId!;
}

async function callMcpToolJson<T = unknown>(params: {
  readonly url: string;
  readonly bearer: string;
  readonly sessionId: string;
  readonly name: string;
  readonly args?: Record<string, unknown>;
  readonly id?: number;
}): Promise<{ readonly isError?: boolean; readonly data: T }> {
  const rpc = await callDaemonMcp({
    url: params.url,
    bearer: params.bearer,
    sessionId: params.sessionId,
    id: params.id ?? 2,
    method: "tools/call",
    rpcParams: { name: params.name, arguments: params.args ?? {} },
  });
  const result = rpc.payload.result as {
    isError?: boolean;
    content: Array<{ type: string; text: string }>;
  };
  return {
    isError: result.isError,
    data: JSON.parse(result.content[0]!.text) as T,
  };
}

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-p2-daemon-"));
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

describe("Phase 2B Daemon Execution & Backtest E2E", () => {
  it("persists two-phase ledger & PositionRound across restart without double-spend/replay and runs BacktestJob", async () => {
    const dataDir = makeTempDir();
    let activeDaemon = await startTalariaDaemon({
      dataDir,
      demoFixtures: true,
      port: 0,
      demoTickIntervalMs: 0,
    });
    cleanups.push(async () => {
      await activeDaemon?.stop();
    });

    const ledgerPath = path.join(dataDir, "execution_ledger.sqlite");
    expect(existsSync(ledgerPath)).toBe(true);

    const baseUrl = activeDaemon.descriptor.baseUrl;
    const humanAuth = { authorization: `Bearer ${activeDaemon.descriptor.tokens.HUMAN}` };
    const agentAuth = { authorization: `Bearer ${activeDaemon.descriptor.tokens.EXTERNAL_AGENT}` };

    // Activate trading mode
    const modeRes = await fetch(`${baseUrl}/api/system/mode`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({ mode: "ACTIVE", reason: "E2E live paper test" }),
    });
    expect(modeRes.status).toBe(200);

    // Freeze evidence snapshot for BINANCE:BTC-USDT-PERP
    const snapRes = await fetch(`${baseUrl}/api/snapshots`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: activeDaemon.demoCutoffTs,
        limitBars: 20,
      }),
    });
    expect(snapRes.status).toBe(201);
    const snapshot = (await snapRes.json()) as {
      snapshotId: string;
      view?: { bars: Array<{ close: string }> };
    };
    const latestClose =
      snapshot.view?.bars[snapshot.view.bars.length - 1]?.close ?? "50000";

    // AI submits valid trade_plan draft
    const slPrice = (Number(latestClose) * 0.98).toFixed(1);
    const tpPrice = (Number(latestClose) * 1.04).toFixed(1);
    const nowTs = activeDaemon.demoCutoffTs;
    const submitRes = await fetch(`${baseUrl}/api/drafts`, {
      method: "POST",
      headers: { ...agentAuth, "content-type": "application/json" },
      body: JSON.stringify({
        instrumentId: "BINANCE:BTC-USDT-PERP",
        snapshotId: snapshot.snapshotId,
        kind: "trade_plan",
        title: "Daemon E2E Plan",
        rationale: "Momentum hold",
        evidenceRefs: [`${snapshot.snapshotId}#last`],
        payload: {
          instrumentId: "BINANCE:BTC-USDT-PERP",
          direction: "long",
          entryType: "MARKET",
          entryPrice: latestClose,
          stopLossPrice: slPrice,
          takeProfitTargets: [{ price: tpPrice, ratioPct: "100" }],
          sizingMode: "r_unit",
          rUnitPct: "1",
          leverage: 10,
          marginMode: "isolated",
          validUntilTs: Date.now() + 600_000,
        },
      }),
    });
    expect(submitRes.status).toBe(201);
    const draft = (await submitRes.json()) as ProposalDraft;

    // H08: MARKET approval requires a fresh independent quote (not the frozen snapshot close)
    const quoteTs = Date.now();
    await activeDaemon.core.executionEngine!.processDerivativeRecord({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      kind: "mark_price",
      value: assertDecimalStr(latestClose),
      tsEvent: quoteTs,
      tsAvailable: quoteTs,
      revision: 0,
    });

    // Human approves trade_plan
    const reviewRes = await fetch(`${baseUrl}/api/drafts/${draft.draftId}/review`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({
        decision: "APPROVED",
        expectedVersion: draft.version,
        expectedContentHash: draft.contentHash,
      }),
    });
    expect(reviewRes.status).toBe(200);
    const reviewed = (await reviewRes.json()) as {
      executionResult: { round: PositionRound };
    };
    const roundId = reviewed.executionResult.round.roundId;

    const summaryBefore = (await (
      await fetch(`${baseUrl}/api/execution/accounts/paper-default/summary`, {
        headers: humanAuth,
      })
    ).json()) as SubAccountSummary;
    const fillsBefore = (await (
      await fetch(`${baseUrl}/api/execution/fills?subAccountId=paper-default`, {
        headers: humanAuth,
      })
    ).json()) as unknown[];
    expect(fillsBefore.length).toBeGreaterThanOrEqual(1);

    // Run BacktestJob E2E through daemon
    const btRes = await fetch(`${baseUrl}/api/research/backtests`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        startTs: nowTs - 60 * 60_000,
        endTs: nowTs,
        warmupBars: 5,
        strategy: {
          fixedStopLossPct: "2",
          takeProfitRR: "2",
          rUnitPct: "1",
        },
      }),
    });
    expect(btRes.status).toBe(202);
    const submittedBt = (await btRes.json()) as BacktestJobRecord;
    let completedBt: BacktestJobRecord | null = null;
    for (let i = 0; i < 40; i += 1) {
      completedBt = (await (
        await fetch(`${baseUrl}/api/research/backtests/${submittedBt.jobId}`, {
          headers: humanAuth,
        })
      ).json()) as BacktestJobRecord;
      if (completedBt.status === "completed" || completedBt.status === "failed" || completedBt.status === "cancelled") {
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(completedBt?.status).toBe("completed");
    expect(completedBt?.sets[0]?.report.waterfall.identityResidual).toBe("0");

    // Stop daemon and restart on the SAME dataDir
    await activeDaemon.stop();
    activeDaemon = await startTalariaDaemon({
      dataDir,
      demoFixtures: true,
      port: 0,
      demoTickIntervalMs: 0,
    });

    const restartedUrl = activeDaemon.descriptor.baseUrl;
    const restartedAuth = {
      authorization: `Bearer ${activeDaemon.descriptor.tokens.HUMAN}`,
    };

    const summaryAfter = (await (
      await fetch(`${restartedUrl}/api/execution/accounts/paper-default/summary`, {
        headers: restartedAuth,
      })
    ).json()) as SubAccountSummary;
    const fillsAfter = (await (
      await fetch(`${restartedUrl}/api/execution/fills?subAccountId=paper-default`, {
        headers: restartedAuth,
      })
    ).json()) as unknown[];
    const roundsAfter = (await (
      await fetch(`${restartedUrl}/api/execution/rounds?subAccountId=paper-default`, {
        headers: restartedAuth,
      })
    ).json()) as PositionRound[];

    // No duplicate fills / no double-spend after restart
    expect(fillsAfter).toHaveLength(fillsBefore.length);
    expect(summaryAfter.balances.ASSET_AVAILABLE).toBe(summaryBefore.balances.ASSET_AVAILABLE);
    expect(summaryAfter.balances.ASSET_MARGIN_LOCKED).toBe(summaryBefore.balances.ASSET_MARGIN_LOCKED);
    expect(roundsAfter.some((r) => r.roundId === roundId)).toBe(true);

    // Stop cleanly and verify execution_ledger.sqlite zero-sum invariant directly
    await activeDaemon.stop();
    activeDaemon = undefined as never;
    const auditDb = new TwoPhaseLedger({ dbPath: ledgerPath });
    const audit = auditDb.verifyAllTransfersBalanced();
    expect(audit.unbalancedTransferIds).toEqual([]);
    expect(audit.globalSum).toBe("0");
    auditDb.close();
  });

  it("runs Adaptive Commander Phase 2 E2E: 20 plugins + alerts + MCP trade_plan -> Paper partial reduce/BE/close + Journal + Sandboxed Replay", async () => {
    const dataDir = makeTempDir();
    const daemon = await startTalariaDaemon({
      dataDir,
      pluginsDir: WORKSPACE_PLUGINS_DIR,
      demoFixtures: true,
      port: 0,
      demoTickIntervalMs: 0,
    });
    cleanups.push(() => daemon.stop());

    const baseUrl = daemon.descriptor.baseUrl;
    const mcpUrl = daemon.descriptor.mcpUrl;
    const humanAuth = { authorization: `Bearer ${daemon.descriptor.tokens.HUMAN}` };
    const agentAuth = { authorization: `Bearer ${daemon.descriptor.tokens.EXTERNAL_AGENT}` };

    // Activate Paper execution mode
    const modeRes = await fetch(`${baseUrl}/api/system/mode`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({ mode: "ACTIVE", reason: "Adaptive Commander Phase 2 E2E" }),
    });
    expect(modeRes.status).toBe(200);

    // Connect EXTERNAL_AGENT over Streamable HTTP /mcp
    const mcpSessionId = await initMcpHttpSession(mcpUrl, daemon.descriptor.tokens.EXTERNAL_AGENT);

    // 1. list_plugins exposes every built-in non-classic plugin on disk (no fixed count) including indicator.market-regime
    const pluginsCall = await callMcpToolJson<Array<{ manifest: { id: string }; classic?: boolean }>>({
      url: mcpUrl,
      bearer: daemon.descriptor.tokens.EXTERNAL_AGENT,
      sessionId: mcpSessionId,
      name: "list_plugins",
      id: 10,
    });
    expect(pluginsCall.isError).toBeFalsy();
    const nonClassic = pluginsCall.data.filter((p) => !p.classic);
    const pluginPackagesOnDisk = readdirSync(WORKSPACE_PLUGINS_DIR, { withFileTypes: true })
      .filter((category) => category.isDirectory())
      .flatMap((category) =>
        readdirSync(path.join(WORKSPACE_PLUGINS_DIR, category.name), { withFileTypes: true }).filter(
          (entry) =>
            entry.isDirectory() &&
            existsSync(path.join(WORKSPACE_PLUGINS_DIR, category.name, entry.name, "package.json")),
        ),
      ).length;
    expect(nonClassic).toHaveLength(pluginPackagesOnDisk);
    expect(nonClassic.some((p) => p.manifest.id === "indicator.market-regime")).toBe(true);

    // 2. freeze_or_get_snapshot + upsert_alert for regime signal & key-level touch
    const snapCall = await callMcpToolJson<{ snapshotId: string; view: { bars: Array<{ close: string }> } }>({
      url: mcpUrl,
      bearer: daemon.descriptor.tokens.EXTERNAL_AGENT,
      sessionId: mcpSessionId,
      name: "freeze_or_get_snapshot",
      args: {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: daemon.demoCutoffTs,
        limitBars: 20,
      },
      id: 11,
    });
    expect(snapCall.isError).toBeFalsy();
    const snapshotId = snapCall.data.snapshotId;
    const latestClose = snapCall.data.view.bars.at(-1)?.close ?? "50000";

    const regimeAlertCall = await callMcpToolJson<{ alertId: string; source: string }>({
      url: mcpUrl,
      bearer: daemon.descriptor.tokens.EXTERNAL_AGENT,
      sessionId: mcpSessionId,
      name: "upsert_alert",
      args: {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "4h",
        name: "AI Regime Whipsaw Guard",
        condition: {
          kind: "plugin_signal",
          pluginId: "indicator.market-regime",
          signalName: "regime_whipsaw_chop",
        },
        snapshotId,
      },
      id: 12,
    });
    expect(regimeAlertCall.isError).toBeFalsy();
    expect(regimeAlertCall.data.source).toBe("AI");

    const keyLevelAlertCall = await callMcpToolJson<{ alertId: string }>({
      url: mcpUrl,
      bearer: daemon.descriptor.tokens.EXTERNAL_AGENT,
      sessionId: mcpSessionId,
      name: "upsert_alert",
      args: {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "4h",
        name: "AI Key Level Resistance",
        condition: {
          kind: "price_cross_above",
          threshold: String(Math.round(Number(latestClose) * 1.04)),
        },
        snapshotId,
      },
      id: 13,
    });
    expect(keyLevelAlertCall.isError).toBeFalsy();

    // 3. get_execution_account_summary + preview_position_sizing + submit_trade_plan_draft
    const acctCall = await callMcpToolJson<SubAccountSummary>({
      url: mcpUrl,
      bearer: daemon.descriptor.tokens.EXTERNAL_AGENT,
      sessionId: mcpSessionId,
      name: "get_execution_account_summary",
      args: { subAccountId: "paper-default" },
      id: 14,
    });
    expect(acctCall.isError).toBeFalsy();
    expect(acctCall.data.config.mode).toBe("paper");

    const slPrice = (Number(latestClose) * 0.98).toFixed(1);
    const tp1Price = (Number(latestClose) * 1.04).toFixed(1);
    const sizingCall = await callMcpToolJson<{ qty: string; estimatedLeverage: string }>({
      url: mcpUrl,
      bearer: daemon.descriptor.tokens.EXTERNAL_AGENT,
      sessionId: mcpSessionId,
      name: "preview_position_sizing",
      args: {
        subAccountId: "paper-default",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        direction: "long",
        entryPrice: latestClose,
        stopLossPrice: slPrice,
        takeProfitPrice: tp1Price,
        sizingMode: "r_unit",
        rUnitPct: "0.5",
        leverage: 3,
      },
      id: 15,
    });
    expect(sizingCall.isError).toBeFalsy();
    expect(Number(sizingCall.data.qty)).toBeGreaterThan(0);

    const draftCall = await callMcpToolJson<ProposalDraft>({
      url: mcpUrl,
      bearer: daemon.descriptor.tokens.EXTERNAL_AGENT,
      sessionId: mcpSessionId,
      name: "submit_trade_plan_draft",
      args: {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        snapshotId,
        title: "AI Adaptive 4H Breakout Plan",
        rationale: "4H BFTR healthy + key level breakout",
        evidenceRefs: [`${snapshotId}#bar`],
        payload: {
          subAccountId: "paper-default",
          instrumentId: "BINANCE:BTC-USDT-PERP",
          direction: "long",
          entryType: "MARKET",
          entryPrice: latestClose,
          stopLossPrice: slPrice,
          takeProfitTargets: [{ price: tp1Price, ratioPct: "50", label: "T1_1D_WALL" }],
          trailingStop: { enabled: true, callbackPct: "3" },
          sizingMode: "r_unit",
          rUnitPct: "0.5",
          leverage: 3,
          marginMode: "isolated",
          validUntilTs: Date.now() + 600_000,
        },
      },
      id: 16,
    });
    expect(draftCall.isError).toBeFalsy();
    const draft = draftCall.data;

    // EXTERNAL_AGENT cannot self-approve or execute interventions
    const agentApprove = await fetch(`${baseUrl}/api/drafts/${draft.draftId}/review`, {
      method: "POST",
      headers: { ...agentAuth, "content-type": "application/json" },
      body: JSON.stringify({ decision: "APPROVED" }),
    });
    expect(agentApprove.status).toBe(403);

    // H08: MARKET approval requires a fresh independent quote (not the frozen snapshot close)
    const approveQuoteTs = Date.now();
    await daemon.core.executionEngine!.processDerivativeRecord({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      kind: "mark_price",
      value: assertDecimalStr(latestClose),
      tsEvent: approveQuoteTs,
      tsAvailable: approveQuoteTs,
      revision: 0,
    });

    // 4. HUMAN approves -> PaperExecutionAdapter fills -> REDUCE_RATIO(50%) -> MOVE_TO_BREAKEVEN -> CLOSE_ALL
    const approveRes = await fetch(`${baseUrl}/api/drafts/${draft.draftId}/review`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({
        decision: "APPROVED",
        expectedVersion: draft.version,
        expectedContentHash: draft.contentHash,
      }),
    });
    expect(approveRes.status).toBe(200);
    const approved = (await approveRes.json()) as {
      executionResult: { round: PositionRound };
    };
    const roundId = approved.executionResult.round.roundId;

    const roundsCall = await callMcpToolJson<PositionRound[]>({
      url: mcpUrl,
      bearer: daemon.descriptor.tokens.EXTERNAL_AGENT,
      sessionId: mcpSessionId,
      name: "list_execution_rounds",
      args: { subAccountId: "paper-default", activeOnly: true },
      id: 17,
    });
    expect(roundsCall.data.some((r) => r.roundId === roundId)).toBe(true);

    // Push +2.5% tick (+1.25R profit, below 4% TP1) so MOVE_TO_BREAKEVEN passes minProfitRForBreakeven guard
    const profitTickPrice = (Number(latestClose) * 1.025).toFixed(1);
    const tickTs = daemon.demoCutoffTs + 60_000;
    await daemon.core.processMarketTick({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: tickTs,
      tsAvailable: tickTs + 60_000,
      isBarClosed: true,
      bar: {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        tsEvent: tickTs,
        tsAvailable: tickTs + 60_000,
        open: latestClose as never,
        high: profitTickPrice as never,
        low: latestClose as never,
        close: profitTickPrice as never,
        volume: "50" as never,
        isClosed: true,
      },
    });
    const profitQuoteTs = Date.now();
    await daemon.core.executionEngine!.processDerivativeRecord({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      kind: "mark_price",
      value: assertDecimalStr(profitTickPrice),
      tsEvent: profitQuoteTs,
      tsAvailable: profitQuoteTs,
      revision: 0,
    });

    const refreshSeq = async () => {
      const rounds = (await (
        await fetch(`${baseUrl}/api/execution/rounds?subAccountId=paper-default`, {
          headers: humanAuth,
        })
      ).json()) as PositionRound[];
      return rounds.find((r) => r.roundId === roundId)!.ledgerSeq;
    };

    const reduceRes = await fetch(`${baseUrl}/api/execution/intervene`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({
        commandId: "cmd-cmdr-reduce",
        subAccountId: "paper-default",
        roundId,
        kind: "REDUCE_RATIO",
        reduceRatioPct: "50",
        basedOnLedgerSeq: await refreshSeq(),
        actorId: "human-1",
        tsUtc: tickTs + 1000,
      }),
    });
    expect(reduceRes.status).toBe(200);
    expect(((await reduceRes.json()) as ExecutionInterventionReceipt).status).toBe("APPLIED");

    const beRes = await fetch(`${baseUrl}/api/execution/intervene`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({
        commandId: "cmd-cmdr-be",
        subAccountId: "paper-default",
        roundId,
        kind: "MOVE_TO_BREAKEVEN",
        basedOnLedgerSeq: await refreshSeq(),
        actorId: "human-1",
        tsUtc: tickTs + 2000,
      }),
    });
    expect(beRes.status).toBe(200);
    expect(((await beRes.json()) as ExecutionInterventionReceipt).status).toBe("APPLIED");

    const closeRes = await fetch(`${baseUrl}/api/execution/intervene`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({
        commandId: "cmd-cmdr-close",
        subAccountId: "paper-default",
        roundId,
        kind: "CLOSE_ALL",
        basedOnLedgerSeq: await refreshSeq(),
        actorId: "human-1",
        tsUtc: tickTs + 3000,
      }),
    });
    expect(closeRes.status).toBe(200);

    const journalCall = await callMcpToolJson<{ summary: { totalTrades: number }; entries: unknown[] }>({
      url: mcpUrl,
      bearer: daemon.descriptor.tokens.EXTERNAL_AGENT,
      sessionId: mcpSessionId,
      name: "list_trade_journal",
      args: { subAccountId: "paper-default" },
      id: 18,
    });
    expect(journalCall.data.summary.totalTrades).toBeGreaterThanOrEqual(1);

    // 5. Sandboxed AgentReplay over /mcp?replaySessionId=<id> exposes regime + key levels with anonymization
    const replayStartTs = daemon.demoCutoffTs - 60 * 3_600_000;
    const replayEndTs = daemon.demoCutoffTs - 3_600_000;
    const createReplayCall = await callMcpToolJson<AgentReplaySessionRecord>({
      url: mcpUrl,
      bearer: daemon.descriptor.tokens.EXTERNAL_AGENT,
      sessionId: mcpSessionId,
      name: "create_agent_replay_session",
      args: {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        startTs: replayStartTs,
        endTs: replayEndTs,
        warmupBars: 25,
        driverMode: "external_mcp",
        triggerMode: "bar_close",
        decisionStrideBars: 5,
        anonymize: { enabled: true, aliasSymbol: "ANON-CMD", normalizePriceBase: "100" },
        compareWithDeterministicBaseline: false,
        strategy: {
          entryType: "MARKET",
          rUnitPct: "0.5",
          fixedStopLossPct: "2",
          takeProfitRR: "2",
        },
      },
      id: 19,
    });
    expect(createReplayCall.isError).toBeFalsy();
    const replaySessionId = createReplayCall.data.sessionId;

    const sandboxUrl = `${mcpUrl}?replaySessionId=${encodeURIComponent(replaySessionId)}`;
    const sandboxSessionId = await initMcpHttpSession(
      sandboxUrl,
      daemon.descriptor.tokens.EXTERNAL_AGENT,
    );
    const sandboxToolsRpc = await callDaemonMcp({
      url: sandboxUrl,
      bearer: daemon.descriptor.tokens.EXTERNAL_AGENT,
      sessionId: sandboxSessionId,
      method: "tools/list",
      id: 20,
    });
    const sandboxToolNames = (
      (sandboxToolsRpc.payload.result as { tools: Array<{ name: string }> }).tools
    ).map((t) => t.name);
    expect(sandboxToolNames.sort()).toEqual([
      "cancel_agent_replay_session",
      "get_agent_replay_session",
      "submit_agent_replay_decision",
    ]);

    const getReplayCall = await callMcpToolJson<AgentReplaySessionRecord>({
      url: sandboxUrl,
      bearer: daemon.descriptor.tokens.EXTERNAL_AGENT,
      sessionId: sandboxSessionId,
      name: "get_agent_replay_session",
      args: { sessionId: replaySessionId },
      id: 21,
    });
    const wakeup = getReplayCall.data.pendingWakeup!;
    expect(wakeup).toBeTruthy();
    expect(wakeup.marketRegime).toBeDefined();
    expect(wakeup.higherTfRegime).toBeDefined();
    expect(wakeup.keyLevels?.length).toBeGreaterThan(0);
    expect(JSON.stringify(getReplayCall.data)).toContain("ANON-CMD");
    expect(JSON.stringify(getReplayCall.data)).not.toContain("BTC");
    expect(JSON.stringify(getReplayCall.data)).not.toContain("BINANCE");

    const stepCall = await callMcpToolJson<AgentReplaySessionRecord>({
      url: sandboxUrl,
      bearer: daemon.descriptor.tokens.EXTERNAL_AGENT,
      sessionId: sandboxSessionId,
      name: "submit_agent_replay_decision",
      args: {
        sessionId: replaySessionId,
        action: "OPEN_PLAN",
        direction: "long",
        rationale: "Sandboxed Adaptive Commander long",
      },
      id: 22,
    });
    expect(stepCall.isError).toBeFalsy();
    expect(stepCall.data.activeRunTraces.length).toBe(1);

    // Zero-sum ledger check after full E2E
    await daemon.stop();
    const auditDb = new TwoPhaseLedger({ dbPath: path.join(dataDir, "execution_ledger.sqlite") });
    const audit = auditDb.verifyAllTransfersBalanced();
    expect(audit.unbalancedTransferIds).toEqual([]);
    expect(audit.globalSum).toBe("0");
    auditDb.close();
  });

  it("blocks EXTERNAL_AGENT entries/drafts/sizing on daemon degraded/unhealthy health while allowing escape hatches and downloads", async () => {
    const dataDir = makeTempDir();
    const daemon = await startTalariaDaemon({
      dataDir,
      pluginsDir: WORKSPACE_PLUGINS_DIR,
      demoFixtures: true,
      port: 0,
      demoTickIntervalMs: 0,
    });
    cleanups.push(() => daemon.stop());

    const baseUrl = daemon.descriptor.baseUrl;
    const mcpUrl = daemon.descriptor.mcpUrl;
    const humanAuth = { authorization: `Bearer ${daemon.descriptor.tokens.HUMAN}` };

    // 1. Create PAPER_AUTONOMOUS sub-account and activate trading mode
    const subs = (await (
      await fetch(`${baseUrl}/api/execution/accounts`, { headers: humanAuth })
    ).json()) as SubAccountConfig[];
    const template = subs[0]!;
    const createLabRes = await fetch(`${baseUrl}/api/execution/accounts`, {
      method: "PUT",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({
        ...template,
        subAccountId: "paper-agent-health-e2e",
        displayName: "Paper Health Lab",
        mode: "paper",
        agentAutonomyMode: "PAPER_AUTONOMOUS",
        maxDailyAutonomousTrades: 10,
        maxHourlyAutonomousTrades: 5,
        updatedTs: daemon.demoCutoffTs,
      }),
    });
    expect(createLabRes.status).toBe(200);

    const modeRes = await fetch(`${baseUrl}/api/system/mode`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({ mode: "ACTIVE", reason: "Daemon health guard E2E" }),
    });
    expect(modeRes.status).toBe(200);

    const mcpSessionId = await initMcpHttpSession(mcpUrl, daemon.descriptor.tokens.EXTERNAL_AGENT);

    // 2. Freeze snapshot & open initial paper position while healthy
    const snapCall = await callMcpToolJson<{ snapshotId: string; view: { bars: Array<{ close: string }> } }>({
      url: mcpUrl,
      bearer: daemon.descriptor.tokens.EXTERNAL_AGENT,
      sessionId: mcpSessionId,
      name: "freeze_or_get_snapshot",
      args: {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        cutoffTs: daemon.demoCutoffTs,
        limitBars: 20,
      },
      id: 100,
    });
    expect(snapCall.isError).toBeFalsy();
    const snapshotId = snapCall.data.snapshotId;
    const latestClose = snapCall.data.view.bars.at(-1)?.close ?? "50000";
    const slPrice = (Number(latestClose) * 0.98).toFixed(1);
    const tpPrice = (Number(latestClose) * 1.04).toFixed(1);

    // H08: MARKET autonomous execution requires a fresh independent quote
    const openQuoteTs = Date.now();
    await daemon.core.executionEngine!.processDerivativeRecord({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      kind: "mark_price",
      value: assertDecimalStr(latestClose),
      tsEvent: openQuoteTs,
      tsAvailable: openQuoteTs,
      revision: 0,
    });

    const openCall = await callMcpToolJson<{
      executionResult: { round: { roundId: string; ledgerSeq: number } };
    }>({
      url: mcpUrl,
      bearer: daemon.descriptor.tokens.EXTERNAL_AGENT,
      sessionId: mcpSessionId,
      name: "execute_paper_trade_plan",
      args: {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        snapshotId,
        title: "Healthy Paper Entry",
        rationale: "Initial healthy entry",
        evidenceRefs: [`${snapshotId}#last`],
        payload: {
          subAccountId: "paper-agent-health-e2e",
          instrumentId: "BINANCE:BTC-USDT-PERP",
          direction: "long",
          entryType: "MARKET",
          entryPrice: latestClose,
          stopLossPrice: slPrice,
          takeProfitTargets: [{ price: tpPrice, ratioPct: "100" }],
          sizingMode: "r_unit",
          rUnitPct: "1",
          leverage: 5,
          marginMode: "isolated",
          validUntilTs: Date.now() + 600_000,
        },
      },
      id: 101,
    });
    expect(openCall.isError).toBeFalsy();
    const roundId = openCall.data.executionResult.round.roundId;

    // 3. Inject global warn-level fault -> system is degraded
    daemon.demoFaults.inject("rate_limit_warn", { venue: "okx" });
    expect(daemon.healthMonitor.getSummary().status).toBe("degraded");

    const blockedSizing = await callMcpToolJson<{ code?: string; statusCode?: number }>({
      url: mcpUrl,
      bearer: daemon.descriptor.tokens.EXTERNAL_AGENT,
      sessionId: mcpSessionId,
      name: "preview_position_sizing",
      args: {
        subAccountId: "paper-agent-health-e2e",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        direction: "long",
        entryPrice: latestClose,
        stopLossPrice: slPrice,
        takeProfitPrice: tpPrice,
        sizingMode: "r_unit",
        rUnitPct: "1",
      },
      id: 102,
    });
    expect(blockedSizing.isError).toBe(true);
    expect(blockedSizing.data.code).toBe("HEALTH_DEGRADED_ENTRY_BLOCKED");
    expect(blockedSizing.data.statusCode).toBe(503);

    const blockedDraft = await callMcpToolJson<{ code?: string; statusCode?: number }>({
      url: mcpUrl,
      bearer: daemon.descriptor.tokens.EXTERNAL_AGENT,
      sessionId: mcpSessionId,
      name: "submit_trade_plan_draft",
      args: {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        snapshotId,
        title: "Blocked Degraded Draft",
        rationale: "Should be rejected",
        evidenceRefs: [`${snapshotId}#last`],
        payload: {
          subAccountId: "paper-default",
          instrumentId: "BINANCE:BTC-USDT-PERP",
          direction: "long",
          entryType: "MARKET",
          entryPrice: latestClose,
          stopLossPrice: slPrice,
          takeProfitTargets: [{ price: tpPrice, ratioPct: "100" }],
          sizingMode: "r_unit",
          rUnitPct: "1",
          leverage: 5,
          marginMode: "isolated",
          validUntilTs: Date.now() + 600_000,
        },
      },
      id: 103,
    });
    expect(blockedDraft.isError).toBe(true);
    expect(blockedDraft.data.code).toBe("HEALTH_DEGRADED_ENTRY_BLOCKED");

    const blockedExec = await callMcpToolJson<{ code?: string; statusCode?: number }>({
      url: mcpUrl,
      bearer: daemon.descriptor.tokens.EXTERNAL_AGENT,
      sessionId: mcpSessionId,
      name: "execute_paper_trade_plan",
      args: {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        snapshotId,
        title: "Blocked Degraded Exec",
        rationale: "Should be rejected",
        evidenceRefs: [`${snapshotId}#last`],
        payload: {
          subAccountId: "paper-agent-health-e2e",
          instrumentId: "BINANCE:BTC-USDT-PERP",
          direction: "long",
          entryType: "MARKET",
          entryPrice: latestClose,
          stopLossPrice: slPrice,
          takeProfitTargets: [{ price: tpPrice, ratioPct: "100" }],
          sizingMode: "r_unit",
          rUnitPct: "1",
          leverage: 5,
          marginMode: "isolated",
          validUntilTs: Date.now() + 600_000,
        },
      },
      id: 104,
    });
    expect(blockedExec.isError).toBe(true);
    expect(blockedExec.data.code).toBe("HEALTH_DEGRADED_ENTRY_BLOCKED");

    // 4. Escalate to instrument unhealthy (stream_stale) -> entry still blocked, escape hatches & download remain ALLOWED
    daemon.demoFaults.recover("rate_limit_warn", { venue: "okx" });
    daemon.demoFaults.inject("stream_stale", { instrumentId: "BINANCE:BTC-USDT-PERP" });
    expect(daemon.healthMonitor.getInstrumentHealth("BINANCE:BTC-USDT-PERP").status).toBe("unhealthy");

    const dlCall = await callMcpToolJson<DownloadJob>({
      url: mcpUrl,
      bearer: daemon.descriptor.tokens.EXTERNAL_AGENT,
      sessionId: mcpSessionId,
      name: "enqueue_download_job",
      args: {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframes: ["1m"],
        rangePreset: "7d",
        includeDerivatives: false,
      },
      id: 105,
    });
    expect(dlCall.isError).toBeFalsy();
    expect(dlCall.data.jobId).toBeTruthy();

    const reduceCall = await callMcpToolJson<ExecutionInterventionReceipt>({
      url: mcpUrl,
      bearer: daemon.descriptor.tokens.EXTERNAL_AGENT,
      sessionId: mcpSessionId,
      name: "intervene_paper_position",
      args: {
        commandId: "cmd-e2e-unhealthy-reduce",
        subAccountId: "paper-agent-health-e2e",
        roundId,
        kind: "CLOSE_ALL",
      },
      id: 106,
    });
    expect(reduceCall.isError).toBeFalsy();
    expect(reduceCall.data.status).toBe("APPLIED");

    const stopCall = await callMcpToolJson<{ mode: string }>({
      url: mcpUrl,
      bearer: daemon.descriptor.tokens.EXTERNAL_AGENT,
      sessionId: mcpSessionId,
      name: "trigger_latching_stop",
      args: { reason: "E2E emergency stop under unhealthy stream" },
      id: 107,
    });
    expect(stopCall.isError).toBeFalsy();
    expect(stopCall.data.mode).toBe("LATCHED_STOP");

    // 5. Recover health & release latching stop -> entries allowed again
    daemon.demoFaults.recover("stream_stale", { instrumentId: "BINANCE:BTC-USDT-PERP" });
    expect(daemon.healthMonitor.getSummary().status).toBe("healthy");

    const releaseRes = await fetch(`${baseUrl}/api/system/release-stop`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(releaseRes.status).toBe(200);
    const reactivateRes = await fetch(`${baseUrl}/api/system/mode`, {
      method: "POST",
      headers: { ...humanAuth, "content-type": "application/json" },
      body: JSON.stringify({ mode: "ACTIVE", reason: "Recovered healthy" }),
    });
    expect(reactivateRes.status).toBe(200);

    const recoveredSizing = await callMcpToolJson<{ qty: string }>({
      url: mcpUrl,
      bearer: daemon.descriptor.tokens.EXTERNAL_AGENT,
      sessionId: mcpSessionId,
      name: "preview_position_sizing",
      args: {
        subAccountId: "paper-agent-health-e2e",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        direction: "long",
        entryPrice: latestClose,
        stopLossPrice: slPrice,
        takeProfitPrice: tpPrice,
        sizingMode: "r_unit",
        rUnitPct: "1",
      },
      id: 108,
    });
    expect(recoveredSizing.isError).toBeFalsy();
    expect(Number(recoveredSizing.data.qty)).toBeGreaterThan(0);

    const audits = (await (
      await fetch(`${baseUrl}/api/audit?principal=EXTERNAL_AGENT&decision=DENY&limit=50`, {
        headers: humanAuth,
      })
    ).json()) as AuditRecord[];
    expect(audits.some((a) => a.action === "execution.read")).toBe(true);
    expect(audits.some((a) => a.action === "draft.submit")).toBe(true);
    expect(audits.some((a) => a.action === "paper_agent.execute")).toBe(true);
  });
});
