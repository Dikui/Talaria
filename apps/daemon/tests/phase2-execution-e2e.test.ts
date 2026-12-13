/**
 * Phase 2B End-to-End Daemon Integration Tests:
 * - Isolated temp dataDir + ephemeral port (port: 0)
 * - Boots TalariaDaemon with `execution_ledger.sqlite` enabled
 * - Executes trade_plan -> fill -> intervention -> restarts daemon on same temp dir ->
 *   verifies zero-sum ledger persistence with no double-spend and no duplicate fill replay
 * - Executes asynchronous BacktestJob end-to-end via REST
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type BacktestJobRecord,
  type PositionRound,
  type ProposalDraft,
  type SubAccountSummary,
} from "@talaria/types";
import { TwoPhaseLedger } from "@talaria/core";
import { startTalariaDaemon } from "../src/daemon.js";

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
});
