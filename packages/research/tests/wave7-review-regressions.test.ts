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
} from "@talaria/core";
import { barCloseTs } from "@talaria/data-foundation";
import {
  AgentReplayRunStepper,
  BacktestEngine,
  StrictPitUnverifiableError,
} from "../src/index.js";
import {
  applyFundingSettlementWindow,
  collectBarMarkSamples,
  findSettledExecBarAtTs,
  isLiquidationSampleInterceptedByStop,
  normalizeHistoricalBackfillDataset,
  recordSettledExecBar,
  resolveExecBarAtMarkSample,
  resolveMarkSampleTiming,
  type FundingBoundarySnapshot,
  type ProtectiveStopInterval,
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

describe("Wave 7 Round 4 review regressions (H04, M08, N02, H13)", () => {
  it("H04: forbids future bar-close fallback for mid-bar 1m (30_000 inside [0,60_000]) and 12h (8h inside [0,12h]) funding", async () => {
    const inst = makeInstrument();

    // Direct unit check: open position at 0, fr.tsEvent=30_000 inside [0, 60_000], no prior mark or closed bar.
    for (const mode of ["strict_pit", "event_clock"] as const) {
      for (const closePx of ["100", "150"] as const) {
        const ledger = new TwoPhaseLedger({ dbPath: ":memory:" });
        try {
          const subAccount = createDefaultSubAccountConfig(`h04-${mode}-${closePx}`, 0, {
            mode: "backtest",
            venue: inst.venue,
            quoteAsset: inst.quoteAsset,
            initialBalance: assertDecimalStr("10000"),
          });
          ledger.ensureSubAccount(subAccount);
          ledger.saveRound(makeOpenLongRound(inst, subAccount.subAccountId, `r-${mode}-${closePx}`), 0);

          const fundingRates: DerivativeRecord[] = [
            {
              instrumentId: inst.instrumentId,
              kind: "funding_rate",
              tsEvent: 30_000,
              tsAvailable: 63_001,
              sourceTsAvailable: 63_001,
              value: assertDecimalStr("0.01"),
            },
          ];
          const bars: SettledExecBarSnapshot[] = [
            {
              tsEvent: 0,
              closeTs: 60_000,
              open: assertDecimalStr("100"),
              high: assertDecimalStr(closePx),
              low: assertDecimalStr("99"),
              close: assertDecimalStr(closePx),
              effAvailTs: 60_000,
            },
          ];
          const exec = () =>
            applyFundingSettlementWindow({
              ledger,
              subAccount,
              fundingRates,
              fundingIdx: 0,
              maxTs: 60_000,
              settleTs: 60_000,
              settleCutoffTs: 60_000,
              transferIdPrefix: "btfund",
              availabilityMode: mode,
              markPrices: [],
              causalClosedBars: bars,
              processedFundingIndices: new Set<number>(),
              boundarySnapshots: new Map<number, FundingBoundarySnapshot>(),
            });
          if (mode === "strict_pit") {
            expect(exec, `${mode} close=${closePx}`).toThrow(StrictPitUnverifiableError);
          } else {
            expect(exec, `${mode} close=${closePx}`).toThrow(/UNVERIFIABLE_FUNDING_MARK_PRICE/);
          }
        } finally {
          ledger.close();
        }
      }
    }

    // Zero open positions at fr.tsEvent allows markPrice: null with zero cashflow.
    {
      const ledger = new TwoPhaseLedger({ dbPath: ":memory:" });
      try {
        const subAccount = createDefaultSubAccountConfig("h04-flat", 0, {
          mode: "backtest",
          venue: inst.venue,
          quoteAsset: inst.quoteAsset,
          initialBalance: assertDecimalStr("10000"),
        });
        ledger.ensureSubAccount(subAccount);
        const fundingRates: DerivativeRecord[] = [
          {
            instrumentId: inst.instrumentId,
            kind: "funding_rate",
            tsEvent: 30_000,
            tsAvailable: 63_001,
            sourceTsAvailable: 63_001,
            value: assertDecimalStr("0.01"),
          },
        ];
        const snapshots = new Map<number, FundingBoundarySnapshot>();
        const processed = new Set<number>();
        const first = applyFundingSettlementWindow({
          ledger,
          subAccount,
          fundingRates,
          fundingIdx: 0,
          maxTs: 60_000,
          settleTs: 60_000,
          settleCutoffTs: 60_000,
          transferIdPrefix: "btfund",
          availabilityMode: "strict_pit",
          markPrices: [],
          causalClosedBars: [],
          processedFundingIndices: processed,
          boundarySnapshots: snapshots,
        });
        expect(first.netFundingDelta.toString()).toBe("0");
        expect(snapshots.get(30_000)?.markPrice).toBeNull();
        expect(snapshots.get(30_000)?.positions).toEqual([]);
        const second = applyFundingSettlementWindow({
          ledger,
          subAccount,
          fundingRates,
          fundingIdx: first.nextFundingIdx,
          maxTs: 64_000,
          settleTs: 64_000,
          settleCutoffTs: 64_000,
          transferIdPrefix: "btfund",
          availabilityMode: "strict_pit",
          markPrices: [],
          causalClosedBars: [],
          processedFundingIndices: processed,
          boundarySnapshots: snapshots,
        });
        expect(second.netFundingDelta.toString()).toBe("0");
      } finally {
        ledger.close();
      }
    }

    // E2E 12h native bars with NO 1m bars and an 8h funding settlement inside bar 1 [12h, 24h]:
    // Changing bar 1 close between 100 and 150 NEVER changes the funding charge (uses prior closed bar 0 close=100 -> -1).
    const H12 = 12 * 3_600_000;
    const H8 = 8 * 3_600_000;
    for (const bar1Close of ["100", "150"] as const) {
      const bars12h = [
        makeBar("12h", 0, "100", "101", "99", "100", { tsAvailable: H12, sourceTsAvailable: H12 }),
        makeBar("12h", H12, "100", bar1Close, "99", bar1Close, {
          tsAvailable: H12 * 2,
          sourceTsAvailable: H12 * 2,
        }),
        makeBar("12h", H12 * 2, bar1Close, bar1Close, "99", bar1Close, {
          tsAvailable: H12 * 3,
          sourceTsAvailable: H12 * 3,
        }),
      ];
      const fund12h: DerivativeRecord[] = [
        {
          instrumentId: inst.instrumentId,
          kind: "funding_rate",
          granularity: "settlement",
          tsEvent: H12 + H8,
          tsAvailable: H12 * 2 + 3_001,
          sourceTsAvailable: H12 * 2 + 3_001,
          value: assertDecimalStr("0.01"),
        },
      ];
      const bt = new BacktestEngine({
        dataFoundation: makeDf({ instrument: inst, barsByTf: { "12h": bars12h }, fundingRates: fund12h }),
        registry: new PluginRegistry({ includeClassic: false }),
      });
      const req = {
        instrumentId: inst.instrumentId,
        timeframe: "12h" as const,
        startTs: 0,
        endTs: H12 * 3,
        availabilityMode: "strict_pit" as const,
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
      const btRep = await bt.run(req, {
        skipValidationSuite: true,
        signalGenerator: ({ barIndex }) => (barIndex === 0 ? { direction: "long" } : null),
      });
      expect(btRep.trades).toHaveLength(1);
      expect(btRep.trades[0]!.netFunding, `bt 12h close=${bar1Close}`).toBe("-1");

      const raw = await bt.loadRawHistoricalDataset(req);
      const stepper = new AgentReplayRunStepper({
        sessionId: `h04-12h-${bar1Close}`,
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
        expect(step.result.report.trades).toHaveLength(1);
        expect(step.result.report.trades[0]!.netFunding, `ar 12h close=${bar1Close}`).toBe("-1");
      } finally {
        stepper.dispose();
      }
    }

    // E2E 1m mid-bar funding inside bar 1 [60_000, 120_000] with delayed bar 0 (arrives at 90_100 > 90_000) and NO mark price -> throws!
    {
      const barsDelayed1m = [
        makeBar("1m", 0, "100", "101", "99", "100", {
          tsAvailable: 90_100,
          sourceTsAvailable: 90_100,
        }),
        makeBar("1m", 60_000, "100", "150", "99", "150", {
          tsAvailable: 120_000,
          sourceTsAvailable: 120_000,
        }),
        makeBar("1m", 120_000, "150", "151", "149", "150", {
          tsAvailable: 180_000,
          sourceTsAvailable: 180_000,
        }),
      ];
      const ledger = new TwoPhaseLedger({ dbPath: ":memory:" });
      try {
        const subAccount = createDefaultSubAccountConfig("h04-12h-unverif", 0, {
          mode: "backtest",
          venue: inst.venue,
          quoteAsset: inst.quoteAsset,
          initialBalance: assertDecimalStr("10000"),
        });
        ledger.ensureSubAccount(subAccount);
        ledger.saveRound(makeOpenLongRound(inst, subAccount.subAccountId, "r-12h", { openedTs: 0 }), 0);
        const settled: SettledExecBarSnapshot[] = [
          {
            tsEvent: 0,
            closeTs: H12,
            open: assertDecimalStr("100"),
            high: assertDecimalStr("101"),
            low: assertDecimalStr("99"),
            close: assertDecimalStr("100"),
            effAvailTs: H12 + H8 + 100,
          },
          {
            tsEvent: H12,
            closeTs: H12 * 2,
            open: assertDecimalStr("100"),
            high: assertDecimalStr("150"),
            low: assertDecimalStr("99"),
            close: assertDecimalStr("150"),
            effAvailTs: H12 * 2,
          },
        ];
        expect(() =>
          applyFundingSettlementWindow({
            ledger,
            subAccount,
            fundingRates: [
              {
                instrumentId: inst.instrumentId,
                kind: "funding_rate",
                granularity: "settlement",
                tsEvent: H12 + H8,
                tsAvailable: H12 * 2 + 100,
                sourceTsAvailable: H12 * 2 + 100,
                value: assertDecimalStr("0.01"),
              },
            ],
            fundingIdx: 0,
            maxTs: H12 * 2,
            settleTs: H12 * 2,
            settleCutoffTs: H12 * 2,
            transferIdPrefix: "btfund",
            availabilityMode: "strict_pit",
            markPrices: [],
            causalClosedBars: settled,
            processedFundingIndices: new Set<number>(),
            boundarySnapshots: new Map<number, FundingBoundarySnapshot>(),
          }),
        ).toThrow(StrictPitUnverifiableError);
      } finally {
        ledger.close();
      }

      // E2E 1m mid-bar funding at 90_000 inside bar 1 [60_000, 120_000]:
      // Changing bar 1 close between 100 and 150 NEVER changes the funding charge (uses causal bar 0 close=100 -> -1).
      for (const bar1Close of ["100", "150"] as const) {
        const bars1mMid = [
          makeBar("1m", 0, "100", "101", "99", "100", {
            tsAvailable: 60_000,
            sourceTsAvailable: 60_000,
          }),
          makeBar("1m", 60_000, "100", bar1Close, "99", bar1Close, {
            tsAvailable: 120_000,
            sourceTsAvailable: 120_000,
          }),
          makeBar("1m", 120_000, bar1Close, bar1Close, "99", bar1Close, {
            tsAvailable: 180_000,
            sourceTsAvailable: 180_000,
          }),
        ];
        const btMid = new BacktestEngine({
          dataFoundation: makeDf({
            instrument: inst,
            barsByTf: { "1m": bars1mMid },
            fundingRates: [
              {
                instrumentId: inst.instrumentId,
                kind: "funding_rate",
                granularity: "settlement",
                tsEvent: 90_000,
                tsAvailable: 123_001,
                sourceTsAvailable: 123_001,
                value: assertDecimalStr("0.01"),
              },
            ],
          }),
          registry: new PluginRegistry({ includeClassic: false }),
        });
        const reqMid = {
          instrumentId: inst.instrumentId,
          timeframe: "1m" as const,
          startTs: 0,
          endTs: 180_000,
          availabilityMode: "strict_pit" as const,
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
        const btMidRep = await btMid.run(reqMid, {
          skipValidationSuite: true,
          signalGenerator: ({ barIndex }) => (barIndex === 0 ? { direction: "long" } : null),
        });
        expect(btMidRep.trades).toHaveLength(1);
        expect(btMidRep.trades[0]!.netFunding, `bt 1m mid close=${bar1Close}`).toBe("-1");

        const rawMid = await btMid.loadRawHistoricalDataset(reqMid);
        const arMid = new AgentReplayRunStepper({
          sessionId: `h04-1m-mid-${bar1Close}`,
          runIndex: 0,
          runSeed: 1,
          request: {
            ...reqMid,
            thinkingLatencyMs: 0,
            driverMode: "external_mcp",
            decisionStrideBars: 1,
          },
          dataset: normalizeHistoricalBackfillDataset(rawMid.dataset, reqMid),
          backtestEngine: btMid,
          registry: new PluginRegistry({ includeClassic: false }),
        });
        try {
          let step = arMid.advanceToNextWakeup();
          expect(step.done).toBe(false);
          arMid.applyDecision(
            { action: "OPEN_PLAN", direction: "long", entryType: "MARKET", rationale: "enter" },
            { realPrices: { stopLossPrice: assertDecimalStr("90") } },
          );
          while (!step.done) {
            step = arMid.advanceToNextWakeup();
            if (!step.done) {
              arMid.applyDecision({ action: "HOLD", rationale: "hold" });
            }
          }
          expect(step.result.report.trades).toHaveLength(1);
          expect(step.result.report.trades[0]!.netFunding, `ar 1m mid close=${bar1Close}`).toBe("-1");
        } finally {
          arMid.dispose();
        }
      }
    }
  });

  it("M08: owns (barOpenTs, barCloseTs] consistently across arrivals at 240_001, 240_251, 300_251, simulationStartTs open-only, and 1M monthly boundary", async () => {
    const inst = makeInstrument();
    const bar1: SettledExecBarSnapshot = {
      tsEvent: 180_000,
      closeTs: 240_000,
      open: assertDecimalStr("100"),
      high: assertDecimalStr("101"),
      low: assertDecimalStr("99"),
    };
    const bar2: SettledExecBarSnapshot = {
      tsEvent: 240_000,
      closeTs: 300_000,
      open: assertDecimalStr("100"),
      high: assertDecimalStr("101"),
      low: assertDecimalStr("85"),
    };
    const bar3: SettledExecBarSnapshot = {
      tsEvent: 300_000,
      closeTs: 360_000,
      open: assertDecimalStr("100"),
      high: assertDecimalStr("101"),
      low: assertDecimalStr("99"),
    };
    const settled: SettledExecBarSnapshot[] = [];
    recordSettledExecBar(settled, bar1);
    recordSettledExecBar(settled, bar2);
    recordSettledExecBar(settled, bar3);

    const stopIntervals: ProtectiveStopInterval[] = [
      { orderId: "sl-1", stopPrice: assertDecimalStr("88"), eligibleTs: 180_000, endTs: Infinity },
    ];
    const liqPx = calculateIsolatedLiquidationPrice({
      direction: "long",
      entryPrice: assertDecimalStr("100"),
      qty: assertDecimalStr("1"),
      lockedMargin: assertDecimalStr("20"),
      brackets: inst.leverageBrackets!,
      liquidationFeeRate: inst.liquidationFeeRate!,
    });

    // Exact Round 4 counterexample: sample.effectiveTs = 240_000 arriving at 240_001, 240_251, 300_251
    for (const arrival of [
      { availTs: 240_001, bar: bar1, cutoff: 240_250, expectLate: false },
      { availTs: 240_251, bar: bar2, cutoff: 300_250, expectLate: true },
      { availTs: 300_251, bar: bar3, cutoff: 360_250, expectLate: true },
    ]) {
      const collected = collectBarMarkSamples({
        markPrices: [
          {
            instrumentId: inst.instrumentId,
            kind: "mark_price",
            tsEvent: 240_000,
            tsAvailable: arrival.availTs,
            sourceTsAvailable: arrival.availTs,
            value: assertDecimalStr("70"),
          },
        ],
        markIdx: 0,
        processedMarkIndices: new Set<number>(),
        barOpenTs: arrival.bar.tsEvent,
        barCloseTs: arrival.bar.closeTs,
        availCutoffTs: arrival.cutoff,
        simulationStartTs: 0,
        availabilityMode: "strict_pit",
      });
      if (arrival.expectLate) {
        expect(collected.samples, `avail=${arrival.availTs}`).toHaveLength(0);
        expect(collected.lateCrossWindowSamples, `avail=${arrival.availTs}`).toHaveLength(1);
      } else {
        expect(collected.samples, `avail=${arrival.availTs}`).toHaveLength(1);
        expect(collected.lateCrossWindowSamples, `avail=${arrival.availTs}`).toHaveLength(0);
      }
      const chosenSample = arrival.expectLate
        ? collected.lateCrossWindowSamples[0]!
        : collected.samples[0]!;
      const barAtSample = resolveExecBarAtMarkSample({
        sampleEffectiveTs: chosenSample.effectiveTs,
        currentExecBar: arrival.bar,
        settledExecBars: settled,
      });
      expect(barAtSample?.tsEvent, `avail=${arrival.availTs}`).toBe(180_000);
      expect(
        isLiquidationSampleInterceptedByStop({
          roundDirection: "long",
          liquidationPrice: liqPx,
          sample: chosenSample,
          barAtSample,
          stopIntervals,
        }),
        `avail=${arrival.availTs}`,
      ).toBe(false);
    }

    // Exact simulationStartTs open-only instant snapshot (no prior bar covers (tsEvent, closeTs]):
    const firstBarOnly: SettledExecBarSnapshot[] = [bar2];
    const openOnly = findSettledExecBarAtTs(firstBarOnly, 240_000);
    expect(openOnly).toEqual({
      tsEvent: 240_000,
      closeTs: 240_000,
      open: assertDecimalStr("100"),
      high: assertDecimalStr("100"),
      low: assertDecimalStr("100"),
    });
    expect(
      isLiquidationSampleInterceptedByStop({
        roundDirection: "long",
        liquidationPrice: liqPx,
        sample: { value: assertDecimalStr("70"), effectiveTs: 240_000, isKline: false },
        barAtSample: openOnly,
        stopIntervals,
      }),
    ).toBe(false);

    // collectBarMarkSamples treats exact simulationStartTs === barOpenTs as in-window sample.
    const atSimStart = collectBarMarkSamples({
      markPrices: [
        {
          instrumentId: inst.instrumentId,
          kind: "mark_price",
          tsEvent: 240_000,
          tsAvailable: 240_000,
          sourceTsAvailable: 240_000,
          value: assertDecimalStr("70"),
        },
      ],
      markIdx: 0,
      processedMarkIndices: new Set<number>(),
      barOpenTs: 240_000,
      barCloseTs: 300_000,
      availCutoffTs: 300_000,
      simulationStartTs: 240_000,
      availabilityMode: "strict_pit",
    });
    expect(atSimStart.samples).toHaveLength(1);
    expect(atSimStart.lateCrossWindowSamples).toHaveLength(0);

    // 1M calendar month boundary: Jan 2024 (31 days) vs Feb 2024 (29 days).
    const janOpen = Date.UTC(2024, 0, 1);
    const febOpen = Date.UTC(2024, 1, 1);
    const marOpen = Date.UTC(2024, 2, 1);
    const janSnap: SettledExecBarSnapshot = {
      tsEvent: janOpen,
      closeTs: barCloseTs(janOpen, "1M"),
      open: assertDecimalStr("100"),
      high: assertDecimalStr("101"),
      low: assertDecimalStr("99"),
    };
    const febSnap: SettledExecBarSnapshot = {
      tsEvent: febOpen,
      closeTs: barCloseTs(febOpen, "1M"),
      open: assertDecimalStr("100"),
      high: assertDecimalStr("101"),
      low: assertDecimalStr("85"),
    };
    expect(janSnap.closeTs).toBe(febOpen);
    expect(febSnap.closeTs).toBe(marOpen);
    const janMarkKline: DerivativeRecord = {
      instrumentId: inst.instrumentId,
      kind: "mark_price",
      granularity: "1M",
      tsEvent: janOpen,
      tsAvailable: febOpen + 1_000,
      sourceTsAvailable: febOpen + 1_000,
      value: assertDecimalStr("70"),
    };
    const timing = resolveMarkSampleTiming(janMarkKline);
    expect(timing.effectiveTs).toBe(febOpen);
    expect(findSettledExecBarAtTs([janSnap, febSnap], timing.effectiveTs)?.tsEvent).toBe(janOpen);
    const febCollected = collectBarMarkSamples({
      markPrices: [janMarkKline],
      markIdx: 0,
      processedMarkIndices: new Set<number>(),
      barOpenTs: febOpen,
      barCloseTs: marOpen,
      availCutoffTs: marOpen,
      simulationStartTs: janOpen,
      availabilityMode: "strict_pit",
    });
    expect(febCollected.samples).toHaveLength(0);
    expect(febCollected.lateCrossWindowSamples).toHaveLength(1);
    expect(
      isLiquidationSampleInterceptedByStop({
        roundDirection: "long",
        liquidationPrice: liqPx,
        sample: febCollected.lateCrossWindowSamples[0]!,
        barAtSample: resolveExecBarAtMarkSample({
          sampleEffectiveTs: febCollected.lateCrossWindowSamples[0]!.effectiveTs,
          currentExecBar: febSnap,
          settledExecBars: [janSnap, febSnap],
        }),
        stopIntervals: [
          { orderId: "sl-m", stopPrice: assertDecimalStr("88"), eligibleTs: janOpen, endTs: Infinity },
        ],
      }),
    ).toBe(false);

    // E2E BacktestEngine & AgentReplayRunStepper:
    // - 240_000 arriving at 240_001 or 240_251 arrives BEFORE bar 4 matcher fills SL=88 -> maps to bar 1 -> LIQUIDATION.
    // - 240_000 arriving at 300_251 arrives AFTER bar 4 matcher already filled SL=88 (bar 4 low=85) -> HARD_STOP.
    const bars1m = [
      makeBar("1m", 0, "100", "101", "99", "100", { tsAvailable: 60_250, sourceTsAvailable: 60_250 }),
      makeBar("1m", 60_000, "100", "101", "99", "100", { tsAvailable: 120_250, sourceTsAvailable: 120_250 }),
      makeBar("1m", 120_000, "100", "101", "99", "100", { tsAvailable: 180_250, sourceTsAvailable: 180_250 }),
      makeBar("1m", 180_000, "100", "101", "99", "100", { tsAvailable: 240_250, sourceTsAvailable: 240_250 }),
      makeBar("1m", 240_000, "100", "101", "85", "100", { tsAvailable: 300_250, sourceTsAvailable: 300_250 }),
      makeBar("1m", 300_000, "100", "101", "99", "100", { tsAvailable: 360_250, sourceTsAvailable: 360_250 }),
    ];
    for (const [availTs, expectedExit] of [
      [240_001, "LIQUIDATION"],
      [240_251, "LIQUIDATION"],
      [300_251, "HARD_STOP"],
    ] as const) {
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
          fixedStopLossPct: assertDecimalStr("12"),
        },
      };
      const rep = await bt.run(req, {
        skipValidationSuite: true,
        signalGenerator: ({ barIndex }) => (barIndex === 0 ? { direction: "long" } : null),
      });
      expect(rep.trades, `bt avail=${availTs}`).toHaveLength(1);
      expect(rep.trades[0]!.exitReason, `bt avail=${availTs}`).toBe(expectedExit);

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
        expect(step.result.report.trades[0]!.exitReason, `ar avail=${availTs}`).toBe(expectedExit);
      } finally {
        stepper.dispose();
      }
    }
  });

  it("N02: deep-clones and deep-freezes sealed preloaded raw datasets against post-mint mutation", async () => {
    const inst = makeInstrument();
    const barsLate = [
      makeBar("1m", 0, "100", "101", "99", "100", {
        tsAvailable: 195_000,
        sourceTsAvailable: 195_000,
      }),
      makeBar("1m", 60_000, "100", "101", "99", "100", {
        tsAvailable: 120_250,
        sourceTsAvailable: 120_250,
      }),
    ];
    const req = {
      instrumentId: inst.instrumentId,
      timeframe: "1m" as const,
      startTs: 0,
      endTs: 120_000,
      availabilityMode: "strict_pit" as const,
      strictPitMaxFirstArrivalDelayMs: 60_000,
      strategy: { entryType: "MARKET" as const },
    };
    const btLate = new BacktestEngine({
      dataFoundation: makeDf({ instrument: inst, barsByTf: { "1m": barsLate } }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    const rawLate = await btLate.loadRawHistoricalDataset(req);

    // First validation fails strict_pit because bar 0 arrived at 195_000 > 60_000 + 60_000.
    await expect(
      btLate.run(req, {
        skipValidationSuite: true,
        preloadedRawDataset: rawLate,
        signalGenerator: () => null,
      }),
    ).rejects.toThrow(StrictPitUnverifiableError);

    // Mutate caller's original arrays/records/instrument after minting.
    (barsLate[0] as { sourceTsAvailable?: number }).sourceTsAvailable = 60_250;
    (barsLate[0] as { close: string }).close = "999";
    (inst.leverageBrackets![0] as { initialLeverage: number }).initialLeverage = 999;

    // Sealed snapshot MUST remain immutable and still reject STRICT_PIT_UNVERIFIABLE.
    expect(Object.isFrozen(rawLate.dataset)).toBe(true);
    expect(Object.isFrozen(rawLate.dataset.instrument)).toBe(true);
    expect(Object.isFrozen(rawLate.dataset.instrument.leverageBrackets)).toBe(true);
    expect(Object.isFrozen(rawLate.dataset.instrument.leverageBrackets![0])).toBe(true);
    expect(Object.isFrozen(rawLate.dataset.bars)).toBe(true);
    expect(Object.isFrozen(rawLate.dataset.bars[0])).toBe(true);
    expect(rawLate.dataset.bars[0]!.sourceTsAvailable).toBe(195_000);
    expect(rawLate.dataset.bars[0]!.close).toBe("100");
    expect(rawLate.dataset.instrument.leverageBrackets![0]!.initialLeverage).toBe(5);
    await expect(
      btLate.run(req, {
        skipValidationSuite: true,
        preloadedRawDataset: rawLate,
        signalGenerator: () => null,
      }),
    ).rejects.toThrow(StrictPitUnverifiableError);

    // Valid dataset: mutating caller's bars[0].close to "999" after mint does NOT affect the run.
    const validInst = makeInstrument();
    const validBars = [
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
    const validReq = {
      ...req,
      endTs: 180_000,
      orderLatencyMs: 0,
      warmupBars: 0,
      strategy: {
        entryType: "MARKET" as const,
        sizingMode: "fixed_qty" as const,
        fixedQty: assertDecimalStr("1"),
        fixedStopLossPct: assertDecimalStr("10"),
      },
    };
    const btValid = new BacktestEngine({
      dataFoundation: makeDf({ instrument: validInst, barsByTf: { "1m": validBars } }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    const rawValid = await btValid.loadRawHistoricalDataset(validReq);
    const baseline = await btValid.run(validReq, {
      skipValidationSuite: true,
      preloadedRawDataset: rawValid,
      signalGenerator: ({ barIndex }) => (barIndex === 0 ? { direction: "long" } : null),
    });
    (validBars[0] as { close: string }).close = "999";
    (validBars[1] as { open: string }).open = "999";
    validBars.push(
      makeBar("1m", 180_000, "999", "999", "999", "999", {
        tsAvailable: 240_250,
        sourceTsAvailable: 240_250,
      }),
    );
    const afterCallerMutation = await btValid.run(validReq, {
      skipValidationSuite: true,
      preloadedRawDataset: rawValid,
      signalGenerator: ({ barIndex }) => (barIndex === 0 ? { direction: "long" } : null),
    });
    expect(afterCallerMutation.deterministicDigest).toBe(baseline.deterministicDigest);
    expect(afterCallerMutation.trades[0]!.entryPrice).toBe(baseline.trades[0]!.entryPrice);
  });

  it("H13: omits promptPersona from anonymized promptSummary while preserving it when unanonymized", async () => {
    const inst = makeInstrument();
    const bars1m = [
      makeBar("1m", 0, "100", "101", "99", "100", { tsAvailable: 60_000, sourceTsAvailable: 60_000 }),
      makeBar("1m", 60_000, "100", "101", "99", "100", { tsAvailable: 120_000, sourceTsAvailable: 120_000 }),
      makeBar("1m", 120_000, "100", "101", "99", "100", { tsAvailable: 180_000, sourceTsAvailable: 180_000 }),
    ];
    const bt = new BacktestEngine({
      dataFoundation: makeDf({ instrument: inst, barsByTf: { "1m": bars1m } }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    const persona = "复核 BTC/USDT @ 1000, 2024/01/01, fixedQty=2";
    const baseReq = {
      instrumentId: inst.instrumentId,
      timeframe: "1m" as const,
      startTs: 0,
      endTs: 180_000,
      availabilityMode: "strict_pit" as const,
      warmupBars: 0,
      orderLatencyMs: 0,
      thinkingLatencyMs: 0,
      driverMode: "external_mcp" as const,
      decisionStrideBars: 1,
      promptPersona: persona,
      strategy: { entryType: "MARKET" as const },
    };
    const raw = await bt.loadRawHistoricalDataset(baseReq);

    const anonStepper = new AgentReplayRunStepper({
      sessionId: "h13-anon",
      runIndex: 0,
      runSeed: 1,
      request: { ...baseReq, anonymize: { enabled: true } },
      dataset: normalizeHistoricalBackfillDataset(raw.dataset, baseReq),
      backtestEngine: bt,
      registry: new PluginRegistry({ includeClassic: false }),
    });
    try {
      const step = anonStepper.advanceToNextWakeup();
      expect(step.done).toBe(false);
      if (!step.done) {
        expect(step.wakeup.anonymized).toBe(true);
        const summary = step.wakeup.promptSummary;
        expect(summary).not.toContain("Persona=");
        expect(summary).not.toContain("复核");
        expect(summary).not.toContain("BTC/USDT");
        expect(summary).not.toContain("2024/01/01");
        expect(summary).not.toContain("fixedQty=2");
        expect(summary).not.toContain("@ 1000");
      }
    } finally {
      anonStepper.dispose();
    }

    const plainStepper = new AgentReplayRunStepper({
      sessionId: "h13-plain",
      runIndex: 0,
      runSeed: 1,
      request: { ...baseReq, anonymize: { enabled: false } },
      dataset: normalizeHistoricalBackfillDataset(raw.dataset, baseReq),
      backtestEngine: bt,
      registry: new PluginRegistry({ includeClassic: false }),
    });
    try {
      const step = plainStepper.advanceToNextWakeup();
      expect(step.done).toBe(false);
      if (!step.done) {
        expect(step.wakeup.anonymized).toBe(false);
        expect(step.wakeup.promptSummary).toContain(`Persona=${persona}`);
      }
    } finally {
      plainStepper.dispose();
    }
  });
});
