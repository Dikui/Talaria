import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  NOOP_HEALTH_READER,
  assertDecimalStr,
  type BarRecord,
  type DataFoundationPort,
  type DerivativeRecord,
  type ExecutionOrder,
  type HistoricalRangeDataset,
  type HistoricalRangeQueryOptions,
  type Instrument,
  type InstrumentCatalog,
  type PitQueryOptions,
  type PointInTimeView,
} from "@talaria/types";
import {
  ExecutionEngine,
  PaperExecutionAdapter,
  PluginRegistry,
  createDefaultSubAccountConfig,
  dec,
} from "@talaria/core";
import { CoreEventStreamImpl } from "../../core/src/event-stream.js";
import { AgentReplayManager, BacktestEngine } from "../src/index.js";
import { BacktestMatchingAdapter } from "../src/backtest/honest-matching-adapter.js";

const tempDirs: string[] = [];
const engines: ExecutionEngine[] = [];

function makeTempDir(prefix = "talaria-stop-entry-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (engines.length > 0) {
    engines.pop()?.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeInstrument(): Instrument {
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
    leverageBrackets: [
      {
        bracket: 1,
        initialLeverage: 125,
        notionalFloor: assertDecimalStr("0"),
        notionalCap: assertDecimalStr("500000"),
        maintMarginRatio: assertDecimalStr("0.004"),
        cum: assertDecimalStr("0"),
      },
    ],
    defaultMakerFeeRate: assertDecimalStr("0.0002"),
    defaultTakerFeeRate: assertDecimalStr("0.0005"),
    liquidationFeeRate: assertDecimalStr("0.005"),
    active: true,
  };
}

function makeCatalog(inst: Instrument): InstrumentCatalog {
  return {
    get: (id) => (id === inst.instrumentId ? inst : null),
    list: () => [inst],
    findBySymbol: (v, s) => (v === inst.venue && s === inst.symbol ? inst : null),
  };
}

function makeFoundation(
  inst: Instrument,
  bars: readonly BarRecord[],
  markPrices: readonly DerivativeRecord[] = [],
): DataFoundationPort {
  return {
    instruments: makeCatalog(inst),
    async *subscribeRealtime() {},
    async queryPit(opts: PitQueryOptions): Promise<PointInTimeView> {
      const filtered = bars.filter((b) => b.tsAvailable <= opts.cutoffTs).slice(-opts.limitBars);
      return {
        instrument: inst,
        timeframe: opts.timeframe,
        cutoffTs: opts.cutoffTs,
        bars: filtered,
        derivatives: markPrices.filter((d) => d.tsAvailable <= opts.cutoffTs),
      };
    },
    async queryHistoricalRange(opts: HistoricalRangeQueryOptions): Promise<HistoricalRangeDataset> {
      return {
        instrument: inst,
        timeframe: opts.timeframe,
        startTs: opts.startTs,
        endTs: opts.endTs,
        cutoffTs: opts.cutoffTs,
        bars: bars.filter(
          (b) => b.tsEvent >= opts.startTs && b.tsEvent <= opts.endTs && b.tsAvailable <= opts.cutoffTs,
        ),
        executionBars1m: [],
        fundingRates: [],
        markPrices: markPrices.filter((d) => d.tsAvailable <= opts.cutoffTs),
        indexPrices: [],
      };
    },
    async freezeEvidenceSnapshot() {
      throw new Error("unused");
    },
    async getEvidenceSnapshot() {
      return null;
    },
  };
}

