import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  NOOP_HEALTH_READER,
  assertDecimalStr,
  type AnomalyReportInput,
  type ExecutionOrder,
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
  type VenueOrderSnapshot,
} from "../src/index.js";
import { ExecutionOutbox } from "../src/execution/outbox.js";
import { ReconciliationEngine } from "../src/execution/reconciliation.js";

const tempDirs: string[] = [];
const engines: ExecutionEngine[] = [];

function makeTempDir(prefix = "talaria-w8-"): string {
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
  contractSize: assertDecimalStr("1"),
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
    subAccountId: overrides.subAccountId ?? "live-w8",
    instrumentId: overrides.instrumentId ?? BTC_PERP.instrumentId,
    direction: overrides.direction ?? "long",
    entryType: overrides.entryType ?? "MARKET",
    entryPrice: overrides.entryPrice ?? assertDecimalStr("100"),
    stopLossPrice: overrides.stopLossPrice ?? assertDecimalStr("90"),
    takeProfitTargets: overrides.takeProfitTargets ?? [
      { price: assertDecimalStr("200"), ratioPct: assertDecimalStr("100") },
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
  const subAccountId = params.subAccountId ?? "live-w8";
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

describe("Wave 8 Round 5 remediation regressions", () => {
  it("N05: persists trailed stopLossPrice and trailingAnchorPrice across OPEN replacements for both long and short", async () => {
    for (const direction of ["long", "short"] as const) {
      let clock = 1_700_000_000_000;
      const replacedStopPrices: string[] = [];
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
          algoSeq += 1;
          replacedStopPrices.push(p.stopPrice);
          return {
            clientOrderId: p.newClientOrderId,
            algoOrderId: `algo-n05-${algoSeq}`,
            status: "OPEN",
            filledQty: assertDecimalStr("0"),
            fee: assertDecimalStr("0"),
            feeAsset: "USDT",
            isMaker: false,
            tsUtc: clock,
          };
        },
        queryOrder: async () => null,
        queryOpenOrders: async () => [],
        queryOpenAlgoOrders: async () => [],
        queryPositions: async () => [],
        queryBalances: async () => [],
      };
      const engine = makeEngine({ clock: () => clock, adapter });
      const risk = await engine.evaluateRisk({
        plan: makePlan({
          direction,
          stopLossPrice: assertDecimalStr(direction === "long" ? "90" : "110"),
          takeProfitTargets: [
            {
              price: assertDecimalStr(direction === "long" ? "200" : "10"),
              ratioPct: assertDecimalStr("100"),
            },
          ],
          trailingStop: {
            enabled: true,
            activationR: assertDecimalStr("1"),
            callbackPct: assertDecimalStr("10"),
          },
        }),
        principal: "HUMAN",
        marketPrice: assertDecimalStr("100"),
      });
      if (risk.status !== "ALLOW" || !risk.approvedPlan) throw new Error("expected ALLOW");
      const opened = await engine.submitApprovedPlan(risk.approvedPlan);
      replacedStopPrices.length = 0;

      // Bar 1: tighten stop (long: high=120 -> sl=108, anchor=120; short: low=80 -> sl=88, anchor=80)
      clock += 60_000;
      await engine.processMarketBar(
        {
          instrumentId: BTC_PERP.instrumentId,
          timeframe: "1m",
          tsEvent: clock - 60_000,
          tsAvailable: clock,
          open: assertDecimalStr("100"),
          high: assertDecimalStr(direction === "long" ? "120" : "100"),
          low: assertDecimalStr(direction === "long" ? "111" : "80"),
          close: assertDecimalStr(direction === "long" ? "116" : "84"),
          volume: assertDecimalStr("10"),
          isClosed: true,
        },
        clock,
      );

      const afterBar1 = engine.ledger.getRound(opened.round.roundId)!;
      expect(replacedStopPrices).toEqual([direction === "long" ? "108" : "88"]);
      expect(afterBar1.stopLossPrice).toBe(direction === "long" ? "108" : "88");
      expect(afterBar1.trailingAnchorPrice).toBe(direction === "long" ? "120" : "80");

      // Bar 2: pullback must NOT loosen stop (103.5 for long / 96.8 for short)
      clock += 60_000;
      await engine.processMarketBar(
        {
          instrumentId: BTC_PERP.instrumentId,
          timeframe: "1m",
          tsEvent: clock - 60_000,
          tsAvailable: clock,
          open: assertDecimalStr(direction === "long" ? "115" : "85"),
          high: assertDecimalStr(direction === "long" ? "115" : "88"),
          low: assertDecimalStr(direction === "long" ? "112" : "85"),
          close: assertDecimalStr(direction === "long" ? "113" : "87"),
          volume: assertDecimalStr("10"),
          isClosed: true,
        },
        clock,
      );

      const afterBar2 = engine.ledger.getRound(opened.round.roundId)!;
      expect(replacedStopPrices).toHaveLength(1);
      expect(afterBar2.stopLossPrice).toBe(direction === "long" ? "108" : "88");
      expect(afterBar2.trailingAnchorPrice).toBe(direction === "long" ? "120" : "80");
    }
  });

  it("H10: reconciles bound entry fills on CANCEL_ENTRY and CLOSE_ALL even when >200 newer stop rows exist or local row is missing", async () => {
    for (const kind of ["CANCEL_ENTRY", "CLOSE_ALL"] as const) {
      let clock = 1_700_000_000_000;
      let entryQueryCount = 0;
      let entryStatusOnVenue: "OPEN" | "CANCELLED" = "OPEN";
      let entryFilledOnVenue = "0";
      const queryMap = new Map<string, VenueOrderSnapshot | null>();
      const openAlgos: VenueOrderSnapshot[] = [];

      const adapter: ExecutionVenuePort = {
        venue: "binance",
        isLive: true,
        submitOrder: async (req) => ({
          clientOrderId: req.clientOrderId,
          exchangeOrderId: `ex-${req.clientOrderId}`,
          status: req.purpose === "ENTRY" ? "PARTIALLY_FILLED" : "OPEN",
          filledQty: req.purpose === "ENTRY" ? assertDecimalStr("1") : assertDecimalStr("0"),
          ...(req.purpose === "ENTRY" ? { avgFillPrice: assertDecimalStr("100") } : {}),
          fee: assertDecimalStr("0"),
          feeAsset: "USDT",
          isMaker: false,
          tsUtc: clock,
        }),
        cancelOrder: async () => {
          const err = new Error("timeout") as Error & { definiteReject?: boolean };
          err.definiteReject = false;
          throw err;
        },
        replaceStopOrder: async (p) => ({
          clientOrderId: p.newClientOrderId,
          algoOrderId: "algo-cov-1",
          status: "OPEN",
          filledQty: assertDecimalStr("0"),
          fee: assertDecimalStr("0"),
          feeAsset: "USDT",
          isMaker: false,
          tsUtc: clock,
        }),
        queryOrder: async (p) => {
          if (p.clientOrderId.startsWith("tal")) {
            entryQueryCount += 1;
            return {
              clientOrderId: p.clientOrderId,
              exchangeOrderId: `ex-${p.clientOrderId}`,
              instrumentId: BTC_PERP.instrumentId,
              symbol: BTC_PERP.symbol,
              side: "BUY",
              type: "LIMIT",
              isAlgo: false,
              status: entryStatusOnVenue,
              qty: assertDecimalStr("10"),
              filledQty: assertDecimalStr(entryFilledOnVenue),
              avgFillPrice: assertDecimalStr("100"),
              reduceOnly: false,
              updatedTs: clock,
            };
          }
          return queryMap.get(p.clientOrderId) ?? null;
        },
        queryOpenOrders: async () => [],
        queryOpenAlgoOrders: async () => openAlgos,
        queryPositions: async () => [],
        queryBalances: async () => [],
      };

      const engine = makeEngine({ clock: () => clock, adapter });
      const risk = await engine.evaluateRisk({
        plan: makePlan({
          entryType: "LIMIT",
          entryPrice: assertDecimalStr("100"),
          fixedQty: assertDecimalStr("10"),
          stopLossPrice: assertDecimalStr("90"),
          takeProfitTargets: [{ price: assertDecimalStr("130"), ratioPct: assertDecimalStr("100") }],
        }),
        principal: "HUMAN",
        marketPrice: assertDecimalStr("100"),
      });
      if (risk.status !== "ALLOW" || !risk.approvedPlan) throw new Error("expected ALLOW");
      const opened = await engine.submitApprovedPlan(risk.approvedPlan);
      expect(opened.round.currentQty).toBe("1");
      expect(opened.round.status).toBe("PARTIALLY_FILLED_PROTECTED");
      const entryOrd = engine.ledger
        .listOrders({ roundId: opened.round.roundId })
        .find((o) => o.purpose === "ENTRY")!;

      const oldStop = engine.ledger
        .listOrders({ roundId: opened.round.roundId, activeOnly: true })
        .find((o) => o.purpose === "HARD_STOP")!;
      openAlgos.push({
        clientOrderId: oldStop.clientOrderId,
        algoOrderId: oldStop.algoOrderId ?? "algo-cov-1",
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
        updatedTs: clock + 100,
      });

      // Push 199 newer cancelled stops + 1 newer active stop to evict entryOrd from default 200-row page
      for (let i = 0; i < 200; i += 1) {
        const stopOrder: ExecutionOrder = {
          orderId: `ord-noise-${i}`,
          clientOrderId: `slnoise${i}`,
          subAccountId: "live-w8",
          roundId: opened.round.roundId,
          instrumentId: BTC_PERP.instrumentId,
          side: "SELL",
          type: "STOP_MARKET",
          purpose: "HARD_STOP",
          status: i === 199 ? "OPEN" : "CANCELLED",
          stopPrice: assertDecimalStr("90"),
          requestedQty: assertDecimalStr("1"),
          filledQty: assertDecimalStr("0"),
          fee: assertDecimalStr("0"),
          feeAsset: "USDT",
          reduceOnly: true,
          postOnly: false,
          createdTs: clock + 200 + i,
          updatedTs: clock + 200 + i,
        };
        engine.ledger.saveOrder(stopOrder);
      }

      // Confirm entry order is NOT in the default 200-row page
      expect(
        engine.ledger
          .listOrders({ roundId: opened.round.roundId })
          .some((o) => o.clientOrderId === entryOrd.clientOrderId),
      ).toBe(false);

      // Save an UNKNOWN intervention intent bound to the evicted entry order
      clock += 1_000;
      entryStatusOnVenue = "CANCELLED";
      entryFilledOnVenue = "3";
      const prevRound = engine.ledger.getRound(opened.round.roundId)!;
      engine.ledger.saveInterventionIntent({
        commandId: `cmd-h10-${kind}`,
        subAccountId: "live-w8",
        roundId: opened.round.roundId,
        kind,
        phase: "UNKNOWN",
        previousRound: prevRound,
        action: {
          kind,
          cancelPendingEntryOrders: true,
          cancelClientOrderIds: [entryOrd.clientOrderId],
        },
        tsUtc: clock,
        updatedTs: clock,
      });

      await engine.reconcileWithVenue("live-w8", "manual");
      expect(entryQueryCount).toBeGreaterThanOrEqual(1);
      const afterRound = engine.ledger.getRound(opened.round.roundId)!;
      expect(afterRound.currentQty).toBe("3");
      expect(afterRound.status).toBe("ACTIVE_UNPROTECTED");
      expect(engine.mode).toBe("LATCHED_STOP");
      const pendTx = engine.ledger.getTransfer(`pend-${risk.approvedPlan.planId}`);
      expect(pendTx?.status).toBe("void");
    }

    // Missing local order row: bound cancelClientOrderId absent locally is reconstructed, queried on venue, and reconciled
    {
      let clock = 1_700_000_000_000;
      const queriedCids: string[] = [];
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
        replaceStopOrder: async (p) => ({
          clientOrderId: p.newClientOrderId,
          algoOrderId: "algo-missing-row-1",
          status: "OPEN",
          filledQty: assertDecimalStr("0"),
          fee: assertDecimalStr("0"),
          feeAsset: "USDT",
          isMaker: false,
          tsUtc: clock,
        }),
        queryOrder: async (p) => {
          queriedCids.push(p.clientOrderId);
          if (p.clientOrderId === "missing-bound-entry-1") {
            return {
              clientOrderId: "missing-bound-entry-1",
              exchangeOrderId: "ex-missing-1",
              instrumentId: BTC_PERP.instrumentId,
              symbol: BTC_PERP.symbol,
              side: "BUY",
              type: "LIMIT",
              isAlgo: false,
              status: "CANCELLED",
              qty: assertDecimalStr("5"),
              filledQty: assertDecimalStr("2"),
              avgFillPrice: assertDecimalStr("100"),
              reduceOnly: false,
              updatedTs: clock,
            };
          }
          return null;
        },
        queryOpenOrders: async () => [],
        queryOpenAlgoOrders: async () => [],
        queryPositions: async () => [],
        queryBalances: async () => [],
      };
      const engine = makeEngine({ clock: () => clock, adapter });
      const risk = await engine.evaluateRisk({
        plan: makePlan({ fixedQty: assertDecimalStr("1") }),
        principal: "HUMAN",
        marketPrice: assertDecimalStr("100"),
      });
      if (risk.status !== "ALLOW" || !risk.approvedPlan) throw new Error("expected ALLOW");
      const opened = await engine.submitApprovedPlan(risk.approvedPlan);
      const prevRound = engine.ledger.getRound(opened.round.roundId)!;
      clock += 1_000;
      engine.ledger.saveInterventionIntent({
        commandId: "cmd-h10-missing-row",
        subAccountId: "live-w8",
        roundId: opened.round.roundId,
        kind: "CANCEL_ENTRY",
        phase: "UNKNOWN",
        previousRound: prevRound,
        action: {
          kind: "CANCEL_ENTRY",
          cancelPendingEntryOrders: true,
          cancelClientOrderIds: ["missing-bound-entry-1"],
        },
        tsUtc: clock,
        updatedTs: clock,
      });
      await engine.reconcileWithVenue("live-w8", "manual");
      expect(queriedCids).toContain("missing-bound-entry-1");
      const reconstructed = engine.ledger.getOrderByClientOrderId("missing-bound-entry-1");
      expect(reconstructed?.status).toBe("CANCELLED");
      expect(reconstructed?.filledQty).toBe("2");
      expect(engine.ledger.getRound(opened.round.roundId)?.currentQty).toBe("3");
    }
  });

  it("H12: rejects fallback old stop with wrong trigger price and enforces exact stopPrice and identity in ReconciliationEngine", async () => {
    let clock = 1_700_000_000_000;
    const anomalies: AnomalyReportInput[] = [];
    const queryMap = new Map<string, VenueOrderSnapshot | null>();
    let openAlgos: VenueOrderSnapshot[] = [];
    let replaceMode: "open" | "timeout" = "open";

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
          const err = new Error("timeout") as Error & { definiteReject?: boolean; oldStopCancelled?: boolean };
          err.definiteReject = false;
          err.oldStopCancelled = false;
          throw err;
        }
        return {
          clientOrderId: p.newClientOrderId,
          algoOrderId: "algo-old-90",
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
      queryOpenAlgoOrders: async () => openAlgos,
      queryPositions: async () => [],
      queryBalances: async () => [],
    };

    const engine = makeEngine({ clock: () => clock, adapter, anomalies });
    const risk = await engine.evaluateRisk({
      plan: makePlan(),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("100"),
    });
    if (risk.status !== "ALLOW" || !risk.approvedPlan) throw new Error("expected ALLOW");
    const opened = await engine.submitApprovedPlan(risk.approvedPlan);
    const oldStop = engine.ledger
      .listOrders({ roundId: opened.round.roundId, activeOnly: true })
      .find((o) => o.purpose === "HARD_STOP")!;

    // Trigger ambiguous tighten 90 -> 95
    replaceMode = "timeout";
    clock += 1_000;
    const receipt = await engine.intervene({
      commandId: "cmd-h12-bad-old-px",
      subAccountId: "live-w8",
      roundId: opened.round.roundId,
      kind: "TIGHTEN_STOP",
      newStopLossPrice: assertDecimalStr("95"),
      basedOnLedgerSeq: engine.ledger.getCurrentSeq(),
      actorId: "human-1",
      tsUtc: clock,
    });
    expect(receipt.status).toBe("REJECTED");

    // New stop absent (null); old stop ID exists on venue but trigger price drifted to 10!
    openAlgos = [
      {
        clientOrderId: oldStop.clientOrderId,
        algoOrderId: "algo-old-90",
        instrumentId: BTC_PERP.instrumentId,
        symbol: BTC_PERP.symbol,
        side: "SELL",
        type: "STOP_MARKET",
        isAlgo: true,
        status: "OPEN",
        qty: assertDecimalStr("3"),
        filledQty: assertDecimalStr("0"),
        stopPrice: assertDecimalStr("10"),
        reduceOnly: true,
        updatedTs: clock + 100,
      },
    ];
    await engine.reconcileWithVenue("live-w8", "manual");

    const afterRec = engine.ledger.getRound(opened.round.roundId)!;
    expect(afterRec.status).toBe("ACTIVE_UNPROTECTED");
    expect(afterRec.venueStopOrderId).toBeUndefined();
    expect(engine.mode).toBe("LATCHED_STOP");
    expect(engine.ledger.getInterventionIntent("cmd-h12-bad-old-px")?.phase).toBe("REJECTED");
    expect(anomalies.some((a) => a.message.includes("expected stopPrice=90, actual=10"))).toBe(true);

    // ReconciliationEngine direct check: wrong stopPrice & historical cancelled stop cid both fail
    const sub = engine.ledger.getSubAccount("live-w8")!;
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
      now: () => clock + 500,
    });
    const roundForRec = {
      ...afterRec,
      status: "ACTIVE_PROTECTED" as const,
      stopLossPrice: assertDecimalStr("90"),
      venueStopOrderId: "algo-old-90",
    };
    engine.ledger.saveRound(roundForRec, clock + 500);
    const cancelledHistStop: ExecutionOrder = {
      ...oldStop,
      orderId: "ord-hist-cancelled",
      clientOrderId: "sl-hist-cancelled",
      algoOrderId: "algo-hist-cancelled",
      status: "CANCELLED",
      updatedTs: clock,
    };
    engine.ledger.saveOrder(cancelledHistStop);

    const pos = {
      instrumentId: BTC_PERP.instrumentId,
      symbol: BTC_PERP.symbol,
      direction: "long" as const,
      qty: assertDecimalStr("3"),
      entryAvgPrice: assertDecimalStr("100"),
      markPrice: assertDecimalStr("100"),
      unrealizedPnl: assertDecimalStr("0"),
      marginMode: "isolated" as const,
      leverage: 5,
      updatedTs: clock + 500,
    };

    const wrongPriceReport = await reconciler.reconcile({
      subAccount: sub,
      adapter: {
        venue: "binance",
        isLive: true,
        queryOrder: async () => null,
        queryOpenOrders: async () => [],
        queryOpenAlgoOrders: async () => openAlgos,
        queryPositions: async () => [pos],
        queryBalances: async () => [],
      },
      trigger: "manual",
      currentMode: "ACTIVE",
    });
    expect(wrongPriceReport.recommendedMode).toBe("LATCHED_STOP");
    expect(
      wrongPriceReport.discrepancies.some(
        (d) =>
          d.kind === "MISSING_PROTECTIVE_STOP" &&
          d.message.includes("expected stopPrice=90, actual=10"),
      ),
    ).toBe(true);

    const histStopReport = await reconciler.reconcile({
      subAccount: sub,
      adapter: {
        venue: "binance",
        isLive: true,
        queryOrder: async () => null,
        queryOpenOrders: async () => [],
        queryOpenAlgoOrders: async () => [
          {
            clientOrderId: "sl-hist-cancelled",
            algoOrderId: "algo-hist-cancelled",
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
            updatedTs: clock + 500,
          },
        ],
        queryPositions: async () => [pos],
        queryBalances: async () => [],
      },
      trigger: "manual",
      currentMode: "ACTIVE",
    });
    expect(histStopReport.discrepancies.some((d) => d.kind === "MISSING_PROTECTIVE_STOP")).toBe(true);
  });

  it("N03: rejects confirmed-absent bound stop order and selects confirmed old stop on next replacement; keeps pending on transient query error", async () => {
    for (const initialStatus of ["PENDING_SUBMIT", "UNKNOWN"] as const) {
      let clock = 1_700_000_000_000;
      let throwOnQuery = false;
      let replaceMode: "open" | "timeout" = "open";
      const seenOldCids: (string | undefined)[] = [];
      let openAlgos: VenueOrderSnapshot[] = [];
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
          seenOldCids.push(p.oldClientOrderId);
          if (replaceMode === "timeout") {
            const err = new Error("timeout") as Error & { definiteReject?: boolean; oldStopCancelled?: boolean };
            err.definiteReject = false;
            err.oldStopCancelled = false;
            throw err;
          }
          algoSeq += 1;
          return {
            clientOrderId: p.newClientOrderId,
            algoOrderId: `algo-n03-${algoSeq}`,
            status: "OPEN",
            filledQty: assertDecimalStr("0"),
            fee: assertDecimalStr("0"),
            feeAsset: "USDT",
            isMaker: false,
            tsUtc: clock,
          };
        },
        queryOrder: async () => {
          if (throwOnQuery) {
            throw new Error("ETIMEDOUT");
          }
          return null;
        },
        queryOpenOrders: async () => [],
        queryOpenAlgoOrders: async () => openAlgos,
        queryPositions: async () => [
          {
            instrumentId: BTC_PERP.instrumentId,
            symbol: BTC_PERP.symbol,
            direction: "long",
            qty: assertDecimalStr("3"),
            entryAvgPrice: assertDecimalStr("100"),
            markPrice: assertDecimalStr("100"),
            unrealizedPnl: assertDecimalStr("0"),
            marginMode: "isolated",
            leverage: 5,
            updatedTs: clock,
          },
        ],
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
      const oldStop = engine.ledger
        .listOrders({ roundId: opened.round.roundId, activeOnly: true })
        .find((o) => o.purpose === "HARD_STOP")!;
      openAlgos = [
        {
          clientOrderId: oldStop.clientOrderId,
          algoOrderId: oldStop.algoOrderId ?? "algo-n03-1",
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
          updatedTs: clock,
        },
      ];

      replaceMode = "timeout";
      clock += 1_000;
      await engine.intervene({
        commandId: `cmd-n03-${initialStatus}`,
        subAccountId: "live-w8",
        roundId: opened.round.roundId,
        kind: "TIGHTEN_STOP",
        newStopLossPrice: assertDecimalStr("95"),
        basedOnLedgerSeq: engine.ledger.getCurrentSeq(),
        actorId: "human-1",
        tsUtc: clock,
      });

      const boundCid = engine.ledger.getInterventionIntent(`cmd-n03-${initialStatus}`)!.action!
        .stopClientOrderId!;
      const boundOrd = engine.ledger.getOrderByClientOrderId(boundCid)!;
      engine.ledger.saveOrder({ ...boundOrd, status: initialStatus, updatedTs: clock + 50 });

      // Transient query error must keep order & intent unresolved
      throwOnQuery = true;
      await engine.reconcileWithVenue("live-w8", "manual");
      expect(engine.ledger.getOrderByClientOrderId(boundCid)?.status).toBe(initialStatus);
      expect(engine.ledger.getInterventionIntent(`cmd-n03-${initialStatus}`)?.phase).toBe("UNKNOWN");

      // Confirmed absent (null) marks bound stop REJECTED, voids outbox, restores old stop
      throwOnQuery = false;
      clock += 1_000;
      await engine.reconcileWithVenue("live-w8", "manual");
      expect(engine.ledger.getOrderByClientOrderId(boundCid)?.status).toBe("REJECTED");
      expect(engine.ledger.getOutboxRecord(boundCid)?.status).toBe("VOIDED");
      expect(engine.ledger.getInterventionIntent(`cmd-n03-${initialStatus}`)?.phase).toBe("REJECTED");

      // Subsequent replacement selects confirmed oldStop.clientOrderId, NOT absent boundCid
      seenOldCids.length = 0;
      replaceMode = "open";
      clock += 1_000;
      await engine.intervene({
        commandId: `cmd-n03-next-${initialStatus}`,
        subAccountId: "live-w8",
        roundId: opened.round.roundId,
        kind: "TIGHTEN_STOP",
        newStopLossPrice: assertDecimalStr("96"),
        basedOnLedgerSeq: engine.ledger.getCurrentSeq(),
        actorId: "human-1",
        tsUtc: clock,
      });
      expect(seenOldCids).toEqual([oldStop.clientOrderId]);
    }
  });

  it("H11: OKX queryOpenAlgoOrders throws on the same 4 malformed rows rejected by queryOrder", async () => {
    const malformedRows: ReadonlyArray<Record<string, unknown>> = [
      {
        instId: "BTC-USDT-SWAP",
        algoId: "a-1",
        algoClOrdId: "cl-1",
        side: "sell",
        ordType: "conditional",
        triggerPx: "90",
        reduceOnly: "true",
        state: "live",
        sz: "3",
        actualSz: "3",
        actualPx: "90",
      },
      {
        instId: "BTC-USDT-SWAP",
        algoId: "a-2",
        algoClOrdId: "cl-2",
        side: "sell",
        ordType: "conditional",
        triggerPx: "90",
        reduceOnly: "true",
        state: "partially_filled",
        sz: "3",
        actualSz: "3",
        actualPx: "90",
      },
      {
        instId: "BTC-USDT-SWAP",
        algoId: "a-3",
        algoClOrdId: "cl-3",
        side: "sell",
        ordType: "conditional",
        triggerPx: "90",
        reduceOnly: "true",
        state: "filled",
        sz: "10",
        actualSz: "3",
        actualPx: "90",
      },
      {
        instId: "BTC-USDT-SWAP",
        algoId: "a-4",
        algoClOrdId: "cl-4",
        side: "sell",
        ordType: "conditional",
        triggerPx: "90",
        reduceOnly: "true",
        sz: "3",
      },
    ];

    for (const row of malformedRows) {
      const adapter = new OkxV5ExecutionAdapter({
        apiKey: "k",
        apiSecret: "s",
        passphrase: "p",
        now: () => 1_700_000_000_000,
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          if (url.pathname.includes("orders-algo-pending")) {
            const ordType = url.searchParams.get("ordType");
            return new Response(
              JSON.stringify({ code: "0", data: ordType === "conditional" ? [row] : [] }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ code: "0", data: [row] }), { status: 200 });
        },
      });

      await expect(
        adapter.queryOrder({
          instrument: OKX_BTC_PERP,
          clientOrderId: String(row.algoClOrdId),
          algoOrderId: String(row.algoId),
          isAlgo: true,
        }),
      ).rejects.toThrow();

      await expect(adapter.queryOpenAlgoOrders(OKX_BTC_PERP)).rejects.toThrow();
    }
  });
});
