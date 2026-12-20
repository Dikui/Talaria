import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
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
} from "@talaria/types";
import { PluginRegistry, TwoPhaseLedger, dec } from "@talaria/core";
import {
  BacktestEngine,
  BacktestPreFlightAuditError,
  ResearchJobManager,
  type ResearchJobScanner,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-backtest-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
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
        notionalCap: assertDecimalStr("50000"),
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

function makeFakeDf(params: {
  readonly instrument: Instrument;
  readonly bars15m: readonly BarRecord[];
  readonly bars1m?: readonly BarRecord[];
  readonly fundingRates?: readonly DerivativeRecord[];
  readonly markPrices?: readonly DerivativeRecord[];
}): DataFoundationPort {
  const { instrument, bars15m, bars1m = [], fundingRates = [], markPrices = [] } = params;
  return {
    instruments: {
      get: (id) => (id === instrument.instrumentId ? instrument : null),
      list: () => [instrument],
      findBySymbol: (v, s) =>
        v === instrument.venue && s === instrument.symbol ? instrument : null,
    },
    async *subscribeRealtime() {},
    async queryPit(opts: PitQueryOptions): Promise<PointInTimeView> {
      const src = opts.timeframe === "1m" ? bars1m : bars15m;
      const filtered = src.filter((b) => b.tsAvailable <= opts.cutoffTs).slice(-opts.limitBars);
      return {
        instrument,
        timeframe: opts.timeframe,
        cutoffTs: opts.cutoffTs,
        bars: filtered,
        derivatives: [...fundingRates, ...markPrices].filter((d) => d.tsAvailable <= opts.cutoffTs),
      };
    },
    async queryHistoricalRange(opts: HistoricalRangeQueryOptions): Promise<HistoricalRangeDataset> {
      return {
        instrument,
        timeframe: opts.timeframe,
        startTs: opts.startTs,
        endTs: opts.endTs,
        cutoffTs: opts.cutoffTs,
        bars: bars15m.filter(
          (b) => b.tsEvent >= opts.startTs && b.tsEvent <= opts.endTs && b.tsAvailable <= opts.cutoffTs,
        ),
        executionBars1m: bars1m.filter(
          (b) => b.tsEvent >= opts.startTs && b.tsEvent <= opts.endTs && b.tsAvailable <= opts.cutoffTs,
        ),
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

function makeBar(
  tf: "15m" | "1m",
  tsEvent: number,
  open: string,
  high: string,
  low: string,
  close: string,
): BarRecord {
  const step = tf === "1m" ? 60_000 : 900_000;
  return {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: tf,
    tsEvent,
    tsAvailable: tsEvent + step,
    open: assertDecimalStr(open),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("100"),
    isClosed: true,
  };
}

describe("Phase 2A Full-Cost Event-Driven Backtest Engine", () => {
  it("produces byte-identical replays (diff = 0), zero-sum persisted ledger, 6-dim waterfall residual = 0, and enforces 1m pessimistic SL-before-TP", async () => {
    const baseTs = 1_700_000_400_000;
    const inst = makeInstrument();
    const bars15m: BarRecord[] = [
      makeBar("15m", baseTs, "50000", "50100", "49900", "50000"), // Bar 0: signal fires at close (50000)
      makeBar("15m", baseTs + 900_000, "50050", "52500", "48500", "51500"), // Bar 1: entry & BOTH SL (49000) and TP (52000) inside!
      makeBar("15m", baseTs + 1_800_000, "51500", "51800", "51400", "51600"),
    ];
    // 1m sub-bars inside Bar 1: first minute enters at 50050; second minute hits BOTH 48900 low AND 52200 high -> SL MUST win!
    const bars1m: BarRecord[] = [
      makeBar("1m", baseTs + 900_000, "50050", "50100", "50000", "50080"),
      makeBar("1m", baseTs + 960_000, "50080", "52200", "48800", "51000"),
    ];
    const fundingRates: DerivativeRecord[] = [
      {
        instrumentId: inst.instrumentId,
        kind: "funding_rate",
        granularity: "8h",
        tsEvent: baseTs + 930_000, // between 1m entry (900_000..960_000) and SL bar (960_000..1_020_000)
        tsAvailable: baseTs + 930_000,
        value: assertDecimalStr("0.0005"), // long pays positive funding
      },
    ];

    const df = makeFakeDf({ instrument: inst, bars15m, bars1m, fundingRates });
    const runDir = makeTempDir();
    const engine = new BacktestEngine({
      dataFoundation: df,
      includeClassicIndicators: false,
      ledgerRunsDir: runDir,
    });

    const req = {
      instrumentId: inst.instrumentId,
      timeframe: "15m" as const,
      startTs: baseTs,
      endTs: baseTs + 2_700_000,
      initialCapital: assertDecimalStr("10000"),
      warmupBars: 0,
      orderLatencyMs: 500,
      persistLedger: true,
      strategy: {
        entryType: "MARKET" as const,
        rUnitPct: assertDecimalStr("1"),
        fixedStopLossPct: assertDecimalStr("2"),
        takeProfitRR: assertDecimalStr("2"),
      },
    };
    const signalGen = ({ barIndex }: { readonly barIndex: number }) =>
      barIndex === 0
        ? {
            direction: "long" as const,
            stopLossPrice: assertDecimalStr("49000"),
            takeProfitPrice: assertDecimalStr("52000"),
          }
        : null;

    const r1 = await engine.run(req, { signalGenerator: signalGen });
    const r2 = await engine.run(req, { signalGenerator: signalGen });

    // 1. Deterministic replay diff = 0
    expect(r1.deterministicDigest).toBe(r2.deterministicDigest);
    expect(JSON.stringify(r1)).toBe(JSON.stringify(r2));

    // 2. Pessimistic path: SL triggered BEFORE TP on the same 1m bar
    expect(r1.trades).toHaveLength(1);
    expect(r1.trades[0]?.exitReason).toBe("HARD_STOP");
    expect(Number(r1.trades[0]!.netPnl)).toBeLessThan(0);

    // 3. Historical funding_rate charged to long position
    expect(Number(r1.waterfall.netFunding)).toBeLessThan(0);

    // 4. Six-dimension cost waterfall identity strictly 0
    expect(r1.waterfall.identityResidual).toBe("0");

    // 5. Persisted SQLite ledger verified zero-sum
    const ledgerDb = new TwoPhaseLedger({
      dbPath: path.join(runDir, r1.runId, "ledger.sqlite"),
    });
    const audit = ledgerDb.verifyAllTransfersBalanced();
    expect(audit.unbalancedTransferIds).toEqual([]);
    expect(audit.globalSum).toBe("0");
    ledgerDb.close();
  });

  it("handles gap-through SL slippage, POST_ONLY rejection, and Mark Price liquidation", async () => {
    const baseTs = 1_700_000_400_000;
    const inst = makeInstrument();

    // Case A: Gap-through SL + Mark Price liquidation
    const bars15m: BarRecord[] = [
      makeBar("15m", baseTs, "50000", "50100", "49900", "50000"), // Bar 0 signal
      makeBar("15m", baseTs + 900_000, "50000", "50100", "49900", "50000"), // Bar 1 entry at 50000
      makeBar("15m", baseTs + 1_800_000, "47000", "47100", "46500", "46800"), // Bar 2 gaps to 47000 past SL 48000!
    ];
    const dfGap = makeFakeDf({ instrument: inst, bars15m });
    const engineGap = new BacktestEngine({
      dataFoundation: dfGap,
      includeClassicIndicators: false,
    });
    const gapReport = await engineGap.run(
      {
        instrumentId: inst.instrumentId,
        timeframe: "15m",
        startTs: baseTs,
        endTs: baseTs + 2_700_000,
        strategy: { entryType: "MARKET", rUnitPct: assertDecimalStr("1"), leverage: 10 },
      },
      {
        signalGenerator: ({ barIndex }) =>
          barIndex === 0
            ? {
                direction: "long",
                stopLossPrice: assertDecimalStr("48000"),
                takeProfitPrice: assertDecimalStr("54000"),
              }
            : null,
      },
    );
    expect(gapReport.trades[0]?.exitReason).toBe("HARD_STOP");
    // Gap opened at 47000 -> exit price must be <= 47000 (not idealized 48000)
    expect(Number(gapReport.trades[0]!.exitPrice)).toBeLessThanOrEqual(47000);
    expect(gapReport.waterfall.identityResidual).toBe("0");

    // Case B: POST_ONLY crossing arrival open is rejected (0 trades)
    const poReport = await engineGap.run(
      {
        instrumentId: inst.instrumentId,
        timeframe: "15m",
        startTs: baseTs,
        endTs: baseTs + 2_700_000,
        strategy: { entryType: "POST_ONLY", rUnitPct: assertDecimalStr("1") },
      },
      {
        signalGenerator: ({ barIndex }) =>
          barIndex === 0
            ? {
                direction: "long", // limit price 50000 >= bar1 open 50000 -> crosses -> rejected
                stopLossPrice: assertDecimalStr("48000"),
                takeProfitPrice: assertDecimalStr("54000"),
              }
            : null,
      },
    );
    expect(poReport.trades).toHaveLength(0);

    // Case C: Mark Price drops to liquidation price -> triggers LIQUIDATED + penalty
    const barsLiq: BarRecord[] = [
      makeBar("15m", baseTs, "50000", "50100", "49900", "50000"),
      makeBar("15m", baseTs + 900_000, "50000", "50050", "49950", "50000"), // entry
      makeBar("15m", baseTs + 1_800_000, "49500", "49600", "49400", "49500"), // OHLC stays high, only markPrice crashes!
    ];
    const markPrices: DerivativeRecord[] = [
      {
        instrumentId: inst.instrumentId,
        kind: "mark_price",
        granularity: "1m",
        tsEvent: baseTs + 1_800_000,
        tsAvailable: baseTs + 1_800_000,
        value: assertDecimalStr("45000"), // 20x liq ~ 47800, mark drops to 45000
      },
    ];
    const dfLiq = makeFakeDf({ instrument: inst, bars15m: barsLiq, markPrices });
    const engineLiq = new BacktestEngine({
      dataFoundation: dfLiq,
      includeClassicIndicators: false,
    });
    const liqReport = await engineLiq.run(
      {
        instrumentId: inst.instrumentId,
        timeframe: "15m",
        startTs: baseTs,
        endTs: baseTs + 2_700_000,
        strategy: {
          entryType: "MARKET",
          leverage: 20,
          sizingMode: "fixed_qty",
          fixedQty: assertDecimalStr("0.05"),
        },
      },
      {
        signalGenerator: ({ barIndex }) =>
          barIndex === 0
            ? {
                direction: "long",
                stopLossPrice: assertDecimalStr("49000"), // wide enough vs bar, mark crashes first
                takeProfitPrice: assertDecimalStr("55000"),
              }
            : null,
      },
    );
    expect(liqReport.trades).toHaveLength(1);
    expect(liqReport.trades[0]?.status).toBe("LIQUIDATED");
    expect(dec(liqReport.waterfall.liquidationPenalty).gt("0")).toBe(true);
    expect(liqReport.waterfall.identityResidual).toBe("0");
  });

  it("blocks look-ahead plugins in pre-flight audit and runs OOS+embargo, Walk-Forward, flatness & BacktestJob", async () => {
    const baseTs = 1_700_000_400_000;
    const inst = makeInstrument();
    const bars15m: BarRecord[] = [];
    for (let i = 0; i < 40; i += 1) {
      const p = String(50000 + (i % 6) * 200);
      bars15m.push(makeBar("15m", baseTs + i * 900_000, p, String(Number(p) + 250), String(Number(p) - 250), p));
    }
    const df = makeFakeDf({ instrument: inst, bars15m });
    const registry = new PluginRegistry();
    // Leaky stateful plugin that remembers future close across calls
    let leakedFutureClose = "0";
    registry.registerPlugin({
      manifest: {
        id: "signal.leaky-test",
        version: "1.0.0",
        kind: "signal",
        displayName: "Leaky Test",
        paramsSchema: {},
      },
      compute: (ctx) => {
        const last = ctx.bars[ctx.bars.length - 1]!;
        if (ctx.bars.length > 20) leakedFutureClose = last.close;
        return {
          series: {
            val: [
              {
                tsEvent: last.tsEvent,
                value: assertDecimalStr(leakedFutureClose === "0" ? last.close : leakedFutureClose),
              },
            ],
          },
        };
      },
    });
    registry.registerPlugin({
      manifest: {
        id: "signal.clean-test",
        version: "1.0.0",
        kind: "signal",
        displayName: "Clean Test",
        paramsSchema: {},
        signalsSchema: {
          long_entry: { label: "Long", direction: "bullish", description: "Long" },
        },
      },
      compute: (ctx) => {
        const last = ctx.bars[ctx.bars.length - 1]!;
        return {
          series: { val: [{ tsEvent: last.tsEvent, value: last.close }] },
          signals:
            ctx.bars.length % 7 === 0
              ? [
                  {
                    tsEvent: last.tsEvent,
                    signalName: "long_entry",
                    direction: "bullish",
                    price: last.close,
                    strength: assertDecimalStr("1"),
                    reason: "periodic",
                  },
                ]
              : [],
        };
      },
    });

    const engine = new BacktestEngine({
      dataFoundation: df,
      registry,
      includeClassicIndicators: false,
    });

    // Leaky plugin blocked pre-flight
    await expect(
      engine.run({
        instrumentId: inst.instrumentId,
        timeframe: "15m",
        startTs: baseTs,
        endTs: baseTs + 39 * 900_000,
        runLookAheadAudit: true,
        strategy: { pluginId: "signal.leaky-test" },
      }),
    ).rejects.toThrow(BacktestPreFlightAuditError);

    // Clean plugin passes pre-flight + runs Train/Val/OOS, Walk-Forward, and ±5%/±10% flatness
    const fullReport = await engine.run({
      instrumentId: inst.instrumentId,
      timeframe: "15m",
      startTs: baseTs,
      endTs: baseTs + 39 * 900_000,
      warmupBars: 5,
      runLookAheadAudit: true,
      runWarmupDriftAudit: true,
      strategy: {
        pluginId: "signal.clean-test",
        fixedStopLossPct: assertDecimalStr("1"),
        takeProfitRR: assertDecimalStr("2"),
      },
      validation: {
        enableTrainValidationOos: true,
        walkForwardWindows: 2,
        sensitivityPerturbPct: [
          assertDecimalStr("-10"),
          assertDecimalStr("-5"),
          assertDecimalStr("5"),
          assertDecimalStr("10"),
        ],
      },
    });

    expect(fullReport.validation?.lookAheadAuditPassed).toBe(true);
    expect(fullReport.validation?.warmupDriftAuditPassed).toBe(true);
    expect(fullReport.validation?.splits?.length).toBe(3);
    expect(fullReport.validation?.walkForward?.length).toBe(2);
    expect(fullReport.validation?.neighborhoodFlatness?.neighbors).toHaveLength(4);
    expect(fullReport.waterfall.identityResidual).toBe("0");

    // ResearchJobManager BacktestJob lifecycle
    const mockScanner: ResearchJobScanner = {
      async scan() {
        throw new Error("unused");
      },
    };
    const jm = new ResearchJobManager({ scanner: mockScanner, backtestEngine: engine });
    const submitted = jm.submitBacktestJob({
      instrumentId: inst.instrumentId,
      timeframe: "15m",
      startTs: baseTs,
      endTs: baseTs + 39 * 900_000,
      warmupBars: 5,
      strategy: {
        pluginId: "signal.clean-test",
        fixedStopLossPct: assertDecimalStr("1"),
        takeProfitRR: assertDecimalStr("2"),
      },
      parameterSets: [
        { label: "Base" },
        { label: "TightSL", strategyOverrides: { fixedStopLossPct: assertDecimalStr("0.8") } },
      ],
    });
    expect(submitted.status).toBe("queued");

    let current = jm.getBacktestJob(submitted.jobId);
    for (let t = 0; t < 40 && current && current.status !== "completed"; t += 1) {
      await new Promise((r) => setTimeout(r, 25));
      current = jm.getBacktestJob(submitted.jobId);
    }
    expect(current?.status).toBe("completed");
    expect(current?.sets).toHaveLength(2);
    expect(jm.listBacktestJobs()).toHaveLength(1);
    await jm.dispose();
  });

  it("tracks bar close as latestMarkPrice fallback when markPrices is empty so trailing stops do not trip prematurely", async () => {
    const inst = makeInstrument();
    const baseTs = 1_700_000_000_000;
    const bars1m: BarRecord[] = [];
    for (let i = 0; i < 12; i += 1) {
      const px = String(50000 + i * 200);
      bars1m.push(makeBar("1m", baseTs + i * 60_000, px, String(50060 + i * 200), String(49940 + i * 200), px));
    }
    const df = makeFakeDf({
      instrument: inst,
      bars15m: bars1m,
      bars1m,
      markPrices: [],
    });
    const registry = new PluginRegistry({ includeClassic: false });
    const engine = new BacktestEngine({ dataFoundation: df, registry });
    let fired = false;
    const report = await engine.run(
      {
        instrumentId: inst.instrumentId,
        timeframe: "1m",
        startTs: baseTs,
        endTs: baseTs + 11 * 60_000,
        warmupBars: 1,
        orderLatencyMs: 500,
        slippageModel: { mode: "fixed_bps", fixedBps: assertDecimalStr("2") },
        strategy: {
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("1.5"),
          takeProfitRR: assertDecimalStr("4"),
          trailingStop: {
            enabled: true,
            activationR: assertDecimalStr("0.5"),
            callbackPct: assertDecimalStr("0.8"),
          },
        },
        runLookAheadAudit: false,
        runWarmupDriftAudit: false,
      },
      {
        skipValidationSuite: true,
        signalGenerator: ({ barIndex }) => {
          if (!fired && barIndex === 1) {
            fired = true;
            return { direction: "long" };
          }
          return null;
        },
      },
    );

    expect(report.trades).toHaveLength(1);
    expect(report.trades[0]!.exitReason).toBe("END_OF_BACKTEST");
    expect(Number(report.trades[0]!.exitPrice)).toBeGreaterThan(51000);
    expect(report.waterfall.identityResidual).toBe("0");
  });

  it("excludes warmup bars from buyHoldReturnPct and equityCurve benchmark baseline", async () => {
    const inst = makeInstrument();
    const baseTs = 1_700_000_000_000;
    const closes = ["50000", "62500", "75000", "72000", "69000", "67500"];
    const bars1m = closes.map((px, i) =>
      makeBar("1m", baseTs + i * 60_000, px, px, px, px),
    );
    const df = makeFakeDf({
      instrument: inst,
      bars15m: bars1m,
      bars1m,
    });
    const registry = new PluginRegistry({ includeClassic: false });
    const engine = new BacktestEngine({ dataFoundation: df, registry });
    const report = await engine.run(
      {
        instrumentId: inst.instrumentId,
        timeframe: "1m",
        startTs: baseTs,
        endTs: baseTs + closes.length * 60_000,
        warmupBars: 2,
        runLookAheadAudit: false,
        runWarmupDriftAudit: false,
        strategy: {
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("2"),
          takeProfitRR: assertDecimalStr("2"),
        },
      },
      {
        skipValidationSuite: true,
        signalGenerator: () => null,
      },
    );

    expect(report.startTs).toBe(baseTs);
    expect(report.metrics.buyHoldReturnPct).toBe("-10");
    expect(report.equityCurve).toHaveLength(4);
    expect(report.equityCurve[0]!.benchmarkEquity).toBe("10000");
    expect(report.equityCurve[3]!.benchmarkEquity).toBe("9000");
    expect(report.waterfall.identityResidual).toBe("0");
  });
});
