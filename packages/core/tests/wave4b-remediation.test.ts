import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  NOOP_HEALTH_READER,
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
import { createPluginReadonlyContext } from "@talaria/plugin-sdk";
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
  computeMarketDataSeries,
  createClassicIndicatorPlugin,
  createDefaultSubAccountConfig,
  makeClientOrderId,
  type ExecutionVenuePort,
} from "../src/index.js";

const tempDirs: string[] = [];
const engines: ExecutionEngine[] = [];
const cores: DeterministicCore[] = [];

function makeTempDir(prefix = "talaria-w4b-"): string {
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

const ETH_PERP: Instrument = {
  instrumentId: "BINANCE:ETH-USDT-PERP",
  venue: "binance",
  symbol: "ETH/USDT:USDT",
  baseAsset: "ETH",
  quoteAsset: "USDT",
  contractType: "perpetual",
  priceTick: assertDecimalStr("0.01"),
  qtyStep: assertDecimalStr("0.001"),
  priceScale: 2,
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

function makeCatalog(items: readonly Instrument[] = [BTC_PERP, BTC_SPOT, ETH_PERP]): InstrumentCatalog {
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
    readonly sourceTsAvailable?: number;
    readonly volume?: string;
    readonly takerBuyVolume?: string;
    readonly isClosed?: boolean;
  } = {},
): BarRecord {
  return {
    instrumentId,
    timeframe,
    tsEvent,
    tsAvailable: options.tsAvailable ?? tsEvent + 60_000,
    ...(options.sourceTsAvailable !== undefined
      ? { sourceTsAvailable: options.sourceTsAvailable }
      : {}),
    open: assertDecimalStr(open),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr(options.volume ?? "100"),
    ...(options.takerBuyVolume !== undefined
      ? { takerBuyVolume: assertDecimalStr(options.takerBuyVolume) }
      : {}),
    isClosed: options.isClosed ?? true,
    revision: 1,
  };
}

function makePlan(overrides: Partial<TradePlanPayload> = {}): TradePlanPayload {
  return {
    subAccountId: "paper-default",
    instrumentId: BTC_PERP.instrumentId,
    direction: "long",
    entryType: "MARKET",
    entryPrice: assertDecimalStr("50000"),
    stopLossPrice: assertDecimalStr("49000"),
    takeProfitTargets: [{ price: assertDecimalStr("53000"), ratioPct: assertDecimalStr("100") }],
    sizingMode: "fixed_qty",
    fixedQty: assertDecimalStr("0.1"),
    leverage: 10,
    validUntilTs: 1_700_000_600_000,
    ...overrides,
  };
}

function makeHealthSpy() {
  const anomalies: SystemAnomalyRecord[] = [];
  return {
    anomalies,
    reporter: {
      reportAnomaly: (a: SystemAnomalyRecord) => {
        anomalies.push(a);
      },
      resolveAnomaly: () => {},
      updateVenueStatus: () => {},
      updateStorageHealth: () => {},
    },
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
  ) => EvidenceSnapshot | Promise<EvidenceSnapshot>;
  readonly onPromote?: (instrumentId: string, reason: ArchivePromotionReason) => Promise<boolean>;
  readonly archivedSet?: Set<string>;
  readonly onQueryPit?: (options: PitQueryOptions) => void;
}): DataFoundationPort {
  const instruments = params.instruments ?? [BTC_PERP, BTC_SPOT, ETH_PERP];
  const catalog = makeCatalog(instruments);
  const bars = params.bars ?? [];
  const derivatives = params.derivatives ?? [];
  const archived = params.archivedSet ?? new Set<string>();
  return {
    instruments: catalog,
    async *subscribeRealtime() {},
    isArchivedInstrument: (id) => archived.has(id),
    promoteToArchivedDataset: async (instrumentId, reason) => {
      if (params.onPromote) return params.onPromote(instrumentId, reason);
      archived.add(instrumentId);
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
            (d) => d.instrumentId === options.instrumentId && d.tsAvailable <= options.cutoffTs,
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
        return params.onFreeze(options, reason, freezeOptions);
      }
      return {
        snapshotId: "snap-w4b",
        instrumentId: options.instrumentId,
        timeframe: options.timeframe,
        cutoffTs: options.cutoffTs,
        reason,
        sha256: "a".repeat(64),
        createdTs: options.cutoffTs,
        barCount: freezeOptions?.evaluatedView?.bars.length ?? 0,
        derivativeCount: freezeOptions?.evaluatedView?.derivatives.length ?? 0,
        ...(freezeOptions?.frozenExtraTimeframes
          ? { frozenExtraTimeframes: freezeOptions.frozenExtraTimeframes }
          : {}),
        ...(freezeOptions?.pairedSpotInstrumentId
          ? { pairedSpotInstrumentId: freezeOptions.pairedSpotInstrumentId }
          : {}),
        ...(freezeOptions?.pairedSpotBars
          ? { pairedSpotBars: freezeOptions.pairedSpotBars }
          : {}),
        view: freezeOptions?.evaluatedView,
      };
    },
    async getEvidenceSnapshot() {
      return null;
    },
  };
}

