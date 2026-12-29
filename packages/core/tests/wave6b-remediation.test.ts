import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  NOOP_HEALTH_READER,
  assertDecimalStr,
  type AnomalyReportInput,
  type BarRecord,
  type DataFoundationPort,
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
import {
  CoreEventStreamImpl,
  CoreStateStore,
  DeterministicCore,
  ExecutionEngine,
  OkxV5ExecutionAdapter,
  PluginRegistry,
  createDefaultSubAccountConfig,
  type ExecutionVenuePort,
  type VenueOrderSnapshot,
} from "../src/index.js";

const tempDirs: string[] = [];
const engines: ExecutionEngine[] = [];
const cores: DeterministicCore[] = [];

function makeTempDir(prefix = "talaria-w6b-"): string {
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

const ETH_PERP: Instrument = {
  ...BTC_PERP,
  instrumentId: "BINANCE:ETH-USDT-PERP",
  symbol: "ETH/USDT:USDT",
  baseAsset: "ETH",
};

const SOL_PERP: Instrument = {
  ...BTC_PERP,
  instrumentId: "BINANCE:SOL-USDT-PERP",
  symbol: "SOL/USDT:USDT",
  baseAsset: "SOL",
};

const AVAX_PERP: Instrument = {
  ...BTC_PERP,
  instrumentId: "BINANCE:AVAX-USDT-PERP",
  symbol: "AVAX/USDT:USDT",
  baseAsset: "AVAX",
};

const BTC_USDC_SPOT: Instrument = {
  instrumentId: "BINANCE:BTC-USDC-SPOT",
  venue: "binance",
  symbol: "BTC/USDC",
  baseAsset: "BTC",
  quoteAsset: "USDC",
  contractType: "spot",
  priceTick: assertDecimalStr("0.1"),
  qtyStep: assertDecimalStr("0.001"),
  priceScale: 1,
  qtyScale: 3,
  active: true,
};

const BTC_USDT_SPOT: Instrument = {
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

function makeCatalog(getList: () => readonly Instrument[]): InstrumentCatalog {
  return {
    get: (id) => getList().find((inst) => inst.instrumentId === id) ?? null,
    findBySymbol: (venue, symbol) =>
      getList().find((inst) => inst.venue === venue && inst.symbol === symbol) ?? null,
    list: () => getList(),
  };
}

function makePlan(overrides: Partial<TradePlanPayload> = {}): TradePlanPayload {
  return {
    subAccountId: overrides.subAccountId ?? "live-w6b",
    instrumentId: overrides.instrumentId ?? BTC_PERP.instrumentId,
    direction: overrides.direction ?? "long",
    entryType: overrides.entryType ?? "LIMIT",
    entryPrice: overrides.entryPrice ?? assertDecimalStr("100"),
    stopLossPrice: overrides.stopLossPrice ?? assertDecimalStr("90"),
    takeProfitTargets: overrides.takeProfitTargets ?? [
      { price: assertDecimalStr("130"), ratioPct: assertDecimalStr("100") },
    ],
    sizingMode: overrides.sizingMode ?? "fixed_qty",
    fixedQty: overrides.fixedQty ?? assertDecimalStr("10"),
    marginMode: overrides.marginMode ?? "isolated",
    leverage: overrides.leverage ?? 5,
    validUntilTs: overrides.validUntilTs ?? 1_700_000_060_000,
    ...overrides,
  };
}

function makeBar(
  instrumentId: string,
  timeframe: Timeframe,
  tsEvent: number,
  price: number,
  takerBuyQuoteRatio = 0.5,
): BarRecord {
  const px = assertDecimalStr(String(price));
  const quoteVol = price * 10;
  return {
    instrumentId,
    timeframe,
    tsEvent,
    tsAvailable: tsEvent,
    revision: 0,
    open: px,
    high: assertDecimalStr(String(price + 1)),
    low: assertDecimalStr(String(price - 1)),
    close: px,
    volume: assertDecimalStr("10"),
    quoteVolume: assertDecimalStr(String(quoteVol)),
    takerBuyVolume: assertDecimalStr(String(10 * takerBuyQuoteRatio)),
    takerBuyQuoteVolume: assertDecimalStr(String(quoteVol * takerBuyQuoteRatio)),
    isClosed: true,
  };
}

function createLiveTestEngine(opts: {
  dbPath: string;
  clock: () => number;
  adapter: ExecutionVenuePort;
  anomalies?: AnomalyReportInput[];
  allowLiveTrading?: boolean;
}) {
  const eventStream = new CoreEventStreamImpl();
  const anomalies = opts.anomalies ?? [];
  const engine = new ExecutionEngine({
    eventStream,
    ledgerDbPath: opts.dbPath,
    now: opts.clock,
    initialMode: "ACTIVE",
    instrumentCatalog: makeCatalog(() => [BTC_PERP, ETH_PERP, SOL_PERP, AVAX_PERP, BTC_USDC_SPOT, BTC_USDT_SPOT]),
    healthReader: NOOP_HEALTH_READER,
    healthReporter: {
      reportAnomaly: (input) => {
        anomalies.push(input);
      },
      resolveAnomaly: () => {},
      recordComponentCheck: () => {},
    },
    allowLiveTrading: opts.allowLiveTrading ?? true,
  });
  engine.registerVenueAdapter("live-w6b", opts.adapter);
  engines.push(engine);
  return { engine, anomalies };
}

describe("Wave 6B remediation regressions", () => {
  it("H10: books pre-cancel partial fill (3@100) before releasing remainder on CANCEL_ENTRY, CLOSE_ALL, and direct cancelOrder; retains UNKNOWN on invalid fill data", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "h10.db");
    let clock = 1_700_000_000_000;
    const anomalies: AnomalyReportInput[] = [];
    const queryMap = new Map<string, VenueOrderSnapshot | null>();
    let cancelMode: "timeout" | "cancelled_ok" = "timeout";

    const liveAdapter: ExecutionVenuePort = {
      venue: "binance",
      isLive: true,
      submitOrder: async (req) => ({
        clientOrderId: req.clientOrderId,
        exchangeOrderId: `ex-${req.clientOrderId}`,
        status: "OPEN",
        filledQty: assertDecimalStr("0"),
        fee: assertDecimalStr("0"),
        feeAsset: "USDT",
        isMaker: true,
        tsUtc: clock,
      }),
      cancelOrder: async (p) => {
        if (cancelMode === "timeout") {
          throw new Error("cancel network timeout");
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
      queryOrder: async (p) => queryMap.get(p.clientOrderId) ?? null,
      queryOpenOrders: async () => [],
      queryOpenAlgoOrders: async () => [],
      queryPositions: async () => [],
      queryBalances: async () => [
        {
          asset: "USDT",
          walletBalance: assertDecimalStr("10000"),
          available: assertDecimalStr("10000"),
          unrealizedPnl: assertDecimalStr("0"),
        },
      ],
    };

    const { engine } = createLiveTestEngine({ dbPath, clock: () => clock, adapter: liveAdapter, anomalies });
    await engine.upsertSubAccount(createDefaultSubAccountConfig("live-w6b", clock, { mode: "live", initialBalance: assertDecimalStr("10000") }));

    // Case 1: CANCEL_ENTRY times out -> UNKNOWN; venue reports CANCELLED with filledQty=3@100
    const risk1 = await engine.evaluateRisk({
      plan: makePlan({
        instrumentId: BTC_PERP.instrumentId,
        fixedQty: assertDecimalStr("10"),
        validUntilTs: clock + 60_000,
      }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("100"),
    });
    if (risk1.status !== "ALLOW" || !risk1.approvedPlan) throw new Error("expected ALLOW");
    const plan1 = risk1.approvedPlan;
    const opened1 = await engine.submitApprovedPlan(plan1);
    const entry1 = opened1.order;
    const cancel1 = await engine.intervene({
      commandId: "cmd-h10-cancel-entry",
      subAccountId: "live-w6b",
      roundId: opened1.round.roundId,
      kind: "CANCEL_ENTRY",
      basedOnLedgerSeq: engine.ledger.getCurrentSeq(),
      actorId: "human-1",
      tsUtc: clock + 100,
    });
    expect(cancel1.message).toContain("INTERVENTION_UNKNOWN");

    queryMap.set(entry1.clientOrderId, {
      clientOrderId: entry1.clientOrderId,
      exchangeOrderId: entry1.exchangeOrderId,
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
      updatedTs: clock + 200,
    });

    await engine.reconcileWithVenue("live-w6b", "manual");
    const ord1After = engine.ledger.getOrder(entry1.orderId)!;
    const round1After = engine.ledger.getRound(opened1.round.roundId)!;
    expect(ord1After.status).toBe("CANCELLED");
    expect(ord1After.filledQty).toBe("3");
    expect(ord1After.avgFillPrice).toBe("100");
    expect(round1After.currentQty).toBe("3");
    expect(round1After.status).toBe("ACTIVE_UNPROTECTED");
    expect(round1After.venueStopOrderId).toBeUndefined();
    expect(Number(round1After.lockedMargin)).toBeGreaterThan(0);
    expect(engine.mode).toBe("LATCHED_STOP");
    expect(anomalies.some((a) => a.code === "UNPROTECTED_POSITION_STOP_MISSING" && a.severity === "critical")).toBe(true);
    expect(engine.ledger.getTransfer(`pend-${plan1.planId}`)?.status).toBe("void");
    expect(engine.ledger.verifyAllTransfersBalanced().globalSum).toBe("0");

    // Case 2: CLOSE_ALL on unfilled round times out; venue reports CANCELLED with filledQty=3@100 -> REJECTED + booked + ACTIVE_UNPROTECTED
    const dir2 = makeTempDir();
    const { engine: eng2, anomalies: anom2 } = createLiveTestEngine({
      dbPath: path.join(dir2, "h10-c2.db"),
      clock: () => clock,
      adapter: liveAdapter,
    });
    await eng2.upsertSubAccount(createDefaultSubAccountConfig("live-w6b", clock, { mode: "live", initialBalance: assertDecimalStr("10000") }));
    const risk2 = await eng2.evaluateRisk({
      plan: makePlan({
        instrumentId: ETH_PERP.instrumentId,
        fixedQty: assertDecimalStr("10"),
        validUntilTs: clock + 60_000,
      }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("100"),
    });
    if (risk2.status !== "ALLOW" || !risk2.approvedPlan) throw new Error("expected ALLOW");
    const plan2 = risk2.approvedPlan;
    const opened2 = await eng2.submitApprovedPlan(plan2);
    const entry2 = opened2.order;
    await eng2.intervene({
      commandId: "cmd-h10-close-all",
      subAccountId: "live-w6b",
      roundId: opened2.round.roundId,
      kind: "CLOSE_ALL",
      basedOnLedgerSeq: eng2.ledger.getCurrentSeq(),
      actorId: "human-1",
      tsUtc: clock + 300,
    });
    queryMap.set(entry2.clientOrderId, {
      clientOrderId: entry2.clientOrderId,
      exchangeOrderId: entry2.exchangeOrderId,
      instrumentId: ETH_PERP.instrumentId,
      symbol: ETH_PERP.symbol,
      side: "BUY",
      type: "LIMIT",
      isAlgo: false,
      status: "CANCELLED",
      qty: assertDecimalStr("10"),
      filledQty: assertDecimalStr("3"),
      avgFillPrice: assertDecimalStr("100"),
      reduceOnly: false,
      updatedTs: clock + 400,
    });
    await eng2.reconcileWithVenue("live-w6b", "manual");
    const round2After = eng2.ledger.getRound(opened2.round.roundId)!;
    expect(round2After.currentQty).toBe("3");
    expect(round2After.status).toBe("ACTIVE_UNPROTECTED");
    expect(eng2.ledger.getInterventionIntent("cmd-h10-close-all")?.phase).toBe("REJECTED");
    expect(eng2.mode).toBe("LATCHED_STOP");
    expect(anom2.some((a) => a.code === "UNPROTECTED_POSITION_STOP_MISSING" && a.severity === "critical")).toBe(true);

    // Case 3: CANCEL_ENTRY recovery with CANCELLED + filledQty=3 WITHOUT avgFillPrice -> remains UNKNOWN & pending reserve NOT voided
    const dir3 = makeTempDir();
    const { engine: eng3 } = createLiveTestEngine({
      dbPath: path.join(dir3, "h10-c3.db"),
      clock: () => clock,
      adapter: liveAdapter,
    });
    await eng3.upsertSubAccount(createDefaultSubAccountConfig("live-w6b", clock, { mode: "live", initialBalance: assertDecimalStr("10000") }));
    const risk3 = await eng3.evaluateRisk({
      plan: makePlan({
        instrumentId: SOL_PERP.instrumentId,
        fixedQty: assertDecimalStr("10"),
        validUntilTs: clock + 60_000,
      }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("100"),
    });
    if (risk3.status !== "ALLOW" || !risk3.approvedPlan) throw new Error("expected ALLOW");
    const plan3 = risk3.approvedPlan;
    const opened3 = await eng3.submitApprovedPlan(plan3);
    const entry3 = opened3.order;
    await eng3.intervene({
      commandId: "cmd-h10-invalid-fill",
      subAccountId: "live-w6b",
      roundId: opened3.round.roundId,
      kind: "CANCEL_ENTRY",
      basedOnLedgerSeq: eng3.ledger.getCurrentSeq(),
      actorId: "human-1",
      tsUtc: clock + 500,
    });
    queryMap.set(entry3.clientOrderId, {
      clientOrderId: entry3.clientOrderId,
      exchangeOrderId: entry3.exchangeOrderId,
      instrumentId: SOL_PERP.instrumentId,
      symbol: SOL_PERP.symbol,
      side: "BUY",
      type: "LIMIT",
      isAlgo: false,
      status: "CANCELLED",
      qty: assertDecimalStr("10"),
      filledQty: assertDecimalStr("3"),
      reduceOnly: false,
      updatedTs: clock + 600,
    });
    await eng3.reconcileWithVenue("live-w6b", "manual");
    expect(eng3.ledger.getOrder(entry3.orderId)?.status).toBe("UNKNOWN");
    expect(eng3.ledger.getInterventionIntent("cmd-h10-invalid-fill")?.phase).toBe("UNKNOWN");
    expect(eng3.ledger.getTransfer(`pend-${plan3.planId}`)?.status).toBe("pending");

    // Case 4: Direct cancelOrder returns cancelled=true on live adapter, queryOrder reports CANCELLED with 3@100 -> fill booked before releasing remainder
    cancelMode = "cancelled_ok";
    const dir4 = makeTempDir();
    const { engine: eng4 } = createLiveTestEngine({
      dbPath: path.join(dir4, "h10-c4.db"),
      clock: () => clock,
      adapter: liveAdapter,
    });
    await eng4.upsertSubAccount(createDefaultSubAccountConfig("live-w6b", clock, { mode: "live", initialBalance: assertDecimalStr("10000") }));
    const risk4 = await eng4.evaluateRisk({
      plan: makePlan({
        instrumentId: AVAX_PERP.instrumentId,
        fixedQty: assertDecimalStr("10"),
        validUntilTs: clock + 60_000,
      }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("100"),
    });
    if (risk4.status !== "ALLOW" || !risk4.approvedPlan) throw new Error("expected ALLOW");
    const plan4 = risk4.approvedPlan;
    const opened4 = await eng4.submitApprovedPlan(plan4);
    const entry4 = opened4.order;
    queryMap.set(entry4.clientOrderId, {
      clientOrderId: entry4.clientOrderId,
      exchangeOrderId: entry4.exchangeOrderId,
      instrumentId: AVAX_PERP.instrumentId,
      symbol: AVAX_PERP.symbol,
      side: "BUY",
      type: "LIMIT",
      isAlgo: false,
      status: "CANCELLED",
      qty: assertDecimalStr("10"),
      filledQty: assertDecimalStr("3"),
      avgFillPrice: assertDecimalStr("100"),
      reduceOnly: false,
      updatedTs: clock + 700,
    });
    await eng4.intervene({
      commandId: "cmd-h10-direct-cancel",
      subAccountId: "live-w6b",
      roundId: opened4.round.roundId,
      kind: "CANCEL_ENTRY",
      basedOnLedgerSeq: eng4.ledger.getCurrentSeq(),
      actorId: "human-1",
      tsUtc: clock + 700,
    });
    const ord4After = eng4.ledger.getOrder(entry4.orderId)!;
    const round4After = eng4.ledger.getRound(opened4.round.roundId)!;
    expect(ord4After.status).toBe("CANCELLED");
    expect(ord4After.filledQty).toBe("3");
    expect(round4After.currentQty).toBe("3");
    expect(round4After.status).toBe("ACTIVE_PROTECTED");
    expect(round4After.venueStopOrderId).toBeDefined();
    expect(eng4.ledger.getTransfer(`pend-${plan4.planId}`)?.status).toBe("void");
    expect(eng4.ledger.verifyAllTransfersBalanced().globalSum).toBe("0");
  });

  it("H11: OKX queryOrder treats sCode='0' as valid, enforces instId/identity/size/state invariants, and validates queryOpenAlgoOrders", async () => {
    const responses = new Map<string, unknown>();
    let pendingConditional: Record<string, unknown>[] = [];
    let pendingTrigger: Record<string, unknown>[] = [];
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
            JSON.stringify({ code: "0", data: ordType === "conditional" ? pendingConditional : pendingTrigger }),
            { status: 200 },
          );
        }
        const key = url.searchParams.get("clOrdId") ?? url.searchParams.get("algoClOrdId") ?? "";
        return new Response(JSON.stringify({ code: "0", data: responses.get(key) }), { status: 200 });
      },
    });

    // sCode="0" is valid success
    responses.set("scode-zero", [
      {
        sCode: "0",
        instId: "BTC-USDT-SWAP",
        ordId: "o-1",
        clOrdId: "scode-zero",
        state: "live",
        sz: "10",
        accFillSz: "0",
        side: "buy",
        ordType: "limit",
      },
    ]);
    const ok = await adapter.queryOrder({ instrument: OKX_BTC_PERP, clientOrderId: "scode-zero" });
    expect(ok?.status).toBe("OPEN");
    expect(ok?.qty).toBe("0.1");

    // instId mismatch rejected
    responses.set("eth-row", [
      {
        instId: "ETH-USDT-SWAP",
        algoId: "42",
        algoClOrdId: "eth-row",
        state: "live",
        sz: "10",
      },
    ]);
    await expect(
      adapter.queryOrder({ instrument: OKX_BTC_PERP, clientOrderId: "eth-row", isAlgo: true }),
    ).rejects.toThrow(/instId mismatch/);

    // Missing algoClOrdId with arbitrary algoId="42" rejected when no algoOrderId supplied
    responses.set("c", [
      {
        instId: "BTC-USDT-SWAP",
        algoId: "42",
        side: "sell",
        slTriggerPx: "49000",
        state: "live",
        sz: "10",
      },
    ]);
    await expect(
      adapter.queryOrder({ instrument: OKX_BTC_PERP, clientOrderId: "c", isAlgo: true }),
    ).rejects.toThrow(/lacks exact clientOrderId or expected venue ID match/);

    // Succeeds when caller explicitly passed expected algoOrderId="42"
    const matchedByVenueId = await adapter.queryOrder({
      instrument: OKX_BTC_PERP,
      clientOrderId: "c",
      algoOrderId: "42",
      isAlgo: true,
    });
    expect(matchedByVenueId?.algoOrderId).toBe("42");

    // sz="0" rejected
    responses.set("sz-zero", [
      {
        instId: "BTC-USDT-SWAP",
        algoId: "42",
        algoClOrdId: "sz-zero",
        side: "sell",
        slTriggerPx: "49000",
        state: "live",
        sz: "0",
      },
    ]);
    await expect(
      adapter.queryOrder({ instrument: OKX_BTC_PERP, clientOrderId: "sz-zero", isAlgo: true }),
    ).rejects.toThrow(/non-positive sz/);

    // FILLED with 3/10 rejected (both algo & regular)
    responses.set("algo-filled-partial", [
      {
        instId: "BTC-USDT-SWAP",
        algoId: "42",
        algoClOrdId: "algo-filled-partial",
        side: "sell",
        slTriggerPx: "49000",
        state: "filled",
        sz: "10",
        actualSz: "3",
        actualPx: "100",
      },
    ]);
    await expect(
      adapter.queryOrder({ instrument: OKX_BTC_PERP, clientOrderId: "algo-filled-partial", isAlgo: true }),
    ).rejects.toThrow(/inconsistent state=FILLED/);

    responses.set("reg-filled-partial", [
      {
        instId: "BTC-USDT-SWAP",
        ordId: "o2",
        clOrdId: "reg-filled-partial",
        state: "filled",
        sz: "10",
        accFillSz: "3",
        avgPx: "100",
      },
    ]);
    await expect(
      adapter.queryOrder({ instrument: OKX_BTC_PERP, clientOrderId: "reg-filled-partial" }),
    ).rejects.toThrow(/inconsistent state=FILLED/);

    // OPEN with filledQty > 0 rejected
    responses.set("open-with-fill", [
      {
        instId: "BTC-USDT-SWAP",
        ordId: "o3",
        clOrdId: "open-with-fill",
        state: "live",
        sz: "10",
        accFillSz: "2",
        avgPx: "100",
      },
    ]);
    await expect(
      adapter.queryOrder({ instrument: OKX_BTC_PERP, clientOrderId: "open-with-fill" }),
    ).rejects.toThrow(/inconsistent state=OPEN/);

    // queryOpenAlgoOrders validates instId, sz, triggerPx, ordType, and maps tpTriggerPx-only to TAKE_PROFIT_MARKET
    pendingConditional = [
      {
        algoId: "tp-1",
        algoClOrdId: "tp-cid-1",
        instId: "BTC-USDT-SWAP",
        side: "sell",
        sz: "5",
        tpTriggerPx: "55000",
        reduceOnly: "true",
        state: "live",
      },
    ];
    pendingTrigger = [];
    const tpRows = await adapter.queryOpenAlgoOrders(OKX_BTC_PERP);
    expect(tpRows).toHaveLength(1);
    expect(tpRows[0]?.type).toBe("TAKE_PROFIT_MARKET");
    expect(tpRows[0]?.reduceOnly).toBe(true);

    pendingConditional = [
      {
        algoId: "bad-1",
        algoClOrdId: "bad-cid-1",
        instId: "ETH-USDT-SWAP",
        side: "sell",
        sz: "5",
        slTriggerPx: "49000",
        reduceOnly: "true",
        state: "live",
      },
    ];
    await expect(adapter.queryOpenAlgoOrders(OKX_BTC_PERP)).rejects.toThrow(/instId mismatch/);

    pendingConditional = [
      {
        algoId: "bad-2",
        algoClOrdId: "bad-cid-2",
        instId: "BTC-USDT-SWAP",
        side: "sell",
        sz: "0",
        slTriggerPx: "49000",
        reduceOnly: "true",
        state: "live",
      },
    ];
    await expect(adapter.queryOpenAlgoOrders(OKX_BTC_PERP)).rejects.toThrow(/non-positive sz/);
  });

  it("H12 & N03: pre-binds stopClientOrderId with immutable ts_utc, handles FILLED stop exit, rejects unrelated STOP_MARKET fallback, and sets ACTIVE_UNPROTECTED on missing stop", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "h12-n03.db");
    let clock = 5;
    const anomalies: AnomalyReportInput[] = [];
    let replaceMode: "ok" | "timeout" | "reject_initial" = "ok";
    const queryMap = new Map<string, VenueOrderSnapshot | null>();
    let openAlgos: VenueOrderSnapshot[] = [];

    const liveAdapter: ExecutionVenuePort = {
      venue: "binance",
      isLive: true,
      submitOrder: async (req) => ({
        clientOrderId: req.clientOrderId,
        exchangeOrderId: `ex-${req.clientOrderId}`,
        status: "FILLED",
        filledQty: req.qty,
        avgFillPrice: assertDecimalStr("100"),
        fee: assertDecimalStr("0"),
        feeAsset: "USDT",
        isMaker: false,
        tsUtc: clock,
      }),
      cancelOrder: async (p) => ({ clientOrderId: p.clientOrderId, cancelled: true, tsUtc: clock }),
      replaceStopOrder: async (p) => {
        if (replaceMode === "reject_initial") {
          const err = new Error("stop rejected by venue") as Error & { definiteReject: boolean };
          err.definiteReject = true;
          throw err;
        }
        if (replaceMode === "timeout") {
          throw new Error("stop replace timeout");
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
      queryOrder: async (p) => queryMap.get(p.clientOrderId) ?? null,
      queryOpenOrders: async () => [],
      queryOpenAlgoOrders: async () => openAlgos,
      queryPositions: async () => [],
      queryBalances: async () => [
        {
          asset: "USDT",
          walletBalance: assertDecimalStr("10000"),
          available: assertDecimalStr("10000"),
          unrealizedPnl: assertDecimalStr("0"),
        },
      ],
    };

    const { engine } = createLiveTestEngine({ dbPath, clock: () => clock, adapter: liveAdapter, anomalies });
    await engine.upsertSubAccount(createDefaultSubAccountConfig("live-w6b", clock, { mode: "live", initialBalance: assertDecimalStr("10000") }));

    // 1. Initial stop rejection sets ACTIVE_UNPROTECTED (still visible in activeOnly) and latches LATCHED_STOP
    replaceMode = "reject_initial";
    const riskInit = await engine.evaluateRisk({
      plan: makePlan({ entryType: "MARKET", fixedQty: assertDecimalStr("3"), validUntilTs: clock + 60_000 }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("100"),
    });
    if (riskInit.status !== "ALLOW" || !riskInit.approvedPlan) throw new Error("expected ALLOW");
    const openedFail = await engine.submitApprovedPlan(riskInit.approvedPlan);
    expect(openedFail.round.status).toBe("ACTIVE_UNPROTECTED");
    expect(openedFail.round.venueStopOrderId).toBeUndefined();
    expect(engine.mode).toBe("LATCHED_STOP");
    expect(engine.ledger.listRounds({ activeOnly: true }).some((r) => r.roundId === openedFail.round.roundId)).toBe(true);

    // Risk-reducing intervention still allowed on ACTIVE_UNPROTECTED
    const closeUnprot = await engine.intervene({
      commandId: "cmd-close-unprot",
      subAccountId: "live-w6b",
      roundId: openedFail.round.roundId,
      kind: "CLOSE_ALL",
      basedOnLedgerSeq: engine.ledger.getCurrentSeq(),
      actorId: "human-1",
      tsUtc: clock + 1,
    });
    expect(closeUnprot.status).toBe("APPLIED");
    expect(engine.ledger.getRound(openedFail.round.roundId)?.status).toBe("CLOSED");

    await engine.releaseLatchingStop("human-1", "HUMAN");
    await engine.setMode("ACTIVE", "human-1", "resume", "HUMAN");
    anomalies.length = 0;

    // 2. N03: pre-bound stopClientOrderId + immutable ts_utc survives outcomeTs > createdTs and missing local order row
    replaceMode = "ok";
    const riskN03 = await engine.evaluateRisk({
      plan: makePlan({ entryType: "MARKET", fixedQty: assertDecimalStr("3"), validUntilTs: clock + 60_000 }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("100"),
    });
    if (riskN03.status !== "ALLOW" || !riskN03.approvedPlan) throw new Error("expected ALLOW");
    const openedN03 = await engine.submitApprovedPlan(riskN03.approvedPlan);
    const prevStopOrd = engine.ledger.listOrders({ roundId: openedN03.round.roundId, activeOnly: true }).find((o) => o.purpose === "HARD_STOP")!;

    replaceMode = "timeout";
    clock = 6; // outcomeTs=6 > intent/order createdTs=5
    await engine.intervene({
      commandId: "cmd-n03-tighten",
      subAccountId: "live-w6b",
      roundId: openedN03.round.roundId,
      kind: "TIGHTEN_STOP",
      newStopLossPrice: assertDecimalStr("95"),
      basedOnLedgerSeq: engine.ledger.getCurrentSeq(),
      actorId: "human-1",
      tsUtc: 5,
    });
    const intentN03 = engine.ledger.getInterventionIntent("cmd-n03-tighten")!;
    expect(intentN03.tsUtc).toBe(5); // immutable original ts_utc
    expect(intentN03.updatedTs).toBe(6); // separate updated_ts
    expect(intentN03.action?.stopClientOrderId).toBeDefined();
    expect(intentN03.action?.previousStopClientOrderId).toBe(prevStopOrd.clientOrderId);
    expect(intentN03.action?.previousVenueStopOrderId).toBe(openedN03.round.venueStopOrderId);

    const boundStopCid = intentN03.action!.stopClientOrderId!;
    queryMap.set(boundStopCid, {
      clientOrderId: boundStopCid,
      algoOrderId: "algo-recovered-n03",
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
      updatedTs: 7,
    });
    // Simulate crash window where local order row wasn't persisted yet
    const ledgerDb = (engine.ledger as unknown as { db: { prepare: (s: string) => { run: (...a: unknown[]) => void } } }).db;
    ledgerDb.prepare("DELETE FROM execution_orders WHERE client_order_id = ?").run(boundStopCid);
    // Insert unrelated newer HARD_STOP order to prove timestamp fallback is NOT used
    engine.ledger.saveOrder({
      ...prevStopOrd,
      orderId: "ord-unrelated-newer",
      clientOrderId: "unrelated-newer-cid",
      createdTs: 100,
      updatedTs: 100,
      status: "CANCELLED",
    });

    await engine.reconcileWithVenue("live-w6b", "manual");
    const roundN03After = engine.ledger.getRound(openedN03.round.roundId)!;
    expect(roundN03After.venueStopOrderId).toBe("algo-recovered-n03");
    expect(roundN03After.status).toBe("ACTIVE_PROTECTED");
    expect(engine.ledger.getInterventionIntent("cmd-n03-tighten")?.phase).toBe("APPLIED");

    // 3. H12: FILLED stop books exit fill and closes round instead of treating filled stop as active protection
    clock = 10;
    replaceMode = "timeout";
    await engine.intervene({
      commandId: "cmd-h12-filled-stop",
      subAccountId: "live-w6b",
      roundId: openedN03.round.roundId,
      kind: "TIGHTEN_STOP",
      newStopLossPrice: assertDecimalStr("97"),
      basedOnLedgerSeq: engine.ledger.getCurrentSeq(),
      actorId: "human-1",
      tsUtc: 10,
    });
    const filledStopCid = engine.ledger.getInterventionIntent("cmd-h12-filled-stop")!.action!.stopClientOrderId!;
    queryMap.set(filledStopCid, {
      clientOrderId: filledStopCid,
      algoOrderId: "algo-filled-stop",
      instrumentId: BTC_PERP.instrumentId,
      symbol: BTC_PERP.symbol,
      side: "SELL",
      type: "STOP_MARKET",
      isAlgo: true,
      status: "FILLED",
      qty: assertDecimalStr("3"),
      filledQty: assertDecimalStr("3"),
      avgFillPrice: assertDecimalStr("97"),
      stopPrice: assertDecimalStr("97"),
      reduceOnly: true,
      updatedTs: 11,
    });
    await engine.reconcileWithVenue("live-w6b", "manual");
    const roundAfterStopFill = engine.ledger.getRound(openedN03.round.roundId)!;
    const stopOrdAfterFill = engine.ledger.listOrders({ roundId: openedN03.round.roundId }).find((o) => o.clientOrderId === filledStopCid)!;
    expect(stopOrdAfterFill.status).toBe("FILLED");
    expect(stopOrdAfterFill.filledQty).toBe("3");
    expect(roundAfterStopFill.currentQty).toBe("0");
    expect(roundAfterStopFill.status).toBe("CLOSED");
    expect(roundAfterStopFill.venueStopOrderId).toBeUndefined();

    // 4. H12: absent replacement stop + unrelated STOP_MARKET on same symbol does NOT count as protection -> ACTIVE_UNPROTECTED + LATCHED_STOP
    const dirUnrel = makeTempDir();
    const { engine: engUnrel, anomalies: anomUnrel } = createLiveTestEngine({
      dbPath: path.join(dirUnrel, "h12-unrel.db"),
      clock: () => clock,
      adapter: liveAdapter,
    });
    await engUnrel.upsertSubAccount(createDefaultSubAccountConfig("live-w6b", clock, { mode: "live", initialBalance: assertDecimalStr("10000") }));
    replaceMode = "ok";
    const riskUnrel = await engUnrel.evaluateRisk({
      plan: makePlan({ entryType: "MARKET", fixedQty: assertDecimalStr("3"), validUntilTs: clock + 60_000 }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("100"),
    });
    if (riskUnrel.status !== "ALLOW" || !riskUnrel.approvedPlan) throw new Error("expected ALLOW");
    const openedUnrel = await engUnrel.submitApprovedPlan(riskUnrel.approvedPlan);
    replaceMode = "timeout";
    clock = 20;
    await engUnrel.intervene({
      commandId: "cmd-h12-unrelated",
      subAccountId: "live-w6b",
      roundId: openedUnrel.round.roundId,
      kind: "TIGHTEN_STOP",
      newStopLossPrice: assertDecimalStr("95"),
      basedOnLedgerSeq: engUnrel.ledger.getCurrentSeq(),
      actorId: "human-1",
      tsUtc: 20,
    });
    const missingStopCid = engUnrel.ledger.getInterventionIntent("cmd-h12-unrelated")!.action!.stopClientOrderId!;
    queryMap.set(missingStopCid, null);
    openAlgos = [
      {
        clientOrderId: "some-other-round-stop",
        algoOrderId: "algo-unrelated",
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
        updatedTs: 21,
      },
    ];
    await engUnrel.reconcileWithVenue("live-w6b", "manual");
    const roundUnrelAfter = engUnrel.ledger.getRound(openedUnrel.round.roundId)!;
    expect(roundUnrelAfter.status).toBe("ACTIVE_UNPROTECTED");
    expect(roundUnrelAfter.venueStopOrderId).toBeUndefined();
    expect(engUnrel.mode).toBe("LATCHED_STOP");
    expect(anomUnrel.some((a) => a.code === "UNPROTECTED_POSITION_STOP_MISSING" && a.severity === "critical")).toBe(true);
  });

  it("H16: snapshot replay preserves frozen paired BTC-USDC (P) counterpart and all 4 frozen rows even after BTC-USDT (P2) is added to the catalog", async () => {
    const dir = makeTempDir();
    let catalogList: readonly Instrument[] = [BTC_PERP, BTC_USDC_SPOT];
    const cutoffTs = 1_700_000_000_000;
    const snapshots = new Map<string, EvidenceSnapshot>();
    const views = new Map<string, PointInTimeView>();
    const frozenBarsByInstTf = new Map<string, readonly BarRecord[]>([
      [`${BTC_PERP.instrumentId}|15m`, [makeBar(BTC_PERP.instrumentId, "15m", cutoffTs, 50_000)]],
      [`${BTC_PERP.instrumentId}|1h`, [makeBar(BTC_PERP.instrumentId, "1h", cutoffTs, 50_000)]],
      [`${BTC_PERP.instrumentId}|4h`, [makeBar(BTC_PERP.instrumentId, "4h", cutoffTs, 50_000)]],
      [`${BTC_PERP.instrumentId}|1d`, [makeBar(BTC_PERP.instrumentId, "1d", cutoffTs, 50_000)]],
      [`${BTC_USDC_SPOT.instrumentId}|15m`, [makeBar(BTC_USDC_SPOT.instrumentId, "15m", cutoffTs, 49_990, 0.9)]],
      [`${BTC_USDC_SPOT.instrumentId}|1h`, [makeBar(BTC_USDC_SPOT.instrumentId, "1h", cutoffTs, 49_990, 0.9)]],
      [`${BTC_USDC_SPOT.instrumentId}|4h`, [makeBar(BTC_USDC_SPOT.instrumentId, "4h", cutoffTs, 49_990, 0.9)]],
      [`${BTC_USDC_SPOT.instrumentId}|1d`, [makeBar(BTC_USDC_SPOT.instrumentId, "1d", cutoffTs, 49_990, 0.9)]],
    ]);

    const dataFoundation: DataFoundationPort = {
      instruments: makeCatalog(() => catalogList),
      queryPit: async (options: PitQueryOptions): Promise<PointInTimeView> => {
        const inst = catalogList.find((i) => i.instrumentId === options.instrumentId)!;
        return {
          instrument: inst,
          timeframe: options.timeframe,
          cutoffTs: options.cutoffTs,
          bars: frozenBarsByInstTf.get(`${options.instrumentId}|${options.timeframe}`) ?? [],
          derivatives: [],
        };
      },
      freezeEvidenceSnapshot: async (
        opts: PitQueryOptions,
        reason: SnapshotReason,
        freezeOptions?: FreezeEvidenceSnapshotOptions,
      ): Promise<EvidenceSnapshot> => {
        const inst = catalogList.find((i) => i.instrumentId === opts.instrumentId)!;
        const bars = frozenBarsByInstTf.get(`${opts.instrumentId}|${opts.timeframe}`) ?? [];
        const pluginContext: PointInTimeView = {
          instrument: inst,
          timeframe: opts.timeframe,
          cutoffTs: opts.cutoffTs,
          bars,
          derivatives: [],
        };
        const snapshotId = "snap-h16-p-vs-p2";
        const snap: EvidenceSnapshot = {
          snapshotId,
          reason,
          instrumentId: pluginContext.instrument.instrumentId,
          timeframe: pluginContext.timeframe,
          cutoffTs: pluginContext.cutoffTs,
          sha256: "a".repeat(64),
          barCount: pluginContext.bars.length,
          derivativeCount: pluginContext.derivatives.length,
          createdTs: cutoffTs,
          ...(freezeOptions?.pairedSpotInstrumentId ? { pairedSpotInstrumentId: freezeOptions.pairedSpotInstrumentId } : {}),
          ...(freezeOptions?.pairedSpotBars ? { pairedSpotBars: freezeOptions.pairedSpotBars } : {}),
          ...(freezeOptions?.frozenExtraTimeframes ? { frozenExtraTimeframes: freezeOptions.frozenExtraTimeframes } : {}),
          view: {
            ...pluginContext,
            ...(freezeOptions?.extraTimeframeBars ? { extraTimeframeBars: freezeOptions.extraTimeframeBars } : {}),
            ...(freezeOptions?.frozenExtraTimeframes ? { frozenExtraTimeframes: freezeOptions.frozenExtraTimeframes } : {}),
            ...(freezeOptions?.pairedSpotInstrumentId ? { pairedSpotInstrumentId: freezeOptions.pairedSpotInstrumentId } : {}),
            ...(freezeOptions?.pairedSpotBars ? { pairedSpotBars: freezeOptions.pairedSpotBars } : {}),
          },
        };
        snapshots.set(snapshotId, snap);
        views.set(snapshotId, snap.view!);
        return snap;
      },
      getEvidenceSnapshot: (id: string) => snapshots.get(id) ?? null,
      loadEvidenceSnapshotView: (id: string) => views.get(id) ?? null,
      subscribeLiveBars: () => () => {},
      subscribeLiveDerivatives: () => () => {},
      subscribeHealthAnomalies: () => () => {},
      getMarketDataHealth: () => [],
      listEvidenceSnapshots: () => Array.from(snapshots.values()),
    } as unknown as DataFoundationPort;

    const core = new DeterministicCore({
      dataFoundation,
      registry: new PluginRegistry(),
      dbPath: path.join(dir, "core.db"),
      healthReader: NOOP_HEALTH_READER,
      healthReporter: { reportAnomaly: () => {}, resolveAnomaly: () => {}, recordComponentCheck: () => {} },
      now: () => cutoffTs,
    });
    cores.push(core);

    const frozen = await core.freezeEvidenceSnapshot(
      {
        instrumentId: BTC_PERP.instrumentId,
        timeframe: "15m",
        cutoffTs,
        limitBars: 10,
        includeDerivatives: false,
        strictCutoff: true,
        localOnly: true,
      },
      "MANUAL_VIEW",
    );
    expect(frozen.pairedSpotInstrumentId).toBe(BTC_USDC_SPOT.instrumentId);
    expect(frozen.pairedSpotBars).toHaveLength(4);

    // Now add exact-match BTC-USDT spot (P2) AFTER freeze without changing snapshot
    catalogList = [BTC_PERP, BTC_USDC_SPOT, BTC_USDT_SPOT];

    const replayed = await core.computeSnapshotReplay(frozen);
    expect(replayed.marketDataSeries?.pairedSpotInstrumentId).toBe(BTC_USDC_SPOT.instrumentId);
    expect(replayed.climateSummary?.pairedSpotInstrumentId).toBe(BTC_USDC_SPOT.instrumentId);
    expect(replayed.marketDataSeries?.points.length).toBeGreaterThan(0);
    expect(replayed.marketDataSeries?.points[0]?.basisBps).toBeDefined();
    expect(
      (replayed.pluginWarnings ?? []).some((w) => w.includes("Missing local paired bars")),
    ).toBe(false);
    // Verify spot/perp roles stay intact when computing replay
    for (const row of replayed.climateSummary?.rows ?? []) {
      expect(row.driver).toBe("spot");
    }
    expect(vi.isMockFunction(dataFoundation.queryPit)).toBe(false);
  });
});
