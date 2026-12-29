import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  NOOP_HEALTH_READER,
  assertDecimalStr,
  type AnomalyReportInput,
  type BarRecord,
  type ChartOverlay,
  type DataFoundationPort,
  type DerivativeRecord,
  type EvidenceSnapshot,
  type FreezeEvidenceSnapshotOptions,
  type Instrument,
  type InstrumentCatalog,
  type PitQueryOptions,
  type PointInTimeView,
  type SnapshotReason,
  type Timeframe,
  type TradePlanPayload,
} from "@talaria/types";
import { classicSpecs } from "@talaria/classic-indicators";
import {
  CoreEventStreamImpl,
  CoreStateStore,
  CrossSourceMutationError,
  DeterministicCore,
  ExecutionEngine,
  ExecutionOutbox,
  OkxV5ExecutionAdapter,
  PluginRegistry,
  TwoPhaseLedger,
  createClassicIndicatorPlugin,
  createDefaultSubAccountConfig,
  type ExecutionVenuePort,
} from "../src/index.js";

const tempDirs: string[] = [];
const engines: ExecutionEngine[] = [];
const cores: DeterministicCore[] = [];

function makeTempDir(prefix = "talaria-w5b-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cores.length > 0) cores.pop()?.close();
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

const BTC_SPOT: Instrument = {
  instrumentId: "BINANCE:BTC-USDT-SPOT",
  venue: "binance",
  symbol: "BTC/USDT",
  baseAsset: "BTC",
  quoteAsset: "USDT",
  contractType: "spot",
  priceTick: assertDecimalStr("0.1"),
  qtyStep: assertDecimalStr("0.001"),
  priceScale: 1,
  qtyScale: 3,
  active: true,
};

const SOLO_PERP: Instrument = {
  instrumentId: "BINANCE:SOLO-USDT-PERP",
  venue: "binance",
  symbol: "SOLO/USDT:USDT",
  baseAsset: "SOLO",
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

function makeCatalog(list: readonly Instrument[] = [BTC_PERP, BTC_SPOT, SOLO_PERP]): InstrumentCatalog {
  const byId = new Map(list.map((inst) => [inst.instrumentId, inst]));
  return {
    get: (id) => byId.get(id) ?? null,
    findBySymbol: (venue, symbol) =>
      list.find((inst) => inst.venue === venue && inst.symbol === symbol) ?? null,
    list: () => list,
  };
}

function makeBar(
  instrumentId: string,
  timeframe: Timeframe,
  tsEvent: number,
  open: string,
  high: string,
  low: string,
  close: string,
  extra: Partial<BarRecord> = {},
): BarRecord {
  return {
    instrumentId,
    timeframe,
    tsEvent,
    tsAvailable: extra.tsAvailable ?? tsEvent + 60_000,
    revision: extra.revision ?? 0,
    open: assertDecimalStr(open),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: extra.volume ?? assertDecimalStr("10"),
    quoteVolume: extra.quoteVolume ?? assertDecimalStr("1000"),
    takerBuyVolume: extra.takerBuyVolume ?? assertDecimalStr("5"),
    takerBuyQuoteVolume: extra.takerBuyQuoteVolume ?? assertDecimalStr("500"),
    isClosed: extra.isClosed ?? true,
    ...(extra.sourceTsAvailable !== undefined ? { sourceTsAvailable: extra.sourceTsAvailable } : {}),
  };
}

function makePlan(overrides: Partial<TradePlanPayload> = {}): TradePlanPayload {
  return {
    subAccountId: overrides.subAccountId ?? "paper-default",
    instrumentId: overrides.instrumentId ?? BTC_PERP.instrumentId,
    direction: overrides.direction ?? "long",
    entryType: overrides.entryType ?? "MARKET",
    entryPrice: overrides.entryPrice ?? assertDecimalStr("50000"),
    stopLossPrice: overrides.stopLossPrice ?? assertDecimalStr("49000"),
    takeProfitTargets: overrides.takeProfitTargets ?? [
      { price: assertDecimalStr("52000"), ratioPct: assertDecimalStr("100") },
    ],
    sizingMode: overrides.sizingMode ?? "fixed_qty",
    fixedQty: overrides.fixedQty ?? assertDecimalStr("0.1"),
    marginMode: overrides.marginMode ?? "isolated",
    leverage: overrides.leverage ?? 5,
    validUntilTs: overrides.validUntilTs ?? 1_700_000_600_000,
    ...overrides,
  };
}

describe("Wave 5B remediation regressions", () => {
  it("H08: stores tsEvent on mark_price quotes and ignores late historical backfill bars/marks", async () => {
    const engine = new ExecutionEngine({
      eventStream: new CoreEventStreamImpl(),
      instrumentCatalog: makeCatalog(),
      initialMode: "ACTIVE",
      now: () => 7_200_001,
      healthReader: NOOP_HEALTH_READER,
      defaultSubAccount: createDefaultSubAccountConfig("paper-h08", 1_000),
    });
    engines.push(engine);

    await engine.processDerivativeRecord({
      instrumentId: BTC_PERP.instrumentId,
      kind: "mark_price",
      value: assertDecimalStr("50100"),
      tsEvent: 120_000,
      tsAvailable: 120_500,
      revision: 0,
    });
    // Late historical backfill mark: older tsEvent (60_000) but much newer tsAvailable (7_200_000)
    await engine.processDerivativeRecord({
      instrumentId: BTC_PERP.instrumentId,
      kind: "mark_price",
      value: assertDecimalStr("40000"),
      tsEvent: 60_000,
      tsAvailable: 7_200_000,
      revision: 1,
    });

    const markQuote = engine.getLatestIndependentQuote(BTC_PERP.instrumentId);
    expect(markQuote).toEqual({
      instrumentId: BTC_PERP.instrumentId,
      price: "50100",
      source: "mark_price",
      tsAvailable: 120_500,
      tsEvent: 120_000,
    });

    // Bar monotonicity compares barCloseTs(tsEvent, timeframe), NOT tsAvailable
    await engine.processMarketBar(
      makeBar(BTC_PERP.instrumentId, "5m", 300_000, "50000", "50200", "49900", "50150", {
        tsAvailable: 600_100,
      }),
      600_100,
    );
    // Late backfill 1m bar closing at 120_000 (< 600_000) with newer tsAvailable (7_200_000)
    await engine.processMarketBar(
      makeBar(BTC_PERP.instrumentId, "1m", 60_000, "40000", "40100", "39900", "40050", {
        tsAvailable: 7_200_000,
      }),
      7_200_000,
    );
    // Mark is older than 60s vs bar tsAvailable 600_100 -> bar_close wins, and must be the 5m bar (50150), NOT 40050!
    expect(engine.getLatestIndependentQuote(BTC_PERP.instrumentId)).toEqual({
      instrumentId: BTC_PERP.instrumentId,
      price: "50150",
      source: "bar_close",
      tsAvailable: 600_100,
      tsEvent: 300_000,
      timeframe: "5m",
    });
  });

  it("H09: getVenueAdapter always throws LIVE_TRADING_DISABLED when disabled and reconcile uses a frozen query-only wrapper", async () => {
    const dir = makeTempDir("talaria-h09-");
    const dbPath = path.join(dir, "ledger.sqlite");
    const clock = 1_700_000_000_000;
    const liveSub = createDefaultSubAccountConfig("live-h09", clock, { mode: "live" });

    const submitSpy = vi.fn(async () => {
      throw new Error("should never be called");
    });
    const cancelSpy = vi.fn(async () => {
      throw new Error("should never be called");
    });
    const replaceStopSpy = vi.fn(async () => {
      throw new Error("should never be called");
    });
    const adapter: ExecutionVenuePort = {
      venue: "binance",
      isLive: true,
      submitOrder: submitSpy,
      cancelOrder: cancelSpy,
      replaceStopOrder: replaceStopSpy,
      queryOrder: async () => null,
      queryOpenOrders: async () => [],
      queryOpenAlgoOrders: async () => [],
      queryPositions: async () => [],
      queryBalances: async () => [],
    };

    const lockedEngine = new ExecutionEngine({
      eventStream: new CoreEventStreamImpl(),
      ledgerDbPath: dbPath,
      instrumentCatalog: makeCatalog(),
      initialMode: "ANALYSIS_ONLY",
      allowLiveTrading: false,
      now: () => clock,
      defaultSubAccount: createDefaultSubAccountConfig("paper-h09", clock),
      liveAdapters: new Map([["live-h09", adapter]]),
    });
    engines.push(lockedEngine);
    lockedEngine.ledger.ensureSubAccount(liveSub);

    // Even if a caller passes the old { allowReadOnlyLive: true } option via cast, it throws!
    expect(() =>
      (lockedEngine.getVenueAdapter as (s: typeof liveSub, opts?: unknown) => ExecutionVenuePort)(
        liveSub,
        { allowReadOnlyLive: true },
      ),
    ).toThrow(/LIVE_TRADING_DISABLED/);

    let seenAdapter: Record<string, unknown> | undefined;
    const origReconcile = lockedEngine.reconciliationEngine.reconcile.bind(
      lockedEngine.reconciliationEngine,
    );
    vi.spyOn(lockedEngine.reconciliationEngine, "reconcile").mockImplementation(async (params) => {
      seenAdapter = params.adapter as unknown as Record<string, unknown>;
      return origReconcile(params);
    });

    const report = await lockedEngine.reconcileWithVenue("live-h09", "manual");
    expect(report.status).toBe("MATCHED");
    expect(seenAdapter).toBeDefined();
    expect(Object.isFrozen(seenAdapter)).toBe(true);
    expect("submitOrder" in seenAdapter!).toBe(false);
    expect("cancelOrder" in seenAdapter!).toBe(false);
    expect("replaceStopOrder" in seenAdapter!).toBe(false);
    expect(submitSpy).not.toHaveBeenCalled();
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(replaceStopSpy).not.toHaveBeenCalled();
  });

  it("H10: rolls back CANCEL_ENTRY & partial-entry CLOSE_ALL on definite cancel reject, persists prev snapshot before transitional round, and converges UNKNOWN on reconcile", async () => {
    const dir = makeTempDir("talaria-h10-w5b-");
    const dbPath = path.join(dir, "ledger.sqlite");
    const clock = 1_700_000_000_000;
    const liveSub = createDefaultSubAccountConfig("live-h10-w5b", clock, { mode: "live" });

    let entryMode: "open" | "partial" | "filled" = "open";
    let cancelReject = true;
    let exitMode: "timeout" | "query_filled" = "timeout";
    const observed: {
      intent: ReturnType<TwoPhaseLedger["getInterventionIntent"]>;
      round: ReturnType<TwoPhaseLedger["getRound"]>;
    } = { intent: null, round: null };

    const liveAdapter: ExecutionVenuePort = {
      venue: "binance",
      isLive: true,
      submitOrder: async (req) => {
        if (req.purpose === "ENTRY") {
          if (entryMode === "open") {
            return {
              clientOrderId: req.clientOrderId,
              exchangeOrderId: "ex-open",
              status: "OPEN",
              filledQty: assertDecimalStr("0"),
              fee: assertDecimalStr("0"),
              feeAsset: "USDT",
              isMaker: true,
              tsUtc: clock,
            };
          }
          if (entryMode === "partial") {
            return {
              clientOrderId: req.clientOrderId,
              exchangeOrderId: "ex-partial",
              status: "PARTIALLY_FILLED",
              filledQty: assertDecimalStr("0.04"),
              avgFillPrice: assertDecimalStr("50000"),
              fee: assertDecimalStr("0"),
              feeAsset: "USDT",
              isMaker: true,
              tsUtc: clock,
            };
          }
          return {
            clientOrderId: req.clientOrderId,
            exchangeOrderId: "ex-full",
            status: "FILLED",
            filledQty: req.qty,
            avgFillPrice: assertDecimalStr("50000"),
            fee: assertDecimalStr("0"),
            feeAsset: "USDT",
            isMaker: false,
            tsUtc: clock,
          };
        }
        if (exitMode === "timeout") {
          throw new Error("ETIMEDOUT");
        }
        return {
          clientOrderId: req.clientOrderId,
          exchangeOrderId: "ex-exit",
          status: "FILLED",
          filledQty: req.qty,
          avgFillPrice: assertDecimalStr("50100"),
          fee: assertDecimalStr("0"),
          feeAsset: "USDT",
          isMaker: false,
          tsUtc: clock + 5_000,
        };
      },
      cancelOrder: async (p) => {
        observed.intent = engine.ledger.getInterventionIntent("cmd-cancel-rej");
        observed.round = engine.ledger.getRound(roundOpenId);
        if (cancelReject) {
          const err = new Error("exchange rejected cancel") as Error & { definiteReject?: boolean };
          err.definiteReject = true;
          throw err;
        }
        return { clientOrderId: p.clientOrderId, cancelled: true, tsUtc: clock };
      },
      replaceStopOrder: async (p) => ({
        clientOrderId: p.newClientOrderId,
        algoOrderId: `algo-${p.newClientOrderId}`,
        status: "OPEN",
        filledQty: assertDecimalStr("0"),
        fee: assertDecimalStr("0"),
        feeAsset: "USDT",
        isMaker: false,
        tsUtc: clock,
      }),
      queryOrder: async (p) => {
        if (exitMode === "query_filled" && p.clientOrderId.startsWith("int")) {
          return {
            clientOrderId: p.clientOrderId,
            exchangeOrderId: "ex-exit",
            instrumentId: BTC_PERP.instrumentId,
            symbol: BTC_PERP.symbol,
            side: "SELL",
            type: "MARKET",
            isAlgo: false,
            status: "FILLED",
            qty: assertDecimalStr("0.1"),
            filledQty: assertDecimalStr("0.1"),
            avgFillPrice: assertDecimalStr("50100"),
            reduceOnly: true,
            updatedTs: clock + 6_000,
          };
        }
        return null;
      },
      queryOpenOrders: async () => [],
      queryOpenAlgoOrders: async () => [],
      queryPositions: async () => [],
      queryBalances: async () => [],
    };

    let roundOpenId = "";
    const engine = new ExecutionEngine({
      eventStream: new CoreEventStreamImpl(),
      ledgerDbPath: dbPath,
      instrumentCatalog: makeCatalog(),
      initialMode: "ACTIVE",
      allowLiveTrading: true,
      now: () => clock,
      defaultSubAccount: liveSub,
    });
    engine.registerVenueAdapter("live-h10-w5b", liveAdapter);

    // 1. Unfilled CANCEL_ENTRY definite reject -> intent with prev_round_json persisted atomically before CANCELLED,
    // then rolled back from CANCELLED -> PENDING_ENTRY (without closedTs)
    const r1Risk = await engine.evaluateRisk({
      plan: makePlan({
        subAccountId: "live-h10-w5b",
        entryType: "LIMIT",
        validUntilTs: clock + 60_000,
      }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    if (r1Risk.status !== "ALLOW" || !r1Risk.approvedPlan) throw new Error("expected ALLOW");
    const r1Opened = await engine.submitApprovedPlan(r1Risk.approvedPlan);
    roundOpenId = r1Opened.round.roundId;

    const cancelReceipt = await engine.intervene({
      commandId: "cmd-cancel-rej",
      subAccountId: "live-h10-w5b",
      roundId: roundOpenId,
      kind: "CANCEL_ENTRY",
      basedOnLedgerSeq: engine.ledger.getCurrentSeq(),
      actorId: "human-1",
      tsUtc: clock + 1_000,
    });
    expect(observed.intent?.phase).toBe("PENDING");
    expect(observed.intent?.previousRound?.status).toBe("PENDING_ENTRY");
    expect(observed.intent?.previousReserves?.length).toBeGreaterThan(0);
    expect(observed.round?.status).toBe("CANCELLED");

    expect(cancelReceipt.status).toBe("REJECTED");
    const restoredOpen = engine.ledger.getRound(roundOpenId);
    expect(restoredOpen?.status).toBe("PENDING_ENTRY");
    expect(restoredOpen?.closedTs).toBeUndefined();
    expect(engine.ledger.getInterventionIntent("cmd-cancel-rej")?.phase).toBe("REJECTED");

    // 2. Partial-entry CLOSE_ALL definite cancel reject (no exit order submitted!) -> rolled back from EXITING -> PARTIALLY_FILLED_PROTECTED
    entryMode = "partial";
    const r2Risk = await engine.evaluateRisk({
      plan: makePlan({
        instrumentId: SOLO_PERP.instrumentId,
        subAccountId: "live-h10-w5b",
        entryType: "LIMIT",
        validUntilTs: clock + 60_000,
      }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    if (r2Risk.status !== "ALLOW" || !r2Risk.approvedPlan) throw new Error("expected ALLOW");
    const r2Opened = await engine.submitApprovedPlan(r2Risk.approvedPlan);
    expect(r2Opened.round.status).toBe("PARTIALLY_FILLED_PROTECTED");

    const partialCloseReceipt = await engine.intervene({
      commandId: "cmd-partial-close-rej",
      subAccountId: "live-h10-w5b",
      roundId: r2Opened.round.roundId,
      kind: "CLOSE_ALL",
      basedOnLedgerSeq: engine.ledger.getCurrentSeq(),
      actorId: "human-1",
      tsUtc: clock + 2_000,
    });
    expect(partialCloseReceipt.status).toBe("REJECTED");
    expect(engine.ledger.getRound(r2Opened.round.roundId)?.status).toBe("PARTIALLY_FILLED_PROTECTED");
    expect(engine.ledger.getInterventionIntent("cmd-partial-close-rej")?.phase).toBe("REJECTED");

    // 3. Full entry + CLOSE_ALL timeout (UNKNOWN) -> close engine -> reopen with allowLiveTrading=false -> reconcile converges to APPLIED!
    entryMode = "filled";
    cancelReject = false;
    const r3PlanInst: Instrument = {
      ...BTC_PERP,
      instrumentId: "BINANCE:ETH-USDT-PERP",
      symbol: "ETH/USDT:USDT",
      baseAsset: "ETH",
    };
    const r3Risk = await engine.evaluateRisk({
      plan: makePlan({
        instrumentId: BTC_PERP.instrumentId,
        subAccountId: "live-h10-w5b",
        validUntilTs: clock + 60_000,
      }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    void r3PlanInst;
    // Close r1 first so BTC_PERP allows a new round
    cancelReject = false;
    await engine.intervene({
      commandId: "cmd-cancel-r1-ok",
      subAccountId: "live-h10-w5b",
      roundId: roundOpenId,
      kind: "CANCEL_ENTRY",
      basedOnLedgerSeq: engine.ledger.getCurrentSeq(),
      actorId: "human-1",
      tsUtc: clock + 2_500,
    });
    const r3Risk2 = await engine.evaluateRisk({
      plan: makePlan({
        instrumentId: BTC_PERP.instrumentId,
        subAccountId: "live-h10-w5b",
        validUntilTs: clock + 60_000,
      }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    if (r3Risk2.status !== "ALLOW" || !r3Risk2.approvedPlan) throw new Error("expected ALLOW");
    const r3Opened = await engine.submitApprovedPlan(r3Risk2.approvedPlan);
    const unkClose = await engine.intervene({
      commandId: "cmd-close-unk-converge",
      subAccountId: "live-h10-w5b",
      roundId: r3Opened.round.roundId,
      kind: "CLOSE_ALL",
      basedOnLedgerSeq: engine.ledger.getCurrentSeq(),
      actorId: "human-1",
      tsUtc: clock + 3_000,
    });
    expect(unkClose.message).toContain("INTERVENTION_UNKNOWN");
    engine.close();

    exitMode = "query_filled";
    const reopened = new ExecutionEngine({
      eventStream: new CoreEventStreamImpl(),
      ledgerDbPath: dbPath,
      instrumentCatalog: makeCatalog(),
      initialMode: "ANALYSIS_ONLY",
      allowLiveTrading: false,
      now: () => clock + 6_000,
      defaultSubAccount: createDefaultSubAccountConfig("paper-fallback", clock),
      liveAdapters: new Map([["live-h10-w5b", liveAdapter]]),
    });
    engines.push(reopened);

    await reopened.reconcileWithVenue("live-h10-w5b", "startup");
    expect(reopened.ledger.getInterventionIntent("cmd-close-unk-converge")?.phase).toBe("APPLIED");
    expect(reopened.ledger.getRound(r3Opened.round.roundId)?.status).toBe("CLOSED");
    const retried = await reopened.intervene({
      commandId: "cmd-close-unk-converge",
      subAccountId: "live-h10-w5b",
      roundId: r3Opened.round.roundId,
      kind: "CLOSE_ALL",
      basedOnLedgerSeq: 0,
      actorId: "human-1",
      tsUtc: clock + 7_000,
    });
    expect(retried.status).toBe("APPLIED");
    expect(retried.round?.status).toBe("CLOSED");
  });

  it("H11: OKX queryOrder rejects malformed rows, non-51603 sCode, missing state, missing fill/avgPx, and identity mismatch", async () => {
    const responses = new Map<string, unknown>();
    const adapter = new OkxV5ExecutionAdapter({
      apiKey: "k",
      apiSecret: "s",
      passphrase: "p",
      now: () => 1_700_000_000_000,
      fetchImpl: async (input) => {
        const url = String(input);
        const key = new URL(url).searchParams.get("clOrdId") ?? new URL(url).searchParams.get("algoClOrdId") ?? "";
        const payload = responses.get(key);
        return new Response(JSON.stringify({ code: "0", data: payload }), { status: 200 });
      },
    });

    responses.set("empty-obj", [{}]);
    responses.set("bad-scode", [{ sCode: "51000", sMsg: "bad param" }]);
    responses.set("not-found", [{ sCode: "51603", sMsg: "not found" }]);
    responses.set("no-state", [{ instId: "BTC-USDT-SWAP", ordId: "o1", clOrdId: "no-state", sz: "1", accFillSz: "0" }]);
    responses.set("bad-state", [{ instId: "BTC-USDT-SWAP", ordId: "o1", clOrdId: "bad-state", state: "mystery", sz: "1", accFillSz: "0" }]);
    responses.set("filled-zero", [{ instId: "BTC-USDT-SWAP", ordId: "o1", clOrdId: "filled-zero", state: "filled", sz: "1", accFillSz: "0", avgPx: "50000" }]);
    responses.set("filled-no-px", [{ instId: "BTC-USDT-SWAP", ordId: "o1", clOrdId: "filled-no-px", state: "filled", sz: "1", accFillSz: "1" }]);
    responses.set("id-mismatch", [{ instId: "BTC-USDT-SWAP", ordId: "o1", clOrdId: "other-cid", state: "live", sz: "1", accFillSz: "0" }]);
    responses.set("algo-empty", [{}]);
    responses.set("algo-scode", [{ sCode: "51000" }]);
    responses.set("valid-filled", [{ instId: "BTC-USDT-SWAP", ordId: "o9", clOrdId: "valid-filled", state: "filled", sz: "2", accFillSz: "2", avgPx: "50000", side: "buy", ordType: "market" }]);

    await expect(adapter.queryOrder({ instrument: OKX_BTC_PERP, clientOrderId: "empty-obj" })).rejects.toThrow();
    await expect(adapter.queryOrder({ instrument: OKX_BTC_PERP, clientOrderId: "bad-scode" })).rejects.toThrow(/51000/);
    expect(await adapter.queryOrder({ instrument: OKX_BTC_PERP, clientOrderId: "not-found" })).toBeNull();
    await expect(adapter.queryOrder({ instrument: OKX_BTC_PERP, clientOrderId: "no-state" })).rejects.toThrow(/state/);
    await expect(adapter.queryOrder({ instrument: OKX_BTC_PERP, clientOrderId: "bad-state" })).rejects.toThrow(/unrecognized state/);
    await expect(adapter.queryOrder({ instrument: OKX_BTC_PERP, clientOrderId: "filled-zero" })).rejects.toThrow(/filledQty/);
    await expect(adapter.queryOrder({ instrument: OKX_BTC_PERP, clientOrderId: "filled-no-px" })).rejects.toThrow(/avgPx/);
    await expect(adapter.queryOrder({ instrument: OKX_BTC_PERP, clientOrderId: "id-mismatch" })).rejects.toThrow(/mismatch/);
    await expect(adapter.queryOrder({ instrument: OKX_BTC_PERP, clientOrderId: "algo-empty", isAlgo: true })).rejects.toThrow();
    await expect(adapter.queryOrder({ instrument: OKX_BTC_PERP, clientOrderId: "algo-scode", isAlgo: true })).rejects.toThrow(/51000/);

    const valid = await adapter.queryOrder({ instrument: OKX_BTC_PERP, clientOrderId: "valid-filled" });
    expect(valid?.status).toBe("FILLED");
    expect(valid?.filledQty).toBe("0.02");
    expect(valid?.avgFillPrice).toBe("50000");

    // Outbox retains UNKNOWN when queryOrder throws on malformed row
    const ledger = new TwoPhaseLedger({ dbPath: ":memory:" });
    try {
      const outbox = new ExecutionOutbox(ledger, () => 1_700_000_000_000);
      ledger.upsertOutboxRecord({
        clientOrderId: "empty-obj",
        subAccountId: "okx-1",
        venue: "okx",
        instrumentId: OKX_BTC_PERP.instrumentId,
        roundId: "r-1",
        purpose: "ENTRY",
        requestPayloadJson: "{}",
        status: "UNKNOWN",
        attempts: 1,
        createdTs: 1_000,
        updatedTs: 1_000,
      });
      await expect(
        outbox.resolveUnknownOrders("okx-1", adapter, () => OKX_BTC_PERP),
      ).rejects.toThrow();
      expect(ledger.getOutboxRecord("empty-obj")?.status).toBe("UNKNOWN");
    } finally {
      ledger.close();
    }
  });

  it("H12: replaceStopOrder refuses duplicate submit when cancel returns false, CANCEL_ENTRY applies fills, and initial protection failure latches", async () => {
    // 1. OKX replaceStopOrder when cancel returns non-zero sCode & query shows FILLED -> NO submit!
    let algoSubmitCount = 0;
    const okxAdapter = new OkxV5ExecutionAdapter({
      apiKey: "k",
      apiSecret: "s",
      passphrase: "p",
      now: () => 1_700_000_000_000,
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.includes("/api/v5/trade/cancel-algos")) {
          return new Response(JSON.stringify({ code: "0", data: [{ sCode: "51400", sMsg: "already filled" }] }), { status: 200 });
        }
        if (url.includes("/api/v5/trade/order-algo?")) {
          return new Response(
            JSON.stringify({
              code: "0",
              data: [
                {
                  instId: "BTC-USDT-SWAP",
                  algoId: "algo-old",
                  algoClOrdId: "old-sl",
                  side: "sell",
                  slTriggerPx: "49000",
                  state: "filled",
                  sz: "10",
                  actualSz: "10",
                  actualPx: "49000",
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes("/api/v5/trade/order-algo") && init?.method === "POST") {
          algoSubmitCount += 1;
          return new Response(JSON.stringify({ code: "0", data: [{ sCode: "0", algoId: "algo-dup" }] }), { status: 200 });
        }
        throw new Error(`unexpected ${url}`);
      },
    });
    await expect(
      okxAdapter.replaceStopOrder({
        subAccountId: "okx-1",
        roundId: "r-1",
        instrument: OKX_BTC_PERP,
        oldClientOrderId: "old-sl",
        oldAlgoOrderId: "algo-old",
        newClientOrderId: "new-sl",
        side: "SELL",
        qty: assertDecimalStr("0.1"),
        stopPrice: assertDecimalStr("49500"),
        marginMode: "isolated",
        leverage: 5,
        tsUtc: 1_700_000_000_000,
      }),
    ).rejects.toThrow(/OLD_STOP_NOT_CANCELLED/);
    expect(algoSubmitCount).toBe(0);

    // 2. CANCEL_ENTRY when cancelOrder returns { cancelled: false } and entry already FILLED -> fill applied & margin retained
    const clock = 1_700_000_000_000;
    const liveSub = createDefaultSubAccountConfig("live-h12", clock, { mode: "live" });
    let initialStopReject = false;
    const anomalies: AnomalyReportInput[] = [];
    const liveAdapter: ExecutionVenuePort = {
      venue: "binance",
      isLive: true,
      submitOrder: async (req) => {
        if (req.type === "LIMIT") {
          return {
            clientOrderId: req.clientOrderId,
            exchangeOrderId: "ex-lim",
            status: "OPEN",
            filledQty: assertDecimalStr("0"),
            fee: assertDecimalStr("0"),
            feeAsset: "USDT",
            isMaker: true,
            tsUtc: clock,
          };
        }
        return {
          clientOrderId: req.clientOrderId,
          exchangeOrderId: "ex-mkt",
          status: "FILLED",
          filledQty: req.qty,
          avgFillPrice: assertDecimalStr("50000"),
          fee: assertDecimalStr("0"),
          feeAsset: "USDT",
          isMaker: false,
          tsUtc: clock,
        };
      },
      cancelOrder: async (p) => ({ clientOrderId: p.clientOrderId, cancelled: false, tsUtc: clock }),
      replaceStopOrder: async (p) => {
        if (initialStopReject) {
          return {
            clientOrderId: p.newClientOrderId,
            status: "REJECTED",
            filledQty: assertDecimalStr("0"),
            fee: assertDecimalStr("0"),
            feeAsset: "USDT",
            isMaker: false,
            rejectReason: "stop rejected by venue",
            oldStopCancelled: false,
            tsUtc: clock,
          };
        }
        return {
          clientOrderId: p.newClientOrderId,
          algoOrderId: `algo-${p.newClientOrderId}`,
          status: "OPEN",
          filledQty: assertDecimalStr("0"),
          fee: assertDecimalStr("0"),
          feeAsset: "USDT",
          isMaker: false,
          tsUtc: clock,
        };
      },
      queryOrder: async (p) => ({
        clientOrderId: p.clientOrderId,
        exchangeOrderId: "ex-lim",
        instrumentId: BTC_PERP.instrumentId,
        symbol: BTC_PERP.symbol,
        side: "BUY",
        type: "LIMIT",
        isAlgo: false,
        status: "FILLED",
        qty: assertDecimalStr("0.1"),
        filledQty: assertDecimalStr("0.1"),
        avgFillPrice: assertDecimalStr("50000"),
        reduceOnly: false,
        updatedTs: clock + 500,
      }),
      queryOpenOrders: async () => [],
      queryOpenAlgoOrders: async () => [],
      queryPositions: async () => [],
      queryBalances: async () => [],
    };
    const eng = new ExecutionEngine({
      eventStream: new CoreEventStreamImpl(),
      instrumentCatalog: makeCatalog(),
      initialMode: "ACTIVE",
      allowLiveTrading: true,
      now: () => clock,
      defaultSubAccount: liveSub,
      healthReporter: {
        reportAnomaly: (a) => anomalies.push(a),
        resolveAnomaly: () => {},
        recordComponentCheck: () => {},
      },
    });
    engines.push(eng);
    eng.registerVenueAdapter("live-h12", liveAdapter);

    const riskLim = await eng.evaluateRisk({
      plan: makePlan({
        subAccountId: "live-h12",
        entryType: "LIMIT",
        validUntilTs: clock + 60_000,
      }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    if (riskLim.status !== "ALLOW" || !riskLim.approvedPlan) throw new Error("expected ALLOW");
    const openedLim = await eng.submitApprovedPlan(riskLim.approvedPlan);
    const cancelRes = await eng.intervene({
      commandId: "cmd-h12-cancel-filled",
      subAccountId: "live-h12",
      roundId: openedLim.round.roundId,
      kind: "CANCEL_ENTRY",
      basedOnLedgerSeq: eng.ledger.getCurrentSeq(),
      actorId: "human-1",
      tsUtc: clock + 500,
    });
    expect(cancelRes.status).toBe("REJECTED");
    const roundAfterCancel = eng.ledger.getRound(openedLim.round.roundId);
    expect(roundAfterCancel?.currentQty).toBe("0.1");
    expect(roundAfterCancel?.status).toBe("ACTIVE_PROTECTED");
    expect(Number(roundAfterCancel?.lockedMargin)).toBeGreaterThan(0);

    // 3. Initial protection failure (oldStopCancelled=false, no prior stop!) -> clears venueStopOrderId, reports critical anomaly, triggers LATCHED_STOP
    initialStopReject = true;
    const riskMkt = await eng.evaluateRisk({
      plan: makePlan({
        instrumentId: SOLO_PERP.instrumentId,
        subAccountId: "live-h12",
        validUntilTs: clock + 60_000,
      }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    if (riskMkt.status !== "ALLOW" || !riskMkt.approvedPlan) throw new Error("expected ALLOW");
    const openedFail = await eng.submitApprovedPlan(riskMkt.approvedPlan);
    expect(openedFail.round.venueStopOrderId).toBeUndefined();
    expect(eng.mode).toBe("LATCHED_STOP");
    expect(anomalies.some((a) => a.code === "UNPROTECTED_POSITION_STOP_MISSING" && a.severity === "critical")).toBe(true);
  });

  it("M05: keeps outbox UNKNOWN on ack.status=UNKNOWN, books partial fills & cumulative notional delta before terminal CANCELLED, and re-emits remaining qty only", async () => {
    // 1. Outbox keeps UNKNOWN when submitFn returns ack.status === "UNKNOWN"
    const outboxLedger = new TwoPhaseLedger({ dbPath: ":memory:" });
    try {
      const outbox = new ExecutionOutbox(outboxLedger, () => 1_700_000_000_000);
      const res = await outbox.dispatchWithUnknownProtection(
        {
          subAccountId: "live-m05",
          roundId: "r-m05",
          instrument: BTC_PERP,
          clientOrderId: "cid-unk-ack",
          side: "SELL",
          type: "MARKET",
          purpose: "TIME_STOP",
          qty: assertDecimalStr("1"),
          reduceOnly: true,
          postOnly: false,
          marginMode: "isolated",
          leverage: 5,
          tsUtc: 1_700_000_000_000,
        },
        async (req) => ({
          clientOrderId: req.clientOrderId,
          status: "UNKNOWN",
          filledQty: assertDecimalStr("0"),
          fee: assertDecimalStr("0"),
          feeAsset: "USDT",
          isMaker: false,
          tsUtc: 1_700_000_000_000,
        }),
      );
      expect(res.ambiguous).toBe(true);
      expect(outboxLedger.getOutboxRecord("cid-unk-ack")?.status).toBe("UNKNOWN");
    } finally {
      outboxLedger.close();
    }

    // 2. TIME_STOP partial fill before CANCELLED + cumulative avg price delta + block missing avgFillPrice
    const clock = 1_700_000_000_000;
    const liveSub = createDefaultSubAccountConfig("live-m05", clock, { mode: "live" });
    const submittedExitQtys: string[] = [];
    const recordedFills: { qty: string; price: string }[] = [];
    const anomalies: AnomalyReportInput[] = [];
    let queryMode: "cancelled_partial_3" | "cum_avg_2_at_110" | "filled_missing_px" = "cancelled_partial_3";

    const liveAdapter: ExecutionVenuePort = {
      venue: "binance",
      isLive: true,
      submitOrder: async (req) => {
        if (req.purpose === "ENTRY") {
          return {
            clientOrderId: req.clientOrderId,
            exchangeOrderId: "ex-entry",
            status: "FILLED",
            filledQty: req.qty,
            avgFillPrice: assertDecimalStr("100"),
            fee: assertDecimalStr("0"),
            feeAsset: "USDT",
            isMaker: false,
            tsUtc: clock,
          };
        }
        if (req.purpose === "TIME_STOP") {
          submittedExitQtys.push(req.qty);
        }
        return {
          clientOrderId: req.clientOrderId,
          exchangeOrderId: `ex-ts-${submittedExitQtys.length}`,
          status: "OPEN",
          filledQty: assertDecimalStr("0"),
          fee: assertDecimalStr("0"),
          feeAsset: "USDT",
          isMaker: false,
          tsUtc: clock + 10_000,
        };
      },
      cancelOrder: async (p) => ({ clientOrderId: p.clientOrderId, cancelled: true, tsUtc: clock }),
      replaceStopOrder: async (p) => ({
        clientOrderId: p.newClientOrderId,
        algoOrderId: `algo-${p.newClientOrderId}`,
        status: "OPEN",
        filledQty: assertDecimalStr("0"),
        fee: assertDecimalStr("0"),
        feeAsset: "USDT",
        isMaker: false,
        tsUtc: clock,
      }),
      queryOrder: async (p) => {
        if (queryMode === "cancelled_partial_3") {
          return {
            clientOrderId: p.clientOrderId,
            exchangeOrderId: "ex-ts-1",
            instrumentId: BTC_PERP.instrumentId,
            symbol: BTC_PERP.symbol,
            side: "SELL",
            type: "MARKET",
            isAlgo: false,
            status: "CANCELLED",
            qty: assertDecimalStr("10"),
            filledQty: assertDecimalStr("3"),
            avgFillPrice: assertDecimalStr("100"),
            reduceOnly: true,
            updatedTs: clock + 12_000,
          };
        }
        if (queryMode === "cum_avg_2_at_110") {
          return {
            clientOrderId: p.clientOrderId,
            exchangeOrderId: "ex-ts-2",
            instrumentId: BTC_PERP.instrumentId,
            symbol: BTC_PERP.symbol,
            side: "SELL",
            type: "MARKET",
            isAlgo: false,
            status: "PARTIALLY_FILLED",
            qty: assertDecimalStr("7"),
            filledQty: assertDecimalStr("2"),
            avgFillPrice: assertDecimalStr("110"),
            reduceOnly: true,
            updatedTs: clock + 15_000,
          };
        }
        return {
          clientOrderId: p.clientOrderId,
          exchangeOrderId: "ex-ts-2",
          instrumentId: BTC_PERP.instrumentId,
          symbol: BTC_PERP.symbol,
          side: "SELL",
          type: "MARKET",
          isAlgo: false,
          status: "FILLED",
          qty: assertDecimalStr("7"),
          filledQty: assertDecimalStr("7"),
          reduceOnly: true,
          updatedTs: clock + 16_000,
        };
      },
      queryOpenOrders: async () => [],
      queryOpenAlgoOrders: async () => [],
      queryPositions: async () => [],
      queryBalances: async () => [],
    };

    const eventStream = new CoreEventStreamImpl();
    eventStream.subscribe((ev) => {
      if (ev.type === "execution.fill") {
        recordedFills.push({ qty: ev.fill.qty, price: ev.fill.price });
      }
    });
    const eng = new ExecutionEngine({
      eventStream,
      instrumentCatalog: makeCatalog(),
      initialMode: "ACTIVE",
      allowLiveTrading: true,
      now: () => clock + 20_000,
      defaultSubAccount: liveSub,
      healthReporter: {
        reportAnomaly: (a) => anomalies.push(a),
        resolveAnomaly: () => {},
        recordComponentCheck: () => {},
      },
    });
    engines.push(eng);
    eng.registerVenueAdapter("live-m05", liveAdapter);

    const risk = await eng.evaluateRisk({
      plan: makePlan({
        subAccountId: "live-m05",
        entryPrice: assertDecimalStr("100"),
        stopLossPrice: assertDecimalStr("90"),
        takeProfitTargets: [{ price: assertDecimalStr("130"), ratioPct: assertDecimalStr("100") }],
        fixedQty: assertDecimalStr("10"),
        leverage: 5,
        validUntilTs: clock + 60_000,
      }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("100"),
    });
    if (risk.status !== "ALLOW" || !risk.approvedPlan) throw new Error("expected ALLOW");
    const opened = await eng.submitApprovedPlan(risk.approvedPlan);
    // Force time-stop expiry
    eng.ledger.saveRound({ ...opened.round, maxHoldingMs: 1_000 }, clock);

    // First bar emits TIME_STOP for 10
    await eng.processMarketBar(
      makeBar(BTC_PERP.instrumentId, "1m", clock + 10_000, "100", "101", "99", "100", {
        tsAvailable: clock + 10_000,
      }),
      clock + 10_000,
    );
    expect(submittedExitQtys).toEqual(["10"]);

    // Second bar: venue reports CANCELLED with 3/10 filled @ 100 -> must book 3, save CANCELLED w/ filledQty=3, and re-emit ONLY 7!
    await eng.processMarketBar(
      makeBar(BTC_PERP.instrumentId, "1m", clock + 12_000, "100", "101", "99", "100", {
        tsAvailable: clock + 12_000,
      }),
      clock + 12_000,
    );
    expect(anomalies).toEqual([]);
    expect(eng.ledger.getRound(opened.round.roundId)?.currentQty).toBe("7");
    expect(submittedExitQtys).toEqual(["10", "7"]);

    // Seed 1 @ 100 already recorded on the second exit order, then query returns cum 2 @ 110 -> incremental fill MUST be 1 @ 120!
    const secondExit = eng.ledger
      .listOrders({ roundId: opened.round.roundId })
      .find((o) => o.purpose === "TIME_STOP" && o.requestedQty === "7")!;
    eng.ledger.saveOrder({
      ...secondExit,
      filledQty: assertDecimalStr("1"),
      avgFillPrice: assertDecimalStr("100"),
      status: "PARTIALLY_FILLED",
    });
    recordedFills.length = 0;
    queryMode = "cum_avg_2_at_110";
    await eng.processMarketBar(
      makeBar(BTC_PERP.instrumentId, "1m", clock + 15_000, "100", "101", "99", "100", {
        tsAvailable: clock + 15_000,
      }),
      clock + 15_000,
    );
    expect(recordedFills).toEqual([{ qty: "1", price: "120" }]);

    // FILLED without avgFillPrice -> order marked UNKNOWN, anomaly reported, NO 3rd submission
    queryMode = "filled_missing_px";
    await eng.processMarketBar(
      makeBar(BTC_PERP.instrumentId, "1m", clock + 16_000, "100", "101", "99", "100", {
        tsAvailable: clock + 16_000,
      }),
      clock + 16_000,
    );
    expect(submittedExitQtys).toEqual(["10", "7"]);
    expect(eng.ledger.getOrder(secondExit.orderId)?.status).toBe("UNKNOWN");
    expect(anomalies.some((a) => a.code === "TIME_STOP_RECONCILE_ANOMALY")).toBe(true);
  });

  it("H14: editOverlayAsHuman performs pure INSERT with server ID leaving SCRIPT & existing AI untouched, and upsertOverlay allows unchanged cross-source lineage", () => {
    const store = new CoreStateStore({ dbPath: ":memory:" });
    try {
      const scriptOverlay: ChartOverlay = {
        overlayId: "ov-script-1",
        instrumentId: BTC_PERP.instrumentId,
        timeframe: "15m",
        kind: "key_level",
        source: "SCRIPT",
        pluginId: "structure.test",
        title: "Script Level",
        geometry: { kind: "key_level", price: assertDecimalStr("100"), startTs: 1_000 },
        lineage: [],
        createdTs: 1_000,
        updatedTs: 1_000,
        active: true,
      };
      const aiOverlay: ChartOverlay = {
        overlayId: "ov-ai-target",
        instrumentId: BTC_PERP.instrumentId,
        timeframe: "15m",
        kind: "key_level",
        source: "AI",
        title: "Untouchable AI Level",
        geometry: { kind: "key_level", price: assertDecimalStr("200"), startTs: 2_000 },
        lineage: [],
        createdTs: 2_000,
        updatedTs: 2_000,
        active: true,
      };
      store.upsertOverlay(scriptOverlay);
      store.upsertOverlay(aiOverlay);

      // Attacker supplies existing AI overlay ID as newOverlayId
      const forked = store.editOverlayAsHuman("ov-script-1", {
        title: "Human Fork",
        geometry: { kind: "key_level", price: assertDecimalStr("105"), startTs: 1_000 },
        editedBy: "human-1",
        editedTs: 3_000,
        newOverlayId: "ov-ai-target",
      });

      expect(forked.overlayId).not.toBe("ov-ai-target");
      expect(forked.overlayId).toMatch(/^ov-human-/);
      expect(store.getOverlay("ov-script-1")?.active).toBe(true);
      expect(store.getOverlay("ov-ai-target")).toEqual(aiOverlay);

      // Re-saving the legitimate HUMAN fork with unchanged cross-source lineage is ALLOWED
      const updatedFork = store.upsertOverlay({
        ...forked,
        title: "Human Fork Renamed",
        updatedTs: 4_000,
      });
      expect(updatedFork.title).toBe("Human Fork Renamed");
      expect(updatedFork.lineage).toEqual(forked.lineage);

      // Brand-new overlay with cross-source lineage is STILL rejected
      expect(() =>
        store.upsertOverlay({
          overlayId: "ov-human-spoof",
          instrumentId: BTC_PERP.instrumentId,
          timeframe: "15m",
          kind: "key_level",
          source: "HUMAN",
          title: "Spoof",
          geometry: { kind: "key_level", price: assertDecimalStr("110"), startTs: 1_000 },
          lineage: forked.lineage,
          createdTs: 5_000,
          updatedTs: 5_000,
          active: true,
        }),
      ).toThrow(CrossSourceMutationError);

      // Modifying lineage on an existing HUMAN overlay to attach another cross-source parent is REJECTED
      expect(() =>
        store.upsertOverlay({
          ...updatedFork,
          lineage: [
            ...updatedFork.lineage,
            {
              parentOverlayId: "ov-ai-target",
              rootOverlayId: "ov-ai-target",
              previousSource: "AI",
              editedBy: "human-1",
              editedTs: 5_000,
            },
          ],
          updatedTs: 5_000,
        }),
      ).toThrow(CrossSourceMutationError);
    } finally {
      store.close();
    }
  });

  it("H16 & M12: unified freezeEvidenceSnapshot freezes multi-TF perp<->spot peers, loads derivatives for non-deriv plugins, and returns actual view.cutoffTs", async () => {
    const tfBars: BarRecord[] = [];
    const derivs: DerivativeRecord[] = [];
    const tfs: readonly Timeframe[] = ["15m", "1h", "4h", "1d"];
    const baseTs = 1_700_000_000_000;
    for (const tf of tfs) {
      tfBars.push(
        makeBar(BTC_PERP.instrumentId, tf, baseTs, "100", "102", "99", "101", {
          tsAvailable: baseTs + 60_000,
          volume: assertDecimalStr("10"),
          takerBuyVolume: assertDecimalStr("6"),
        }),
        makeBar(BTC_SPOT.instrumentId, tf, baseTs, "99", "101", "98", "100", {
          tsAvailable: baseTs + 60_000,
          volume: assertDecimalStr("20"),
          takerBuyVolume: assertDecimalStr("18"),
        }),
        makeBar(SOLO_PERP.instrumentId, tf, baseTs, "50", "51", "49", "50", {
          tsAvailable: baseTs + 60_000,
          volume: assertDecimalStr("5"),
          takerBuyVolume: assertDecimalStr("3"),
        }),
      );
    }
    derivs.push({
      instrumentId: BTC_PERP.instrumentId,
      kind: "funding_rate",
      value: assertDecimalStr("0.0005"),
      tsEvent: baseTs,
      tsAvailable: baseTs + 60_000,
      revision: 0,
    });

    const catalog = makeCatalog([BTC_PERP, BTC_SPOT, SOLO_PERP]);
    let expandedCutoff = baseTs + 60_000;
    const includeDerivativesSeen: boolean[] = [];
    const makeDf = (): DataFoundationPort => {
      const queryPit = async (opts: PitQueryOptions): Promise<PointInTimeView> => {
        includeDerivativesSeen.push(Boolean(opts.includeDerivatives));
        const bars = tfBars.filter(
          (b) => b.instrumentId === opts.instrumentId && b.timeframe === opts.timeframe,
        );
        const derivatives = opts.includeDerivatives
          ? derivs.filter((d) => d.instrumentId === opts.instrumentId)
          : [];
        return {
          instrument: catalog.get(opts.instrumentId)!,
          timeframe: opts.timeframe,
          cutoffTs: opts.strictCutoff ? opts.cutoffTs : expandedCutoff,
          bars,
          derivatives,
        };
      };
      return {
        instruments: catalog,
        queryPit,
        async freezeEvidenceSnapshot(
          opts: PitQueryOptions,
          reason: SnapshotReason,
          freezeOptions?: FreezeEvidenceSnapshotOptions,
        ): Promise<EvidenceSnapshot> {
          const view = await queryPit({ ...opts, strictCutoff: true });
          return {
            snapshotId: `snap-${opts.instrumentId}-${opts.timeframe}`,
            instrumentId: opts.instrumentId,
            timeframe: opts.timeframe,
            cutoffTs: opts.cutoffTs,
            reason,
            sha256: "a".repeat(64),
            createdTs: opts.cutoffTs,
            barCount: view.bars.length,
            derivativeCount: view.derivatives.length,
            ...(freezeOptions?.frozenExtraTimeframes
              ? { frozenExtraTimeframes: freezeOptions.frozenExtraTimeframes }
              : {}),
            ...(freezeOptions?.pairedSpotInstrumentId
              ? { pairedSpotInstrumentId: freezeOptions.pairedSpotInstrumentId }
              : {}),
            ...(freezeOptions?.pairedSpotBars ? { pairedSpotBars: freezeOptions.pairedSpotBars } : {}),
            view: {
              ...view,
              ...(freezeOptions?.extraTimeframeBars
                ? { extraTimeframeBars: freezeOptions.extraTimeframeBars }
                : {}),
              ...(freezeOptions?.frozenExtraTimeframes
                ? { frozenExtraTimeframes: freezeOptions.frozenExtraTimeframes }
                : {}),
              ...(freezeOptions?.pairedSpotInstrumentId
                ? { pairedSpotInstrumentId: freezeOptions.pairedSpotInstrumentId }
                : {}),
              ...(freezeOptions?.pairedSpotBars
                ? { pairedSpotBars: freezeOptions.pairedSpotBars }
                : {}),
            },
          };
        },
      } as unknown as DataFoundationPort;
    };

    const emaSpec = classicSpecs.find((s) => s.type === "ema") ?? classicSpecs[0]!;
    const registry = new PluginRegistry();
    registry.registerPlugin(createClassicIndicatorPlugin(emaSpec));
    const core = new DeterministicCore({
      dataFoundation: makeDf(),
      registry,
      defaultPluginEnabled: true,
      now: () => expandedCutoff,
    });
    cores.push(core);

    // 1. Unified freezeEvidenceSnapshot for 15m PERP freezes SPOT across 15m, 1d, 4h, 1h
    const perpSnap = await core.freezeEvidenceSnapshot(
      {
        instrumentId: BTC_PERP.instrumentId,
        timeframe: "15m",
        cutoffTs: baseTs + 60_000,
        limitBars: 10,
        includeDerivatives: true,
      },
      "MANUAL_VIEW",
    );
    expect(perpSnap.pairedSpotInstrumentId).toBe(BTC_SPOT.instrumentId);
    expect(new Set((perpSnap.pairedSpotBars ?? []).map((b) => b.timeframe))).toEqual(
      new Set(["15m", "1d", "4h", "1h"]),
    );
    const perpReplay = await core.computeSnapshotReplay(perpSnap);
    expect(perpReplay.marketDataSeries?.points[0]?.basisBps).toBe("100");
    for (const row of perpReplay.climateSummary?.rows ?? []) {
      expect(row.driver).toBe("spot");
    }

    // 2. Symmetric 15m SPOT freezes PERP across 15m, 1d, 4h, 1h
    const spotSnap = await core.freezeEvidenceSnapshot(
      {
        instrumentId: BTC_SPOT.instrumentId,
        timeframe: "15m",
        cutoffTs: baseTs + 60_000,
        limitBars: 10,
        includeDerivatives: false,
      },
      "MANUAL_VIEW",
    );
    expect(spotSnap.pairedSpotInstrumentId).toBe(BTC_PERP.instrumentId);
    expect(new Set((spotSnap.pairedSpotBars ?? []).map((b) => b.timeframe))).toEqual(
      new Set(["15m", "1d", "4h", "1h"]),
    );
    const spotReplay = await core.computeSnapshotReplay(spotSnap);
    for (const row of spotReplay.climateSummary?.rows ?? []) {
      expect(row.driver).toBe("spot");
    }

    // 3. No counterpart symbol -> driver "unavailable" with NO missing-bars warning
    const soloSnap = await core.freezeEvidenceSnapshot(
      {
        instrumentId: SOLO_PERP.instrumentId,
        timeframe: "15m",
        cutoffTs: baseTs + 60_000,
        limitBars: 10,
        includeDerivatives: false,
      },
      "MANUAL_VIEW",
    );
    const soloReplay = await core.computeSnapshotReplay(soloSnap);
    expect(soloReplay.climateSummary?.rows.every((r) => r.driver === "unavailable")).toBe(true);
    expect(soloReplay.pluginWarnings ?? []).toEqual([]);

    // 4. Only non-derivative plugin enabled on PERP -> still loads derivatives & returns actual view.cutoffTs (M12)
    expandedCutoff = baseTs + 999_000;
    includeDerivativesSeen.length = 0;
    const state = await core.computeChartState(BTC_PERP.instrumentId, "15m", baseTs + 60_000);
    expect(includeDerivativesSeen[0]).toBe(true);
    expect(state.marketDataSeries?.points[0]?.fundingBps).toBe("5");
    expect(state.cutoffTs).toBe(expandedCutoff);
  });
});
