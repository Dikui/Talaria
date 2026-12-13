import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  NOOP_HEALTH_READER,
  assertDecimalStr,
  type CoreEvent,
  type Instrument,
  type InstrumentCatalog,
} from "@talaria/types";
import { CoreEventStreamImpl } from "../src/event-stream.js";
import {
  ExecutionEngine,
  createDefaultSubAccountConfig,
} from "../src/execution/index.js";

const tempDirs: string[] = [];
const engines: ExecutionEngine[] = [];

function makeTempDb(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-paper-exec-"));
  tempDirs.push(dir);
  return path.join(dir, "execution_ledger.sqlite");
}

function makeCatalog(): InstrumentCatalog {
  const btc: Instrument = {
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
  return {
    get: (id) => (id === btc.instrumentId ? btc : null),
    list: () => [btc],
    findBySymbol: (v, s) => (v === "binance" && s === "BTC/USDT:USDT" ? btc : null),
  };
}

afterEach(() => {
  while (engines.length > 0) {
    engines.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe("ExecutionEngine + PaperExecutionAdapter lifecycle & restart safety", () => {
  it("hydrates open paper orders across restart with zero double-spend or duplicate fills and handles gap stop-loss", async () => {
    const dbPath = makeTempDb();
    let clock = 1_700_000_000_000;
    const stream1 = new CoreEventStreamImpl();
    const events1: CoreEvent[] = [];
    stream1.subscribe((e) => events1.push(e));

    const engine1 = new ExecutionEngine({
      eventStream: stream1,
      ledgerDbPath: dbPath,
      instrumentCatalog: makeCatalog(),
      initialMode: "ANALYSIS_ONLY",
      now: () => clock,
      healthReader: NOOP_HEALTH_READER,
      defaultSubAccount: createDefaultSubAccountConfig("paper-default", clock),
    });
    engines.push(engine1);

    await engine1.setMode("ACTIVE", "human-1", "Start paper session", "HUMAN");
    expect(engine1.mode).toBe("ACTIVE");

    // Limit order at 49800 while market is 50000 stays OPEN
    const verdict = await engine1.evaluateRisk({
      plan: {
        subAccountId: "paper-default",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        direction: "long",
        entryType: "LIMIT",
        entryPrice: assertDecimalStr("49800"),
        stopLossPrice: assertDecimalStr("49000"),
        takeProfitTargets: [{ price: assertDecimalStr("52000"), ratioPct: assertDecimalStr("100") }],
        sizingMode: "r_unit",
        rUnitPct: assertDecimalStr("1"),
        leverage: 10,
        validUntilTs: clock + 600_000,
      },
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    expect(verdict.status).toBe("ALLOW");
    const submitted = await engine1.submitApprovedPlan((verdict as { approvedPlan: unknown }).approvedPlan);
    expect(submitted.order.status).toBe("OPEN");

    // Simulate daemon restart before limit fills
    engine1.close();
    engines.pop();

    const stream2 = new CoreEventStreamImpl();
    const engine2 = new ExecutionEngine({
      eventStream: stream2,
      ledgerDbPath: dbPath,
      instrumentCatalog: makeCatalog(),
      initialMode: "ACTIVE",
      now: () => clock,
      healthReader: NOOP_HEALTH_READER,
    });
    engines.push(engine2);

    // Bar crosses through 49800 -> hydrated limit order fills cleanly once
    clock += 60_000;
    await engine2.processMarketBar(
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        tsEvent: clock - 60_000,
        tsAvailable: clock,
        open: assertDecimalStr("50000"),
        high: assertDecimalStr("50050"),
        low: assertDecimalStr("49700"),
        close: assertDecimalStr("49850"),
        volume: assertDecimalStr("50"),
        isClosed: true,
      },
      clock,
    );

    const activeRounds = await engine2.listRounds({ activeOnly: true });
    expect(activeRounds).toHaveLength(1);
    expect(activeRounds[0]?.status).toBe("ACTIVE_PROTECTED");
    const fills = await engine2.listFills({ roundId: submitted.round.roundId });
    expect(fills).toHaveLength(1);

    // Gap-down bar past stop (open = 48700 < SL 49000) settles at gap open + slippage (not idealized 49000)
    clock += 60_000;
    await engine2.processMarketBar(
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        tsEvent: clock - 60_000,
        tsAvailable: clock,
        open: assertDecimalStr("48700"),
        high: assertDecimalStr("48800"),
        low: assertDecimalStr("48600"),
        close: assertDecimalStr("48650"),
        volume: assertDecimalStr("80"),
        isClosed: true,
      },
      clock,
    );

    const closedRound = (await engine2.listRounds({ subAccountId: "paper-default" }))[0]!;
    expect(closedRound.status).toBe("CLOSED");
    expect(Number(closedRound.realizedPnl)).toBeLessThan(-100);

    const allFills = await engine2.listFills({ roundId: closedRound.roundId });
    expect(allFills).toHaveLength(2);
    expect(Number(allFills[0]!.price)).toBeLessThanOrEqual(48700);
    expect(engine2.ledger.verifyAllTransfersBalanced().globalSum).toBe("0");

    // Critical health anomaly transitions ACTIVE -> LATCHED_STOP (rate_limit)
    await engine2.onCriticalHealthAnomaly({
      anomalyId: "anom-ban",
      fingerprint: "RATE_LIMIT_IP_BANNED|binance|||",
      code: "RATE_LIMIT_IP_BANNED",
      category: "rate_limit",
      severity: "critical",
      status: "active",
      sourceLayer: "data-foundation",
      message: "HTTP 418",
      occurrenceCount: 1,
      firstSeenTs: clock,
      lastSeenTs: clock,
    });
    expect(engine2.mode).toBe("LATCHED_STOP");
  });
});
