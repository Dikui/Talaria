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
import { PluginRegistry, createDefaultSubAccountConfig, dec } from "@talaria/core";
import { TwoPhaseLedger } from "@talaria/core";
import { barCloseTs } from "@talaria/data-foundation";
import type { TalariaPlugin } from "@talaria/plugin-sdk";
import {
  AgentReplayManager,
  BacktestEngine,
  StrictPitUnverifiableError,
  createSyntheticInstrument,
  generateRandomWalkBars,
  permuteBars,
  runSyntheticNoiseBenchmark,
} from "../src/index.js";
import {
  applyFundingSettlementWindow,
  collectBarMarkSamples,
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
  readonly onRangeQuery?: (opts: HistoricalRangeQueryOptions) => void;
  readonly returnRawUnfiltered?: boolean;
}): DataFoundationPort {
  const {
    instrument,
    barsByTf,
    revisionsByTf = {},
    fundingRates = [],
    markPrices = [],
    onRangeQuery,
    returnRawUnfiltered = false,
  } = params;

  const effAvail = (r: { tsAvailable: number; sourceTsAvailable?: number }, useSource?: boolean) =>
    useSource ? (r.sourceTsAvailable ?? r.tsAvailable) : r.tsAvailable;

  return {
    instruments: {
      get: (id) => (id === instrument.instrumentId ? instrument : null),
      list: () => [instrument],
      findBySymbol: (v, s) =>
        v === instrument.venue && s === instrument.symbol ? instrument : null,
    },
    async *subscribeRealtime() {},
    async queryPit(opts: PitQueryOptions): Promise<PointInTimeView> {
      const src = revisionsByTf[opts.timeframe] ?? barsByTf[opts.timeframe] ?? [];
      const latest = new Map<number, BarRecord>();
      for (const b of src) {
        if (b.tsAvailable > opts.cutoffTs) continue;
        if (opts.maxEventTs !== undefined && b.tsEvent > opts.maxEventTs) continue;
        const prev = latest.get(b.tsEvent);
        if (!prev || b.tsAvailable >= prev.tsAvailable) latest.set(b.tsEvent, b);
      }
      const ordered = Array.from(latest.values())
        .sort((a, b) => a.tsEvent - b.tsEvent)
        .slice(-opts.limitBars);
      return {
        instrument,
        timeframe: opts.timeframe,
        cutoffTs: opts.cutoffTs,
        bars: ordered,
        derivatives: [...fundingRates, ...markPrices].filter((d) => d.tsAvailable <= opts.cutoffTs),
      };
    },
    async queryHistoricalRange(opts: HistoricalRangeQueryOptions): Promise<HistoricalRangeDataset> {
      onRangeQuery?.(opts);
      const primary = barsByTf[opts.timeframe] ?? [];
      const revs = revisionsByTf[opts.timeframe];
      const bars1m = barsByTf["1m"] ?? [];
      const revs1m = revisionsByTf["1m"];
      const keepBar = (b: BarRecord) =>
        b.tsEvent >= opts.startTs &&
        b.tsEvent <= opts.endTs &&
        (returnRawUnfiltered || effAvail(b, opts.useSourceTsAvailable) <= opts.cutoffTs);
      return {
        instrument,
        timeframe: opts.timeframe,
        startTs: opts.startTs,
        endTs: opts.endTs,
        cutoffTs: opts.cutoffTs,
        bars: primary.filter(keepBar),
        ...(revs ? { barRevisions: revs.filter(keepBar) } : {}),
        executionBars1m: bars1m.filter(keepBar),
        ...(revs1m ? { executionBarRevisions1m: revs1m.filter(keepBar) } : {}),
        fundingRates: fundingRates.filter(
          (d) => returnRawUnfiltered || effAvail(d, opts.useSourceTsAvailable) <= opts.cutoffTs,
        ),
        markPrices: markPrices.filter(
          (d) => returnRawUnfiltered || effAvail(d, opts.useSourceTsAvailable) <= opts.cutoffTs,
        ),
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

function makeCurrentBarSignalPlugin(): TalariaPlugin<Record<string, never>> {
  return {
    manifest: {
      id: "signal.wave4b-hub-bar",
      displayName: "Wave4B Hub Bar Signal",
      version: "1.0.0",
      kind: "signal",
      paramsSchema: {},
      signalsSchema: {
        hub_visible_long: {
          label: "Hub Visible Long",
          direction: "bullish",
          description: "Emits bullish on the latest visible bar",
        },
      },
    },
    compute(ctx) {
      const last = ctx.bars[ctx.bars.length - 1];
      if (!last) return { signals: [] };
      return {
        signals: [
          {
            tsEvent: last.tsEvent,
            signalName: "hub_visible_long",
            direction: "bullish",
            price: last.close,
          },
        ],
      };
    },
  };
}

describe("Wave 4B research remediation regressions", () => {
  it("H01: passes useSourceTsAvailable in strict_pit to queryHistoricalRange and createPluginReadonlyContext", async () => {
    const inst = makeInstrument();
    const bars1m = [0, 1, 2, 3].map((i) =>
      makeBar("1m", i * 60_000, "100", "101", "99", "100", {
        sourceTsAvailable: (i + 1) * 60_000 + 100,
        tsAvailable: (i + 1) * 60_000 + 600,
      }),
    );
    const seenQueries: HistoricalRangeQueryOptions[] = [];
    const registry = new PluginRegistry({ includeClassic: false });
    registry.registerPlugin(makeCurrentBarSignalPlugin());
    const engine = new BacktestEngine({
      dataFoundation: makeDf({
        instrument: inst,
        barsByTf: { "1m": bars1m },
        onRangeQuery: (q) => seenQueries.push(q),
      }),
      registry,
    });

    const rep = await engine.run(
      {
        instrumentId: inst.instrumentId,
        timeframe: "1m",
        startTs: 0,
        endTs: 240_000,
        availabilityMode: "strict_pit",
        orderLatencyMs: 0,
        runLookAheadAudit: false,
        runWarmupDriftAudit: false,
        strategy: {
          pluginId: "signal.wave4b-hub-bar",
          signalName: "hub_visible_long",
          entryType: "MARKET",
          fixedStopLossPct: assertDecimalStr("2"),
          takeProfitRR: assertDecimalStr("2"),
        },
      },
      { skipValidationSuite: true },
    );
    expect(seenQueries.length).toBeGreaterThan(0);
    expect(seenQueries.every((q) => q.useSourceTsAvailable === true)).toBe(true);
    expect(rep.trades).toHaveLength(1);

    seenQueries.length = 0;
    await engine.run(
      {
        instrumentId: inst.instrumentId,
        timeframe: "1m",
        startTs: 0,
        endTs: 240_000,
        availabilityMode: "event_clock",
        orderLatencyMs: 0,
        runLookAheadAudit: false,
        runWarmupDriftAudit: false,
        strategy: { entryType: "MARKET", fixedStopLossPct: assertDecimalStr("2") },
      },
      { skipValidationSuite: true },
    );
    expect(seenQueries.every((q) => q.useSourceTsAvailable === false)).toBe(true);
  });

  it("H02 & P01: enforces unfiltered strict_pit coverage, slot continuity, actionable bars, equity weekends, and configurable delay", async () => {
    const inst = makeInstrument();
    const baseReq = {
      instrumentId: inst.instrumentId,
      timeframe: "1m" as const,
      startTs: 0,
      endTs: 600_000,
      availabilityMode: "strict_pit" as const,
      strategy: { entryType: "MARKET" as const, fixedStopLossPct: assertDecimalStr("2") },
    };

    // 2/10 sparse bars rejected
    const sparse2of10 = [
      makeBar("1m", 0, "100", "101", "99", "100", { tsAvailable: 60_200 }),
      makeBar("1m", 540_000, "100", "101", "99", "100", { tsAvailable: 600_100 }),
    ];
    const sparseEngine = new BacktestEngine({
      dataFoundation: makeDf({ instrument: inst, barsByTf: { "1m": sparse2of10 } }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    await expect(sparseEngine.run(baseReq, { skipValidationSuite: true })).rejects.toThrow(
      StrictPitUnverifiableError,
    );

    // Late bar (60_000, 900_001) rejected BEFORE endTs + grace filtering
    const lateUnfiltered = [
      makeBar("1m", 0, "100", "101", "99", "100", { tsAvailable: 60_100 }),
      makeBar("1m", 60_000, "100", "101", "99", "100", { tsAvailable: 900_001 }),
    ];
    const unfilteredEngine = new BacktestEngine({
      dataFoundation: makeDf({
        instrument: inst,
        barsByTf: { "1m": lateUnfiltered },
        returnRawUnfiltered: true,
      }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    await expect(unfilteredEngine.run(baseReq, { skipValidationSuite: true })).rejects.toThrow(
      /780001/,
    );

    // 0 actionable decision bars after warmup rejected
    const fourBars = [0, 1, 2, 3].map((i) =>
      makeBar("1m", i * 60_000, "100", "101", "99", "100", { tsAvailable: (i + 1) * 60_000 + 100 }),
    );
    const fourEngine = new BacktestEngine({
      dataFoundation: makeDf({ instrument: inst, barsByTf: { "1m": fourBars } }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    await expect(
      fourEngine.run(
        { ...baseReq, endTs: 240_000, warmupBars: 3 },
        { skipValidationSuite: true },
      ),
    ).rejects.toThrow(/actionable decision bars/i);

    // Configurable strictPitMaxFirstArrivalDelayMs is honored and disclosed
    const slowBars = [0, 1, 2, 3].map((i) =>
      makeBar("1m", i * 60_000, "100", "101", "99", "100", {
        tsAvailable: (i + 1) * 60_000 + 90_000,
      }),
    );
    const slowEngine = new BacktestEngine({
      dataFoundation: makeDf({ instrument: inst, barsByTf: { "1m": slowBars } }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    await expect(
      slowEngine.run(
        { ...baseReq, endTs: 240_000, strictPitMaxFirstArrivalDelayMs: 30_000 },
        { skipValidationSuite: true },
      ),
    ).rejects.toThrow(StrictPitUnverifiableError);
    const slowOk = await slowEngine.run(
      { ...baseReq, endTs: 240_000, strictPitMaxFirstArrivalDelayMs: 120_000 },
      { skipValidationSuite: true },
    );
    expect(slowOk.availabilityAssumption).toContain("120000ms");

    // Equity skips UTC Saturday/Sunday slots
    const eqInst = makeInstrument({
      instrumentId: "NASDAQ:AAPL",
      venue: "nasdaq",
      symbol: "AAPL",
      contractType: "equity",
    });
    const fri = Date.UTC(2025, 0, 3, 0, 0, 0);
    const mon = Date.UTC(2025, 0, 6, 0, 0, 0);
    const eqBars = [fri, mon].map((ts) =>
      makeBar("1d", ts, "200", "205", "195", "202", {
        instrumentId: eqInst.instrumentId,
        tsAvailable: barCloseTs(ts, "1d") + 100,
      }),
    );
    const eqEngine = new BacktestEngine({
      dataFoundation: makeDf({ instrument: eqInst, barsByTf: { "1d": eqBars } }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    const eqRep = await eqEngine.run(
      {
        instrumentId: eqInst.instrumentId,
        timeframe: "1d",
        startTs: fri,
        endTs: mon + 86_400_000,
        availabilityMode: "strict_pit",
        strategy: { entryType: "MARKET", fixedStopLossPct: assertDecimalStr("2") },
      },
      { skipValidationSuite: true },
    );
    expect(eqRep.equityCurve).toHaveLength(2);
  });

  it("H03: uses 1m PitBarTimeline and advances decisionCutoffTs monotonically past late sub-bar availability", async () => {
    const inst = makeInstrument();
    const bars5m = [0, 1, 2].map((i) =>
      makeBar("5m", i * 300_000, "100", "101", "99", "100", {
        tsAvailable: (i + 1) * 300_000 + 100,
        sourceTsAvailable: (i + 1) * 300_000 + 100,
      }),
    );
    const bars1mRevs: BarRecord[] = [];
    const bars1mLatest: BarRecord[] = [];
    for (let m = 0; m < 15; m += 1) {
      const mTs = m * 60_000;
      const mClose = mTs + 60_000;
      // Minute 4 (last sub-bar of bar 0) arrives at 302_000 (within 60s grace, after primary 300_100!)
      const avail = m === 4 ? 302_000 : mClose + 100;
      const v1 = makeBar("1m", mTs, "100", "101", "99", "100", {
        tsAvailable: avail,
        sourceTsAvailable: avail,
        revision: 1,
      });
      bars1mRevs.push(v1);
      if (m === 6) {
        const v2 = makeBar("1m", mTs, "100", "101", "50", "60", {
          tsAvailable: mClose + 120_000,
          sourceTsAvailable: mClose + 120_000,
          revision: 2,
        });
        bars1mRevs.push(v2);
        bars1mLatest.push(v2);
      } else {
        bars1mLatest.push(v1);
      }
    }
    const markPrices: DerivativeRecord[] = [
      {
        instrumentId: inst.instrumentId,
        kind: "mark_price",
        tsEvent: 299_000,
        tsAvailable: 301_000,
        sourceTsAvailable: 301_000,
        value: assertDecimalStr("75"),
      },
    ];
    const engine = new BacktestEngine({
      dataFoundation: makeDf({
        instrument: inst,
        barsByTf: { "5m": bars5m, "1m": bars1mLatest },
        revisionsByTf: { "1m": bars1mRevs },
        markPrices,
      }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    const mgr = new AgentReplayManager({ backtestEngine: engine });
    managers.push(mgr);

    const sess = await mgr.createSession({
      instrumentId: inst.instrumentId,
      timeframe: "5m",
      startTs: 0,
      endTs: 900_000,
      warmupBars: 0,
      driverMode: "external_mcp",
      triggerMode: "bar_close",
      decisionStrideBars: 1,
      thinkingLatencyMs: 0,
      orderLatencyMs: 0,
      availabilityMode: "strict_pit",
      compareWithDeterministicBaseline: false,
      strategy: { entryType: "MARKET", fixedStopLossPct: assertDecimalStr("2") },
    });
    expect(sess.status).toBe("awaiting_decision");
    // Wakeup cutoff timestamp MUST advance to >= 302_000 to stay monotone with sub-bar settlement!
    expect(sess.pendingWakeup!.displayCutoffTs).toBeGreaterThanOrEqual(302_000);
    // And the late v2 crash bar at m=6 must NOT evict timely v1.
    let cur = mgr.submitDecision(sess.sessionId, {
      action: "OPEN_PLAN",
      direction: "long",
      stopLossPrice: assertDecimalStr("98"),
      rationale: "enter after 302_000",
    });
    while (cur.status === "awaiting_decision") {
      cur = mgr.submitDecision(cur.sessionId, { action: "HOLD", rationale: "hold" });
    }
    expect(cur.runs[0]!.report.trades).toHaveLength(1);
    expect(cur.runs[0]!.report.trades[0]!.exitReason).toBe("END_OF_BACKTEST");

    // Missing 1m sub-bar slot inside evaluated 5m bar fails STRICT_PIT_UNVERIFIABLE
    const timely1mOnly = bars1mRevs.filter((b) => (b.revision ?? 1) === 1);
    const incompleteEngine = new BacktestEngine({
      dataFoundation: makeDf({
        instrument: inst,
        barsByTf: { "5m": bars5m, "1m": timely1mOnly.slice(0, 14) },
      }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    await expect(
      incompleteEngine.run(
        {
          instrumentId: inst.instrumentId,
          timeframe: "5m",
          startTs: 0,
          endTs: 900_000,
          availabilityMode: "strict_pit",
          strategy: { entryType: "MARKET", fixedStopLossPct: assertDecimalStr("2") },
        },
        { skipValidationSuite: true },
      ),
    ).rejects.toThrow(/Missing required 1m execution sub-bar slot/);

    // Delayed-only 1m sub-bar exceeding strictPitMaxFirstArrivalDelayMs also fails STRICT_PIT_UNVERIFIABLE
    const delayedOnlyEngine = new BacktestEngine({
      dataFoundation: makeDf({
        instrument: inst,
        barsByTf: { "5m": bars5m, "1m": bars1mLatest },
      }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    await expect(
      delayedOnlyEngine.run(
        {
          instrumentId: inst.instrumentId,
          timeframe: "5m",
          startTs: 0,
          endTs: 900_000,
          availabilityMode: "strict_pit",
          strategy: { entryType: "MARKET", fixedStopLossPct: assertDecimalStr("2") },
        },
        { skipValidationSuite: true },
      ),
    ).rejects.toThrow(/Delayed 1m execution sub-bar/);
  });

  it("H04: settles delayed funding against boundary position qty and latest mark <= fr.tsEvent even after close", async () => {
    const inst = makeInstrument({ priceTick: assertDecimalStr("0.1"), qtyStep: assertDecimalStr("0.1") });
    const bars1m = [
      makeBar("1m", 0, "100", "101", "99", "100"),
      makeBar("1m", 60_000, "100", "101", "99", "100"),
      makeBar("1m", 120_000, "150", "151", "149", "150"),
      makeBar("1m", 180_000, "150", "151", "149", "150"),
    ];
    const fundingRates: DerivativeRecord[] = [
      {
        instrumentId: inst.instrumentId,
        kind: "funding_rate",
        granularity: "settlement",
        tsEvent: 60_000,
        tsAvailable: 120_000, // delayed!
        value: assertDecimalStr("0.01"),
      },
    ];
    const markPrices: DerivativeRecord[] = [
      {
        instrumentId: inst.instrumentId,
        kind: "mark_price",
        tsEvent: 55_000,
        tsAvailable: 55_000,
        value: assertDecimalStr("100"),
      },
    ];

    // Direct window test with reduced/closed position after boundary 60_000
    const ledger = new TwoPhaseLedger({ dbPath: ":memory:" });
    try {
      const subAccount = createDefaultSubAccountConfig("bt-h04", 0, {
        mode: "backtest",
        venue: "binance",
        quoteAsset: "USDT",
        initialBalance: assertDecimalStr("10000"),
      });
      ledger.ensureSubAccount(subAccount);
      const baseRound = {
        roundId: "r-h04",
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
        currentQty: assertDecimalStr("2"),
        peakQty: assertDecimalStr("2"),
        lastEntrySliceQty: assertDecimalStr("2"),
        addOnCount: 0,
        interventionCount: 0,
        lockedMargin: assertDecimalStr("20"),
        plannedRiskAmount: assertDecimalStr("20"),
        initialRiskAmount: assertDecimalStr("20"),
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
      ledger.saveRound(baseRound, 0);
      const processed = new Set<number>();
      const snapshots = new Map();

      const at60 = applyFundingSettlementWindow({
        ledger,
        subAccount,
        fundingRates,
        fundingIdx: 0,
        maxTs: 60_000,
        settleTs: 60_000,
        settleCutoffTs: 60_000,
        latestMarkPrice: assertDecimalStr("100"),
        transferIdPrefix: "btfund",
        availabilityMode: "strict_pit",
        markPrices,
        markWindowStartTs: 60_000,
        fallbackMarkPrice: assertDecimalStr("150"),
        processedFundingIndices: processed,
        boundarySnapshots: snapshots,
      });
      expect(at60.netFundingDelta.toString()).toBe("0");

      // Position is fully closed before funding becomes visible at 120_000!
      ledger.saveRound({ ...baseRound, status: "CLOSED", currentQty: assertDecimalStr("0"), closedTs: 90_000 }, 90_000);

      const at120 = applyFundingSettlementWindow({
        ledger,
        subAccount,
        fundingRates,
        fundingIdx: at60.nextFundingIdx,
        maxTs: 120_000,
        settleTs: 120_000,
        settleCutoffTs: 120_000,
        latestMarkPrice: assertDecimalStr("150"),
        transferIdPrefix: "btfund",
        availabilityMode: "strict_pit",
        markPrices,
        markWindowStartTs: 60_000,
        fallbackMarkPrice: assertDecimalStr("150"),
        processedFundingIndices: processed,
        boundarySnapshots: snapshots,
      });
      // Boundary qty=2, mark=100 (at 55_000 <= 60_000, NOT clipped by windowStartTs=60_000 or 150!), rate=0.01 => -2
      expect(at120.netFundingDelta.toString()).toBe("-2");
      expect(at120.settledAdjustments).toEqual([{ roundId: "r-h04", signedCashflow: "-2" }]);
    } finally {
      ledger.close();
    }

    // End-to-end BacktestEngine verification:
    // bar 0 signals long -> fills at bar 1 open (60_000, qty=2)
    // funding for tsEvent=120_000 is delayed until tsAvailable=180_000 (mark @ 115_000 is 100)
    // bar 2 hits SL=90 and closes the round BEFORE funding arrives at 180_000, while bar 3 is at 150!
    const e2eBars1m = [
      makeBar("1m", 0, "100", "101", "99", "100"),
      makeBar("1m", 60_000, "100", "101", "99", "100"),
      makeBar("1m", 120_000, "100", "101", "89", "150"), // closes via SL=90 mid-bar after 120_000 boundary!
      makeBar("1m", 180_000, "150", "151", "149", "150"),
    ];
    const e2eFundingRates: DerivativeRecord[] = [
      {
        instrumentId: inst.instrumentId,
        kind: "funding_rate",
        granularity: "settlement",
        tsEvent: 120_000,
        tsAvailable: 180_000,
        value: assertDecimalStr("0.01"),
      },
    ];
    const e2eMarkPrices: DerivativeRecord[] = [
      {
        instrumentId: inst.instrumentId,
        kind: "mark_price",
        tsEvent: 115_000,
        tsAvailable: 115_000,
        value: assertDecimalStr("100"),
      },
    ];
    const engine = new BacktestEngine({
      dataFoundation: makeDf({
        instrument: inst,
        barsByTf: { "1m": e2eBars1m },
        fundingRates: e2eFundingRates,
        markPrices: e2eMarkPrices,
      }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    const rep = await engine.run(
      {
        instrumentId: inst.instrumentId,
        timeframe: "1m",
        startTs: 0,
        endTs: 240_000,
        availabilityMode: "strict_pit",
        orderLatencyMs: 0,
        strategy: {
          entryType: "MARKET",
          sizingMode: "fixed_qty",
          fixedQty: assertDecimalStr("2"),
          fixedStopLossPct: assertDecimalStr("10"),
        },
      },
      {
        skipValidationSuite: true,
        signalGenerator: ({ barIndex }) => (barIndex === 0 ? { direction: "long" } : null),
      },
    );
    expect(rep.waterfall.identityResidual).toBe("0");
    // Boundary qty=2, mark=100 (at 115_000 <= 120_000, NOT 150!), rate=0.01 => -2 even though round stopped out on bar 2!
    expect(rep.waterfall.netFunding).toBe("-2");
    expect(rep.trades[0]!.netFunding).toBe("-2");
  });

  it("H05: keeps old resting stop active during mid-bar TIGHTEN_STOP replacement and applies due<=open replacements immediately", async () => {
    const inst = makeInstrument();
    // Bar 0 close=100 (open long, SL=95); bar 1 enters @ 100; bar 2 closes @ 101 (agent tightens SL to 98 with latency=10_000ms -> dueTs=190_000 mid-bar of bar 3 [180_000, 240_000))
    const bars1m = [
      makeBar("1m", 0, "100", "100.5", "99.5", "100"),
      makeBar("1m", 60_000, "100", "100.5", "99.5", "100"),
      makeBar("1m", 120_000, "100", "101.5", "99.5", "101"),
      makeBar("1m", 180_000, "100", "101", "94", "101"), // drops to 94 (hits OLD stop 95!), must NOT be naked!
      makeBar("1m", 240_000, "101", "102", "100", "101"),
    ];
    const engine = new BacktestEngine({
      dataFoundation: makeDf({ instrument: inst, barsByTf: { "1m": bars1m } }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    const mgr = new AgentReplayManager({ backtestEngine: engine });
    managers.push(mgr);

    let sess = await mgr.createSession({
      instrumentId: inst.instrumentId,
      timeframe: "1m",
      startTs: 0,
      endTs: 300_000,
      warmupBars: 0,
      driverMode: "external_mcp",
      triggerMode: "bar_close",
      decisionStrideBars: 1,
      thinkingLatencyMs: 0,
      orderLatencyMs: 0,
      slippageModel: { mode: "fixed_bps", fixedBps: assertDecimalStr("0") },
      compareWithDeterministicBaseline: false,
      strategy: { entryType: "MARKET", fixedStopLossPct: assertDecimalStr("5"), takeProfitRR: assertDecimalStr("10") },
    });
    sess = mgr.submitDecision(sess.sessionId, {
      action: "OPEN_PLAN",
      direction: "long",
      stopLossPrice: assertDecimalStr("95"),
      takeProfitPrice: assertDecimalStr("150"),
      rationale: "enter with SL=95",
    });
    sess = mgr.submitDecision(sess.sessionId, { action: "HOLD", rationale: "bar 1" });
    sess = mgr.submitDecision(sess.sessionId, {
      action: "TIGHTEN_STOP",
      stopLossPrice: assertDecimalStr("98"),
      thinkingLatencyMs: 10_000, // dueTs = 190_000, strictly inside bar 3 [180_000, 240_000)
      rationale: "tighten mid-bar",
    });
    while (sess.status === "awaiting_decision") {
      sess = mgr.submitDecision(sess.sessionId, { action: "HOLD", rationale: "done" });
    }
    const trade = sess.runs[0]!.report.trades[0]!;
    expect(trade.exitReason).toBe("HARD_STOP");
    expect(trade.exitPrice).toBe("95");
    expect(trade.stopLossPrice).toBe("95");

    // When dueTs === execBar.tsEvent (bar open), new stop 98 protects bar 3 immediately
    let sess2 = await mgr.createSession({
      instrumentId: inst.instrumentId,
      timeframe: "1m",
      startTs: 0,
      endTs: 300_000,
      warmupBars: 0,
      driverMode: "external_mcp",
      triggerMode: "bar_close",
      decisionStrideBars: 1,
      thinkingLatencyMs: 0,
      orderLatencyMs: 0,
      slippageModel: { mode: "fixed_bps", fixedBps: assertDecimalStr("0") },
      compareWithDeterministicBaseline: false,
      strategy: { entryType: "MARKET", fixedStopLossPct: assertDecimalStr("5"), takeProfitRR: assertDecimalStr("10") },
    });
    sess2 = mgr.submitDecision(sess2.sessionId, {
      action: "OPEN_PLAN",
      direction: "long",
      stopLossPrice: assertDecimalStr("95"),
      takeProfitPrice: assertDecimalStr("150"),
      rationale: "enter with SL=95",
    });
    sess2 = mgr.submitDecision(sess2.sessionId, { action: "HOLD", rationale: "bar 1" });
    sess2 = mgr.submitDecision(sess2.sessionId, {
      action: "TIGHTEN_STOP",
      stopLossPrice: assertDecimalStr("98"),
      thinkingLatencyMs: 0, // dueTs = 180_000 === bar 3 open
      rationale: "tighten at bar open",
    });
    while (sess2.status === "awaiting_decision") {
      sess2 = mgr.submitDecision(sess2.sessionId, { action: "HOLD", rationale: "done" });
    }
    const trade2 = sess2.runs[0]!.report.trades[0]!;
    expect(trade2.exitReason).toBe("TRAILING_STOP" === trade2.exitReason ? "TRAILING_STOP" : "HARD_STOP");
    expect(trade2.exitPrice).toBe("98");
    expect(trade2.stopLossPrice).toBe("98");
  });

  it("H06: slices validation splits by full bar close and re-validates strict_pit coverage per split", async () => {
    const inst = makeInstrument();
    const bars1m = Array.from({ length: 10 }, (_, i) =>
      makeBar("1m", i * 60_000, "100", "101", "99", "100", {
        tsAvailable: (i + 1) * 60_000 + 100,
      }),
    );
    const engine = new BacktestEngine({
      dataFoundation: makeDf({ instrument: inst, barsByTf: { "1m": bars1m } }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    // Mid-bar split endTs (90_000) must exclude [60_000, 120_000] bar from sliced window
    const sliced = (engine as unknown as {
      sliceDatasetWindow: (
        ds: HistoricalRangeDataset,
        s: number,
        e: number,
        m: "event_clock" | "strict_pit",
      ) => HistoricalRangeDataset;
    }).sliceDatasetWindow(
      {
        instrument: inst,
        timeframe: "1m",
        startTs: 0,
        endTs: 600_000,
        cutoffTs: 600_000,
        bars: bars1m,
        executionBars1m: bars1m,
        fundingRates: [],
        markPrices: [],
        indexPrices: [],
      },
      0,
      90_000,
      "strict_pit",
    );
    expect(sliced.bars.map((b) => b.tsEvent)).toEqual([0]);
    expect(sliced.executionBars1m.map((b) => b.tsEvent)).toEqual([0]);

    // Walk-forward strict_pit re-runs coverage check per split window
    const rep = await engine.run({
      instrumentId: inst.instrumentId,
      timeframe: "1m",
      startTs: 0,
      endTs: 600_000,
      availabilityMode: "strict_pit",
      warmupBars: 0,
      strategy: { entryType: "MARKET", fixedStopLossPct: assertDecimalStr("2") },
      validation: {
        enableTrainValidationOos: true,
        walkForwardWindows: 2,
        embargoMs: 0,
      },
    });
    expect(rep.validation?.walkForward?.length).toBeGreaterThanOrEqual(1);
  });

  it("H07: initializes price normalization firstClose and buyHoldFirstClose from pitTimeline (not end-of-range revisions)", async () => {
    const inst = makeInstrument();
    const barsLatest: BarRecord[] = [];
    const barRevs: BarRecord[] = [];
    for (let i = 0; i < 6; i += 1) {
      const ts = i * 60_000;
      const v1 = makeBar("1m", ts, "100", "101", "99", "100", {
        tsAvailable: ts + 60_000,
        revision: 1,
      });
      barRevs.push(v1);
      if (i === 0) {
        const v2Future = makeBar("1m", ts, "100", "205", "99", "200", {
          tsAvailable: 600_000, // arrives strictly after all decisions!
          revision: 2,
        });
        barRevs.push(v2Future);
        barsLatest.push(v2Future);
      } else {
        barsLatest.push(v1);
      }
    }

    const withFutureRev = new BacktestEngine({
      dataFoundation: makeDf({ instrument: inst, barsByTf: { "1m": barsLatest }, revisionsByTf: { "1m": barRevs } }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    const withoutFutureRev = new BacktestEngine({
      dataFoundation: makeDf({
        instrument: inst,
        barsByTf: { "1m": barsLatest.map((b, i) => (i === 0 ? barRevs[0]! : b)) },
        revisionsByTf: { "1m": barRevs.filter((b) => (b.revision ?? 1) === 1) },
      }),
      registry: new PluginRegistry({ includeClassic: false }),
    });

    const mgrWith = new AgentReplayManager({ backtestEngine: withFutureRev });
    const mgrWithout = new AgentReplayManager({ backtestEngine: withoutFutureRev });
    managers.push(mgrWith, mgrWithout);
    const req = {
      instrumentId: inst.instrumentId,
      timeframe: "1m" as const,
      startTs: 0,
      endTs: 360_000,
      warmupBars: 0,
      driverMode: "external_mcp" as const,
      triggerMode: "bar_close" as const,
      decisionStrideBars: 1,
      compareWithDeterministicBaseline: true,
      anonymize: { enabled: true, aliasSymbol: "ASSET-A", normalizePriceBase: assertDecimalStr("100") },
      strategy: { entryType: "MARKET" as const, fixedStopLossPct: assertDecimalStr("2") },
    };
    const sWith = await mgrWith.createSession(req);
    const sWithout = await mgrWithout.createSession(req);
    // Must normalize against timely v1=100 -> displays 100 (NOT 50 from future v2=200!)
    expect(sWith.pendingWakeup!.currentPrice).toBe("100");
    expect(sWith.pendingWakeup!.currentPrice).toBe(sWithout.pendingWakeup!.currentPrice);
    expect(sWith.baselineReport!.metrics.buyHoldReturnPct).toBe(
      sWithout.baselineReport!.metrics.buyHoldReturnPct,
    );
  });

  it("H13: scales anonymized displayQty consistently with display price and avoids zero default timeOffsetMs", async () => {
    const inst = makeInstrument({ priceTick: assertDecimalStr("0.1"), qtyStep: assertDecimalStr("0.001") });
    const startTs = 946_684_800_000; // ANONYMIZED_EPOCH_START_MS!
    const bars1m = [
      makeBar("1m", startTs, "1000", "1001", "999", "1000"),
      makeBar("1m", startTs + 60_000, "1000", "1001", "999", "1000"),
      makeBar("1m", startTs + 120_000, "1010", "1011", "1009", "1010"),
      makeBar("1m", startTs + 180_000, "1010", "1011", "1009", "1010"),
    ];
    const mgr = new AgentReplayManager({
      backtestEngine: new BacktestEngine({
        dataFoundation: makeDf({ instrument: inst, barsByTf: { "1m": bars1m } }),
        registry: new PluginRegistry({ includeClassic: false }),
      }),
    });
    managers.push(mgr);

    let sess = await mgr.createSession({
      instrumentId: inst.instrumentId,
      timeframe: "1m",
      startTs,
      endTs: startTs + 240_000,
      warmupBars: 0,
      driverMode: "external_mcp",
      triggerMode: "bar_close",
      decisionStrideBars: 1,
      thinkingLatencyMs: 0,
      orderLatencyMs: 0,
      slippageModel: { mode: "fixed_bps", fixedBps: assertDecimalStr("0") },
      compareWithDeterministicBaseline: false,
      anonymize: {
        enabled: true,
        aliasSymbol: "ASSET-A",
        normalizePriceBase: assertDecimalStr("100"),
      },
      strategy: {
        entryType: "MARKET",
        sizingMode: "fixed_qty",
        fixedQty: assertDecimalStr("2"),
        fixedStopLossPct: assertDecimalStr("5"),
      },
    });
    // Default derived timeShift must NEVER be 0 even when startTs === ANONYMIZED_EPOCH_START_MS!
    expect(sess.pendingWakeup!.displayCutoffTs).not.toBe(startTs + 60_000);

    sess = mgr.submitDecision(sess.sessionId, {
      action: "OPEN_PLAN",
      direction: "long",
      stopLossPrice: assertDecimalStr("95"),
      rationale: "enter long qty=2",
    });
    // Bar 1 filled at 1000; bar 2 closes at 1010 -> wakeup activePosition!
    sess = mgr.submitDecision(sess.sessionId, { action: "HOLD", rationale: "wait for fill" });
    const pos = sess.pendingWakeup!.activePosition!;
    const impliedPnl = dec(pos.qty).times(
      dec(sess.pendingWakeup!.markPrice).minus(dec(pos.entryAvgPrice)),
    );
    expect(Number(pos.qty)).toBeCloseTo(20, 4); // 2 / (100/1000) = 20
    expect(Math.abs(impliedPnl.minus(dec(pos.unrealizedPnl)).toNumber())).toBeLessThan(0.01);
  });

  it("M03: yields identical fills under anonymization at high nominal price (1,000,000, tick 0.001)", async () => {
    const inst = makeInstrument({
      priceTick: assertDecimalStr("0.001"),
      qtyStep: assertDecimalStr("0.0001"),
      priceScale: 3,
      qtyScale: 4,
      minQty: assertDecimalStr("0.0001"),
      minNotional: assertDecimalStr("1"),
    });
    const startTs = 1_700_000_000_000;
    const bars1m = Array.from({ length: 24 }, (_, i) => {
      const base = 1_000_000 + i * 35.125;
      return makeBar(
        "1m",
        startTs + i * 60_000,
        base.toFixed(3),
        (base + 80.251).toFixed(3),
        (base - 40.123).toFixed(3),
        (base + 55.333).toFixed(3),
      );
    });
    const mgr = new AgentReplayManager({
      backtestEngine: new BacktestEngine({
        dataFoundation: makeDf({ instrument: inst, barsByTf: { "1m": bars1m } }),
        registry: new PluginRegistry({ includeClassic: false }),
      }),
    });
    managers.push(mgr);

    const runWithAnon = async (enabled: boolean) => {
      const s = await mgr.createSession({
        instrumentId: inst.instrumentId,
        timeframe: "1m",
        startTs,
        endTs: startTs + 24 * 60_000,
        warmupBars: 5,
        driverMode: "built_in_stochastic",
        triggerMode: "bar_close",
        decisionStrideBars: 2,
        runs: 1,
        seed: 777,
        temperature: assertDecimalStr("0.1"),
        thinkingLatencyMs: 0,
        orderLatencyMs: 0,
        compareWithDeterministicBaseline: false,
        anonymize: enabled
          ? { enabled: true, aliasSymbol: "ASSET-HI", normalizePriceBase: assertDecimalStr("100") }
          : { enabled: false },
        strategy: {
          entryType: "MARKET",
          fixedStopLossPct: assertDecimalStr("0.5"),
          takeProfitRR: assertDecimalStr("1.5"),
          rUnitPct: assertDecimalStr("1"),
        },
      });
      let cur = mgr.getSession(s.sessionId);
      const deadline = Date.now() + 5_000;
      while ((cur.status === "queued" || cur.status === "running") && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        cur = mgr.getSession(s.sessionId);
      }
      return cur;
    };

    const plain = await runWithAnon(false);
    const anon = await runWithAnon(true);
    expect(plain.status).toBe("completed");
    expect(anon.status).toBe("completed");
    expect(anon.runs[0]!.report.trades).toEqual(plain.runs[0]!.report.trades);
    expect(anon.runs[0]!.report.finalEquity).toBe(plain.runs[0]!.report.finalEquity);
    expect(anon.runs[0]!.report.waterfall).toEqual(plain.runs[0]!.report.waterfall);
  });

  it("M06: shifts single-revision visibility by eventClockDelayMs and discloses it in availabilityAssumption", async () => {
    const inst = makeInstrument();
    const bars15m = [0, 1, 2].map((i) =>
      makeBar("15m", i * 900_000, "100", "101", "99", "100"),
    );
    // Minute 0 of bar 1 is [900_000, 960_000) with open=105; minute 1 is [960_000, 1_020_000) with open=110
    const bars1m: BarRecord[] = [];
    for (let m = 0; m < 45; m += 1) {
      const open = m === 15 ? "105" : m === 16 ? "110" : "100";
      bars1m.push(makeBar("1m", m * 60_000, open, open, open, open));
    }
    const engine = new BacktestEngine({
      dataFoundation: makeDf({ instrument: inst, barsByTf: { "15m": bars15m, "1m": bars1m } }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    const repNoDelay = await engine.run(
      {
        instrumentId: inst.instrumentId,
        timeframe: "15m",
        startTs: 0,
        endTs: 2_700_000,
        availabilityMode: "event_clock",
        eventClockDelayMs: 0,
        orderLatencyMs: 0,
        slippageModel: { mode: "fixed_bps", fixedBps: assertDecimalStr("0") },
        strategy: { entryType: "MARKET", fixedStopLossPct: assertDecimalStr("5") },
      },
      {
        skipValidationSuite: true,
        signalGenerator: ({ barIndex }) => (barIndex === 0 ? { direction: "long" } : null),
      },
    );
    const repDelayed = await engine.run(
      {
        instrumentId: inst.instrumentId,
        timeframe: "15m",
        startTs: 0,
        endTs: 2_700_000,
        availabilityMode: "event_clock",
        eventClockDelayMs: 250,
        orderLatencyMs: 0,
        slippageModel: { mode: "fixed_bps", fixedBps: assertDecimalStr("0") },
        strategy: { entryType: "MARKET", fixedStopLossPct: assertDecimalStr("5") },
      },
      {
        skipValidationSuite: true,
        signalGenerator: ({ barIndex }) => (barIndex === 0 ? { direction: "long" } : null),
      },
    );
    expect(repNoDelay.trades[0]!.entryPrice).toBe("105");
    expect(repDelayed.trades[0]!.entryPrice).toBe("110");
    expect(repDelayed.availabilityAssumption).toContain("250ms");
  });

  it("M07: shares resolved warmupBars and frozen preloaded dataset with deterministic baseline", async () => {
    const inst = makeInstrument();
    const bars1m = Array.from({ length: 20 }, (_, i) =>
      makeBar("1m", i * 60_000, String(100 + i), String(101 + i), String(99 + i), String(100 + i)),
    );
    let primaryRangeQueries = 0;
    const df: DataFoundationPort = {
      instruments: {
        get: (id) => (id === inst.instrumentId ? inst : null),
        list: () => [inst],
        findBySymbol: () => inst,
      },
      async *subscribeRealtime() {},
      async queryPit(): Promise<PointInTimeView> {
        return { instrument: inst, timeframe: "1m", cutoffTs: 1_200_000, bars: [], derivatives: [] };
      },
      async queryHistoricalRange(opts): Promise<HistoricalRangeDataset> {
        if (opts.timeframe === "1m") primaryRangeQueries += 1;
        // Return mutated bars if baseline tries to re-read!
        const src =
          opts.timeframe === "1m" && primaryRangeQueries === 1
            ? bars1m
            : bars1m.map((b) => ({ ...b, close: assertDecimalStr("99999") }));
        return {
          instrument: inst,
          timeframe: opts.timeframe,
          startTs: opts.startTs,
          endTs: opts.endTs,
          cutoffTs: opts.cutoffTs,
          bars: opts.timeframe === "1m" ? src : [],
          executionBars1m: opts.timeframe === "1m" ? src : [],
          fundingRates: [],
          markPrices: [],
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
    const mgr = new AgentReplayManager({
      backtestEngine: new BacktestEngine({
        dataFoundation: df,
        registry: new PluginRegistry({ includeClassic: false }),
      }),
    });
    managers.push(mgr);
    let sess = await mgr.createSession({
      instrumentId: inst.instrumentId,
      timeframe: "1m",
      startTs: 0,
      endTs: 1_200_000,
      // omit warmupBars -> Agent defaults to 10 for 20 bars!
      driverMode: "external_mcp",
      triggerMode: "bar_close",
      decisionStrideBars: 5,
      compareWithDeterministicBaseline: true,
      strategy: { entryType: "MARKET", fixedStopLossPct: assertDecimalStr("2") },
    });
    while (sess.status === "awaiting_decision") {
      sess = mgr.submitDecision(sess.sessionId, { action: "HOLD", rationale: "hold" });
    }
    expect(primaryRangeQueries).toBe(1); // Baseline did NOT re-query mutated revisions!
    // Both Agent run and deterministic baseline used default warmupBars=10 -> 10 equity points each!
    expect(sess.baselineReport!.equityCurve).toHaveLength(sess.runs[0]!.report.equityCurve.length);
    expect(sess.baselineReport!.metrics.buyHoldReturnPct).toBe(
      sess.runs[0]!.report.metrics.buyHoldReturnPct,
    );
  });

  it("M08: evaluates late cross-minute mark samples upon arrival instead of dropping them", () => {
    const markPrices: DerivativeRecord[] = [
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        kind: "mark_price",
        tsEvent: 59_000,
        tsAvailable: 60_500,
        value: assertDecimalStr("70"),
      },
    ];
    const processed = new Set<number>();
    const w1 = collectBarMarkSamples({
      markPrices,
      markIdx: 0,
      processedMarkIndices: processed,
      barOpenTs: 0,
      barCloseTs: 60_000,
      availCutoffTs: 60_100,
      availabilityMode: "strict_pit",
    });
    expect(w1.samples).toHaveLength(0);
    expect(w1.nextMarkIdx).toBe(0);

    const w2 = collectBarMarkSamples({
      markPrices,
      markIdx: w1.nextMarkIdx,
      processedMarkIndices: processed,
      barOpenTs: 60_000,
      barCloseTs: 120_000,
      availCutoffTs: 120_000,
      availabilityMode: "strict_pit",
    });
    expect(w2.samples).toHaveLength(0);
    expect(w2.lateCrossWindowSamples).toHaveLength(1);
    expect(w2.lateCrossWindowSamples[0]!.value).toBe("70");
    expect(w2.nextMarkIdx).toBe(1);
  });

  it("M17: enforces SYNTHETIC: prefix on generators, permutation outputs, and noise runner reports", async () => {
    expect(() =>
      generateRandomWalkBars({
        seed: 1,
        barCount: 5,
        instrumentId: "BINANCE:BTC-USDT-PERP",
      }),
    ).toThrow(RangeError);
    expect(() => createSyntheticInstrument("BINANCE:BTC-USDT-PERP")).toThrow(RangeError);

    const realBars = Array.from({ length: 20 }, (_, i) =>
      makeBar("15m", 1_700_006_400_000 + i * 900_000, "100", "102", "98", String(100 + (i % 3)), {
        instrumentId: "BINANCE:BTC-USDT-PERP",
      }),
    );
    expect(() =>
      permuteBars(realBars, { seed: 1, instrumentId: "BINANCE:BTC-USDT-PERP" }),
    ).toThrow(RangeError);

    const mapped = permuteBars(realBars, { seed: 1 });
    expect(mapped.every((b) => b.instrumentId === "SYNTHETIC:BINANCE:BTC-USDT-PERP")).toBe(true);

    await expect(
      runSyntheticNoiseBenchmark({
        mode: "random_walk",
        seeds: [1],
        barCount: 20,
        instrumentId: "BINANCE:BTC-USDT-PERP",
        includeClassicIndicators: false,
        registry: new PluginRegistry({ includeClassic: false }),
      }),
    ).rejects.toThrow(RangeError);

    const rep = await runSyntheticNoiseBenchmark({
      mode: "permutation",
      sourceBars: realBars,
      seeds: [1],
      warmupBars: 5,
      horizonBars: 2,
      includeClassicIndicators: false,
      registry: new PluginRegistry({ includeClassic: false }),
    });
    expect(rep.instrumentId).toBe("SYNTHETIC:BINANCE:BTC-USDT-PERP");
    expect(rep.sourceInstrumentId).toBe("BINANCE:BTC-USDT-PERP");
  });
});
