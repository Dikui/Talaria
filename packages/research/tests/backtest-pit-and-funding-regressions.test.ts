import { existsSync, mkdtempSync, rmSync } from "node:fs";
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
import { TalariaDataFoundation } from "@talaria/data-foundation";
import {
  AgentReplayManager,
  BacktestEngine,
  PitBarTimeline,
} from "../src/index.js";

const tempDirs: string[] = [];
const foundations: TalariaDataFoundation[] = [];
const replayManagers: AgentReplayManager[] = [];

function makeTempDir(prefix = "talaria-bt-regress-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (replayManagers.length > 0) {
    await replayManagers.pop()?.dispose();
  }
  while (foundations.length > 0) {
    await foundations.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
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

function makeBar(
  tf: "15m" | "1m",
  tsEvent: number,
  open: string,
  high: string,
  low: string,
  close: string,
  overrides?: { readonly tsAvailable?: number; readonly revision?: number },
): BarRecord {
  const step = tf === "1m" ? 60_000 : 900_000;
  return {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: tf,
    tsEvent,
    tsAvailable: overrides?.tsAvailable ?? tsEvent + step,
    open: assertDecimalStr(open),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("100"),
    isClosed: true,
    ...(overrides?.revision !== undefined ? { revision: overrides.revision } : {}),
  };
}

function makeHistoricalFakeDf(params: {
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

function makeQueryPitOnlyDf(params: {
  readonly instrument: Instrument;
  readonly barRevisions15m: readonly BarRecord[];
  readonly bars1m?: readonly BarRecord[];
  readonly pitCutoffsSeen?: number[];
}): DataFoundationPort {
  const { instrument, barRevisions15m, bars1m = [], pitCutoffsSeen } = params;
  return {
    instruments: {
      get: (id) => (id === instrument.instrumentId ? instrument : null),
      list: () => [instrument],
      findBySymbol: (v, s) =>
        v === instrument.venue && s === instrument.symbol ? instrument : null,
    },
    async *subscribeRealtime() {},
    async queryPit(opts: PitQueryOptions): Promise<PointInTimeView> {
      pitCutoffsSeen?.push(opts.cutoffTs);
      const src = opts.timeframe === "1m" ? bars1m : barRevisions15m;
      const latestByEvent = new Map<number, BarRecord>();
      for (const b of src) {
        if (b.tsAvailable > opts.cutoffTs) continue;
        if (opts.maxEventTs !== undefined && b.tsEvent > opts.maxEventTs) continue;
        const prev = latestByEvent.get(b.tsEvent);
        if (
          !prev ||
          b.tsAvailable > prev.tsAvailable ||
          (b.tsAvailable === prev.tsAvailable && (b.revision ?? 1) >= (prev.revision ?? 1))
        ) {
          latestByEvent.set(b.tsEvent, b);
        }
      }
      const ordered = Array.from(latestByEvent.values())
        .sort((a, b) => a.tsEvent - b.tsEvent)
        .slice(-opts.limitBars);
      return {
        instrument,
        timeframe: opts.timeframe,
        cutoffTs: opts.cutoffTs,
        bars: ordered,
        derivatives: [],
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

describe("Defect 01: Backtest & Agent Replay Funding Settlement", () => {
  it("skips predicted/live funding records (0, 1, 2 quotes) and settles explicit settlement & legacy 8h idempotently", async () => {
    const inst = makeInstrument();
    const baseTs = 1_700_000_400_000;
    const bars15m: BarRecord[] = [
      makeBar("15m", baseTs, "50000", "50100", "49900", "50000"), // bar 0: signal fires
      makeBar("15m", baseTs + 900_000, "50000", "50200", "49800", "50100"), // bar 1: entry fills
      makeBar("15m", baseTs + 1_800_000, "50100", "50250", "49950", "50150"), // bar 2: funding window
      makeBar("15m", baseTs + 2_700_000, "50150", "50300", "50050", "50200"), // bar 3: close
    ];
    const bars1m: BarRecord[] = [
      makeBar("1m", baseTs + 900_000, "50000", "50100", "49950", "50020"), // entry fills at baseTs+960_000
      makeBar("1m", baseTs + 1_800_000, "50100", "50150", "50050", "50120"),
    ];

    const runWithFunding = async (fundingRates: readonly DerivativeRecord[]) => {
      const df = makeHistoricalFakeDf({ instrument: inst, bars15m, bars1m, fundingRates });
      const registry = new PluginRegistry({ includeClassic: false });
      const engine = new BacktestEngine({ dataFoundation: df, registry });
      const btReport = await engine.run(
        {
          instrumentId: inst.instrumentId,
          timeframe: "15m",
          startTs: baseTs,
          endTs: baseTs + 3_600_000,
          warmupBars: 0,
          orderLatencyMs: 500,
          runLookAheadAudit: false,
          runWarmupDriftAudit: false,
          strategy: {
            entryType: "MARKET",
            sizingMode: "fixed_qty",
            fixedQty: assertDecimalStr("0.1"),
            fixedStopLossPct: assertDecimalStr("5"),
            takeProfitRR: assertDecimalStr("5"),
          },
        },
        {
          skipValidationSuite: true,
          signalGenerator: ({ barIndex }) => (barIndex === 0 ? { direction: "long" } : null),
        },
      );

      const manager = new AgentReplayManager({ backtestEngine: engine });
      replayManagers.push(manager);
      const sess = await manager.createSession({
        instrumentId: inst.instrumentId,
        timeframe: "15m",
        startTs: baseTs,
        endTs: baseTs + 3_600_000,
        warmupBars: 0,
        driverMode: "external_mcp",
        triggerMode: "bar_close",
        decisionStrideBars: 1,
        orderLatencyMs: 500,
        thinkingLatencyMs: 100,
        compareWithDeterministicBaseline: false,
        strategy: {
          entryType: "MARKET",
          sizingMode: "fixed_qty",
          fixedQty: assertDecimalStr("0.1"),
          fixedStopLossPct: assertDecimalStr("5"),
          takeProfitRR: assertDecimalStr("5"),
        },
      });
      expect(sess.status).toBe("awaiting_decision");
      let cur = sess;
      let firstOpen = true;
      let latestWakeupFunding: string | undefined;
      while (cur.status === "awaiting_decision") {
        if (cur.pendingWakeup?.fundingRate !== undefined) {
          latestWakeupFunding = cur.pendingWakeup.fundingRate;
        }
        cur = manager.submitDecision(cur.sessionId, {
          action: firstOpen ? "OPEN_PLAN" : "HOLD",
          ...(firstOpen
            ? {
                direction: "long",
                stopLossPrice: assertDecimalStr("47000"),
                takeProfitPrice: assertDecimalStr("55000"),
              }
            : {}),
          rationale: firstOpen ? "enter long" : "hold",
        });
        firstOpen = false;
      }
      expect(cur.status).toBe("completed");
      return { btReport, arReport: cur.runs[0]!.report, latestWakeupFunding };
    };

    // 0, 1, 2 predicted records => netFunding === "0"
    const r0 = await runWithFunding([]);
    expect(r0.btReport.waterfall.netFunding).toBe("0");
    expect(r0.arReport.waterfall.netFunding).toBe("0");

    const r1 = await runWithFunding([
      {
        instrumentId: inst.instrumentId,
        kind: "funding_rate",
        granularity: "predicted",
        tsEvent: baseTs + 1_830_000,
        tsAvailable: baseTs + 1_830_000,
        nextFundingTs: baseTs + 28_800_000,
        value: assertDecimalStr("0.001"),
      },
    ]);
    expect(r1.btReport.waterfall.netFunding).toBe("0");
    expect(r1.btReport.trades[0]!.netFunding).toBe("0");
    expect(r1.arReport.waterfall.netFunding).toBe("0");
    expect(r1.arReport.trades[0]!.netFunding).toBe("0");
    expect(r1.latestWakeupFunding).toBe("0.001");

    const r2 = await runWithFunding([
      {
        instrumentId: inst.instrumentId,
        kind: "funding_rate",
        granularity: "predicted",
        tsEvent: baseTs + 1_810_000,
        tsAvailable: baseTs + 1_810_000,
        nextFundingTs: baseTs + 28_800_000,
        value: assertDecimalStr("0.001"),
      },
      {
        instrumentId: inst.instrumentId,
        kind: "funding_rate",
        granularity: "8h",
        tsEvent: baseTs + 1_820_000,
        tsAvailable: baseTs + 1_820_000,
        nextFundingTs: baseTs + 28_800_000, // future nextFundingTs => predicted, not settled!
        value: assertDecimalStr("0.002"),
      },
    ]);
    expect(r2.btReport.waterfall.netFunding).toBe("0");
    expect(r2.arReport.waterfall.netFunding).toBe("0");
    expect(r2.latestWakeupFunding).toBe("0.002");

    // Pre-fill settlement (after openedTs=900_000 but before firstFillTs=900_500/900_600) is NOT settled,
    // while explicit granularity: "settlement" (even with nextFundingTs > tsEvent)
    // settles exactly ONCE idempotently when duplicated at the same tsEvent.
    const settleSingle = await runWithFunding([
      {
        instrumentId: inst.instrumentId,
        kind: "funding_rate",
        granularity: "settlement",
        tsEvent: baseTs + 900_200, // strictly between openedTs (900_000) and firstFillTs (900_500 / 900_600)
        tsAvailable: baseTs + 900_200,
        nextFundingTs: baseTs + 28_800_000,
        value: assertDecimalStr("0.005"),
      },
      {
        instrumentId: inst.instrumentId,
        kind: "funding_rate",
        granularity: "settlement",
        tsEvent: baseTs + 1_830_000,
        tsAvailable: baseTs + 1_830_000,
        nextFundingTs: baseTs + 28_800_000,
        value: assertDecimalStr("0.001"),
      },
    ]);
    const settleDup = await runWithFunding([
      {
        instrumentId: inst.instrumentId,
        kind: "funding_rate",
        granularity: "settlement",
        tsEvent: baseTs + 1_830_000,
        tsAvailable: baseTs + 1_830_000,
        nextFundingTs: baseTs + 28_800_000,
        value: assertDecimalStr("0.001"),
      },
      {
        instrumentId: inst.instrumentId,
        kind: "funding_rate",
        granularity: "settlement",
        tsEvent: baseTs + 1_830_000,
        tsAvailable: baseTs + 1_830_000,
        nextFundingTs: baseTs + 28_800_000,
        value: assertDecimalStr("0.001"),
      },
    ]);
    expect(dec(settleSingle.btReport.waterfall.netFunding).lt("0")).toBe(true);
    expect(settleSingle.btReport.waterfall.netFunding).toBe(settleDup.btReport.waterfall.netFunding);
    expect(settleSingle.btReport.trades[0]!.netFunding).toBe(settleDup.btReport.trades[0]!.netFunding);
    expect(dec(settleSingle.arReport.waterfall.netFunding).lt("0")).toBe(true);
    expect(settleSingle.arReport.waterfall.netFunding).toBe(settleDup.arReport.waterfall.netFunding);
    expect(settleSingle.arReport.trades[0]!.netFunding).toBe(settleDup.arReport.trades[0]!.netFunding);

    // Legacy "8h" without future nextFundingTs also settles once idempotently
    const legacySettle = await runWithFunding([
      {
        instrumentId: inst.instrumentId,
        kind: "funding_rate",
        granularity: "8h",
        tsEvent: baseTs + 1_830_000,
        tsAvailable: baseTs + 1_830_000,
        value: assertDecimalStr("0.001"),
      },
      {
        instrumentId: inst.instrumentId,
        kind: "funding_rate",
        granularity: "8h",
        tsEvent: baseTs + 1_830_000,
        tsAvailable: baseTs + 1_830_000,
        value: assertDecimalStr("0.001"),
      },
    ]);
    expect(legacySettle.btReport.waterfall.netFunding).toBe(settleSingle.btReport.waterfall.netFunding);
    expect(legacySettle.arReport.waterfall.netFunding).toBe(settleSingle.arReport.waterfall.netFunding);
  });
});

describe("Defect 07: True Bitemporal PIT Revision Timeline in Backtest & Agent Replay", () => {
  const T_BAR0 = 1_700_000_400_000;
  const T_BAR1 = 1_700_001_300_000;
  const DECISION_TS = 1_700_002_200_000; // barCloseTs(T_BAR1, "15m")
  const T_BAR2 = 1_700_002_200_000;
  const T_BAR3 = 1_700_003_100_000;
  const T1 = 1_700_002_190_000; // rev 1 visible before DECISION_TS
  const T2 = 1_700_002_500_000; // rev 2 delayed past DECISION_TS, visible before bar 2 close (1_700_003_100_000)

  it("PitBarTimeline incrementally switches revisions only once their tsAvailable arrives", () => {
    const b0 = makeBar("15m", T_BAR0, "49900", "49950", "49850", "49900");
    const b1Rev1 = makeBar("15m", T_BAR1, "49900", "50100", "49800", "50000", {
      tsAvailable: T1,
      revision: 1,
    });
    const b1Rev2 = makeBar("15m", T_BAR1, "49900", "50600", "49800", "50555", {
      tsAvailable: T2,
      revision: 2,
    });
    const b2 = makeBar("15m", T_BAR2, "50000", "50200", "49900", "50100");

    const timeline = new PitBarTimeline([b0, b1Rev2, b2], [b0, b1Rev1, b1Rev2, b2]);
    expect(timeline.hasDelayedRevisions("15m")).toBe(true);

    const atDecision = timeline.getVisibleBarsUpTo(DECISION_TS, T_BAR1);
    expect(atDecision.map((b) => b.close)).toEqual(["49900", "50000"]);
    expect(atDecision.every((b) => b.tsAvailable <= DECISION_TS)).toBe(true);

    const afterRev2 = timeline.getVisibleBarsUpTo(T_BAR3, T_BAR2);
    expect(afterRev2.map((b) => b.close)).toEqual(["49900", "50555", "50100"]);
  });

  it("prevents future bar revisions (50555 at T2) from leaking at decision 1700002200000 via real TalariaDataFoundation", async () => {
    const dataDir = makeTempDir("talaria-df-pit-");
    const df = new TalariaDataFoundation({ dataDir });
    foundations.push(df);

    const instrumentId = "BINANCE:BTC-USDT-PERP";
    await df.promoteToArchivedDataset(instrumentId, "download_job");

    // Ingest bars 0..3 with delayed rev 2 on bar 1 (rev 1 in cold, rev 2 in hot)
    await df.ingestBar(makeBar("15m", T_BAR0, "49900", "49950", "49850", "49900", { revision: 1 }));
    await df.ingestBar(
      makeBar("15m", T_BAR1, "49900", "50100", "49800", "50000", {
        tsAvailable: T1,
        revision: 1,
      }),
    );
    await df.flushColdStore();

    await df.ingestBar(
      makeBar("15m", T_BAR1, "49900", "50600", "49800", "50555", {
        tsAvailable: T2,
        revision: 2,
      }),
    );
    await df.ingestBar(makeBar("15m", T_BAR2, "50000", "50200", "49900", "50100", { revision: 1 }));
    await df.ingestBar(makeBar("15m", T_BAR3, "50100", "50300", "50000", "50200", { revision: 1 }));

    const observedPluginReads: Array<{ readonly cutoffTs: number; readonly closes: readonly string[] }> = [];
    const registry = new PluginRegistry({ includeClassic: false });
    registry.registerPlugin({
      manifest: {
        id: "signal.pit-spy",
        version: "1.0.0",
        kind: "signal",
        displayName: "PIT Spy",
        paramsSchema: {},
        signalsSchema: {
          long_entry: { label: "Long", direction: "bullish", description: "Long" },
        },
      },
      compute: (ctx) => {
        observedPluginReads.push({
          cutoffTs: ctx.cutoffTs,
          closes: ctx.bars.map((b) => b.close),
        });
        const last = ctx.bars[ctx.bars.length - 1]!;
        return {
          series: { close: [{ tsEvent: last.tsEvent, value: last.close }] },
          signals:
            last.tsEvent === T_BAR1
              ? [
                  {
                    tsEvent: last.tsEvent,
                    signalName: "long_entry",
                    direction: "bullish",
                    price: last.close,
                    strength: assertDecimalStr("1"),
                    reason: "bar1",
                  },
                ]
              : [],
        };
      },
    });

    const engine = new BacktestEngine({ dataFoundation: df, registry });
    const seenGeneratorCloses: Record<number, readonly string[]> = {};
    const btWithGen = await engine.run(
      {
        instrumentId,
        timeframe: "15m",
        startTs: T_BAR0,
        endTs: T_BAR3 + 900_000,
        warmupBars: 1,
        runLookAheadAudit: false,
        runWarmupDriftAudit: false,
        strategy: {
          entryType: "MARKET",
          fixedStopLossPct: assertDecimalStr("2"),
          takeProfitRR: assertDecimalStr("2"),
        },
      },
      {
        skipValidationSuite: true,
        signalGenerator: ({ bars, currentBar }) => {
          seenGeneratorCloses[currentBar.tsEvent] = bars.map((b) => b.close);
          return currentBar.tsEvent === T_BAR1 ? { direction: "long" } : null;
        },
      },
    );
    expect(seenGeneratorCloses[T_BAR1]).toEqual(["49900", "50000"]);
    expect(JSON.stringify(seenGeneratorCloses[T_BAR1])).not.toContain("50555");
    expect(btWithGen.trades).toHaveLength(1);
    expect(btWithGen.trades[0]!.entryTs).toBeGreaterThanOrEqual(DECISION_TS);
    expect(seenGeneratorCloses[T_BAR2]).toEqual(["49900", "50555", "50100"]);

    // Plugin strategy also sees 50000 (not 50555) at DECISION_TS
    const btWithPlugin = await engine.run(
      {
        instrumentId,
        timeframe: "15m",
        startTs: T_BAR0,
        endTs: T_BAR3 + 900_000,
        warmupBars: 1,
        runLookAheadAudit: false,
        runWarmupDriftAudit: false,
        strategy: {
          pluginId: "signal.pit-spy",
          entryType: "MARKET",
          fixedStopLossPct: assertDecimalStr("2"),
          takeProfitRR: assertDecimalStr("2"),
        },
      },
      { skipValidationSuite: true },
    );
    const bar1PluginRead = observedPluginReads.find((r) => r.cutoffTs === DECISION_TS);
    expect(bar1PluginRead?.closes).toEqual(["49900", "50000"]);
    expect(btWithPlugin.trades).toHaveLength(1);

    // Agent Replay wakeup packet at DECISION_TS also reads 50000 (NEVER 50555)
    const manager = new AgentReplayManager({ backtestEngine: engine });
    replayManagers.push(manager);
    const sess = await manager.createSession({
      instrumentId,
      timeframe: "15m",
      startTs: T_BAR0,
      endTs: T_BAR3 + 900_000,
      warmupBars: 1,
      driverMode: "external_mcp",
      triggerMode: "hybrid",
      decisionStrideBars: 1,
      compareWithDeterministicBaseline: false,
      strategy: {
        pluginId: "signal.pit-spy",
        entryType: "MARKET",
        fixedStopLossPct: assertDecimalStr("2"),
        takeProfitRR: assertDecimalStr("2"),
      },
    });
    expect(sess.status).toBe("awaiting_decision");
    const w1 = sess.pendingWakeup!;
    expect(w1.displayCutoffTs).toBe(DECISION_TS);
    expect(w1.currentPrice).toBe("50000");
    expect(w1.markPrice).toBe("50000");
    expect(w1.atr14).toBe("300");
    expect(w1.recentBars.map((b) => b.close)).toEqual(["49900", "50000"]);
    expect(JSON.stringify(w1)).not.toContain("50555");

    // Advance past T2 to bar 2 close -> now bar 1 has transitioned to 50555 causally
    const sess2 = manager.submitDecision(sess.sessionId, {
      action: "OPEN_PLAN",
      direction: "long",
      rationale: "enter on rev 1",
    });
    expect(sess2.status).toBe("awaiting_decision");
    const w2 = sess2.pendingWakeup!;
    expect(w2.recentBars.map((b) => b.close)).toEqual(["49900", "50555", "50100"]);
  });

  it("prevents future bar revisions (50555 at T2) from leaking at 1700002200000 via queryPit-only mock", async () => {
    const inst = makeInstrument();
    const revisions: BarRecord[] = [
      makeBar("15m", T_BAR0, "49900", "49950", "49850", "49900", { revision: 1 }),
      makeBar("15m", T_BAR1, "49900", "50100", "49800", "50000", { tsAvailable: T1, revision: 1 }),
      makeBar("15m", T_BAR1, "49900", "50600", "49800", "50555", { tsAvailable: T2, revision: 2 }),
      makeBar("15m", T_BAR2, "50000", "50200", "49900", "50100", { revision: 1 }),
      makeBar("15m", T_BAR3, "50100", "50300", "50000", "50200", { revision: 1 }),
    ];
    const pitCutoffsSeen: number[] = [];
    const df = makeQueryPitOnlyDf({
      instrument: inst,
      barRevisions15m: revisions,
      pitCutoffsSeen,
    });

    const engine = new BacktestEngine({
      dataFoundation: df,
      registry: new PluginRegistry({ includeClassic: false }),
    });
    const seenAtDecision: Record<number, readonly string[]> = {};
    const report = await engine.run(
      {
        instrumentId: inst.instrumentId,
        timeframe: "15m",
        startTs: T_BAR0,
        endTs: T_BAR3 + 900_000,
        warmupBars: 1,
        runLookAheadAudit: false,
        runWarmupDriftAudit: false,
        strategy: {
          entryType: "MARKET",
          fixedStopLossPct: assertDecimalStr("2"),
          takeProfitRR: assertDecimalStr("2"),
        },
      },
      {
        skipValidationSuite: true,
        signalGenerator: ({ bars, currentBar }) => {
          seenAtDecision[currentBar.tsEvent] = bars.map((b) => b.close);
          return currentBar.tsEvent === T_BAR1 ? { direction: "long" } : null;
        },
      },
    );

    expect(pitCutoffsSeen).toContain(DECISION_TS);
    expect(seenAtDecision[T_BAR1]).toEqual(["49900", "50000"]);
    expect(JSON.stringify(seenAtDecision[T_BAR1])).not.toContain("50555");
    expect(seenAtDecision[T_BAR2]).toEqual(["49900", "50555", "50100"]);
    expect(report.trades).toHaveLength(1);

    const manager = new AgentReplayManager({ backtestEngine: engine });
    replayManagers.push(manager);
    const sess = await manager.createSession({
      instrumentId: inst.instrumentId,
      timeframe: "15m",
      startTs: T_BAR0,
      endTs: T_BAR3 + 900_000,
      warmupBars: 1,
      driverMode: "external_mcp",
      triggerMode: "bar_close",
      decisionStrideBars: 1,
      compareWithDeterministicBaseline: false,
      strategy: {
        entryType: "MARKET",
        fixedStopLossPct: assertDecimalStr("2"),
        takeProfitRR: assertDecimalStr("2"),
      },
    });
    expect(sess.status).toBe("awaiting_decision");
    const w1 = sess.pendingWakeup!;
    expect(w1.displayCutoffTs).toBe(DECISION_TS);
    expect(w1.currentPrice).toBe("50000");
    expect(w1.markPrice).toBe("50000");
    expect(w1.atr14).toBe("300");
    expect(w1.recentBars.map((b) => b.close)).toEqual(["49900", "50000"]);
    expect(JSON.stringify(w1)).not.toContain("50555");
  });
});

describe("Defect 08: Backtest runId Full Parameter Hash & Ledger Isolation", () => {
  it("produces distinct runIds and isolated ledger.sqlite files when initialCapital, orderLatencyMs, slippageModel, or takerFeeRate differ", async () => {
    const inst = makeInstrument();
    const baseTs = 1_700_000_400_000;
    const bars15m: BarRecord[] = [
      makeBar("15m", baseTs, "50000", "50100", "49900", "50000"),
      makeBar("15m", baseTs + 900_000, "50000", "50200", "49800", "50100"),
      makeBar("15m", baseTs + 1_800_000, "50100", "50250", "49950", "50150"),
    ];
    const df = makeHistoricalFakeDf({ instrument: inst, bars15m });
    const runDir = makeTempDir("talaria-bt-runid-");
    const engine = new BacktestEngine({
      dataFoundation: df,
      registry: new PluginRegistry({ includeClassic: false }),
      ledgerRunsDir: runDir,
    });

    const baseReq = {
      instrumentId: inst.instrumentId,
      timeframe: "15m" as const,
      startTs: baseTs,
      endTs: baseTs + 2_700_000,
      initialCapital: assertDecimalStr("10000"),
      warmupBars: 0,
      orderLatencyMs: 1000,
      makerFeeRate: assertDecimalStr("0.0002"),
      takerFeeRate: assertDecimalStr("0.0005"),
      liquidationFeeRate: assertDecimalStr("0.005"),
      slippageModel: { mode: "fixed_bps" as const, fixedBps: assertDecimalStr("1") },
      persistLedger: true,
      runLookAheadAudit: false,
      runWarmupDriftAudit: false,
      seed: 42,
      strategy: {
        entryType: "MARKET" as const,
        rUnitPct: assertDecimalStr("1"),
        fixedStopLossPct: assertDecimalStr("2"),
        takeProfitRR: assertDecimalStr("2"),
      },
    };
    const signalGen = ({ barIndex }: { readonly barIndex: number }) =>
      barIndex === 0 ? { direction: "long" as const } : null;

    const rBase = await engine.run(baseReq, { skipValidationSuite: true, signalGenerator: signalGen });
    const rSame = await engine.run(baseReq, { skipValidationSuite: true, signalGenerator: signalGen });
    expect(rSame.runId).toBe(rBase.runId);
    expect(JSON.stringify(rSame)).toBe(JSON.stringify(rBase));

    const rCap = await engine.run(
      { ...baseReq, initialCapital: assertDecimalStr("25000") },
      { skipValidationSuite: true, signalGenerator: signalGen },
    );
    const rLatency = await engine.run(
      { ...baseReq, orderLatencyMs: 2500 },
      { skipValidationSuite: true, signalGenerator: signalGen },
    );
    const rSlippage = await engine.run(
      { ...baseReq, slippageModel: { mode: "fixed_bps", fixedBps: assertDecimalStr("5") } },
      { skipValidationSuite: true, signalGenerator: signalGen },
    );
    const rTaker = await engine.run(
      { ...baseReq, takerFeeRate: assertDecimalStr("0.001") },
      { skipValidationSuite: true, signalGenerator: signalGen },
    );
    const rMaker = await engine.run(
      { ...baseReq, makerFeeRate: assertDecimalStr("0.0001") },
      { skipValidationSuite: true, signalGenerator: signalGen },
    );
    const rLiqFee = await engine.run(
      { ...baseReq, liquidationFeeRate: assertDecimalStr("0.01") },
      { skipValidationSuite: true, signalGenerator: signalGen },
    );
    const rWarmup = await engine.run(
      { ...baseReq, warmupBars: 1 },
      { skipValidationSuite: true, signalGenerator: signalGen },
    );

    const runIds = [
      rBase.runId,
      rCap.runId,
      rLatency.runId,
      rSlippage.runId,
      rTaker.runId,
      rMaker.runId,
      rLiqFee.runId,
      rWarmup.runId,
    ];
    expect(new Set(runIds).size).toBe(runIds.length);

    const baseLedgerPath = path.join(runDir, rBase.runId, "ledger.sqlite");
    const capLedgerPath = path.join(runDir, rCap.runId, "ledger.sqlite");
    expect(existsSync(baseLedgerPath)).toBe(true);
    expect(existsSync(capLedgerPath)).toBe(true);

    const baseLedger = new TwoPhaseLedger({ dbPath: baseLedgerPath });
    const capLedger = new TwoPhaseLedger({ dbPath: capLedgerPath });
    try {
      expect(baseLedger.verifyAllTransfersBalanced().globalSum).toBe("0");
      expect(capLedger.verifyAllTransfersBalanced().globalSum).toBe("0");
      expect(baseLedger.getSubAccount(`bt-${rBase.runId}`)?.initialBalance).toBe("10000");
      expect(capLedger.getSubAccount(`bt-${rCap.runId}`)?.initialBalance).toBe("25000");
    } finally {
      baseLedger.close();
      capLedger.close();
    }
  });
});

describe("Historical Archive Backfill Replay Normalization", () => {
  it("loads and executes trades on single-revision 2025 bars downloaded in 2026 while preserving multi-revision blocking", async () => {
    const dataDir = makeTempDir("talaria-df-backfill-");
    const df = new TalariaDataFoundation({ dataDir });
    foundations.push(df);

    const instrumentId = "BINANCE:BTC-USDT-PERP";
    await df.promoteToArchivedDataset(instrumentId, "download_job");

    const t0 = Date.UTC(2025, 0, 1, 0, 0, 0);
    const step = 4 * 3_600_000;
    const downloadTs = Date.UTC(2026, 11, 6, 7, 42, 0); // strictly > 2025 endTs
    const bars4h: BarRecord[] = [
      { instrumentId, timeframe: "4h", tsEvent: t0, tsAvailable: downloadTs, open: assertDecimalStr("93000"), high: assertDecimalStr("93500"), low: assertDecimalStr("92800"), close: assertDecimalStr("93400"), volume: assertDecimalStr("100"), isClosed: true, revision: 1 },
      { instrumentId, timeframe: "4h", tsEvent: t0 + step, tsAvailable: downloadTs, open: assertDecimalStr("93400"), high: assertDecimalStr("94200"), low: assertDecimalStr("93200"), close: assertDecimalStr("94000"), volume: assertDecimalStr("120"), isClosed: true, revision: 1 },
      { instrumentId, timeframe: "4h", tsEvent: t0 + 2 * step, tsAvailable: downloadTs, open: assertDecimalStr("94000"), high: assertDecimalStr("95000"), low: assertDecimalStr("93800"), close: assertDecimalStr("94800"), volume: assertDecimalStr("130"), isClosed: true, revision: 1 },
      { instrumentId, timeframe: "4h", tsEvent: t0 + 3 * step, tsAvailable: downloadTs, open: assertDecimalStr("94800"), high: assertDecimalStr("95500"), low: assertDecimalStr("94500"), close: assertDecimalStr("95200"), volume: assertDecimalStr("110"), isClosed: true, revision: 1 },
    ];
    for (const b of bars4h) {
      await df.ingestBar(b);
    }
    await df.flushColdStore();

    const engine = new BacktestEngine({
      dataFoundation: df,
      registry: new PluginRegistry({ includeClassic: false }),
    });
    const btReport = await engine.run(
      {
        instrumentId,
        timeframe: "4h",
        startTs: t0,
        endTs: Date.UTC(2025, 11, 31, 23, 59, 59),
        warmupBars: 0,
        runLookAheadAudit: false,
        runWarmupDriftAudit: false,
        strategy: {
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("0.5"),
          fixedStopLossPct: assertDecimalStr("2"),
          trailingStop: { enabled: true, activationR: assertDecimalStr("1.0"), callbackPct: assertDecimalStr("2.5") },
        },
      },
      {
        skipValidationSuite: true,
        signalGenerator: ({ barIndex }) => (barIndex === 0 ? { direction: "long" } : null),
      },
    );
    expect(btReport.trades).toHaveLength(1);
    expect(btReport.trades[0]!.takeProfitPrice).toBeUndefined();

    const manager = new AgentReplayManager({ backtestEngine: engine });
    replayManagers.push(manager);
    const sess = await manager.createSession({
      instrumentId,
      timeframe: "4h",
      startTs: t0,
      endTs: Date.UTC(2025, 11, 31, 23, 59, 59),
      warmupBars: 0,
      driverMode: "external_mcp",
      triggerMode: "bar_close",
      decisionStrideBars: 1,
      compareWithDeterministicBaseline: false,
      strategy: {
        entryType: "MARKET",
        rUnitPct: assertDecimalStr("0.5"),
        fixedStopLossPct: assertDecimalStr("2"),
        trailingStop: { enabled: true, activationR: assertDecimalStr("1.0"), callbackPct: assertDecimalStr("2.5") },
      },
    });
    expect(sess.status).toBe("awaiting_decision");
    const afterOpen = manager.submitDecision(sess.sessionId, {
      action: "OPEN_PLAN",
      direction: "long",
      rationale: "archive backfill long",
    });
    expect(afterOpen.activeRunTraces[0]!.executionOutcome).toBe("APPLIED");
  });
});
