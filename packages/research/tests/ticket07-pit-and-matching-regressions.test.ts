import { afterEach, describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type DataFoundationPort,
  type DerivativeRecord,
  type ExecutionOrder,
  type HistoricalRangeDataset,
  type HistoricalRangeQueryOptions,
  type Instrument,
  type PitQueryOptions,
  type PointInTimeView,
} from "@talaria/types";
import { PluginRegistry, TwoPhaseLedger, createDefaultSubAccountConfig, dec } from "@talaria/core";
import {
  AgentReplayManager,
  BacktestEngine,
  BacktestMatchingAdapter,
  PitBarTimeline,
  StrictPitUnverifiableError,
  WaterfallIdentityError,
  aggregateSyntheticBars,
  computeSixDimWaterfall,
  decideBuiltInStochastic,
  generateRandomWalkBars,
} from "../src/index.js";
import {
  STRICT_PIT_REALTIME_GRACE_MS,
  applyFundingSettlementWindow,
} from "../src/backtest/backtest-engine.js";

const managers: AgentReplayManager[] = [];

afterEach(async () => {
  while (managers.length > 0) {
    await managers.pop()?.dispose();
  }
});

function makeInstrument(overrides?: { readonly instrumentId?: string; readonly priceTick?: string }): Instrument {
  return {
    instrumentId: overrides?.instrumentId ?? "BINANCE:BTC-USDT-PERP",
    venue: "binance",
    symbol: "BTC/USDT:USDT",
    baseAsset: "BTC",
    quoteAsset: "USDT",
    contractType: "perpetual",
    priceTick: assertDecimalStr(overrides?.priceTick ?? "0.1"),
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

function makeBar(
  tf: BarRecord["timeframe"],
  tsEvent: number,
  open: string,
  high: string,
  low: string,
  close: string,
  overrides?: {
    readonly instrumentId?: string;
    readonly tsAvailable?: number;
    readonly sourceTsAvailable?: number;
    readonly revision?: number;
  },
): BarRecord {
  const stepMs = tf === "1m" ? 60_000 : tf === "15m" ? 900_000 : tf === "1h" ? 3_600_000 : 14_400_000;
  return {
    instrumentId: overrides?.instrumentId ?? "BINANCE:BTC-USDT-PERP",
    timeframe: tf,
    tsEvent,
    tsAvailable: overrides?.tsAvailable ?? tsEvent + stepMs,
    ...(overrides?.sourceTsAvailable !== undefined
      ? { sourceTsAvailable: overrides.sourceTsAvailable }
      : {}),
    open: assertDecimalStr(open),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("100"),
    isClosed: true,
    ...(overrides?.revision !== undefined ? { revision: overrides.revision } : {}),
  };
}

function makeMultiTfDf(params: {
  readonly instrument: Instrument;
  readonly barsByTf: Readonly<Partial<Record<BarRecord["timeframe"], readonly BarRecord[]>>>;
  readonly revisionsByTf?: Readonly<Partial<Record<BarRecord["timeframe"], readonly BarRecord[]>>>;
  readonly fundingRates?: readonly DerivativeRecord[];
  readonly markPrices?: readonly DerivativeRecord[];
  readonly onRangeQuery?: (opts: HistoricalRangeQueryOptions) => void;
}): DataFoundationPort {
  const {
    instrument,
    barsByTf,
    revisionsByTf = {},
    fundingRates = [],
    markPrices = [],
    onRangeQuery,
  } = params;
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
      const latestByTs = new Map<number, BarRecord>();
      for (const b of src) {
        if (b.tsAvailable > opts.cutoffTs) continue;
        if (opts.maxEventTs !== undefined && b.tsEvent > opts.maxEventTs) continue;
        const prev = latestByTs.get(b.tsEvent);
        if (
          !prev ||
          b.tsAvailable > prev.tsAvailable ||
          (b.tsAvailable === prev.tsAvailable && (b.revision ?? 1) >= (prev.revision ?? 1))
        ) {
          latestByTs.set(b.tsEvent, b);
        }
      }
      const ordered = Array.from(latestByTs.values())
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
      return {
        instrument,
        timeframe: opts.timeframe,
        startTs: opts.startTs,
        endTs: opts.endTs,
        cutoffTs: opts.cutoffTs,
        bars: primary.filter(
          (b) => b.tsEvent >= opts.startTs && b.tsEvent <= opts.endTs && b.tsAvailable <= opts.cutoffTs,
        ),
        ...(revs
          ? {
              barRevisions: revs.filter(
                (b) =>
                  b.tsEvent >= opts.startTs && b.tsEvent <= opts.endTs && b.tsAvailable <= opts.cutoffTs,
              ),
            }
          : {}),
        executionBars1m: bars1m.filter(
          (b) => b.tsEvent >= opts.startTs && b.tsEvent <= opts.endTs && b.tsAvailable <= opts.cutoffTs,
        ),
        ...(revisionsByTf["1m"]
          ? {
              executionBarRevisions1m: revisionsByTf["1m"].filter(
                (b) =>
                  b.tsEvent >= opts.startTs &&
                  b.tsEvent <= opts.endTs &&
                  (opts.useSourceTsAvailable
                    ? (b.sourceTsAvailable ?? b.tsAvailable) <= opts.cutoffTs
                    : b.tsAvailable <= opts.cutoffTs),
              ),
            }
          : {}),
        fundingRates: fundingRates.filter((d) => d.tsAvailable <= opts.cutoffTs),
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

describe("Ticket 07 regressions: PIT timeline, dual modes, honest matching, Decimal math, waterfall & synthetic guard", () => {
  it("deduplicates out-of-order PitBarTimeline batch (2,3,1),(1,4,1),(1,5,2) identically across single-jump, stepped, and rewound queries", () => {
    const revA = makeBar("1m", 2, "100", "101", "99", "100", { tsAvailable: 3, revision: 1 });
    const revB = makeBar("1m", 1, "200", "201", "199", "200", { tsAvailable: 4, revision: 1 });
    const revC = makeBar("1m", 1, "200", "205", "199", "204", { tsAvailable: 5, revision: 2 });

    const expectedKey = (bars: readonly BarRecord[]) =>
      bars.map((b) => [b.tsEvent, b.tsAvailable, b.revision ?? 1]);

    const tJump = new PitBarTimeline([revA, revC], [revA, revB, revC]);
    const jumpAt5 = tJump.getVisibleBarsUpTo(5);
    expect(expectedKey(jumpAt5)).toEqual([
      [1, 5, 2],
      [2, 3, 1],
    ]);

    const tStep = new PitBarTimeline([revA, revC], [revA, revB, revC]);
    expect(expectedKey(tStep.getVisibleBarsUpTo(3))).toEqual([[2, 3, 1]]);
    expect(expectedKey(tStep.getVisibleBarsUpTo(4))).toEqual([
      [1, 4, 1],
      [2, 3, 1],
    ]);
    const stepAt5 = tStep.getVisibleBarsUpTo(5);
    expect(expectedKey(stepAt5)).toEqual(expectedKey(jumpAt5));

    // Rewind below 5 and re-query 5 -> still identical
    expect(expectedKey(tStep.getVisibleBarsUpTo(3))).toEqual([[2, 3, 1]]);
    expect(expectedKey(tStep.getVisibleBarsUpTo(5))).toEqual(expectedKey(jumpAt5));
  });

  it("loads native HTF bars including pre-startTs warmup and respects delayed HTF revisions in AgentReplay", async () => {
    const inst = makeInstrument();
    const htfMs = 4 * 3_600_000;
    const h1Ms = 3_600_000;
    const startTs = 1_700_006_400_000; // aligned 4h boundary

    // 10 native 4h warmup bars BEFORE startTs + 2 native 4h bars during session
    const htfBars: BarRecord[] = [];
    for (let k = -10; k < 2; k += 1) {
      const px = String(50_000 + k * 200);
      htfBars.push(makeBar("4h", startTs + k * htfMs, px, String(Number(px) + 300), String(Number(px) - 300), String(Number(px) + 150)));
    }
    const htfRevisions: BarRecord[] = htfBars.slice();
    // Replace bar k=0 with a rev 1 visible before close and delayed rev 2 with unmistakable close 99999 after close
    const k0Idx = htfBars.findIndex((b) => b.tsEvent === startTs);
    const k0Rev1 = makeBar("4h", startTs, "50000", "50300", "49700", "50150", {
      tsAvailable: startTs + htfMs - 1_000,
      revision: 1,
    });
    const k0Rev2 = makeBar("4h", startTs, "50000", "50300", "49700", "99999", {
      tsAvailable: startTs + htfMs + 2 * h1Ms,
      revision: 2,
    });
    htfBars[k0Idx] = k0Rev2;
    htfRevisions[k0Idx] = k0Rev1;
    htfRevisions.push(k0Rev2);

    const bars1h: BarRecord[] = [];
    for (let i = 0; i < 8; i += 1) {
      const px = String(50_100 + i * 50);
      bars1h.push(makeBar("1h", startTs + i * h1Ms, px, String(Number(px) + 80), String(Number(px) - 80), px));
    }

    const df = makeMultiTfDf({
      instrument: inst,
      barsByTf: { "1h": bars1h, "4h": htfBars },
      revisionsByTf: { "4h": htfRevisions },
    });
    const engine = new BacktestEngine({
      dataFoundation: df,
      registry: new PluginRegistry({ includeClassic: false }),
    });
    const manager = new AgentReplayManager({ backtestEngine: engine });
    managers.push(manager);

    const sess = await manager.createSession({
      instrumentId: inst.instrumentId,
      timeframe: "1h",
      startTs,
      endTs: startTs + 8 * h1Ms,
      warmupBars: 3, // bar 3 closes at startTs + 4h (k=0 close)
      driverMode: "external_mcp",
      triggerMode: "bar_close",
      decisionStrideBars: 1,
      thinkingLatencyMs: 0,
      orderLatencyMs: 0,
      compareWithDeterministicBaseline: false,
      strategy: { entryType: "MARKET", fixedStopLossPct: assertDecimalStr("2"), takeProfitRR: assertDecimalStr("2") },
    });
    expect(sess.status).toBe("awaiting_decision");
    // Must include pre-startTs native 4h warmup bars (10 prior + k=0 = 11) and see rev 1 (50150), NOT rev 2 (99999)!
    expect(sess.pendingWakeup!.higherTfBars?.length).toBe(11);
    expect(sess.pendingWakeup!.higherTfBars!.at(-1)!.close).toBe("50150");
    expect(JSON.stringify(sess.pendingWakeup)).not.toContain("99999");

    // Advance past bar 4 (startTs+5h) to bar 5 close (startTs+6h === k0Rev2.tsAvailable)
    let cur = manager.submitDecision(sess.sessionId, { action: "HOLD", rationale: "wait 1" });
    expect(cur.pendingWakeup!.higherTfBars!.at(-1)!.close).toBe("50150");
    cur = manager.submitDecision(cur.sessionId, { action: "HOLD", rationale: "wait 2" });
    expect(cur.pendingWakeup!.higherTfBars!.at(-1)!.close).toBe("99999");
  });

  it("enforces event_clock disclosure and strict_pit rejection/per-minute visibility/no MAX_SAFE_INTEGER or terminal close override", async () => {
    const inst = makeInstrument();
    const t0 = Date.UTC(2025, 0, 1, 0, 0, 0);
    const step15m = 900_000;
    const downloadTs = Date.UTC(2026, 6, 1, 0, 0, 0);

    // 1. Historical download (2025 bars downloaded in 2026)
    const queriesSeen: HistoricalRangeQueryOptions[] = [];
    const backfillBars = [0, 1, 2, 3].map((i) =>
      makeBar("15m", t0 + i * step15m, "50000", "50200", "49800", String(50_000 + i * 100), {
        tsAvailable: downloadTs,
        revision: 1,
      }),
    );
    const dfBackfill = makeMultiTfDf({
      instrument: inst,
      barsByTf: { "15m": backfillBars },
      onRangeQuery: (opts) => queriesSeen.push(opts),
    });
    const engineBackfill = new BacktestEngine({
      dataFoundation: dfBackfill,
      registry: new PluginRegistry({ includeClassic: false }),
    });

    // event_clock succeeds & discloses availabilityMode/availabilityAssumption
    const ecRep = await engineBackfill.run(
      {
        instrumentId: inst.instrumentId,
        timeframe: "15m",
        startTs: t0,
        endTs: t0 + 4 * step15m,
        availabilityMode: "event_clock",
        orderLatencyMs: 0,
        strategy: { entryType: "MARKET", fixedStopLossPct: assertDecimalStr("2"), takeProfitRR: assertDecimalStr("2") },
      },
      { skipValidationSuite: true, signalGenerator: ({ barIndex }) => (barIndex === 0 ? { direction: "long" } : null) },
    );
    expect(ecRep.availabilityMode).toBe("event_clock");
    expect(ecRep.availabilityAssumption).toContain("event_clock");
    expect(ecRep.trades).toHaveLength(1);

    // strict_pit fails explicitly with STRICT_PIT_UNVERIFIABLE and NEVER passes MAX_SAFE_INTEGER
    queriesSeen.length = 0;
    await expect(
      engineBackfill.run(
        {
          instrumentId: inst.instrumentId,
          timeframe: "15m",
          startTs: t0,
          endTs: t0 + 4 * step15m,
          availabilityMode: "strict_pit",
          orderLatencyMs: 0,
          strategy: { entryType: "MARKET", fixedStopLossPct: assertDecimalStr("2"), takeProfitRR: assertDecimalStr("2") },
        },
        { skipValidationSuite: true },
      ),
    ).rejects.toThrow(StrictPitUnverifiableError);
    expect(queriesSeen.length).toBeGreaterThan(0);
    expect(queriesSeen.every((q) => q.cutoffTs === t0 + 4 * step15m + STRICT_PIT_REALTIME_GRACE_MS)).toBe(true);

    // AgentReplayManager also fails explicitly (not silent 0-trade completed) in strict_pit
    const mgrBackfill = new AgentReplayManager({ backtestEngine: engineBackfill });
    managers.push(mgrBackfill);
    const failedSess = await mgrBackfill.createSession({
      instrumentId: inst.instrumentId,
      timeframe: "15m",
      startTs: t0,
      endTs: t0 + 4 * step15m,
      driverMode: "external_mcp",
      availabilityMode: "strict_pit",
      compareWithDeterministicBaseline: true,
      strategy: { entryType: "MARKET", fixedStopLossPct: assertDecimalStr("2") },
    });
    expect(failedSess.status).toBe("failed");
    expect(failedSess.error).toContain("STRICT_PIT_UNVERIFIABLE");
    expect(failedSess.availabilityMode).toBe("strict_pit");
    expect(failedSess.availabilityAssumption).toContain("strict_pit");

    // 2. Bars downloaded right at endTs (tsAvailable === endTs, so cutoffTs=endTs returns them, yet earlier bars exceed grace!)
    const endTs = t0 + 4 * step15m;
    const endTsDownloadBars = [0, 1, 2, 3].map((i) =>
      makeBar("15m", t0 + i * step15m, "50000", "50200", "49800", "50000", {
        tsAvailable: endTs,
        revision: 1,
      }),
    );
    const engineEndDl = new BacktestEngine({
      dataFoundation: makeMultiTfDf({ instrument: inst, barsByTf: { "15m": endTsDownloadBars } }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    await expect(
      engineEndDl.run(
        {
          instrumentId: inst.instrumentId,
          timeframe: "15m",
          startTs: t0,
          endTs,
          availabilityMode: "strict_pit",
          strategy: { entryType: "MARKET", fixedStopLossPct: assertDecimalStr("2") },
        },
        { skipValidationSuite: true },
      ),
    ).rejects.toThrow(/STRICT_PIT_UNVERIFIABLE/);

    // 3. Real-time recorded bars with sourceTsAvailable inside grace + 1m sub-bar coverage:
    //    (a) a single late-only 1m bar exceeding grace MUST fail STRICT_PIT_UNVERIFIABLE;
    //    (b) full 60x 1m coverage with timely v1 + late v2 crash (sourceTsAvailable > ebClose + 60s)
    //        succeeds, serves v1, and never leaks the late v2 crash!
    const live15m = [0, 1, 2, 3].map((i) =>
      makeBar("15m", t0 + i * step15m, "50000", "50100", "49900", "50000", {
        tsAvailable: t0 + (i + 1) * step15m,
        sourceTsAvailable: t0 + (i + 1) * step15m - 10,
      }),
    );
    const delayedOnly1m = [
      makeBar("1m", t0 + step15m, "50000", "50050", "48000", "50000", {
        tsAvailable: t0 + 2 * step15m - 1_000,
        sourceTsAvailable: t0 + step15m + 121_000, // strictly > ebClose + 60s grace
      }),
    ];
    const engineDelayedOnly = new BacktestEngine({
      dataFoundation: makeMultiTfDf({ instrument: inst, barsByTf: { "15m": live15m, "1m": delayedOnly1m } }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    await expect(
      engineDelayedOnly.run(
        {
          instrumentId: inst.instrumentId,
          timeframe: "15m",
          startTs: t0,
          endTs,
          availabilityMode: "strict_pit",
          orderLatencyMs: 0,
          strategy: { entryType: "MARKET", fixedStopLossPct: assertDecimalStr("2"), takeProfitRR: assertDecimalStr("2") },
        },
        { skipValidationSuite: true },
      ),
    ).rejects.toThrow(/STRICT_PIT_UNVERIFIABLE/);

    const live1mLatest: BarRecord[] = [];
    const live1mRevs: BarRecord[] = [];
    for (let m = 0; m < 60; m += 1) {
      const mTs = t0 + m * 60_000;
      const mClose = mTs + 60_000;
      const v1 = makeBar("1m", mTs, "50000", "50050", "49950", "50000", {
        tsAvailable: mClose + 100,
        sourceTsAvailable: mClose - 10,
        revision: 1,
      });
      live1mRevs.push(v1);
      if (m === 15) {
        const v2Crash = makeBar("1m", mTs, "50000", "50050", "48000", "50000", {
          tsAvailable: mClose + 122_000,
          sourceTsAvailable: mClose + 121_000,
          revision: 2,
        });
        live1mRevs.push(v2Crash);
        live1mLatest.push(v2Crash);
      } else {
        live1mLatest.push(v1);
      }
    }
    const engineLive = new BacktestEngine({
      dataFoundation: makeMultiTfDf({
        instrument: inst,
        barsByTf: { "15m": live15m, "1m": live1mLatest },
        revisionsByTf: { "1m": live1mRevs },
      }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    const spRep = await engineLive.run(
      {
        instrumentId: inst.instrumentId,
        timeframe: "15m",
        startTs: t0,
        endTs,
        availabilityMode: "strict_pit",
        orderLatencyMs: 0,
        strategy: { entryType: "MARKET", fixedStopLossPct: assertDecimalStr("2"), takeProfitRR: assertDecimalStr("2") },
      },
      {
        skipValidationSuite: true,
        signalGenerator: ({ barIndex }) => (barIndex === 0 ? { direction: "long" } : null),
      },
    );
    expect(spRep.availabilityMode).toBe("strict_pit");
    expect(spRep.trades).toHaveLength(1);
    expect(spRep.trades[0]!.exitReason).toBe("END_OF_BACKTEST"); // late v2 crash did NOT evict timely v1!

    // 4. Apples-to-apples AgentReplay vs deterministic baseline share exact availabilityMode
    const mgrLive = new AgentReplayManager({ backtestEngine: engineLive });
    managers.push(mgrLive);
    const liveSess = await mgrLive.createSession({
      instrumentId: inst.instrumentId,
      timeframe: "15m",
      startTs: t0,
      endTs,
      warmupBars: 0,
      driverMode: "external_mcp",
      triggerMode: "bar_close",
      decisionStrideBars: 1,
      thinkingLatencyMs: 0,
      orderLatencyMs: 0,
      availabilityMode: "strict_pit",
      compareWithDeterministicBaseline: true,
      strategy: { entryType: "MARKET", fixedStopLossPct: assertDecimalStr("2"), takeProfitRR: assertDecimalStr("2") },
    });
    expect(liveSess.status).toBe("awaiting_decision");
    expect(liveSess.baselineReport?.availabilityMode).toBe("strict_pit");
    expect(liveSess.availabilityMode).toBe("strict_pit");
  });

  it("does not mutate OHLC copies or re-match unrelated resting LIMIT orders during coarse-bar newly-armed stop recheck", () => {
    const inst = makeInstrument();
    const matcher = new BacktestMatchingAdapter({
      slippageModel: { mode: "fixed_bps", fixedBps: assertDecimalStr("0") },
    });
    const makeOrd = (partial: Partial<ExecutionOrder> & Pick<ExecutionOrder, "orderId" | "roundId" | "side" | "type" | "purpose">): ExecutionOrder => ({
      clientOrderId: `c-${partial.orderId}`,
      subAccountId: "bt",
      instrumentId: inst.instrumentId,
      requestedQty: assertDecimalStr("0.1"),
      filledQty: assertDecimalStr("0"),
      fee: assertDecimalStr("0"),
      feeAsset: "USDT",
      reduceOnly: partial.purpose === "HARD_STOP" || partial.purpose === "TRAILING_STOP",
      postOnly: false,
      status: "OPEN",
      createdTs: 0,
      updatedTs: 0,
      ...partial,
    });

    // Newly armed stop on round-A and an unrelated resting LIMIT order on round-B (price 49900 would falsely match a mutated bar!)
    matcher.submitOrder({
      order: makeOrd({
        orderId: "sl-A",
        roundId: "round-A",
        side: "SELL",
        type: "STOP_MARKET",
        purpose: "HARD_STOP",
        stopPrice: assertDecimalStr("49000"),
      }),
      eligibleTs: 1_000,
      signalRefPrice: assertDecimalStr("49000"),
    });
    matcher.submitOrder({
      order: makeOrd({
        orderId: "lim-B",
        roundId: "round-B",
        side: "BUY",
        type: "LIMIT",
        purpose: "ENTRY",
        price: assertDecimalStr("49500"),
      }),
      eligibleTs: 1_000,
      signalRefPrice: assertDecimalStr("49500"),
    });

    const bar = makeBar("4h", 1_000, "50000", "50100", "48500", "48600");
    const stopFill = matcher.evaluateNewlyArmedStopOnBar({
      roundId: "round-A",
      bar,
      barCloseTs: 1_000 + 14_400_000,
      instrument: inst,
      purposes: ["HARD_STOP"],
    });
    expect(stopFill?.order.orderId).toBe("sl-A");
    expect(stopFill?.fillPrice).toBe("49000");
    // Unrelated round-B resting LIMIT order MUST still be resting untouched!
    expect(matcher.listOpenOrders("round-B")).toHaveLength(1);
    expect(matcher.listOpenOrders("round-A")).toHaveLength(0);
  });

  it("defers mid-bar arrivals (barOpen < eligibleTs <= barCloseTs) for all order types in BacktestMatchingAdapter", () => {
    const inst = makeInstrument();
    const bar0 = makeBar("1m", 60_000, "50000", "51000", "49000", "50500"); // [60_000, 120_000)
    const bar1 = makeBar("1m", 120_000, "50600", "50650", "50550", "50600"); // [120_000, 180_000)

    const orders: Array<ExecutionOrder> = [
      {
        orderId: "mkt",
        clientOrderId: "c-mkt",
        subAccountId: "bt",
        roundId: "r-mkt",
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
        createdTs: 60_500,
        updatedTs: 60_500,
      },
      {
        orderId: "lim",
        clientOrderId: "c-lim",
        subAccountId: "bt",
        roundId: "r-lim",
        instrumentId: inst.instrumentId,
        side: "BUY",
        type: "LIMIT",
        purpose: "ENTRY",
        status: "OPEN",
        price: assertDecimalStr("49200"),
        requestedQty: assertDecimalStr("0.1"),
        filledQty: assertDecimalStr("0"),
        fee: assertDecimalStr("0"),
        feeAsset: "USDT",
        reduceOnly: false,
        postOnly: false,
        createdTs: 60_500,
        updatedTs: 60_500,
      },
      {
        orderId: "stp",
        clientOrderId: "c-stp",
        subAccountId: "bt",
        roundId: "r-stp",
        instrumentId: inst.instrumentId,
        side: "BUY",
        type: "STOP_MARKET",
        purpose: "ENTRY",
        status: "OPEN",
        stopPrice: assertDecimalStr("50800"),
        requestedQty: assertDecimalStr("0.1"),
        filledQty: assertDecimalStr("0"),
        fee: assertDecimalStr("0"),
        feeAsset: "USDT",
        reduceOnly: false,
        postOnly: false,
        createdTs: 60_500,
        updatedTs: 60_500,
      },
    ];

    const matcher = new BacktestMatchingAdapter({
      slippageModel: { mode: "fixed_bps", fixedBps: assertDecimalStr("0") },
    });
    for (const order of orders) {
      matcher.submitOrder({
        order,
        eligibleTs: 60_500, // strictly mid-bar inside [60_000, 120_000)
        signalRefPrice: assertDecimalStr("50000"),
      });
    }

    const r0 = matcher.processExecutionBar({ bar: bar0, barCloseTs: 120_000, instrument: inst });
    expect(r0.fills).toHaveLength(0);
    expect(r0.rejections).toHaveLength(0);

    const r1 = matcher.processExecutionBar({ bar: bar1, barCloseTs: 180_000, instrument: inst });
    // Only MARKET fills at bar1.open (50600); pre-arrival low 49000 / high 51000 from bar0 did NOT fill lim/stp!
    expect(r1.fills.map((f) => [f.order.orderId, f.fillPrice])).toEqual([["mkt", "50600"]]);
    expect(matcher.listOpenOrders().map((p) => p.order.orderId).sort()).toEqual(["lim", "stp"]);
  });

  it("enforces funding visibility (retaining delayed records) and uses mark price observable at settlement time", () => {
    const ledger = new TwoPhaseLedger({ dbPath: ":memory:" });
    try {
      const subAccount = createDefaultSubAccountConfig("bt-fund", 1_000, {
        mode: "backtest",
        venue: "binance",
        quoteAsset: "USDT",
        initialBalance: assertDecimalStr("10000"),
      });
      ledger.ensureSubAccount(subAccount);
      ledger.saveRound(
        {
          roundId: "r-1",
          subAccountId: subAccount.subAccountId,
          instrumentId: "BINANCE:BTC-USDT-PERP",
          direction: "long",
          status: "ACTIVE_PROTECTED",
          mode: "backtest",
          marginMode: "isolated",
          leverage: 10,
          plannedEntryPrice: assertDecimalStr("50000"),
          entryAvgPrice: assertDecimalStr("50000"),
          initialStopLossPrice: assertDecimalStr("48000"),
          stopLossPrice: assertDecimalStr("48000"),
          takeProfitTargets: [],
          currentQty: assertDecimalStr("0.1"),
          peakQty: assertDecimalStr("0.1"),
          lastEntrySliceQty: assertDecimalStr("0.1"),
          addOnCount: 0,
          interventionCount: 0,
          lockedMargin: assertDecimalStr("500"),
          plannedRiskAmount: assertDecimalStr("200"),
          initialRiskAmount: assertDecimalStr("200"),
          unrealizedPnl: assertDecimalStr("0"),
          realizedPnl: assertDecimalStr("0"),
          totalFees: assertDecimalStr("0"),
          slippageCost: assertDecimalStr("0"),
          latencyDriftCost: assertDecimalStr("0"),
          netFunding: assertDecimalStr("0"),
          liquidationPenalty: assertDecimalStr("0"),
          complianceStatus: "COMPLIANT",
          ledgerSeq: 1,
          openedTs: 1_000,
          firstFillTs: 1_000,
          source: "SCRIPT",
        },
        1_000,
      );

      const fundingRates: DerivativeRecord[] = [
        {
          instrumentId: "BINANCE:BTC-USDT-PERP",
          kind: "funding_rate",
          granularity: "settlement",
          tsEvent: 2_000,
          tsAvailable: 5_000, // delayed! Not visible at cutoff 3_000, visible at 6_000
          value: assertDecimalStr("0.001"),
        },
      ];
      const markPrices: DerivativeRecord[] = [
        {
          instrumentId: "BINANCE:BTC-USDT-PERP",
          kind: "mark_price",
          tsEvent: 2_000,
          tsAvailable: 2_000,
          value: assertDecimalStr("40000"), // observable at settlement 2_000
        },
        {
          instrumentId: "BINANCE:BTC-USDT-PERP",
          kind: "mark_price",
          tsEvent: 6_000,
          tsAvailable: 6_000,
          value: assertDecimalStr("80000"), // later sample MUST NOT be used!
        },
      ];
      const processed = new Set<number>();

      const early = applyFundingSettlementWindow({
        ledger,
        subAccount,
        fundingRates,
        fundingIdx: 0,
        maxTs: 3_000,
        settleTs: 3_000,
        settleCutoffTs: 3_000,
        latestMarkPrice: assertDecimalStr("80000"),
        transferIdPrefix: "btfund",
        availabilityMode: "strict_pit",
        markPrices,
        markWindowStartTs: 2_000,
        fallbackMarkPrice: assertDecimalStr("80000"),
        processedFundingIndices: processed,
      });
      expect(early.netFundingDelta.toString()).toBe("0");
      expect(early.nextFundingIdx).toBe(0); // NOT dropped!

      const later = applyFundingSettlementWindow({
        ledger,
        subAccount,
        fundingRates,
        fundingIdx: early.nextFundingIdx,
        maxTs: 6_000,
        settleTs: 6_000,
        settleCutoffTs: 6_000,
        latestMarkPrice: assertDecimalStr("80000"),
        transferIdPrefix: "btfund",
        availabilityMode: "strict_pit",
        markPrices,
        markWindowStartTs: 2_000,
        fallbackMarkPrice: assertDecimalStr("80000"),
        processedFundingIndices: processed,
      });
      // 0.1 * 40000 * 0.001 = 4 -> long pays -4 (NOT -8 from later 80000 mark!)
      expect(later.netFundingDelta.toString()).toBe("-4");
      expect(later.nextFundingIdx).toBe(1);
    } finally {
      ledger.close();
    }
  });

  it("evaluates sub-bar mark_price samples in chronological order so recovery or later-armed stop cannot mask early liquidation", async () => {
    const inst = makeInstrument();
    const baseTs = 1_700_000_400_000;
    const bars15m = [
      makeBar("15m", baseTs, "50000", "50100", "49900", "50000"),
      makeBar("15m", baseTs + 900_000, "50000", "50050", "49950", "50000"), // entry fills @ 50000
      makeBar("15m", baseTs + 1_800_000, "49500", "50100", "49400", "50000"), // bar 2: early mark breaches, later mark recovers!
    ];
    const markPrices: DerivativeRecord[] = [
      {
        instrumentId: inst.instrumentId,
        kind: "mark_price",
        tsEvent: baseTs + 1_810_000,
        tsAvailable: baseTs + 1_810_000,
        value: assertDecimalStr("45000"), // breaches 20x liqPx (~47800) FIRST
      },
      {
        instrumentId: inst.instrumentId,
        kind: "mark_price",
        tsEvent: baseTs + 1_850_000,
        tsAvailable: baseTs + 1_850_000,
        value: assertDecimalStr("50000"), // recovers later -> must NOT overwrite the earlier breach!
      },
    ];
    const engine = new BacktestEngine({
      dataFoundation: makeMultiTfDf({ instrument: inst, barsByTf: { "15m": bars15m }, markPrices }),
      registry: new PluginRegistry({ includeClassic: false }),
    });
    const report = await engine.run(
      {
        instrumentId: inst.instrumentId,
        timeframe: "15m",
        startTs: baseTs,
        endTs: baseTs + 2_700_000,
        orderLatencyMs: 0,
        strategy: {
          entryType: "MARKET",
          leverage: 20,
          sizingMode: "fixed_qty",
          fixedQty: assertDecimalStr("0.05"),
        },
      },
      {
        skipValidationSuite: true,
        signalGenerator: ({ barIndex }) =>
          barIndex === 0
            ? {
                direction: "long",
                stopLossPrice: assertDecimalStr("48500"),
                takeProfitPrice: assertDecimalStr("55000"),
              }
            : null,
      },
    );
    expect(report.trades).toHaveLength(1);
    expect(report.trades[0]!.status).toBe("LIQUIDATED");
    expect(report.trades[0]!.exitTs).toBe(baseTs + 1_810_000);
    expect(dec(report.waterfall.liquidationPenalty).gt("0")).toBe(true);
  });

  it("prevents a stop order armed after a sub-bar mark breach from retroactively intercepting liquidation", async () => {
    const inst = makeInstrument();
    const baseTs = 1_700_000_400_000;
    const bars15m = [
      makeBar("15m", baseTs, "50000", "50100", "49900", "50000"),
      makeBar("15m", baseTs + 900_000, "50000", "50050", "49950", "50000"),
      makeBar("15m", baseTs + 1_800_000, "49500", "49600", "47000", "47200"), // bar 2: drops through 49000 & liqPx
    ];
    // Enter at 10x (liqPx ~45450) with valid SL 46000 (risk = $80 < $100, not touched by bar 2 low 47000),
    // then tighten SL to 49000 with thinkingLatencyMs=10_000 so the tightened stop becomes
    // eligible at bar2.open + 10_000ms (strictly AFTER the +5_000ms mark breach at 44000!).
    const df = makeMultiTfDf({
      instrument: inst,
      barsByTf: { "15m": bars15m },
      markPrices: [
        {
          instrumentId: inst.instrumentId,
          kind: "mark_price",
          tsEvent: baseTs + 1_805_000,
          tsAvailable: baseTs + 1_805_000,
          value: assertDecimalStr("44000"),
        },
      ],
    });
    const engine = new BacktestEngine({
      dataFoundation: df,
      registry: new PluginRegistry({ includeClassic: false }),
    });
    const manager = new AgentReplayManager({ backtestEngine: engine });
    managers.push(manager);

    let cur = await manager.createSession({
      instrumentId: inst.instrumentId,
      timeframe: "15m",
      startTs: baseTs,
      endTs: baseTs + 2_700_000,
      warmupBars: 0,
      driverMode: "external_mcp",
      triggerMode: "bar_close",
      decisionStrideBars: 1,
      thinkingLatencyMs: 0,
      orderLatencyMs: 0,
      compareWithDeterministicBaseline: false,
      strategy: {
        entryType: "MARKET",
        leverage: 10,
        sizingMode: "fixed_qty",
        fixedQty: assertDecimalStr("0.02"),
      },
    });
    cur = manager.submitDecision(cur.sessionId, {
      action: "OPEN_PLAN",
      direction: "long",
      stopLossPrice: assertDecimalStr("46000"),
      takeProfitPrice: assertDecimalStr("55000"),
      rationale: "Open 10x long with valid SL just above liqPx",
    });
    expect(cur.activeRunTraces[0]!.executionOutcome).toBe("APPLIED");
    expect(cur.status).toBe("awaiting_decision");
    cur = manager.submitDecision(cur.sessionId, {
      action: "TIGHTEN_STOP",
      stopLossPrice: assertDecimalStr("49000"),
      thinkingLatencyMs: 10_000, // eligibleTs = baseTs + 1_810_000 > breachTs (baseTs + 1_805_000)!
      rationale: "Tighten stop too late (10s after bar open, after 5s mark breach)",
    });
    expect(cur.activeRunTraces.at(-1)!.executionOutcome).toBe("APPLIED");
    expect(cur.status).toBe("completed");
    expect(cur.runs[0]!.report.trades).toHaveLength(1);
    expect(cur.runs[0]!.report.trades[0]!.status).toBe("LIQUIDATED");
    expect(cur.runs[0]!.report.trades[0]!.exitTs).toBe(baseTs + 1_805_000);
    expect(cur.runs[0]!.report.waterfall.identityResidual).toBe("0");
  });

  it("uses true Decimal + tickSize in decideBuiltInStochastic and keeps wake-zone triggers identical under anonymization", async () => {
    const inst = makeInstrument({ priceTick: "0.5" });
    const wakeup = {
      wakeupIndex: 1,
      runIndex: 0,
      displaySymbol: "ASSET-A",
      timeframe: "15m" as const,
      displayCutoffTs: 946_684_800_000,
      anonymized: true,
      priceNormalized: true,
      triggerReason: "BAR_CLOSE",
      currentPrice: assertDecimalStr("100"),
      markPrice: assertDecimalStr("100"),
      atr14: assertDecimalStr("1.0"),
      equity: assertDecimalStr("10000"),
      availableMargin: assertDecimalStr("10000"),
      activePosition: null,
      recentBars: [
        { displayTs: 946_684_000_000, open: assertDecimalStr("95"), high: assertDecimalStr("96"), low: assertDecimalStr("94"), close: assertDecimalStr("95"), volume: assertDecimalStr("10") },
        { displayTs: 946_684_200_000, open: assertDecimalStr("95"), high: assertDecimalStr("98"), low: assertDecimalStr("95"), close: assertDecimalStr("97"), volume: assertDecimalStr("10") },
        { displayTs: 946_684_400_000, open: assertDecimalStr("97"), high: assertDecimalStr("99"), low: assertDecimalStr("97"), close: assertDecimalStr("98"), volume: assertDecimalStr("10") },
        { displayTs: 946_684_600_000, open: assertDecimalStr("98"), high: assertDecimalStr("100"), low: assertDecimalStr("98"), close: assertDecimalStr("100"), volume: assertDecimalStr("10") },
      ],
      pluginSignals: [{ pluginId: "signal.test", direction: "long" as const, title: "long" }],
      promptSummary: "test",
    };

    const decOut = decideBuiltInStochastic({
      wakeup,
      runSeed: 1,
      priceTick: inst.priceTick,
      realCurrentPrice: assertDecimalStr("50000.25"),
      realAtr14: assertDecimalStr("412.37"),
      realActivePosition: null,
      toDisplayPrice: (p) => p,
      request: {
        instrumentId: inst.instrumentId,
        timeframe: "15m",
        startTs: 0,
        endTs: 1_000_000,
        driverMode: "built_in_stochastic",
        temperature: assertDecimalStr("0"),
        strategy: {
          entryType: "MARKET",
          fixedStopLossPct: assertDecimalStr("2"),
          takeProfitRR: assertDecimalStr("2"),
          rUnitPct: assertDecimalStr("1"),
        },
      },
    });
    expect(decOut.action).toBe("OPEN_PLAN");
    expect(dec(decOut.stopLossPrice!).mod(inst.priceTick).isZero()).toBe(true);
    expect(dec(decOut.takeProfitPrice!).mod(inst.priceTick).isZero()).toBe(true);
    expect(decOut.stopLossPrice).not.toBe("0.000100");

    // Verify wake-zone triggers match identically whether anonymize is disabled or enabled (true Decimal math).
    const startTs = 1_700_000_000_000;
    const specs: Array<[string, string, string, string]> = [
      ["50000", "50100", "49900", "50000"],
      ["50000", "50150", "49950", "50100"],
      ["50100", "50250", "50050", "50200"],
      ["50200", "50500", "50150", "50250"],
      ["50250", "50300", "49900", "49950"],
      ["49950", "50050", "49800", "49900"],
      ["49900", "50050", "49850", "50000"],
      ["50000", "50100", "49900", "50000"],
      ["50000", "50520", "49980", "50450"],
      ["50450", "50510", "50350", "50400"],
      ["50400", "50420", "49900", "49920"],
      ["49920", "49980", "49880", "49940"],
    ];
    const bars1m = specs.map(([o, h, l, c], i) => makeBar("1m", startTs + i * 60_000, o, h, l, c));
    const mgr = new AgentReplayManager({
      backtestEngine: new BacktestEngine({
        dataFoundation: makeMultiTfDf({ instrument: inst, barsByTf: { "1m": bars1m } }),
        registry: new PluginRegistry({ includeClassic: false }),
      }),
    });
    managers.push(mgr);
    const collectTriggers = async (anonymize: boolean) => {
      const timeOffsetMs = -1_000_000;
      let s = await mgr.createSession({
        instrumentId: inst.instrumentId,
        timeframe: "1m",
        startTs,
        endTs: startTs + 12 * 60_000,
        warmupBars: 7,
        driverMode: "external_mcp",
        triggerMode: "key_level_and_signal",
        thinkingLatencyMs: 0,
        orderLatencyMs: 0,
        compareWithDeterministicBaseline: false,
        anonymize: anonymize
          ? { enabled: true, aliasSymbol: "ASSET-Z", normalizePriceBase: assertDecimalStr("100"), timeOffsetMs }
          : { enabled: false },
        strategy: { entryType: "MARKET", fixedStopLossPct: assertDecimalStr("2") },
      });
      const events: Array<{ realCutoffTs: number; reasonKind: string }> = [];
      while (s.status === "awaiting_decision" && s.pendingWakeup) {
        events.push({
          realCutoffTs: anonymize ? s.pendingWakeup.displayCutoffTs - timeOffsetMs : s.pendingWakeup.displayCutoffTs,
          reasonKind: s.pendingWakeup.triggerReason.split(" (")[0]!,
        });
        s = mgr.submitDecision(s.sessionId, { action: "HOLD", rationale: "parity check" });
      }
      return events;
    };
    expect(await collectTriggers(true)).toEqual(await collectTriggers(false));
  });

  it("throws WaterfallIdentityError when six-dimension waterfall residual is non-zero", () => {
    expect(() =>
      computeSixDimWaterfall({
        initialCapital: assertDecimalStr("10000"),
        finalEquity: assertDecimalStr("10100.01"),
        trades: [],
        grossTheoreticalPnlTotal: assertDecimalStr("100"),
        latencyDriftTotal: assertDecimalStr("0"),
        slippageCostTotal: assertDecimalStr("0"),
        tradingFeesTotal: assertDecimalStr("0"),
        netFundingTotal: assertDecimalStr("0"),
        liquidationPenaltyTotal: assertDecimalStr("0"),
      }),
    ).toThrow(WaterfallIdentityError);
  });

  it("restricts aggregateSyntheticBars strictly to SYNTHETIC:* instrumentIds", () => {
    const realBar = makeBar("15m", 1_700_006_400_000, "50000", "50100", "49900", "50000", {
      instrumentId: "BINANCE:BTC-USDT-PERP",
    });
    const okxBar = makeBar("15m", 1_700_006_400_000, "50000", "50100", "49900", "50000", {
      instrumentId: "OKX:BTC-USDT-SWAP",
    });
    expect(() => aggregateSyntheticBars([realBar], "1h")).toThrow(RangeError);
    expect(() => aggregateSyntheticBars([okxBar], "1h")).toThrow(RangeError);

    const syntheticBars = generateRandomWalkBars({
      seed: 1,
      barCount: 4,
      timeframe: "15m",
      startTs: 1_700_006_400_000,
    });
    expect(aggregateSyntheticBars(syntheticBars, "1h")).toHaveLength(1);
  });

  it("accepts +250ms live WebSocket arrival latency under strict_pit across primary, HTF, and 1m bars without leaking +10min revisions", async () => {
    const inst = makeInstrument();
    const t0 = 1_700_006_400_000;
    const step15m = 15 * 60_000;
    const step1h = 60 * 60_000;
    const lagMs = 250;
    const endTs = t0 + 4 * step15m;

    const barRevs: BarRecord[] = [];
    const primaryLatest: BarRecord[] = [];
    for (let i = 0; i < 4; i += 1) {
      const ts = t0 + i * step15m;
      const closeTs = ts + step15m;
      const rev1 = makeBar("15m", ts, "50000", "50100", "49900", "50020", {
        tsAvailable: closeTs + lagMs + 50,
        sourceTsAvailable: closeTs + lagMs,
        revision: 1,
      });
      barRevs.push(rev1);
      if (i === 0) {
        // +10min late revision changes close to 59999; must NOT be seen at bar 0 decision cutoff!
        const rev2 = makeBar("15m", ts, "50000", "60000", "49900", "59999", {
          tsAvailable: closeTs + 10 * 60_000,
          sourceTsAvailable: closeTs + 10 * 60_000,
          revision: 2,
        });
        barRevs.push(rev2);
        primaryLatest.push(rev2);
      } else {
        primaryLatest.push(rev1);
      }
    }
    const htfBars = [
      makeBar("1h", t0, "50000", "50150", "49850", "50080", {
        tsAvailable: t0 + step1h + lagMs + 50,
        sourceTsAvailable: t0 + step1h + lagMs,
      }),
    ];
    // Real-time 1m sub-bars covering all 60 slots with +250ms receipt latency:
    // bar 1 minute 1 fills the MARKET entry (after bar 0's +250ms arrival), bar 1 minute 2 drops to 48000 and hits HARD_STOP (49020).
    const live1m: BarRecord[] = [];
    for (let m = 0; m < 60; m += 1) {
      const mTs = t0 + m * 60_000;
      const mClose = mTs + 60_000;
      if (m === 17) {
        live1m.push(
          makeBar("1m", mTs, "50020", "50050", "48000", "48500", {
            tsAvailable: mClose + lagMs + 50,
            sourceTsAvailable: mClose + lagMs,
          }),
        );
      } else {
        live1m.push(
          makeBar("1m", mTs, "50020", "50050", "50000", "50020", {
            tsAvailable: mClose + lagMs + 50,
            sourceTsAvailable: mClose + lagMs,
          }),
        );
      }
    }

    const engine = new BacktestEngine({
      dataFoundation: makeMultiTfDf({
        instrument: inst,
        barsByTf: { "15m": primaryLatest, "1h": htfBars, "1m": live1m },
        revisionsByTf: { "15m": barRevs },
      }),
      registry: new PluginRegistry({ includeClassic: false }),
    });

    const btReport = await engine.run(
      {
        instrumentId: inst.instrumentId,
        timeframe: "15m",
        startTs: t0,
        endTs,
        availabilityMode: "strict_pit",
        orderLatencyMs: 0,
        strategy: {
          entryType: "MARKET",
          fixedStopLossPct: assertDecimalStr("2"),
          takeProfitRR: assertDecimalStr("2"),
        },
      },
      {
        skipValidationSuite: true,
        signalGenerator: ({ barIndex, currentBar }) => {
          if (barIndex === 0) {
            expect(currentBar.close).toBe("50020"); // saw rev1 (+250ms), NOT rev2 (+10min)
            return { direction: "long" };
          }
          return null;
        },
      },
    );
    expect(btReport.trades).toHaveLength(1);
    expect(btReport.trades[0]!.exitReason).toBe("HARD_STOP"); // +250ms 1m sub-bar WAS consumed!

    const mgr = new AgentReplayManager({ backtestEngine: engine });
    managers.push(mgr);
    let sess = await mgr.createSession({
      instrumentId: inst.instrumentId,
      timeframe: "15m",
      startTs: t0,
      endTs,
      warmupBars: 0,
      driverMode: "external_mcp",
      triggerMode: "bar_close",
      decisionStrideBars: 1,
      thinkingLatencyMs: 0,
      orderLatencyMs: 0,
      availabilityMode: "strict_pit",
      compareWithDeterministicBaseline: false,
      strategy: {
        entryType: "MARKET",
        fixedStopLossPct: assertDecimalStr("2"),
        takeProfitRR: assertDecimalStr("2"),
      },
    });
    expect(sess.status).toBe("awaiting_decision");
    expect(sess.pendingWakeup?.recentBars.at(-1)?.close).toBe("50020"); // rev1 only, never 59999!
    sess = mgr.submitDecision(sess.sessionId, {
      action: "OPEN_PLAN",
      direction: "long",
      entryType: "MARKET",
      stopLossPrice: assertDecimalStr("49020"),
      rationale: "verify +250ms live 1m execution",
    });
    while (sess.status === "awaiting_decision") {
      sess = mgr.submitDecision(sess.sessionId, { action: "HOLD", rationale: "hold" });
    }
    expect(sess.status).toBe("completed");
    expect(sess.runs[0]?.report.trades).toHaveLength(1);
    expect(sess.runs[0]?.report.trades[0]?.exitReason).toBe("HARD_STOP");
  });
});
