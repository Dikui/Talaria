import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  NOOP_HEALTH_READER,
  NOOP_HEALTH_REPORTER,
  assertDecimalStr,
  type ArchivePromotionReason,
  type BarRecord,
  type DataFoundationPort,
  type DerivativeRecord,
  type EvidenceSnapshot,
  type FreezeEvidenceSnapshotOptions,
  type Instrument,
  type InstrumentCatalog,
  type PitQueryOptions,
  type PointInTimeView,
  type SnapshotReason,
  type SystemAnomalyRecord,
  type TradePlanPayload,
} from "@talaria/types";
import {
  CoreEventStreamImpl,
  CoreStateStore,
  DeterministicCore,
  ExecutionEngine,
  ExecutionOutbox,
  OkxV5ExecutionAdapter,
  PluginRegistry,
  TwoPhaseLedger,
  VenueAmbiguousError,
  computeAggregatedSignals,
  computeClimateSummary,
  computeMarketDataSeries,
  createDefaultSubAccountConfig,
  makeClientOrderId,
  type ExecutionVenuePort,
} from "../src/index.js";

const tempDirs: string[] = [];
const engines: ExecutionEngine[] = [];
const cores: DeterministicCore[] = [];

function makeTempDir(prefix = "talaria-t06-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cores.length > 0) {
    cores.pop()?.close();
  }
  while (engines.length > 0) {
    engines.pop()?.close();
  }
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

const OKX_BTC_PERP: Instrument = {
  instrumentId: "OKX:BTC-USDT-PERP",
  venue: "okx",
  symbol: "BTC/USDT:USDT",
  baseAsset: "BTC",
  quoteAsset: "USDT",
  contractType: "perpetual",
  priceTick: assertDecimalStr("0.1"),
  qtyStep: assertDecimalStr("0.01"),
  contractSize: assertDecimalStr("0.01"),
  priceScale: 1,
  qtyScale: 2,
  active: true,
};

function makeCatalog(items: readonly Instrument[] = [BTC_PERP, BTC_SPOT]): InstrumentCatalog {
  const byId = new Map(items.map((i) => [i.instrumentId, i]));
  return {
    get: (id) => byId.get(id) ?? null,
    list: () => items,
    findBySymbol: (venue, symbol) =>
      items.find((i) => i.venue === venue && i.symbol === symbol) ?? null,
  };
}

function makeBar(
  instrumentId: string,
  timeframe: BarRecord["timeframe"],
  tsEvent: number,
  open: string,
  high: string,
  low: string,
  close: string,
  options: {
    readonly tsAvailable?: number;
    readonly volume?: string;
    readonly takerBuyVolume?: string;
    readonly isClosed?: boolean;
  } = {},
): BarRecord {
  const isClosed = options.isClosed ?? true;
  return {
    instrumentId,
    timeframe,
    tsEvent,
    tsAvailable: options.tsAvailable ?? tsEvent + 60_000,
    open: assertDecimalStr(open),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr(options.volume ?? "100"),
    ...(options.takerBuyVolume !== undefined
      ? { takerBuyVolume: assertDecimalStr(options.takerBuyVolume) }
      : {}),
    isClosed,
    revision: 1,
  };
}

function makePlan(overrides: Partial<TradePlanPayload> = {}): TradePlanPayload {
  return {
    subAccountId: "paper-default",
    instrumentId: BTC_PERP.instrumentId,
    direction: "long",
    entryType: "LIMIT",
    entryPrice: assertDecimalStr("50000"),
    stopLossPrice: assertDecimalStr("49000"),
    takeProfitTargets: [{ price: assertDecimalStr("53000"), ratioPct: assertDecimalStr("100") }],
    sizingMode: "fixed_qty",
    fixedQty: assertDecimalStr("1"),
    leverage: 10,
    validUntilTs: 1_700_000_600_000,
    ...overrides,
  };
}