describe("STOP_MARKET breakout entry support", () => {
  it("handles PaperExecutionAdapter reject, bar-only trigger, gap-through fill, and non-closing entry semantics", async () => {
    const inst = makeInstrument();
    const adapter = new PaperExecutionAdapter("paper", assertDecimalStr("5"));
    adapter.updateMarketPrice(inst.instrumentId, assertDecimalStr("50000"));

    const badAck = await adapter.submitOrder({
      subAccountId: "paper-1",
      roundId: "r-bad",
      instrument: inst,
      clientOrderId: "c-bad",
      side: "BUY",
      type: "STOP_MARKET",
      purpose: "ENTRY",
      qty: assertDecimalStr("0.1"),
      stopPrice: assertDecimalStr("49950"),
      reduceOnly: false,
      postOnly: false,
      marginMode: "isolated",
      leverage: 10,
      tsUtc: 1_700_000_000_000,
    });
    expect(badAck.status).toBe("REJECTED");
    expect(badAck.rejectReason).toBe("STOP_WOULD_IMMEDIATELY_TRIGGER");

    const okAck = await adapter.submitOrder({
      subAccountId: "paper-1",
      roundId: "r-ok",
      instrument: inst,
      clientOrderId: "c-ok",
      side: "BUY",
      type: "STOP_MARKET",
      purpose: "ENTRY",
      qty: assertDecimalStr("0.1"),
      stopPrice: assertDecimalStr("50200"),
      reduceOnly: false,
      postOnly: false,
      marginMode: "isolated",
      leverage: 10,
      tsUtc: 1_700_000_000_000,
    });
    expect(okAck.status).toBe("OPEN");

    // Mark price crossing alone must NOT trigger an entry STOP_MARKET
    adapter.updateMarkPrice({
      instrumentId: inst.instrumentId,
      kind: "mark_price",
      tsEvent: 1_700_000_060_000,
      tsAvailable: 1_700_000_060_000,
      value: assertDecimalStr("50300"),
    });
    const markOnlyFills = adapter.onMarketBar(
      {
        instrumentId: inst.instrumentId,
        timeframe: "1m",
        tsEvent: 1_700_000_060_000,
        tsAvailable: 1_700_000_120_000,
        open: assertDecimalStr("50010"),
        high: assertDecimalStr("50100"),
        low: assertDecimalStr("49990"),
        close: assertDecimalStr("50050"),
        volume: assertDecimalStr("10"),
        isClosed: true,
      },
      1_700_000_120_000,
    );
    expect(markOnlyFills).toHaveLength(0);

    // Gap-through bar open above stop fills at barOpen + adverse slippage
    const gapFills = adapter.onMarketBar(
      {
        instrumentId: inst.instrumentId,
        timeframe: "1m",
        tsEvent: 1_700_000_120_000,
        tsAvailable: 1_700_000_180_000,
        open: assertDecimalStr("50400"),
        high: assertDecimalStr("50500"),
        low: assertDecimalStr("50350"),
        close: assertDecimalStr("50450"),
        volume: assertDecimalStr("10"),
        isClosed: true,
      },
      1_700_000_180_000,
    );
    expect(gapFills).toHaveLength(1);
    expect(gapFills[0]!.isMaker).toBe(false);
    expect(dec(gapFills[0]!.fillPrice).gt(dec("50400"))).toBe(true);
    expect(dec(gapFills[0]!.slippageCost).gt("0")).toBe(true);
  });

  it("sweeps expired STOP_MARKET entry reserve cleanly after validUntilTs while still allowing fills on the closing bar", async () => {
    const dir = makeTempDir();
    const inst = makeInstrument();
    let now = 1_700_000_000_000;
    const sub = createDefaultSubAccountConfig("paper-stop-exp", now);
    const engine = new ExecutionEngine({
      ledgerDbPath: path.join(dir, "execution_ledger.sqlite"),
      eventStream: new CoreEventStreamImpl(),
      healthReader: NOOP_HEALTH_READER,
      instrumentCatalog: makeCatalog(inst),
      initialMode: "ANALYSIS_ONLY",
      defaultSubAccount: sub,
      now: () => now,
    });
    engines.push(engine);
    await engine.setMode("ACTIVE", "human-1", "test", "HUMAN");

    const beforeBalances = (await engine.getAccountSummary(sub.subAccountId))!.balances;
    const validUntilTs = now + 60_000;

    const preview = await engine.evaluateRisk({
      plan: {
        subAccountId: sub.subAccountId,
        instrumentId: inst.instrumentId,
        direction: "long",
        entryType: "STOP_MARKET",
        entryPrice: assertDecimalStr("50200"),
        stopLossPrice: assertDecimalStr("49200"),
        takeProfitTargets: [{ price: assertDecimalStr("52500"), ratioPct: assertDecimalStr("100") }],
        sizingMode: "r_unit",
        rUnitPct: assertDecimalStr("1"),
        leverage: 10,
        validUntilTs,
        source: "HUMAN",
      },
      principal: "HUMAN",
      marketPrice: assertDecimalStr("50000"),
    });
    expect(preview.status).toBe("ALLOW");
    if (preview.status !== "ALLOW" && preview.status !== "RESIZE") {
      throw new Error(`Expected ALLOW/RESIZE, got ${preview.status}`);
    }
    await engine.submitApprovedPlan(preview.approvedPlan!);

    // Last bar inside [now, validUntilTs]: tsEvent=now < validUntilTs, tsUtc=validUntilTs
    // Order is still eligible to fill here if breached; if not breached, it expires right after.
    now = validUntilTs;
    await engine.processMarketBar(
      {
        instrumentId: inst.instrumentId,
        timeframe: "1m",
        tsEvent: 1_700_000_000_000,
        tsAvailable: validUntilTs,
        open: assertDecimalStr("50000"),
        high: assertDecimalStr("50100"),
        low: assertDecimalStr("49950"),
        close: assertDecimalStr("50050"),
        volume: assertDecimalStr("5"),
        isClosed: true,
      },
      validUntilTs,
    );

    const afterBalances = (await engine.getAccountSummary(sub.subAccountId))!.balances;
    expect(afterBalances.ASSET_PENDING_RESERVE).toBe("0");
    expect(afterBalances.ASSET_AVAILABLE).toBe(beforeBalances.ASSET_AVAILABLE);
  });

  it("honestly matches STOP_MARKET entries in BacktestMatchingAdapter without refExitPrice", () => {
    const inst = makeInstrument();
    const matcher = new BacktestMatchingAdapter({
      slippageModel: { mode: "fixed_bps", fixedBps: assertDecimalStr("5") },
    });
    const order: ExecutionOrder = {
      orderId: "o-1",
      clientOrderId: "c-1",
      subAccountId: "bt",
      roundId: "r-1",
      instrumentId: inst.instrumentId,
      side: "BUY",
      type: "STOP_MARKET",
      purpose: "ENTRY",
      status: "OPEN",
      stopPrice: assertDecimalStr("50200"),
      requestedQty: assertDecimalStr("0.1"),
      filledQty: assertDecimalStr("0"),
      fee: assertDecimalStr("0"),
      feeAsset: "USDT",
      reduceOnly: false,
      postOnly: false,
      createdTs: 1_700_000_000_000,
      updatedTs: 1_700_000_000_000,
    };
    matcher.submitOrder({
      order,
      eligibleTs: 1_700_000_001_000,
      signalRefPrice: assertDecimalStr("50200"),
      expiresAtTs: 1_700_000_120_000,
    });
    const res = matcher.processExecutionBar({
      bar: {
        instrumentId: inst.instrumentId,
        timeframe: "1m",
        tsEvent: 1_700_000_060_000,
        tsAvailable: 1_700_000_120_000,
        open: assertDecimalStr("50100"),
        high: assertDecimalStr("50300"),
        low: assertDecimalStr("50050"),
        close: assertDecimalStr("50250"),
        volume: assertDecimalStr("100"),
        isClosed: true,
      },
      barCloseTs: 1_700_000_120_000,
      instrument: inst,
    });
    expect(res.fills).toHaveLength(1);
    expect(res.fills[0]!.refExitPrice).toBeUndefined();
    expect(res.fills[0]!.isMaker).toBe(false);
    expect(res.fills[0]!.latencyDriftCost).toBe("0");
    expect(dec(res.fills[0]!.slippageCost).gt("0")).toBe(true);
  });

  it("supports STOP_MARKET rounding/expiry, zero waterfall residual, and extraSignalPlugins in AgentReplay", async () => {
    const dir = makeTempDir("talaria-ar-stop-");
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pluginsDir = path.resolve(here, "../../../plugins");
    const registry = new PluginRegistry({ pluginsDir, includeClassic: false });
    await registry.reload();

    const stepMs = 4 * 60 * 60 * 1000;
    const baseTs = 1_700_000_000_000;
    const bars: BarRecord[] = [];
    let px = 50000;
    for (let i = 0; i < 40; i += 1) {
      const open = px;
      const close = i < 36 ? px + (i % 7 === 4 ? -300 : 450) : i === 36 ? px - 500 : i === 37 ? px - 900 : i === 38 ? px + 800 : px + 1400;
      const high = Math.max(open, close) + 180;
      const low = Math.min(open, close) - 180;
      px = close;
      bars.push({
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "4h",
        tsEvent: baseTs + i * stepMs,
        tsAvailable: baseTs + (i + 1) * stepMs,
        open: assertDecimalStr(open.toFixed(1)),
        high: assertDecimalStr(high.toFixed(1)),
        low: assertDecimalStr(low.toFixed(1)),
        close: assertDecimalStr(close.toFixed(1)),
        volume: assertDecimalStr("200"),
        isClosed: true,
      });
    }
    const inst = makeInstrument();
    const foundation = makeFoundation(inst, bars);
    const btEngine = new BacktestEngine({
      dataFoundation: foundation,
      registry,
      includeClassicIndicators: false,
    });
    const manager = new AgentReplayManager({
      dbPath: path.join(dir, "agent_replays.sqlite"),
      backtestEngine: btEngine,
    });

    try {
      // 1) Anonymized STOP_MARKET rounding + 1-bar expiry test (price never breaks high -> 0 trades)
      let expSess = await manager.createSession({
        driverMode: "external_mcp",
        instrumentId: inst.instrumentId,
        timeframe: "4h",
        startTs: bars[0]!.tsEvent,
        endTs: bars[bars.length - 1]!.tsEvent + stepMs - 1,
        warmupBars: 30,
        initialCapital: assertDecimalStr("10000"),
        triggerMode: "bar_close",
        decisionStrideBars: 1,
        orderLatencyMs: 0,
        compareWithDeterministicBaseline: false,
        anonymize: { enabled: true, aliasSymbol: "ASSET-X" },
        strategy: {
          entryType: "STOP_MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("2"),
          extraSignalPlugins: [{ pluginId: "structure.bos-choch" }],
        },
      });
      expect(expSess.status).toBe("awaiting_decision");
      const dispClose = Number(expSess.pendingWakeup!.recentBars.at(-1)!.close);
      const farStop = (dispClose * 1.15).toFixed(4);
      expSess = manager.submitDecision(expSess.sessionId, {
        action: "OPEN_PLAN",
        direction: "long",
        entryType: "STOP_MARKET",
        entryExpiryBars: 1,
        entryPrice: assertDecimalStr(farStop),
        stopLossPrice: assertDecimalStr((dispClose * 0.95).toFixed(4)),
        expectedWakeupIndex: expSess.pendingWakeup!.wakeupIndex,
        rationale: "Place unreachable 1-bar stop entry",
      });
      expect(expSess.activeRunTraces?.[0]?.executionOutcome).toBe("APPLIED");
      while (expSess.status === "awaiting_decision") {
        expSess = manager.submitDecision(expSess.sessionId, {
          action: "HOLD",
          expectedWakeupIndex: expSess.pendingWakeup!.wakeupIndex,
          rationale: "Wait",
        });
      }
      expect(expSess.status).toBe("completed");
      expect(expSess.runs[0]!.report!.metrics.totalRounds).toBe(0);
      expect(expSess.runs[0]!.report!.waterfall.identityResidual).toBe("0");

      // 2) Reachable STOP_MARKET entry fills, closes at end, and keeps waterfall residual === "0"
      let fillSess = await manager.createSession({
        driverMode: "external_mcp",
        instrumentId: inst.instrumentId,
        timeframe: "4h",
        startTs: bars[0]!.tsEvent,
        endTs: bars[bars.length - 1]!.tsEvent + stepMs - 1,
        warmupBars: 30,
        initialCapital: assertDecimalStr("10000"),
        triggerMode: "bar_close",
        decisionStrideBars: 1,
        orderLatencyMs: 0,
        compareWithDeterministicBaseline: false,
        anonymize: { enabled: true, aliasSymbol: "ASSET-Y" },
        strategy: {
          entryType: "STOP_MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("3"),
        },
      });
      const dc2 = Number(fillSess.pendingWakeup!.recentBars.at(-1)!.close);
      // Very tight stop entry just 0.0001% above close -> tests ceil rounding keeps entryPrice > bar.close
      fillSess = manager.submitDecision(fillSess.sessionId, {
        action: "OPEN_PLAN",
        direction: "long",
        entryType: "STOP_MARKET",
        entryExpiryBars: 2,
        entryPrice: assertDecimalStr((dc2 * 1.000001).toFixed(6)),
        stopLossPrice: assertDecimalStr((dc2 * 0.96).toFixed(4)),
        expectedWakeupIndex: fillSess.pendingWakeup!.wakeupIndex,
        rationale: "Tiny breakout stop above close",
      });
      expect(fillSess.activeRunTraces?.[0]?.executionOutcome).toBe("APPLIED");
      while (fillSess.status === "awaiting_decision") {
        fillSess = manager.submitDecision(fillSess.sessionId, {
          action: "HOLD",
          expectedWakeupIndex: fillSess.pendingWakeup!.wakeupIndex,
          rationale: "Hold",
        });
      }
      expect(fillSess.status).toBe("completed");
      expect(fillSess.runs[0]!.report!.metrics.totalRounds).toBeGreaterThanOrEqual(1);
      expect(fillSess.runs[0]!.report!.waterfall.identityResidual).toBe("0");
    } finally {
      await manager.dispose();
    }
  });

  it("normalizes impact slippage by sqrt(timeframeMinutes) on 4h bars while keeping 1m unchanged", () => {
    const inst = makeInstrument();
    const makeOrder = (id: string): ExecutionOrder => ({
      orderId: id,
      clientOrderId: `c-${id}`,
      subAccountId: "bt",
      roundId: `r-${id}`,
      instrumentId: inst.instrumentId,
      side: "BUY",
      type: "MARKET",
      purpose: "ENTRY",
      status: "OPEN",
      requestedQty: assertDecimalStr("0.1"),
      filledQty: assertDecimalStr("0"),
      fee: assertDecimalStr("0"),
      feeAsset: "USDT",
      reduceOnly: false,
      postOnly: false,
      createdTs: 1_700_000_000_000,
      updatedTs: 1_700_000_000_000,
    });
    const runSlipBps = (timeframe: BarRecord["timeframe"]): number => {
      const matcher = new BacktestMatchingAdapter({
        slippageModel: {
          mode: "impact",
          fixedBps: assertDecimalStr("5"),
          impactFactor: assertDecimalStr("0.1"),
        },
      });
      matcher.submitOrder({
        order: makeOrder(timeframe),
        eligibleTs: 1_700_000_000_000,
        signalRefPrice: assertDecimalStr("50000"),
      });
      const res = matcher.processExecutionBar({
        bar: {
          instrumentId: inst.instrumentId,
          timeframe,
          tsEvent: 1_700_000_000_000,
          tsAvailable: 1_700_000_060_000,
          open: assertDecimalStr("50000"),
          high: assertDecimalStr("51000"),
          low: assertDecimalStr("49000"),
          close: assertDecimalStr("50000"),
          volume: assertDecimalStr("10000"),
          isClosed: true,
        },
        barCloseTs: 1_700_000_060_000,
        instrument: inst,
      });
      expect(res.fills).toHaveLength(1);
      const notional = 0.1 * 50000;
      return (Number(res.fills[0]!.slippageCost) / notional) * 10000;
    };

    const bps1m = runSlipBps("1m");
    const bps4h = runSlipBps("4h");
    expect(bps1m).toBeGreaterThan(40);
    expect(bps4h).toBeLessThan(15);
    expect(bps4h).toBeGreaterThan(5);
  });

  it("triggers HARD_STOP on the same 4h fallback entry bar instead of liquidating unprotected on the next bar", async () => {
    const dir = makeTempDir("talaria-ar-4h-sl-");
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pluginsDir = path.resolve(here, "../../../plugins");
    const registry = new PluginRegistry({ pluginsDir, includeClassic: false });
    await registry.reload();

    const stepMs = 4 * 60 * 60 * 1000;
    const baseTs = 1_700_000_000_000;
    const bars: BarRecord[] = [];
    for (let i = 0; i < 34; i += 1) {
      let open = 50000;
      let high = 50200;
      let low = 49800;
      let close = 50000;
      if (i === 31) {
        // Entry bar plunges straight through HARD_STOP (49000) and isolated liqPx (~48200)
        open = 50000;
        high = 50050;
        low = 47500;
        close = 47600;
      } else if (i >= 32) {
        open = 47600;
        high = 47700;
        low = 47400;
        close = 47500;
      }
      bars.push({
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "4h",
        tsEvent: baseTs + i * stepMs,
        tsAvailable: baseTs + (i + 1) * stepMs,
        open: assertDecimalStr(open.toFixed(1)),
        high: assertDecimalStr(high.toFixed(1)),
        low: assertDecimalStr(low.toFixed(1)),
        close: assertDecimalStr(close.toFixed(1)),
        volume: assertDecimalStr("10000"),
        isClosed: true,
      });
    }

    const inst = makeInstrument();
    const foundation = makeFoundation(inst, bars);
    const btEngine = new BacktestEngine({
      dataFoundation: foundation,
      registry,
      includeClassicIndicators: false,
    });
    const manager = new AgentReplayManager({
      dbPath: path.join(dir, "agent_replays.sqlite"),
      backtestEngine: btEngine,
    });

    try {
      let sess = await manager.createSession({
        driverMode: "external_mcp",
        instrumentId: inst.instrumentId,
        timeframe: "4h",
        startTs: bars[0]!.tsEvent,
        endTs: bars[bars.length - 1]!.tsEvent + stepMs - 1,
        warmupBars: 30,
        initialCapital: assertDecimalStr("10000"),
        triggerMode: "bar_close",
        decisionStrideBars: 1,
        orderLatencyMs: 0,
        compareWithDeterministicBaseline: false,
        anonymize: { enabled: false },
        strategy: {
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("2"),
        },
      });
      sess = manager.submitDecision(sess.sessionId, {
        action: "OPEN_PLAN",
        direction: "long",
        entryType: "MARKET",
        stopLossPrice: assertDecimalStr("49000"),
        expectedWakeupIndex: sess.pendingWakeup!.wakeupIndex,
        rationale: "Enter before 4h plunge",
      });
      expect(sess.activeRunTraces?.[0]?.executionOutcome).toBe("APPLIED");
      while (sess.status === "awaiting_decision") {
        sess = manager.submitDecision(sess.sessionId, {
          action: "HOLD",
          expectedWakeupIndex: sess.pendingWakeup!.wakeupIndex,
          rationale: "Hold",
        });
      }
      expect(sess.status).toBe("completed");
      const rep = sess.runs[0]!.report!;
      expect(rep.trades).toHaveLength(1);
      expect(rep.trades[0]!.exitReason).toBe("HARD_STOP");
      expect(rep.waterfall.liquidationPenalty).toBe("0");
      expect(rep.waterfall.identityResidual).toBe("0");
    } finally {
      await manager.dispose();
    }
  });

  it("does not leak next 4h mark_price kline close into current 4h bar liquidation check before resting HARD_STOP", async () => {
    const dir = makeTempDir("talaria-ar-4h-mark-");
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pluginsDir = path.resolve(here, "../../../plugins");
    const registry = new PluginRegistry({ pluginsDir, includeClassic: false });
    await registry.reload();

    const stepMs = 4 * 60 * 60 * 1000;
    const baseTs = 1_700_000_000_000;
    const bars: BarRecord[] = [];
    for (let i = 0; i < 36; i += 1) {
      let open = 80;
      let high = 80.5;
      let low = 79.5;
      let close = 80;
      if (i === 32) {
        // Current 4h bar stays strictly below HARD_STOP (83.9) and liqPx (~84.8)
        open = 80;
        high = 83.3;
        low = 79.8;
        close = 83.2;
      } else if (i === 33) {
        // Next 4h bar crosses HARD_STOP (83.9) and rallies to 86.0
        open = 83.2;
        high = 86.4;
        low = 82.8;
        close = 85.9;
      } else if (i >= 34) {
        open = 85.9;
        high = 86.5;
        low = 85.2;
        close = 86.0;
      }
      bars.push({
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "4h",
        tsEvent: baseTs + i * stepMs,
        tsAvailable: baseTs + (i + 1) * stepMs,
        open: assertDecimalStr(open.toFixed(1)),
        high: assertDecimalStr(high.toFixed(1)),
        low: assertDecimalStr(low.toFixed(1)),
        close: assertDecimalStr(close.toFixed(1)),
        volume: assertDecimalStr("100000"),
        isClosed: true,
      });
    }
    // 4h markPriceKlines store candle open as tsEvent and candle close as value.
    // Bar 33's close (85.9 >= liqPx) must NOT leak into bar 32's liquidation check!
    const markPrices: DerivativeRecord[] = [
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        kind: "mark_price",
        granularity: "4h",
        tsEvent: bars[32]!.tsEvent,
        tsAvailable: bars[32]!.tsAvailable,
        value: assertDecimalStr("83.2"),
      },
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        kind: "mark_price",
        granularity: "4h",
        tsEvent: bars[33]!.tsEvent,
        tsAvailable: bars[33]!.tsAvailable,
        value: assertDecimalStr("85.9"),
      },
    ];

    const inst = makeInstrument();
    const foundation = makeFoundation(inst, bars, markPrices);
    const btEngine = new BacktestEngine({
      dataFoundation: foundation,
      registry,
      includeClassicIndicators: false,
    });
    const manager = new AgentReplayManager({
      dbPath: path.join(dir, "agent_replays.sqlite"),
      backtestEngine: btEngine,
    });

    try {
      let sess = await manager.createSession({
        driverMode: "external_mcp",
        instrumentId: inst.instrumentId,
        timeframe: "4h",
        startTs: bars[0]!.tsEvent,
        endTs: bars[bars.length - 1]!.tsEvent + stepMs - 1,
        warmupBars: 30,
        initialCapital: assertDecimalStr("10000"),
        triggerMode: "bar_close",
        decisionStrideBars: 1,
        orderLatencyMs: 0,
        compareWithDeterministicBaseline: false,
        anonymize: { enabled: false },
        strategy: {
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("4.8"),
        },
      });
      sess = manager.submitDecision(sess.sessionId, {
        action: "OPEN_PLAN",
        direction: "short",
        entryType: "MARKET",
        stopLossPrice: assertDecimalStr("83.9"),
        expectedWakeupIndex: sess.pendingWakeup!.wakeupIndex,
        rationale: "Short before bar 32/33 mark kline check",
      });
      expect(sess.activeRunTraces?.[0]?.executionOutcome).toBe("APPLIED");
      while (sess.status === "awaiting_decision") {
        sess = manager.submitDecision(sess.sessionId, {
          action: "HOLD",
          expectedWakeupIndex: sess.pendingWakeup!.wakeupIndex,
          rationale: "Hold",
        });
      }
      expect(sess.status).toBe("completed");
      const rep = sess.runs[0]!.report!;
      expect(rep.trades).toHaveLength(1);
      expect(rep.trades[0]!.exitReason).toBe("HARD_STOP");
      expect(rep.trades[0]!.status).toBe("CLOSED");
      expect(rep.waterfall.liquidationPenalty).toBe("0");
      expect(rep.waterfall.identityResidual).toBe("0");
    } finally {
      await manager.dispose();
    }
  });

  it("executes newly activated TRAILING_STOP at stopPrice with zero phantom gapDrift when coarse 4h bar closes back past trailed stop", async () => {
    const dir = makeTempDir("talaria-ar-4h-trail-");
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pluginsDir = path.resolve(here, "../../../plugins");
    const registry = new PluginRegistry({ pluginsDir, includeClassic: false });
    await registry.reload();

    const stepMs = 4 * 60 * 60 * 1000;
    const baseTs = 1_700_000_000_000;
    const bars: BarRecord[] = [];
    for (let i = 0; i < 36; i += 1) {
      let open = 108.8;
      let high = 109.2;
      let low = 108.2;
      let close = 108.8;
      if (i === 32) {
        // Pre-existing short drops to 101.5 (activates trailing stop around 104.3)
        // and rebounds to close at 107.4 strictly above the trailed stop
        open = 108.8;
        high = 108.9;
        low = 101.5;
        close = 107.4;
      } else if (i >= 33) {
        open = 107.4;
        high = 108.0;
        low = 107.0;
        close = 107.5;
      }
      bars.push({
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "4h",
        tsEvent: baseTs + i * stepMs,
        tsAvailable: baseTs + (i + 1) * stepMs,
        open: assertDecimalStr(open.toFixed(1)),
        high: assertDecimalStr(high.toFixed(1)),
        low: assertDecimalStr(low.toFixed(1)),
        close: assertDecimalStr(close.toFixed(1)),
        volume: assertDecimalStr("1000000"),
        isClosed: true,
      });
    }

    const inst = makeInstrument();
    const foundation = makeFoundation(inst, bars);
    const btEngine = new BacktestEngine({
      dataFoundation: foundation,
      registry,
      includeClassicIndicators: false,
    });
    const manager = new AgentReplayManager({
      dbPath: path.join(dir, "agent_replays.sqlite"),
      backtestEngine: btEngine,
    });

    try {
      let sess = await manager.createSession({
        driverMode: "external_mcp",
        instrumentId: inst.instrumentId,
        timeframe: "4h",
        startTs: bars[0]!.tsEvent,
        endTs: bars[bars.length - 1]!.tsEvent + stepMs - 1,
        warmupBars: 30,
        initialCapital: assertDecimalStr("10000"),
        triggerMode: "bar_close",
        decisionStrideBars: 1,
        thinkingLatencyMs: 0,
        orderLatencyMs: 0,
        compareWithDeterministicBaseline: false,
        anonymize: { enabled: false },
        strategy: {
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("3.8"),
          trailingStop: {
            enabled: true,
            activationR: assertDecimalStr("1.2"),
            callbackPct: assertDecimalStr("2.7"),
          },
        },
      });
      sess = manager.submitDecision(sess.sessionId, {
        action: "OPEN_PLAN",
        direction: "short",
        entryType: "MARKET",
        stopLossPrice: assertDecimalStr("113.0"),
        trailingStop: {
          enabled: true,
          activationR: assertDecimalStr("1.2"),
          callbackPct: assertDecimalStr("2.7"),
        },
        expectedWakeupIndex: sess.pendingWakeup!.wakeupIndex,
        rationale: "Short with trailing stop retraced inside 4h bar",
      });
      expect(sess.activeRunTraces?.[0]?.executionOutcome).toBe("APPLIED");
      while (sess.status === "awaiting_decision") {
        sess = manager.submitDecision(sess.sessionId, {
          action: "HOLD",
          expectedWakeupIndex: sess.pendingWakeup!.wakeupIndex,
          rationale: "Hold",
        });
      }
      expect(sess.status).toBe("completed");
      const rep = sess.runs[0]!.report!;
      expect(rep.trades).toHaveLength(1);
      expect(rep.trades[0]!.exitReason).toBe("TRAILING_STOP");
      expect(dec(rep.trades[0]!.latencyDriftCost).abs().lte(dec("0.01"))).toBe(true);
      expect(dec(rep.trades[0]!.exitPrice).lte(dec("104.6"))).toBe(true);
      expect(rep.waterfall.identityResidual).toBe("0");
    } finally {
      await manager.dispose();
    }
  });
});
