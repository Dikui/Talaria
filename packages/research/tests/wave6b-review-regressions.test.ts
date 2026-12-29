import { describe, expect, it } from "vitest";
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
  dec,
} from "@talaria/core";
import { barCloseTs } from "@talaria/data-foundation";
import {
  AgentReplayRunStepper,
  BacktestEngine,
  StrictPitUnverifiableError,
  type PreloadedRawHistoricalDataset,
} from "../src/index.js";
import {
  applyFundingSettlementWindow,
  findSettledExecBarAtTs,
  getRoundStateAtTs,
  isLiquidationSampleInterceptedByStop,
  normalizeHistoricalBackfillDataset,
  recordRoundStateSnapshot,
  recordSettledExecBar,
  type ProtectiveStopInterval,
  type RoundStateSnapshot,
  type SettledExecBarSnapshot,
} from "../src/backtest/backtest-engine.js";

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
  readonly indexPrices?: readonly DerivativeRecord[];
}): DataFoundationPort {
  const {
    instrument,
    barsByTf,
    revisionsByTf,
    fundingRates = [],
    markPrices = [],
    indexPrices = [],
  } = params;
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
      const bars = src
        .filter((b) => b.isClosed && b.tsAvailable <= opts.cutoffTs)
        .filter((b) => opts.maxEventTs === undefined || b.tsEvent <= opts.maxEventTs)
        .sort((a, b) => a.tsEvent - b.tsEvent);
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
        indexPrices: indexPrices.filter((d) => d.tsEvent <= opts.endTs),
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

function makeOpenLongRound(
  inst: Instrument,
  subAccountId: string,
  roundId: string,
  overrides: Partial<{ qty: string; entryAvgPrice: string; lockedMargin: string; openedTs: number }> = {},
) {
  return {
    roundId,
    subAccountId,
    instrumentId: inst.instrumentId,
    direction: "long" as const,
    status: "ACTIVE_PROTECTED" as const,
    mode: "backtest" as const,
    marginMode: "isolated" as const,
    leverage: 10,
    plannedEntryPrice: assertDecimalStr(overrides.entryAvgPrice ?? "100"),
    entryAvgPrice: assertDecimalStr(overrides.entryAvgPrice ?? "100"),
    initialStopLossPrice: assertDecimalStr("90"),
    stopLossPrice: assertDecimalStr("90"),
    takeProfitTargets: [],
    currentQty: assertDecimalStr(overrides.qty ?? "1"),
    peakQty: assertDecimalStr(overrides.qty ?? "1"),
    lastEntrySliceQty: assertDecimalStr(overrides.qty ?? "1"),
    addOnCount: 0,
    interventionCount: 0,
    lockedMargin: assertDecimalStr(overrides.lockedMargin ?? "10"),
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
    openedTs: overrides.openedTs ?? 0,
    firstFillTs: overrides.openedTs ?? 0,
    source: "SCRIPT" as const,
  };
}

describe("Wave 6B review regressions", () => {
  it("H04: prices funding strictly at min(fr.tsEvent, settleCutoffTs) across all 3 Round 3 table cases", () => {
    const inst = makeInstrument();
    const markPrices: DerivativeRecord[] = [
      {
        instrumentId: inst.instrumentId,
        kind: "mark_price",
        tsEvent: 55_000,
        tsAvailable: 55_500,
        sourceTsAvailable: 55_500,
        value: assertDecimalStr("100"),
      },
      {
        instrumentId: inst.instrumentId,
        kind: "mark_price",
        tsEvent: 59_000,
        tsAvailable: 62_000,
        sourceTsAvailable: 62_000,
        value: assertDecimalStr("150"),
      },
    ];

    const cases = [
      { name: "first=60100, frAvail=64000", firstCutoffTs: 60_100, frAvailTs: 64_000, expectDelayed: true },
      { name: "first=63000, frAvail=62999", firstCutoffTs: 63_000, frAvailTs: 62_999, expectDelayed: false },
      { name: "first=63000, frAvail=64000", firstCutoffTs: 63_000, frAvailTs: 64_000, expectDelayed: true },
    ];

    for (const c of cases) {
      const ledger = new TwoPhaseLedger({ dbPath: ":memory:" });
      try {
        const subAccount = createDefaultSubAccountConfig(`h04-${c.name}`, 0, {
          mode: "backtest",
          venue: inst.venue,
          quoteAsset: inst.quoteAsset,
          initialBalance: assertDecimalStr("10000"),
        });
        ledger.ensureSubAccount(subAccount);
        ledger.saveRound(makeOpenLongRound(inst, subAccount.subAccountId, `r-${c.name}`), 0);

        const fundingRates: DerivativeRecord[] = [
          {
            instrumentId: inst.instrumentId,
            kind: "funding_rate",
            tsEvent: 60_000,
            tsAvailable: c.frAvailTs,
            sourceTsAvailable: c.frAvailTs,
            value: assertDecimalStr("0.01"),
          },
        ];
        const processed = new Set<number>();
        const snapshots = new Map();

        const first = applyFundingSettlementWindow({
          ledger,
          subAccount,
          fundingRates,
          fundingIdx: 0,
          maxTs: 60_000,
          settleTs: 60_000,
          settleCutoffTs: c.firstCutoffTs,
          latestMarkPrice: assertDecimalStr("150"),
          transferIdPrefix: "btfund",
          availabilityMode: "strict_pit",
          markPrices,
          fallbackMarkPrice: assertDecimalStr("150"),
          processedFundingIndices: processed,
          boundarySnapshots: snapshots,
        });

        if (c.expectDelayed) {
          expect(first.netFundingDelta.toString(), c.name).toBe("0");
          expect(snapshots.get(60_000)?.markPrice, c.name).toBe("100");
          const second = applyFundingSettlementWindow({
            ledger,
            subAccount,
            fundingRates,
            fundingIdx: first.nextFundingIdx,
            maxTs: 64_000,
            settleTs: 64_000,
            settleCutoffTs: 64_000,
            latestMarkPrice: assertDecimalStr("150"),
            transferIdPrefix: "btfund",
            availabilityMode: "strict_pit",
            markPrices,
            fallbackMarkPrice: assertDecimalStr("150"),
            processedFundingIndices: processed,
            boundarySnapshots: snapshots,
          });
          expect(second.netFundingDelta.toString(), c.name).toBe("-1");
        } else {
          expect(first.netFundingDelta.toString(), c.name).toBe("-1");
        }
      } finally {
        ledger.close();
      }
    }
  });

  it("H04: BacktestEngine and AgentReplayRunStepper produce identical -1 funding regardless of fr.tsAvailable=62999 vs 64000", async () => {
    const inst = makeInstrument();
    const bars4 = [
      makeBar("1m", 0, "100", "101", "99", "100", { tsAvailable: 60_000, sourceTsAvailable: 60_000 }),
      makeBar("1m", 60_000, "100", "101", "99", "100", { tsAvailable: 120_000, sourceTsAvailable: 120_000 }),
      makeBar("1m", 120_000, "100", "101", "99", "100", { tsAvailable: 183_000, sourceTsAvailable: 183_000 }),
      makeBar("1m", 180_000, "100", "101", "99", "100", { tsAvailable: 245_000, sourceTsAvailable: 245_000 }),
    ];
    const marks4: DerivativeRecord[] = [
      {
        instrumentId: inst.instrumentId,
        kind: "mark_price",
        tsEvent: 175_000,
        tsAvailable: 175_500,
        sourceTsAvailable: 175_500,
        value: assertDecimalStr("100"),
      },
      {
        instrumentId: inst.instrumentId,
        kind: "mark_price",
        tsEvent: 179_000,
        tsAvailable: 182_000,
        sourceTsAvailable: 182_000,
        value: assertDecimalStr("150"),
      },
    ];

    for (const frAvail of [62_999, 64_000]) {
      const fund4: DerivativeRecord[] = [
        {
          instrumentId: inst.instrumentId,
          kind: "funding_rate",
          tsEvent: 180_000,
          tsAvailable: frAvail + 120_000,
          sourceTsAvailable: frAvail + 120_000,
          value: assertDecimalStr("0.01"),
        },
      ];
      const bt4 = new BacktestEngine({
        dataFoundation: makeDf({ instrument: inst, barsByTf: { "1m": bars4 }, fundingRates: fund4, markPrices: marks4 }),
        registry: new PluginRegistry({ includeClassic: false }),
      });
      const req4 = {
        instrumentId: inst.instrumentId,
        timeframe: "1m" as const,
        startTs: 0,
        endTs: 240_000,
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
      const btRep = await bt4.run(req4, {
        skipValidationSuite: true,
        signalGenerator: ({ barIndex }) => (barIndex === 0 ? { direction: "long" } : null),
      });
      expect(btRep.trades, `bt frAvail=${frAvail}`).toHaveLength(1);
      expect(btRep.trades[0]!.netFunding, `bt frAvail=${frAvail}`).toBe("-1");

      const raw = await bt4.loadRawHistoricalDataset(req4);
      const stepper = new AgentReplayRunStepper({
        sessionId: `h04-${frAvail}`,
        runIndex: 0,
        runSeed: 1,
        request: {
          ...req4,
          thinkingLatencyMs: 0,
          driverMode: "external_mcp",
          decisionStrideBars: 1,
        },
        dataset: normalizeHistoricalBackfillDataset(raw.dataset, req4),
        backtestEngine: bt4,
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
        expect(step.result.report.trades, `ar frAvail=${frAvail}`).toHaveLength(1);
        expect(step.result.report.trades[0]!.netFunding, `ar frAvail=${frAvail}`).toBe("-1");
      } finally {
        stepper.dispose();
      }
    }
  });

  it("M08: matches timely vs late liquidation identically in BacktestEngine and AgentReplayRunStepper (Round 3 counterexample)", async () => {
    const inst = makeInstrument();
    const bars1m = [
      makeBar("1m", 0, "100", "101", "99", "100", { tsAvailable: 60_250, sourceTsAvailable: 60_250 }),
      makeBar("1m", 60_000, "100", "101", "99", "100", { tsAvailable: 120_250, sourceTsAvailable: 120_250 }),
      makeBar("1m", 120_000, "100", "101", "99", "100", { tsAvailable: 180_250, sourceTsAvailable: 180_250 }),
      makeBar("1m", 180_000, "100", "101", "99", "100", { tsAvailable: 240_250, sourceTsAvailable: 240_250 }),
      makeBar("1m", 240_000, "100", "101", "99", "100", { tsAvailable: 300_250, sourceTsAvailable: 300_250 }),
    ];

    // Direct predicate checks: open=100, low=99 vs stop=88 > liq=81.4 -> false regardless of timing.
    const barUnstruck: SettledExecBarSnapshot = {
      tsEvent: 180_000,
      closeTs: 240_000,
      open: assertDecimalStr("100"),
      high: assertDecimalStr("101"),
      low: assertDecimalStr("99"),
    };
    const barStruck: SettledExecBarSnapshot = {
      tsEvent: 180_000,
      closeTs: 240_000,
      open: assertDecimalStr("100"),
      high: assertDecimalStr("101"),
      low: assertDecimalStr("87"),
    };
    const barGapped: SettledExecBarSnapshot = {
      tsEvent: 180_000,
      closeTs: 240_000,
      open: assertDecimalStr("80"),
      high: assertDecimalStr("80"),
      low: assertDecimalStr("70"),
    };
    const stopIntervals: ProtectiveStopInterval[] = [
      { orderId: "sl-1", stopPrice: assertDecimalStr("88"), eligibleTs: 180_000, endTs: 240_000 },
    ];
    const sample185 = { value: assertDecimalStr("70"), effectiveTs: 185_000, isKline: false };

    expect(
      isLiquidationSampleInterceptedByStop({
        roundDirection: "long",
        liquidationPrice: assertDecimalStr("81.4"),
        sample: sample185,
        barAtSample: barUnstruck,
        stopIntervals,
      }),
    ).toBe(false);
    expect(
      isLiquidationSampleInterceptedByStop({
        roundDirection: "long",
        liquidationPrice: assertDecimalStr("81.4"),
        sample: sample185,
        barAtSample: barStruck,
        stopIntervals,
      }),
    ).toBe(true);
    expect(
      isLiquidationSampleInterceptedByStop({
        roundDirection: "long",
        liquidationPrice: assertDecimalStr("81.4"),
        sample: sample185,
        barAtSample: barGapped,
        stopIntervals,
      }),
    ).toBe(false);
    // eligibleTs boundary: 150_000 < 180_000 -> NOT intercepted; endTs boundary: 240_000 >= 240_000 -> NOT intercepted.
    expect(
      isLiquidationSampleInterceptedByStop({
        roundDirection: "long",
        liquidationPrice: assertDecimalStr("81.4"),
        sample: { value: assertDecimalStr("70"), effectiveTs: 150_000, isKline: false },
        barAtSample: barStruck,
        stopIntervals,
      }),
    ).toBe(false);
    expect(
      isLiquidationSampleInterceptedByStop({
        roundDirection: "long",
        liquidationPrice: assertDecimalStr("81.4"),
        sample: { value: assertDecimalStr("70"), effectiveTs: 240_000, isKline: false },
        barAtSample: barStruck,
        stopIntervals,
      }),
    ).toBe(false);
    // Short symmetry check
    const shortStops: ProtectiveStopInterval[] = [
      { orderId: "sl-s", stopPrice: assertDecimalStr("112"), eligibleTs: 180_000, endTs: Infinity },
    ];
    expect(
      isLiquidationSampleInterceptedByStop({
        roundDirection: "short",
        liquidationPrice: assertDecimalStr("118.6"),
        sample: { value: assertDecimalStr("130"), effectiveTs: 185_000, isKline: false },
        barAtSample: { tsEvent: 180_000, closeTs: 240_000, open: assertDecimalStr("100"), high: assertDecimalStr("101"), low: assertDecimalStr("99") },
        stopIntervals: shortStops,
      }),
    ).toBe(false);
    expect(
      isLiquidationSampleInterceptedByStop({
        roundDirection: "short",
        liquidationPrice: assertDecimalStr("118.6"),
        sample: { value: assertDecimalStr("130"), effectiveTs: 185_000, isKline: false },
        barAtSample: { tsEvent: 180_000, closeTs: 240_000, open: assertDecimalStr("100"), high: assertDecimalStr("113"), low: assertDecimalStr("99") },
        stopIntervals: shortStops,
      }),
    ).toBe(true);

    // End-to-end parity: timely (avail=185_000) vs late (avail=245_000) in BOTH engines!
    for (const availTs of [185_000, 245_000]) {
      const markPrices: DerivativeRecord[] = [
        {
          instrumentId: inst.instrumentId,
          kind: "mark_price",
          tsEvent: 185_000,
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
        endTs: 300_000,
        availabilityMode: "strict_pit" as const,
        orderLatencyMs: 0,
        warmupBars: 0,
        strategy: {
          entryType: "MARKET" as const,
          sizingMode: "fixed_qty" as const,
          fixedQty: assertDecimalStr("1"),
          leverage: 5,
          fixedStopLossPct: assertDecimalStr("12"), // SL=88 > liq ~81.4
        },
      };
      const btRep = await bt.run(req, {
        skipValidationSuite: true,
        signalGenerator: ({ barIndex }) => (barIndex === 0 ? { direction: "long" } : null),
      });
      expect(btRep.trades, `bt avail=${availTs}`).toHaveLength(1);
      expect(btRep.trades[0]!.exitReason, `bt avail=${availTs}`).toBe("LIQUIDATION");

      const raw = await bt.loadRawHistoricalDataset(req);
      const stepper = new AgentReplayRunStepper({
        sessionId: `m08-${availTs}`,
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
          { realPrices: { stopLossPrice: assertDecimalStr("88") } },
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

  it("M08: evaluates late mark samples using historical state timeline (add-on / partial close)", () => {
    const inst = makeInstrument();
    const bars: SettledExecBarSnapshot[] = [];
    recordSettledExecBar(bars, {
      tsEvent: 120_000,
      closeTs: 180_000,
      open: assertDecimalStr("100"),
      high: assertDecimalStr("101"),
      low: assertDecimalStr("99"),
    });
    recordSettledExecBar(bars, {
      tsEvent: 180_000,
      closeTs: 240_000,
      open: assertDecimalStr("100"),
      high: assertDecimalStr("101"),
      low: assertDecimalStr("99"),
    });
    expect(findSettledExecBarAtTs(bars, 185_000)?.tsEvent).toBe(180_000);
    expect(findSettledExecBarAtTs(bars, 59_000)).toBeNull();

    const timelines = new Map<string, RoundStateSnapshot[]>();
    const rInitial = makeOpenLongRound(inst, "sub", "r-addon", {
      qty: "1",
      entryAvgPrice: "100",
      lockedMargin: "20",
      openedTs: 120_000,
    });
    recordRoundStateSnapshot(timelines, rInitial, 120_000);

    // Add-on at 240_000: qty 1 -> 2, entryAvgPrice 100 -> 125, lockedMargin 20 -> 50.
    const rAfterAddOn = makeOpenLongRound(inst, "sub", "r-addon", {
      qty: "2",
      entryAvgPrice: "125",
      lockedMargin: "50",
      openedTs: 120_000,
    });
    recordRoundStateSnapshot(timelines, rAfterAddOn, 240_000);

    const stateAt185 = getRoundStateAtTs(timelines, "r-addon", 185_000)!;
    expect(stateAt185.qty).toBe("1");
    expect(stateAt185.entryAvgPrice).toBe("100");
    expect(stateAt185.lockedMargin).toBe("20");
    const liqAt185 = calculateIsolatedLiquidationPrice({
      direction: "long",
      entryPrice: stateAt185.entryAvgPrice,
      qty: stateAt185.qty,
      lockedMargin: stateAt185.lockedMargin,
      brackets: inst.leverageBrackets!,
      liquidationFeeRate: inst.liquidationFeeRate!,
    });
    const liqAfterAddOn = calculateIsolatedLiquidationPrice({
      direction: "long",
      entryPrice: rAfterAddOn.entryAvgPrice,
      qty: rAfterAddOn.currentQty,
      lockedMargin: rAfterAddOn.lockedMargin,
      brackets: inst.leverageBrackets!,
      liquidationFeeRate: inst.liquidationFeeRate!,
    });
    // Mark=90 is ABOVE liqAt185 (~81.4) even though BELOW liqAfterAddOn (~101.8).
    expect(dec("90").gt(dec(liqAt185))).toBe(true);
    expect(dec("90").lte(dec(liqAfterAddOn))).toBe(true);

    const stateAt250 = getRoundStateAtTs(timelines, "r-addon", 250_000)!;
    expect(stateAt250.qty).toBe("2");
    expect(stateAt250.entryAvgPrice).toBe("125");
    expect(stateAt250.lockedMargin).toBe("50");

    // Partial close at 300_000: qty 2 -> 0.5, lockedMargin 50 -> 12.5.
    const rAfterPartial = makeOpenLongRound(inst, "sub", "r-addon", {
      qty: "0.5",
      entryAvgPrice: "125",
      lockedMargin: "12.5",
      openedTs: 120_000,
    });
    recordRoundStateSnapshot(timelines, rAfterPartial, 300_000);
    expect(getRoundStateAtTs(timelines, "r-addon", 300_000)?.qty).toBe("0.5");
    expect(getRoundStateAtTs(timelines, "r-addon", 100_000)).toBeNull();
  });

  it("N02: enforces unexported seal, row-level instrument/timeframe identity, and cutoffTs ceiling", async () => {
    const inst = makeInstrument();
    const bars1m = [
      makeBar("1m", 0, "100", "101", "99", "100", { tsAvailable: 60_250, sourceTsAvailable: 60_250 }),
      makeBar("1m", 60_000, "100", "101", "99", "100", { tsAvailable: 120_250, sourceTsAvailable: 120_250 }),
      makeBar("1m", 120_000, "100", "101", "99", "100", { tsAvailable: 180_250, sourceTsAvailable: 180_250 }),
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

    const strictRaw = await bt.loadRawHistoricalDataset(req);

    // 1. Unsealed forged external object rejected in both modes.
    const forgedUnsealed = {
      dataset: strictRaw.dataset,
      loadedWithSourceTsAvailable: true,
      loadedCutoffTs: strictRaw.loadedCutoffTs,
    } as unknown as PreloadedRawHistoricalDataset;
    await expect(
      bt.run(req, { skipValidationSuite: true, preloadedRawDataset: forgedUnsealed, signalGenerator: () => null }),
    ).rejects.toThrow(StrictPitUnverifiableError);
    await expect(
      bt.run(
        { ...req, availabilityMode: "event_clock" },
        {
          skipValidationSuite: true,
          preloadedRawDataset: {
            dataset: strictRaw.dataset,
            loadedWithSourceTsAvailable: false,
            loadedCutoffTs: strictRaw.loadedCutoffTs,
          } as unknown as PreloadedRawHistoricalDataset,
          signalGenerator: () => null,
        },
      ),
    ).rejects.toThrow(RangeError);

    // 2. Spread-cloned wrapper copying symbol property is rejected by WeakMap registry.
    const spreadClone = { ...strictRaw } as PreloadedRawHistoricalDataset;
    await expect(
      bt.run(req, { skipValidationSuite: true, preloadedRawDataset: spreadClone, signalGenerator: () => null }),
    ).rejects.toThrow(StrictPitUnverifiableError);

    // 3. Round 3 counterexample (a): rows labelled Y/1h inside X/1m wrapper rejected.
    const spoofedBars = bars1m.map((b) => ({
      ...b,
      instrumentId: "BINANCE:ETH-USDT-PERP",
      timeframe: "1h" as const,
    }));
    const spoofedDataset: HistoricalRangeDataset = {
      ...strictRaw.dataset,
      bars: spoofedBars,
      barRevisions: spoofedBars,
      executionBars1m: spoofedBars,
      executionBarRevisions1m: spoofedBars,
    };
    expect(() => normalizeHistoricalBackfillDataset(spoofedDataset, req)).toThrow(
      StrictPitUnverifiableError,
    );
    const btSpoofed = new BacktestEngine({
      dataFoundation: makeDf({
        instrument: inst,
        barsByTf: { "1m": spoofedBars },
        revisionsByTf: { "1m": spoofedBars },
      }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    await expect(btSpoofed.loadRawHistoricalDataset(req)).rejects.toThrow(StrictPitUnverifiableError);

    // Derivative row with mismatched instrumentId rejected too.
    expect(() =>
      normalizeHistoricalBackfillDataset(
        {
          ...strictRaw.dataset,
          markPrices: [
            {
              instrumentId: "BINANCE:ETH-USDT-PERP",
              kind: "mark_price",
              tsEvent: 60_000,
              tsAvailable: 60_250,
              sourceTsAvailable: 60_250,
              value: assertDecimalStr("100"),
            },
          ],
        },
        req,
      ),
    ).toThrow(StrictPitUnverifiableError);

    // 4. Round 3 counterexample (b): preloaded cutoffTs=180_250 reused with grace=120_000 (required 300_000) rejected!
    const shortGraceRaw = await bt.loadRawHistoricalDataset({
      ...req,
      strictPitMaxFirstArrivalDelayMs: 250,
    });
    expect(shortGraceRaw.loadedCutoffTs).toBe(180_250);
    await expect(
      bt.run(
        { ...req, strictPitMaxFirstArrivalDelayMs: 120_000 },
        {
          skipValidationSuite: true,
          preloadedRawDataset: shortGraceRaw,
          signalGenerator: () => null,
        },
      ),
    ).rejects.toThrow(StrictPitUnverifiableError);
    expect(() =>
      normalizeHistoricalBackfillDataset(shortGraceRaw.dataset, {
        ...req,
        strictPitMaxFirstArrivalDelayMs: 120_000,
      }),
    ).toThrow(StrictPitUnverifiableError);
  });
});
