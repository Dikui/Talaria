import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type DataFoundationPort,
  type DerivativeRecord,
  type HistoricalRangeDataset,
  type HistoricalRangeQueryOptions,
  type Instrument,
  type PitQueryOptions,
  type PointInTimeView,
  type Timeframe,
} from "@talaria/types";
import {
  PluginRegistry,
  TwoPhaseLedger,
  calculateIsolatedLiquidationPrice,
  createDefaultSubAccountConfig,
} from "@talaria/core";
import { barCloseTs } from "@talaria/data-foundation";
import {
  AgentReplayConflictError,
  AgentReplayManager,
  AgentReplayRunStepper,
  BacktestEngine,
  StrictPitUnverifiableError,
} from "../src/index.js";
import {
  applyFundingSettlementWindow,
  isLiquidationSampleInterceptedByStop,
  normalizeHistoricalBackfillDataset,
  type ProtectiveStopInterval,
  type RoundStateSnapshot,
  type SettledExecBarSnapshot,
} from "../src/backtest/backtest-engine.js";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-w8-res-"));
  tempDirs.push(dir);
  return dir;
}

function makeInstrument(overrides: Partial<Instrument> = {}): Instrument {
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
        initialLeverage: 5,
        notionalFloor: assertDecimalStr("0"),
        notionalCap: assertDecimalStr("5000000"),
        maintMarginRatio: assertDecimalStr("0.01"),
        cum: assertDecimalStr("0"),
      },
    ],
    defaultMakerFeeRate: assertDecimalStr("0.0002"),
    defaultTakerFeeRate: assertDecimalStr("0.0005"),
    liquidationFeeRate: assertDecimalStr("0.004"),
    active: true,
    ...overrides,
  };
}

function makeBar(
  timeframe: Timeframe,
  tsEvent: number,
  open: string,
  high: string,
  low: string,
  close: string,
  extra: Partial<BarRecord> = {},
): BarRecord {
  const closeTs = barCloseTs(tsEvent, timeframe);
  return {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe,
    tsEvent,
    tsAvailable: closeTs,
    open: assertDecimalStr(open),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("100"),
    quoteVolume: assertDecimalStr("5000000"),
    isClosed: true,
    revision: 1,
    ...extra,
  };
}

function makeDf(params: {
  readonly instrument: Instrument;
  readonly barsByTf: Partial<Record<Timeframe, readonly BarRecord[]>>;
  readonly fundingRates?: readonly DerivativeRecord[];
  readonly markPrices?: readonly DerivativeRecord[];
}): DataFoundationPort {
  const { instrument, barsByTf, fundingRates = [], markPrices = [] } = params;
  return {
    instruments: {
      get: (id) => (id === instrument.instrumentId ? instrument : null),
      list: () => [instrument],
      findBySymbol: (venue, symbol) =>
        venue === instrument.venue && symbol === instrument.symbol ? instrument : null,
    },
    async *subscribeRealtime() {
      throw new Error("not implemented");
    },
    async queryPit(opts: PitQueryOptions): Promise<PointInTimeView> {
      const src = barsByTf[opts.timeframe] ?? [];
      return {
        instrument,
        timeframe: opts.timeframe,
        cutoffTs: opts.cutoffTs,
        bars: src.filter((b) => b.isClosed && b.tsAvailable <= opts.cutoffTs).slice(-opts.limitBars),
        derivatives: [],
      };
    },
    async queryHistoricalRange(opts: HistoricalRangeQueryOptions): Promise<HistoricalRangeDataset> {
      return {
        instrument,
        timeframe: opts.timeframe,
        startTs: opts.startTs,
        endTs: opts.endTs,
        cutoffTs: opts.cutoffTs,
        bars: (barsByTf[opts.timeframe] ?? []).filter(
          (b) => b.tsEvent >= opts.startTs && b.tsEvent <= opts.endTs,
        ),
        executionBars1m: (barsByTf["1m"] ?? []).filter(
          (b) => b.tsEvent >= opts.startTs && b.tsEvent <= opts.endTs,
        ),
        fundingRates: fundingRates.filter((d) => d.tsEvent <= opts.endTs),
        markPrices: markPrices.filter((d) => d.tsEvent <= opts.endTs),
        indexPrices: [],
      };
    },
    async freezeEvidenceSnapshot() {
      throw new Error("not implemented");
    },
    async getEvidenceSnapshot() {
      return null;
    },
  };
}