describe("Wave 4B remediation regressions", () => {
  it("H01: classic adapter filters bars by sourceTsAvailable when ctx.useSourceTsAvailable is true", () => {
    const smaSpec = classicSpecs.find((s) => s.type === "sma");
    if (!smaSpec) throw new Error("missing classic sma spec");
    const plugin = createClassicIndicatorPlugin(smaSpec);
    const bar = makeBar(BTC_PERP.instrumentId, "1m", 0, "100", "105", "99", "102", {
      sourceTsAvailable: 60_100,
      tsAvailable: 60_600,
    });
    const strictCtx = createPluginReadonlyContext(
      {
        instrument: BTC_PERP,
        timeframe: "1m",
        cutoffTs: 60_100,
        bars: [bar],
        derivatives: [],
      },
      { useSourceTsAvailable: true },
    );
    const localCtx = createPluginReadonlyContext({
      instrument: BTC_PERP,
      timeframe: "1m",
      cutoffTs: 60_100,
      bars: [bar],
      derivatives: [],
    });

    const strictRes = plugin.compute(strictCtx, { length: 1 });
    const localRes = plugin.compute(localCtx, { length: 1 });
    const strictPoints = Object.values(strictRes.series ?? {})[0] ?? [];
    const localPoints = Object.values(localRes.series ?? {})[0] ?? [];
    expect(strictPoints).toHaveLength(1);
    expect(strictPoints[0]?.value).toBe("102");
    expect(localPoints).toHaveLength(0);
  });

  it("H08/P02: populates tsEvent+timeframe on bar_close quote and switches off stale markPrice (>60s)", async () => {
    const engine = new ExecutionEngine({
      eventStream: new CoreEventStreamImpl(),
      instrumentCatalog: makeCatalog(),
      initialMode: "ACTIVE",
      now: () => 1_700_000_000_000,
      healthReader: NOOP_HEALTH_READER,
      defaultSubAccount: createDefaultSubAccountConfig("paper-p02", 1_700_000_000_000),
    });
    engines.push(engine);

    const risk = await engine.evaluateRisk({
      plan: makePlan({ subAccountId: "paper-p02", entryPrice: assertDecimalStr("100"), stopLossPrice: assertDecimalStr("90"), takeProfitTargets: [{ price: assertDecimalStr("150"), ratioPct: assertDecimalStr("100") }], fixedQty: assertDecimalStr("1"), leverage: 2, validUntilTs: 1_700_000_600_000 }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("100"),
    });
    if (risk.status !== "ALLOW" || !risk.approvedPlan) throw new Error("expected ALLOW");
    await engine.submitApprovedPlan(risk.approvedPlan);

    // Mark price at t=10_000 = 100
    await engine.processDerivativeRecord({
      instrumentId: BTC_PERP.instrumentId,
      kind: "mark_price",
      value: assertDecimalStr("100"),
      tsEvent: 1_700_000_010_000,
      tsAvailable: 1_700_000_010_000,
      revision: 0,
    });
    // Fresh bar at t=50_000 (40s later) -> mark still preferred
    await engine.processMarketBar(
      makeBar(BTC_PERP.instrumentId, "1m", 1_699_999_990_000, "100", "120", "99", "115", {
        tsAvailable: 1_700_000_050_000,
      }),
      1_700_000_050_000,
    );
    expect(engine.getLatestIndependentQuote(BTC_PERP.instrumentId)?.source).toBe("mark_price");
    expect(engine.getLatestIndependentQuote(BTC_PERP.instrumentId)?.price).toBe("100");

    // Newer bar at t=75_000 (65s after mark) -> mark is stale, bar_close wins with tsEvent+timeframe
    await engine.processMarketBar(
      makeBar(BTC_PERP.instrumentId, "1m", 1_700_000_015_000, "115", "130", "110", "125", {
        tsAvailable: 1_700_000_075_000,
      }),
      1_700_000_075_000,
    );
    expect(engine.getLatestIndependentQuote(BTC_PERP.instrumentId)).toEqual({
      instrumentId: BTC_PERP.instrumentId,
      price: "125",
      source: "bar_close",
      tsAvailable: 1_700_000_075_000,
      tsEvent: 1_700_000_015_000,
      timeframe: "1m",
    });
    const rounds = await engine.listRounds({ subAccountId: "paper-p02", activeOnly: true });
    const summary = await engine.getAccountSummary("paper-p02");
    const expectedUnrealized = 125 - Number(rounds[0]!.entryAvgPrice);
    expect(Number(summary!.unrealizedPnl)).toBeCloseTo(expectedUnrealized, 4);
  });

  it("H09: blocks interventions and mutating venue calls on persisted live positions when allowLiveTrading=false while allowing read-only reconcile", async () => {
    const dir = makeTempDir("talaria-h09-");
    const dbPath = path.join(dir, "ledger.sqlite");
    let clock = 1_700_000_000_000;
    const submitOrder = vi.fn(async (req: Parameters<ExecutionVenuePort["submitOrder"]>[0]) => ({
      clientOrderId: req.clientOrderId,
      exchangeOrderId: "ex-1",
      status: "FILLED" as const,
      filledQty: req.qty,
      avgFillPrice: assertDecimalStr("50000"),
      fee: assertDecimalStr("0"),
      feeAsset: "USDT",
      isMaker: false,
      tsUtc: clock,
    }));
    const cancelOrder = vi.fn(async (p: Parameters<ExecutionVenuePort["cancelOrder"]>[0]) => ({
      clientOrderId: p.clientOrderId,
      cancelled: true,
      tsUtc: clock,
    }));
    const replaceStopOrder = vi.fn(async (p: Parameters<ExecutionVenuePort["replaceStopOrder"]>[0]) => ({
      clientOrderId: p.newClientOrderId,
      algoOrderId: "sl-1",
      status: "OPEN" as const,
      filledQty: assertDecimalStr("0"),
      fee: assertDecimalStr("0"),
      feeAsset: "USDT",
      isMaker: false,
      tsUtc: clock,
    }));
    const liveAdapter: ExecutionVenuePort = {
      venue: "binance",
      isLive: true,
      submitOrder,
      cancelOrder,
      replaceStopOrder,
      queryOrder: async () => null,
      queryOpenOrders: async () => [],
      queryOpenAlgoOrders: async () => [
        {
          clientOrderId: "sl-cid",
          algoOrderId: "sl-1",
          instrumentId: BTC_PERP.instrumentId,
          symbol: BTC_PERP.symbol,
          side: "SELL",
          type: "STOP_MARKET",
          isAlgo: true,
          status: "OPEN",
          qty: assertDecimalStr("0.1"),
          filledQty: assertDecimalStr("0"),
          stopPrice: assertDecimalStr("49000"),
          reduceOnly: true,
          updatedTs: clock,
        },
      ],
      queryPositions: async () => [
        {
          instrumentId: BTC_PERP.instrumentId,
          symbol: BTC_PERP.symbol,
          direction: "long",
          qty: assertDecimalStr("0.1"),
          entryAvgPrice: assertDecimalStr("50000"),
          markPrice: assertDecimalStr("50000"),
          unrealizedPnl: assertDecimalStr("0"),
          marginMode: "isolated",
          leverage: 10,
          updatedTs: clock,
        },
      ],
      queryBalances: async () => [],
    };

    const liveSub = createDefaultSubAccountConfig("live-1", clock, { mode: "live", venue: "binance" });
    const seedEngine = new ExecutionEngine({
      eventStream: new CoreEventStreamImpl(),
      ledgerDbPath: dbPath,
      instrumentCatalog: makeCatalog(),
      initialMode: "ACTIVE",
      allowLiveTrading: true,
      now: () => clock,
      defaultSubAccount: liveSub,
    });
    seedEngine.registerVenueAdapter("live-1", liveAdapter);
    const risk = await seedEngine.evaluateRisk({
      plan: makePlan({ subAccountId: "live-1", validUntilTs: clock + 60_000 }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    if (risk.status !== "ALLOW" || !risk.approvedPlan) throw new Error("expected ALLOW");
    const opened = await seedEngine.submitApprovedPlan(risk.approvedPlan);
    seedEngine.close();

    submitOrder.mockClear();
    cancelOrder.mockClear();
    replaceStopOrder.mockClear();

    const lockedEngine = new ExecutionEngine({
      eventStream: new CoreEventStreamImpl(),
      ledgerDbPath: dbPath,
      instrumentCatalog: makeCatalog(),
      initialMode: "ACTIVE",
      allowLiveTrading: false,
      now: () => clock,
      defaultSubAccount: createDefaultSubAccountConfig("paper-default", clock),
    });
    engines.push(lockedEngine);
    lockedEngine.registerVenueAdapter("live-1", liveAdapter);

    expect(lockedEngine.mode).toBe("ANALYSIS_ONLY");
    expect(() => lockedEngine.getVenueAdapter(liveSub)).toThrow(/LIVE_TRADING_DISABLED/);
    const receipt = await lockedEngine.intervene({
      commandId: "cmd-h09-close",
      subAccountId: "live-1",
      roundId: opened.round.roundId,
      kind: "CLOSE_ALL",
      basedOnLedgerSeq: lockedEngine.ledger.getCurrentSeq(),
      actorId: "human-1",
      tsUtc: clock + 1_000,
    });
    expect(receipt.status).toBe("REJECTED");
    expect(receipt.message).toContain("LIVE_TRADING_DISABLED");
    expect(submitOrder).not.toHaveBeenCalled();
    expect(cancelOrder).not.toHaveBeenCalled();
    expect(replaceStopOrder).not.toHaveBeenCalled();

    // Read-only reconciliation remains permitted
    const report = await lockedEngine.reconcileWithVenue("live-1", "manual");
    expect(report.status).toBe("MATCHED");
  });

  it("H10: two-phase intervention persists REJECTED (rolling back EXITING) and UNKNOWN across retries/restarts without emitting premature APPLIED", async () => {
    const dir = makeTempDir("talaria-h10-");
    const dbPath = path.join(dir, "ledger.sqlite");
    const clock = 1_700_000_000_000;
    let mode: "reject" | "timeout" = "reject";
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
            avgFillPrice: assertDecimalStr("50000"),
            fee: assertDecimalStr("0"),
            feeAsset: "USDT",
            isMaker: false,
            tsUtc: clock,
          };
        }
        if (mode === "reject") {
          return {
            clientOrderId: req.clientOrderId,
            status: "REJECTED",
            filledQty: assertDecimalStr("0"),
            fee: assertDecimalStr("0"),
            feeAsset: "USDT",
            isMaker: false,
            rejectReason: "reduce rejected",
            tsUtc: clock + 1_000,
          };
        }
        throw new Error("ETIMEDOUT");
      },
      cancelOrder: async (p) => ({ clientOrderId: p.clientOrderId, cancelled: true, tsUtc: clock }),
      replaceStopOrder: async (p) => ({
        clientOrderId: p.newClientOrderId,
        algoOrderId: "algo-1",
        status: "OPEN",
        filledQty: assertDecimalStr("0"),
        fee: assertDecimalStr("0"),
        feeAsset: "USDT",
        isMaker: false,
        tsUtc: clock,
      }),
      queryOrder: async () => null,
      queryOpenOrders: async () => [],
      queryOpenAlgoOrders: async () => [],
      queryPositions: async () => [],
      queryBalances: async () => [],
    };

    const eventStream = new CoreEventStreamImpl();
    const emittedInterventionStatuses: string[] = [];
    eventStream.subscribe((ev) => {
      if (ev.type === "execution.intervention") emittedInterventionStatuses.push(ev.receipt.status);
    });

    const liveSub = createDefaultSubAccountConfig("live-h10", clock, { mode: "live" });
    const engine = new ExecutionEngine({
      eventStream,
      ledgerDbPath: dbPath,
      instrumentCatalog: makeCatalog(),
      initialMode: "ACTIVE",
      allowLiveTrading: true,
      now: () => clock,
      defaultSubAccount: liveSub,
    });
    engine.registerVenueAdapter("live-h10", liveAdapter);
    const risk = await engine.evaluateRisk({
      plan: makePlan({ subAccountId: "live-h10", validUntilTs: clock + 60_000 }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    if (risk.status !== "ALLOW" || !risk.approvedPlan) throw new Error("expected ALLOW");
    const opened = await engine.submitApprovedPlan(risk.approvedPlan);

    const rejectReceipt = await engine.intervene({
      commandId: "cmd-h10-rej",
      subAccountId: "live-h10",
      roundId: opened.round.roundId,
      kind: "CLOSE_ALL",
      basedOnLedgerSeq: engine.ledger.getCurrentSeq(),
      actorId: "human-1",
      tsUtc: clock + 1_000,
    });
    expect(rejectReceipt.status).toBe("REJECTED");
    expect(emittedInterventionStatuses).toEqual(["REJECTED"]);
    expect(engine.ledger.getRound(opened.round.roundId)?.status).toBe("ACTIVE_PROTECTED");
    expect(engine.ledger.getInterventionIntent("cmd-h10-rej")?.phase).toBe("REJECTED");

    mode = "timeout";
    const unknownReceipt = await engine.intervene({
      commandId: "cmd-h10-unk",
      subAccountId: "live-h10",
      roundId: opened.round.roundId,
      kind: "CLOSE_ALL",
      basedOnLedgerSeq: engine.ledger.getCurrentSeq(),
      actorId: "human-1",
      tsUtc: clock + 2_000,
    });
    expect(unknownReceipt.status).toBe("REJECTED");
    expect(unknownReceipt.message).toContain("INTERVENTION_UNKNOWN");
    expect(emittedInterventionStatuses).toEqual(["REJECTED", "REJECTED"]);
    expect(engine.ledger.getRound(opened.round.roundId)?.status).toBe("EXITING");
    expect(engine.ledger.getInterventionIntent("cmd-h10-unk")?.phase).toBe("UNKNOWN");
    engine.close();

    // Reopen DB and verify retries return persisted true status
    const reopened = new ExecutionEngine({
      eventStream: new CoreEventStreamImpl(),
      ledgerDbPath: dbPath,
      instrumentCatalog: makeCatalog(),
      initialMode: "ACTIVE",
      allowLiveTrading: true,
      now: () => clock + 3_000,
      defaultSubAccount: liveSub,
    });
    engines.push(reopened);
    const retryRej = await reopened.intervene({
      commandId: "cmd-h10-rej",
      subAccountId: "live-h10",
      roundId: opened.round.roundId,
      kind: "CLOSE_ALL",
      basedOnLedgerSeq: 0,
      actorId: "human-1",
      tsUtc: clock + 3_000,
    });
    const retryUnk = await reopened.intervene({
      commandId: "cmd-h10-unk",
      subAccountId: "live-h10",
      roundId: opened.round.roundId,
      kind: "CLOSE_ALL",
      basedOnLedgerSeq: 0,
      actorId: "human-1",
      tsUtc: clock + 3_000,
    });
    expect(retryRej.status).toBe("REJECTED");
    expect(retryUnk.status).toBe("REJECTED");
    expect(retryUnk.message).toContain("INTERVENTION_UNKNOWN");
    expect(reopened.ledger.getInterventionIntent("cmd-h10-unk")?.phase).toBe("UNKNOWN");
  });

  it("H11 & H12: OKX rejects ambiguous empty queryOrder/missing fillSz, validates cancel sCode, and latches on unprotected stop replacement failure", async () => {
    let cancelMode: "ok" | "still_open" | "timeout" = "still_open";
    let submitStopFail = false;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/api/v5/trade/order-algo?")) {
        return new Response(JSON.stringify({ code: "0", data: [] }), { status: 200 });
      }
      if (url.includes("/api/v5/trade/order?")) {
        if (url.includes("empty-ok")) {
          return new Response(JSON.stringify({ code: "0", data: [] }), { status: 200 });
        }
        if (url.includes("explicit-51603")) {
          return new Response(JSON.stringify({ code: "51603", msg: "Order not found", data: [] }), {
            status: 200,
          });
        }
        return new Response(
          JSON.stringify({
            code: "0",
            data: [{ clOrdId: "still-open", ordId: "o1", side: "sell", ordType: "limit", state: "live", sz: "2", accFillSz: "0", reduceOnly: "true" }],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/api/v5/trade/cancel-algos")) {
        if (cancelMode === "timeout") throw new Error("cancel timeout");
        if (cancelMode === "ok") {
          return new Response(JSON.stringify({ code: "0", data: [{ sCode: "0", algoId: "a1" }] }), {
            status: 200,
          });
        }
        return new Response(
          JSON.stringify({ code: "0", data: [{ sCode: "51400", sMsg: "fail" }] }),
          { status: 200 },
        );
      }
      if (url.includes("/api/v5/trade/cancel-order")) {
        return new Response(
          JSON.stringify({ code: "0", data: [{ sCode: "51400", sMsg: "already cancelled or open" }] }),
          { status: 200 },
        );
      }
      if (url.includes("/api/v5/trade/order-algo")) {
        if (submitStopFail) {
          return new Response(
            JSON.stringify({ code: "0", data: [{ sCode: "51008", sMsg: "rejected stop" }] }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({ code: "0", data: [{ sCode: "0", algoId: "a-new" }] }),
          { status: 200 },
        );
      }
      if (url.includes("/api/v5/trade/order")) {
        return new Response(
          JSON.stringify({
            code: "0",
            data: [{ sCode: "0", ordId: "m1", clOrdId: "cm1", avgPx: "50000" }],
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected url: ${url}`);
    });

    const adapter = new OkxV5ExecutionAdapter({
      apiKey: "k",
      apiSecret: "s",
      passphrase: "p",
      now: () => 1_700_000_000_000,
      fetchImpl: fetchMock as typeof fetch,
    });

    await expect(
      adapter.queryOrder({ instrument: OKX_BTC_PERP, clientOrderId: "empty-ok" }),
    ).rejects.toThrow(/empty data without explicit 51603/);
    await expect(
      adapter.queryOrder({ instrument: OKX_BTC_PERP, clientOrderId: "empty-algo", isAlgo: true }),
    ).rejects.toThrow(/empty data without explicit 51603/);
    expect(
      await adapter.queryOrder({ instrument: OKX_BTC_PERP, clientOrderId: "explicit-51603" }),
    ).toBeNull();

    // Outbox must NOT VOID an UNKNOWN order on { code: "0", data: [] }
    const ledger = new TwoPhaseLedger();
    const outbox = new ExecutionOutbox(ledger, () => 1_700_000_000_000);
    ledger.upsertOutboxRecord({
      clientOrderId: "empty-ok",
      subAccountId: "okx",
      venue: "okx",
      instrumentId: OKX_BTC_PERP.instrumentId,
      roundId: "r-unk",
      purpose: "ENTRY",
      requestPayloadJson: "{}",
      status: "UNKNOWN",
      attempts: 1,
      createdTs: 1_700_000_000_000,
      updatedTs: 1_700_000_000_000,
    });
    await expect(
      outbox.resolveUnknownOrders("okx", adapter, () => OKX_BTC_PERP),
    ).rejects.toThrow(/51603/);
    expect(ledger.getOutboxRecord("empty-ok")?.status).toBe("UNKNOWN");
    ledger.close();

    // MARKET ack missing accFillSz/fillSz throws instead of defaulting to request.qty
    await expect(
      adapter.submitOrder({
        subAccountId: "okx",
        roundId: "r1",
        instrument: OKX_BTC_PERP,
        clientOrderId: "cm1",
        side: "BUY",
        type: "MARKET",
        purpose: "ENTRY",
        qty: assertDecimalStr("0.02"),
        reduceOnly: false,
        postOnly: false,
        marginMode: "isolated",
        leverage: 5,
        tsUtc: 1_700_000_000_000,
      }),
    ).rejects.toThrow(/accFillSz\/fillSz/);

    // cancelOrder rejects non-zero sCode when order remains OPEN
    await expect(
      adapter.cancelOrder({ instrument: OKX_BTC_PERP, clientOrderId: "still-open" }),
    ).rejects.toThrow(/51400/);

    // replaceStopOrder does NOT swallow ambiguous cancel timeout
    cancelMode = "timeout";
    await expect(
      adapter.replaceStopOrder({
        subAccountId: "okx",
        roundId: "r1",
        instrument: OKX_BTC_PERP,
        oldClientOrderId: "old-sl",
        oldAlgoOrderId: "a-old",
        newClientOrderId: "new-sl",
        side: "SELL",
        qty: assertDecimalStr("0.02"),
        stopPrice: assertDecimalStr("49000"),
        marginMode: "isolated",
        leverage: 5,
        tsUtc: 1_700_000_000_000,
      }),
    ).rejects.toThrow(/cancel timeout/);

    // replaceStopOrder marks oldStopCancelled=true when cancel succeeded and new stop rejected
    cancelMode = "ok";
    submitStopFail = true;
    const replacedAck = await adapter.replaceStopOrder({
      subAccountId: "okx",
      roundId: "r1",
      instrument: OKX_BTC_PERP,
      oldClientOrderId: "old-sl",
      oldAlgoOrderId: "a-old",
      newClientOrderId: "new-sl",
      side: "SELL",
      qty: assertDecimalStr("0.02"),
      stopPrice: assertDecimalStr("49000"),
      marginMode: "isolated",
      leverage: 5,
      tsUtc: 1_700_000_000_000,
    });
    expect(replacedAck.status).toBe("REJECTED");
    expect(replacedAck.oldStopCancelled).toBe(true);

    // ExecutionEngine clears stale venueStopOrderId and latches stop when oldStopCancelled=true
    const health = makeHealthSpy();
    let stopAttempt = 0;
    const unprotectedAdapter: ExecutionVenuePort = {
      venue: "binance",
      isLive: true,
      submitOrder: async (req) => ({
        clientOrderId: req.clientOrderId,
        exchangeOrderId: "e1",
        status: req.type === "MARKET" ? "FILLED" : "OPEN",
        filledQty: req.type === "MARKET" ? req.qty : assertDecimalStr("0"),
        ...(req.type === "MARKET" ? { avgFillPrice: assertDecimalStr("50000") } : {}),
        fee: assertDecimalStr("0"),
        feeAsset: "USDT",
        isMaker: false,
        tsUtc: 1_700_000_000_000,
      }),
      cancelOrder: async (p) => ({ clientOrderId: p.clientOrderId, cancelled: true, tsUtc: 1_700_000_000_000 }),
      replaceStopOrder: async (p) => {
        stopAttempt += 1;
        if (stopAttempt === 1) {
          return {
            clientOrderId: p.newClientOrderId,
            algoOrderId: "algo-old",
            status: "OPEN",
            filledQty: assertDecimalStr("0"),
            fee: assertDecimalStr("0"),
            feeAsset: "USDT",
            isMaker: false,
            tsUtc: 1_700_000_000_000,
          };
        }
        return {
          clientOrderId: p.newClientOrderId,
          status: "REJECTED",
          oldStopCancelled: true,
          filledQty: assertDecimalStr("0"),
          fee: assertDecimalStr("0"),
          feeAsset: "USDT",
          isMaker: false,
          rejectReason: "stop rejected after cancel",
          tsUtc: 1_700_000_001_000,
        };
      },
      queryOrder: async () => null,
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
      healthReporter: health.reporter,
      healthReader: NOOP_HEALTH_READER,
      now: () => 1_700_000_001_000,
      defaultSubAccount: createDefaultSubAccountConfig("live-h12", 1_700_000_000_000, { mode: "live" }),
    });
    engines.push(eng);
    eng.registerVenueAdapter("live-h12", unprotectedAdapter);
    const risk = await eng.evaluateRisk({
      plan: makePlan({ subAccountId: "live-h12", validUntilTs: 1_700_000_060_000 }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    if (risk.status !== "ALLOW" || !risk.approvedPlan) throw new Error("expected ALLOW");
    const opened = await eng.submitApprovedPlan(risk.approvedPlan);
    await eng.intervene({
      commandId: "cmd-h12-unprot",
      subAccountId: "live-h12",
      roundId: opened.round.roundId,
      kind: "TIGHTEN_STOP",
      newStopLossPrice: assertDecimalStr("49500"),
      basedOnLedgerSeq: eng.ledger.getCurrentSeq(),
      actorId: "human-1",
      tsUtc: 1_700_000_001_000,
    });
    expect(eng.ledger.getRound(opened.round.roundId)?.venueStopOrderId).toBeUndefined();
    expect(eng.mode).toBe("LATCHED_STOP");
    expect(health.anomalies.some((a) => a.code === "UNPROTECTED_POSITION_STOP_MISSING")).toBe(true);
  });

  it("H14 & M11: blocks cross-source lineage auto-deactivation and keeps overlay & alert updatedTs strictly monotonic", () => {
    const store = new CoreStateStore({ dbPath: ":memory:" });
    try {
      store.upsertOverlay({
        overlayId: "ov-script-parent",
        instrumentId: BTC_PERP.instrumentId,
        timeframe: "1m",
        kind: "key_level",
        source: "SCRIPT",
        pluginId: "structure.test",
        title: "Script Level",
        geometry: { kind: "key_level", price: assertDecimalStr("100"), startTs: 1000 },
        lineage: [],
        createdTs: 1000,
        updatedTs: 1000,
        active: true,
      });
      expect(() =>
        store.upsertOverlay({
          overlayId: "ov-human-child",
          instrumentId: BTC_PERP.instrumentId,
          timeframe: "1m",
          kind: "key_level",
          source: "HUMAN",
          title: "Human Override",
          geometry: { kind: "key_level", price: assertDecimalStr("101"), startTs: 1000 },
          lineage: [
            {
              parentOverlayId: "ov-script-parent",
              rootOverlayId: "ov-script-parent",
              previousSource: "SCRIPT",
              editedBy: "human-1",
              editedTs: 2000,
            },
          ],
          createdTs: 2000,
          updatedTs: 2000,
          active: true,
        }),
      ).toThrow(CrossSourceMutationError);
      expect(store.getOverlay("ov-script-parent")?.active).toBe(true);

      const h1 = store.upsertOverlay({
        overlayId: "ov-human-mono",
        instrumentId: BTC_PERP.instrumentId,
        timeframe: "1m",
        kind: "key_level",
        source: "HUMAN",
        title: "v1",
        geometry: { kind: "key_level", price: assertDecimalStr("100"), startTs: 1000 },
        lineage: [],
        createdTs: 1000,
        updatedTs: 2000,
        active: true,
      });
      const h2 = store.upsertOverlay({ ...h1, title: "v2", updatedTs: 2000 });
      expect(h2.updatedTs).toBeGreaterThan(h1.updatedTs);

      const r1 = store.upsertAlertRule({
        alertId: "a-m11",
        instrumentId: BTC_PERP.instrumentId,
        timeframe: "1m",
        name: "M11",
        condition: { kind: "price_cross_above", threshold: assertDecimalStr("100") },
        source: "HUMAN",
        status: "active",
        enabled: true,
        cooldownMs: 0,
        triggerOnce: true,
        createdTs: 1000,
        updatedTs: 2000,
      });
      const r2 = store.upsertAlertRule({
        ...r1,
        condition: { kind: "price_cross_above", threshold: assertDecimalStr("200") },
        triggerOnce: false,
        updatedTs: 2000,
      });
      expect(r2.updatedTs).toBeGreaterThan(r1.updatedTs);
      const staleCommit = store.commitAlertTriggerIfActive({
        alertId: "a-m11",
        expectedUpdatedTs: r1.updatedTs,
        trigger: {
          triggerId: "t-m11",
          alertId: "a-m11",
          instrumentId: BTC_PERP.instrumentId,
          timeframe: "1m",
          snapshotId: "snap-m11",
          triggerPrice: assertDecimalStr("105"),
          tsTriggered: 3000,
          message: "stale",
        },
        deactivateOnTrigger: true,
        deactivatedTs: 3000,
      });
      expect(staleCommit.committed).toBe(false);
      expect(store.getAlertRule("a-m11")?.status).toBe("active");
    } finally {
      store.close();
    }
  });

  it("H16: paired basisBps uses perp/spot close directly, 0-plugin chart state returns analytics, and snapshot replay consumes frozen pairedSpotBars", async () => {
    const prevPerpBar = makeBar(BTC_PERP.instrumentId, "1m", 0, "98", "99", "97", "98", {
      tsAvailable: 60_000,
      volume: "10",
      takerBuyVolume: "5",
    });
    const perpBar = makeBar(BTC_PERP.instrumentId, "1m", 60_000, "100", "102", "99", "101", {
      tsAvailable: 120_000,
      volume: "10",
      takerBuyVolume: "6",
    });
    const spotBar = makeBar(BTC_SPOT.instrumentId, "1m", 60_000, "99", "101", "98", "100", {
      tsAvailable: 120_000,
      volume: "12",
      takerBuyVolume: "8",
    });
    const derivs: DerivativeRecord[] = [
      {
        instrumentId: BTC_PERP.instrumentId,
        kind: "premium_index",
        value: assertDecimalStr("0.002"),
        tsEvent: 60_000,
        tsAvailable: 120_000,
        revision: 0,
      },
    ];
    const pairedSeries = computeMarketDataSeries({
      bars: [perpBar],
      spotBars: [spotBar],
      pairedSpotInstrumentId: BTC_SPOT.instrumentId,
      derivatives: derivs,
      timeframe: "1m",
      contractType: "perpetual",
    });
    expect(pairedSeries.points[0]?.basis).toBe("1");
    expect(pairedSeries.points[0]?.basisBps).toBe("100");

    const fallbackSeries = computeMarketDataSeries({
      bars: [perpBar],
      derivatives: derivs,
      timeframe: "1m",
      contractType: "perpetual",
    });
    expect(fallbackSeries.points[0]?.basisBps).toBe("20");

    let capturedFreeze: FreezeEvidenceSnapshotOptions | undefined;
    const df = createFakeDf({
      bars: [prevPerpBar, perpBar, spotBar],
      derivatives: derivs,
      onFreeze: (opts, reason, freezeOpts) => {
        capturedFreeze = freezeOpts;
        return {
          snapshotId: "snap-h16",
          instrumentId: opts.instrumentId,
          timeframe: opts.timeframe,
          cutoffTs: opts.cutoffTs,
          reason,
          sha256: "b".repeat(64),
          createdTs: opts.cutoffTs,
          barCount: freezeOpts?.evaluatedView?.bars.length ?? 0,
          derivativeCount: freezeOpts?.evaluatedView?.derivatives.length ?? 0,
          ...(freezeOpts?.frozenExtraTimeframes
            ? { frozenExtraTimeframes: freezeOpts.frozenExtraTimeframes }
            : {}),
          ...(freezeOpts?.pairedSpotInstrumentId
            ? { pairedSpotInstrumentId: freezeOpts.pairedSpotInstrumentId }
            : {}),
          ...(freezeOpts?.pairedSpotBars ? { pairedSpotBars: freezeOpts.pairedSpotBars } : {}),
          view: freezeOpts?.evaluatedView
            ? {
                ...freezeOpts.evaluatedView,
                ...(freezeOpts.extraTimeframeBars
                  ? { extraTimeframeBars: freezeOpts.extraTimeframeBars }
                  : {}),
                ...(freezeOpts.frozenExtraTimeframes
                  ? { frozenExtraTimeframes: freezeOpts.frozenExtraTimeframes }
                  : {}),
                ...(freezeOpts.pairedSpotInstrumentId
                  ? { pairedSpotInstrumentId: freezeOpts.pairedSpotInstrumentId }
                  : {}),
                ...(freezeOpts.pairedSpotBars
                  ? { pairedSpotBars: freezeOpts.pairedSpotBars }
                  : {}),
              }
            : undefined,
        };
      },
    });
    const core = new DeterministicCore({
      dataFoundation: df,
      registry: new PluginRegistry(),
      defaultPluginEnabled: false,
      now: () => 120_000,
    });
    cores.push(core);

    const noPluginState = await core.computeChartState(BTC_PERP.instrumentId, "1m", 120_000);
    expect(noPluginState.climateSummary).toBeDefined();
    expect(noPluginState.marketDataSeries?.pairedSpotInstrumentId).toBe(BTC_SPOT.instrumentId);
    const ptAt60k = noPluginState.marketDataSeries?.points.find((p) => p.tsEvent === perpBar.tsEvent);
    expect(ptAt60k?.basisBps).toBe("100");

    // Alert freeze captures pairedSpotBars + frozenExtraTimeframes
    await core.upsertAlertRule({
      alertId: "a-h16",
      instrumentId: BTC_PERP.instrumentId,
      timeframe: "1m",
      name: "H16",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("100") },
      source: "HUMAN",
      status: "active",
      enabled: true,
      cooldownMs: 0,
      triggerOnce: true,
      createdTs: 60_000,
      updatedTs: 60_000,
    });
    // Trigger price_cross_above via prevBar (98) -> perpBar (101)
    await core.processMarketTick({
      instrumentId: BTC_PERP.instrumentId,
      timeframe: "1m",
      tsEvent: prevPerpBar.tsEvent,
      tsAvailable: prevPerpBar.tsAvailable,
      bar: prevPerpBar,
      isBarClosed: true,
    });
    await core.processMarketTick({
      instrumentId: BTC_PERP.instrumentId,
      timeframe: "1m",
      tsEvent: perpBar.tsEvent,
      tsAvailable: perpBar.tsAvailable,
      bar: perpBar,
      isBarClosed: true,
    });
    expect(capturedFreeze?.pairedSpotInstrumentId).toBe(BTC_SPOT.instrumentId);
    expect(capturedFreeze?.pairedSpotBars).toHaveLength(1);
    expect(capturedFreeze?.frozenExtraTimeframes).toContain("1h");

    const replay = await core.computeSnapshotReplay({
      snapshotId: "snap-h16",
      instrumentId: BTC_PERP.instrumentId,
      timeframe: "1m",
      cutoffTs: 120_000,
      reason: "ALERT_TRIGGER",
      sha256: "b".repeat(64),
      createdTs: 120_000,
      barCount: 1,
      derivativeCount: 1,
      frozenExtraTimeframes: capturedFreeze?.frozenExtraTimeframes,
      pairedSpotInstrumentId: capturedFreeze?.pairedSpotInstrumentId,
      pairedSpotBars: capturedFreeze?.pairedSpotBars,
      view: {
        instrument: BTC_PERP,
        timeframe: "1m",
        cutoffTs: 120_000,
        bars: [perpBar],
        derivatives: derivs,
        frozenExtraTimeframes: capturedFreeze?.frozenExtraTimeframes,
        pairedSpotInstrumentId: capturedFreeze?.pairedSpotInstrumentId,
        pairedSpotBars: capturedFreeze?.pairedSpotBars,
      },
    });
    expect(replay.marketDataSeries?.pairedSpotInstrumentId).toBe(BTC_SPOT.instrumentId);
    expect(replay.marketDataSeries?.points[0]?.basisBps).toBe("100");
  });

  it("M01: promotes remaining active round instruments when the first fails, logs anomaly, and retries later", async () => {
    const health = makeHealthSpy();
    const archived = new Set<string>();
    let failBtc = true;
    const df = createFakeDf({
      archivedSet: archived,
      onPromote: async (instrumentId) => {
        if (instrumentId === BTC_PERP.instrumentId && failBtc) {
          throw new Error("disk full");
        }
        archived.add(instrumentId);
        return true;
      },
    });
    const core = new DeterministicCore({
      dataFoundation: df,
      registry: new PluginRegistry(),
      healthReporter: health.reporter,
      now: () => 1_700_000_000_000,
      execution: { enabled: true },
    });
    cores.push(core);
    await core.executionEngine!.setMode("ACTIVE", "human-1", "test", "HUMAN");

    const r1 = await core.executionEngine!.evaluateRisk({
      plan: makePlan({ instrumentId: BTC_PERP.instrumentId, validUntilTs: 1_700_000_060_000 }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    const r2 = await core.executionEngine!.evaluateRisk({
      plan: makePlan({ instrumentId: ETH_PERP.instrumentId, entryPrice: assertDecimalStr("3000"), stopLossPrice: assertDecimalStr("2900"), takeProfitTargets: [{ price: assertDecimalStr("3300"), ratioPct: assertDecimalStr("100") }], validUntilTs: 1_700_000_060_000 }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("3000"),
    });
    if (r1.status !== "ALLOW" || !r1.approvedPlan || r2.status !== "ALLOW" || !r2.approvedPlan) {
      throw new Error("expected ALLOW");
    }
    await core.executionEngine!.submitApprovedPlan(r1.approvedPlan);
    await core.executionEngine!.submitApprovedPlan(r2.approvedPlan);
    await core.initialize();

    expect(archived.has(BTC_PERP.instrumentId)).toBe(false);
    expect(archived.has(ETH_PERP.instrumentId)).toBe(true);
    expect(health.anomalies.some((a) => a.code === "ARCHIVE_PROMOTION_FAILED")).toBe(true);

    failBtc = false;
    await core.executionEngine!.processMarketBar(
      makeBar(BTC_PERP.instrumentId, "1m", 1_700_000_000_000, "50000", "50100", "49900", "50050", {
        tsAvailable: 1_700_000_060_000,
      }),
      1_700_000_060_000,
    );
    const btcRound = core.executionEngine!.ledger.listRounds({
      instrumentId: BTC_PERP.instrumentId,
      activeOnly: true,
    })[0]!;
    await core.executionEngine!.intervene({
      commandId: "cmd-m01-retry",
      subAccountId: btcRound.subAccountId,
      roundId: btcRound.roundId,
      kind: "TIGHTEN_STOP",
      newStopLossPrice: assertDecimalStr("49200"),
      basedOnLedgerSeq: core.executionEngine!.ledger.getCurrentSeq(),
      actorId: "human-1",
      tsUtc: 1_700_000_061_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(archived.has(BTC_PERP.instrumentId)).toBe(true);
  });

  it("M04: getNextOrderLegSeq counts past LIMIT 200 without colliding clientOrderIds", () => {
    const ledger = new TwoPhaseLedger();
    try {
      const seen = new Set<string>();
      for (let i = 0; i < 205; i += 1) {
        const seq = ledger.getNextOrderLegSeq("round-m04", "HARD_STOP");
        expect(seq).toBe(i);
        const cid = makeClientOrderId("sl", "round-m04", "HARD_STOP", seq);
        expect(seen.has(cid)).toBe(false);
        seen.add(cid);
        ledger.saveOrder({
          orderId: `ord-${i}`,
          clientOrderId: cid,
          subAccountId: "paper-default",
          roundId: "round-m04",
          instrumentId: BTC_PERP.instrumentId,
          side: "SELL",
          type: "STOP_MARKET",
          purpose: "HARD_STOP",
          status: i < 204 ? "CANCELLED" : "OPEN",
          stopPrice: assertDecimalStr("49000"),
          requestedQty: assertDecimalStr("0.1"),
          filledQty: assertDecimalStr("0"),
          fee: assertDecimalStr("0"),
          feeAsset: "USDT",
          reduceOnly: true,
          postOnly: false,
          createdTs: 1000 + i,
          updatedTs: 1000 + i,
        });
      }
      expect(ledger.getNextOrderLegSeq("round-m04", "HARD_STOP")).toBe(205);
    } finally {
      ledger.close();
    }
  });

  it("M05: TIME_STOP checks in-flight OPEN exit orders via queryOrder and avoids duplicate submissions", async () => {
    let clock = 1_700_000_000_000;
    let timeStopSubmits = 0;
    let queryStatus: "OPEN" | "REJECTED" = "OPEN";
    const liveAdapter: ExecutionVenuePort = {
      venue: "binance",
      isLive: true,
      submitOrder: async (req) => {
        if (req.purpose === "TIME_STOP") {
          timeStopSubmits += 1;
          return {
            clientOrderId: req.clientOrderId,
            exchangeOrderId: `ts-${timeStopSubmits}`,
            status: "OPEN",
            filledQty: assertDecimalStr("0"),
            fee: assertDecimalStr("0"),
            feeAsset: "USDT",
            isMaker: false,
            tsUtc: clock,
          };
        }
        return {
          clientOrderId: req.clientOrderId,
          exchangeOrderId: "entry-1",
          status: "FILLED",
          filledQty: req.qty,
          avgFillPrice: assertDecimalStr("50000"),
          fee: assertDecimalStr("0"),
          feeAsset: "USDT",
          isMaker: false,
          tsUtc: clock,
        };
      },
      cancelOrder: async (p) => ({ clientOrderId: p.clientOrderId, cancelled: true, tsUtc: clock }),
      replaceStopOrder: async (p) => ({
        clientOrderId: p.newClientOrderId,
        algoOrderId: "sl-1",
        status: "OPEN",
        filledQty: assertDecimalStr("0"),
        fee: assertDecimalStr("0"),
        feeAsset: "USDT",
        isMaker: false,
        tsUtc: clock,
      }),
      queryOrder: async (p) => ({
        clientOrderId: p.clientOrderId,
        instrumentId: BTC_PERP.instrumentId,
        symbol: BTC_PERP.symbol,
        side: "SELL",
        type: "MARKET",
        isAlgo: false,
        status: queryStatus,
        qty: assertDecimalStr("0.1"),
        filledQty: assertDecimalStr("0"),
        reduceOnly: true,
        updatedTs: clock,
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
      healthReader: NOOP_HEALTH_READER,
      defaultSubAccount: createDefaultSubAccountConfig("live-m05", clock, { mode: "live" }),
    });
    engines.push(eng);
    eng.registerVenueAdapter("live-m05", liveAdapter);
    const risk = await eng.evaluateRisk({
      plan: makePlan({ subAccountId: "live-m05", maxHoldingMs: 60_000, validUntilTs: clock + 60_000 }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    if (risk.status !== "ALLOW" || !risk.approvedPlan) throw new Error("expected ALLOW");
    await eng.submitApprovedPlan(risk.approvedPlan);

    // Bar 1 past maxHoldingMs submits TIME_STOP -> returns OPEN
    clock += 120_000;
    await eng.processMarketBar(
      makeBar(BTC_PERP.instrumentId, "1m", clock - 60_000, "50000", "50100", "49900", "50000", {
        tsAvailable: clock,
      }),
      clock,
    );
    expect(timeStopSubmits).toBe(1);

    // Bar 2 sees existing TIME_STOP still OPEN -> does NOT duplicate
    clock += 60_000;
    await eng.processMarketBar(
      makeBar(BTC_PERP.instrumentId, "1m", clock - 60_000, "50000", "50100", "49900", "50000", {
        tsAvailable: clock,
      }),
      clock,
    );
    expect(timeStopSubmits).toBe(1);

    // Bar 3: venue reports terminal REJECTED -> new TIME_STOP may be submitted
    queryStatus = "REJECTED";
    clock += 60_000;
    await eng.processMarketBar(
      makeBar(BTC_PERP.instrumentId, "1m", clock - 60_000, "50000", "50100", "49900", "50000", {
        tsAvailable: clock,
      }),
      clock,
    );
    expect(timeStopSubmits).toBe(2);
  });
});
