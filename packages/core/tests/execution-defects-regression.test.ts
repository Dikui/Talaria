import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  NOOP_HEALTH_READER,
  assertDecimalStr,
  type ApprovedExecutionPlan,
  type BarRecord,
  type CoreEvent,
  type DataFoundationPort,
  type ExecutionRiskResult,
  type Instrument,
  type InstrumentCatalog,
  type MarketTickEvent,
  type RiskVerdict,
  type TradePlanPayload,
} from "@talaria/types";
import { DeterministicCore } from "../src/deterministic-core.js";
import { CoreEventStreamImpl } from "../src/event-stream.js";
import {
  ExecutionEngine,
  PaperExecutionAdapter,
  PositionRoundMachine,
  TwoPhaseLedger,
  createDefaultSubAccountConfig,
  evaluateRiskPipeline,
  utcDayStartTs,
  type ExecutionVenuePort,
} from "../src/execution/index.js";

const tempDirs: string[] = [];
const engines: ExecutionEngine[] = [];
const ledgers: TwoPhaseLedger[] = [];
const cores: DeterministicCore[] = [];

function makeTempDb(prefix = "talaria-defects-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return path.join(dir, "execution_ledger.sqlite");
}

function makeBtc(): Instrument {
  return {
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
    minQty: assertDecimalStr("0.001"),
    maxQty: assertDecimalStr("1000"),
    minNotional: assertDecimalStr("5"),
    maxLeverage: 125,
    defaultMakerFeeRate: assertDecimalStr("0.0002"),
    defaultTakerFeeRate: assertDecimalStr("0.0005"),
    liquidationFeeRate: assertDecimalStr("0.005"),
    active: true,
  };
}

function makeEth(): Instrument {
  return {
    instrumentId: "BINANCE:ETH-USDT-PERP",
    venue: "binance",
    symbol: "ETH/USDT:USDT",
    baseAsset: "ETH",
    quoteAsset: "USDT",
    contractType: "perpetual",
    priceTick: assertDecimalStr("0.1"),
    qtyStep: assertDecimalStr("0.01"),
    priceScale: 1,
    qtyScale: 2,
    minQty: assertDecimalStr("0.01"),
    maxQty: assertDecimalStr("10000"),
    minNotional: assertDecimalStr("5"),
    maxLeverage: 100,
    defaultMakerFeeRate: assertDecimalStr("0.0002"),
    defaultTakerFeeRate: assertDecimalStr("0.0005"),
    liquidationFeeRate: assertDecimalStr("0.005"),
    active: true,
  };
}

function makeCatalog(items: readonly Instrument[] = [makeBtc(), makeEth()]): InstrumentCatalog {
  return {
    get: (id) => items.find((i) => i.instrumentId === id) ?? null,
    list: () => items,
    findBySymbol: (v, s) => items.find((i) => i.venue === v && i.symbol === s) ?? null,
  };
}

function makeStubDataFoundation(catalog: InstrumentCatalog): DataFoundationPort {
  return {
    instruments: catalog,
    subscribeRealtime: () => ({ async *[Symbol.asyncIterator]() {} }),
    queryPit: async (opts) => ({
      instrument: catalog.get(opts.instrumentId)!,
      timeframe: opts.timeframe,
      cutoffTs: opts.cutoffTs,
      bars: [],
      derivatives: [],
    }),
    freezeEvidenceSnapshot: async (opts, reason) => ({
      snapshotId: "snap-1",
      instrumentId: opts.instrumentId,
      timeframe: opts.timeframe,
      cutoffTs: opts.cutoffTs,
      reason,
      sha256: "a".repeat(64),
      createdTs: 0,
      barCount: 0,
      derivativeCount: 0,
    }),
    getEvidenceSnapshot: async () => null,
  };
}

function makePlan(overrides: Partial<TradePlanPayload> = {}): TradePlanPayload {
  return {
    subAccountId: "paper-default",
    instrumentId: "BINANCE:BTC-USDT-PERP",
    direction: "long",
    entryType: "MARKET",
    entryPrice: assertDecimalStr("50000"),
    stopLossPrice: assertDecimalStr("49000"),
    takeProfitTargets: [{ price: assertDecimalStr("52500"), ratioPct: assertDecimalStr("100") }],
    sizingMode: "fixed_qty",
    fixedQty: assertDecimalStr("0.1"),
    leverage: 10,
    validUntilTs: 2_000_000_000_000,
    ...overrides,
  };
}

function expectApprovedPlan(result: ExecutionRiskResult): ApprovedExecutionPlan {
  if (
    result.status === "DISABLED_IN_PHASE1" ||
    result.status === "IGNORED_ANALYSIS_ONLY" ||
    !result.approvedPlan
  ) {
    throw new Error(`Expected approvedPlan, got ${JSON.stringify(result)}`);
  }
  return result.approvedPlan;
}

function expectDeniedWithCode(result: ExecutionRiskResult, expectedCode: string): RiskVerdict {
  if (result.status === "DISABLED_IN_PHASE1" || result.status === "IGNORED_ANALYSIS_ONLY") {
    throw new Error(`Expected DENY verdict, got ${result.status}`);
  }
  expect(result.status).toBe("DENY");
  expect(result.code).toBe(expectedCode);
  return result;
}

