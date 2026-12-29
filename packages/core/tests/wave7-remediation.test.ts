import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  NOOP_HEALTH_READER,
  assertDecimalStr,
  type AnomalyReportInput,
  type Instrument,
  type InstrumentCatalog,
  type TradePlanPayload,
} from "@talaria/types";
import {
  CoreEventStreamImpl,
  ExecutionEngine,
  OkxV5ExecutionAdapter,
  createDefaultSubAccountConfig,
  type ExecutionVenuePort,
  type VenueOrderAck,
  type VenueOrderSnapshot,
} from "../src/index.js";
import { ExecutionOutbox } from "../src/execution/outbox.js";
import { ReconciliationEngine } from "../src/execution/reconciliation.js";

const tempDirs: string[] = [];
const engines: ExecutionEngine[] = [];

function makeTempDir(prefix = "talaria-w7-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (engines.length > 0) engines.pop()?.close();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const BTC_PERP: Instrument = {
  instrumentId: "BINANCE:BTC-USDT-PERP",
  venue: "binance",
  symbol: "BTC/USDT:USDT",
  baseAsset: "BTC",
  quoteAsset: "USDT",
  contractType: "perpetual",
  priceTick: assertDecimalStr("0.1"),
  qtyStep: assertDecimalStr("0.001"),
  priceScale: 1,
  qtyScale: 3,
  active: true,
};

const OKX_BTC_PERP: Instrument = {
  instrumentId: "OKX:BTC-USDT-SWAP",
  venue: "okx",
  symbol: "BTC/USDT:USDT",
  baseAsset: "BTC",
  quoteAsset: "USDT",
  contractType: "perpetual",
  contractSize: assertDecimalStr("0.01"),
  priceTick: assertDecimalStr("0.1"),
  qtyStep: assertDecimalStr("0.01"),
  priceScale: 1,
  qtyScale: 2,
  active: true,
};

function makeCatalog(instruments: readonly Instrument[] = [BTC_PERP]): InstrumentCatalog {
  const byId = new Map(instruments.map((i) => [i.instrumentId, i]));
  return {
    get: (id) => byId.get(id) ?? null,
    findBySymbol: (venue, symbol) =>
      instruments.find((i) => i.venue === venue && i.symbol === symbol) ?? null,
    list: () => instruments,
  };
}

function makePlan(overrides: Partial<TradePlanPayload> = {}): TradePlanPayload {
  return {
    subAccountId: overrides.subAccountId ?? "live-w7",
    instrumentId: overrides.instrumentId ?? BTC_PERP.instrumentId,
    direction: overrides.direction ?? "long",
    entryType: overrides.entryType ?? "MARKET",
    entryPrice: overrides.entryPrice ?? assertDecimalStr("100"),
    stopLossPrice: overrides.stopLossPrice ?? assertDecimalStr("90"),
    takeProfitTargets: overrides.takeProfitTargets ?? [
      { price: assertDecimalStr("130"), ratioPct: assertDecimalStr("100") },
    ],
    sizingMode: overrides.sizingMode ?? "fixed_qty",
    fixedQty: overrides.fixedQty ?? assertDecimalStr("3"),
    leverage: overrides.leverage ?? 5,
    marginMode: overrides.marginMode ?? "isolated",
    validUntilTs: overrides.validUntilTs ?? 1_700_000_060_000,
    source: overrides.source ?? "HUMAN",
    ...overrides,
  };
}

function makeEngine(params: {
  readonly subAccountId?: string;
  readonly clock: () => number;
  readonly adapter: ExecutionVenuePort;
  readonly anomalies?: AnomalyReportInput[];
  readonly catalog?: InstrumentCatalog;
}): ExecutionEngine {
  const subAccountId = params.subAccountId ?? "live-w7";
  const dir = makeTempDir();
  const dbPath = path.join(dir, "ledger.sqlite");
  const sub = createDefaultSubAccountConfig(subAccountId, params.clock(), {
    mode: "live",
    venue: "binance",
    initialBalance: assertDecimalStr("10000"),
  });
  const engine = new ExecutionEngine({
    eventStream: new CoreEventStreamImpl(),
    ledgerDbPath: dbPath,
    instrumentCatalog: params.catalog ?? makeCatalog(),
    initialMode: "ACTIVE",
    allowLiveTrading: true,
    now: params.clock,
    defaultSubAccount: sub,
    healthReader: NOOP_HEALTH_READER,
    ...(params.anomalies
      ? {
          healthReporter: {
            reportAnomaly: (input) => {
              params.anomalies!.push(input);
            },
            resolveAnomaly: () => {},
            recordComponentCheck: () => {},
          },
        }
      : {}),
  });
  engine.registerVenueAdapter(subAccountId, params.adapter);
  engines.push(engine);
  return engine;
}

