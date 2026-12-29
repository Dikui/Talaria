import { afterEach, describe, expect, it, vi } from "vitest";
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
  createDefaultSubAccountConfig,
  dec,
} from "@talaria/core";
import { barCloseTs } from "@talaria/data-foundation";
import {
  AgentReplayManager,
  AgentReplayRunStepper,
  BacktestEngine,
  PitBarTimeline,
  StrictPitUnverifiableError,
  createInMemorySyntheticDataFoundation,
  createSyntheticInstrument,
  type PreloadedRawHistoricalDataset,
} from "../src/index.js";
import {
  applyFundingSettlementWindow,
  assertStrictPitCoverage,
  collectBarMarkSamples,
  normalizeHistoricalBackfillDataset,
  reconstructLatestBarsFromRevisions,
} from "../src/backtest/backtest-engine.js";

const managers: AgentReplayManager[] = [];

afterEach(async () => {
  while (managers.length > 0) {
    const mgr = managers.pop();
    if (mgr) await mgr.dispose();
  }
});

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
        initialLeverage: 125,
        notionalFloor: assertDecimalStr("0"),
        notionalCap: assertDecimalStr("5000000"),
        maintMarginRatio: assertDecimalStr("0.004"),
        cum: assertDecimalStr("0"),
      },
    ],
    defaultMakerFeeRate: assertDecimalStr("0.0002"),
    defaultTakerFeeRate: assertDecimalStr("0.0005"),
    liquidationFeeRate: assertDecimalStr("0.005"),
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
  readonly revisionsByTf?: Partial<Record<Timeframe, readonly BarRecord[]>>;
  readonly fundingRates?: readonly DerivativeRecord[];
  readonly markPrices?: readonly DerivativeRecord[];
}): DataFoundationPort {
  const { instrument, barsByTf, revisionsByTf, fundingRates = [], markPrices = [] } = params;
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
      const src = revisionsByTf?.[opts.timeframe] ?? barsByTf[opts.timeframe] ?? [];
      const latestByTs = new Map<number, BarRecord>();
      for (const b of src) {
        const eff = b.tsAvailable;
        if (!b.isClosed || eff > opts.cutoffTs) continue;
        if (opts.maxEventTs !== undefined && b.tsEvent > opts.maxEventTs) continue;
        const prev = latestByTs.get(b.tsEvent);
        if (!prev || eff >= prev.tsAvailable) {
          latestByTs.set(b.tsEvent, b);
        }
      }
      const bars = Array.from(latestByTs.values()).sort((a, b) => a.tsEvent - b.tsEvent);
      return {
        instrument,
        timeframe: opts.timeframe,
        cutoffTs: opts.cutoffTs,
        bars: bars.slice(-opts.limitBars),
        derivatives: [],
      };
    },
    async queryHistoricalRange(opts: HistoricalRangeQueryOptions): Promise<HistoricalRangeDataset> {
      const primaryBars = (barsByTf[opts.timeframe] ?? []).filter(
        (b) => b.tsEvent >= opts.startTs && b.tsEvent <= opts.endTs,
      );
      const primaryRevs = revisionsByTf?.[opts.timeframe]?.filter(
        (b) => b.tsEvent >= opts.startTs && b.tsEvent <= opts.endTs,
      );
      const exec1mBars = (barsByTf["1m"] ?? []).filter(
        (b) => b.tsEvent >= opts.startTs && b.tsEvent <= opts.endTs,
      );
      const exec1mRevs = revisionsByTf?.["1m"]?.filter(
        (b) => b.tsEvent >= opts.startTs && b.tsEvent <= opts.endTs,
      );
      return {
        instrument,
        timeframe: opts.timeframe,
        startTs: opts.startTs,
        endTs: opts.endTs,
        cutoffTs: opts.cutoffTs,
        bars: primaryBars,
        ...(primaryRevs !== undefined ? { barRevisions: primaryRevs } : {}),
        executionBars1m: exec1mBars,
        ...(exec1mRevs !== undefined ? { executionBarRevisions1m: exec1mRevs } : {}),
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

describe("Wave 5B review regressions", () => {
  it("N01: performs event-indexed PIT lookup across 10,000 sequential 1m bars in O(N) without full-prefix copying", async () => {
    const count = 10_000;
    const bars: BarRecord[] = [];
    const revisions: BarRecord[] = [];
    for (let i = 0; i < count; i += 1) {
      const tsEvent = i * 60_000;
      const closeTs = tsEvent + 60_000;
      const v1 = makeBar("1m", tsEvent, "100", "101", "99", "100", {
        tsAvailable: closeTs + 100,
        sourceTsAvailable: closeTs + 100,
        revision: 1,
      });
      const v2 = makeBar("1m", tsEvent, "100", "102", "98", "101", {
        tsAvailable: closeTs + 500,
        sourceTsAvailable: closeTs + 500,
        revision: 2,
      });
      bars.push(v2);
      revisions.push(v1, v2);
    }

    const timeline = new PitBarTimeline(bars, revisions, { availabilityMode: "strict_pit" });
    const startMs = performance.now();
    for (let i = 0; i < count; i += 1) {
      const tsEvent = i * 60_000;
      const closeTs = tsEvent + 60_000;
      expect(timeline.getVisibleBarAtEvent(tsEvent, closeTs + 50)).toBeUndefined();
      expect(timeline.getVisibleBarAtEvent(tsEvent, closeTs + 200)?.revision).toBe(1);
      expect(timeline.getVisibleBarAtEvent(tsEvent, closeTs + 600)?.revision).toBe(2);
    }
    const elapsedMs = performance.now() - startMs;
    expect(elapsedMs).toBeLessThan(1_000);

    // Ensure both engines use getVisibleBarAtEvent for 1m execution sub-bars.
    const inst = makeInstrument();
    const smallBars = Array.from({ length: 4 }, (_, i) =>
      makeBar("1m", i * 60_000, "100", "101", "99", "100", {
        tsAvailable: (i + 1) * 60_000 + 250,
        sourceTsAvailable: (i + 1) * 60_000 + 250,
      }),
    );
    const bt = new BacktestEngine({
      dataFoundation: makeDf({ instrument: inst, barsByTf: { "1m": smallBars } }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    const spy = vi.spyOn(PitBarTimeline.prototype, "getVisibleBarAtEvent");
    try {
      await bt.run(
        {
          instrumentId: inst.instrumentId,
          timeframe: "1m",
          startTs: 0,
          endTs: 240_000,
          availabilityMode: "strict_pit",
          strategy: { entryType: "MARKET", sizingMode: "fixed_qty", fixedQty: assertDecimalStr("1") },
        },
        { skipValidationSuite: true, signalGenerator: () => null },
      );
      expect(spy).toHaveBeenCalledTimes(4);
    } finally {
      spy.mockRestore();
    }
  });

  it("H03: rejects out-of-order availability inversion and advances >1-period in-order latency monotonically in both engines", async () => {
    const inst = makeInstrument();
    const invertedBars = [
      makeBar("1m", 0, "100", "101", "99", "100", {
        tsAvailable: 175_000,
        sourceTsAvailable: 175_000,
      }),
      makeBar("1m", 60_000, "100", "101", "99", "100", {
        tsAvailable: 120_250,
        sourceTsAvailable: 120_250,
      }),
      makeBar("1m", 120_000, "100", "101", "99", "100", {
        tsAvailable: 180_250,
        sourceTsAvailable: 180_250,
      }),
    ];

    expect(() =>
      assertStrictPitCoverage(invertedBars, invertedBars, {
        instrumentId: inst.instrumentId,
        timeframe: "1m",
        startTs: 0,
        endTs: 180_000,
        availabilityMode: "strict_pit",
        strictPitMaxFirstArrivalDelayMs: 120_000,
        strategy: { entryType: "MARKET" },
      }),
    ).toThrow(/Out-of-order bar availability inversion/);

    const btInverted = new BacktestEngine({
      dataFoundation: makeDf({ instrument: inst, barsByTf: { "1m": invertedBars } }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    await expect(
      btInverted.run(
        {
          instrumentId: inst.instrumentId,
          timeframe: "1m",
          startTs: 0,
          endTs: 180_000,
          availabilityMode: "strict_pit",
          strictPitMaxFirstArrivalDelayMs: 120_000,
          strategy: { entryType: "MARKET" },
        },
        { skipValidationSuite: true, signalGenerator: () => null },
      ),
    ).rejects.toThrow(StrictPitUnverifiableError);

    // Direct AgentReplayRunStepper must also catch out-of-order inversion via simAvailClockTs.
    const directStepper = new AgentReplayRunStepper({
      sessionId: "h03-inv",
      runIndex: 0,
      runSeed: 1,
      request: {
        instrumentId: inst.instrumentId,
        timeframe: "1m",
        startTs: 0,
        endTs: 180_000,
        availabilityMode: "strict_pit",
        strictPitMaxFirstArrivalDelayMs: 120_000,
        driverMode: "external_mcp",
        warmupBars: 0,
        strategy: { entryType: "MARKET" },
      },
      dataset: {
        instrument: inst,
        timeframe: "1m",
        startTs: 0,
        endTs: 180_000,
        cutoffTs: 300_000,
        bars: invertedBars,
        barRevisions: invertedBars,
        executionBars1m: invertedBars,
        executionBarRevisions1m: invertedBars,
        fundingRates: [],
        markPrices: [],
        indexPrices: [],
      },
      backtestEngine: btInverted,
      registry: new PluginRegistry({ includeClassic: false }),
    });
    try {
      // Bar 0 emits a wakeup first; holding advances into bar 1 where decisionCutoffTs drops 175_000 -> 120_250.
      const firstStep = directStepper.advanceToNextWakeup();
      expect(firstStep.done).toBe(false);
      directStepper.applyDecision({ action: "HOLD", rationale: "wait" });
      expect(() => directStepper.advanceToNextWakeup()).toThrow(
        /Out-of-order bar availability inversion/,
      );
    } finally {
      directStepper.dispose();
    }

    // 1m execution sub-bar inversion inside a 5m primary bar is also rejected.
    const primary5m = [
      makeBar("5m", 0, "100", "101", "99", "100", {
        tsAvailable: 300_250,
        sourceTsAvailable: 300_250,
      }),
      makeBar("5m", 300_000, "100", "101", "99", "100", {
        tsAvailable: 600_250,
        sourceTsAvailable: 600_250,
      }),
    ];
    const inverted1mSubBars = Array.from({ length: 10 }, (_, idx) => {
      const ts = idx * 60_000;
      const closeTs = ts + 60_000;
      const avail = idx === 0 ? 175_000 : idx === 1 ? 120_250 : closeTs + 250;
      return makeBar("1m", ts, "100", "101", "99", "100", {
        tsAvailable: avail,
        sourceTsAvailable: avail,
      });
    });
    expect(() =>
      assertStrictPitCoverage(
        primary5m,
        primary5m,
        {
          instrumentId: inst.instrumentId,
          timeframe: "5m",
          startTs: 0,
          endTs: 600_000,
          availabilityMode: "strict_pit",
          strictPitMaxFirstArrivalDelayMs: 120_000,
          strategy: { entryType: "MARKET" },
        },
        {
          rawExecutionBars1m: inverted1mSubBars,
          rawExecutionBarRevisions1m: inverted1mSubBars,
        },
      ),
    ).toThrow(/Out-of-order bar availability inversion in 1m execution sub-bars/);

    // In-order >1-period latency: grace=120_000, bar 0 arrives 125_000, bar 1 arrives 126_000, bar 2 arrives 180_250.
    const delayedInOrder = [
      makeBar("1m", 0, "100", "101", "99", "100", {
        tsAvailable: 125_000,
        sourceTsAvailable: 125_000,
      }),
      makeBar("1m", 60_000, "100", "101", "99", "100", {
        tsAvailable: 126_000,
        sourceTsAvailable: 126_000,
      }),
      makeBar("1m", 120_000, "100", "101", "99", "100", {
        tsAvailable: 180_250,
        sourceTsAvailable: 180_250,
      }),
      makeBar("1m", 180_000, "100", "101", "99", "100", {
        tsAvailable: 240_250,
        sourceTsAvailable: 240_250,
      }),
    ];
    const btInOrder = new BacktestEngine({
      dataFoundation: makeDf({ instrument: inst, barsByTf: { "1m": delayedInOrder } }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    const btReport = await btInOrder.run(
      {
        instrumentId: inst.instrumentId,
        timeframe: "1m",
        startTs: 0,
        endTs: 240_000,
        availabilityMode: "strict_pit",
        strictPitMaxFirstArrivalDelayMs: 120_000,
        orderLatencyMs: 0,
        strategy: {
          entryType: "MARKET",
          sizingMode: "fixed_qty",
          fixedQty: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("5"),
        },
      },
      {
        skipValidationSuite: true,
        signalGenerator: ({ barIndex }) => (barIndex === 0 ? { direction: "long" } : null),
      },
    );
    expect(btReport.trades).toHaveLength(1);
    expect(btReport.trades[0]!.entryTs).toBeGreaterThanOrEqual(125_000);

    const arStepper = new AgentReplayRunStepper({
      sessionId: "h03-ok",
      runIndex: 0,
      runSeed: 1,
      request: {
        instrumentId: inst.instrumentId,
        timeframe: "1m",
        startTs: 0,
        endTs: 240_000,
        availabilityMode: "strict_pit",
        strictPitMaxFirstArrivalDelayMs: 120_000,
        orderLatencyMs: 0,
        thinkingLatencyMs: 0,
        driverMode: "external_mcp",
        warmupBars: 0,
        decisionStrideBars: 1,
        strategy: {
          entryType: "MARKET",
          sizingMode: "fixed_qty",
          fixedQty: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("5"),
        },
      },
      dataset: normalizeHistoricalBackfillDataset(
        {
          instrument: inst,
          timeframe: "1m",
          startTs: 0,
          endTs: 240_000,
          cutoffTs: 360_000,
          bars: delayedInOrder,
          barRevisions: delayedInOrder,
          executionBars1m: delayedInOrder,
          executionBarRevisions1m: delayedInOrder,
          fundingRates: [],
          markPrices: [],
          indexPrices: [],
        },
        {
          instrumentId: inst.instrumentId,
          timeframe: "1m",
          startTs: 0,
          endTs: 240_000,
          availabilityMode: "strict_pit",
          strictPitMaxFirstArrivalDelayMs: 120_000,
          strategy: { entryType: "MARKET" },
        },
      ),
      backtestEngine: btInOrder,
      registry: new PluginRegistry({ includeClassic: false }),
    });
    try {
      let step = arStepper.advanceToNextWakeup();
      expect(step.done).toBe(false);
      if (!step.done) {
        arStepper.applyDecision(
          { action: "OPEN_PLAN", direction: "long", entryType: "MARKET", rationale: "test" },
          { realPrices: { stopLossPrice: assertDecimalStr("95") } },
        );
      }
      while (!step.done) {
        step = arStepper.advanceToNextWakeup();
        if (!step.done) {
          arStepper.applyDecision({ action: "HOLD", rationale: "wait" });
        }
      }
      expect(step.result.report.trades).toHaveLength(1);
      expect(step.result.report.trades[0]!.entryTs).toBeGreaterThanOrEqual(125_000);
    } finally {
      arStepper.dispose();
    }
  });

  it("H04: locks boundary funding mark price from the funding boundary snapshot instead of later settlement cutoff", () => {
    const inst = makeInstrument();
    const fundingRates: DerivativeRecord[] = [
      {
        instrumentId: inst.instrumentId,
        kind: "funding_rate",
        granularity: "settlement",
        tsEvent: 60_000,
        tsAvailable: 64_000,
        value: assertDecimalStr("0.01"),
      },
    ];
    const markPrices: DerivativeRecord[] = [
      {
        instrumentId: inst.instrumentId,
        kind: "mark_price",
        tsEvent: 55_000,
        tsAvailable: 55_500,
        value: assertDecimalStr("100"),
      },
      {
        instrumentId: inst.instrumentId,
        kind: "mark_price",
        tsEvent: 59_000,
        tsAvailable: 62_000,
        value: assertDecimalStr("150"),
      },
    ];

    const ledger = new TwoPhaseLedger({ dbPath: ":memory:" });
    try {
      const subAccount = createDefaultSubAccountConfig("bt-h04-r2", 0, {
        mode: "backtest",
        venue: "binance",
        quoteAsset: "USDT",
        initialBalance: assertDecimalStr("10000"),
      });
      ledger.ensureSubAccount(subAccount);
      const round = {
        roundId: "r-h04-r2",
        subAccountId: subAccount.subAccountId,
        instrumentId: inst.instrumentId,
        direction: "long" as const,
        status: "ACTIVE_PROTECTED" as const,
        mode: "backtest" as const,
        marginMode: "isolated" as const,
        leverage: 10,
        plannedEntryPrice: assertDecimalStr("100"),
        entryAvgPrice: assertDecimalStr("100"),
        initialStopLossPrice: assertDecimalStr("90"),
        stopLossPrice: assertDecimalStr("90"),
        takeProfitTargets: [],
        currentQty: assertDecimalStr("1"),
        peakQty: assertDecimalStr("1"),
        lastEntrySliceQty: assertDecimalStr("1"),
        addOnCount: 0,
        interventionCount: 0,
        lockedMargin: assertDecimalStr("10"),
        plannedRiskAmount: assertDecimalStr("10"),
        initialRiskAmount: assertDecimalStr("10"),
        unrealizedPnl: assertDecimalStr("0"),
        realizedPnl: assertDecimalStr("0"),
        totalFees: assertDecimalStr("0"),
        slippageCost: assertDecimalStr("0"),
        latencyDriftCost: assertDecimalStr("0"),
        netFunding: assertDecimalStr("0"),
        liquidationPenalty: assertDecimalStr("0"),
        complianceStatus: "COMPLIANT" as const,
        ledgerSeq: 1,
        openedTs: 0,
        firstFillTs: 0,
        source: "SCRIPT" as const,
      };
      ledger.saveRound(round, 0);
      const processed = new Set<number>();
      const snapshots = new Map();

      const at60100 = applyFundingSettlementWindow({
        ledger,
        subAccount,
        fundingRates,
        fundingIdx: 0,
        maxTs: 60_000,
        settleTs: 60_000,
        settleCutoffTs: 60_100,
        latestMarkPrice: assertDecimalStr("100"),
        transferIdPrefix: "btfund",
        availabilityMode: "strict_pit",
        markPrices,
        fallbackMarkPrice: assertDecimalStr("100"),
        processedFundingIndices: processed,
        boundarySnapshots: snapshots,
      });
      expect(at60100.netFundingDelta.toString()).toBe("0");
      expect(snapshots.get(60_000)?.markPrice).toBe("100");

      const at120200 = applyFundingSettlementWindow({
        ledger,
        subAccount,
        fundingRates,
        fundingIdx: at60100.nextFundingIdx,
        maxTs: 120_000,
        settleTs: 120_200,
        settleCutoffTs: 120_200,
        latestMarkPrice: assertDecimalStr("150"),
        transferIdPrefix: "btfund",
        availabilityMode: "strict_pit",
        markPrices,
        fallbackMarkPrice: assertDecimalStr("150"),
        processedFundingIndices: processed,
        boundarySnapshots: snapshots,
      });
      // 1 * 100 * 0.01 = 1 -> long pays -1 (NOT -1.5 from mark arriving at 62_000!)
      expect(at120200.netFundingDelta.toString()).toBe("-1");
    } finally {
      ledger.close();
    }
  });

  it("H06: reconstructs sub-window representative bars from revisions so out-of-window v2 revisions cannot empty or alter the window", async () => {
    const inst = makeInstrument();
    const v1Bars = [
      makeBar("1m", 0, "100", "101", "99", "100", {
        tsAvailable: 60_250,
        sourceTsAvailable: 60_250,
        revision: 1,
      }),
      makeBar("1m", 60_000, "100", "102", "99", "101", {
        tsAvailable: 120_250,
        sourceTsAvailable: 120_250,
        revision: 1,
      }),
      makeBar("1m", 120_000, "101", "103", "100", "102", {
        tsAvailable: 180_250,
        sourceTsAvailable: 180_250,
        revision: 1,
      }),
    ];
    const v2Bars = [
      makeBar("1m", 0, "100", "150", "50", "120", {
        tsAvailable: 400_000,
        sourceTsAvailable: 400_000,
        revision: 2,
      }),
      makeBar("1m", 60_000, "100", "160", "40", "130", {
        tsAvailable: 460_000,
        sourceTsAvailable: 460_000,
        revision: 2,
      }),
      makeBar("1m", 120_000, "101", "170", "30", "140", {
        tsAvailable: 520_000,
        sourceTsAvailable: 520_000,
        revision: 2,
      }),
    ];
    const reconstructed = reconstructLatestBarsFromRevisions(
      [...v1Bars, ...v2Bars],
      "strict_pit",
      180_000 + 60_000,
    );
    expect(reconstructed).toEqual(v1Bars);

    const extraBars = Array.from({ length: 6 }, (_, idx) => {
      const ts = (idx + 3) * 60_000;
      const closeTs = ts + 60_000;
      return makeBar("1m", ts, "102", "104", "101", "103", {
        tsAvailable: closeTs + 250,
        sourceTsAvailable: closeTs + 250,
        revision: 1,
      });
    });

    const btNoV2 = new BacktestEngine({
      dataFoundation: makeDf({
        instrument: inst,
        barsByTf: { "1m": [...v1Bars, ...extraBars] },
        revisionsByTf: { "1m": [...v1Bars, ...extraBars] },
      }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    const btWithV2 = new BacktestEngine({
      dataFoundation: makeDf({
        instrument: inst,
        barsByTf: { "1m": [...v2Bars, ...extraBars] },
        revisionsByTf: { "1m": [...v1Bars, ...v2Bars, ...extraBars] },
      }),
      registry: new PluginRegistry({ includeClassic: false }),
    });

    const req = {
      instrumentId: inst.instrumentId,
      timeframe: "1m" as const,
      startTs: 0,
      endTs: 540_000,
      availabilityMode: "strict_pit" as const,
      warmupBars: 0,
      orderLatencyMs: 0,
      strategy: { entryType: "MARKET" as const, sizingMode: "fixed_qty" as const, fixedQty: assertDecimalStr("1") },
    };
    const subDataset = (btWithV2 as unknown as {
      sliceDatasetWindow: (
        ds: HistoricalRangeDataset,
        s: number,
        e: number,
        m: "strict_pit",
        g: number,
      ) => HistoricalRangeDataset;
    }).sliceDatasetWindow(
      {
        instrument: inst,
        timeframe: "1m",
        startTs: 0,
        endTs: 540_000,
        cutoffTs: 600_000,
        bars: [...v2Bars, ...extraBars],
        barRevisions: [...v1Bars, ...v2Bars, ...extraBars],
        executionBars1m: [...v2Bars, ...extraBars],
        executionBarRevisions1m: [...v1Bars, ...v2Bars, ...extraBars],
        fundingRates: [],
        markPrices: [],
        indexPrices: [],
      },
      0,
      180_000,
      "strict_pit",
      60_000,
    );
    expect(subDataset.bars).toEqual(v1Bars);
    expect(subDataset.executionBars1m).toEqual(v1Bars);
    expect(subDataset.barRevisions).toEqual(v1Bars);

    const normalizedSub = normalizeHistoricalBackfillDataset(subDataset, {
      ...req,
      startTs: 0,
      endTs: 180_000,
    });
    expect(normalizedSub.bars).toEqual(v1Bars);

    const repNoV2 = await btNoV2.run(req, {
      skipValidationSuite: true,
      signalGenerator: ({ barIndex }) => (barIndex === 0 ? { direction: "long" } : null),
    });
    const repWithV2 = await btWithV2.run(req, {
      skipValidationSuite: true,
      signalGenerator: ({ barIndex }) => (barIndex === 0 ? { direction: "long" } : null),
    });
    expect(repWithV2.trades).toHaveLength(1);
    expect(repNoV2.trades).toHaveLength(1);
    // Ensure sub-window [0, 180_000] via sliceDatasetWindow matches a standalone run without v2.
    const standaloneNoV2 = await btNoV2.run(
      { ...req, endTs: 180_000 },
      {
        skipValidationSuite: true,
        signalGenerator: ({ barIndex }) => (barIndex === 0 ? { direction: "long" } : null),
      },
    );
    const slicedPreloaded = await btWithV2.loadRawHistoricalDataset({ ...req, endTs: 180_000 });
    const slicedWithV2 = await btWithV2.run(
      { ...req, endTs: 180_000 },
      {
        skipValidationSuite: true,
        preloadedRawDataset: slicedPreloaded,
        signalGenerator: ({ barIndex }) => (barIndex === 0 ? { direction: "long" } : null),
      },
    );
    expect(slicedWithV2.deterministicDigest).toBe(standaloneNoV2.deterministicDigest);
  });

  it("M08: excludes pre-entry and pre-simulation-start late mark samples from liquidation and respects armed protective stops", async () => {
    const inst = makeInstrument({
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
    });

    // collectBarMarkSamples must not duplicate late samples into `samples`, and must filter < simulationStartTs.
    const processed = new Set<number>();
    const preStart = collectBarMarkSamples({
      markPrices: [
        {
          instrumentId: inst.instrumentId,
          kind: "mark_price",
          tsEvent: 50_000,
          tsAvailable: 185_000,
          value: assertDecimalStr("70"),
        },
        {
          instrumentId: inst.instrumentId,
          kind: "mark_price",
          tsEvent: 59_000,
          tsAvailable: 185_000,
          value: assertDecimalStr("70"),
        },
      ],
      markIdx: 0,
      processedMarkIndices: processed,
      barOpenTs: 180_000,
      barCloseTs: 240_000,
      availCutoffTs: 240_250,
      simulationStartTs: 55_000,
      availabilityMode: "strict_pit",
    });
    expect(preStart.samples).toHaveLength(0);
    expect(preStart.lateCrossWindowSamples).toHaveLength(1);
    expect(preStart.lateCrossWindowSamples[0]!.effectiveTs).toBe(59_000);

    // Round 2 counterexample: mark=70 at 59_000 arrives at 185_000; long opened at 120_000 with liq ~91 -> NOT liquidated!
    const bars1m = [
      makeBar("1m", 0, "100", "101", "99", "100", { tsAvailable: 60_250, sourceTsAvailable: 60_250 }),
      makeBar("1m", 60_000, "100", "101", "99", "100", { tsAvailable: 120_250, sourceTsAvailable: 120_250 }),
      makeBar("1m", 120_000, "100", "101", "99", "100", { tsAvailable: 180_250, sourceTsAvailable: 180_250 }),
      makeBar("1m", 180_000, "100", "101", "99", "100", { tsAvailable: 240_250, sourceTsAvailable: 240_250 }),
      makeBar("1m", 240_000, "100", "101", "99", "100", { tsAvailable: 300_250, sourceTsAvailable: 300_250 }),
    ];
    const lateMark: DerivativeRecord[] = [
      {
        instrumentId: inst.instrumentId,
        kind: "mark_price",
        tsEvent: 59_000,
        tsAvailable: 185_000,
        sourceTsAvailable: 185_000,
        value: assertDecimalStr("70"),
      },
    ];
    const bt = new BacktestEngine({
      dataFoundation: makeDf({ instrument: inst, barsByTf: { "1m": bars1m }, markPrices: lateMark }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    const repNotLiq = await bt.run(
      {
        instrumentId: inst.instrumentId,
        timeframe: "1m",
        startTs: 0,
        endTs: 300_000,
        availabilityMode: "strict_pit",
        orderLatencyMs: 0,
        strategy: {
          entryType: "MARKET",
          sizingMode: "fixed_qty",
          fixedQty: assertDecimalStr("1"),
          leverage: 5,
          fixedStopLossPct: assertDecimalStr("12"), // SL=88 > liq ~81.4 (passes risk buffer check)
        },
      },
      {
        skipValidationSuite: true,
        // Signal on bar 1 (close 120_000) -> fills at bar 2 open (120_000) AFTER mark 59_000!
        signalGenerator: ({ barIndex }) => (barIndex === 1 ? { direction: "long" } : null),
      },
    );
    expect(repNotLiq.trades).toHaveLength(1);
    expect(repNotLiq.trades[0]!.exitReason).toBe("END_OF_BACKTEST");

    // Late mark at 185_000 (after bar 2 stop eligibleTs=180_000) arriving at 245_000 with stop=88 > liq ~81.4:
    // bar [180_000, 240_000] has low=99 (> 88), so stop did NOT trigger -> LIQUIDATED identically to timely mark!
    const lateMarkWithStop: DerivativeRecord[] = [
      {
        instrumentId: inst.instrumentId,
        kind: "mark_price",
        tsEvent: 185_000,
        tsAvailable: 245_000,
        sourceTsAvailable: 245_000,
        value: assertDecimalStr("70"),
      },
    ];
    const btStopped = new BacktestEngine({
      dataFoundation: makeDf({
        instrument: inst,
        barsByTf: { "1m": bars1m },
        markPrices: lateMarkWithStop,
      }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    const repNotIntercepted = await btStopped.run(
      {
        instrumentId: inst.instrumentId,
        timeframe: "1m",
        startTs: 0,
        endTs: 300_000,
        availabilityMode: "strict_pit",
        orderLatencyMs: 0,
        strategy: {
          entryType: "MARKET",
          sizingMode: "fixed_qty",
          fixedQty: assertDecimalStr("1"),
          leverage: 5,
          fixedStopLossPct: assertDecimalStr("12"), // SL=88 > liq ~81.4
        },
      },
      {
        skipValidationSuite: true,
        signalGenerator: ({ barIndex }) => (barIndex === 0 ? { direction: "long" } : null),
      },
    );
    expect(repNotIntercepted.trades).toHaveLength(1);
    expect(repNotIntercepted.trades[0]!.exitReason).toBe("LIQUIDATION");

    // When bar [180_000, 240_000] actually trades down to low=87 (<= SL=88) with open=100 (> liq ~81.4),
    // the resting stop triggers and intercepts liquidation even for the late mark at 185_000.
    const barsWithStopFill = bars1m.map((b) =>
      b.tsEvent === 180_000
        ? makeBar("1m", 180_000, "100", "101", "87", "95", {
            tsAvailable: 240_250,
            sourceTsAvailable: 240_250,
          })
        : b,
    );
    const btStopTriggered = new BacktestEngine({
      dataFoundation: makeDf({
        instrument: inst,
        barsByTf: { "1m": barsWithStopFill },
        markPrices: lateMarkWithStop,
      }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    const repProtected = await btStopTriggered.run(
      {
        instrumentId: inst.instrumentId,
        timeframe: "1m",
        startTs: 0,
        endTs: 300_000,
        availabilityMode: "strict_pit",
        orderLatencyMs: 0,
        strategy: {
          entryType: "MARKET",
          sizingMode: "fixed_qty",
          fixedQty: assertDecimalStr("1"),
          leverage: 5,
          fixedStopLossPct: assertDecimalStr("12"), // SL=88 > liq ~81.4
        },
      },
      {
        skipValidationSuite: true,
        signalGenerator: ({ barIndex }) => (barIndex === 0 ? { direction: "long" } : null),
      },
    );
    expect(repProtected.trades).toHaveLength(1);
    expect(repProtected.trades[0]!.exitReason).not.toBe("LIQUIDATION");

    // Late mark at 150_000 (alive after bar 2 open fill at 120_000, BEFORE stop eligibleTs=180_000) arriving at 245_000 -> LIQUIDATED!
    const btUnprotected = new BacktestEngine({
      dataFoundation: makeDf({
        instrument: inst,
        barsByTf: { "1m": bars1m },
        markPrices: [
          {
            instrumentId: inst.instrumentId,
            kind: "mark_price",
            tsEvent: 150_000,
            tsAvailable: 245_000,
            sourceTsAvailable: 245_000,
            value: assertDecimalStr("70"),
          },
        ],
      }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    const repUnprotected = await btUnprotected.run(
      {
        instrumentId: inst.instrumentId,
        timeframe: "1m",
        startTs: 0,
        endTs: 300_000,
        availabilityMode: "strict_pit",
        orderLatencyMs: 0,
        strategy: {
          entryType: "MARKET",
          sizingMode: "fixed_qty",
          fixedQty: assertDecimalStr("1"),
          leverage: 5,
          fixedStopLossPct: assertDecimalStr("12"),
        },
      },
      {
        skipValidationSuite: true,
        signalGenerator: ({ barIndex }) => (barIndex === 0 ? { direction: "long" } : null),
      },
    );
    expect(repUnprotected.trades).toHaveLength(1);
    expect(repUnprotected.trades[0]!.exitReason).toBe("LIQUIDATION");
  });

  it("L02: uses decisionCutoffTs (matching BacktestEngine) for consecutive-loss cooldown and risk evaluation in AgentReplayRunStepper", () => {
    const inst = makeInstrument();
    const bars1m = [
      makeBar("1m", 0, "100", "101", "99", "100", {
        tsAvailable: 60_500,
        sourceTsAvailable: 60_500,
      }),
      makeBar("1m", 60_000, "100", "101", "99", "100", {
        tsAvailable: 120_750,
        sourceTsAvailable: 120_750,
      }),
      makeBar("1m", 120_000, "100", "101", "99", "100", {
        tsAvailable: 180_250,
        sourceTsAvailable: 180_250,
      }),
    ];
    const bt = new BacktestEngine({
      dataFoundation: makeDf({ instrument: inst, barsByTf: { "1m": bars1m } }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    const stepper = new AgentReplayRunStepper({
      sessionId: "l02",
      runIndex: 0,
      runSeed: 1,
      request: {
        instrumentId: inst.instrumentId,
        timeframe: "1m",
        startTs: 0,
        endTs: 180_000,
        availabilityMode: "strict_pit",
        orderLatencyMs: 0,
        thinkingLatencyMs: 0,
        driverMode: "external_mcp",
        warmupBars: 0,
        decisionStrideBars: 1,
        strategy: {
          entryType: "MARKET",
          sizingMode: "fixed_qty",
          fixedQty: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("5"),
          maxConsecutiveLosses: 1,
          consecutiveLossCooldownBars: 1, // 60_000ms
        },
      },
      dataset: normalizeHistoricalBackfillDataset(
        {
          instrument: inst,
          timeframe: "1m",
          startTs: 0,
          endTs: 180_000,
          cutoffTs: 240_000,
          bars: bars1m,
          barRevisions: bars1m,
          executionBars1m: bars1m,
          executionBarRevisions1m: bars1m,
          fundingRates: [],
          markPrices: [],
          indexPrices: [],
        },
        {
          instrumentId: inst.instrumentId,
          timeframe: "1m",
          startTs: 0,
          endTs: 180_000,
          availabilityMode: "strict_pit",
          strategy: { entryType: "MARKET" },
        },
      ),
      backtestEngine: bt,
      registry: new PluginRegistry({ includeClassic: false }),
    });
    try {
      // Bar 0 wakeup (close=60_000, decisionCutoffTs=60_500): HOLD.
      let step = stepper.advanceToNextWakeup();
      expect(step.done).toBe(false);
      stepper.applyDecision({ action: "HOLD", rationale: "skip" });

      // Simulate a loss recorded at 60_500 so:
      // barEndTs (120_000) - 60_500 = 59_500 (< 60_000 -> DENIED if barEndTs were used)
      // decisionCutoffTs (120_750) - 60_500 = 60_250 (>= 60_000 -> UNLOCKED!)
      const internal = stepper as unknown as {
        ledger: TwoPhaseLedger;
        subAccount: { subAccountId: string };
        lastLossCloseTs: number | null;
      };
      internal.lastLossCloseTs = 60_500;
      internal.ledger.updateSubAccountRiskStats(internal.subAccount.subAccountId, {
        consecutiveLosses: 1,
        updatedTs: 60_500,
      });

      step = stepper.advanceToNextWakeup();
      expect(step.done).toBe(false);
      const trace = stepper.applyDecision(
        { action: "OPEN_PLAN", direction: "long", entryType: "MARKET", rationale: "re-enter" },
        { realPrices: { stopLossPrice: assertDecimalStr("95") } },
      );
      expect(trace.riskVerdictStatus === "ALLOW" || trace.riskVerdictStatus === "RESIZE").toBe(true);
    } finally {
      stepper.dispose();
    }
  });

  it("M17: rejects non-SYNTHETIC or mixed instruments in createInMemorySyntheticDataFoundation", () => {
    const synthInst = createSyntheticInstrument("SYNTHETIC:X-USDT-PERP", 2);
    const realInst = makeInstrument({ instrumentId: "REAL:Y-USDT-PERP" });
    const synthBar = makeBar("1m", 0, "100", "101", "99", "100", {
      instrumentId: synthInst.instrumentId,
    });
    const realBar = makeBar("1m", 60_000, "100", "101", "99", "100", {
      instrumentId: "REAL:Y-USDT-PERP",
    });
    const otherSynthBar = makeBar("5m", 0, "100", "101", "99", "100", {
      instrumentId: "SYNTHETIC:OTHER-USDT-PERP",
    });

    expect(() =>
      createInMemorySyntheticDataFoundation({
        instrument: realInst,
        bars: [realBar],
      }),
    ).toThrow(RangeError);

    expect(() =>
      createInMemorySyntheticDataFoundation({
        instrument: synthInst,
        bars: [synthBar, realBar],
      }),
    ).toThrow(RangeError);

    expect(() =>
      createInMemorySyntheticDataFoundation({
        instrument: synthInst,
        bars: [synthBar],
        extraTimeframeBars: { "5m": [otherSynthBar] },
      }),
    ).toThrow(RangeError);

    expect(() =>
      createInMemorySyntheticDataFoundation({
        instrument: synthInst,
        bars: [synthBar],
      }),
    ).not.toThrow();
  });

  it("N02: validates provenance and metadata on preloadedRawDataset and always runs normalizeHistoricalBackfillDataset", async () => {
    const inst = makeInstrument();
    const bars1m = [
      makeBar("1m", 0, "100", "101", "99", "100", {
        tsAvailable: 60_250,
        sourceTsAvailable: 60_250,
      }),
      makeBar("1m", 60_000, "100", "101", "99", "100", {
        tsAvailable: 120_250,
        sourceTsAvailable: 120_250,
      }),
      makeBar("1m", 120_000, "100", "101", "99", "100", {
        tsAvailable: 180_250,
        sourceTsAvailable: 180_250,
      }),
    ];
    const bt = new BacktestEngine({
      dataFoundation: makeDf({ instrument: inst, barsByTf: { "1m": bars1m } }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    const req = {
      instrumentId: inst.instrumentId,
      timeframe: "1m" as const,
      startTs: 0,
      endTs: 180_000,
      availabilityMode: "strict_pit" as const,
      strategy: { entryType: "MARKET" as const },
    };

    const eventClockRaw: PreloadedRawHistoricalDataset = await bt.loadRawHistoricalDataset({
      ...req,
      availabilityMode: "event_clock",
    });
    await expect(
      bt.run(req, {
        skipValidationSuite: true,
        preloadedRawDataset: eventClockRaw,
        signalGenerator: () => null,
      }),
    ).rejects.toThrow(StrictPitUnverifiableError);

    const strictRaw = await bt.loadRawHistoricalDataset(req);
    await expect(
      bt.run(
        { ...req, availabilityMode: "event_clock" },
        {
          skipValidationSuite: true,
          preloadedRawDataset: strictRaw,
          signalGenerator: () => null,
        },
      ),
    ).rejects.toThrow(RangeError);

    await expect(
      bt.run(
        { ...req, endTs: 240_000 },
        {
          skipValidationSuite: true,
          preloadedRawDataset: strictRaw,
          signalGenerator: () => null,
        },
      ),
    ).rejects.toThrow(StrictPitUnverifiableError);

    // Empty / unsealed raw dataset must NOT bypass sealing or assertStrictPitCoverage in strict_pit.
    const emptyRaw = {
      dataset: {
        ...strictRaw.dataset,
        bars: [],
        barRevisions: [],
        executionBars1m: [],
        executionBarRevisions1m: [],
      },
      loadedWithSourceTsAvailable: true,
      loadedCutoffTs: strictRaw.loadedCutoffTs,
    } as unknown as PreloadedRawHistoricalDataset;
    await expect(
      bt.run(req, {
        skipValidationSuite: true,
        preloadedRawDataset: emptyRaw,
        signalGenerator: () => null,
      }),
    ).rejects.toThrow(StrictPitUnverifiableError);

    const okReport = await bt.run(req, {
      skipValidationSuite: true,
      preloadedRawDataset: strictRaw,
      signalGenerator: () => null,
    });
    expect(okReport.availabilityMode).toBe("strict_pit");
    expect(dec(okReport.finalEquity).eq(dec(okReport.initialCapital))).toBe(true);
  });
});