function createFakeDf(params: {
  readonly instruments?: readonly Instrument[];
  readonly bars?: readonly BarRecord[];
  readonly derivatives?: readonly DerivativeRecord[];
  readonly onFreeze?: (
    options: PitQueryOptions,
    reason: SnapshotReason,
    freezeOptions?: FreezeEvidenceSnapshotOptions,
  ) => Promise<EvidenceSnapshot> | EvidenceSnapshot;
  readonly onQueryPit?: (options: PitQueryOptions) => void;
  readonly promotions?: Array<{ readonly instrumentId: string; readonly reason: ArchivePromotionReason }>;
}): DataFoundationPort {
  const instruments = params.instruments ?? [BTC_PERP, BTC_SPOT];
  const catalog = makeCatalog(instruments);
  const bars = params.bars ?? [];
  const derivatives = params.derivatives ?? [];
  const archived = new Set<string>();
  const snapshots: EvidenceSnapshot[] = [];

  return {
    instruments: catalog,
    async *subscribeRealtime() {},
    isArchivedInstrument: (id) => archived.has(id),
    promoteToArchivedDataset: async (instrumentId, reason) => {
      archived.add(instrumentId);
      params.promotions?.push({ instrumentId, reason });
      return true;
    },
    async queryPit(options: PitQueryOptions): Promise<PointInTimeView> {
      params.onQueryPit?.(options);
      const inst = catalog.get(options.instrumentId);
      if (!inst) throw new Error(`Unknown ${options.instrumentId}`);
      const visibleBars = bars
        .filter(
          (b) =>
            b.instrumentId === options.instrumentId &&
            b.timeframe === options.timeframe &&
            b.isClosed &&
            b.tsAvailable <= options.cutoffTs,
        )
        .sort((a, b) => a.tsEvent - b.tsEvent)
        .slice(-options.limitBars);
      const visibleDerivs = options.includeDerivatives
        ? derivatives.filter(
            (d) =>
              d.instrumentId === options.instrumentId &&
              d.tsAvailable <= options.cutoffTs,
          )
        : [];
      return {
        instrument: inst,
        timeframe: options.timeframe,
        cutoffTs: options.cutoffTs,
        bars: visibleBars,
        derivatives: visibleDerivs,
      };
    },
    async freezeEvidenceSnapshot(options, reason, freezeOptions) {
      if (params.onFreeze) {
        const res = await params.onFreeze(options, reason, freezeOptions);
        snapshots.push(res);
        return res;
      }
      const view =
        freezeOptions?.evaluatedView ??
        (await this.queryPit(options));
      const snap: EvidenceSnapshot = {
        snapshotId: `snap-${snapshots.length + 1}`,
        instrumentId: options.instrumentId,
        timeframe: options.timeframe,
        cutoffTs: options.cutoffTs,
        reason,
        sha256: "b".repeat(64),
        createdTs: options.cutoffTs,
        barCount: view.bars.length,
        derivativeCount: view.derivatives.length,
        ...(freezeOptions?.pluginContext ? { pluginContext: freezeOptions.pluginContext } : {}),
        view,
      };
      snapshots.push(snap);
      return snap;
    },
    async getEvidenceSnapshot(snapshotId) {
      return snapshots.find((s) => s.snapshotId === snapshotId) ?? null;
    },
  };
}