afterEach(() => {
  while (cores.length > 0) {
    cores.pop()?.close();
  }
  while (engines.length > 0) {
    engines.pop()?.close();
  }
  while (ledgers.length > 0) {
    ledgers.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Execution defects regression suite (01, 02, 03, 04, 05, 06, 10)", () => {
  it("Defect 01: settles paper funding idempotently without charging predicted polls before funding boundary", async () => {
    let clock = 1_700_000_000_000;
    const stream = new CoreEventStreamImpl();
    const events: CoreEvent[] = [];
    stream.subscribe((e) => events.push(e));
    const engine = new ExecutionEngine({
      eventStream: stream,
      ledgerDbPath: makeTempDb(),
      instrumentCatalog: makeCatalog(),
      initialMode: "ACTIVE",
      now: () => clock,
      healthReader: NOOP_HEALTH_READER,
      paperAdapter: new PaperExecutionAdapter("paper", assertDecimalStr("0")),
    });
    engines.push(engine);

    const verdict = await engine.evaluateRisk({
      plan: makePlan({ validUntilTs: clock + 600_000 }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    expect(verdict.status).toBe("ALLOW");
    const submitted = await engine.submitApprovedPlan((verdict as { approvedPlan: unknown }).approvedPlan);
    const roundId = submitted.round.roundId;

    await engine.processDerivativeRecord({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      kind: "mark_price",
      tsEvent: clock,
      tsAvailable: clock,
      value: assertDecimalStr("50000"),
    });

    const boundaryTs = clock + 3_600_000;

    // Historical settlement before position was opened must not be charged
    await engine.processDerivativeRecord({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      kind: "funding_rate",
      granularity: "settlement",
      tsEvent: clock - 10_000,
      tsAvailable: clock,
      value: assertDecimalStr("0.01"),
    });
    expect(engine.ledger.getRound(roundId)?.netFunding).toBe("0");

    // Predicted/live funding updates before boundaryTs must NOT charge funding
    await engine.processDerivativeRecord({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      kind: "funding_rate",
      granularity: "predicted",
      tsEvent: clock + 60_000,
      tsAvailable: clock + 60_000,
      value: assertDecimalStr("0.001"),
      nextFundingTs: boundaryTs,
    });
    await engine.processDerivativeRecord({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      kind: "funding_rate",
      tsEvent: clock + 900_000,
      tsAvailable: clock + 900_000,
      value: assertDecimalStr("0.0015"),
      nextFundingTs: boundaryTs,
    });
    await engine.processDerivativeRecord({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      kind: "funding_rate",
      granularity: "live",
      tsEvent: clock + 1_800_000,
      tsAvailable: clock + 1_800_000,
      value: assertDecimalStr("0.002"),
      nextFundingTs: boundaryTs,
    });
    // Historical settlement carrying future nextFundingTs must NOT overwrite cached predicted rate (0.002)
    await engine.processDerivativeRecord({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      kind: "funding_rate",
      granularity: "settlement",
      tsEvent: clock - 5_000,
      tsAvailable: clock + 1_850_000,
      value: assertDecimalStr("0.009"),
      nextFundingTs: boundaryTs,
    });
    expect(engine.ledger.getRound(roundId)?.netFunding).toBe("0");
    expect(
      engine.ledger.listTransfers({ roundId }).filter((t) => t.purpose === "FUNDING_SETTLEMENT"),
    ).toHaveLength(0);

    // Predicted poll crossing boundaryTs settles previous funding window once using prev.value (0.002)
    await engine.processDerivativeRecord({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      kind: "funding_rate",
      granularity: "predicted",
      tsEvent: boundaryTs + 1_000,
      tsAvailable: boundaryTs + 1_000,
      value: assertDecimalStr("0.0005"),
      nextFundingTs: boundaryTs + 28_800_000,
    });
    // -0.1 BTC * 50000 * 0.002 = -10 USDT
    expect(engine.ledger.getRound(roundId)?.netFunding).toBe("-10");

    // Authoritative settlement event for the same boundaryTs + duplicate replay must NOT double-charge
    await engine.processDerivativeRecord({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      kind: "funding_rate",
      granularity: "settlement",
      tsEvent: boundaryTs,
      tsAvailable: boundaryTs + 2_000,
      value: assertDecimalStr("0.002"),
    });
    await engine.processDerivativeRecord({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      kind: "funding_rate",
      granularity: "settlement",
      tsEvent: boundaryTs,
      tsAvailable: boundaryTs + 3_000,
      value: assertDecimalStr("0.002"),
    });

    expect(engine.ledger.getRound(roundId)?.netFunding).toBe("-10");
    expect(
      engine.ledger.listTransfers({ roundId }).filter((t) => t.purpose === "FUNDING_SETTLEMENT"),
    ).toHaveLength(1);

    // Duplicate explicit settlement on next window also applies exactly once
    const secondBoundaryTs = boundaryTs + 28_800_000;
    await engine.processDerivativeRecord({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      kind: "funding_rate",
      granularity: "settlement",
      tsEvent: secondBoundaryTs,
      tsAvailable: secondBoundaryTs,
      value: assertDecimalStr("0.001"),
    });
    await engine.processDerivativeRecord({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      kind: "funding_rate",
      granularity: "settlement",
      tsEvent: secondBoundaryTs,
      tsAvailable: secondBoundaryTs + 100,
      value: assertDecimalStr("0.001"),
    });
    // -10 + (-0.1 * 50000 * 0.001 = -5) = -15
    expect(engine.ledger.getRound(roundId)?.netFunding).toBe("-15");
    expect(
      engine.ledger.listTransfers({ roundId }).filter((t) => t.purpose === "FUNDING_SETTLEMENT"),
    ).toHaveLength(2);
    expect(engine.ledger.verifyAllTransfersBalanced().globalSum).toBe("0");
  });

  it("Defect 02: prevents same-bar SL & TP double fill, caps excess reduceOnly fills, and guards recordFill", async () => {
    let clock = 1_700_000_000_000;
    const stream = new CoreEventStreamImpl();
    const engine = new ExecutionEngine({
      eventStream: stream,
      ledgerDbPath: makeTempDb(),
      instrumentCatalog: makeCatalog(),
      initialMode: "ACTIVE",
      now: () => clock,
      healthReader: NOOP_HEALTH_READER,
      paperAdapter: new PaperExecutionAdapter("paper", assertDecimalStr("0")),
    });
    engines.push(engine);

    const verdict = await engine.evaluateRisk({
      plan: makePlan({
        entryPrice: assertDecimalStr("50000"),
        stopLossPrice: assertDecimalStr("49000"),
        takeProfitTargets: [{ price: assertDecimalStr("52000"), ratioPct: assertDecimalStr("100") }],
        validUntilTs: clock + 600_000,
      }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    const opened = await engine.submitApprovedPlan((verdict as { approvedPlan: unknown }).approvedPlan);
    const roundId = opened.round.roundId;

    // Wild bar touching BOTH SL (49000) and TP (52000): pessimistic SL wins, TP cancelled & skipped
    clock += 60_000;
    await engine.processMarketBar(
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        tsEvent: clock - 60_000,
        tsAvailable: clock,
        open: assertDecimalStr("50000"),
        high: assertDecimalStr("52500"),
        low: assertDecimalStr("48500"),
        close: assertDecimalStr("51500"),
        volume: assertDecimalStr("100"),
        isClosed: true,
      },
      clock,
    );

    const closedRound = engine.ledger.getRound(roundId)!;
    expect(closedRound.status).toBe("CLOSED");
    expect(closedRound.currentQty).toBe("0");
    expect(Number(closedRound.realizedPnl)).toBe(-100);
    const fills = await engine.listFills({ roundId });
    expect(fills).toHaveLength(2);
    expect(fills[0]!.price).toBe("49000");

    const orders = await engine.listOrders({ roundId });
    const tpOrder = orders.find((o) => o.purpose === "TAKE_PROFIT")!;
    expect(tpOrder.status).toBe("CANCELLED");
    expect(engine.ledger.verifyAllTransfersBalanced().globalSum).toBe("0");

    // Defense-in-depth: PositionRoundMachine.recordFill rejects exit fill on closed round
    const sub = engine.ledger.getSubAccount("paper-default")!;
    expect(() =>
      engine.roundMachine.recordFill({
        roundId,
        orderId: tpOrder.orderId,
        fillPrice: assertDecimalStr("52000"),
        fillQty: assertDecimalStr("0.1"),
        fee: assertDecimalStr("0"),
        feeAsset: "USDT",
        isMaker: false,
        tsUtc: clock + 1_000,
        subAccount: sub,
      }),
    ).toThrow(/ROUND_ALREADY_CLOSED/);

    // Direct PaperExecutionAdapter check: full TP + duplicate reduceOnly TP only emits 1 fill,
    // while two 50% partial TPs on the same bar emit both up to remaining position qty.
    const adapter = new PaperExecutionAdapter("paper", assertDecimalStr("0"));
    const btc = makeBtc();
    await adapter.submitOrder({
      subAccountId: "paper-default",
      roundId: "r-dup",
      instrument: btc,
      clientOrderId: "sl-dup",
      side: "SELL",
      type: "STOP_MARKET",
      purpose: "HARD_STOP",
      qty: assertDecimalStr("0.1"),
      stopPrice: assertDecimalStr("49000"),
      reduceOnly: true,
      postOnly: false,
      marginMode: "isolated",
      leverage: 10,
      tsUtc: 1000,
    });
    await adapter.submitOrder({
      subAccountId: "paper-default",
      roundId: "r-dup",
      instrument: btc,
      clientOrderId: "tp-full",
      side: "SELL",
      type: "TAKE_PROFIT_MARKET",
      purpose: "TAKE_PROFIT",
      qty: assertDecimalStr("0.1"),
      stopPrice: assertDecimalStr("52000"),
      reduceOnly: true,
      postOnly: false,
      marginMode: "isolated",
      leverage: 10,
      tsUtc: 1000,
    });
    await adapter.submitOrder({
      subAccountId: "paper-default",
      roundId: "r-dup",
      instrument: btc,
      clientOrderId: "tp-extra",
      side: "SELL",
      type: "TAKE_PROFIT_MARKET",
      purpose: "TAKE_PROFIT",
      qty: assertDecimalStr("0.1"),
      stopPrice: assertDecimalStr("52100"),
      reduceOnly: true,
      postOnly: false,
      marginMode: "isolated",
      leverage: 10,
      tsUtc: 1000,
    });

    const dupFills = adapter.onMarketBar(
      {
        instrumentId: btc.instrumentId,
        timeframe: "1m",
        tsEvent: 2000,
        tsAvailable: 2000,
        open: assertDecimalStr("50000"),
        high: assertDecimalStr("52500"),
        low: assertDecimalStr("49500"),
        close: assertDecimalStr("52400"),
        volume: assertDecimalStr("10"),
        isClosed: true,
      },
      2000,
    );
    expect(dupFills).toHaveLength(1);
    expect(dupFills[0]!.fillQty).toBe("0.1");
    expect(await adapter.queryOpenAlgoOrders(btc)).toHaveLength(0);

    // Partial TPs (50% + 50%) both fill when SL not hit
    await adapter.submitOrder({
      subAccountId: "paper-default",
      roundId: "r-split",
      instrument: btc,
      clientOrderId: "sl-split",
      side: "SELL",
      type: "STOP_MARKET",
      purpose: "HARD_STOP",
      qty: assertDecimalStr("0.1"),
      stopPrice: assertDecimalStr("49000"),
      reduceOnly: true,
      postOnly: false,
      marginMode: "isolated",
      leverage: 10,
      tsUtc: 3000,
    });
    await adapter.submitOrder({
      subAccountId: "paper-default",
      roundId: "r-split",
      instrument: btc,
      clientOrderId: "tp-split-1",
      side: "SELL",
      type: "TAKE_PROFIT_MARKET",
      purpose: "TAKE_PROFIT",
      qty: assertDecimalStr("0.05"),
      stopPrice: assertDecimalStr("51000"),
      reduceOnly: true,
      postOnly: false,
      marginMode: "isolated",
      leverage: 10,
      tsUtc: 3000,
    });
    await adapter.submitOrder({
      subAccountId: "paper-default",
      roundId: "r-split",
      instrument: btc,
      clientOrderId: "tp-split-2",
      side: "SELL",
      type: "TAKE_PROFIT_MARKET",
      purpose: "TAKE_PROFIT",
      qty: assertDecimalStr("0.05"),
      stopPrice: assertDecimalStr("52000"),
      reduceOnly: true,
      postOnly: false,
      marginMode: "isolated",
      leverage: 10,
      tsUtc: 3000,
    });
    const splitFills = adapter.onMarketBar(
      {
        instrumentId: btc.instrumentId,
        timeframe: "1m",
        tsEvent: 4000,
        tsAvailable: 4000,
        open: assertDecimalStr("50000"),
        high: assertDecimalStr("52500"),
        low: assertDecimalStr("49500"),
        close: assertDecimalStr("52400"),
        volume: assertDecimalStr("10"),
        isClosed: true,
      },
      4000,
    );
    expect(splitFills).toHaveLength(2);
    expect(splitFills.map((f) => f.fillQty)).toEqual(["0.05", "0.05"]);
    expect(await adapter.queryOpenAlgoOrders(btc)).toHaveLength(0);
  });

  it("Defect 03: enforces atomic single active round across pending reserves, round machine, and SQLite unique index", async () => {
    const clock = 1_700_000_000_000;
    const stream = new CoreEventStreamImpl();
    const engine = new ExecutionEngine({
      eventStream: stream,
      ledgerDbPath: makeTempDb(),
      instrumentCatalog: makeCatalog(),
      initialMode: "ACTIVE",
      now: () => clock,
      healthReader: NOOP_HEALTH_READER,
    });
    engines.push(engine);

    // 1. Concurrent/duplicate evaluateRisk before submitApprovedPlan is blocked
    const plan1 = makePlan({ entryType: "LIMIT", entryPrice: assertDecimalStr("49500"), validUntilTs: clock + 600_000 });
    const v1 = await engine.evaluateRisk({ plan: plan1, principal: "HUMAN", marketPrice: assertDecimalStr("50000") });
    expect(v1.status).toBe("ALLOW");

    const v2 = await engine.evaluateRisk({ plan: plan1, principal: "HUMAN", marketPrice: assertDecimalStr("50000") });
    expectDeniedWithCode(v2, "ACTIVE_ROUND_EXISTS");
    expect(engine.ledger.listTransfers({ subAccountId: "paper-default", status: "pending" })).toHaveLength(1);

    // Different instrument is still allowed
    const ethVerdict = await engine.evaluateRisk({
      plan: makePlan({
        instrumentId: "BINANCE:ETH-USDT-PERP",
        entryType: "LIMIT",
        entryPrice: assertDecimalStr("2950"),
        stopLossPrice: assertDecimalStr("2850"),
        takeProfitTargets: [{ price: assertDecimalStr("3300"), ratioPct: assertDecimalStr("100") }],
        fixedQty: assertDecimalStr("1"),
        validUntilTs: clock + 600_000,
      }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("3000"),
    });
    expect(ethVerdict.status).toBe("ALLOW");

    // 2. Submit BTC plan -> creates active PENDING_ENTRY round; PositionRoundMachine rejects duplicate non-addon
    const approved1 = expectApprovedPlan(v1);
    const submitted = await engine.submitApprovedPlan(approved1);
    expect(submitted.round.status).toBe("PENDING_ENTRY");

    expect(() =>
      engine.roundMachine.openOrPrepareRound({
        plan: { ...approved1, planId: "plan-dup-2", roundId: "round-dup-2", pendingTransferId: "pend-plan-dup-2" },
        mode: "paper",
        clientOrderId: "cid-dup-2",
      }),
    ).toThrow(/ACTIVE_ROUND_EXISTS/);

    // Add-on checks: wrong target roundId or direction throws TARGET_ROUND_MISMATCH
    expect(() =>
      engine.roundMachine.openOrPrepareRound({
        plan: {
          ...approved1,
          planId: "plan-addon-bad-id",
          roundId: "round-nonexistent",
          isAddOn: true,
          pendingTransferId: "pend-plan-addon-bad-id",
        },
        mode: "paper",
        clientOrderId: "cid-addon-bad-id",
      }),
    ).toThrow(/TARGET_ROUND_MISMATCH/);

    expect(() =>
      engine.roundMachine.openOrPrepareRound({
        plan: {
          ...approved1,
          planId: "plan-addon-bad-dir",
          direction: "short",
          isAddOn: true,
          pendingTransferId: "pend-plan-addon-bad-dir",
        },
        mode: "paper",
        clientOrderId: "cid-addon-bad-dir",
      }),
    ).toThrow(/TARGET_ROUND_MISMATCH/);

    // Direct SQLite partial unique index rejects inserting a second active round for same subAccount + instrument
    expect(() =>
      engine.ledger.saveRound(
        {
          ...submitted.round,
          roundId: "round-sql-dup",
        },
        clock + 1000,
      ),
    ).toThrow(/UNIQUE constraint failed/i);

    // Add-on when NO active round exists throws ACTIVE_ROUND_REQUIRED
    expect(() =>
      engine.roundMachine.openOrPrepareRound({
        plan: {
          ...approved1,
          instrumentId: "BINANCE:ETH-USDT-PERP",
          planId: "plan-addon-no-round",
          roundId: "round-eth-missing",
          isAddOn: true,
          pendingTransferId: "pend-plan-addon-no-round",
        },
        mode: "paper",
        clientOrderId: "cid-addon-no-round",
      }),
    ).toThrow(/ACTIVE_ROUND_REQUIRED/);
  });

  it("Defect 04: ignores pre-order bar extremes mid-bar and ignores coarser timeframes in DeterministicCore", async () => {
    // Part A: PaperExecutionAdapter pre-order extremes & tsUtc < req.tsUtc
    const adapter = new PaperExecutionAdapter("paper", assertDecimalStr("0"));
    const btc = makeBtc();
    const barOpenTs = 1_700_000_000_000;
    const orderPlacedTs = barOpenTs + 900_000; // 15m into a 1h bar

    await adapter.submitOrder({
      subAccountId: "paper-default",
      roundId: "r-mid",
      instrument: btc,
      clientOrderId: "lim-mid",
      side: "BUY",
      type: "LIMIT",
      purpose: "ENTRY",
      qty: assertDecimalStr("0.1"),
      price: assertDecimalStr("49000"),
      reduceOnly: false,
      postOnly: false,
      marginMode: "isolated",
      leverage: 10,
      tsUtc: orderPlacedTs,
    });
    await adapter.submitOrder({
      subAccountId: "paper-default",
      roundId: "r-mid-tp",
      instrument: btc,
      clientOrderId: "tp-mid",
      side: "SELL",
      type: "TAKE_PROFIT_MARKET",
      purpose: "TAKE_PROFIT",
      qty: assertDecimalStr("0.1"),
      stopPrice: assertDecimalStr("51500"),
      reduceOnly: true,
      postOnly: false,
      marginMode: "isolated",
      leverage: 10,
      tsUtc: orderPlacedTs,
    });

    const staleBar: BarRecord = {
      instrumentId: btc.instrumentId,
      timeframe: "1h",
      tsEvent: barOpenTs,
      tsAvailable: orderPlacedTs - 1_000,
      open: assertDecimalStr("50000"),
      high: assertDecimalStr("52500"),
      low: assertDecimalStr("48000"),
      close: assertDecimalStr("50100"),
      volume: assertDecimalStr("100"),
      isClosed: false,
    };
    // tsUtc < req.tsUtc -> skipped
    expect(adapter.onMarketBar(staleBar, orderPlacedTs - 1_000)).toHaveLength(0);

    // Mid-bar tick after orderPlacedTs, bar.tsEvent < req.tsUtc -> ONLY matches bar.close (50100), not 48000/52500
    expect(
      adapter.onMarketBar({ ...staleBar, tsAvailable: orderPlacedTs + 60_000 }, orderPlacedTs + 60_000),
    ).toHaveLength(0);

    // Mid-bar price actually moves down to close = 48800 (< 49000) -> fills LIMIT using bar.close (48800)
    const midFill = adapter.onMarketBar(
      {
        ...staleBar,
        tsAvailable: orderPlacedTs + 120_000,
        close: assertDecimalStr("48800"),
      },
      orderPlacedTs + 120_000,
    );
    expect(midFill).toHaveLength(1);
    expect(midFill[0]!.clientOrderId).toBe("lim-mid");
    expect(midFill[0]!.fillPrice).toBe("48800");

    // New bar starting AFTER orderPlacedTs uses full bar.high/low
    const nextBarTs = barOpenTs + 3_600_000;
    const nextFill = adapter.onMarketBar(
      {
        instrumentId: btc.instrumentId,
        timeframe: "1h",
        tsEvent: nextBarTs,
        tsAvailable: nextBarTs + 60_000,
        open: assertDecimalStr("50000"),
        high: assertDecimalStr("51800"),
        low: assertDecimalStr("49800"),
        close: assertDecimalStr("50200"),
        volume: assertDecimalStr("50"),
        isClosed: true,
      },
      nextBarTs + 60_000,
    );
    expect(nextFill).toHaveLength(1);
    expect(nextFill[0]!.clientOrderId).toBe("tp-mid");

    // Part B: DeterministicCore ignores coarser timeframe ticks once finer timeframe is observed
    let clock = 1_700_000_000_000;
    const catalog = makeCatalog();
    const core = new DeterministicCore({
      dataFoundation: makeStubDataFoundation(catalog),
      includeClassicIndicators: false,
      execution: {
        enabled: true,
        ledgerDbPath: makeTempDb(),
        paperAdapter: new PaperExecutionAdapter("paper", assertDecimalStr("0")),
      },
      now: () => clock,
    });
    cores.push(core);
    await core.executionSeam.setMode?.("ACTIVE", "human-1", "test", "HUMAN");

    const v = await core.executionSeam.evaluateRisk({
      plan: makePlan({ validUntilTs: clock + 600_000 }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    const opened = (await core.executionSeam.submitApprovedPlan((v as { approvedPlan: unknown }).approvedPlan)) as {
      readonly round: { readonly roundId: string };
    };

    // Observe 1m tick first
    clock += 60_000;
    const tick1m: MarketTickEvent = {
      instrumentId: btc.instrumentId,
      timeframe: "1m",
      tsEvent: clock - 60_000,
      tsAvailable: clock,
      bar: {
        instrumentId: btc.instrumentId,
        timeframe: "1m",
        tsEvent: clock - 60_000,
        tsAvailable: clock,
        open: assertDecimalStr("50000"),
        high: assertDecimalStr("50100"),
        low: assertDecimalStr("49900"),
        close: assertDecimalStr("50050"),
        volume: assertDecimalStr("10"),
        isClosed: true,
      },
      isBarClosed: true,
    };
    await core.processMarketTick(tick1m);

    // Coarser 1h tick with wild extremes breaching both SL and TP must NOT execute
    await core.processMarketTick({
      instrumentId: btc.instrumentId,
      timeframe: "1h",
      tsEvent: clock - 3_600_000,
      tsAvailable: clock,
      bar: {
        instrumentId: btc.instrumentId,
        timeframe: "1h",
        tsEvent: clock - 3_600_000,
        tsAvailable: clock,
        open: assertDecimalStr("50000"),
        high: assertDecimalStr("55000"),
        low: assertDecimalStr("45000"),
        close: assertDecimalStr("50050"),
        volume: assertDecimalStr("500"),
        isClosed: false,
      },
      isBarClosed: false,
    });
    expect(core.executionEngine!.ledger.getRound(opened.round.roundId)?.status).toBe(
      "ACTIVE_PROTECTED",
    );

    // Finest updates dynamically when coarser arrives before finer
    const eth = makeEth();
    const ethVerdict = await core.executionSeam.evaluateRisk({
      plan: makePlan({
        instrumentId: eth.instrumentId,
        entryPrice: assertDecimalStr("3000"),
        stopLossPrice: assertDecimalStr("2900"),
        takeProfitTargets: [{ price: assertDecimalStr("3300"), ratioPct: assertDecimalStr("100") }],
        fixedQty: assertDecimalStr("1"),
        validUntilTs: clock + 600_000,
      }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("3000"),
    });
    const ethRound = (await core.executionSeam.submitApprovedPlan(
      (ethVerdict as { approvedPlan: unknown }).approvedPlan,
    )) as { readonly round: { readonly roundId: string } };

    // First 15m tick -> accepted initially
    await core.processMarketTick({
      instrumentId: eth.instrumentId,
      timeframe: "15m",
      tsEvent: clock,
      tsAvailable: clock,
      bar: {
        instrumentId: eth.instrumentId,
        timeframe: "15m",
        tsEvent: clock,
        tsAvailable: clock,
        open: assertDecimalStr("3000"),
        high: assertDecimalStr("3010"),
        low: assertDecimalStr("2990"),
        close: assertDecimalStr("3005"),
        volume: assertDecimalStr("20"),
        isClosed: false,
      },
      isBarClosed: false,
    });
    // Now 1m tick arrives -> 1m becomes finest for ETH
    clock += 60_000;
    await core.processMarketTick({
      instrumentId: eth.instrumentId,
      timeframe: "1m",
      tsEvent: clock - 60_000,
      tsAvailable: clock,
      bar: {
        instrumentId: eth.instrumentId,
        timeframe: "1m",
        tsEvent: clock - 60_000,
        tsAvailable: clock,
        open: assertDecimalStr("3005"),
        high: assertDecimalStr("3015"),
        low: assertDecimalStr("2995"),
        close: assertDecimalStr("3010"),
        volume: assertDecimalStr("5"),
        isClosed: true,
      },
      isBarClosed: true,
    });
    // Subsequent 15m tick with SL-breaching low must now be ignored
    await core.processMarketTick({
      instrumentId: eth.instrumentId,
      timeframe: "15m",
      tsEvent: clock - 900_000,
      tsAvailable: clock,
      bar: {
        instrumentId: eth.instrumentId,
        timeframe: "15m",
        tsEvent: clock - 900_000,
        tsAvailable: clock,
        open: assertDecimalStr("3000"),
        high: assertDecimalStr("3010"),
        low: assertDecimalStr("2500"),
        close: assertDecimalStr("3010"),
        volume: assertDecimalStr("200"),
        isClosed: false,
      },
      isBarClosed: false,
    });
    expect(core.executionEngine!.ledger.getRound(ethRound.round.roundId)?.status).toBe(
      "ACTIVE_PROTECTED",
    );
  });

  it("Defect 05: resets dailyPnl across UTC midnight in ledger stats, summary, risk guard, and recordFill", async () => {
    const day1Late = Date.UTC(2026, 11, 16, 23, 30, 0);
    let clock = day1Late;
    const stream = new CoreEventStreamImpl();
    const engine = new ExecutionEngine({
      eventStream: stream,
      ledgerDbPath: makeTempDb(),
      instrumentCatalog: makeCatalog(),
      initialMode: "ACTIVE",
      now: () => clock,
      healthReader: NOOP_HEALTH_READER,
      paperAdapter: new PaperExecutionAdapter("paper", assertDecimalStr("0")),
      defaultSubAccount: createDefaultSubAccountConfig("paper-default", clock, {
        dailyLossLimitPct: assertDecimalStr("5"),
        maxSingleRPct: assertDecimalStr("10"),
        maxOpenRiskR: assertDecimalStr("20"),
        peakDrawdownSoftPct: assertDecimalStr("20"),
        peakDrawdownHardPct: assertDecimalStr("30"),
      }),
    });
    engines.push(engine);

    // Open and close a losing trade (-600 USDT = -6% > 5% limit) on Dec 16 UTC
    const v1 = await engine.evaluateRisk({
      plan: makePlan({
        entryPrice: assertDecimalStr("50000"),
        stopLossPrice: assertDecimalStr("49000"),
        takeProfitTargets: [{ price: assertDecimalStr("52500"), ratioPct: assertDecimalStr("100") }],
        fixedQty: assertDecimalStr("0.6"),
        validUntilTs: clock + 600_000,
      }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    expect(v1.status).toBe("ALLOW");
    await engine.submitApprovedPlan((v1 as { approvedPlan: unknown }).approvedPlan);

    clock += 60_000;
    await engine.processMarketBar(
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        tsEvent: clock - 60_000,
        tsAvailable: clock,
        open: assertDecimalStr("50000"),
        high: assertDecimalStr("50000"),
        low: assertDecimalStr("48900"),
        close: assertDecimalStr("49000"),
        volume: assertDecimalStr("10"),
        isClosed: true,
      },
      clock,
    );

    const day1Summary = await engine.getAccountSummary("paper-default");
    expect(Number(day1Summary!.dailyPnl)).toBeLessThan(-500);

    // Same UTC day -> blocked by DAILY_LOSS_LIMIT_BREAKER
    const sameDayBlocked = await engine.evaluateRisk({
      plan: makePlan({ fixedQty: assertDecimalStr("0.1"), validUntilTs: clock + 600_000 }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    expectDeniedWithCode(sameDayBlocked, "DAILY_LOSS_LIMIT_BREAKER");

    // Advance past UTC midnight -> Dec 17 00:05 UTC
    const day2Early = Date.UTC(2026, 11, 17, 0, 5, 0);
    clock = day2Early;
    const statsDay2 = engine.ledger.getSubAccountRiskStats("paper-default", clock);
    expect(statsDay2.dailyPnl).toBe("0");
    expect(statsDay2.dailyResetTs).toBe(utcDayStartTs(day2Early));

    const day2Summary = await engine.getAccountSummary("paper-default");
    expect(day2Summary!.dailyPnl).toBe("0");

    // Refresh market bar back to 50000 on Day 2 before new trade
    await engine.processMarketBar(
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        tsEvent: clock - 60_000,
        tsAvailable: clock,
        open: assertDecimalStr("50000"),
        high: assertDecimalStr("50050"),
        low: assertDecimalStr("49950"),
        close: assertDecimalStr("50000"),
        volume: assertDecimalStr("10"),
        isClosed: true,
      },
      clock,
    );

    // New trade on Day 2 is allowed and closing a -100 loss records ~-100 (not accumulated with Day 1's -600)
    const v2 = await engine.evaluateRisk({
      plan: makePlan({
        entryPrice: assertDecimalStr("50000"),
        stopLossPrice: assertDecimalStr("49000"),
        takeProfitTargets: [{ price: assertDecimalStr("52500"), ratioPct: assertDecimalStr("100") }],
        fixedQty: assertDecimalStr("0.1"),
        validUntilTs: clock + 600_000,
      }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    expect(v2.status).toBe("ALLOW");
    await engine.submitApprovedPlan((v2 as { approvedPlan: unknown }).approvedPlan);

    clock += 60_000;
    await engine.processMarketBar(
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        tsEvent: clock - 60_000,
        tsAvailable: clock,
        open: assertDecimalStr("50000"),
        high: assertDecimalStr("50000"),
        low: assertDecimalStr("48900"),
        close: assertDecimalStr("49000"),
        volume: assertDecimalStr("10"),
        isClosed: true,
      },
      clock,
    );

    const day2AfterClose = engine.ledger.getSubAccountRiskStats("paper-default", clock);
    expect(day2AfterClose.dailyResetTs).toBe(utcDayStartTs(day2Early));
    expect(Number(day2AfterClose.dailyPnl)).toBeGreaterThan(-120);
    expect(Number(day2AfterClose.dailyPnl)).toBeLessThan(-90);
  });

  it("Defect 06: incorporates cross-instrument mark prices in Risk Guard and Circuit Breakers", async () => {
    let clock = 1_700_000_000_000;
    const btc = makeBtc();
    const eth = makeEth();
    const stream = new CoreEventStreamImpl();
    const engine = new ExecutionEngine({
      eventStream: stream,
      ledgerDbPath: makeTempDb(),
      instrumentCatalog: makeCatalog([btc, eth]),
      initialMode: "ACTIVE",
      now: () => clock,
      healthReader: NOOP_HEALTH_READER,
      paperAdapter: new PaperExecutionAdapter("paper", assertDecimalStr("0")),
      defaultSubAccount: createDefaultSubAccountConfig("paper-default", clock, {
        maxSingleRPct: assertDecimalStr("25"),
        maxOpenRiskR: assertDecimalStr("30"),
        peakDrawdownSoftPct: assertDecimalStr("10"),
        peakDrawdownHardPct: assertDecimalStr("15"),
      }),
    });
    engines.push(engine);

    // Open BTC 0.2 @ 50000 with 2x leverage (liq well below 42000 so mark drop tests unrealized drawdown)
    const btcVerdict = await engine.evaluateRisk({
      plan: makePlan({
        instrumentId: btc.instrumentId,
        entryPrice: assertDecimalStr("50000"),
        stopLossPrice: assertDecimalStr("40000"),
        takeProfitTargets: [{ price: assertDecimalStr("70000"), ratioPct: assertDecimalStr("100") }],
        fixedQty: assertDecimalStr("0.2"),
        leverage: 2,
        validUntilTs: clock + 600_000,
      }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    const btcPlan = expectApprovedPlan(btcVerdict);
    expect(btcVerdict.status).toBe("ALLOW");
    await engine.submitApprovedPlan(btcPlan);

    // Unit check: evaluateRiskPipeline with markPricesByInstrument Record/Map denies ETH when BTC mark drops 12%
    const sub = engine.ledger.getSubAccount("paper-default")!;
    const ethPlan = makePlan({
      instrumentId: eth.instrumentId,
      entryPrice: assertDecimalStr("3000"),
      stopLossPrice: assertDecimalStr("2900"),
      takeProfitTargets: [{ price: assertDecimalStr("3300"), ratioPct: assertDecimalStr("100") }],
      fixedQty: assertDecimalStr("0.5"),
      validUntilTs: clock + 600_000,
    });
    const directVerdict = evaluateRiskPipeline({
      plan: ethPlan,
      instrument: eth,
      subAccount: sub,
      systemMode: "ACTIVE",
      principal: "HUMAN",
      marketPrice: assertDecimalStr("3000"),
      markPricesByInstrument: { [btc.instrumentId]: assertDecimalStr("44000") },
      nowTs: clock + 1_000,
      ledger: engine.ledger,
      healthReader: NOOP_HEALTH_READER,
      createPendingReserve: false,
    });
    expect(directVerdict.status).toBe("DENY");
    expect(directVerdict.code).toBe("DRAWDOWN_CIRCUIT_BREAKER");

    // Integration: feed BTC mark_price 44000 -> ExecutionEngine.evaluateRisk for ETH denies with DRAWDOWN_CIRCUIT_BREAKER
    await engine.processDerivativeRecord({
      instrumentId: btc.instrumentId,
      kind: "mark_price",
      tsEvent: clock + 1_000,
      tsAvailable: clock + 1_000,
      value: assertDecimalStr("44000"),
    });
    const engineEthDenied = await engine.evaluateRisk({
      plan: ethPlan,
      principal: "HUMAN",
      marketPrice: assertDecimalStr("3000"),
    });
    expectDeniedWithCode(engineEthDenied, "DRAWDOWN_CIRCUIT_BREAKER");

    // Now test evaluateSubAccountCircuitBreakers: recover BTC to 50000, open tiny ETH round,
    // then crash BTC mark to 42000 (-1600 unrealized = 16% >= 15% hard drawdown) and close ETH round
    await engine.processDerivativeRecord({
      instrumentId: btc.instrumentId,
      kind: "mark_price",
      tsEvent: clock + 2_000,
      tsAvailable: clock + 2_000,
      value: assertDecimalStr("50000"),
    });
    const ethAllowed = await engine.evaluateRisk({
      plan: ethPlan,
      principal: "HUMAN",
      marketPrice: assertDecimalStr("3000"),
    });
    expect(ethAllowed.status).toBe("ALLOW");
    const ethOpened = await engine.submitApprovedPlan((ethAllowed as { approvedPlan: unknown }).approvedPlan);

    await engine.processDerivativeRecord({
      instrumentId: btc.instrumentId,
      kind: "mark_price",
      tsEvent: clock + 3_000,
      tsAvailable: clock + 3_000,
      value: assertDecimalStr("42000"),
    });

    await engine.intervene({
      commandId: "cmd-close-eth-cb",
      subAccountId: "paper-default",
      roundId: ethOpened.round.roundId,
      kind: "CLOSE_ALL",
      basedOnLedgerSeq: ethOpened.round.ledgerSeq,
      actorId: "human-1",
      tsUtc: clock + 4_000,
    });
    expect(engine.mode).toBe("LATCHED_STOP");
  });

  it("Defect 10: releases pending reserves on submit failures/expiry, spares live UNKNOWN, and sweeps expired paper orders", async () => {
    let clock = 1_700_000_000_000;
    const stream = new CoreEventStreamImpl();
    const events: CoreEvent[] = [];
    stream.subscribe((e) => events.push(e));
    const engine = new ExecutionEngine({
      eventStream: stream,
      ledgerDbPath: makeTempDb(),
      instrumentCatalog: makeCatalog(),
      initialMode: "ACTIVE",
      allowLiveTrading: true,
      now: () => clock,
      healthReader: NOOP_HEALTH_READER,
    });
    engines.push(engine);

    // 1. Expired plan in submitApprovedPlan -> PLAN_EXPIRED + transfer expired + balance restored
    const vExp = await engine.evaluateRisk({
      plan: makePlan({ entryType: "LIMIT", entryPrice: assertDecimalStr("49500"), validUntilTs: clock + 10_000 }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    expect(vExp.status).toBe("ALLOW");
    const planExp = expectApprovedPlan(vExp);
    expect(
      engine.ledger.getBalanceSnapshot("paper-default", "binance", "USDT").balances.ASSET_PENDING_RESERVE,
    ).not.toBe("0");

    clock += 15_000;
    await expect(engine.submitApprovedPlan(planExp)).rejects.toThrow(/PLAN_EXPIRED/);
    expect(engine.ledger.getTransfer(planExp.pendingTransferId)?.status).toBe("expired");
    expect(
      engine.ledger.getBalanceSnapshot("paper-default", "binance", "USDT").balances.ASSET_AVAILABLE,
    ).toBe("10000");

    // 2. Non-live adapter throw during submitApprovedPlan -> voids reserve, cancels round/order, clears lock
    const vThrow = await engine.evaluateRisk({
      plan: makePlan({ entryType: "LIMIT", entryPrice: assertDecimalStr("49500"), validUntilTs: clock + 60_000 }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    expect(vThrow.status).toBe("ALLOW");
    const planThrow = expectApprovedPlan(vThrow);
    const origSubmit = engine.paperAdapter.submitOrder.bind(engine.paperAdapter);
    engine.paperAdapter.submitOrder = async () => {
      throw new Error("Simulated paper adapter error");
    };
    await expect(engine.submitApprovedPlan(planThrow)).rejects.toThrow(/Simulated paper adapter error/);
    engine.paperAdapter.submitOrder = origSubmit;

    expect(engine.ledger.getTransfer(planThrow.pendingTransferId)?.status).toBe("void");
    expect((await engine.listRounds({ subAccountId: "paper-default" }))[0]?.status).toBe("CANCELLED");
    expect(
      engine.ledger.getBalanceSnapshot("paper-default", "binance", "USDT").balances.ASSET_AVAILABLE,
    ).toBe("10000");

    // 3. Stale LIMIT paper order sweeps on getAccountSummary -> cancels paper order, marks EXPIRED, cancels round, refunds
    const vLimit = await engine.evaluateRisk({
      plan: makePlan({ entryType: "LIMIT", entryPrice: assertDecimalStr("49500"), validUntilTs: clock + 30_000 }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    expect(vLimit.status).toBe("ALLOW");
    const planLimit = expectApprovedPlan(vLimit);
    const submittedLimit = await engine.submitApprovedPlan(planLimit);
    expect(submittedLimit.order.status).toBe("OPEN");
    expect(await engine.paperAdapter.queryOpenOrders(makeBtc())).toHaveLength(1);

    clock += 35_000;
    const summaryAfterExpiry = await engine.getAccountSummary("paper-default");
    expect(summaryAfterExpiry!.balances.ASSET_PENDING_RESERVE).toBe("0");
    expect(summaryAfterExpiry!.balances.ASSET_AVAILABLE).toBe("10000");
    expect(engine.ledger.getTransfer(planLimit.pendingTransferId)?.status).toBe("expired");
    expect(engine.ledger.getOrder(submittedLimit.order.orderId)?.status).toBe("EXPIRED");
    expect(engine.ledger.getRound(submittedLimit.round.roundId)?.status).toBe("CANCELLED");
    expect(await engine.paperAdapter.queryOpenOrders(makeBtc())).toHaveLength(0);

    // 3b. Stale LIMIT paper order also sweeps BEFORE fill in processMarketBar
    const vBarLimit = await engine.evaluateRisk({
      plan: makePlan({ entryType: "LIMIT", entryPrice: assertDecimalStr("49500"), validUntilTs: clock + 30_000 }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    const planBarLimit = expectApprovedPlan(vBarLimit);
    const barLimitSub = await engine.submitApprovedPlan(planBarLimit);
    clock += 35_000;
    await engine.processMarketBar(
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        tsEvent: clock - 1_000,
        tsAvailable: clock,
        open: assertDecimalStr("50000"),
        high: assertDecimalStr("50100"),
        low: assertDecimalStr("48000"),
        close: assertDecimalStr("49000"),
        volume: assertDecimalStr("10"),
        isClosed: true,
      },
      clock,
    );
    expect(engine.ledger.getTransfer(planBarLimit.pendingTransferId)?.status).toBe("expired");
    expect(engine.ledger.getOrder(barLimitSub.order.orderId)?.status).toBe("EXPIRED");
    expect(engine.ledger.getRound(barLimitSub.round.roundId)?.status).toBe("CANCELLED");
    expect(await engine.listFills({ roundId: barLimitSub.round.roundId })).toHaveLength(0);

    // 4. Live sub-account: ambiguous UNKNOWN must NOT void pending reserve; expired active live order is NOT blindly voided
    const liveSub = createDefaultSubAccountConfig("live-test", clock, { mode: "live" });
    await engine.upsertSubAccount(liveSub);
    let submitBehavior: "timeout" | "open" = "timeout";
    const mockLiveAdapter: ExecutionVenuePort = {
      venue: "binance",
      isLive: true,
      submitOrder: async (req) => {
        if (submitBehavior === "timeout") {
          throw new Error("504 Gateway Timeout");
        }
        return {
          clientOrderId: req.clientOrderId,
          exchangeOrderId: "ex-live-1",
          status: "OPEN",
          filledQty: assertDecimalStr("0"),
          fee: assertDecimalStr("0"),
          feeAsset: "USDT",
          isMaker: true,
          tsUtc: req.tsUtc,
        };
      },
      cancelOrder: async (p) => ({ clientOrderId: p.clientOrderId, cancelled: true, tsUtc: clock }),
      replaceStopOrder: async (p) => ({
        clientOrderId: p.newClientOrderId,
        status: "OPEN",
        filledQty: assertDecimalStr("0"),
        fee: assertDecimalStr("0"),
        feeAsset: "USDT",
        isMaker: false,
        tsUtc: p.tsUtc,
      }),
      queryOrder: async () => null,
      queryOpenOrders: async () => [],
      queryOpenAlgoOrders: async () => [],
      queryPositions: async () => [],
      queryBalances: async () => [],
    };
    engine.registerVenueAdapter("live-test", mockLiveAdapter);

    const vLiveUnknown = await engine.evaluateRisk({
      plan: makePlan({
        subAccountId: "live-test",
        entryType: "LIMIT",
        entryPrice: assertDecimalStr("49500"),
        validUntilTs: clock + 20_000,
      }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    expect(vLiveUnknown.status).toBe("ALLOW");
    const planLiveUnknown = expectApprovedPlan(vLiveUnknown);
    const unknownRes = await engine.submitApprovedPlan(planLiveUnknown);
    expect(unknownRes.order.status).toBe("UNKNOWN");
    expect(engine.ledger.getTransfer(planLiveUnknown.pendingTransferId)?.status).toBe("pending");

    // Advance past validUntilTs and sweep -> live active order (UNKNOWN/OPEN) is NOT blindly voided locally
    clock += 25_000;
    await engine.sweepExpiredPendingReserves(clock);
    expect(engine.ledger.getTransfer(planLiveUnknown.pendingTransferId)?.status).toBe("pending");

    // Also check live OPEN order is not blindly voided locally on sweep
    const liveSub2 = createDefaultSubAccountConfig("live-test-2", clock, { mode: "live" });
    await engine.upsertSubAccount(liveSub2);
    engine.registerVenueAdapter("live-test-2", mockLiveAdapter);
    submitBehavior = "open";
    const vLiveOpen = await engine.evaluateRisk({
      plan: makePlan({
        subAccountId: "live-test-2",
        entryType: "LIMIT",
        entryPrice: assertDecimalStr("49500"),
        validUntilTs: clock + 20_000,
      }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    const planLiveOpen = expectApprovedPlan(vLiveOpen);
    const liveOpenRes = await engine.submitApprovedPlan(planLiveOpen);
    expect(liveOpenRes.order.status).toBe("OPEN");
    clock += 25_000;
    await engine.sweepExpiredPendingReserves(clock);
    expect(engine.ledger.getTransfer(planLiveOpen.pendingTransferId)?.status).toBe("pending");

    // 5. Post-fill protective barrier failure (replaceStopOrder throws inside handleFillInternal)
    // must NEVER overwrite the already-FILLED order or active non-zero round as CANCELLED/0
    const vPostFillErr = await engine.evaluateRisk({
      plan: makePlan({
        subAccountId: "paper-default",
        entryType: "MARKET",
        entryPrice: assertDecimalStr("50000"),
        validUntilTs: clock + 60_000,
      }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    const planPostFillErr = expectApprovedPlan(vPostFillErr);
    const origReplaceStop = engine.paperAdapter.replaceStopOrder.bind(engine.paperAdapter);
    engine.paperAdapter.replaceStopOrder = async () => {
      throw new Error("Simulated stop placement failure");
    };
    await expect(engine.submitApprovedPlan(planPostFillErr)).rejects.toThrow(
      /Simulated stop placement failure/,
    );
    engine.paperAdapter.replaceStopOrder = origReplaceStop;

    const savedPostFillRound = engine.ledger.getRound(planPostFillErr.roundId)!;
    expect(savedPostFillRound.status).toBe("ACTIVE_UNPROTECTED");
    expect(savedPostFillRound.currentQty).toBe("0.1");
    const postFillOrders = await engine.listOrders({ roundId: planPostFillErr.roundId });
    const entryOrd = postFillOrders.find((o) => o.purpose === "ENTRY")!;
    expect(entryOrd.status).toBe("FILLED");
    expect(engine.ledger.getTransfer(planPostFillErr.pendingTransferId)?.status).toBe("posted");
    expect(engine.ledger.verifyAllTransfersBalanced().globalSum).toBe("0");
    // H12: initial protective stop failure latches LATCHED_STOP; release before step 6
    expect(engine.mode).toBe("LATCHED_STOP");
    await engine.releaseLatchingStop("human-1", "HUMAN");
    await engine.setMode("ACTIVE", "human-1", "reset after simulated stop failure", "HUMAN");

    // 6. Live sub-account with NO registered venue adapter -> throws NO_LIVE_ADAPTER,
    // immediately voids pending reserve, restores ASSET_AVAILABLE, and clears pending entry lock
    const liveNoAdapterSub = createDefaultSubAccountConfig("live-no-adapter", clock, { mode: "live" });
    await engine.upsertSubAccount(liveNoAdapterSub);
    const vNoAdapter = await engine.evaluateRisk({
      plan: makePlan({
        subAccountId: "live-no-adapter",
        entryType: "LIMIT",
        entryPrice: assertDecimalStr("49500"),
        validUntilTs: clock + 60_000,
      }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    const planNoAdapter = expectApprovedPlan(vNoAdapter);
    expect(
      engine.ledger.getBalanceSnapshot("live-no-adapter", "binance", "USDT").balances
        .ASSET_PENDING_RESERVE,
    ).not.toBe("0");
    await expect(engine.submitApprovedPlan(planNoAdapter)).rejects.toThrow(/NO_LIVE_ADAPTER/);
    expect(engine.ledger.getTransfer(planNoAdapter.pendingTransferId)?.status).toBe("void");
    expect(
      engine.ledger.getBalanceSnapshot("live-no-adapter", "binance", "USDT").balances
        .ASSET_PENDING_RESERVE,
    ).toBe("0");
    expect(
      engine.ledger.getBalanceSnapshot("live-no-adapter", "binance", "USDT").balances.ASSET_AVAILABLE,
    ).toBe("10000");
    expect(engine.ledger.verifyAllTransfersBalanced().globalSum).toBe("0");

    const vRetryNoAdapter = await engine.evaluateRisk({
      plan: makePlan({
        subAccountId: "live-no-adapter",
        entryType: "LIMIT",
        entryPrice: assertDecimalStr("49500"),
        validUntilTs: clock + 60_000,
      }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    expect(vRetryNoAdapter.status).toBe("ALLOW");
  });

  it("shrinks HARD_STOP and rescales open TAKE_PROFIT orders on REDUCE_RATIO without resurrecting filled TP1", async () => {
    let clock = 1_700_000_100_000;
    const stream = new CoreEventStreamImpl();
    const engine = new ExecutionEngine({
      eventStream: stream,
      ledgerDbPath: makeTempDb("talaria-tp-rescale-"),
      instrumentCatalog: makeCatalog(),
      initialMode: "ACTIVE",
      now: () => clock,
      healthReader: NOOP_HEALTH_READER,
      paperAdapter: new PaperExecutionAdapter("paper", assertDecimalStr("0")),
    });
    engines.push(engine);

    const verdict = await engine.evaluateRisk({
      plan: makePlan({
        subAccountId: "paper-default",
        entryType: "MARKET",
        entryPrice: assertDecimalStr("50000"),
        stopLossPrice: assertDecimalStr("49000"),
        takeProfitTargets: [
          { price: assertDecimalStr("52000"), ratioPct: assertDecimalStr("50") },
          { price: assertDecimalStr("53000"), ratioPct: assertDecimalStr("50") },
        ],
        fixedQty: assertDecimalStr("0.1"),
        validUntilTs: clock + 60_000,
      }),
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    const plan = expectApprovedPlan(verdict);
    const opened = await engine.submitApprovedPlan(plan);
    const roundId = opened.round.roundId;

    const initialActive = engine.ledger.listOrders({ roundId, activeOnly: true });
    expect(initialActive.find((o) => o.purpose === "HARD_STOP")?.requestedQty).toBe("0.1");
    expect(
      initialActive
        .filter((o) => o.purpose === "TAKE_PROFIT")
        .map((o) => `${o.stopPrice}:${o.requestedQty}`)
        .sort(),
    ).toEqual(["52000:0.05", "53000:0.05"]);

    // 1. Reduce 50% while both TP1 & TP2 are open -> HARD_STOP=0.05, TP1=0.025, TP2=0.025
    clock += 1_000;
    const reduce1 = await engine.intervene(
      {
        commandId: "cmd-reduce-before-tp1",
        subAccountId: "paper-default",
        roundId,
        kind: "REDUCE_RATIO",
        basedOnLedgerSeq: opened.round.ledgerSeq,
        reduceRatioPct: assertDecimalStr("50"),
        actorId: "human",
        tsUtc: clock,
      },
      { principal: "HUMAN" },
    );
    expect(reduce1.status).toBe("APPLIED");
    expect(engine.ledger.getRound(roundId)?.currentQty).toBe("0.05");

    const afterReduce1 = engine.ledger.listOrders({ roundId, activeOnly: true });
    expect(afterReduce1.find((o) => o.purpose === "HARD_STOP")?.requestedQty).toBe("0.05");
    expect(
      afterReduce1
        .filter((o) => o.purpose === "TAKE_PROFIT")
        .map((o) => `${o.stopPrice}:${o.requestedQty}`)
        .sort(),
    ).toEqual(["52000:0.025", "53000:0.025"]);

    // 2. Fill TP1 (0.025 @ 52000) via real market bar -> HARD_STOP=0.025, only TP2=0.025 active
    clock += 60_000;
    await engine.processMarketBar(
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        tsEvent: clock - 60_000,
        tsAvailable: clock,
        open: assertDecimalStr("50500"),
        high: assertDecimalStr("52200"),
        low: assertDecimalStr("50400"),
        close: assertDecimalStr("52000"),
        volume: assertDecimalStr("100"),
        isClosed: true,
      },
      clock,
    );
    expect(engine.ledger.getRound(roundId)?.currentQty).toBe("0.025");
    const afterTp1 = engine.ledger.listOrders({ roundId, activeOnly: true });
    expect(afterTp1.find((o) => o.purpose === "HARD_STOP")?.requestedQty).toBe("0.025");
    expect(afterTp1.filter((o) => o.purpose === "TAKE_PROFIT")).toHaveLength(1);
    expect(afterTp1.find((o) => o.purpose === "TAKE_PROFIT")?.stopPrice).toBe("53000");

    // 3. Reduce 40% (closes 0.01 -> leaves 0.015) -> HARD_STOP=0.015, ONLY TP2=0.015 active (TP1 NOT resurrected)
    clock += 1_000;
    const reduce2 = await engine.intervene(
      {
        commandId: "cmd-reduce-after-tp1",
        subAccountId: "paper-default",
        roundId,
        kind: "REDUCE_RATIO",
        basedOnLedgerSeq: engine.ledger.getRound(roundId)!.ledgerSeq,
        reduceRatioPct: assertDecimalStr("40"),
        actorId: "human",
        tsUtc: clock,
      },
      { principal: "HUMAN" },
    );
    expect(reduce2.status).toBe("APPLIED");
    expect(engine.ledger.getRound(roundId)?.currentQty).toBe("0.015");

    const afterReduce2 = engine.ledger.listOrders({ roundId, activeOnly: true });
    expect(afterReduce2.find((o) => o.purpose === "HARD_STOP")?.requestedQty).toBe("0.015");
    const activeTps2 = afterReduce2.filter((o) => o.purpose === "TAKE_PROFIT");
    expect(activeTps2).toHaveLength(1);
    expect(activeTps2[0]!.stopPrice).toBe("53000");
    expect(activeTps2[0]!.requestedQty).toBe("0.015");
    expect(engine.ledger.verifyAllTransfersBalanced().globalSum).toBe("0");
  });
});

// ADR-0012: add-ons share the round's hard stop, and journal attribution needs a counterfactual.
async function openPaperRound(
  overrides: Partial<TradePlanPayload> = {},
  maxOpenRiskR = "6",
) {
  let clock = 1_700_000_000_000;
  const ledgerDbPath = makeTempDb();
  const engine = new ExecutionEngine({
    eventStream: new CoreEventStreamImpl(),
    ledgerDbPath,
    instrumentCatalog: makeCatalog(),
    initialMode: "ACTIVE",
    now: () => clock,
    healthReader: NOOP_HEALTH_READER,
    paperAdapter: new PaperExecutionAdapter("paper", assertDecimalStr("0")),
    defaultSubAccount: createDefaultSubAccountConfig("paper-default", clock, {
      defaultRUnitPct: assertDecimalStr("0.2"),
      maxOpenRiskR: assertDecimalStr(maxOpenRiskR),
    }),
  });
  engines.push(engine);
  const plan = makePlan({
    entryPrice: assertDecimalStr("100"),
    stopLossPrice: assertDecimalStr("95"),
    fixedQty: assertDecimalStr("2"),
    leverage: 2,
    takeProfitTargets: [],
    ...overrides,
  });
  async function bar(price: string) {
    clock += 60_000;
    const px = assertDecimalStr(price);
    await engine.processDerivativeRecord({
      instrumentId: plan.instrumentId, kind: "mark_price", tsEvent: clock, tsAvailable: clock, value: px,
    });
    await engine.processMarketBar({
      instrumentId: plan.instrumentId, timeframe: "1m", tsEvent: clock - 60_000, tsAvailable: clock,
      open: px, high: px, low: px, close: px, volume: assertDecimalStr("50"), isClosed: true,
    }, clock);
  }
  await bar("100");
  const entry = await engine.evaluateRisk({ plan, principal: "HUMAN" });
  const { round } = await engine.submitApprovedPlan(expectApprovedPlan(entry));
  const add = (price: string, stop: string, entryType: TradePlanPayload["entryType"] = "MARKET") => engine.evaluateRisk({
    principal: "HUMAN",
    plan: {
      ...plan, entryType, isAddOn: true, targetRoundId: round.roundId, fixedQty: assertDecimalStr("1"),
      entryPrice: assertDecimalStr(price), stopLossPrice: assertDecimalStr(stop),
    },
  });
  return { engine, round, bar, add, ledgerDbPath, now: () => clock };
}

describe("Add-on protection", () => {
  it.each([
    ["long", "95", "110", "108"],
    ["short", "105", "90", "92"],
  ] as const)("cannot bypass the %s portfolio limit by proposing a tighter stop", async (direction, stop, price, proposed) => {
    const { bar, add } = await openPaperRound({ direction, stopLossPrice: assertDecimalStr(stop) }, "1");
    await bar(price);
    expectDeniedWithCode(await add(price, stop), "PORTFOLIO_OPEN_RISK_EXCEEDED");
    expectDeniedWithCode(await add(price, proposed), "PORTFOLIO_OPEN_RISK_EXCEEDED");
  });

  it("approves and protects the combined quantity at the same stop", async () => {
    const { engine, bar, add } = await openPaperRound();
    await bar("110");
    const plan = expectApprovedPlan(await add("110", "108"));
    expect(plan.stopLossPrice).toBe("95");
    expect(plan.exitBarriers.stopLossPrice).toBe("95");
    expect(plan.riskAmount).toBe("15.205");
    await engine.submitApprovedPlan(plan);
    const orders = engine.ledger.listOrders({ roundId: plan.roundId, activeOnly: true });
    expect(orders).toMatchObject([{ purpose: "HARD_STOP", requestedQty: "3", stopPrice: "95" }]);
  });

  it("protects only the filled portion of an add-on at the approved price", async () => {
    const { engine, bar, add } = await openPaperRound();
    await bar("110");
    const plan = expectApprovedPlan(await add("110", "108"));
    // Model an initial 0.4-unit fill at the venue boundary.
    const submit = engine.paperAdapter.submitOrder.bind(engine.paperAdapter);
    engine.paperAdapter.submitOrder = async (request) => {
      if (request.purpose !== "ADD_ON") return submit(request);
      const fill = await submit({ ...request, qty: assertDecimalStr("0.4") });
      return { ...fill, status: "PARTIALLY_FILLED" };
    };
    const { order } = await engine.submitApprovedPlan(plan);
    expect(order.status).toBe("PARTIALLY_FILLED");
    const active = engine.ledger.listOrders({ roundId: plan.roundId, activeOnly: true });
    expect(plan.stopLossPrice).toBe("95");
    expect(active.filter((o) => o.purpose === "HARD_STOP")).toMatchObject([
      { requestedQty: "2.4", stopPrice: "95" },
    ]);
  });

  it("voids an unsubmitted add-on if protection changes after approval", async () => {
    const { engine, bar, add, round, now } = await openPaperRound();
    await bar("110");
    const plan = expectApprovedPlan(await add("110", "95"));
    const moved = await engine.intervene({
      commandId: "tighten", subAccountId: round.subAccountId, roundId: round.roundId,
      kind: "TIGHTEN_STOP", newStopLossPrice: assertDecimalStr("108"),
      basedOnLedgerSeq: engine.ledger.getCurrentSeq(), actorId: "human", tsUtc: now(),
    });
    expect(moved.status).toBe("APPLIED");
    await expect(engine.submitApprovedPlan(plan)).rejects.toThrow(/ADD_ON_STOP_CHANGED/);
    expect(engine.ledger.getTransfer(plan.pendingTransferId)?.status).toBe("void");
    expect(engine.ledger.getRound(round.roundId)?.currentQty).toBe("2");
    expect(expectApprovedPlan(await add("110", "95")).stopLossPrice).toBe("108");
  });

  it("blocks add-ons when the venue has not confirmed the new stop", async () => {
    const { engine, bar, add, round, now } = await openPaperRound();
    await bar("110");
    // Simulate a transport failure at the venue boundary during stop replacement.
    engine.paperAdapter.replaceStopOrder = async () => { throw new Error("venue timeout"); };
    const receipt = await engine.intervene({
      commandId: "timeout", subAccountId: round.subAccountId, roundId: round.roundId,
      kind: "TIGHTEN_STOP", newStopLossPrice: assertDecimalStr("108"),
      basedOnLedgerSeq: engine.ledger.getCurrentSeq(), actorId: "human", tsUtc: now(),
    });
    expect(receipt.status).toBe("REJECTED");
    expect(receipt.message).toContain("INTERVENTION_UNKNOWN");
    expect(receipt.message).toContain("venue timeout");
    expect(engine.ledger.getInterventionIntent("timeout")?.phase).toBe("UNKNOWN");
    expectDeniedWithCode(await add("110", "108"), "ADD_ON_STOP_UNCONFIRMED");
  });

  it("does not widen the shared stop under a resting add-on", async () => {
    const { engine, bar, add, round, now } = await openPaperRound();
    await bar("110");
    const limit = await add("109", "95", "LIMIT");
    const submitted = await engine.submitApprovedPlan(expectApprovedPlan(limit));
    expect(submitted.order.status).toBe("OPEN");
    const result = await engine.intervene({
      commandId: "widen", subAccountId: round.subAccountId, roundId: round.roundId,
      kind: "WIDEN_STOP", newStopLossPrice: assertDecimalStr("90"), humanConfirmedRiskIncrease: true,
      basedOnLedgerSeq: engine.ledger.getCurrentSeq(), actorId: "human", tsUtc: now(),
    });
    expect(result.status).toBe("REJECTED");
    expect(result.round?.stopLossPrice).toBe("95");
  });
});

describe("Trade Journal plan and compliance attribution", () => {
  it.each(["time stop", "trailing stop"])("does not invent a 2R outcome for a %s", async (mode) => {
    const { engine, bar, round, now } = await openPaperRound(mode === "time stop"
      ? { maxHoldingMs: 120_000 }
      : { trailingStop: { enabled: true, activationR: assertDecimalStr("2"), callbackPct: assertDecimalStr("3") } });
    await bar("105");
    await engine.intervene({
      commandId: "early", subAccountId: round.subAccountId, roundId: round.roundId,
      kind: "CLOSE_ALL", basedOnLedgerSeq: round.ledgerSeq, actorId: "human", tsUtc: now(),
    });
    const [entry] = await engine.listJournalEntries();
    expect(entry).toMatchObject({
      complianceStatus: "VIOLATION_PREMATURE_EXIT", realizedNetPnl: "9.795",
      plannedR: null, complianceLeakageR: null,
    });
    expect(Number(entry?.actualR)).toBeCloseTo(0.9427334, 6);
    expect(await engine.getJournalSummary()).toMatchObject({
      totalTrades: 1, violationTrades: 1, violationPnl: "9.795", violationTotalR: entry?.actualR,
      totalComplianceLeakageR: null, unevaluatedViolationTrades: 1,
    });
  });

  it("weights all original targets without treating a projection as an executed outcome", async () => {
    const { engine, round, bar, now } = await openPaperRound({
      takeProfitTargets: [
        { price: assertDecimalStr("115"), ratioPct: assertDecimalStr("25") },
        { price: assertDecimalStr("125"), ratioPct: assertDecimalStr("75") },
      ],
    });
    await bar("105");
    const amended = await engine.intervene({
      commandId: "amend", subAccountId: round.subAccountId, roundId: round.roundId,
      kind: "UPDATE_TAKE_PROFIT", basedOnLedgerSeq: round.ledgerSeq, actorId: "human", tsUtc: now(),
      takeProfitTargets: [{ price: assertDecimalStr("120"), ratioPct: assertDecimalStr("100") }],
    });
    expect(amended.status).toBe("APPLIED");
    await engine.intervene({
      commandId: "early", subAccountId: round.subAccountId, roundId: round.roundId,
      kind: "CLOSE_ALL", basedOnLedgerSeq: amended.ledgerSeq, actorId: "human", tsUtc: now(),
    });
    const [entry] = await engine.listJournalEntries();
    // 0.5 units at +15 and 1.5 units at +25, on 10.39 initial risk.
    expect(Number(entry?.plannedR)).toBeCloseTo(4.331088, 6);
    expect(entry?.complianceLeakageR).toBeNull();
  });

  it("checks inherited exit barriers when the add-on draft omits the shared target", async () => {
    const { engine, bar, round } = await openPaperRound({
      takeProfitTargets: [{ price: assertDecimalStr("120"), ratioPct: assertDecimalStr("100") }],
    });
    await bar("119");
    const verdict = await engine.evaluateRisk({ principal: "HUMAN", createPendingReserve: false,
      plan: makePlan({ instrumentId: round.instrumentId, isAddOn: true, targetRoundId: round.roundId,
        entryType: "MARKET", entryPrice: assertDecimalStr("119"), stopLossPrice: assertDecimalStr("95"),
        fixedQty: assertDecimalStr("1"), leverage: 2, takeProfitTargets: [] }),
    });
    expectDeniedWithCode(verdict, "INSUFFICIENT_NET_RR");
  });

  it.each([true, false])("attributes a human-edited add-on only after fill (%s)", async filled => {
    const { engine, bar, add, round, now } = await openPaperRound({source:"AI",draftId:"opening"});
    await bar("110");
    const approved = expectApprovedPlan(await add(filled ? "110" : "109", "95", filled ? "MARKET" : "LIMIT"));
    const submitted = await engine.submitApprovedPlan({ ...approved, source:"HUMAN", originDraftId:"adjusted" });
    if (!filled) await engine.intervene({
      commandId:"cancel", subAccountId:round.subAccountId, roundId:round.roundId,
      kind:"CANCEL_ENTRY", basedOnLedgerSeq:submitted.round.ledgerSeq, actorId:"human", tsUtc:now(),
    });
    await bar("95");
    const [journal] = await engine.listJournalEntries();
    expect(journal?.source).toBe(filled ? "HUMAN" : "AI");
    expect(journal?.editedAddOnDraftIds).toEqual(filled ? ["adjusted"] : undefined);
  });

  it("does not project the original take-profit over an unpriced add-on", async () => {
    const { engine, bar, add, round } = await openPaperRound({
      takeProfitTargets: [{ price: assertDecimalStr("150"), ratioPct: assertDecimalStr("100") }],
    });
    await bar("110");
    const plan = expectApprovedPlan(await add("110", "95"));
    await engine.submitApprovedPlan(plan);
    const active = engine.ledger.listOrders({ roundId: round.roundId, activeOnly: true });
    expect(active.filter((o) => o.purpose === "TAKE_PROFIT")).toMatchObject([{ requestedQty: "2" }]);
    expect(active.filter((o) => o.purpose === "HARD_STOP")).toMatchObject([{ requestedQty: "3" }]);
    await bar("95");
    expect(await engine.listJournalEntries()).toMatchObject([{ plannedR: null, complianceLeakageR: "0" }]);
  });

  it("keeps the original projection when an add-on was canceled before any fill", async () => {
    const targets = [{ price: assertDecimalStr("150"), ratioPct: assertDecimalStr("100") }];
    const { engine, bar, add, round, now } = await openPaperRound({ takeProfitTargets: targets });
    await bar("110");
    const limit = await add("109", "95", "LIMIT");
    const submitted = await engine.submitApprovedPlan(expectApprovedPlan(limit));
    expect(submitted.order.status).toBe("OPEN");
    const canceled = await engine.intervene({
      commandId: "cancel", subAccountId: round.subAccountId, roundId: round.roundId,
      kind: "CANCEL_ENTRY", basedOnLedgerSeq: submitted.round.ledgerSeq, actorId: "human", tsUtc: now(),
    });
    expect(canceled.status).toBe("APPLIED");
    await bar("95");
    const [entry] = await engine.listJournalEntries();
    expect(Number(entry?.plannedR)).toBeCloseTo(9.624639, 6);
  });

  it("leaves a partial target with a trailing remainder unpriced on a compliant stop", async () => {
    const { engine, bar } = await openPaperRound({
      takeProfitTargets: [{ price: assertDecimalStr("115"), ratioPct: assertDecimalStr("50") }],
      trailingStop: { enabled: true, activationR: assertDecimalStr("2"), callbackPct: assertDecimalStr("3") },
    });
    await bar("95");
    expect(await engine.listJournalEntries()).toMatchObject([{
      complianceStatus: "COMPLIANT", plannedR: null, complianceLeakageR: "0", realizedNetPnl: "-10.195",
    }]);
    expect(await engine.getJournalSummary()).toMatchObject({
      compliantTrades: 1, totalComplianceLeakageR: "0", unevaluatedViolationTrades: 0,
    });
  });
});

it("excludes legacy synthetic leakage while retaining actual PnL and evaluated violations", async () => {
  const { engine, bar, round, now } = await openPaperRound({ maxHoldingMs: 120_000 });
  await bar("105");
  await engine.intervene({
    commandId: "early", subAccountId: round.subAccountId, roundId: round.roundId,
    kind: "CLOSE_ALL", basedOnLedgerSeq: round.ledgerSeq, actorId: "human", tsUtc: now(),
  });
  const [entry] = await engine.listJournalEntries();
  if (!entry) throw new Error("Expected a completed round");
  // A legacy entry had no counterfactual and used 2R even for a time stop.
  engine.ledger.saveJournalEntry({
    ...entry, plannedCounterfactualR: undefined,
    plannedR: assertDecimalStr("2"), complianceLeakageR: assertDecimalStr("-1.0572666"),
  });
  expect(await engine.listJournalEntries()).toMatchObject([{
    plannedR: null, complianceLeakageR: null, realizedNetPnl: "9.795",
  }]);
  engine.ledger.saveJournalEntry({
    ...entry, roundId: "evaluated", journalId: "evaluated",
    actualR: assertDecimalStr("0.8"), realizedNetPnl: assertDecimalStr("8"),
    plannedCounterfactualR: assertDecimalStr("-0.1"),
  });
  expect(await engine.getJournalSummary()).toMatchObject({
    violationTrades: 2, unevaluatedViolationTrades: 1, violationPnl: "17.795", totalComplianceLeakageR: "0.9",
  });
});

// Seed the pre-upgrade on-disk format. All assertions use the public journal API.
it.each([false, true])("reads legacy split targets with prior intervention=%s", async (amended) => {
  const { engine, ledgerDbPath, bar, round, now } = await openPaperRound({
    takeProfitTargets: [
      { price: assertDecimalStr("115"), ratioPct: assertDecimalStr("50") },
      { price: assertDecimalStr("125"), ratioPct: assertDecimalStr("50") },
    ],
  });
  if (amended) {
    await engine.intervene({
      commandId: "amend", subAccountId: round.subAccountId, roundId: round.roundId,
      kind: "UPDATE_TAKE_PROFIT", basedOnLedgerSeq: round.ledgerSeq, actorId: "human", tsUtc: now(),
      takeProfitTargets: [{ price: assertDecimalStr("120"), ratioPct: assertDecimalStr("100") }],
    });
  }
  await bar("95");
  const legacy = new DatabaseSync(ledgerDbPath);
  try {
    legacy.exec(`
      UPDATE execution_rounds SET payload_json = json_remove(payload_json, '$.initialTakeProfitTargets');
      UPDATE trade_journal SET payload_json = json_set(
        json_remove(payload_json, '$.plannedCounterfactualR'), '$.plannedR', '2.8873917'
      );
    `);
  } finally {
    legacy.close();
  }
  const [entry] = await engine.listJournalEntries({ subAccountId: round.subAccountId });
  expect(entry?.realizedNetPnl).toBe("-10.195");
  if (amended) expect(entry?.plannedR).toBeNull();
  else expect(Number(entry?.plannedR)).toBeCloseTo(3.849856, 6);
});
