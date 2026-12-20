import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type DataFoundationPort,
  type HistoricalRangeDataset,
  type HistoricalRangeQueryOptions,
  type Instrument,
  type PitQueryOptions,
  type PointInTimeView,
} from "@talaria/types";
import { PluginRegistry } from "@talaria/core";
import {
  AgentReplayConflictError,
  AgentReplayManager,
  BacktestEngine,
  aggregateSyntheticBars,
  generateRandomWalkBars,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-ar-engine-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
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

function makeFakeDf(params: {
  readonly instrument: Instrument;
  readonly barsPrimary: readonly BarRecord[];
  readonly bars1m: readonly BarRecord[];
}): DataFoundationPort {
  const { instrument, barsPrimary, bars1m } = params;
  return {
    instruments: {
      get: (id) => (id === instrument.instrumentId ? instrument : null),
      list: () => [instrument],
      findBySymbol: (v, s) =>
        v === instrument.venue && s === instrument.symbol ? instrument : null,
    },
    async *subscribeRealtime() {},
    async queryPit(opts: PitQueryOptions): Promise<PointInTimeView> {
      const src = opts.timeframe === "1m" ? bars1m : barsPrimary;
      const filtered = src.filter((b) => b.tsAvailable <= opts.cutoffTs).slice(-opts.limitBars);
      return {
        instrument,
        timeframe: opts.timeframe,
        cutoffTs: opts.cutoffTs,
        bars: filtered,
        derivatives: [],
      };
    },
    async queryHistoricalRange(opts: HistoricalRangeQueryOptions): Promise<HistoricalRangeDataset> {
      const primary = opts.timeframe === "1m" ? bars1m : barsPrimary;
      return {
        instrument,
        timeframe: opts.timeframe,
        startTs: opts.startTs,
        endTs: opts.endTs,
        cutoffTs: opts.cutoffTs,
        bars: primary.filter(
          (b) => b.tsEvent >= opts.startTs && b.tsEvent <= opts.endTs && b.tsAvailable <= opts.cutoffTs,
        ),
        executionBars1m: bars1m.filter(
          (b) => b.tsEvent >= opts.startTs && b.tsEvent <= opts.endTs && b.tsAvailable <= opts.cutoffTs,
        ),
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
}

function makeCustom1mBar(tsEvent: number, open: string, high: string, low: string, close: string): BarRecord {
  return {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: "1m",
    tsEvent,
    tsAvailable: tsEvent + 60_000,
    open: assertDecimalStr(open),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("100"),
    isClosed: true,
  };
}

async function waitForTerminalSession(
  manager: AgentReplayManager,
  sessionId: string,
  timeoutMs = 15_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rec = manager.getSession(sessionId);
    if (
      rec.status === "completed" ||
      rec.status === "failed" ||
      rec.status === "cancelled"
    ) {
      return rec;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for session ${sessionId}`);
}

describe("Agent Historical Replay Engine", () => {
  it("runs built_in_stochastic multi-run Monte Carlo with A/B baseline and strict zero waterfall residual", async () => {
    const instrument = makeInstrument();
    const startTs = 1_700_000_000_000;
    const bars1m = generateRandomWalkBars({
      seed: 101,
      barCount: 300,
      instrumentId: instrument.instrumentId,
      timeframe: "1m",
      startTs,
      initialPrice: 50_000,
      volatilityPerBar: 0.004,
      priceDecimals: 1,
    });
    const bars15m = aggregateSyntheticBars(bars1m, "15m");
    const df = makeFakeDf({ instrument, barsPrimary: bars15m, bars1m });
    const registry = new PluginRegistry({ includeClassic: false });
    const backtestEngine = new BacktestEngine({ dataFoundation: df, registry });
    const manager = new AgentReplayManager({ backtestEngine });

    try {
      const created = await manager.createSession({
        instrumentId: instrument.instrumentId,
        timeframe: "15m",
        startTs,
        endTs: bars15m[bars15m.length - 1]!.tsEvent,
        warmupBars: 3,
        driverMode: "built_in_stochastic",
        triggerMode: "bar_close",
        decisionStrideBars: 2,
        runs: 3,
        temperature: assertDecimalStr("0.9"),
        seed: 7,
        compareWithDeterministicBaseline: true,
        strategy: {
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("2"),
          takeProfitRR: assertDecimalStr("2"),
        },
      });

      const completed = await waitForTerminalSession(manager, created.sessionId);
      expect(completed.status).toBe("completed");
      expect(completed.runs).toHaveLength(3);
      expect(completed.monteCarlo).toBeTruthy();
      expect(completed.monteCarlo!.completedRuns).toBe(3);
      expect(completed.monteCarlo!.baselineComparison).toBeTruthy();
      for (const run of completed.runs) {
        expect(run.traces.length).toBeGreaterThan(0);
        expect(run.report.waterfall.identityResidual).toBe("0");
      }
    } finally {
      await manager.dispose();
    }
  });

  it("enforces anti-memorization anonymization and inverse price mapping on external_mcp sessions", async () => {
    const instrument = makeInstrument();
    const startTs = 1_700_000_000_000;
    const bars1m: BarRecord[] = [];
    for (let i = 0; i < 12; i += 1) {
      const px = String(50000 + i * 100);
      bars1m.push(makeCustom1mBar(startTs + i * 60_000, px, String(50050 + i * 100), String(49950 + i * 100), px));
    }
    const df = makeFakeDf({ instrument, barsPrimary: bars1m, bars1m });
    const registry = new PluginRegistry({ includeClassic: false });
    const backtestEngine = new BacktestEngine({ dataFoundation: df, registry });
    const manager = new AgentReplayManager({ backtestEngine });

    try {
      const session = await manager.createSession({
        instrumentId: instrument.instrumentId,
        timeframe: "1m",
        startTs,
        endTs: bars1m[bars1m.length - 1]!.tsEvent,
        warmupBars: 2,
        driverMode: "external_mcp",
        triggerMode: "bar_close",
        decisionStrideBars: 1,
        thinkingLatencyMs: 5000,
        orderLatencyMs: 1000,
        anonymize: {
          enabled: true,
          aliasSymbol: "ASSET-X",
          normalizePriceBase: assertDecimalStr("100"),
        },
        compareWithDeterministicBaseline: false,
        strategy: {
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("2"),
          takeProfitRR: assertDecimalStr("2"),
        },
      });

      expect(session.status).toBe("awaiting_decision");
      const wakeup = session.pendingWakeup!;
      expect(wakeup).toBeTruthy();
      expect(wakeup.anonymized).toBe(true);
      expect(wakeup.displaySymbol).toBe("ASSET-X");
      // Real symbol/venue MUST NOT leak anywhere in the anonymized wakeup packet
      const serialized = JSON.stringify(wakeup);
      expect(serialized).not.toContain("BTC");
      expect(serialized).not.toContain("BINANCE");
      // Shifted to year 2000
      expect(wakeup.displayCutoffTs).toBeLessThan(950_000_000_000);
      // Normalized near base 100
      expect(Number(wakeup.currentPrice)).toBeGreaterThan(95);
      expect(Number(wakeup.currentPrice)).toBeLessThan(105);

      // Submit OPEN_PLAN using normalized SL price "98" (should map back to ~49000)
      let cur = manager.submitDecision(session.sessionId, {
        action: "OPEN_PLAN",
        direction: "long",
        stopLossPrice: assertDecimalStr("98"),
        takeProfitPrice: assertDecimalStr("110"),
        rationale: "Long breakout on anonymized ASSET-X",
      });
      while (cur.status === "awaiting_decision") {
        cur = manager.submitDecision(session.sessionId, {
          action: "HOLD",
          rationale: "Hold",
        });
      }
      expect(cur.status).toBe("completed");
      expect(cur.runs[0]!.report.trades).toHaveLength(1);
      expect(Number(cur.runs[0]!.report.trades[0]!.stopLossPrice)).toBeCloseTo(49000, 0);
      expect(cur.runs[0]!.report.waterfall.identityResidual).toBe("0");
    } finally {
      await manager.dispose();
    }
  });

  it("enforces dual latency wall and full intervention lifecycle (TIGHTEN_STOP, BE, REDUCE, CLOSE) with zero residual", async () => {
    const instrument = makeInstrument();
    const startTs = 1_700_000_000_000;
    // Steady uptrend 50000 -> 51400 across 15 1m bars
    const bars1m: BarRecord[] = [];
    for (let i = 0; i < 15; i += 1) {
      const px = String(50000 + i * 100);
      bars1m.push(
        makeCustom1mBar(
          startTs + i * 60_000,
          px,
          String(50040 + i * 100),
          String(49960 + i * 100),
          px,
        ),
      );
    }
    const df = makeFakeDf({ instrument, barsPrimary: bars1m, bars1m });
    const registry = new PluginRegistry({ includeClassic: false });
    const backtestEngine = new BacktestEngine({ dataFoundation: df, registry });
    const manager = new AgentReplayManager({ backtestEngine });

    try {
      // Bar 2 closes at startTs + 180_000. With thinkingLatencyMs=60_000 + orderLatencyMs=1_000:
      // eligibleTs = startTs + 241_000 -> cannot fill on Bar 3 (closes startTs + 240_000), fills on Bar 4 (50400)!
      let cur = await manager.createSession({
        instrumentId: instrument.instrumentId,
        timeframe: "1m",
        startTs,
        endTs: bars1m[bars1m.length - 1]!.tsEvent,
        warmupBars: 2,
        driverMode: "external_mcp",
        triggerMode: "bar_close",
        decisionStrideBars: 1,
        thinkingLatencyMs: 60_000,
        orderLatencyMs: 1_000,
        compareWithDeterministicBaseline: false,
        strategy: {
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("2"),
          takeProfitRR: assertDecimalStr("5"),
        },
      });

      // Verify PIT clamping: wakeup at bar 2 only sees bars <= bar 2
      expect(cur.pendingWakeup!.recentBars.at(-1)!.displayTs).toBe(
        cur.pendingWakeup!.displayCutoffTs,
      );

      // Wakeup 1 (Bar 2, price 50200): OPEN_PLAN long
      cur = manager.submitDecision(cur.sessionId, {
        action: "OPEN_PLAN",
        direction: "long",
        stopLossPrice: assertDecimalStr("49000"),
        takeProfitPrice: assertDecimalStr("55000"),
        rationale: "Enter long with 60s thinking latency",
        thinkingLatencyMs: 60_000,
      });

      // Wakeup 2 (Bar 3, price 50300): entry MUST NOT be filled yet due to dual latency wall!
      expect(cur.pendingWakeup!.activePosition).toBeNull();
      cur = manager.submitDecision(cur.sessionId, {
        action: "HOLD",
        rationale: "Waiting for order arrival after latency",
        thinkingLatencyMs: 5_000,
      });

      // Wakeup 3 (Bar 4, price 50400): entry is now filled!
      expect(cur.pendingWakeup!.activePosition).not.toBeNull();
      expect(Number(cur.pendingWakeup!.activePosition!.entryAvgPrice)).toBeGreaterThanOrEqual(50400);

      // Try widening SL to 48000 -> MUST be rejected as INVALID_STOP
      cur = manager.submitDecision(cur.sessionId, {
        action: "TIGHTEN_STOP",
        stopLossPrice: assertDecimalStr("48000"),
        rationale: "Illegal stop widen test",
        thinkingLatencyMs: 1_000,
      });
      expect(cur.activeRunTraces.at(-1)!.executionOutcome).toBe("INVALID_STOP");

      // Valid TIGHTEN_STOP to 49800
      cur = manager.submitDecision(cur.sessionId, {
        action: "TIGHTEN_STOP",
        stopLossPrice: assertDecimalStr("49800"),
        rationale: "Tighten risk",
        thinkingLatencyMs: 1_000,
      });
      expect(cur.activeRunTraces.at(-1)!.executionOutcome).toBe("APPLIED");

      // MOVE_TO_BREAKEVEN
      cur = manager.submitDecision(cur.sessionId, {
        action: "MOVE_TO_BREAKEVEN",
        rationale: "Lock breakeven",
        thinkingLatencyMs: 1_000,
      });
      expect(cur.activeRunTraces.at(-1)!.executionOutcome).toBe("APPLIED");

      // REDUCE_POSITION 50%
      cur = manager.submitDecision(cur.sessionId, {
        action: "REDUCE_POSITION",
        reduceRatioPct: assertDecimalStr("50"),
        rationale: "Take partial profit",
        thinkingLatencyMs: 1_000,
      });
      expect(cur.activeRunTraces.at(-1)!.executionOutcome).toBe("APPLIED");

      // Advance one bar so reduce fills, then CLOSE_POSITION remainder
      cur = manager.submitDecision(cur.sessionId, {
        action: "CLOSE_POSITION",
        rationale: "Close remaining position",
        thinkingLatencyMs: 1_000,
      });
      expect(cur.activeRunTraces.at(-1)!.executionOutcome).toBe("APPLIED");

      while (cur.status === "awaiting_decision") {
        cur = manager.submitDecision(cur.sessionId, {
          action: "HOLD",
          rationale: "Finish remaining bars",
        });
      }

      expect(cur.status).toBe("completed");
      const rep = cur.runs[0]!.report;
      expect(rep.trades).toHaveLength(1);
      expect(rep.waterfall.identityResidual).toBe("0");
    } finally {
      await manager.dispose();
    }
  });

  it("supports llm_endpoint mode, strips apiKey from persisted record, and safely falls back on malformed output", async () => {
    const instrument = makeInstrument();
    const startTs = 1_700_000_000_000;
    const bars1m = generateRandomWalkBars({
      seed: 22,
      barCount: 25,
      instrumentId: instrument.instrumentId,
      timeframe: "1m",
      startTs,
      initialPrice: 50_000,
      volatilityPerBar: 0.002,
      priceDecimals: 1,
    });
    const df = makeFakeDf({ instrument, barsPrimary: bars1m, bars1m });
    const registry = new PluginRegistry({ includeClassic: false });
    const backtestEngine = new BacktestEngine({ dataFoundation: df, registry });

    let callCount = 0;
    const mockLlmFetch: typeof fetch = async () => {
      callCount += 1;
      const content =
        callCount === 1
          ? JSON.stringify({
              action: "OPEN_PLAN",
              direction: "long",
              rationale: "LLM detected early trend momentum",
              confidence: "0.82",
            })
          : callCount === 2
            ? "NOT_VALID_JSON_!!!"
            : JSON.stringify({
                action: "HOLD",
                rationale: "Continue holding position",
              });
      return new Response(
        JSON.stringify({
          choices: [{ message: { content } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const manager = new AgentReplayManager({
      backtestEngine,
      llmFetch: mockLlmFetch,
    });

    try {
      const created = await manager.createSession({
        instrumentId: instrument.instrumentId,
        timeframe: "1m",
        startTs,
        endTs: bars1m[bars1m.length - 1]!.tsEvent,
        warmupBars: 4,
        driverMode: "llm_endpoint",
        triggerMode: "bar_close",
        decisionStrideBars: 4,
        runs: 1,
        compareWithDeterministicBaseline: false,
        llmEndpoint: {
          baseUrl: "https://mock-llm.local/v1",
          model: "gpt-mock",
          apiKey: "sk-super-secret-do-not-leak",
        },
        strategy: {
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("2"),
          takeProfitRR: assertDecimalStr("2"),
        },
      });

      // Secret API key MUST NEVER be stored or returned in session record
      expect("apiKey" in (created.request.llmEndpoint ?? {})).toBe(false);
      expect(JSON.stringify(created)).not.toContain("sk-super-secret-do-not-leak");

      const done = await waitForTerminalSession(manager, created.sessionId);
      expect(done.status).toBe("completed");
      expect(done.runs[0]!.traces[0]!.decision.action).toBe("OPEN_PLAN");
      expect(done.runs[0]!.traces[0]!.decision.isFallback).toBeUndefined();
      // Malformed JSON fell back gracefully to HOLD with explicit isFallback flag
      expect(done.runs[0]!.traces[1]!.decision.action).toBe("HOLD");
      expect(done.runs[0]!.traces[1]!.decision.isFallback).toBe(true);
      expect(done.runs[0]!.traces[1]!.decision.rationale).toContain("fallback HOLD");
      expect(done.runs[0]!.report.waterfall.identityResidual).toBe("0");
    } finally {
      await manager.dispose();
    }
  });

  it("persists completed sessions and traces in SQLite across restart without storing llmEndpoint apiKey", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "agent_replays.sqlite");
    const instrument = makeInstrument();
    const startTs = 1_700_000_000_000;
    const bars1m = generateRandomWalkBars({
      seed: 33,
      barCount: 25,
      instrumentId: instrument.instrumentId,
      timeframe: "1m",
      startTs,
      initialPrice: 50_000,
      volatilityPerBar: 0.002,
      priceDecimals: 1,
    });
    const df = makeFakeDf({ instrument, barsPrimary: bars1m, bars1m });
    const registry = new PluginRegistry({ includeClassic: false });
    const backtestEngine = new BacktestEngine({ dataFoundation: df, registry });

    const mockLlmFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ action: "HOLD", rationale: "Persist check hold" }) } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const manager1 = new AgentReplayManager({
      backtestEngine,
      dbPath,
      llmFetch: mockLlmFetch,
    });
    const created = await manager1.createSession({
      instrumentId: instrument.instrumentId,
      timeframe: "1m",
      startTs,
      endTs: bars1m[bars1m.length - 1]!.tsEvent,
      warmupBars: 4,
      driverMode: "llm_endpoint",
      triggerMode: "bar_close",
      decisionStrideBars: 5,
      runs: 1,
      compareWithDeterministicBaseline: false,
      llmEndpoint: {
        baseUrl: "https://mock.local/v1",
        model: "gpt-persist",
        apiKey: "sk-persist-secret",
      },
      strategy: {
        entryType: "MARKET",
        rUnitPct: assertDecimalStr("1"),
        fixedStopLossPct: assertDecimalStr("2"),
        takeProfitRR: assertDecimalStr("2"),
      },
    });
    const done = await waitForTerminalSession(manager1, created.sessionId);
    expect(done.status).toBe("completed");
    await manager1.dispose();

    // Verify raw sqlite file on disk does not contain apiKey
    const rawSqlite = readFileSync(dbPath, "utf8");
    expect(rawSqlite).not.toContain("sk-persist-secret");

    // Reload from same dbPath in a fresh AgentReplayManager instance
    const manager2 = new AgentReplayManager({ backtestEngine, dbPath });
    try {
      const summaries = manager2.listSessions(10);
      expect(summaries.some((s) => s.sessionId === created.sessionId)).toBe(true);
      const restored = manager2.getSession(created.sessionId);
      expect(restored.status).toBe("completed");
      expect(restored.runs).toHaveLength(1);
      expect(restored.activeRunTraces.length).toBeGreaterThan(0);
      expect("apiKey" in (restored.request.llmEndpoint ?? {})).toBe(false);
    } finally {
      await manager2.dispose();
    }
  });

  it("populates strictly causal marketRegime, higherTfRegime, and keyLevels with zero look-ahead and anonymization safety", async () => {
    const instrument = makeInstrument();
    const startTs = 1_700_006_400_000; // exact UTC hour & 4h boundary
    const bars1h = generateRandomWalkBars({
      seed: 404,
      barCount: 220,
      instrumentId: instrument.instrumentId,
      timeframe: "1h",
      startTs,
      initialPrice: 50_000,
      volatilityPerBar: 0.006,
      priceDecimals: 1,
    });
    const pluginsDir = path.resolve(import.meta.dirname, "../../../plugins");
    const registry = new PluginRegistry({ pluginsDir, includeClassic: false });
    await registry.reload();
    expect(registry.get("indicator.market-regime")).toBeDefined();

    // 1. Full dataset wakeup at barIndex = 140
    const dfFull = makeFakeDf({ instrument, barsPrimary: bars1h, bars1m: [] });
    const managerFull = new AgentReplayManager({
      backtestEngine: new BacktestEngine({ dataFoundation: dfFull, registry }),
    });
    // 2. Prefix-truncated dataset ending right after signal barIndex=140 (bar 141 is entry arrival slot)
    const truncatedBars = bars1h.slice(0, 142);
    const dfTrunc = makeFakeDf({ instrument, barsPrimary: truncatedBars, bars1m: [] });
    const managerTrunc = new AgentReplayManager({
      backtestEngine: new BacktestEngine({ dataFoundation: dfTrunc, registry }),
    });
    // 3. Future-mutated dataset (bars 141..219 multiplied by 3x)
    const mutatedBars = bars1h.map((b, idx) =>
      idx <= 140
        ? b
        : {
            ...b,
            open: assertDecimalStr(String(Number(b.open) * 3)),
            high: assertDecimalStr(String(Number(b.high) * 3)),
            low: assertDecimalStr(String(Number(b.low) * 3)),
            close: assertDecimalStr(String(Number(b.close) * 3)),
          },
    );
    const dfMut = makeFakeDf({ instrument, barsPrimary: mutatedBars, bars1m: [] });
    const managerMut = new AgentReplayManager({
      backtestEngine: new BacktestEngine({ dataFoundation: dfMut, registry }),
    });

    try {
      const commonReq = {
        instrumentId: instrument.instrumentId,
        timeframe: "1h" as const,
        startTs,
        warmupBars: 140,
        driverMode: "external_mcp" as const,
        triggerMode: "bar_close" as const,
        decisionStrideBars: 1,
        compareWithDeterministicBaseline: false,
        strategy: {
          entryType: "MARKET" as const,
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("2"),
          takeProfitRR: assertDecimalStr("2"),
        },
      };

      const sessFull = await managerFull.createSession({
        ...commonReq,
        endTs: bars1h[bars1h.length - 1]!.tsEvent,
      });
      const sessTrunc = await managerTrunc.createSession({
        ...commonReq,
        endTs: truncatedBars[truncatedBars.length - 1]!.tsAvailable,
      });
      const sessMut = await managerMut.createSession({
        ...commonReq,
        endTs: mutatedBars[mutatedBars.length - 1]!.tsEvent,
      });

      const wFull = sessFull.pendingWakeup!;
      const wTrunc = sessTrunc.pendingWakeup!;
      const wMut = sessMut.pendingWakeup!;

      // Multi-TF Regime + Key Levels populated cleanly
      expect(wFull.marketRegime).toBeDefined();
      expect(wFull.marketRegime!.timeframe).toBe("1h");
      expect(wFull.marketRegime!.regimeCode).toBeGreaterThanOrEqual(-2);
      expect(wFull.marketRegime!.regimeCode).toBeLessThanOrEqual(2);
      expect(wFull.higherTfRegime).toBeDefined();
      expect(wFull.higherTfRegime!.timeframe).toBe("4h");
      expect(wFull.keyLevels?.length).toBeGreaterThan(0);
      expect(wFull.keyLevels!.length).toBeLessThanOrEqual(8);
      expect(wFull.keyLevels!.some((l) => l.timeframe === "1h")).toBe(true);
      expect(wFull.keyLevels!.some((l) => l.timeframe === "4h")).toBe(true);
      expect(wFull.promptSummary).toContain("Regime(1h)=");
      expect(wFull.promptSummary).toContain("HTF(4h)=");
      expect(wFull.promptSummary).toContain("Levels=[");

      // Zero Look-Ahead: barIndex=140 wakeup is bit-identical across full, truncated, and future-mutated series
      expect(wFull.displayCutoffTs).toBe(wTrunc.displayCutoffTs);
      expect(wFull.displayCutoffTs).toBe(wMut.displayCutoffTs);
      expect(wFull.marketRegime).toEqual(wTrunc.marketRegime);
      expect(wFull.higherTfRegime).toEqual(wTrunc.higherTfRegime);
      expect(wFull.keyLevels).toEqual(wTrunc.keyLevels);
      expect(wFull.marketRegime).toEqual(wMut.marketRegime);
      expect(wFull.higherTfRegime).toEqual(wMut.higherTfRegime);
      expect(wFull.keyLevels).toEqual(wMut.keyLevels);
      expect(wFull.promptSummary).toBe(wMut.promptSummary);

      // Anonymized non-leakage on 1h+4h wakeup context
      const sessAnon = await managerFull.createSession({
        ...commonReq,
        endTs: bars1h[bars1h.length - 1]!.tsEvent,
        anonymize: {
          enabled: true,
          aliasSymbol: "ASSET-X",
          normalizePriceBase: assertDecimalStr("100"),
        },
      });
      const wAnon = sessAnon.pendingWakeup!;
      const serialized = JSON.stringify(wAnon);
      expect(serialized).toContain("ASSET-X");
      expect(serialized).not.toContain("BTC");
      expect(serialized).not.toContain("BINANCE");
      expect(serialized).not.toContain("2023");
      expect(serialized).not.toContain("2024");
      expect(wAnon.keyLevels?.length).toBeGreaterThan(0);
      for (const lv of wAnon.keyLevels!) {
        expect(Number(lv.price)).toBeGreaterThan(50);
        expect(Number(lv.price)).toBeLessThan(200);
      }

      // Graceful fallback when indicator.market-regime is NOT registered
      const emptyRegManager = new AgentReplayManager({
        backtestEngine: new BacktestEngine({
          dataFoundation: dfFull,
          registry: new PluginRegistry({ includeClassic: false }),
        }),
      });
      try {
        const sessNoReg = await emptyRegManager.createSession({
          ...commonReq,
          endTs: bars1h[bars1h.length - 1]!.tsEvent,
        });
        expect(sessNoReg.status).toBe("awaiting_decision");
        expect(sessNoReg.pendingWakeup?.marketRegime).toBeUndefined();
        expect(sessNoReg.pendingWakeup?.higherTfRegime).toBeUndefined();
        expect(sessNoReg.pendingWakeup?.keyLevels?.length).toBeGreaterThan(0);
      } finally {
        await emptyRegManager.dispose();
      }
    } finally {
      await managerFull.dispose();
      await managerTrunc.dispose();
      await managerMut.dispose();
    }
  });

  it("executes BacktestEngine cleanly with indicator.market-regime condition + look-ahead audit", async () => {
    const instrument = makeInstrument();
    const startTs = 1_700_006_400_000;
    const bars1h = generateRandomWalkBars({
      seed: 515,
      barCount: 120,
      instrumentId: instrument.instrumentId,
      timeframe: "1h",
      startTs,
      initialPrice: 50_000,
      volatilityPerBar: 0.008,
      priceDecimals: 1,
    });
    const df = makeFakeDf({ instrument, barsPrimary: bars1h, bars1m: [] });
    const pluginsDir = path.resolve(import.meta.dirname, "../../../plugins");
    const registry = new PluginRegistry({ pluginsDir, includeClassic: false });
    await registry.reload();
    const engine = new BacktestEngine({ dataFoundation: df, registry });

    const report = await engine.run({
      instrumentId: instrument.instrumentId,
      timeframe: "1h",
      startTs,
      endTs: bars1h[bars1h.length - 1]!.tsEvent,
      warmupBars: 65,
      validation: {},
      runLookAheadAudit: true,
      runWarmupDriftAudit: true,
      strategy: {
        pluginId: "indicator.market-regime",
        indicatorConditions: [
          {
            kind: "indicator_condition",
            lhs: {
              kind: "series",
              pluginId: "indicator.market-regime",
              seriesKey: "cleanScore",
              params: {},
            },
            op: "gt",
            rhs: { kind: "constant", value: assertDecimalStr("0.2") },
            evaluationMode: "on_bar_close",
          },
        ],
        entryType: "MARKET",
        rUnitPct: assertDecimalStr("0.5"),
        stopLossAtrMultiplier: assertDecimalStr("1.5"),
        takeProfitRR: assertDecimalStr("2"),
      },
    });

    expect(report.validation?.lookAheadAuditPassed).toBe(true);
    expect(report.waterfall.identityResidual).toBe("0");
    expect(report.trades.length).toBeGreaterThanOrEqual(1);
  });

  it("retains sessions in SQLite beyond maxSessions hot-memory limit and reloads them on restart", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "agent_replays.sqlite");
    const instrument = makeInstrument();
    const startTs = 1_700_000_000_000;
    const bars1m = generateRandomWalkBars({
      seed: 77,
      barCount: 25,
      instrumentId: instrument.instrumentId,
      timeframe: "1m",
      startTs,
      initialPrice: 50_000,
      volatilityPerBar: 0.002,
      priceDecimals: 1,
    });
    const df = makeFakeDf({ instrument, barsPrimary: bars1m, bars1m });
    const registry = new PluginRegistry({ includeClassic: false });
    const backtestEngine = new BacktestEngine({ dataFoundation: df, registry });

    const manager1 = new AgentReplayManager({
      backtestEngine,
      dbPath,
      maxSessions: 2,
    });

    const createdIds: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const sess = await manager1.createSession({
        instrumentId: instrument.instrumentId,
        timeframe: "1m",
        startTs,
        endTs: bars1m[bars1m.length - 1]!.tsEvent,
        warmupBars: 4,
        driverMode: "built_in_stochastic",
        triggerMode: "bar_close",
        decisionStrideBars: 5,
        runs: 1,
        compareWithDeterministicBaseline: false,
        strategy: {
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("2"),
          takeProfitRR: assertDecimalStr("2"),
        },
      });
      createdIds.push(sess.sessionId);
      const done = await waitForTerminalSession(manager1, sess.sessionId);
      expect(done.status).toBe("completed");
    }

    // Even with maxSessions=2, session #0 must NOT be physically deleted from SQLite
    const list1 = manager1.listSessions(50);
    expect(list1.map((s) => s.sessionId)).toEqual(expect.arrayContaining(createdIds));
    const oldestFetched = manager1.getSession(createdIds[0]!);
    expect(oldestFetched.sessionId).toBe(createdIds[0]);
    expect(oldestFetched.status).toBe("completed");
    await manager1.dispose();

    const manager2 = new AgentReplayManager({ backtestEngine, dbPath, maxSessions: 2 });
    try {
      const list2 = manager2.listSessions(50);
      expect(list2).toHaveLength(3);
      expect(list2.map((s) => s.sessionId)).toEqual(expect.arrayContaining(createdIds));
      expect(manager2.getSession(createdIds[0]!).runs).toHaveLength(1);
    } finally {
      await manager2.dispose();
    }
  });

  it("enforces expectedWakeupIndex optimistic guard against duplicate decision retries", async () => {
    const instrument = makeInstrument();
    const startTs = 1_700_000_000_000;
    const bars1m = generateRandomWalkBars({
      seed: 88,
      barCount: 25,
      instrumentId: instrument.instrumentId,
      timeframe: "1m",
      startTs,
      initialPrice: 50_000,
      volatilityPerBar: 0.002,
      priceDecimals: 1,
    });
    const df = makeFakeDf({ instrument, barsPrimary: bars1m, bars1m });
    const registry = new PluginRegistry({ includeClassic: false });
    const backtestEngine = new BacktestEngine({ dataFoundation: df, registry });
    const manager = new AgentReplayManager({ backtestEngine });

    try {
      let cur = await manager.createSession({
        instrumentId: instrument.instrumentId,
        timeframe: "1m",
        startTs,
        endTs: bars1m[bars1m.length - 1]!.tsEvent,
        warmupBars: 4,
        driverMode: "external_mcp",
        triggerMode: "bar_close",
        decisionStrideBars: 4,
        compareWithDeterministicBaseline: false,
        strategy: {
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("2"),
          takeProfitRR: assertDecimalStr("2"),
        },
      });
      expect(cur.pendingWakeup?.wakeupIndex).toBe(1);

      // Mismatched expectedWakeupIndex throws conflict without advancing wakeupIndex
      expect(() =>
        manager.submitDecision(cur.sessionId, {
          action: "HOLD",
          expectedWakeupIndex: 2,
          rationale: "Wrong index retry",
        }),
      ).toThrow(AgentReplayConflictError);
      expect(manager.getSession(cur.sessionId).pendingWakeup?.wakeupIndex).toBe(1);

      // Matching expectedWakeupIndex advances cleanly
      cur = manager.submitDecision(cur.sessionId, {
        action: "HOLD",
        expectedWakeupIndex: 1,
        rationale: "Exact step match",
      });
      if (cur.status === "awaiting_decision") {
        expect(cur.pendingWakeup?.wakeupIndex).toBe(2);
      }

      // Replaying stale expectedWakeupIndex=1 against wakeupIndex=2 fails safely
      if (cur.status === "awaiting_decision") {
        expect(() =>
          manager.submitDecision(cur.sessionId, {
            action: "OPEN_PLAN",
            direction: "long",
            expectedWakeupIndex: 1,
            rationale: "Duplicate stale retry must be rejected",
          }),
        ).toThrow(AgentReplayConflictError);
      }
    } finally {
      await manager.dispose();
    }
  });

  it("expires unfilled LIMIT orders after 2 primary bars, voids pending reserve, and unblocks subsequent entries", async () => {
    const instrument = makeInstrument();
    const startTs = 1_700_000_000_000;
    const bars1m: BarRecord[] = [];
    for (let i = 0; i < 10; i += 1) {
      const px = String(50_000 + i * 10);
      bars1m.push(
        makeCustom1mBar(
          startTs + i * 60_000,
          px,
          String(50_020 + i * 10),
          String(49_980 + i * 10),
          px,
        ),
      );
    }
    const df = makeFakeDf({ instrument, barsPrimary: bars1m, bars1m });
    const registry = new PluginRegistry({ includeClassic: false });
    const backtestEngine = new BacktestEngine({ dataFoundation: df, registry });
    const manager = new AgentReplayManager({ backtestEngine });

    try {
      let cur = await manager.createSession({
        instrumentId: instrument.instrumentId,
        timeframe: "1m",
        startTs,
        endTs: bars1m[bars1m.length - 1]!.tsEvent,
        warmupBars: 3,
        driverMode: "external_mcp",
        triggerMode: "bar_close",
        decisionStrideBars: 4,
        compareWithDeterministicBaseline: false,
        strategy: {
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("2"),
          takeProfitRR: assertDecimalStr("2"),
        },
      });
      expect(cur.status).toBe("awaiting_decision");
      expect(cur.pendingWakeup?.wakeupIndex).toBe(1);

      cur = manager.submitDecision(cur.sessionId, {
        action: "OPEN_PLAN",
        direction: "long",
        entryType: "LIMIT",
        entryPrice: assertDecimalStr("40000"),
        stopLossPrice: assertDecimalStr("39000"),
        takeProfitPrice: assertDecimalStr("43000"),
        expectedWakeupIndex: 1,
        rationale: "Unfilled limit order must expire after 2 bars",
      });
      expect(cur.status).toBe("awaiting_decision");
      expect(cur.pendingWakeup?.wakeupIndex).toBe(2);

      cur = manager.submitDecision(cur.sessionId, {
        action: "OPEN_PLAN",
        direction: "long",
        entryType: "MARKET",
        stopLossPrice: assertDecimalStr("49000"),
        takeProfitPrice: assertDecimalStr("52000"),
        expectedWakeupIndex: 2,
        rationale: "Subsequent entry after LIMIT expiry must succeed",
      });
      expect(cur.status).toBe("completed");
      const run = cur.runs[0]!;
      expect(run.traces[0]?.executionOutcome).toBe("APPLIED");
      expect(run.traces[1]?.executionOutcome).toBe("APPLIED");
      expect(run.report.trades).toHaveLength(1);
      expect(run.report.waterfall.identityResidual).toBe("0");
    } finally {
      await manager.dispose();
    }
  });

  it("excludes warmup bars from buyHoldReturnPct and equityCurve benchmark baseline", async () => {
    const instrument = makeInstrument();
    const startTs = 1_700_000_000_000;
    const closes = ["50000", "62500", "75000", "72000", "69000", "67500"];
    const bars1m = closes.map((px, i) =>
      makeCustom1mBar(startTs + i * 60_000, px, px, px, px),
    );
    const df = makeFakeDf({ instrument, barsPrimary: bars1m, bars1m });
    const registry = new PluginRegistry({ includeClassic: false });
    const backtestEngine = new BacktestEngine({ dataFoundation: df, registry });
    const manager = new AgentReplayManager({ backtestEngine });

    try {
      let cur = await manager.createSession({
        instrumentId: instrument.instrumentId,
        timeframe: "1m",
        startTs,
        endTs: startTs + closes.length * 60_000,
        warmupBars: 2,
        driverMode: "external_mcp",
        triggerMode: "bar_close",
        decisionStrideBars: 10,
        compareWithDeterministicBaseline: false,
        strategy: {
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("2"),
          takeProfitRR: assertDecimalStr("2"),
        },
      });
      expect(cur.status).toBe("awaiting_decision");
      cur = manager.submitDecision(cur.sessionId, {
        action: "HOLD",
        expectedWakeupIndex: 1,
        rationale: "Hold through active window to verify benchmark baseline excludes warmup",
      });
      expect(cur.status).toBe("completed");
      const report = cur.runs[0]!.report;
      expect(report.startTs).toBe(startTs);
      expect(report.metrics.buyHoldReturnPct).toBe("-10");
      expect(report.equityCurve).toHaveLength(4);
      expect(report.equityCurve[0]!.benchmarkEquity).toBe("10000");
      expect(report.equityCurve[3]!.benchmarkEquity).toBe("9000");
      expect(report.waterfall.identityResidual).toBe("0");
    } finally {
      await manager.dispose();
    }
  });
});