describe("Ticket 06 — live lock, execution hardening, archive promotion, alerts & sunken analytics", () => {
  it("locks out live trading by default and downgrades persisted live-capable ACTIVE mode on restart", async () => {
    const dbPath = path.join(makeTempDir(), "ledger.sqlite");
    const anomalies: SystemAnomalyRecord[] = [];
    const reporter = {
      ...NOOP_HEALTH_REPORTER,
      reportAnomaly: (a: unknown) => anomalies.push(a as SystemAnomalyRecord),
    };

    const engine = new ExecutionEngine({
      eventStream: new CoreEventStreamImpl(),
      ledgerDbPath: dbPath,
      instrumentCatalog: makeCatalog(),
      now: () => 1_700_000_000_000,
      healthReporter: reporter,
    });
    engines.push(engine);

    expect(() => {
      new ExecutionEngine({
        eventStream: new CoreEventStreamImpl(),
        defaultSubAccount: createDefaultSubAccountConfig("live-def", 1_700_000_000_000, {
          mode: "live",
        }),
      });
    }).toThrow(/LIVE_TRADING_DISABLED/);

    await expect(
      engine.upsertSubAccount(
        createDefaultSubAccountConfig("live-new", 1_700_000_000_000, { mode: "live" }),
      ),
    ).rejects.toThrow(/LIVE_TRADING_DISABLED/);

    // Persist a live active sub-account via direct ledger (simulating upgrade from earlier version)
    engine.ledger.ensureSubAccount(
      createDefaultSubAccountConfig("legacy-live", 1_700_000_000_000, { mode: "live", active: true }),
    );
    engine.close();

    const modeChanges: Array<{ mode: string; reason?: string }> = [];
    const restarted = new ExecutionEngine({
      eventStream: new CoreEventStreamImpl(),
      ledgerDbPath: dbPath,
      instrumentCatalog: makeCatalog(),
      initialMode: "ACTIVE",
      now: () => 1_700_000_001_000,
      healthReporter: reporter,
      onModeChange: (mode, _ts, meta) => modeChanges.push({ mode, reason: meta?.reason }),
    });
    engines.push(restarted);

    expect(restarted.mode).toBe("ANALYSIS_ONLY");
    expect(modeChanges[0]?.mode).toBe("ANALYSIS_ONLY");
    expect(anomalies.some((a) => a.code === "LIVE_TRADING_DISABLED_DOWNGRADE")).toBe(true);

    await expect(
      restarted.setMode("ACTIVE", "human-1", "try activate", "HUMAN"),
    ).rejects.toThrow(/LIVE_TRADING_DISABLED/);

    const denied = await restarted.evaluateRisk({
      plan: makePlan({ subAccountId: "legacy-live" }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    expect(denied).toMatchObject({ status: "DENY", code: "LIVE_TRADING_DISABLED" });
  });

  it("guards setMode('ACTIVE') against concurrent LATCHED_STOP and modeEpoch changes during reconcile", async () => {
    const engine = new ExecutionEngine({
      eventStream: new CoreEventStreamImpl(),
      instrumentCatalog: makeCatalog(),
      initialMode: "ANALYSIS_ONLY",
      allowLiveTrading: true,
      now: () => 1_700_000_000_000,
      healthReader: NOOP_HEALTH_READER,
      defaultSubAccount: createDefaultSubAccountConfig("live-race", 1_700_000_000_000, {
        mode: "live",
        venue: "binance",
      }),
    });
    engines.push(engine);

    let onReconcile: (() => Promise<void>) | null = null;
    engine.setReconcileHandler(async (subAccountId, trigger) => {
      await onReconcile?.();
      return {
        reportId: "rec-race",
        subAccountId,
        venue: "binance",
        trigger,
        status: "MATCHED",
        checkedTs: 1_700_000_000_000,
        venuePositionCount: 0,
        venueOpenOrderCount: 0,
        venueAlgoOrderCount: 0,
        voidedPendingOrders: 0,
        resolvedUnknownOutbox: 0,
        discrepancies: [],
        recommendedMode: "ACTIVE",
      };
    });

    // Case 1: triggerLatchingStop fires mid-reconcile
    onReconcile = async () => {
      await engine.triggerLatchingStop("manual panic", "human-1");
    };
    await expect(
      engine.setMode("ACTIVE", "human-1", "go active", "HUMAN"),
    ).rejects.toThrow(/LATCHED_STOP_ACTIVE/);
    expect(engine.mode).toBe("LATCHED_STOP");

    // Case 2: latched AND released mid-reconcile -> epoch changed
    await engine.releaseLatchingStop("human-1", "HUMAN");
    onReconcile = async () => {
      await engine.triggerLatchingStop("transient panic", "human-1");
      await engine.releaseLatchingStop("human-1", "HUMAN");
    };
    await expect(
      engine.setMode("ACTIVE", "human-1", "go active again", "HUMAN"),
    ).rejects.toThrow(/MODE_TRANSITION_RACE/);
    expect(engine.mode).toBe("ANALYSIS_ONLY");
  });

  it("keeps unfilled partial-fill margin pending-reserved and only refunds remainder on final fill or void", () => {
    const ledger = new TwoPhaseLedger();
    const sub = createDefaultSubAccountConfig("sub-pf", 1_700_000_000_000, {
      initialBalance: assertDecimalStr("1000"),
    });
    ledger.ensureSubAccount(sub);

    ledger.createPendingReserve({
      transferId: "pend-pf",
      subAccountId: "sub-pf",
      venue: "binance",
      asset: "USDT",
      purpose: "ENTRY_RESERVE",
      amount: assertDecimalStr("520"),
      expiresAtTs: 1_700_000_060_000,
      tsUtc: 1_700_000_000_000,
    });

    // Slice 1 fills 200 margin + 1 fee -> 319 MUST remain pending (not refunded to available)
    const slice1 = ledger.postPendingReserve({
      transferId: "pend-pf",
      lockMarginAmount: assertDecimalStr("200"),
      feeAmount: assertDecimalStr("1"),
      keepRemainderPending: true,
      tsUtc: 1_700_000_001_000,
    });
    expect(slice1.status).toBe("pending");
    let snap = ledger.getBalanceSnapshot("sub-pf", "binance", "USDT");
    expect(snap.balances.ASSET_AVAILABLE).toBe("480");
    expect(snap.balances.ASSET_PENDING_RESERVE).toBe("319");
    expect(snap.balances.ASSET_MARGIN_LOCKED).toBe("200");
    expect(snap.balances.EXPENSE_TRADING_FEE).toBe("1");

    // Attempted double-spend above 480 must fail while remainder is pending
    expect(() =>
      ledger.createPendingReserve({
        subAccountId: "sub-pf",
        venue: "binance",
        asset: "USDT",
        purpose: "DOUBLE_SPEND",
        amount: assertDecimalStr("500"),
        expiresAtTs: 1_700_000_060_000,
        tsUtc: 1_700_000_002_000,
      }),
    ).toThrow(/Available balance/);

    // Voiding unfilled remainder refunds ONLY 319, preserving locked 200 and fee 1
    ledger.voidPendingReserve("pend-pf", 1_700_000_003_000, "void");
    snap = ledger.getBalanceSnapshot("sub-pf", "binance", "USDT");
    expect(snap.balances.ASSET_PENDING_RESERVE).toBe("0");
    expect(snap.balances.ASSET_AVAILABLE).toBe("799");
    expect(snap.balances.ASSET_MARGIN_LOCKED).toBe("200");
    expect(ledger.verifyAllTransfersBalanced().globalSum).toBe("0");
    ledger.close();
  });

  it("derives deterministic clientOrderIds, blocks DISPATCHED/UNKNOWN retries, keeps old stop on reject, and dispatches time-stop on live adapter", async () => {
    const cid1 = makeClientOrderId("sl", "rnd-abc", "HARD_STOP", 0);
    const cid2 = makeClientOrderId("sl", "rnd-abc", "HARD_STOP", 0);
    const cid3 = makeClientOrderId("sl", "rnd-abc", "HARD_STOP", 1);
    expect(cid1).toBe(cid2);
    expect(cid1).not.toBe(cid3);
    expect(cid1.length).toBeLessThanOrEqual(28);
    expect(/^[a-z0-9]+$/.test(cid1)).toBe(true);

    // Outbox refuses blind retry when DISPATCHED
    const ledger = new TwoPhaseLedger();
    ledger.ensureSubAccount(createDefaultSubAccountConfig("live-ob", 1_700_000_000_000, { mode: "live" }));
    const outbox = new ExecutionOutbox(ledger, () => 1_700_000_000_000);
    const sampleReq = {
      subAccountId: "live-ob",
      roundId: "rnd-1",
      instrument: BTC_PERP,
      clientOrderId: cid1,
      side: "SELL" as const,
      type: "STOP_MARKET" as const,
      purpose: "HARD_STOP" as const,
      qty: assertDecimalStr("1"),
      stopPrice: assertDecimalStr("49000"),
      reduceOnly: true,
      postOnly: false,
      marginMode: "isolated" as const,
      leverage: 10,
      tsUtc: 1_700_000_000_000,
    };
    const prepared = outbox.prepareAndPersistOrder(sampleReq);
    ledger.upsertOutboxRecord({ ...prepared, status: "DISPATCHED", attempts: 1 });
    await expect(
      outbox.dispatchWithUnknownProtection(sampleReq, async () => {
        throw new Error("should not call");
      }),
    ).rejects.toThrow(VenueAmbiguousError);
    ledger.close();

    // Live ExecutionEngine: replacement stop REJECTED keeps old stop active & venueStopOrderId intact,
    // and processMarketBar dispatches time-stop via live adapter (not paperAdapter)
    let clock = 1_700_000_000_000;
    let stopAttempt = 0;
    const submittedPurposes: string[] = [];
    const liveAdapter: ExecutionVenuePort = {
      venue: "binance",
      isLive: true,
      submitOrder: async (req) => {
        submittedPurposes.push(req.purpose);
        if (req.purpose === "ENTRY" || req.purpose === "TIME_STOP") {
          return {
            clientOrderId: req.clientOrderId,
            exchangeOrderId: `ex-${submittedPurposes.length}`,
            status: "FILLED",
            filledQty: req.qty,
            avgFillPrice: assertDecimalStr("50000"),
            fee: assertDecimalStr("0"),
            feeAsset: "USDT",
            isMaker: false,
            tsUtc: clock,
          };
        }
        return {
          clientOrderId: req.clientOrderId,
          algoOrderId: `tp-${submittedPurposes.length}`,
          status: "OPEN",
          filledQty: assertDecimalStr("0"),
          fee: assertDecimalStr("0"),
          feeAsset: "USDT",
          isMaker: false,
          tsUtc: clock,
        };
      },
      cancelOrder: async (p) => ({ clientOrderId: p.clientOrderId, cancelled: true, tsUtc: clock }),
      replaceStopOrder: async (p) => {
        stopAttempt += 1;
        if (stopAttempt === 1) {
          return {
            clientOrderId: p.newClientOrderId,
            algoOrderId: "algo-old-stop",
            status: "OPEN",
            filledQty: assertDecimalStr("0"),
            fee: assertDecimalStr("0"),
            feeAsset: "USDT",
            isMaker: false,
            tsUtc: clock,
          };
        }
        return {
          clientOrderId: p.newClientOrderId,
          status: "REJECTED",
          filledQty: assertDecimalStr("0"),
          fee: assertDecimalStr("0"),
          feeAsset: "USDT",
          isMaker: false,
          rejectReason: "price out of band",
          tsUtc: clock,
        };
      },
      queryOrder: async () => null,
      queryOpenOrders: async () => [],
      queryOpenAlgoOrders: async () => [],
      queryPositions: async () => [],
      queryBalances: async () => [],
    };

    const engine = new ExecutionEngine({
      eventStream: new CoreEventStreamImpl(),
      instrumentCatalog: makeCatalog(),
      initialMode: "ACTIVE",
      allowLiveTrading: true,
      now: () => clock,
      healthReader: NOOP_HEALTH_READER,
      defaultSubAccount: createDefaultSubAccountConfig("live-eng", clock, {
        mode: "live",
        venue: "binance",
        initialBalance: assertDecimalStr("10000"),
      }),
    });
    engines.push(engine);
    engine.registerVenueAdapter("live-eng", liveAdapter);

    const risk = await engine.evaluateRisk({
      plan: makePlan({
        subAccountId: "live-eng",
        entryType: "MARKET",
        fixedQty: assertDecimalStr("0.1"),
        stopLossPrice: assertDecimalStr("49000"),
        takeProfitTargets: [{ price: assertDecimalStr("53000"), ratioPct: assertDecimalStr("100") }],
        maxHoldingMs: 60_000,
        validUntilTs: clock + 60_000,
      }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    if (risk.status !== "ALLOW" || !risk.approvedPlan) throw new Error("expected ALLOW");
    const opened = await engine.submitApprovedPlan(risk.approvedPlan);
    const initialStopRound = engine.ledger.getRound(opened.round.roundId)!;
    expect(initialStopRound.venueStopOrderId).toBe("algo-old-stop");

    // Attempt tighten stop -> venue REJECTS replacement -> old stop stays OPEN & venueStopOrderId preserved
    await engine.intervene({
      commandId: "cmd-sl-reject",
      subAccountId: "live-eng",
      roundId: opened.round.roundId,
      kind: "TIGHTEN_STOP",
      newStopLossPrice: assertDecimalStr("49500"),
      basedOnLedgerSeq: engine.ledger.getCurrentSeq(),
      actorId: "human-1",
      tsUtc: clock + 1_000,
    });
    const afterRejectRound = engine.ledger.getRound(opened.round.roundId)!;
    expect(afterRejectRound.venueStopOrderId).toBe("algo-old-stop");
    const oldStop = engine.ledger
      .listOrders({ roundId: opened.round.roundId })
      .find((o) => o.algoOrderId === "algo-old-stop");
    expect(oldStop?.status).toBe("OPEN");

    // Advance past maxHoldingMs -> processMarketBar dispatches TIME_STOP via liveAdapter
    clock += 120_000;
    await engine.processMarketBar(
      makeBar(BTC_PERP.instrumentId, "1m", clock - 60_000, "50000", "50100", "49900", "50000", {
        tsAvailable: clock,
      }),
      clock,
    );
    expect(submittedPurposes).toContain("TIME_STOP");
    expect(engine.ledger.getRound(opened.round.roundId)?.status).toBe("CLOSED");
  });

  it("hardens OkxV5ExecutionAdapter: rejects missing data/sCode/MARKET avgPx, rethrows queryOrder errors, and merges conditional+trigger algos", async () => {
    const adapter = new OkxV5ExecutionAdapter({
      apiKey: "k",
      apiSecret: "s",
      passphrase: "p",
      now: () => 1_700_000_000_000,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("/api/v5/trade/order-algo")) {
          return new Response(JSON.stringify({ code: "0", data: [{}] }), { status: 200 });
        }
        if (url.includes("/api/v5/trade/order?")) {
          if (url.includes("missing-51603")) {
            return new Response(JSON.stringify({ code: "51603", msg: "Order does not exist", data: [] }), {
              status: 200,
            });
          }
          throw new Error("ETIMEDOUT");
        }
        if (url.includes("/api/v5/trade/orders-algo-pending?ordType=conditional")) {
          return new Response(
            JSON.stringify({
              code: "0",
              data: [
                {
                  algoId: "a1",
                  algoClOrdId: "cl-1",
                  instId: "BTC-USDT-SWAP",
                  side: "sell",
                  sz: "2",
                  slTriggerPx: "49000",
                  reduceOnly: "true",
                  state: "live",
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes("/api/v5/trade/orders-algo-pending?ordType=trigger")) {
          return new Response(
            JSON.stringify({
              code: "0",
              data: [
                {
                  algoId: "a1",
                  algoClOrdId: "cl-1",
                  instId: "BTC-USDT-SWAP",
                  side: "sell",
                  sz: "2",
                  triggerPx: "49000",
                  reduceOnly: "true",
                  state: "live",
                },
                {
                  algoId: "a2",
                  algoClOrdId: "cl-2",
                  instId: "BTC-USDT-SWAP",
                  side: "buy",
                  sz: "3",
                  triggerPx: "51000",
                  reduceOnly: "false",
                  state: "live",
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({ code: "0", data: [{ ordId: "o1", clOrdId: "c1", sCode: "0" }] }),
          { status: 200 },
        );
      },
    });

    await expect(
      adapter.submitOrder({
        subAccountId: "okx",
        roundId: "r1",
        instrument: OKX_BTC_PERP,
        clientOrderId: "c-market",
        side: "BUY",
        type: "MARKET",
        purpose: "ENTRY",
        qty: assertDecimalStr("0.02"),
        price: assertDecimalStr("50000"),
        reduceOnly: false,
        postOnly: false,
        marginMode: "isolated",
        leverage: 5,
        tsUtc: 1_700_000_000_000,
      }),
    ).rejects.toThrow(/avgFillPrice/);

    await expect(
      adapter.submitOrder({
        subAccountId: "okx",
        roundId: "r1",
        instrument: OKX_BTC_PERP,
        clientOrderId: "c-algo",
        side: "SELL",
        type: "STOP_MARKET",
        purpose: "HARD_STOP",
        qty: assertDecimalStr("0.02"),
        stopPrice: assertDecimalStr("49000"),
        reduceOnly: true,
        postOnly: false,
        marginMode: "isolated",
        leverage: 5,
        tsUtc: 1_700_000_000_000,
      }),
    ).rejects.toThrow(/sCode/);

    expect(
      await adapter.queryOrder({ instrument: OKX_BTC_PERP, clientOrderId: "missing-51603" }),
    ).toBeNull();
    await expect(
      adapter.queryOrder({ instrument: OKX_BTC_PERP, clientOrderId: "timeout-ord" }),
    ).rejects.toThrow(/ETIMEDOUT/);

    const algos = await adapter.queryOpenAlgoOrders(OKX_BTC_PERP);
    expect(algos).toHaveLength(2);
    expect(algos.map((a) => a.algoOrderId).sort()).toEqual(["a1", "a2"]);
  });

  it("separates cold-start valuation cache from getLatestIndependentQuote and computes openRiskR from live equity", async () => {
    const engine = new ExecutionEngine({
      eventStream: new CoreEventStreamImpl(),
      instrumentCatalog: makeCatalog(),
      initialMode: "ACTIVE",
      now: () => 1_700_000_000_000,
      healthReader: NOOP_HEALTH_READER,
      defaultSubAccount: createDefaultSubAccountConfig("paper-eq", 1_700_000_000_000, {
        initialBalance: assertDecimalStr("10000"),
        defaultRUnitPct: assertDecimalStr("1"),
      }),
    });
    engines.push(engine);

    expect(engine.getLatestIndependentQuote(BTC_PERP.instrumentId)).toBeUndefined();

    // evaluateRisk seeds fallback only, NOT independent quote cache
    const risk = await engine.evaluateRisk({
      plan: makePlan({
        subAccountId: "paper-eq",
        entryType: "MARKET",
        fixedQty: assertDecimalStr("0.1"),
        entryPrice: assertDecimalStr("50000"),
        stopLossPrice: assertDecimalStr("49000"),
        takeProfitTargets: [{ price: assertDecimalStr("75000"), ratioPct: assertDecimalStr("100") }],
        validUntilTs: 1_700_000_060_000,
      }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    expect(engine.getLatestIndependentQuote(BTC_PERP.instrumentId)).toBeUndefined();
    expect(engine.getLatestMarketPrice(BTC_PERP.instrumentId)).toBeUndefined();

    if (risk.status !== "ALLOW" || !risk.approvedPlan) throw new Error("expected ALLOW");
    await engine.submitApprovedPlan(risk.approvedPlan);

    // Move price to 60000 -> unrealized PnL = +1000 (live equity ~ 11000 - fees)
    await engine.processMarketBar(
      makeBar(BTC_PERP.instrumentId, "1m", 1_700_000_001_000, "50000", "60000", "50000", "60000", {
        tsAvailable: 1_700_000_002_000,
      }),
      1_700_000_002_000,
    );
    expect(engine.getLatestIndependentQuote(BTC_PERP.instrumentId)).toEqual({
      instrumentId: BTC_PERP.instrumentId,
      price: "60000",
      source: "bar_close",
      tsAvailable: 1_700_000_002_000,
      tsEvent: 1_700_000_001_000,
      timeframe: "1m",
    });

    await engine.processDerivativeRecord({
      instrumentId: BTC_PERP.instrumentId,
      kind: "mark_price",
      value: assertDecimalStr("60050"),
      tsEvent: 1_700_000_003_000,
      tsAvailable: 1_700_000_003_000,
      revision: 0,
    });
    expect(engine.getLatestIndependentQuote(BTC_PERP.instrumentId)).toEqual({
      instrumentId: BTC_PERP.instrumentId,
      price: "60050",
      source: "mark_price",
      tsAvailable: 1_700_000_003_000,
      tsEvent: 1_700_000_003_000,
    });

    const rounds = await engine.listRounds({ subAccountId: "paper-eq", activeOnly: true });
    const entryAvg = Number(rounds[0]!.entryAvgPrice);
    const summary = await engine.getAccountSummary("paper-eq");
    expect(summary).not.toBeNull();
    const expectedOneR = Number(summary!.equity) * 0.01;
    const expectedOpenRiskR = (0.1 * (entryAvg - 49000)) / expectedOneR;
    expect(Number(summary!.openRiskR)).toBeCloseTo(expectedOpenRiskR, 6);
    // Must differ from initialBalance-based risk (102.5 / 100 = 1.025)
    expect(Math.abs(Number(summary!.openRiskR) - (0.1 * (entryAvg - 49000)) / 100)).toBeGreaterThan(0.05);
  });

  it("promotes active PositionRound instruments to 'position_round' and rejects invalid seriesSchema in registry", async () => {
    const promotions: Array<{ instrumentId: string; reason: ArchivePromotionReason }> = [];
    const df = createFakeDf({ promotions });
    const registry = new PluginRegistry({ userPluginsDir: makeTempDir("talaria-up-") });

    expect(() =>
      registry.registerPlugin({
        manifest: {
          id: "indicator.bad-series",
          version: "0.1.0",
          kind: "indicator",
          displayName: "Bad Series",
          paramsSchema: {},
          seriesSchema: {
            x: { label: "X", pane: "invalid-pane" as "price" },
          },
        },
        compute: () => ({}),
      }),
    ).toThrow(TypeError);

    const badDir = path.join(registry.getUserPluginsDir()!, "bad-series");
    mkdirSync(path.join(badDir, "src"), { recursive: true });
    writeFileSync(
      path.join(badDir, "src", "index.ts"),
      `export const plugin = {
        manifest: {
          id: "indicator.user-bad-series",
          version: "0.1.0",
          kind: "indicator",
          displayName: "User Bad Series",
          paramsSchema: {},
          seriesSchema: { bad: { label: "", pane: "price" } },
        },
        compute: () => ({}),
      };`,
    );
    const reloaded = await registry.reload();
    expect(reloaded.loaded).not.toContain("indicator.user-bad-series");

    const core = new DeterministicCore({
      dataFoundation: df,
      registry,
      now: () => 1_700_000_000_000,
      execution: { enabled: true },
    });
    cores.push(core);
    await core.initialize();
    await core.executionEngine!.setMode("ACTIVE", "human-1", "test", "HUMAN");
    const risk = await core.executionEngine!.evaluateRisk({
      plan: makePlan({
        entryType: "MARKET",
        fixedQty: assertDecimalStr("0.1"),
        validUntilTs: 1_700_000_060_000,
      }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    if (risk.status !== "ALLOW" || !risk.approvedPlan) throw new Error("expected ALLOW");
    await core.executionEngine!.submitApprovedPlan(risk.approvedPlan);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(promotions).toContainEqual({
      instrumentId: BTC_PERP.instrumentId,
      reason: "position_round",
    });
  });

  it("commits alert trigger + triggerOnce atomically, aborts if rule mutated during freeze, and fires intraday on_bar_close rules", async () => {
    const store = new CoreStateStore({ dbPath: ":memory:" });
    const rule = store.upsertAlertRule({
      alertId: "a-atomic",
      instrumentId: BTC_PERP.instrumentId,
      timeframe: "1m",
      name: "Atomic",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("100") },
      source: "HUMAN",
      status: "active",
      enabled: true,
      cooldownMs: 0,
      triggerOnce: true,
      createdTs: 1_700_000_000_000,
      updatedTs: 1_700_000_000_000,
    });
    const staleAttempt = store.commitAlertTriggerIfActive({
      alertId: rule.alertId,
      expectedUpdatedTs: 999,
      trigger: {
        triggerId: "t-stale",
        alertId: rule.alertId,
        instrumentId: BTC_PERP.instrumentId,
        timeframe: "1m",
        snapshotId: "snap-0",
        triggerPrice: assertDecimalStr("101"),
        tsTriggered: 1_700_000_060_000,
        message: "stale",
      },
      deactivateOnTrigger: true,
      deactivatedTs: 1_700_000_060_000,
    });
    expect(staleAttempt.committed).toBe(false);
    expect(store.listAlertTriggers(10)).toHaveLength(0);
    expect(store.getAlertRule(rule.alertId)?.status).toBe("active");

    const okAttempt = store.commitAlertTriggerIfActive({
      alertId: rule.alertId,
      expectedUpdatedTs: rule.updatedTs,
      trigger: {
        triggerId: "t-ok",
        alertId: rule.alertId,
        instrumentId: BTC_PERP.instrumentId,
        timeframe: "1m",
        snapshotId: "snap-1",
        triggerPrice: assertDecimalStr("101"),
        tsTriggered: 1_700_000_060_000,
        message: "ok",
      },
      deactivateOnTrigger: true,
      deactivatedTs: 1_700_000_060_000,
    });
    expect(okAttempt.committed).toBe(true);
    expect(store.listAlertTriggers(10)).toHaveLength(1);
    expect(store.getAlertRule(rule.alertId)?.status).toBe("deactivated");
    store.close();

    // Intraday creation of on_bar_close alert + async mutation during freezeEvidenceSnapshot
    const b0 = makeBar(BTC_PERP.instrumentId, "1m", 1_700_000_000_000, "95", "99", "94", "98");
    const b1 = makeBar(BTC_PERP.instrumentId, "1m", 1_700_000_060_000, "98", "105", "98", "103");
    let capturedFreezeOpts: FreezeEvidenceSnapshotOptions | undefined;
    let mutateDuringFreeze = false;
    const df = createFakeDf({
      bars: [b0, b1],
      onFreeze: (options, reason, freezeOptions) => {
        capturedFreezeOpts = freezeOptions;
        if (mutateDuringFreeze) {
          void core.setAlertRuleStatus("a-intraday", "paused");
        }
        return {
          snapshotId: "snap-f",
          instrumentId: options.instrumentId,
          timeframe: options.timeframe,
          cutoffTs: options.cutoffTs,
          reason,
          sha256: "c".repeat(64),
          createdTs: options.cutoffTs,
          barCount: freezeOptions?.evaluatedView?.bars.length ?? 0,
          derivativeCount: 0,
          view: freezeOptions?.evaluatedView,
        };
      },
    });
    const core = new DeterministicCore({
      dataFoundation: df,
      registry: new PluginRegistry(),
      defaultPluginEnabled: true,
      now: () => 1_700_000_090_000,
    });
    cores.push(core);
    core.registry.registerPlugin({
      manifest: {
        id: "indicator.dummy",
        version: "0.1.0",
        kind: "indicator",
        displayName: "Dummy",
        paramsSchema: {},
      },
      compute: () => ({}),
    });

    await core.upsertAlertRule({
      alertId: "a-intraday",
      instrumentId: BTC_PERP.instrumentId,
      timeframe: "1m",
      name: "Intraday Close",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("100") },
      source: "HUMAN",
      status: "active",
      enabled: true,
      cooldownMs: 0,
      triggerOnce: true,
      createdTs: b1.tsEvent + 15_000,
      updatedTs: b1.tsEvent + 15_000,
    });

    mutateDuringFreeze = true;
    const abortedTriggers = await core.processMarketTick({
      instrumentId: BTC_PERP.instrumentId,
      timeframe: "1m",
      tsEvent: b1.tsEvent,
      tsAvailable: b1.tsAvailable,
      bar: b1,
      isBarClosed: true,
    });
    expect(abortedTriggers).toHaveLength(0);
    expect(capturedFreezeOpts?.evaluatedView?.bars).toHaveLength(2);

    // Re-arm and confirm on_bar_close fires on a fresh closing bar even though created mid-bar
    mutateDuringFreeze = false;
    await core.setAlertRuleStatus("a-intraday", "active");
    const b2 = makeBar(BTC_PERP.instrumentId, "1m", 1_700_000_120_000, "103", "103", "97", "98");
    const b3 = makeBar(BTC_PERP.instrumentId, "1m", 1_700_000_180_000, "98", "105", "98", "104");
    await core.processMarketTick({
      instrumentId: BTC_PERP.instrumentId,
      timeframe: "1m",
      tsEvent: b2.tsEvent,
      tsAvailable: b2.tsAvailable,
      bar: b2,
      isBarClosed: true,
    });
    const fired = await core.processMarketTick({
      instrumentId: BTC_PERP.instrumentId,
      timeframe: "1m",
      tsEvent: b3.tsEvent,
      tsAvailable: b3.tsAvailable,
      bar: b3,
      isBarClosed: true,
    });
    expect(fired).toHaveLength(1);
    expect((await core.listAlertRules(BTC_PERP.instrumentId, { includeDeactivated: true }))[0]?.status).toBe("deactivated");

    // Also prove a brand-new rule created mid-bar fires on that SAME bar's close
    await core.upsertAlertRule({
      alertId: "a-midbar-new",
      instrumentId: BTC_PERP.instrumentId,
      timeframe: "1m",
      name: "Midbar New Close",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("110") },
      source: "HUMAN",
      status: "active",
      enabled: true,
      cooldownMs: 0,
      triggerOnce: true,
      createdTs: b3.tsEvent + 60_000 + 15_000,
      updatedTs: b3.tsEvent + 60_000 + 15_000,
    });
    const b4 = makeBar(BTC_PERP.instrumentId, "1m", b3.tsEvent + 60_000, "104", "112", "104", "111");
    const midbarFired = await core.processMarketTick({
      instrumentId: BTC_PERP.instrumentId,
      timeframe: "1m",
      tsEvent: b4.tsEvent,
      tsAvailable: b4.tsAvailable,
      bar: b4,
      isBarClosed: true,
    });
    expect(midbarFired.map((t) => t.alertId)).toEqual(["a-midbar-new"]);
  });

  it("computes decimal.js climateSummary, ★A+ aggregatedSignals, marketDataSeries, and flags missing HTF bars on snapshot replay", async () => {
    const baseTs = 1_700_000_000_000;
    const perpBars: BarRecord[] = [];
    const spotBars: BarRecord[] = [];
    for (let i = 0; i < 60; i += 1) {
      const ts = baseTs + i * 3_600_000;
      const pClose = String(50000 + i * 50);
      const sClose = String(49990 + i * 50);
      perpBars.push(
        makeBar(BTC_PERP.instrumentId, "1h", ts, pClose, String(50010 + i * 50), String(49980 + i * 50), pClose, {
          tsAvailable: ts + 3_600_000,
          volume: "100",
          takerBuyVolume: "55",
        }),
      );
      spotBars.push(
        makeBar(BTC_SPOT.instrumentId, "1h", ts, sClose, String(50000 + i * 50), String(49970 + i * 50), sClose, {
          tsAvailable: ts + 3_600_000,
          volume: "100",
          takerBuyVolume: "80",
        }),
      );
    }

    const climate = computeClimateSummary({
      instrumentId: BTC_PERP.instrumentId,
      cutoffTs: baseTs + 60 * 3_600_000,
      pairedSpotInstrumentId: BTC_SPOT.instrumentId,
      timeframes: [
        { timeframe: "1h", activeBars: perpBars, spotBars, perpBars },
      ],
    });
    expect(climate.rows[0]?.ema20).not.toBeNull();
    expect(climate.rows[0]?.ema50).not.toBeNull();
    expect(climate.rows[0]?.driver).toBe("spot");
    expect(climate.rows[0]?.climate).toBe("bullish");

    const clusters = computeAggregatedSignals([
      {
        pluginId: "structure.bos-choch",
        signal: {
          signalName: "bos_bullish",
          tsEvent: baseTs,
          price: assertDecimalStr("50000"),
          direction: "bullish",
        },
      },
      {
        pluginId: "signal.pa-pullback",
        signal: {
          signalName: "pa_h2_bullish",
          tsEvent: baseTs,
          price: assertDecimalStr("50000"),
          direction: "bullish",
        },
      },
    ]);
    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.tier).toBe(3);
    expect(clusters[0]?.familyCount).toBe(2);

    const mds = computeMarketDataSeries({
      bars: perpBars.slice(0, 3),
      spotBars: spotBars.slice(0, 3),
      pairedSpotInstrumentId: BTC_SPOT.instrumentId,
      derivatives: [
        {
          instrumentId: BTC_PERP.instrumentId,
          kind: "funding_rate",
          value: assertDecimalStr("0.0001"),
          tsEvent: baseTs,
          tsAvailable: baseTs,
          revision: 0,
        },
      ],
      timeframe: "1h",
      contractType: "perpetual",
    });
    expect(mds.cvdMode).toBe("paired");
    expect(mds.points[0]?.basis).toBe("10");
    expect(mds.points[0]?.fundingBps).toBe("1");

    // Multi-TF SnapshotReplay without persisted extraTimeframeBars must query localOnly+strictCutoff and warn
    const queryLog: PitQueryOptions[] = [];
    const df = createFakeDf({
      bars: perpBars,
      onQueryPit: (opts) => queryLog.push(opts),
    });
    const registry = new PluginRegistry();
    registry.registerPlugin({
      manifest: {
        id: "structure.mtf-needs-4h",
        version: "0.1.0",
        kind: "structure",
        displayName: "MTF Needs 4H",
        paramsSchema: {},
        dataRequirements: { extraTimeframes: ["4h"] },
      },
      compute: (ctx) => ({
        signals: [
          {
            signalName: "mtf_bull",
            tsEvent: ctx.bars[ctx.bars.length - 1]!.tsEvent,
            price: ctx.bars[ctx.bars.length - 1]!.close,
            direction: "bullish",
          },
        ],
      }),
    });
    const core = new DeterministicCore({ dataFoundation: df, registry, now: () => baseTs + 60 * 3_600_000 });
    cores.push(core);
    const replay = await core.computeSnapshotReplay({
      snapshotId: "snap-mtf",
      instrumentId: BTC_PERP.instrumentId,
      timeframe: "1h",
      cutoffTs: baseTs + 60 * 3_600_000,
      reason: "MANUAL_VIEW",
      sha256: "d".repeat(64),
      createdTs: baseTs + 60 * 3_600_000,
      barCount: perpBars.length,
      derivativeCount: 0,
      pluginContext: [
        {
          pluginId: "structure.mtf-needs-4h",
          version: "0.1.0",
          enabled: true,
          params: {},
        },
      ],
      view: {
        instrument: BTC_PERP,
        timeframe: "1h",
        cutoffTs: baseTs + 60 * 3_600_000,
        bars: perpBars,
        derivatives: [],
      },
    });
    expect(queryLog[0]).toMatchObject({ timeframe: "4h", strictCutoff: true, localOnly: true });
    expect(replay.pluginWarnings?.some((w) => w.includes("Incomplete reproducibility"))).toBe(true);
    expect(replay.climateSummary).toBeDefined();
    expect(replay.aggregatedSignals).toHaveLength(1);
    expect(replay.marketDataSeries?.cvdMode).toBe("single");
  });
});