describe("Wave 7 Round 4 remediation regressions", () => {
  it("N04: guards terminal rounds from reactivation before/during queryOrder, serializes reconcileWithVenue with intervene, and rejects CLOSED->ACTIVE in saveRound", async () => {
    let clock = 1_700_000_000_000;
    const anomalies: AnomalyReportInput[] = [];
    const queryMap = new Map<string, VenueOrderSnapshot | null>();
    let replaceMode: "open" | "timeout" = "open";
    let onQueryHook: ((cid: string) => Promise<void> | void) | undefined;
    let algoSeq = 0;

    const adapter: ExecutionVenuePort = {
      venue: "binance",
      isLive: true,
      submitOrder: async (req) => ({
        clientOrderId: req.clientOrderId,
        exchangeOrderId: `ex-${req.clientOrderId}`,
        status: req.type === "MARKET" ? "FILLED" : "OPEN",
        filledQty: req.type === "MARKET" ? req.qty : assertDecimalStr("0"),
        ...(req.type === "MARKET" ? { avgFillPrice: assertDecimalStr("100") } : {}),
        fee: assertDecimalStr("0"),
        feeAsset: "USDT",
        isMaker: false,
        tsUtc: clock,
      }),
      cancelOrder: async (p) => ({ clientOrderId: p.clientOrderId, cancelled: true, tsUtc: clock }),
      replaceStopOrder: async (p) => {
        if (replaceMode === "timeout") {
          const err = new Error("timeout") as Error & { oldStopCancelled?: boolean; definiteReject?: boolean };
          err.oldStopCancelled = false;
          err.definiteReject = false;
          throw err;
        }
        algoSeq += 1;
        return {
          clientOrderId: p.newClientOrderId,
          algoOrderId: `algo-${algoSeq}`,
          status: "OPEN",
          filledQty: assertDecimalStr("0"),
          fee: assertDecimalStr("0"),
          feeAsset: "USDT",
          isMaker: false,
          tsUtc: clock,
        };
      },
      queryOrder: async (p) => {
        await onQueryHook?.(p.clientOrderId);
        return queryMap.get(p.clientOrderId) ?? null;
      },
      queryOpenOrders: async () => [],
      queryOpenAlgoOrders: async () => [],
      queryPositions: async () => [],
      queryBalances: async () => [],
    };

    const engine = makeEngine({ clock: () => clock, adapter, anomalies });

    // Open round with qty=3, stop=90
    const risk = await engine.evaluateRisk({
      plan: makePlan(),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("100"),
    });
    if (risk.status !== "ALLOW" || !risk.approvedPlan) throw new Error("expected ALLOW");
    const opened = await engine.submitApprovedPlan(risk.approvedPlan);

    // Direct ledger guard: CLOSED -> ACTIVE_PROTECTED rejected
    const closedCopy = {
      ...opened.round,
      status: "CLOSED" as const,
      currentQty: assertDecimalStr("0"),
      closedTs: clock + 1,
    };
    engine.ledger.saveRound(closedCopy, clock + 1);
    expect(() =>
      engine.ledger.saveRound({ ...closedCopy, status: "ACTIVE_PROTECTED", currentQty: assertDecimalStr("3") }, clock + 2),
    ).toThrow(/ROUND_TERMINAL_IMMUTABLE/);

    // Case 1a: Round already CLOSED before reconciling stop intent -> stays CLOSED, intent REJECTED, anomaly reported
    engine.ledger.saveInterventionIntent({
      commandId: "cmd-n04-already-closed",
      subAccountId: "live-w7",
      roundId: opened.round.roundId,
      phase: "UNKNOWN",
      kind: "TIGHTEN_STOP",
      previousRound: opened.round,
      action: {
        kind: "TIGHTEN_STOP",
        stopUpdated: true,
        stopClientOrderId: "sl-already-closed",
      },
      tsUtc: clock + 2,
      updatedTs: clock + 2,
    });
    queryMap.set("sl-already-closed", {
      clientOrderId: "sl-already-closed",
      algoOrderId: "algo-orphan-1",
      instrumentId: BTC_PERP.instrumentId,
      symbol: BTC_PERP.symbol,
      side: "SELL",
      type: "STOP_MARKET",
      isAlgo: true,
      status: "OPEN",
      qty: assertDecimalStr("3"),
      filledQty: assertDecimalStr("0"),
      stopPrice: assertDecimalStr("95"),
      reduceOnly: true,
      updatedTs: clock + 3,
    });
    await engine.reconcileWithVenue("live-w7", "manual");
    const after1a = engine.ledger.getRound(opened.round.roundId)!;
    expect(after1a.status).toBe("CLOSED");
    expect(after1a.currentQty).toBe("0");
    expect(engine.ledger.getInterventionIntent("cmd-n04-already-closed")?.phase).toBe("REJECTED");
    expect(
      anomalies.some((a) => a.code === "ORPHAN_VENUE_STOP_ON_CLOSED_ROUND"),
    ).toBe(true);

    // Case 1b: Round closed DURING await queryOrder -> stays CLOSED, qty 0, intent REJECTED, anomaly reported
    anomalies.length = 0;
    const engine2 = makeEngine({ clock: () => clock, adapter, anomalies });
    const risk2 = await engine2.evaluateRisk({
      plan: makePlan(),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("100"),
    });
    if (risk2.status !== "ALLOW" || !risk2.approvedPlan) throw new Error("expected ALLOW");
    const opened2 = await engine2.submitApprovedPlan(risk2.approvedPlan);

    replaceMode = "timeout";
    clock = 1_700_000_000_010;
    await engine2.intervene({
      commandId: "cmd-n04-mid-query",
      subAccountId: "live-w7",
      roundId: opened2.round.roundId,
      kind: "TIGHTEN_STOP",
      newStopLossPrice: assertDecimalStr("95"),
      basedOnLedgerSeq: engine2.ledger.getCurrentSeq(),
      actorId: "human-1",
      tsUtc: clock,
    });
    const boundCid2 = engine2.ledger.getInterventionIntent("cmd-n04-mid-query")!.action!.stopClientOrderId!;
    queryMap.set(boundCid2, {
      clientOrderId: boundCid2,
      algoOrderId: "algo-orphan-2",
      instrumentId: BTC_PERP.instrumentId,
      symbol: BTC_PERP.symbol,
      side: "SELL",
      type: "STOP_MARKET",
      isAlgo: true,
      status: "OPEN",
      qty: assertDecimalStr("3"),
      filledQty: assertDecimalStr("0"),
      stopPrice: assertDecimalStr("95"),
      reduceOnly: true,
      updatedTs: clock + 2,
    });

    // Simulate concurrent close during queryOrder AND verify queue serialization blocks intervene until reconcile returns
    const events: string[] = [];
    let releaseQuery!: () => void;
    let midQueryHookFired = false;
    const queryEntered = new Promise<void>((resolve) => {
      onQueryHook = async (cid) => {
        if (midQueryHookFired || cid !== boundCid2) return;
        midQueryHookFired = true;
        events.push("query-start");
        // External state change closes round mid-await
        const cur = engine2.ledger.getRound(opened2.round.roundId)!;
        engine2.ledger.saveRound(
          { ...cur, status: "CLOSED", currentQty: assertDecimalStr("0"), closedTs: clock + 1 },
          clock + 1,
        );
        resolve();
        await new Promise<void>((r) => {
          releaseQuery = r;
        });
        events.push("query-end");
      };
    });

    const reconcilePromise = engine2.reconcileWithVenue("live-w7", "manual").then((r) => {
      events.push("reconcile-done");
      return r;
    });
    await queryEntered;
    const concurrentIntervene = engine2
      .intervene({
        commandId: "cmd-n04-queued-behind-reconcile",
        subAccountId: "live-w7",
        roundId: opened2.round.roundId,
        kind: "TIGHTEN_STOP",
        newStopLossPrice: assertDecimalStr("96"),
        basedOnLedgerSeq: engine2.ledger.getCurrentSeq(),
        actorId: "human-1",
        tsUtc: clock + 2,
      })
      .then((r) => {
        events.push("intervene-done");
        return r;
      });
    await Promise.resolve();
    releaseQuery();
    await reconcilePromise;
    await concurrentIntervene;

    expect(events.indexOf("reconcile-done")).toBeLessThan(events.indexOf("intervene-done"));
    const after1b = engine2.ledger.getRound(opened2.round.roundId)!;
    expect(after1b.status).toBe("CLOSED");
    expect(after1b.currentQty).toBe("0");
    expect(engine2.ledger.getInterventionIntent("cmd-n04-mid-query")?.phase).toBe("REJECTED");
    expect(
      anomalies.some((a) => a.code === "ORPHAN_VENUE_STOP_ON_CLOSED_ROUND"),
    ).toBe(true);
  });

  it("H10: CLOSE_ALL after 1/10 local partial fill reconciles venue CANCELLED 3@100, books +2 delta, voids remaining 7 reserve, and latches ACTIVE_UNPROTECTED when old stop only covers 1", async () => {
    let clock = 1_700_000_000_000;
    const anomalies: AnomalyReportInput[] = [];
    let entryCid = "";
    let oldStopAlgoId = "";
    let venueEntrySnap: VenueOrderSnapshot | null = null;
    let venuePositions: readonly {
      instrumentId: string;
      symbol: string;
      direction: "long" | "short";
      qty: ReturnType<typeof assertDecimalStr>;
      entryAvgPrice: ReturnType<typeof assertDecimalStr>;
      markPrice: ReturnType<typeof assertDecimalStr>;
      unrealizedPnl: ReturnType<typeof assertDecimalStr>;
      marginMode: "isolated";
      leverage: number;
      updatedTs: number;
    }[] = [];
    let queryEntryCalls = 0;

    const adapter: ExecutionVenuePort = {
      venue: "binance",
      isLive: true,
      submitOrder: async (req) => {
        if (req.purpose === "ENTRY") {
          entryCid = req.clientOrderId;
        }
        return {
          clientOrderId: req.clientOrderId,
          exchangeOrderId: "ex-entry-10",
          status: "PARTIALLY_FILLED",
          filledQty: assertDecimalStr("1"),
          avgFillPrice: assertDecimalStr("100"),
          fee: assertDecimalStr("0"),
          feeAsset: "USDT",
          isMaker: false,
          tsUtc: clock,
        };
      },
      cancelOrder: async () => {
        const err = new Error("cancel timeout") as Error & { definiteReject?: boolean };
        err.definiteReject = false;
        throw err;
      },
      replaceStopOrder: async (p) => {
        oldStopAlgoId = "algo-old-qty-1";
        return {
          clientOrderId: p.newClientOrderId,
          algoOrderId: oldStopAlgoId,
          status: "OPEN",
          filledQty: assertDecimalStr("0"),
          fee: assertDecimalStr("0"),
          feeAsset: "USDT",
          isMaker: false,
          tsUtc: clock,
        };
      },
      queryOrder: async (p) => {
        if (p.clientOrderId === entryCid) {
          queryEntryCalls += 1;
          return venueEntrySnap;
        }
        return null;
      },
      queryOpenOrders: async () => [],
      queryOpenAlgoOrders: async () => [
        {
          clientOrderId: "old-sl-cid",
          algoOrderId: oldStopAlgoId,
          instrumentId: BTC_PERP.instrumentId,
          symbol: BTC_PERP.symbol,
          side: "SELL",
          type: "STOP_MARKET",
          isAlgo: true,
          status: "OPEN",
          qty: assertDecimalStr("1"),
          filledQty: assertDecimalStr("0"),
          stopPrice: assertDecimalStr("90"),
          reduceOnly: true,
          updatedTs: clock + 2,
        },
      ],
      queryPositions: async () => venuePositions,
      queryBalances: async () => [],
    };

    const engine = makeEngine({ clock: () => clock, adapter, anomalies });
    const risk = await engine.evaluateRisk({
      plan: makePlan({
        entryType: "LIMIT",
        fixedQty: assertDecimalStr("10"),
      }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("100"),
    });
    if (risk.status !== "ALLOW" || !risk.approvedPlan) throw new Error("expected ALLOW");
    const opened = await engine.submitApprovedPlan(risk.approvedPlan);
    expect(opened.round.currentQty).toBe("1");
    expect(opened.round.status).toBe("PARTIALLY_FILLED_PROTECTED");

    // CLOSE_ALL cancel times out -> leaves UNKNOWN intent with no exit order
    clock += 1_000;
    const closeRes = await engine.intervene({
      commandId: "cmd-h10-row3",
      subAccountId: "live-w7",
      roundId: opened.round.roundId,
      kind: "CLOSE_ALL",
      basedOnLedgerSeq: engine.ledger.getCurrentSeq(),
      actorId: "human-1",
      tsUtc: clock,
    });
    expect(closeRes.status).toBe("REJECTED");
    expect(engine.ledger.getInterventionIntent("cmd-h10-row3")?.phase).toBe("UNKNOWN");

    // Venue reports CANCELLED with cumulative 3@100; old stop still only covers 1
    venueEntrySnap = {
      clientOrderId: entryCid,
      exchangeOrderId: "ex-entry-10",
      instrumentId: BTC_PERP.instrumentId,
      symbol: BTC_PERP.symbol,
      side: "BUY",
      type: "LIMIT",
      isAlgo: false,
      status: "CANCELLED",
      qty: assertDecimalStr("10"),
      filledQty: assertDecimalStr("3"),
      avgFillPrice: assertDecimalStr("100"),
      reduceOnly: false,
      updatedTs: clock + 500,
    };

    await engine.reconcileWithVenue("live-w7", "manual");
    expect(queryEntryCalls).toBe(1);
    const roundAfter = engine.ledger.getRound(opened.round.roundId)!;
    expect(roundAfter.currentQty).toBe("3");
    expect(roundAfter.status).toBe("ACTIVE_UNPROTECTED");
    expect(engine.ledger.getInterventionIntent("cmd-h10-row3")?.phase).toBe("REJECTED");
    expect(engine.mode).toBe("LATCHED_STOP");
    expect(
      anomalies.some((a) => a.code === "UNPROTECTED_POSITION_STOP_MISSING"),
    ).toBe(true);
    // Pending reserve for remaining 7 units must be voided (no pending transfers left)
    expect(
      engine.ledger.listTransfers({ roundId: opened.round.roundId, status: "pending" }),
    ).toHaveLength(0);

    // Subcase: 1/10 local filled, venue reports CANCELLED 1@100 (no qty increase), old stop covers 1 -> restored ACTIVE_PROTECTED
    const anomalies2: AnomalyReportInput[] = [];
    const engine2 = makeEngine({ clock: () => clock, adapter, anomalies: anomalies2 });
    const risk2 = await engine2.evaluateRisk({
      plan: makePlan({
        entryType: "LIMIT",
        fixedQty: assertDecimalStr("10"),
      }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("100"),
    });
    if (risk2.status !== "ALLOW" || !risk2.approvedPlan) throw new Error("expected ALLOW");
    const opened2 = await engine2.submitApprovedPlan(risk2.approvedPlan);
    await engine2.intervene({
      commandId: "cmd-h10-covered",
      subAccountId: "live-w7",
      roundId: opened2.round.roundId,
      kind: "CLOSE_ALL",
      basedOnLedgerSeq: engine2.ledger.getCurrentSeq(),
      actorId: "human-1",
      tsUtc: clock + 2_000,
    });
    venueEntrySnap = {
      ...venueEntrySnap,
      clientOrderId: entryCid,
      filledQty: assertDecimalStr("1"),
    };
    venuePositions = [
      {
        instrumentId: BTC_PERP.instrumentId,
        symbol: BTC_PERP.symbol,
        direction: "long",
        qty: assertDecimalStr("1"),
        entryAvgPrice: assertDecimalStr("100"),
        markPrice: assertDecimalStr("100"),
        unrealizedPnl: assertDecimalStr("0"),
        marginMode: "isolated",
        leverage: 5,
        updatedTs: clock + 2_000,
      },
    ];
    await engine2.reconcileWithVenue("live-w7", "manual");
    const round2After = engine2.ledger.getRound(opened2.round.roundId)!;
    expect(round2After.currentQty).toBe("1");
    expect(round2After.status).toBe("ACTIVE_PROTECTED");
    expect(engine2.mode).toBe("ACTIVE");
    expect(engine2.ledger.getInterventionIntent("cmd-h10-covered")?.phase).toBe("REJECTED");
  });

  it("N03: binds stopClientOrderId and pendingStopOrder in the single applyIntervention transaction and safely recovers legacy unbound stop intents without timestamp matching", async () => {
    let clock = 1_700_000_000_000;
    const queriedCids: string[] = [];
    let openAlgos: VenueOrderSnapshot[] = [];
    let oldStopAlgoId = "";

    const adapter: ExecutionVenuePort = {
      venue: "binance",
      isLive: true,
      submitOrder: async (req) => ({
        clientOrderId: req.clientOrderId,
        exchangeOrderId: `ex-${req.clientOrderId}`,
        status: req.type === "MARKET" ? "FILLED" : "OPEN",
        filledQty: req.type === "MARKET" ? req.qty : assertDecimalStr("0"),
        ...(req.type === "MARKET" ? { avgFillPrice: assertDecimalStr("100") } : {}),
        fee: assertDecimalStr("0"),
        feeAsset: "USDT",
        isMaker: false,
        tsUtc: clock,
      }),
      cancelOrder: async (p) => ({ clientOrderId: p.clientOrderId, cancelled: true, tsUtc: clock }),
      replaceStopOrder: async (p) => {
        oldStopAlgoId = "algo-prev-n03";
        return {
          clientOrderId: p.newClientOrderId,
          algoOrderId: oldStopAlgoId,
          status: "OPEN",
          filledQty: assertDecimalStr("0"),
          fee: assertDecimalStr("0"),
          feeAsset: "USDT",
          isMaker: false,
          tsUtc: clock,
        };
      },
      queryOrder: async (p) => {
        queriedCids.push(p.clientOrderId);
        return null;
      },
      queryOpenOrders: async () => [],
      queryOpenAlgoOrders: async () => openAlgos,
      queryPositions: async () => [],
      queryBalances: async () => [],
    };

    const engine = makeEngine({ clock: () => clock, adapter });
    const risk = await engine.evaluateRisk({
      plan: makePlan(),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("100"),
    });
    if (risk.status !== "ALLOW" || !risk.approvedPlan) throw new Error("expected ALLOW");
    const opened = await engine.submitApprovedPlan(risk.approvedPlan);

    // Observe the FIRST saveInterventionIntent write to verify single-tx atomic stop binding
    const origSaveIntent = engine.ledger.saveInterventionIntent.bind(engine.ledger);
    let firstWriteHadBoundCid = false;
    let firstWriteSawOrderRow = false;
    let observedFirstPending = false;
    engine.ledger.saveInterventionIntent = (intent) => {
      if (intent.commandId === "cmd-n03-atomic" && intent.phase === "PENDING" && !observedFirstPending) {
        observedFirstPending = true;
        const cid = intent.action?.stopClientOrderId;
        firstWriteHadBoundCid = Boolean(cid);
        if (cid) {
          firstWriteSawOrderRow = engine.ledger
            .listOrders({ roundId: intent.roundId })
            .some((o) => o.clientOrderId === cid && o.status === "PENDING_SUBMIT");
        }
      }
      return origSaveIntent(intent);
    };

    clock += 1_000;
    await engine.intervene({
      commandId: "cmd-n03-atomic",
      subAccountId: "live-w7",
      roundId: opened.round.roundId,
      kind: "TIGHTEN_STOP",
      newStopLossPrice: assertDecimalStr("95"),
      basedOnLedgerSeq: engine.ledger.getCurrentSeq(),
      actorId: "human-1",
      tsUtc: clock,
    });
    engine.ledger.saveInterventionIntent = origSaveIntent;
    expect(firstWriteHadBoundCid).toBe(true);
    expect(firstWriteSawOrderRow).toBe(true);

    // Legacy unbound intent with a newer unrelated HARD_STOP row must NOT query/match the unrelated order
    const prevStopOrd = engine.ledger
      .listOrders({ roundId: opened.round.roundId })
      .find((o) => o.purpose === "HARD_STOP" && o.status === "OPEN")!;
    engine.ledger.saveOrder({
      ...prevStopOrd,
      orderId: "ord-later-unrelated",
      clientOrderId: "unrelated-later-sl",
      createdTs: clock + 500,
      updatedTs: clock + 500,
      status: "OPEN",
    });
    engine.ledger.saveInterventionIntent({
      commandId: "cmd-n03-legacy-unbound",
      subAccountId: "live-w7",
      roundId: opened.round.roundId,
      phase: "PENDING",
      kind: "TIGHTEN_STOP",
      previousRound: engine.ledger.getRound(opened.round.roundId)!,
      action: {
        kind: "TIGHTEN_STOP",
        stopUpdated: true,
        previousStopClientOrderId: prevStopOrd.clientOrderId,
        previousVenueStopOrderId: oldStopAlgoId,
      },
      tsUtc: clock + 100,
      updatedTs: clock + 100,
    });

    // Previous stop still OPEN -> restores previousRound & finalizes REJECTED (never matches unrelated-later-sl)
    openAlgos = [
      {
        clientOrderId: prevStopOrd.clientOrderId,
        algoOrderId: oldStopAlgoId,
        instrumentId: BTC_PERP.instrumentId,
        symbol: BTC_PERP.symbol,
        side: "SELL",
        type: "STOP_MARKET",
        isAlgo: true,
        status: "OPEN",
        qty: assertDecimalStr("3"),
        filledQty: assertDecimalStr("0"),
        stopPrice: assertDecimalStr("95"),
        reduceOnly: true,
        updatedTs: clock + 200,
      },
    ];
    queriedCids.length = 0;
    await engine.reconcileWithVenue("live-w7", "manual");
    expect(queriedCids).not.toContain("unrelated-later-sl");
    expect(engine.ledger.getInterventionIntent("cmd-n03-legacy-unbound")?.phase).toBe("REJECTED");
    expect(engine.ledger.getRound(opened.round.roundId)?.status).toBe("ACTIVE_PROTECTED");

    // Legacy unbound intent when previous stop is GONE -> ACTIVE_UNPROTECTED + LATCHED_STOP + REJECTED
    openAlgos = [];
    engine.ledger.saveInterventionIntent({
      commandId: "cmd-n03-legacy-missing-prev",
      subAccountId: "live-w7",
      roundId: opened.round.roundId,
      phase: "PENDING",
      kind: "TIGHTEN_STOP",
      previousRound: engine.ledger.getRound(opened.round.roundId)!,
      action: {
        kind: "TIGHTEN_STOP",
        stopUpdated: true,
        previousStopClientOrderId: prevStopOrd.clientOrderId,
        previousVenueStopOrderId: oldStopAlgoId,
      },
      tsUtc: clock + 300,
      updatedTs: clock + 300,
    });
    await engine.reconcileWithVenue("live-w7", "manual");
    expect(engine.ledger.getInterventionIntent("cmd-n03-legacy-missing-prev")?.phase).toBe("REJECTED");
    expect(engine.ledger.getRound(opened.round.roundId)?.status).toBe("ACTIVE_UNPROTECTED");
    expect(engine.mode).toBe("LATCHED_STOP");
  });

  it("H12: syncs stopLossPrice on reconciled OPEN, rejects wrong stopPrice/TAKE_PROFIT_MARKET, enforces ReconciliationEngine identity/qty/reduceOnly, and books direct FILLED/PARTIALLY_FILLED/invalid stop acks", async () => {
    let clock = 1_700_000_000_000;
    const anomalies: AnomalyReportInput[] = [];
    const queryMap = new Map<string, VenueOrderSnapshot | null>();
    let replaceBehavior:
      | "open"
      | "timeout"
      | "direct_filled"
      | "direct_partial"
      | "direct_filled_no_price" = "open";
    let algoCounter = 0;

    const adapter: ExecutionVenuePort = {
      venue: "binance",
      isLive: true,
      submitOrder: async (req) => ({
        clientOrderId: req.clientOrderId,
        exchangeOrderId: `ex-${req.clientOrderId}`,
        status: req.type === "MARKET" ? "FILLED" : "OPEN",
        filledQty: req.type === "MARKET" ? req.qty : assertDecimalStr("0"),
        ...(req.type === "MARKET" ? { avgFillPrice: assertDecimalStr("100") } : {}),
        fee: assertDecimalStr("0"),
        feeAsset: "USDT",
        isMaker: false,
        tsUtc: clock,
      }),
      cancelOrder: async (p) => ({ clientOrderId: p.clientOrderId, cancelled: true, tsUtc: clock }),
      replaceStopOrder: async (p): Promise<VenueOrderAck> => {
        algoCounter += 1;
        if (replaceBehavior === "timeout") {
          const err = new Error("timeout") as Error & { oldStopCancelled?: boolean; definiteReject?: boolean };
          err.oldStopCancelled = false;
          err.definiteReject = false;
          throw err;
        }
        if (replaceBehavior === "direct_filled") {
          return {
            clientOrderId: p.newClientOrderId,
            algoOrderId: `algo-dir-fill-${algoCounter}`,
            status: "FILLED",
            filledQty: p.qty,
            avgFillPrice: assertDecimalStr("95"),
            fee: assertDecimalStr("0"),
            feeAsset: "USDT",
            isMaker: false,
            tsUtc: clock,
          };
        }
        if (replaceBehavior === "direct_partial") {
          return {
            clientOrderId: p.newClientOrderId,
            algoOrderId: `algo-dir-part-${algoCounter}`,
            status: "PARTIALLY_FILLED",
            filledQty: assertDecimalStr("1"),
            avgFillPrice: assertDecimalStr("95"),
            fee: assertDecimalStr("0"),
            feeAsset: "USDT",
            isMaker: false,
            tsUtc: clock,
          };
        }
        if (replaceBehavior === "direct_filled_no_price") {
          return {
            clientOrderId: p.newClientOrderId,
            algoOrderId: `algo-dir-nopx-${algoCounter}`,
            status: "FILLED",
            filledQty: p.qty,
            fee: assertDecimalStr("0"),
            feeAsset: "USDT",
            isMaker: false,
            tsUtc: clock,
          };
        }
        return {
          clientOrderId: p.newClientOrderId,
          algoOrderId: `algo-${algoCounter}`,
          status: "OPEN",
          filledQty: assertDecimalStr("0"),
          fee: assertDecimalStr("0"),
          feeAsset: "USDT",
          isMaker: false,
          tsUtc: clock,
        };
      },
      queryOrder: async (p) => queryMap.get(p.clientOrderId) ?? null,
      queryOpenOrders: async () => [],
      queryOpenAlgoOrders: async () => [],
      queryPositions: async () => [],
      queryBalances: async () => [],
    };

    // Gap 1: tighten 90->95 timeout rolls back to 90; reconcile OPEN 95 updates round.stopLossPrice to 95
    const engine = makeEngine({ clock: () => clock, adapter, anomalies });
    const risk = await engine.evaluateRisk({
      plan: makePlan(),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("100"),
    });
    if (risk.status !== "ALLOW" || !risk.approvedPlan) throw new Error("expected ALLOW");
    const opened = await engine.submitApprovedPlan(risk.approvedPlan);
    expect(opened.round.stopLossPrice).toBe("90");

    replaceBehavior = "timeout";
    clock += 1_000;
    await engine.intervene({
      commandId: "cmd-h12-sync-px",
      subAccountId: "live-w7",
      roundId: opened.round.roundId,
      kind: "TIGHTEN_STOP",
      newStopLossPrice: assertDecimalStr("95"),
      basedOnLedgerSeq: engine.ledger.getCurrentSeq(),
      actorId: "human-1",
      tsUtc: clock,
    });
    expect(engine.ledger.getRound(opened.round.roundId)?.stopLossPrice).toBe("90");
    const cidSync = engine.ledger.getInterventionIntent("cmd-h12-sync-px")!.action!.stopClientOrderId!;
    // First return wrong stopPrice (90 instead of expected 95) -> must NOT apply!
    queryMap.set(cidSync, {
      clientOrderId: cidSync,
      algoOrderId: "algo-wrong-px",
      instrumentId: BTC_PERP.instrumentId,
      symbol: BTC_PERP.symbol,
      side: "SELL",
      type: "STOP_MARKET",
      isAlgo: true,
      status: "OPEN",
      qty: assertDecimalStr("3"),
      filledQty: assertDecimalStr("0"),
      stopPrice: assertDecimalStr("90"),
      reduceOnly: true,
      updatedTs: clock + 100,
    });
    await engine.reconcileWithVenue("live-w7", "manual");
    expect(engine.ledger.getInterventionIntent("cmd-h12-sync-px")?.phase).toBe("REJECTED");
    expect(engine.ledger.getRound(opened.round.roundId)?.status).toBe("ACTIVE_UNPROTECTED");

    // Re-open intent as UNKNOWN and return correct 95 -> applies AND syncs round.stopLossPrice to "95"
    const wrongRound = engine.ledger.getRound(opened.round.roundId)!;
    engine.ledger.saveRound({ ...wrongRound, status: "ACTIVE_PROTECTED" }, clock + 150);
    engine.ledger.saveInterventionIntent({
      ...engine.ledger.getInterventionIntent("cmd-h12-sync-px")!,
      phase: "UNKNOWN",
      updatedTs: clock + 150,
    });
    queryMap.set(cidSync, {
      clientOrderId: cidSync,
      algoOrderId: "algo-right-95",
      instrumentId: BTC_PERP.instrumentId,
      symbol: BTC_PERP.symbol,
      side: "SELL",
      type: "STOP_MARKET",
      isAlgo: true,
      status: "OPEN",
      qty: assertDecimalStr("3"),
      filledQty: assertDecimalStr("0"),
      stopPrice: assertDecimalStr("95"),
      reduceOnly: true,
      updatedTs: clock + 200,
    });
    await engine.reconcileWithVenue("live-w7", "manual");
    const synced = engine.ledger.getRound(opened.round.roundId)!;
    expect(synced.status).toBe("ACTIVE_PROTECTED");
    expect(synced.stopLossPrice).toBe("95");
    expect(synced.venueStopOrderId).toBe("algo-right-95");
    expect(engine.ledger.getInterventionIntent("cmd-h12-sync-px")?.phase).toBe("APPLIED");

    // Gap 2a: TAKE_PROFIT_MARKET returned for stop cid -> rejected, round unprotected
    engine.ledger.saveInterventionIntent({
      ...engine.ledger.getInterventionIntent("cmd-h12-sync-px")!,
      commandId: "cmd-h12-tp-not-stop",
      phase: "UNKNOWN",
      updatedTs: clock + 300,
    });
    queryMap.set(cidSync, {
      clientOrderId: cidSync,
      algoOrderId: "algo-tp-bad",
      instrumentId: BTC_PERP.instrumentId,
      symbol: BTC_PERP.symbol,
      side: "SELL",
      type: "TAKE_PROFIT_MARKET",
      isAlgo: true,
      status: "OPEN",
      qty: assertDecimalStr("3"),
      filledQty: assertDecimalStr("0"),
      stopPrice: assertDecimalStr("150"),
      reduceOnly: true,
      updatedTs: clock + 300,
    });
    await engine.reconcileWithVenue("live-w7", "manual");
    expect(engine.ledger.getInterventionIntent("cmd-h12-tp-not-stop")?.phase).toBe("REJECTED");
    expect(engine.ledger.getRound(opened.round.roundId)?.status).toBe("ACTIVE_UNPROTECTED");

    // Gap 2b: ReconciliationEngine checks identity, remaining qty, reduceOnly, status
    const sub = engine.ledger.getSubAccount("live-w7")!;
    const outbox = new ExecutionOutbox(engine.ledger);
    const reconciler = new ReconciliationEngine({
      ledger: engine.ledger,
      outbox,
      healthReporter: {
        reportAnomaly: () => {},
        resolveAnomaly: () => {},
        recordComponentCheck: () => {},
      },
      resolveInstrument: (id) => (id === BTC_PERP.instrumentId ? BTC_PERP : null),
      onModeEscalation: () => {},
      now: () => clock + 400,
    });
    const basePos = {
      instrumentId: BTC_PERP.instrumentId,
      symbol: BTC_PERP.symbol,
      direction: "long" as const,
      qty: assertDecimalStr("3"),
      entryAvgPrice: assertDecimalStr("100"),
      markPrice: assertDecimalStr("100"),
      unrealizedPnl: assertDecimalStr("0"),
      marginMode: "isolated" as const,
      leverage: 5,
      updatedTs: clock + 400,
    };
    const roundForRec = {
      ...engine.ledger.getRound(opened.round.roundId)!,
      status: "ACTIVE_PROTECTED" as const,
      venueStopOrderId: "algo-right-95",
    };
    engine.ledger.saveRound(roundForRec, clock + 400);

    const makeRecReport = async (algoOrders: readonly VenueOrderSnapshot[]) =>
      reconciler.reconcile({
        subAccount: sub,
        adapter: {
          venue: "binance",
          isLive: true,
          queryOrder: async () => null,
          queryOpenOrders: async () => [],
          queryOpenAlgoOrders: async () => algoOrders,
          queryPositions: async () => [basePos],
          queryBalances: async () => [],
        },
        trigger: "manual",
        currentMode: "ACTIVE",
      });

    const badIdentity = await makeRecReport([
      {
        clientOrderId: "unrelated-stop",
        algoOrderId: "unrelated-algo",
        instrumentId: BTC_PERP.instrumentId,
        symbol: BTC_PERP.symbol,
        side: "SELL",
        type: "STOP_MARKET",
        isAlgo: true,
        status: "OPEN",
        qty: assertDecimalStr("3"),
        filledQty: assertDecimalStr("0"),
        stopPrice: assertDecimalStr("95"),
        reduceOnly: true,
        updatedTs: clock + 400,
      },
    ]);
    expect(badIdentity.discrepancies.some((d) => d.kind === "MISSING_PROTECTIVE_STOP")).toBe(true);

    const badQty = await makeRecReport([
      {
        clientOrderId: cidSync,
        algoOrderId: "algo-right-95",
        instrumentId: BTC_PERP.instrumentId,
        symbol: BTC_PERP.symbol,
        side: "SELL",
        type: "STOP_MARKET",
        isAlgo: true,
        status: "OPEN",
        qty: assertDecimalStr("3"),
        filledQty: assertDecimalStr("1"),
        stopPrice: assertDecimalStr("95"),
        reduceOnly: true,
        updatedTs: clock + 400,
      },
    ]);
    expect(badQty.discrepancies.some((d) => d.kind === "MISSING_PROTECTIVE_STOP")).toBe(true);

    const badReduceOnly = await makeRecReport([
      {
        clientOrderId: cidSync,
        algoOrderId: "algo-right-95",
        instrumentId: BTC_PERP.instrumentId,
        symbol: BTC_PERP.symbol,
        side: "SELL",
        type: "STOP_MARKET",
        isAlgo: true,
        status: "OPEN",
        qty: assertDecimalStr("3"),
        filledQty: assertDecimalStr("0"),
        stopPrice: assertDecimalStr("95"),
        reduceOnly: false,
        updatedTs: clock + 400,
      },
    ]);
    expect(badReduceOnly.discrepancies.some((d) => d.kind === "MISSING_PROTECTIVE_STOP")).toBe(true);

    const validRec = await makeRecReport([
      {
        clientOrderId: cidSync,
        algoOrderId: "algo-right-95",
        instrumentId: BTC_PERP.instrumentId,
        symbol: BTC_PERP.symbol,
        side: "SELL",
        type: "STOP_MARKET",
        isAlgo: true,
        status: "OPEN",
        qty: assertDecimalStr("3"),
        filledQty: assertDecimalStr("0"),
        stopPrice: assertDecimalStr("95"),
        reduceOnly: true,
        updatedTs: clock + 400,
      },
    ]);
    expect(validRec.discrepancies.some((d) => d.kind === "MISSING_PROTECTIVE_STOP")).toBe(false);

    // Gap 3a: Direct FILLED 3 ack in replaceStopOrder books fill, closes round, clears venueStopOrderId
    replaceBehavior = "open";
    const engineDir = makeEngine({ clock: () => clock, adapter });
    const riskDir = await engineDir.evaluateRisk({
      plan: makePlan(),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("100"),
    });
    if (riskDir.status !== "ALLOW" || !riskDir.approvedPlan) throw new Error("expected ALLOW");
    const openedDir = await engineDir.submitApprovedPlan(riskDir.approvedPlan);
    replaceBehavior = "direct_filled";
    clock += 1_000;
    const dirRes = await engineDir.intervene({
      commandId: "cmd-h12-direct-filled",
      subAccountId: "live-w7",
      roundId: openedDir.round.roundId,
      kind: "TIGHTEN_STOP",
      newStopLossPrice: assertDecimalStr("95"),
      basedOnLedgerSeq: engineDir.ledger.getCurrentSeq(),
      actorId: "human-1",
      tsUtc: clock,
    });
    expect(dirRes.status).toBe("APPLIED");
    const closedDir = engineDir.ledger.getRound(openedDir.round.roundId)!;
    expect(closedDir.status).toBe("CLOSED");
    expect(closedDir.currentQty).toBe("0");
    expect(closedDir.venueStopOrderId).toBeUndefined();

    // Gap 3b: Direct PARTIALLY_FILLED 1 ack books 1, leaves 2 unprotected & latches LATCHED_STOP
    replaceBehavior = "open";
    const enginePart = makeEngine({ clock: () => clock, adapter });
    const riskPart = await enginePart.evaluateRisk({
      plan: makePlan(),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("100"),
    });
    if (riskPart.status !== "ALLOW" || !riskPart.approvedPlan) throw new Error("expected ALLOW");
    const openedPart = await enginePart.submitApprovedPlan(riskPart.approvedPlan);
    replaceBehavior = "direct_partial";
    clock += 1_000;
    await enginePart.intervene({
      commandId: "cmd-h12-direct-partial",
      subAccountId: "live-w7",
      roundId: openedPart.round.roundId,
      kind: "TIGHTEN_STOP",
      newStopLossPrice: assertDecimalStr("95"),
      basedOnLedgerSeq: enginePart.ledger.getCurrentSeq(),
      actorId: "human-1",
      tsUtc: clock,
    });
    const partRound = enginePart.ledger.getRound(openedPart.round.roundId)!;
    expect(partRound.currentQty).toBe("2");
    expect(partRound.status).toBe("ACTIVE_UNPROTECTED");
    expect(enginePart.mode).toBe("LATCHED_STOP");

    // Gap 3c: Direct FILLED without avgFillPrice -> UNKNOWN, anomaly, unprotected + LATCHED_STOP
    const anomaliesNoPx: AnomalyReportInput[] = [];
    replaceBehavior = "open";
    const engineNoPx = makeEngine({ clock: () => clock, adapter, anomalies: anomaliesNoPx });
    const riskNoPx = await engineNoPx.evaluateRisk({
      plan: makePlan(),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("100"),
    });
    if (riskNoPx.status !== "ALLOW" || !riskNoPx.approvedPlan) throw new Error("expected ALLOW");
    const openedNoPx = await engineNoPx.submitApprovedPlan(riskNoPx.approvedPlan);
    replaceBehavior = "direct_filled_no_price";
    clock += 1_000;
    await engineNoPx.intervene({
      commandId: "cmd-h12-direct-nopx",
      subAccountId: "live-w7",
      roundId: openedNoPx.round.roundId,
      kind: "TIGHTEN_STOP",
      newStopLossPrice: assertDecimalStr("95"),
      basedOnLedgerSeq: engineNoPx.ledger.getCurrentSeq(),
      actorId: "human-1",
      tsUtc: clock,
    });
    expect(engineNoPx.ledger.getRound(openedNoPx.round.roundId)?.status).toBe("ACTIVE_UNPROTECTED");
    expect(engineNoPx.mode).toBe("LATCHED_STOP");
    expect(anomaliesNoPx.some((a) => a.code === "INTERVENTION_FILL_DATA_INVALID")).toBe(true);
  });

  it("H11: OKX queryOrder rejects PARTIALLY_FILLED 3/3 and 0/3, rejects missing side and missing triggerPx on algo rows, and classifies tpTriggerPx-only as TAKE_PROFIT_MARKET", async () => {
    const responses = new Map<string, Record<string, unknown>[]>();
    const adapter = new OkxV5ExecutionAdapter({
      apiKey: "k",
      apiSecret: "s",
      passphrase: "p",
      now: () => 1_700_000_000_000,
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        const key = url.searchParams.get("clOrdId") ?? url.searchParams.get("algoClOrdId") ?? "";
        return new Response(JSON.stringify({ code: "0", data: responses.get(key) ?? [] }), {
          status: 200,
        });
      },
    });

    // PARTIALLY_FILLED 3/3 rejected (algo & regular)
    responses.set("pf-full-algo", [
      {
        instId: "BTC-USDT-SWAP",
        algoId: "a1",
        algoClOrdId: "pf-full-algo",
        side: "sell",
        slTriggerPx: "90",
        state: "partially_filled",
        sz: "3",
        actualSz: "3",
        actualPx: "100",
      },
    ]);
    await expect(
      adapter.queryOrder({ instrument: OKX_BTC_PERP, clientOrderId: "pf-full-algo", isAlgo: true }),
    ).rejects.toThrow(/inconsistent state=PARTIALLY_FILLED/);

    responses.set("pf-zero-reg", [
      {
        instId: "BTC-USDT-SWAP",
        ordId: "o1",
        clOrdId: "pf-zero-reg",
        state: "partially_filled",
        sz: "3",
        accFillSz: "0",
        avgPx: "100",
      },
    ]);
    await expect(
      adapter.queryOrder({ instrument: OKX_BTC_PERP, clientOrderId: "pf-zero-reg" }),
    ).rejects.toThrow(/inconsistent state=PARTIALLY_FILLED/);

    // Missing side rejected (never defaults to SELL)
    responses.set("algo-no-side", [
      {
        instId: "BTC-USDT-SWAP",
        algoId: "a2",
        algoClOrdId: "algo-no-side",
        tpTriggerPx: "150",
        state: "live",
        sz: "3",
      },
    ]);
    await expect(
      adapter.queryOrder({ instrument: OKX_BTC_PERP, clientOrderId: "algo-no-side", isAlgo: true }),
    ).rejects.toThrow(/missing or invalid side/);

    // Missing trigger price rejected
    responses.set("algo-no-trigger", [
      {
        instId: "BTC-USDT-SWAP",
        algoId: "a3",
        algoClOrdId: "algo-no-trigger",
        side: "sell",
        state: "live",
        sz: "3",
      },
    ]);
    await expect(
      adapter.queryOrder({ instrument: OKX_BTC_PERP, clientOrderId: "algo-no-trigger", isAlgo: true }),
    ).rejects.toThrow(/missing trigger price/);

    // tpTriggerPx-only with valid side classified as TAKE_PROFIT_MARKET
    responses.set("algo-tp-only", [
      {
        instId: "BTC-USDT-SWAP",
        algoId: "a4",
        algoClOrdId: "algo-tp-only",
        side: "SELL",
        tpTriggerPx: "150",
        state: "live",
        sz: "3",
        reduceOnly: "true",
      },
    ]);
    const tpSnap = await adapter.queryOrder({
      instrument: OKX_BTC_PERP,
      clientOrderId: "algo-tp-only",
      isAlgo: true,
    });
    expect(tpSnap?.type).toBe("TAKE_PROFIT_MARKET");
    expect(tpSnap?.stopPrice).toBe("150");
    expect(tpSnap?.side).toBe("SELL");
  });
});