describe("Wave 8 Round 5 research regressions", () => {
  it("M08: does not let a post-close trailing stop at barCloseTs retroactively intercept a mark sample at barCloseTs", async () => {
    const inst = makeInstrument();
    const liqPx = calculateIsolatedLiquidationPrice({
      direction: "long",
      entryPrice: assertDecimalStr("100"),
      qty: assertDecimalStr("1"),
      lockedMargin: assertDecimalStr("20"),
      brackets: inst.leverageBrackets!,
      liquidationFeeRate: assertDecimalStr("0.004"),
    });

    // Unit check on bar [180_000, 240_000] O=100, H=120, L=99, C=116
    const barSnapshot: SettledExecBarSnapshot = {
      tsEvent: 180_000,
      closeTs: 240_000,
      open: assertDecimalStr("100"),
      high: assertDecimalStr("120"),
      low: assertDecimalStr("99"),
      close: assertDecimalStr("116"),
      effAvailTs: 240_250,
    };
    const stopIntervals: ProtectiveStopInterval[] = [
      { orderId: "sl-old-90", stopPrice: assertDecimalStr("90"), eligibleTs: 180_000, endTs: 240_000 },
      { orderId: "tsl-new-108", stopPrice: assertDecimalStr("108"), eligibleTs: 240_000, endTs: Infinity },
    ];
    expect(
      isLiquidationSampleInterceptedByStop({
        roundDirection: "long",
        liquidationPrice: liqPx,
        sample: { value: assertDecimalStr("70"), effectiveTs: 240_000, isKline: false },
        barAtSample: barSnapshot,
        stopIntervals,
      }),
    ).toBe(false);

    // E2E BacktestEngine & AgentReplayRunStepper for availTs 240_001, 240_251, 300_251
    const bars1m: BarRecord[] = [
      makeBar("1m", 0, "100", "101", "99", "100", { tsAvailable: 60_250, sourceTsAvailable: 60_250 }),
      makeBar("1m", 60_000, "100", "101", "99", "100", { tsAvailable: 120_250, sourceTsAvailable: 120_250 }),
      makeBar("1m", 120_000, "100", "101", "99", "100", { tsAvailable: 180_250, sourceTsAvailable: 180_250 }),
      makeBar("1m", 180_000, "100", "120", "99", "116", { tsAvailable: 240_250, sourceTsAvailable: 240_250 }),
      makeBar("1m", 240_000, "116", "117", "112", "115", { tsAvailable: 300_250, sourceTsAvailable: 300_250 }),
      makeBar("1m", 300_000, "115", "117", "112", "115", { tsAvailable: 360_250, sourceTsAvailable: 360_250 }),
    ];

    for (const availTs of [240_001, 240_251, 300_251] as const) {
      const markPrices: DerivativeRecord[] = [
        {
          instrumentId: inst.instrumentId,
          kind: "mark_price",
          tsEvent: 240_000,
          tsAvailable: availTs,
          sourceTsAvailable: availTs,
          value: assertDecimalStr("70"),
        },
      ];
      const bt = new BacktestEngine({
        dataFoundation: makeDf({ instrument: inst, barsByTf: { "1m": bars1m }, markPrices }),
        registry: new PluginRegistry({ includeClassic: false }),
      });
      const req = {
        instrumentId: inst.instrumentId,
        timeframe: "1m" as const,
        startTs: 0,
        endTs: 360_000,
        availabilityMode: "strict_pit" as const,
        strictPitMaxFirstArrivalDelayMs: 60_000,
        orderLatencyMs: 0,
        warmupBars: 0,
        strategy: {
          entryType: "MARKET" as const,
          sizingMode: "fixed_qty" as const,
          fixedQty: assertDecimalStr("1"),
          leverage: 5,
          fixedStopLossPct: assertDecimalStr("10"),
          trailingStop: {
            enabled: true,
            activationR: assertDecimalStr("1"),
            callbackPct: assertDecimalStr("10"),
          },
        },
      };
      const rep = await bt.run(req, {
        skipValidationSuite: true,
        signalGenerator: ({ barIndex }) => (barIndex === 0 ? { direction: "long" } : null),
      });
      expect(rep.trades, `bt avail=${availTs}`).toHaveLength(1);
      expect(rep.trades[0]!.exitReason, `bt avail=${availTs}`).toBe("LIQUIDATION");

      const raw = await bt.loadRawHistoricalDataset(req);
      const stepper = new AgentReplayRunStepper({
        sessionId: `m08-w8-${availTs}`,
        runIndex: 0,
        runSeed: 1,
        request: {
          ...req,
          thinkingLatencyMs: 0,
          driverMode: "external_mcp",
          decisionStrideBars: 1,
        },
        dataset: normalizeHistoricalBackfillDataset(raw.dataset, req),
        backtestEngine: bt,
        registry: new PluginRegistry({ includeClassic: false }),
      });
      try {
        let step = stepper.advanceToNextWakeup();
        expect(step.done).toBe(false);
        stepper.applyDecision(
          { action: "OPEN_PLAN", direction: "long", entryType: "MARKET", rationale: "enter" },
          { realPrices: { stopLossPrice: assertDecimalStr("90") } },
        );
        while (!step.done) {
          step = stepper.advanceToNextWakeup();
          if (!step.done) {
            stepper.applyDecision({ action: "HOLD", rationale: "hold" });
          }
        }
        expect(step.result.report.trades, `ar avail=${availTs}`).toHaveLength(1);
        expect(step.result.report.trades[0]!.exitReason, `ar avail=${availTs}`).toBe("LIQUIDATION");
      } finally {
        stepper.dispose();
      }
    }
  });

  it("N06: preserves earlier intra-bar funding when a later intra-bar liquidation closes the position (both immediate and delayed funding)", async () => {
    const inst = makeInstrument();
    const h12 = 12 * 3_600_000;
    const h7 = 7 * 3_600_000;
    const h8 = 8 * 3_600_000;
    const h9 = 9 * 3_600_000;
    const h24 = 24 * 3_600_000;
    const h36 = 36 * 3_600_000;
    const h48 = 48 * 3_600_000;
    const h60 = 60 * 3_600_000;

    // Native 12h bars without 1m sub-bars:
    // Bar 0 [0, 12h): signal fires at close (available 12h + 100ms)
    // Bar 1 [12h, 24h): eligibleTs is 12h + 100ms
    // Bar 2 [24h, 36h): long 1 fills at open (24h)
    // Bar 3 [36h, 48h): position already open before 44h, mark 100 at 43h, funding 0.01 at 44h, mark 70 at 45h liquidates!
    // Bar 4 [48h, 60h): delayed funding (delay = 15_000_000ms) settles inside this bar!
    const bars12h: BarRecord[] = [
      makeBar("12h", 0, "100", "101", "99", "100", {
        tsAvailable: h12 + 100,
        sourceTsAvailable: h12 + 100,
      }),
      makeBar("12h", h12, "100", "101", "99", "100", {
        tsAvailable: h24 + 100,
        sourceTsAvailable: h24 + 100,
      }),
      makeBar("12h", h24, "100", "101", "99", "100", {
        tsAvailable: h36 + 100,
        sourceTsAvailable: h36 + 100,
      }),
      makeBar("12h", h36, "100", "101", "99", "100", {
        tsAvailable: h48 + 100,
        sourceTsAvailable: h48 + 100,
      }),
      makeBar("12h", h48, "100", "101", "99", "100", {
        tsAvailable: h60 + 100,
        sourceTsAvailable: h60 + 100,
      }),
    ];

    for (const fundingDelayMs of [100, 15_000_000] as const) {
      const fundingTs = h36 + h8;
      const markPrices: DerivativeRecord[] = [
        {
          instrumentId: inst.instrumentId,
          kind: "mark_price",
          tsEvent: h36 + h7,
          tsAvailable: h36 + h7 + 100,
          sourceTsAvailable: h36 + h7 + 100,
          value: assertDecimalStr("100"),
        },
        {
          instrumentId: inst.instrumentId,
          kind: "mark_price",
          tsEvent: h36 + h9,
          tsAvailable: h36 + h9 + 100,
          sourceTsAvailable: h36 + h9 + 100,
          value: assertDecimalStr("70"),
        },
      ];
      const fundingRates: DerivativeRecord[] = [
        {
          instrumentId: inst.instrumentId,
          kind: "funding_rate",
          granularity: "settlement",
          tsEvent: fundingTs,
          tsAvailable: fundingTs + fundingDelayMs,
          sourceTsAvailable: fundingTs + fundingDelayMs,
          value: assertDecimalStr("0.01"),
        },
      ];
      const bt = new BacktestEngine({
        dataFoundation: makeDf({ instrument: inst, barsByTf: { "12h": bars12h }, markPrices, fundingRates }),
        registry: new PluginRegistry({ includeClassic: false }),
      });
      const req = {
        instrumentId: inst.instrumentId,
        timeframe: "12h" as const,
        startTs: 0,
        endTs: h60,
        availabilityMode: "strict_pit" as const,
        strictPitMaxFirstArrivalDelayMs: 60_000,
        orderLatencyMs: 0,
        warmupBars: 0,
        strategy: {
          entryType: "MARKET" as const,
          sizingMode: "fixed_qty" as const,
          fixedQty: assertDecimalStr("1"),
          leverage: 5,
          fixedStopLossPct: assertDecimalStr("10"),
        },
      };

      const rep = await bt.run(req, {
        skipValidationSuite: true,
        signalGenerator: ({ barIndex }) => (barIndex === 0 ? { direction: "long" } : null),
      });
      expect(rep.trades, `bt delay=${fundingDelayMs}`).toHaveLength(1);
      expect(rep.trades[0]!.exitReason, `bt delay=${fundingDelayMs}`).toBe("LIQUIDATION");
      expect(rep.trades[0]!.netFunding, `bt delay=${fundingDelayMs}`).toBe("-1");
      expect(rep.waterfall.netFunding, `bt delay=${fundingDelayMs}`).toBe("-1");

      const raw = await bt.loadRawHistoricalDataset(req);
      const stepper = new AgentReplayRunStepper({
        sessionId: `n06-w8-${fundingDelayMs}`,
        runIndex: 0,
        runSeed: 1,
        request: {
          ...req,
          thinkingLatencyMs: 0,
          driverMode: "external_mcp",
          decisionStrideBars: 1,
        },
        dataset: normalizeHistoricalBackfillDataset(raw.dataset, req),
        backtestEngine: bt,
        registry: new PluginRegistry({ includeClassic: false }),
      });
      try {
        let step = stepper.advanceToNextWakeup();
        expect(step.done).toBe(false);
        stepper.applyDecision(
          { action: "OPEN_PLAN", direction: "long", entryType: "MARKET", rationale: "enter" },
          { realPrices: { stopLossPrice: assertDecimalStr("90") } },
        );
        while (!step.done) {
          step = stepper.advanceToNextWakeup();
          if (!step.done) {
            stepper.applyDecision({ action: "HOLD", rationale: "hold" });
          }
        }
        expect(step.result.report.trades, `ar delay=${fundingDelayMs}`).toHaveLength(1);
        expect(step.result.report.trades[0]!.exitReason, `ar delay=${fundingDelayMs}`).toBe("LIQUIDATION");
        expect(step.result.report.trades[0]!.netFunding, `ar delay=${fundingDelayMs}`).toBe("-1");
        expect(step.result.report.waterfall.netFunding, `ar delay=${fundingDelayMs}`).toBe("-1");
      } finally {
        stepper.dispose();
      }
    }

    // Subcase: same-bar partial reduce (2 -> 1 at 7h) before 8h funding and 9h liquidation (1 -> 0)
    const dir = makeTempDir();
    const ledger = new TwoPhaseLedger({ dbPath: path.join(dir, "n06-partial.sqlite") });
    try {
      const sub = createDefaultSubAccountConfig("ar-n06", 0, {
        mode: "paper",
        venue: "binance",
        initialBalance: assertDecimalStr("1000"),
      });
      ledger.upsertSubAccount(sub);
      ledger.saveRound(
        {
          roundId: "r-n06-partial",
          subAccountId: sub.subAccountId,
          instrumentId: inst.instrumentId,
          direction: "long",
          mode: "paper",
          marginMode: "isolated",
          status: "LIQUIDATED",
          source: "HUMAN",
          entryAvgPrice: assertDecimalStr("100"),
          plannedEntryPrice: assertDecimalStr("100"),
          currentQty: assertDecimalStr("0"),
          peakQty: assertDecimalStr("2"),
          lastEntrySliceQty: assertDecimalStr("2"),
          addOnCount: 0,
          stopLossPrice: assertDecimalStr("90"),
          initialStopLossPrice: assertDecimalStr("90"),
          takeProfitTargets: [],
          openedTs: 0,
          firstFillTs: 0,
          closedTs: h9,
          leverage: 5,
          lockedMargin: assertDecimalStr("0"),
          plannedRiskAmount: assertDecimalStr("20"),
          initialRiskAmount: assertDecimalStr("20"),
          realizedPnl: assertDecimalStr("-20"),
          unrealizedPnl: assertDecimalStr("0"),
          totalFees: assertDecimalStr("0"),
          netFunding: assertDecimalStr("0"),
          liquidationPenalty: assertDecimalStr("0"),
          slippageCost: assertDecimalStr("0"),
          latencyDriftCost: assertDecimalStr("0"),
          interventionCount: 0,
          complianceStatus: "COMPLIANT",
          ledgerSeq: 1,
        },
        h12,
      );
      const timelines = new Map<string, RoundStateSnapshot[]>([
        [
          "r-n06-partial",
          [
            {
              tsUtc: 0,
              qty: assertDecimalStr("2"),
              entryAvgPrice: assertDecimalStr("100"),
              lockedMargin: assertDecimalStr("40"),
            },
            {
              tsUtc: h7,
              qty: assertDecimalStr("1"),
              entryAvgPrice: assertDecimalStr("100"),
              lockedMargin: assertDecimalStr("20"),
            },
            {
              tsUtc: h9,
              qty: assertDecimalStr("0"),
              entryAvgPrice: assertDecimalStr("100"),
              lockedMargin: assertDecimalStr("0"),
            },
          ],
        ],
      ]);
      const fundRes = applyFundingSettlementWindow({
        ledger,
        subAccount: sub,
        fundingRates: [
          {
            instrumentId: inst.instrumentId,
            kind: "funding_rate",
            granularity: "settlement",
            tsEvent: h8,
            tsAvailable: h8 + 100,
            sourceTsAvailable: h8 + 100,
            value: assertDecimalStr("0.01"),
          },
        ],
        fundingIdx: 0,
        maxTs: h12,
        settleTs: h12,
        settleCutoffTs: h12,
        transferIdPrefix: "btfund",
        availabilityMode: "strict_pit",
        markPrices: [
          {
            instrumentId: inst.instrumentId,
            kind: "mark_price",
            tsEvent: h7,
            tsAvailable: h7 + 100,
            sourceTsAvailable: h7 + 100,
            value: assertDecimalStr("100"),
          },
        ],
        roundStateTimelines: timelines,
      });
      expect(fundRes.netFundingDelta.toString()).toBe("-1");
      expect(fundRes.settledAdjustments).toEqual([
        { roundId: "r-n06-partial", signedCashflow: "-1" },
      ]);
      expect(ledger.getRound("r-n06-partial")?.netFunding).toBe("-1");
    } finally {
      ledger.close();
    }
  });

  it("N07: transitions session atomically to failed and persists trace when advanceToNextWakeup throws after applyDecision", async () => {
    const inst = makeInstrument();
    const startTs = 1_704_067_200_000;
    const primaryTfMs = 5 * 60_000;
    const subTfMs = 60_000;
    const primaryBars: BarRecord[] = [];
    const subBars: BarRecord[] = [];
    for (let i = 0; i < 65; i += 1) {
      const tsEvent = startTs + i * primaryTfMs;
      const closeTs = tsEvent + primaryTfMs;
      const delay = i === 60 ? 90_000 : 250;
      primaryBars.push(
        makeBar("5m", tsEvent, "42000", "42050", "41950", "42010", {
          tsAvailable: closeTs + delay,
          sourceTsAvailable: closeTs + delay,
        }),
      );
    }
    for (let i = 0; i < 325; i += 1) {
      const tsEvent = startTs + i * subTfMs;
      const closeTs = tsEvent + subTfMs;
      subBars.push(
        makeBar("1m", tsEvent, "42000", "42020", "41980", "42010", {
          tsAvailable: closeTs + 250,
          sourceTsAvailable: closeTs + 250,
        }),
      );
    }

    const dir = makeTempDir();
    const bt = new BacktestEngine({
      dataFoundation: makeDf({
        instrument: inst,
        barsByTf: { "5m": primaryBars, "1m": subBars },
      }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    const manager = new AgentReplayManager({
      backtestEngine: bt,
      dbPath: path.join(dir, "replay.sqlite"),
      now: () => startTs + 100 * primaryTfMs,
    });

    try {
      const session = await manager.createSession({
        instrumentId: inst.instrumentId,
        timeframe: "5m",
        startTs,
        endTs: startTs + 65 * primaryTfMs - 1,
        warmupBars: 59,
        driverMode: "external_mcp",
        triggerMode: "bar_close",
        decisionStrideBars: 1,
        availabilityMode: "strict_pit",
        strictPitMaxFirstArrivalDelayMs: 120_000,
        compareWithDeterministicBaseline: false,
        strategy: {
          directionFilter: "both",
          leverage: 5,
          marginMode: "isolated",
        },
      });
      expect(session.status).toBe("awaiting_decision");
      const firstWakeupIdx = session.pendingWakeup!.wakeupIndex;

      // Pre-consumption wakeupIndex mismatch must keep session awaiting_decision & retryable
      expect(() =>
        manager.submitDecision(session.sessionId, {
          action: "HOLD",
          rationale: "wrong idx",
          expectedWakeupIndex: firstWakeupIdx + 99,
        }),
      ).toThrow(AgentReplayConflictError);
      expect(manager.getSession(session.sessionId).status).toBe("awaiting_decision");

      // Post-consumption advanceToNextWakeup failure transitions atomically to failed
      let threw = false;
      for (let i = 0; i < 5; i += 1) {
        try {
          manager.submitDecision(session.sessionId, {
            action: "HOLD",
            rationale: "hold",
          });
        } catch (err) {
          expect(err).toBeInstanceOf(StrictPitUnverifiableError);
          threw = true;
          break;
        }
      }
      expect(threw).toBe(true);

      const failed = manager.getSession(session.sessionId);
      expect(failed.status).toBe("failed");
      expect(failed.pendingWakeup).toBeNull();
      expect(failed.activeRunTraces.length).toBeGreaterThanOrEqual(1);
      expect(failed.error).toBeTruthy();

      expect(() =>
        manager.submitDecision(session.sessionId, {
          action: "HOLD",
          rationale: "retry after fail",
        }),
      ).toThrow(/failed, not awaiting_decision/);
    } finally {
      await manager.dispose();
    }
  });
});
