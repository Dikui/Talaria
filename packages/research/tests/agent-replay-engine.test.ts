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
  generateRandomWalkBars,
} from "../src/index.js";
import {
  computeCausalHigherTfStructure,
  extractCausalKeyLevels,
} from "../src/backtest/agent-replay-engine.js";
import { nativeBars } from "./native-replay-fixtures.js";

const tempDirs: string[] = [];

function generateTestBars(
  opts: Parameters<typeof generateRandomWalkBars>[0] & { readonly instrumentId: string },
): readonly BarRecord[] {
  const { instrumentId, ...rest } = opts;
  return generateRandomWalkBars(rest).map((bar) => ({ ...bar, instrumentId }));
}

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
  readonly barsHtf?: readonly BarRecord[];
}): DataFoundationPort {
  const { instrument, barsPrimary, bars1m, barsHtf = [] } = params;
  const pickSource = (tf: BarRecord["timeframe"]): readonly BarRecord[] => {
    if (tf === "1m") return bars1m;
    if (barsPrimary.length > 0 && barsPrimary[0]!.timeframe === tf) return barsPrimary;
    if (barsHtf.length > 0 && barsHtf[0]!.timeframe === tf) return barsHtf;
    return [];
  };
  return {
    instruments: {
      get: (id) => (id === instrument.instrumentId ? instrument : null),
      list: () => [instrument],
      findBySymbol: (v, s) =>
        v === instrument.venue && s === instrument.symbol ? instrument : null,
    },
    async *subscribeRealtime() {},
    async queryPit(opts: PitQueryOptions): Promise<PointInTimeView> {
      const src = pickSource(opts.timeframe);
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
      const primary = pickSource(opts.timeframe);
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
    const bars1m = nativeBars("2023-01", "1m");
    const bars15m = nativeBars("2023-01", "15m");
    const startTs = bars15m[0]!.tsEvent;
    const df = makeFakeDf({ instrument, barsPrimary: bars15m, bars1m, barsHtf: nativeBars("2023-01", "1h") });
    const registry = new PluginRegistry({ includeClassic: false });
    const backtestEngine = new BacktestEngine({ dataFoundation: df, registry });
    const manager = new AgentReplayManager({ backtestEngine });

    try {
      const created = await manager.createSession({
        instrumentId: instrument.instrumentId,
        timeframe: "15m",
        startTs,
        endTs: bars15m.at(-1)!.tsAvailable,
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

      // Wakeup 3 (Bar 4, [240s, 300s)): eligibleTs=241s arrived mid-bar -> MUST defer to Bar 5 (never fill at pre-arrival 50400)!
      expect(cur.pendingWakeup!.activePosition).toBeNull();
      cur = manager.submitDecision(cur.sessionId, {
        action: "HOLD",
        rationale: "Mid-bar arrival defers to next full bar",
        thinkingLatencyMs: 5_000,
      });

      // Wakeup 4 (Bar 5, [300s, 360s)): entry is now filled at Bar 5 open (50500)!
      expect(cur.pendingWakeup!.activePosition).not.toBeNull();
      expect(Number(cur.pendingWakeup!.activePosition!.entryAvgPrice)).toBeGreaterThanOrEqual(50500);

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
    const bars1m = generateTestBars({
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
    const bars1m = generateTestBars({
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
    const bars1h = nativeBars("2023-01", "1h");
    const higher = nativeBars("2023-01", "4h");
    const startTs = bars1h[0]!.tsEvent;
    const pluginsDir = path.resolve(import.meta.dirname, "../../../plugins");
    const registry = new PluginRegistry({ pluginsDir, includeClassic: false });
    await registry.reload();
    expect(registry.get("indicator.market-regime")).toBeDefined();

    // 1. Full dataset wakeup at barIndex = 164
    const dfFull = makeFakeDf({ instrument, barsHtf: higher, barsPrimary: bars1h, bars1m: [] });
    const managerFull = new AgentReplayManager({
      backtestEngine: new BacktestEngine({ dataFoundation: dfFull, registry }),
    });
    // 2. Prefix-truncated dataset ending right after signal barIndex=164 (bar 165 is entry arrival slot)
    const truncatedBars = bars1h.slice(0, 166);
    const dfTrunc = makeFakeDf({ instrument, barsHtf: higher, barsPrimary: truncatedBars, bars1m: [] });
    const managerTrunc = new AgentReplayManager({
      backtestEngine: new BacktestEngine({ dataFoundation: dfTrunc, registry }),
    });
    // 3. Delay every future record without altering any exchange price.
    const delayed = (b: BarRecord) => b.tsEvent < bars1h[164]!.tsAvailable
      ? b : { ...b, tsAvailable: b.tsAvailable + 500 };
    const mutatedBars = bars1h.map(delayed);
    const dfMut = makeFakeDf({ instrument, barsHtf: higher.map(delayed), barsPrimary: mutatedBars, bars1m: [] });
    const managerMut = new AgentReplayManager({
      backtestEngine: new BacktestEngine({ dataFoundation: dfMut, registry }),
    });

    try {
      const commonReq = {
        instrumentId: instrument.instrumentId,
        timeframe: "1h" as const,
        startTs,
        availabilityMode: "strict_pit" as const,
        warmupBars: 164,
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
      expect(wFull.recentBars.length).toBe(48);
      expect(wFull.higherTfBars?.map((b) => Number(b.close))).toEqual(
        higher.filter((b) => b.tsAvailable <= wFull.displayCutoffTs).slice(-20).map((b) => Number(b.close)),
      );
      expect(wFull.higherTfBars!.length).toBeLessThanOrEqual(20);
      expect(wFull.higherTfStructure).toBeDefined();
      expect(wFull.higherTfStructure!.timeframe).toBe("4h");
      expect(["bullish", "bearish", "range"]).toContain(wFull.higherTfStructure!.trendBias);
      expect(wFull.keyLevels?.length).toBeGreaterThan(0);
      expect(wFull.keyLevels!.length).toBeLessThanOrEqual(8);
      expect(wFull.keyLevels!.some((l) => l.timeframe === "1h")).toBe(true);
      expect(wFull.keyLevels!.some((l) => l.timeframe === "4h")).toBe(true);
      expect(wFull.keyLevels!.every((l) => l.touchCount !== undefined && l.touchCount >= 1)).toBe(true);
      expect(wFull.keyLevels!.every((l) => l.barsAgo !== undefined && l.barsAgo >= 0)).toBe(true);
      expect(wFull.promptSummary).toContain("Regime(1h)=");
      expect(wFull.promptSummary).toContain("HTF(4h)=");
      expect(wFull.promptSummary).toContain("HTF_Bias(4h)=");
      expect(wFull.promptSummary).toContain("Levels=[");

      // Zero Look-Ahead: barIndex=164 wakeup is bit-identical across full, truncated, and future-delayed series
      expect(wFull.displayCutoffTs).toBe(wTrunc.displayCutoffTs);
      expect(wFull.displayCutoffTs).toBe(wMut.displayCutoffTs);
      expect(wFull.marketRegime).toEqual(wTrunc.marketRegime);
      expect(wFull.higherTfRegime).toEqual(wTrunc.higherTfRegime);
      expect(wFull.higherTfBars).toEqual(wTrunc.higherTfBars);
      expect(wFull.higherTfStructure).toEqual(wTrunc.higherTfStructure);
      expect(wFull.keyLevels).toEqual(wTrunc.keyLevels);
      expect(wFull.marketRegime).toEqual(wMut.marketRegime);
      expect(wFull.higherTfRegime).toEqual(wMut.higherTfRegime);
      expect(wFull.higherTfBars).toEqual(wMut.higherTfBars);
      expect(wFull.higherTfStructure).toEqual(wMut.higherTfStructure);
      expect(wFull.keyLevels).toEqual(wMut.keyLevels);
      expect(wFull.promptSummary).toBe(wMut.promptSummary);

      // Anonymized non-leakage on 1h+4h wakeup context
      const sessAnon = await managerFull.createSession({
        ...commonReq,
        endTs: bars1h[bars1h.length - 1]!.tsEvent,
        anonymize: {
          enabled: true,
          aliasSymbol: "ASSET-X",
          normalizePriceBase: assertDecimalStr("97"),
        },
      });
      const wAnon = sessAnon.pendingWakeup!;
      const serialized = JSON.stringify(wAnon);
      expect(serialized).toContain("ASSET-X");
      expect(serialized).not.toContain("BTC");
      expect(serialized).not.toContain("BINANCE");
      expect(wAnon.displayCutoffTs).toBe(Date.UTC(2000, 0, 1) + wFull.displayCutoffTs - startTs);
      for (const key of ["recentBars", "higherTfBars"] as const) {
        expect(wAnon[key]!.map((b) => b.displayTs)).toEqual(
          wFull[key]!.map((b) => Date.UTC(2000, 0, 1) + b.displayTs - startTs),
        );
      }
      expect(serialized).not.toContain("2023");
      expect(serialized).not.toContain("2024");
      expect(wAnon.keyLevels?.length).toBeGreaterThan(0);
      for (const lv of wAnon.keyLevels!) {
        expect(Number(lv.price)).toBeGreaterThan(50);
        expect(Number(lv.price)).toBeLessThan(200);
      }
      for (const hb of wAnon.higherTfBars ?? []) {
        expect(Number(hb.close)).toBeGreaterThan(50);
        expect(Number(hb.close)).toBeLessThan(200);
        expect(hb.displayTs).toBeLessThan(1_200_000_000_000);
      }
      for (const px of [
        wAnon.higherTfStructure?.lastBreakLevel,
        wAnon.higherTfStructure?.recentSwingHigh,
        wAnon.higherTfStructure?.recentSwingLow,
      ]) {
        if (px !== undefined) {
          expect(Number(px)).toBeGreaterThan(50);
          expect(Number(px)).toBeLessThan(200);
        }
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
    const bars1h = generateTestBars({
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
    const bars1m = generateTestBars({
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
    const bars1m = generateTestBars({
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
        thinkingLatencyMs: 0,
        orderLatencyMs: 0,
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
        thinkingLatencyMs: 0,
        orderLatencyMs: 0,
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

  it("drops ancient broken swing pivots and excludes curBar own wick from range_high/range_low", () => {
    const startTs = 1_700_000_000_000;
    const stepMs = 900_000;
    const make15m = (i: number, open: string, high: string, low: string, close: string): BarRecord => ({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m",
      tsEvent: startTs + i * stepMs,
      tsAvailable: startTs + (i + 1) * stepMs,
      open: assertDecimalStr(open),
      high: assertDecimalStr(high),
      low: assertDecimalStr(low),
      close: assertDecimalStr(close),
      volume: assertDecimalStr("100"),
      isClosed: true,
    });

    const bars: BarRecord[] = [
      make15m(0, "100", "105", "98", "102"),
      make15m(1, "102", "108", "100", "106"),
      make15m(2, "106", "112", "104", "110"),
      make15m(3, "110", "120", "108", "115"), // ancient swing high @ 120
      make15m(4, "115", "114", "107", "109"),
      make15m(5, "109", "111", "105", "107"),
      make15m(6, "107", "110", "104", "108"), // pivot @ 120 confirmed
      make15m(7, "108", "126", "107", "125"), // breaks above 120 (firstBreakIdx=7 < 21-10=11)
      make15m(8, "125", "128", "123", "126"),
      make15m(9, "126", "129", "124", "127"),
      make15m(10, "127", "130", "125", "128"),
      make15m(11, "128", "130", "126", "128"),
      make15m(12, "128", "130", "126", "128"),
      make15m(13, "128", "130", "126", "128"),
      make15m(14, "128", "130", "126", "128"),
      make15m(15, "128", "134", "126", "132"), // fresh swing high @ 134 (if broken within last 10 bars)
      make15m(16, "132", "131", "127", "129"),
      make15m(17, "129", "131", "127", "129"),
      make15m(18, "129", "131", "127", "130"),
      make15m(19, "130", "132", "128", "131"),
      // curBar (idx 20): breaks above 134 with huge wick high=160 and close=135
      make15m(20, "131", "160", "128", "135"),
    ];
    const identityTransform = {
      anonymized: false,
      displaySymbol: "BTC",
      toDisplayPrice: (p: ReturnType<typeof assertDecimalStr>) => p,
      toDisplayQty: (q: ReturnType<typeof assertDecimalStr>) => q,
      toDisplayPnl: (p: ReturnType<typeof assertDecimalStr>) => p,
      fromDisplayPrice: (p: ReturnType<typeof assertDecimalStr>) => p,
      toDisplayTs: (ts: number) => ts,
    };

    const lastIdx = bars.length - 1;
    const levels = extractCausalKeyLevels({
      baseBars: bars,
      barIndex: lastIdx,
      baseTf: "15m",
      htfBars: [],
      htfTf: null,
      barEndTs: bars[lastIdx]!.tsAvailable,
      curPrice: bars[lastIdx]!.close,
      transform: identityTransform,
    });

    // Ancient broken swing high (120) must be discarded
    expect(levels.some((lv) => lv.price === "120")).toBe(false);
    // curBar's own breakout wick (160) must never become range_high resistance
    expect(levels.some((lv) => lv.price === "160")).toBe(false);
    // Fresh S/R-flip swing high (134) broken at idx 16 (>= 17-6) and < close(135) must be kept
    expect(levels.some((lv) => lv.source === "swing_high" && lv.price === "134")).toBe(true);
    // Prior 20-bar high (134) <= curPrice (135), so no range_high emitted
    expect(levels.some((lv) => lv.source === "range_high")).toBe(false);
    // Prior 20-bar low (98) < curPrice (135), so range_low is emitted
    expect(levels.some((lv) => lv.source === "range_low" && lv.price === "98")).toBe(true);
  });

  it("pauses on CONSECUTIVE_LOSS_BREAKER for 6 cooldown bars then resets consecutiveLosses to 0", async () => {
    const instrument = makeInstrument();
    const startTs = 1_700_000_000_000;
    const lossBars = new Set([3, 6, 9, 12, 15]);
    const bars1m: BarRecord[] = [];
    for (let i = 0; i < 25; i += 1) {
      if (lossBars.has(i)) {
        bars1m.push(makeCustom1mBar(startTs + i * 60_000, "50000", "50100", "48000", "50000"));
      } else if (i === 22 || i === 23) {
        bars1m.push(makeCustom1mBar(startTs + i * 60_000, "50000", "52000", "49900", "51500"));
      } else {
        bars1m.push(makeCustom1mBar(startTs + i * 60_000, "50000", "50100", "49900", "50000"));
      }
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
        endTs: startTs + 25 * 60_000,
        warmupBars: 1,
        driverMode: "external_mcp",
        triggerMode: "bar_close",
        decisionStrideBars: 1,
        maxWakeups: 30,
        thinkingLatencyMs: 0,
        orderLatencyMs: 0,
        slippageModel: { mode: "fixed_bps", fixedBps: assertDecimalStr("0") },
        makerFeeRate: assertDecimalStr("0"),
        takerFeeRate: assertDecimalStr("0"),
        compareWithDeterministicBaseline: false,
        strategy: {
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("2"),
          takeProfitRR: assertDecimalStr("3"),
        },
      });

      const outcomesByWakeup: Record<number, string> = {};
      while (cur.status === "awaiting_decision" && cur.pendingWakeup) {
        const idx = cur.pendingWakeup.wakeupIndex;
        const barNum = idx; // warmupBars=1, stride=1 -> wakeup 1 is bar 1, wakeup 21 is bar 21
        const shouldOpen = [1, 4, 7, 10, 13, 16, 20, 21].includes(barNum);
        cur = manager.submitDecision(cur.sessionId, {
          action: shouldOpen ? "OPEN_PLAN" : "HOLD",
          ...(shouldOpen
            ? {
                direction: "long" as const,
                stopLossPrice: assertDecimalStr("49000"),
                takeProfitPrice: assertDecimalStr("53000"),
              }
            : {}),
          expectedWakeupIndex: idx,
          rationale: shouldOpen ? `Attempt open at bar ${barNum}` : "Wait cooldown",
        });
        const traces = cur.status === "completed" ? cur.runs[0]!.traces : cur.activeRunTraces;
        const lastTrace = traces[traces.length - 1]!;
        outcomesByWakeup[idx] = lastTrace.executionOutcome;
      }

      expect(cur.status).toBe("completed");
      expect(outcomesByWakeup[1]).toBe("APPLIED");
      expect(outcomesByWakeup[13]).toBe("APPLIED");
      // 1 and 5 bars after 5th loss closed (bar 15 close) -> breaker denies
      expect(outcomesByWakeup[16]).toBe("RISK_DENIED");
      expect(outcomesByWakeup[20]).toBe("RISK_DENIED");
      // 6 bars after 5th loss closed -> consecutiveLosses resets to 0
      expect(outcomesByWakeup[21]).toBe("APPLIED");
      const report = cur.runs[0]!.report;
      expect(report.trades).toHaveLength(6);
      expect(report.waterfall.identityResidual).toBe("0");
    } finally {
      await manager.dispose();
    }
  });

  it("wakes on POSITION_CHECKPOINT in signal_and_position mode with R/MFE context and supports 50% TP1 + trailing stop + probeRatio", async () => {
    const instrument = makeInstrument();
    const startTs = 1_700_000_000_000;
    const bars1m: BarRecord[] = [
      makeCustom1mBar(startTs + 0 * 60_000, "50000", "50100", "49900", "50000"),
      makeCustom1mBar(startTs + 1 * 60_000, "50000", "50100", "49900", "50000"), // bar 1: signal fires
      makeCustom1mBar(startTs + 2 * 60_000, "50000", "50700", "49950", "50600"), // bar 2: entry fills & arms trailing stop (barsHeld=0)
      makeCustom1mBar(startTs + 3 * 60_000, "50600", "51300", "50500", "51200"), // bar 3: TP1 50% fills @ 51000 (barsHeld=1)
      makeCustom1mBar(startTs + 4 * 60_000, "51200", "51300", "51100", "51250"), // bar 4: barsHeld=2 -> POSITION_CHECKPOINT!
      makeCustom1mBar(startTs + 5 * 60_000, "51250", "51300", "50200", "50400"), // bar 5: hits trailing stop on remaining 50%
      makeCustom1mBar(startTs + 6 * 60_000, "50400", "50500", "50300", "50400"),
    ];
    const df = makeFakeDf({ instrument, barsPrimary: bars1m, bars1m });
    const registry = new PluginRegistry({ includeClassic: false });
    registry.registerPlugin({
      manifest: {
        id: "signal.single-fire",
        version: "1.0.0",
        kind: "signal",
        displayName: "Single Fire",
        paramsSchema: {},
        signalsSchema: {
          long_entry: { label: "Long", direction: "bullish", description: "Long once" },
        },
      },
      compute: (ctx) => {
        const last = ctx.bars[ctx.bars.length - 1]!;
        return {
          signals:
            ctx.bars.length === 2
              ? [
                  {
                    tsEvent: last.tsEvent,
                    signalName: "long_entry",
                    direction: "bullish",
                    price: last.close,
                  },
                ]
              : [],
        };
      },
    });
    registry.registerPlugin({
      manifest: {
        id: "indicator.three-line-break",
        version: "1.0.0",
        kind: "indicator",
        displayName: "Stub TLB",
        paramsSchema: {},
        seriesSchema: {
          tlbReversalLevel: { label: "TLB Reversal", pane: "price", style: "line" },
        },
        signalsSchema: {
          tlb_turn_bullish: { label: "Turn Bull", direction: "bullish", description: "Stub" },
        },
      },
      compute: (ctx) => {
        const last = ctx.bars[ctx.bars.length - 1]!;
        return {
          series: {
            tlbReversalLevel: [{ tsEvent: last.tsEvent, value: assertDecimalStr("49500") }],
          },
          signals:
            ctx.bars.length === 2
              ? [
                  {
                    tsEvent: last.tsEvent,
                    signalName: "tlb_turn_bullish",
                    direction: "bullish",
                    price: last.close,
                  },
                ]
              : [],
        };
      },
    });

    const backtestEngine = new BacktestEngine({ dataFoundation: df, registry });
    const manager = new AgentReplayManager({ backtestEngine });
    try {
      let cur = await manager.createSession({
        instrumentId: instrument.instrumentId,
        timeframe: "1m",
        startTs,
        endTs: startTs + 7 * 60_000,
        warmupBars: 1,
        driverMode: "external_mcp",
        triggerMode: "signal_and_position",
        positionStrideBars: 2,
        maxWakeups: 1000,
        thinkingLatencyMs: 0,
        orderLatencyMs: 0,
        slippageModel: { mode: "fixed_bps", fixedBps: assertDecimalStr("2") },
        compareWithDeterministicBaseline: false,
        strategy: {
          pluginId: "signal.single-fire",
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("2"),
        },
      });

      // Wakeup 1: signal fire at bar 1
      expect(cur.status).toBe("awaiting_decision");
      expect(cur.pendingWakeup!.triggerReason).toBe("SIGNAL:LONG (signal.single-fire)");
      expect(cur.pendingWakeup!.tlbReversalPrice).toBe("49500");
      expect(cur.pendingWakeup!.auxiliarySignals).toEqual([
        {
          pluginId: "indicator.three-line-break",
          signalName: "tlb_turn_bullish",
          direction: "bullish",
        },
      ]);

      cur = manager.submitDecision(cur.sessionId, {
        action: "OPEN_PLAN",
        direction: "long",
        stopLossPrice: assertDecimalStr("49000"),
        takeProfitTargets: [
          { price: assertDecimalStr("51000"), ratioPct: assertDecimalStr("50"), label: "TP1" },
        ],
        trailingStop: {
          enabled: true,
          activationR: assertDecimalStr("0.5"),
          callbackPct: assertDecimalStr("0.6"),
        },
        probeRatio: assertDecimalStr("0.5"),
        expectedWakeupIndex: 1,
        rationale: "Probe 50% with TP1 50% and trailing stop runner",
      });

      // Wakeup 2: POSITION_CHECKPOINT at bar 4 (barsHeld === 2)
      expect(cur.status).toBe("awaiting_decision");
      expect(cur.pendingWakeup!.triggerReason).toBe("POSITION_CHECKPOINT (stride=2)");
      const pos = cur.pendingWakeup!.activePosition!;
      expect(pos).not.toBeNull();
      // Full 1R qty = 100 / 1000 = 0.1; probeRatio 0.5 => ~0.05; TP1 50% filled => ~0.025 remains
      expect(Number(pos.qty)).toBeLessThan(0.03);
      expect(pos.initialRiskAmount).toBeDefined();
      expect(pos.unrealizedR).toBeDefined();
      expect(Number(pos.unrealizedR)).toBeGreaterThan(0);
      expect(Number(pos.mfePct)).toBeGreaterThan(2);

      cur = manager.submitDecision(cur.sessionId, {
        action: "HOLD",
        expectedWakeupIndex: 2,
        rationale: "Let runner trail out",
      });

      expect(cur.status).toBe("completed");
      const report = cur.runs[0]!.report;
      expect(report.trades).toHaveLength(1);
      expect(report.trades[0]!.exitReason).toBe("TRAILING_STOP");
      expect(report.waterfall.identityResidual).toBe("0");
    } finally {
      await manager.dispose();
    }
  });

  it("keeps trailingStop active after partial TP1 sets EXITING and does not resurrect TP1 on TIGHTEN_STOP", async () => {
    const instrument = makeInstrument();
    const startTs = 1_700_000_000_000;
    const bars1m: BarRecord[] = [
      makeCustom1mBar(startTs + 0 * 60_000, "50000", "50100", "49900", "50000"),
      makeCustom1mBar(startTs + 1 * 60_000, "50000", "50100", "49900", "50000"), // bar 1: signal fires
      makeCustom1mBar(startTs + 2 * 60_000, "50000", "50400", "49950", "50350"), // bar 2: entry fills (0.4R < 1.5R)
      makeCustom1mBar(startTs + 3 * 60_000, "50350", "51200", "50300", "51150"), // bar 3: TP1 50% @ 51000 fills -> EXITING (1.2R < 1.5R)
      makeCustom1mBar(startTs + 4 * 60_000, "51150", "51300", "51050", "51250"), // bar 4: barsHeld=2 -> POSITION_CHECKPOINT (1.3R < 1.5R)
      makeCustom1mBar(startTs + 5 * 60_000, "51250", "51800", "51200", "51700"), // bar 5: 1.8R >= 1.5R activates trailing stop (~51489.2)
      makeCustom1mBar(startTs + 6 * 60_000, "51700", "51700", "50800", "50900"), // bar 6: hits TRAILING_STOP (~51489) without re-hitting TP1 @ 51000
      makeCustom1mBar(startTs + 7 * 60_000, "50900", "50950", "50850", "50900"),
    ];
    const df = makeFakeDf({ instrument, barsPrimary: bars1m, bars1m });
    const registry = new PluginRegistry({ includeClassic: false });
    registry.registerPlugin({
      manifest: {
        id: "signal.single-fire-exit",
        version: "1.0.0",
        kind: "signal",
        displayName: "Single Fire Exit",
        paramsSchema: {},
        signalsSchema: {
          long_entry: { label: "Long", direction: "bullish", description: "Long once" },
        },
      },
      compute: (ctx) => {
        const last = ctx.bars[ctx.bars.length - 1]!;
        return {
          signals:
            ctx.bars.length === 2
              ? [
                  {
                    tsEvent: last.tsEvent,
                    signalName: "long_entry",
                    direction: "bullish",
                    price: last.close,
                  },
                ]
              : [],
        };
      },
    });

    const backtestEngine = new BacktestEngine({ dataFoundation: df, registry });
    const manager = new AgentReplayManager({ backtestEngine });
    try {
      let cur = await manager.createSession({
        instrumentId: instrument.instrumentId,
        timeframe: "1m",
        startTs,
        endTs: startTs + 8 * 60_000,
        warmupBars: 1,
        driverMode: "external_mcp",
        triggerMode: "signal_and_position",
        positionStrideBars: 2,
        maxWakeups: 100,
        thinkingLatencyMs: 0,
        orderLatencyMs: 0,
        slippageModel: { mode: "fixed_bps", fixedBps: assertDecimalStr("0") },
        compareWithDeterministicBaseline: false,
        strategy: {
          pluginId: "signal.single-fire-exit",
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("2"),
        },
      });

      expect(cur.status).toBe("awaiting_decision");
      cur = manager.submitDecision(cur.sessionId, {
        action: "OPEN_PLAN",
        direction: "long",
        stopLossPrice: assertDecimalStr("49000"),
        takeProfitTargets: [
          { price: assertDecimalStr("51000"), ratioPct: assertDecimalStr("50"), label: "TP1" },
        ],
        trailingStop: {
          enabled: true,
          activationR: assertDecimalStr("1.5"),
          callbackPct: assertDecimalStr("0.6"),
        },
        expectedWakeupIndex: 1,
        rationale: "Open with 50% TP1 before 1.5R trailing activation",
      });

      // Wakeup 2: POSITION_CHECKPOINT after TP1 filled -> apply TIGHTEN_STOP (must not resurrect TP1)
      expect(cur.status).toBe("awaiting_decision");
      expect(cur.pendingWakeup!.triggerReason).toBe("POSITION_CHECKPOINT (stride=2)");
      cur = manager.submitDecision(cur.sessionId, {
        action: "TIGHTEN_STOP",
        stopLossPrice: assertDecimalStr("50200"),
        expectedWakeupIndex: 2,
        rationale: "Protect runner above entry after TP1",
      });

      // Wakeup 3: POSITION_CHECKPOINT right after bar 5 activated trailingStop on EXITING runner
      expect(cur.status).toBe("awaiting_decision");
      expect(cur.pendingWakeup!.activePosition!.qty).toBe("0.045");
      expect(cur.pendingWakeup!.activePosition!.stopLossPrice).toBe("51489.2");
      cur = manager.submitDecision(cur.sessionId, {
        action: "HOLD",
        expectedWakeupIndex: 3,
        rationale: "Let trailed runner exit cleanly",
      });

      expect(cur.status).toBe("completed");
      const report = cur.runs[0]!.report;
      expect(report.trades).toHaveLength(1);
      expect(report.trades[0]!.exitReason).toBe("TRAILING_STOP");
      expect(Number(report.trades[0]!.exitPrice)).toBeGreaterThan(51300);
      expect(report.waterfall.identityResidual).toBe("0");
    } finally {
      await manager.dispose();
    }
  });

  it("omits unavailable native daily context and never infers it from complete 4h bars", async () => {
    const instrument = makeInstrument();
    const bars = nativeBars("2023-01", "4h");
    const days = nativeBars("2023-01", "1d");
    const higher = [
      nativeBars("2023-01", "1d", "ETH")[0]!,
      { ...days[1]!, isClosed: false },
      bars[0]!,
      { ...days[2]!, tsAvailable: days[2]!.tsAvailable + 1 },
      { ...days[3]!, tsAvailable: days[2]!.tsAvailable },
    ];
    const df = makeFakeDf({ instrument, barsPrimary: bars, barsHtf: higher, bars1m: [] });
    const manager = new AgentReplayManager({ backtestEngine: new BacktestEngine({ dataFoundation: df }) });
    try {
      const session = await manager.createSession({
        instrumentId: instrument.instrumentId, timeframe: "4h",
        startTs: bars[0]!.tsEvent, endTs: bars.at(-1)!.tsAvailable, warmupBars: 17,
        availabilityMode: "strict_pit", driverMode: "external_mcp", triggerMode: "bar_close", decisionStrideBars: 1,
        compareWithDeterministicBaseline: false, strategy: { entryType: "MARKET" },
      });
      const w = session.pendingWakeup!;
      expect(w.displayCutoffTs).toBe(days[2]!.tsAvailable);
      expect(w.higherTfBars).toBeUndefined();
      expect(w.higherTfStructure).toBeUndefined();
      expect(w.higherTfRegime).toBeUndefined();
      expect(w.keyLevels?.some((l) => l.timeframe === "1d")).toBeFalsy();
      expect(w.higherTfWarning).toEqual({ timeframe: "1d", reason: "UNAVAILABLE" });
      expect(w.promptSummary).toContain("HTF(1d)=UNAVAILABLE");
      const next = manager.submitDecision(session.sessionId, { action: "HOLD", rationale: "next" });
      expect(next.pendingWakeup?.higherTfWarning).toBeUndefined();
      expect(next.pendingWakeup?.higherTfBars?.map((b) => Number(b.close))).toEqual([Number(days[2]!.close)]);
    } finally {
      await manager.dispose();
    }
  });

  it("resumes daily context after a gap only when the delayed native event is available", async () => {
    const instrument = makeInstrument();
    const bars = nativeBars("2023-01", "4h");
    const days = nativeBars("2023-01", "1d");
    const cutoff = days[11]!.tsAvailable;
    const higher = days.map((b, i) => i === 9 ? { ...b, sourceTsAvailable: cutoff + 1, tsAvailable: cutoff + 5 * 3_600_000 } : b);
    const df = makeFakeDf({ instrument, barsPrimary: bars, barsHtf: higher, bars1m: [] });
    const manager = new AgentReplayManager({ backtestEngine: new BacktestEngine({ dataFoundation: df }) });
    try {
      const session = await manager.createSession({
        instrumentId: instrument.instrumentId, timeframe: "4h",
        startTs: bars[0]!.tsEvent, endTs: bars.at(-1)!.tsAvailable, warmupBars: 71,
        availabilityMode: "strict_pit", driverMode: "external_mcp", triggerMode: "bar_close", decisionStrideBars: 1,
        compareWithDeterministicBaseline: false, strategy: { entryType: "MARKET" },
      });
      expect(session.pendingWakeup?.higherTfBars).toHaveLength(2);
      expect(session.pendingWakeup?.higherTfStructure?.ema20SlopePct).toBeUndefined();
      expect(session.pendingWakeup?.higherTfWarning).toEqual({ timeframe: "1d", reason: "GAP" });
      const next = manager.submitDecision(session.sessionId, { action: "HOLD", rationale: "next" });
      expect(next.pendingWakeup?.higherTfBars).toHaveLength(12);
      expect(next.pendingWakeup?.higherTfWarning).toBeUndefined();
      expect(next.pendingWakeup?.higherTfStructure?.ema20SlopePct).toBeDefined();
    } finally {
      await manager.dispose();
    }
  });

  it("switches native daily revisions at availability even when primary bars have no revisions", async () => {
    const instrument = makeInstrument();
    const bars = nativeBars("2023-01", "4h");
    const days = nativeBars("2023-01", "1d");
    const cutoff = days[11]!.tsAvailable;
    // Only metadata changes. The plugin observes which revision is available at each decision.
    const revisions = [
      ...days, { ...days[9]!, revision: 2, tsAvailable: cutoff + 1 },
      { ...days[9]!, revision: 3, tsAvailable: cutoff + 1 },
    ];
    const observed: number[] = [];
    const registry = new PluginRegistry({ includeClassic: false });
    registry.registerPlugin({
      manifest: {
        id: "indicator.market-regime", version: "1.0.0", kind: "indicator",
        displayName: "Native revision check", paramsSchema: {},
      },
      compute(ctx) {
        if (ctx.timeframe === "1d") {
          expect(ctx.bars).toHaveLength(12);
          observed.push(ctx.bars[9]!.revision ?? 1);
        }
        return {};
      },
    });
    const df = makeFakeDf({ instrument, barsPrimary: bars, barsHtf: days, bars1m: [] });
    const manager = new AgentReplayManager({
      backtestEngine: new BacktestEngine({
        registry,
        dataFoundation: {
          ...df,
          async queryHistoricalRange(opts) {
            const data = await df.queryHistoricalRange!(opts);
            if (opts.timeframe !== "1d") return data;
            expect(opts).toMatchObject({
              instrumentId: instrument.instrumentId, includeExecutionBars1m: false,
              includeDerivatives: false, includeAllBarRevisions: true, localOnly: true,
            });
            return { ...data, barRevisions: revisions };
          },
        },
      }),
    });
    try {
      const session = await manager.createSession({
        instrumentId: instrument.instrumentId, timeframe: "4h",
        startTs: bars[0]!.tsEvent, endTs: bars.at(-1)!.tsAvailable, warmupBars: 71,
        driverMode: "external_mcp", triggerMode: "bar_close", decisionStrideBars: 1,
        compareWithDeterministicBaseline: false, strategy: { entryType: "MARKET" },
      });
      expect(observed).toEqual([1]);
      manager.submitDecision(session.sessionId, { action: "HOLD", rationale: "next" });
      expect(observed).toEqual([1, 3]);
    } finally {
      await manager.dispose();
    }
  });

  it("loads native daily revisions between closes through a PIT-only data port", async () => {
    const instrument = makeInstrument();
    const bars = nativeBars("2023-01", "4h");
    const days = nativeBars("2023-01", "1d");
    const cutoff = days[9]!.tsAvailable;
    const first = { ...days[9]!, tsAvailable: cutoff + 1, revision: 1 };
    const latest = { ...days[9]!, tsAvailable: cutoff + 16 * 3_600_000, revision: 2 };
    const df = makeFakeDf({ instrument, barsPrimary: bars, bars1m: [], barsHtf: days });
    const data = await new BacktestEngine({
      dataFoundation: {
        ...df,
        queryHistoricalRange: undefined,
        async queryPit(opts) {
          const view = await df.queryPit({ ...opts, limitBars: 1_000 });
          if (opts.timeframe !== "1d") return view;
          const visible = view.bars.flatMap((b) =>
            b.tsEvent !== first.tsEvent ? [b] :
              opts.cutoffTs >= latest.tsAvailable ? [latest] :
                opts.cutoffTs >= first.tsAvailable ? [first] : [],
          );
          return { ...view, bars: visible.filter((b) => b.tsEvent <= (opts.maxEventTs ?? Infinity)).slice(-opts.limitBars) };
        },
      },
    }).loadHigherTfDataset({
      instrumentId: instrument.instrumentId, timeframe: "4h", startTs: bars[0]!.tsEvent,
      endTs: bars.at(-1)!.tsAvailable, strategy: { entryType: "MARKET" },
    }, "1d");
    expect(data.barRevisions.filter((b) => b.tsEvent === first.tsEvent)).toEqual([first, latest]);
  });

  it("keeps the native HTF event delay and recorded availability clocks independent", async () => {
    const instrument = makeInstrument();
    const bars = nativeBars("2023-01", "4h");
    const day = nativeBars("2023-01", "1d")[0]!;
    const arrival = { ...day, tsAvailable: day.tsAvailable + 45_000 };
    const df = makeFakeDf({
      instrument, barsPrimary: bars, bars1m: [], barsHtf: [arrival],
    });
    const engine = new BacktestEngine({ dataFoundation: df });
    const request = {
      instrumentId: instrument.instrumentId,
      timeframe: "4h" as const,
      startTs: bars[0]!.tsEvent,
      endTs: day.tsAvailable,
      strategy: { entryType: "MARKET" as const },
    };
    const strict = await engine.loadHigherTfDataset({ ...request, availabilityMode: "strict_pit" }, "1d");
    const clock = await engine.loadHigherTfDataset({
      ...request, availabilityMode: "event_clock", eventClockDelayMs: 500,
    }, "1d");
    expect(strict.bars).toEqual([arrival]);
    expect(clock.bars).toEqual([{ ...day, tsAvailable: day.tsAvailable + 500 }]);
    expect(arrival.tsAvailable).toBe(day.tsAvailable + 45_000);
  });

  it("uses only the continuous native HTF history for the regime even in event_clock", async () => {
    const instrument = makeInstrument();
    const bars = nativeBars("2023-01", "4h");
    const days = nativeBars("2023-01", "1d");
    const observed: number[][] = [];
    const registry = new PluginRegistry({ includeClassic: false });
    registry.registerPlugin({
      manifest: {
        id: "indicator.market-regime", version: "1.0.0", kind: "indicator",
        displayName: "Native gap check", paramsSchema: {},
      },
      compute(ctx) {
        if (ctx.timeframe === "1d") observed.push(ctx.bars.map((b) => b.tsEvent));
        return {};
      },
    });
    const df = makeFakeDf({
      instrument, barsPrimary: bars, bars1m: [], barsHtf: days.filter((_, i) => i !== 9),
    });
    const manager = new AgentReplayManager({
      backtestEngine: new BacktestEngine({ dataFoundation: df, registry }),
    });
    try {
      const session = await manager.createSession({
        instrumentId: instrument.instrumentId, timeframe: "4h",
        startTs: bars[0]!.tsEvent, endTs: bars.at(-1)!.tsAvailable, warmupBars: 71,
        availabilityMode: "event_clock", driverMode: "external_mcp", triggerMode: "bar_close",
        compareWithDeterministicBaseline: false, strategy: { entryType: "MARKET" },
      });
      expect(session.pendingWakeup?.higherTfBars).toHaveLength(2);
      expect(observed).toEqual([days.slice(10, 12).map((b) => b.tsEvent)]);
    } finally {
      await manager.dispose();
    }
  });

  it("flags stale native daily history without projecting it into a missing day", async () => {
    const instrument = makeInstrument();
    const bars = nativeBars("2023-01", "4h");
    const days = nativeBars("2023-01", "1d");
    const df = makeFakeDf({
      instrument, barsPrimary: bars, bars1m: [], barsHtf: days.slice(0, 11),
    });
    const manager = new AgentReplayManager({ backtestEngine: new BacktestEngine({ dataFoundation: df }) });
    try {
      const session = await manager.createSession({
        instrumentId: instrument.instrumentId, timeframe: "4h",
        startTs: bars[60]!.tsEvent, endTs: bars.at(-1)!.tsAvailable, warmupBars: 11,
        driverMode: "external_mcp", triggerMode: "bar_close",
        compareWithDeterministicBaseline: false, strategy: { entryType: "MARKET" },
      });
      const wake = session.pendingWakeup!;
      expect(wake.displayCutoffTs).toBe(days[11]!.tsAvailable);
      expect(wake.higherTfBars?.at(-1)?.displayTs).toBe(days[10]!.tsAvailable);
      expect(wake.higherTfBars).toHaveLength(11);
      expect(wake.higherTfWarning).toEqual({ timeframe: "1d", reason: "STALE" });
      expect(wake.promptSummary).toContain("HTF(1d)=STALE");
    } finally {
      await manager.dispose();
    }
  });

  it("reports directional higherTfStructure trendBias accurately for bearish and bullish trends", async () => {
    const instrument = makeInstrument();
    const registry = new PluginRegistry({ includeClassic: false });
    const downBars = nativeBars("2022-06", "4h");
    const upBars = nativeBars("2023-01", "4h");
    const downMgr = new AgentReplayManager({
      backtestEngine: new BacktestEngine({
        dataFoundation: makeFakeDf({ instrument, barsPrimary: downBars, barsHtf: nativeBars("2022-06", "1d"), bars1m: [] }),
        registry,
      }),
    });
    const upMgr = new AgentReplayManager({
      backtestEngine: new BacktestEngine({
        dataFoundation: makeFakeDf({ instrument, barsPrimary: upBars, barsHtf: nativeBars("2023-01", "1d"), bars1m: [] }),
        registry,
      }),
    });
    try {
      const reqBase = {
        instrumentId: instrument.instrumentId,
        timeframe: "4h" as const,
        warmupBars: 101,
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
      const downSess = await downMgr.createSession({
        ...reqBase, startTs: downBars[0]!.tsEvent, endTs: downBars.at(-1)!.tsAvailable,
      });
      const upSess = await upMgr.createSession({
        ...reqBase, startTs: upBars[0]!.tsEvent, endTs: upBars.at(-1)!.tsAvailable,
      });
      expect(downSess.pendingWakeup!.higherTfStructure?.trendBias).toBe("bearish");
      expect(upSess.pendingWakeup!.higherTfStructure?.trendBias).toBe("bullish");
    } finally {
      await downMgr.dispose();
      await upMgr.dispose();
    }
  });

  it("does not silently inject strategy trailingStop on fixed-TP or explicitly disabled OPEN_PLAN", async () => {
    const instrument = makeInstrument();
    const startTs = 1_700_000_000_000;
    const bars1m: BarRecord[] = [
      makeCustom1mBar(startTs + 0 * 60_000, "50000", "50100", "49900", "50000"),
      makeCustom1mBar(startTs + 1 * 60_000, "50000", "50100", "49900", "50000"), // bar 1: signal
      makeCustom1mBar(startTs + 2 * 60_000, "50000", "50050", "49950", "50000"), // bar 2: fill @ 50000
      makeCustom1mBar(startTs + 3 * 60_000, "50000", "51200", "49980", "51100"), // bar 3: +1.2R (if trailing injected w/ 3.5%, would arm/track)
      makeCustom1mBar(startTs + 4 * 60_000, "51100", "51150", "48900", "48950"), // bar 4: hits HARD_STOP @ 49000
      makeCustom1mBar(startTs + 5 * 60_000, "48950", "49000", "48900", "48950"),
    ];
    const df = makeFakeDf({ instrument, barsPrimary: bars1m, bars1m });
    const registry = new PluginRegistry({ includeClassic: false });
    const manager = new AgentReplayManager({
      backtestEngine: new BacktestEngine({ dataFoundation: df, registry }),
    });
    try {
      const commonReq = {
        instrumentId: instrument.instrumentId,
        timeframe: "1m" as const,
        startTs,
        endTs: startTs + 6 * 60_000,
        warmupBars: 1,
        driverMode: "external_mcp" as const,
        triggerMode: "bar_close" as const,
        decisionStrideBars: 10,
        thinkingLatencyMs: 0,
        orderLatencyMs: 500,
        slippageModel: { mode: "fixed_bps" as const, fixedBps: assertDecimalStr("0") },
        compareWithDeterministicBaseline: false,
        strategy: {
          entryType: "MARKET" as const,
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("2"),
          trailingStop: {
            enabled: true,
            activationR: assertDecimalStr("1.0"),
            callbackPct: assertDecimalStr("0.5"), // tight enough to trigger in profit if mistakenly injected
          },
        },
      };

      // Case 1: explicit takeProfitPrice (fixed 100% TP) must NOT inherit strategy.trailingStop
      let fixedSess = await manager.createSession(commonReq);
      fixedSess = manager.submitDecision(fixedSess.sessionId, {
        action: "OPEN_PLAN",
        direction: "long",
        stopLossPrice: assertDecimalStr("49000"),
        takeProfitPrice: assertDecimalStr("53000"),
        expectedWakeupIndex: 1,
        rationale: "Fixed target Branch A without trailingStop",
      });
      expect(fixedSess.status).toBe("completed");
      expect(fixedSess.runs[0]!.report.trades).toHaveLength(1);
      expect(fixedSess.runs[0]!.report.trades[0]!.exitReason).toBe("HARD_STOP");

      // Case 2: explicit trailingStop: { enabled: false } must override strategy.trailingStop
      let offSess = await manager.createSession(commonReq);
      offSess = manager.submitDecision(offSess.sessionId, {
        action: "OPEN_PLAN",
        direction: "long",
        stopLossPrice: assertDecimalStr("49000"),
        trailingStop: { enabled: false },
        expectedWakeupIndex: 1,
        rationale: "Explicitly disable trailing stop",
      });
      expect(offSess.status).toBe("completed");
      expect(offSess.runs[0]!.report.trades).toHaveLength(1);
      expect(offSess.runs[0]!.report.trades[0]!.exitReason).toBe("HARD_STOP");
    } finally {
      await manager.dispose();
    }
  });

  it("wakes on KEY_LEVEL_TOUCH, PA_SIGNAL, and POSITION_REJECTION in key_level_and_signal mode with flat cooldown", async () => {
    const instrument = makeInstrument();
    const startTs = 1_700_000_000_000;
    const bars1m: BarRecord[] = [];
    // Build 12 bars creating a swing high @ 50500 (bar 3), then calm oscillation, then touch 50500 at bars 8 & 9 (cooldown!), then open long @ 8 -> strong bearish rejection @ 10
    const specs: Array<[string, string, string, string]> = [
      ["50000", "50100", "49900", "50000"], // 0
      ["50000", "50150", "49950", "50100"], // 1
      ["50100", "50250", "50050", "50200"], // 2
      ["50200", "50500", "50150", "50250"], // 3 swing high @ 50500 (confirmed at bar 6)
      ["50250", "50300", "49900", "49950"], // 4
      ["49950", "50050", "49800", "49900"], // 5
      ["49900", "50050", "49850", "50000"], // 6 confirms swing high 50500
      ["50000", "50100", "49900", "50000"], // 7 no touch
      ["50000", "50520", "49980", "50450"], // 8 KEY_LEVEL_TOUCH 50500 (flat)
      ["50450", "50510", "50350", "50400"], // 9 also touches 50500 -> suppressed by 2-bar flat cooldown if still flat!
      ["50400", "50420", "49900", "49920"], // 10 strong bearish rejection bar (body ~92%, closePos ~4%)
      ["49920", "49980", "49880", "49940"], // 11 end
    ];
    for (let i = 0; i < specs.length; i += 1) {
      const [o, h, l, c] = specs[i]!;
      bars1m.push(makeCustom1mBar(startTs + i * 60_000, o, h, l, c));
    }

    const df = makeFakeDf({ instrument, barsPrimary: bars1m, bars1m });
    const registry = new PluginRegistry({ includeClassic: false });
    registry.registerPlugin({
      manifest: {
        id: "signal.custom-sweep",
        version: "1.0.0",
        kind: "signal",
        displayName: "Liquidity Sweep Test",
        paramsSchema: {},
        signalsSchema: {
          sweep_choch_bullish: { label: "Sweep Bull", direction: "bullish", description: "Test sweep" },
        },
      },
      compute: (ctx) => {
        const last = ctx.bars[ctx.bars.length - 1]!;
        return {
          signals:
            ctx.bars.length === 8
              ? [
                  {
                    tsEvent: last.tsEvent,
                    signalName: "sweep_choch_bullish",
                    direction: "bullish",
                    price: last.close,
                  },
                ]
              : [],
        };
      },
    });

    const manager = new AgentReplayManager({
      backtestEngine: new BacktestEngine({ dataFoundation: df, registry }),
    });
    try {
      // Run 1: flat -> verifies PA_SIGNAL at bar 7 and KEY_LEVEL_TOUCH at bar 8 with cooldown suppressing bar 9
      let cur = await manager.createSession({
        instrumentId: instrument.instrumentId,
        timeframe: "1m",
        startTs,
        endTs: startTs + 12 * 60_000,
        warmupBars: 7,
        driverMode: "external_mcp",
        triggerMode: "key_level_and_signal",
        positionStrideBars: 10,
        maxWakeups: 20,
        thinkingLatencyMs: 0,
        orderLatencyMs: 0,
        slippageModel: { mode: "fixed_bps", fixedBps: assertDecimalStr("0") },
        compareWithDeterministicBaseline: false,
        strategy: {
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("3"),
          takeProfitRR: assertDecimalStr("3"),
        },
      });
      expect(cur.pendingWakeup!.triggerReason).toBe(
        "PA_SIGNAL:BULLISH (signal.custom-sweep:sweep_choch_bullish)",
      );
      cur = manager.submitDecision(cur.sessionId, {
        action: "HOLD",
        rationale: "Wait for key level touch",
      });
      expect(cur.pendingWakeup!.triggerReason).toContain("KEY_LEVEL_TOUCH");
      // Open long on bar 8 -> bar 9 opposing resistance touch wakes immediately (no cooldown while holding), then bar 10 strong bearish candle triggers POSITION_REJECTION
      cur = manager.submitDecision(cur.sessionId, {
        action: "OPEN_PLAN",
        direction: "long",
        stopLossPrice: assertDecimalStr("49000"),
        takeProfitPrice: assertDecimalStr("53000"),
        rationale: "Long on level touch to verify opposing touch + rejection wakes",
      });
      expect(cur.status).toBe("awaiting_decision");
      expect(cur.pendingWakeup!.triggerReason).toBe("KEY_LEVEL_TOUCH (1m:resistance@50500)");
      cur = manager.submitDecision(cur.sessionId, {
        action: "HOLD",
        rationale: "Hold past resistance touch to verify bar 10 rejection wake",
      });
      expect(cur.status).toBe("awaiting_decision");
      expect(cur.pendingWakeup!.triggerReason).toBe("POSITION_REJECTION (LONG)");
      cur = manager.submitDecision(cur.sessionId, {
        action: "CLOSE_POSITION",
        rationale: "Exit on rejection",
      });
      expect(cur.status).toBe("completed");

      // Run 2: stay flat through bar 8 & 9 -> bar 9 KEY_LEVEL_TOUCH is cooled down
      let flatSess = await manager.createSession({
        instrumentId: instrument.instrumentId,
        timeframe: "1m",
        startTs,
        endTs: startTs + 12 * 60_000,
        warmupBars: 7,
        driverMode: "external_mcp",
        triggerMode: "key_level_and_signal",
        positionStrideBars: 10,
        maxWakeups: 20,
        thinkingLatencyMs: 0,
        orderLatencyMs: 500,
        compareWithDeterministicBaseline: false,
        strategy: {
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("3"),
          takeProfitRR: assertDecimalStr("3"),
        },
      });
      const reasons: string[] = [];
      while (flatSess.status === "awaiting_decision") {
        reasons.push(flatSess.pendingWakeup!.triggerReason);
        flatSess = manager.submitDecision(flatSess.sessionId, {
          action: "HOLD",
          rationale: "Stay flat",
        });
      }
      // Bar 7 (PA_SIGNAL), Bar 8 (KEY_LEVEL_TOUCH), Bar 9 suppressed by cooldown, Bar 10 (KEY_LEVEL_TOUCH again) -> <= 2 touch wakes
      expect(reasons.filter((r) => r.startsWith("KEY_LEVEL_TOUCH")).length).toBeLessThanOrEqual(2);
      expect(reasons.filter((r) => r.startsWith("PA_SIGNAL")).length).toBe(1);
    } finally {
      await manager.dispose();
    }
  });

  it("rescales open TAKE_PROFIT orders on REDUCE_POSITION without resurrecting filled TP1 and emits all exitFills", async () => {
    const instrument = makeInstrument();
    const startTs = 1_700_000_000_000;
    const makeRegistry = (pluginId: string): PluginRegistry => {
      const reg = new PluginRegistry({ includeClassic: false });
      reg.registerPlugin({
        manifest: {
          id: pluginId,
          version: "1.0.0",
          kind: "signal",
          displayName: "Single Fire Short",
          paramsSchema: {},
          signalsSchema: {
            enter_short: { label: "Enter Short", direction: "bearish", description: "Short entry" },
          },
        },
        compute: (ctx) => {
          const last = ctx.bars[ctx.bars.length - 1]!;
          return {
            signals:
              ctx.bars.length === 2
                ? [{ tsEvent: last.tsEvent, signalName: "enter_short", direction: "bearish", price: last.close }]
                : [],
          };
        },
      });
      return reg;
    };

    // Part 1: REDUCE_POSITION 50% before TP1 -> rescales TP1 & TP2 so TP1 does not swallow remaining qty
    const barsPart1: BarRecord[] = [
      makeCustom1mBar(startTs + 0 * 60_000, "50000", "50100", "49900", "50000"),
      makeCustom1mBar(startTs + 1 * 60_000, "50000", "50100", "49900", "50000"), // signal
      makeCustom1mBar(startTs + 2 * 60_000, "50000", "50050", "49900", "49950"), // entry fills (barsHeld=0)
      makeCustom1mBar(startTs + 3 * 60_000, "49950", "50000", "49850", "49900"), // barsHeld=1
      makeCustom1mBar(startTs + 4 * 60_000, "49900", "49950", "49800", "49850"), // barsHeld=2 -> checkpoint
      makeCustom1mBar(startTs + 5 * 60_000, "49850", "49900", "49800", "49850"), // REDUCE_POSITION 50% fills
      makeCustom1mBar(startTs + 6 * 60_000, "49850", "49900", "47900", "48000"), // TP1 fills + trailing arms
      makeCustom1mBar(startTs + 7 * 60_000, "48000", "48600", "47950", "48500"), // TRAILING_STOP fills
      makeCustom1mBar(startTs + 8 * 60_000, "48500", "48600", "48400", "48500"),
    ];
    const mgr1 = new AgentReplayManager({
      backtestEngine: new BacktestEngine({
        dataFoundation: makeFakeDf({ instrument, barsPrimary: barsPart1, bars1m: barsPart1 }),
        registry: makeRegistry("signal.reduce-rescale-1"),
      }),
    });
    try {
      let cur = await mgr1.createSession({
        instrumentId: instrument.instrumentId,
        timeframe: "1m",
        startTs,
        endTs: startTs + 9 * 60_000,
        warmupBars: 1,
        driverMode: "external_mcp",
        triggerMode: "signal_and_position",
        positionStrideBars: 2,
        maxWakeups: 10,
        thinkingLatencyMs: 0,
        orderLatencyMs: 0,
        slippageModel: { mode: "fixed_bps", fixedBps: assertDecimalStr("0") },
        compareWithDeterministicBaseline: false,
        strategy: {
          pluginId: "signal.reduce-rescale-1",
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("2"),
        },
      });
      cur = mgr1.submitDecision(cur.sessionId, {
        action: "OPEN_PLAN",
        direction: "short",
        stopLossPrice: assertDecimalStr("51000"),
        takeProfitTargets: [
          { price: assertDecimalStr("48000"), ratioPct: assertDecimalStr("50"), label: "TP1" },
          { price: assertDecimalStr("46000"), ratioPct: assertDecimalStr("50"), label: "TP2" },
        ],
        trailingStop: {
          enabled: true,
          activationR: assertDecimalStr("1.5"),
          callbackPct: assertDecimalStr("1.0"),
        },
        expectedWakeupIndex: 1,
        rationale: "Short with TP1/TP2 and trailing stop",
      });
      expect(cur.pendingWakeup!.triggerReason).toBe("POSITION_CHECKPOINT (stride=2)");
      cur = mgr1.submitDecision(cur.sessionId, {
        action: "REDUCE_POSITION",
        reduceRatioPct: assertDecimalStr("50"),
        expectedWakeupIndex: 2,
        rationale: "Reduce 50% before TP1",
      });
      while (cur.status === "awaiting_decision") {
        cur = mgr1.submitDecision(cur.sessionId, {
          action: "HOLD",
          expectedWakeupIndex: cur.pendingWakeup!.wakeupIndex,
          rationale: "Let rescaled exits execute",
        });
      }
      expect(cur.status).toBe("completed");
      const report = cur.runs[0]!.report;
      expect(report.trades).toHaveLength(1);
      const trade = report.trades[0]!;
      expect(trade.exitFills).toBeDefined();
      expect(trade.exitFills!.map((f) => f.reason)).toEqual([
        "INTERVENTION_REDUCE",
        "TAKE_PROFIT",
        "TRAILING_STOP",
      ]);
      const peakQty = Number(trade.qty);
      const totalExitQty = trade.exitFills!.reduce((acc, f) => acc + Number(f.qty), 0);
      expect(totalExitQty).toBeCloseTo(peakQty, 6);
      expect(Number(trade.exitFills![1]!.qty)).toBeLessThan(0.35 * peakQty);
      expect(Number(trade.exitFills![2]!.qty)).toBeGreaterThanOrEqual(0.2 * peakQty);
      expect(report.waterfall.identityResidual).toBe("0");
    } finally {
      await mgr1.dispose();
    }

    // Part 2: REDUCE_POSITION 50% after TP1 filled -> must NOT resurrect TP1
    const barsPart2: BarRecord[] = [
      makeCustom1mBar(startTs + 0 * 60_000, "50000", "50100", "49900", "50000"),
      makeCustom1mBar(startTs + 1 * 60_000, "50000", "50100", "49900", "50000"), // signal
      makeCustom1mBar(startTs + 2 * 60_000, "50000", "50050", "49900", "49950"), // entry fills
      makeCustom1mBar(startTs + 3 * 60_000, "49950", "50000", "48400", "48600"), // TP1 @ 48500 fills
      makeCustom1mBar(startTs + 4 * 60_000, "48600", "48700", "48500", "48600"), // checkpoint -> REDUCE 50%
      makeCustom1mBar(startTs + 5 * 60_000, "48600", "48650", "48400", "48450"), // REDUCE fills, crosses 48500
      makeCustom1mBar(startTs + 6 * 60_000, "48450", "48550", "48300", "48400"), // crosses 48500 again
      makeCustom1mBar(startTs + 7 * 60_000, "48400", "48450", "48350", "48400"), // EOD
    ];
    const mgr2 = new AgentReplayManager({
      backtestEngine: new BacktestEngine({
        dataFoundation: makeFakeDf({ instrument, barsPrimary: barsPart2, bars1m: barsPart2 }),
        registry: makeRegistry("signal.reduce-no-resurrect"),
      }),
    });
    try {
      let cur = await mgr2.createSession({
        instrumentId: instrument.instrumentId,
        timeframe: "1m",
        startTs,
        endTs: startTs + 8 * 60_000,
        warmupBars: 1,
        driverMode: "external_mcp",
        triggerMode: "signal_and_position",
        positionStrideBars: 2,
        maxWakeups: 10,
        thinkingLatencyMs: 0,
        orderLatencyMs: 0,
        slippageModel: { mode: "fixed_bps", fixedBps: assertDecimalStr("0") },
        compareWithDeterministicBaseline: false,
        strategy: {
          pluginId: "signal.reduce-no-resurrect",
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("2"),
        },
      });
      cur = mgr2.submitDecision(cur.sessionId, {
        action: "OPEN_PLAN",
        direction: "short",
        stopLossPrice: assertDecimalStr("51000"),
        takeProfitTargets: [
          { price: assertDecimalStr("48500"), ratioPct: assertDecimalStr("50"), label: "TP1" },
          { price: assertDecimalStr("46000"), ratioPct: assertDecimalStr("50"), label: "TP2" },
        ],
        trailingStop: { enabled: false },
        expectedWakeupIndex: 1,
        rationale: "Short with TP1/TP2",
      });
      cur = mgr2.submitDecision(cur.sessionId, {
        action: "REDUCE_POSITION",
        reduceRatioPct: assertDecimalStr("50"),
        expectedWakeupIndex: 2,
        rationale: "Reduce runner after TP1 already filled",
      });
      while (cur.status === "awaiting_decision") {
        cur = mgr2.submitDecision(cur.sessionId, {
          action: "HOLD",
          expectedWakeupIndex: cur.pendingWakeup!.wakeupIndex,
          rationale: "Hold to end",
        });
      }
      expect(cur.status).toBe("completed");
      const report = cur.runs[0]!.report;
      const trade = report.trades[0]!;
      expect(trade.exitFills!.map((f) => f.reason)).toEqual([
        "TAKE_PROFIT",
        "INTERVENTION_REDUCE",
        "END_OF_BACKTEST",
      ]);
      const totalExitQty = trade.exitFills!.reduce((acc, f) => acc + Number(f.qty), 0);
      expect(totalExitQty).toBeCloseTo(Number(trade.qty), 6);
      expect(report.waterfall.identityResidual).toBe("0");
    } finally {
      await mgr2.dispose();
    }
  });

  it("downgrades stale bearish higherTfStructure trendBias to range after 6 sideways closed HTF bars with zero look-ahead", () => {
    const startTs = 1_700_006_400_000;
    const htfMs = 4 * 3_600_000;
    const make4h = (idx: number, o: string, h: string, l: string, c: string): BarRecord => {
      const tsEvent = startTs + idx * htfMs;
      return {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "4h",
        tsEvent,
        tsAvailable: tsEvent + htfMs,
        open: assertDecimalStr(o),
        high: assertDecimalStr(h),
        low: assertDecimalStr(l),
        close: assertDecimalStr(c),
        volume: assertDecimalStr("100"),
        quoteVolume: assertDecimalStr("5000000"),
        isClosed: true,
      };
    };
    const identityTransform = {
      anonymized: false,
      displaySymbol: "BTC",
      toDisplayPrice: (p: ReturnType<typeof assertDecimalStr>) => p,
      toDisplayQty: (q: ReturnType<typeof assertDecimalStr>) => q,
      toDisplayPnl: (p: ReturnType<typeof assertDecimalStr>) => p,
      fromDisplayPrice: (p: ReturnType<typeof assertDecimalStr>) => p,
      toDisplayTs: (ts: number) => ts,
    };

    const bars: BarRecord[] = [
      make4h(0, "51000", "51200", "50500", "50600"),
      make4h(1, "50600", "50700", "49800", "49900"),
      make4h(2, "49900", "50000", "49000", "49100"),
      make4h(3, "49100", "49200", "47800", "48000"),
      make4h(4, "48000", "48200", "46000", "46500"), // swing low @ 46000
      make4h(5, "46500", "47400", "46400", "47200"),
      make4h(6, "47200", "47800", "47000", "47600"),
      make4h(7, "47600", "47700", "46900", "47000"),
      make4h(8, "47000", "47100", "44500", "44800"), // sharp breakdown below 46000
      // 6 sideways consolidation bars holding above prior low 44500
      make4h(9, "44800", "46600", "44700", "46200"),
      make4h(10, "46200", "47100", "45800", "46500"),
      make4h(11, "46500", "47000", "45900", "46100"),
      make4h(12, "46100", "46900", "45600", "46400"),
      make4h(13, "46400", "47200", "46000", "46700"),
      make4h(14, "46700", "47100", "46100", "46800"),
    ];

    const atBreak = computeCausalHigherTfStructure({
      htfBars: bars,
      htfTf: "4h",
      barEndTs: bars[8]!.tsAvailable,
      transform: identityTransform,
    });
    expect(atBreak?.trendBias).toBe("bearish");

    const afterConsolidation = computeCausalHigherTfStructure({
      htfBars: bars,
      htfTf: "4h",
      barEndTs: bars[14]!.tsAvailable,
      transform: identityTransform,
    });
    expect(afterConsolidation?.trendBias).toBe("range");

    // Zero look-ahead: appending a future crash bar must not change result at bar 14
    const withFutureCrash = [
      ...bars,
      make4h(15, "46800", "46900", "40000", "40200"),
    ];
    const atConsolidationWithFuture = computeCausalHigherTfStructure({
      htfBars: withFutureCrash,
      htfTf: "4h",
      barEndTs: bars[14]!.tsAvailable,
      transform: identityTransform,
    });
    expect(atConsolidationWithFuture).toEqual(afterConsolidation);
  });

  it("wakes on PA_BAR rejection and impulse bars in flat vacuum zones with 2-bar cooldown and no prices", async () => {
    const instrument = makeInstrument();
    const startTs = 1_700_000_000_000;
    const specs: Array<[string, string, string, string]> = [
      ["50000", "50100", "49900", "50000"], // 0
      ["50000", "52000", "49950", "50100"], // 1 wide swing high @ 52000
      ["50100", "50150", "49950", "50000"], // 2
      ["50000", "50100", "48000", "49950"], // 3 wide swing low @ 48000
      ["49950", "50050", "49900", "50000"], // 4
      ["50000", "50050", "49950", "50000"], // 5
      ["50000", "50050", "49950", "50000"], // 6
      ["50000", "50050", "49950", "50000"], // 7
      ["50000", "50050", "49950", "50000"], // 8 (warmup ends after bar 8)
      ["50000", "50600", "49980", "50010"], // 9 bearish pin rejection in vacuum zone -> wakes!
      ["50010", "50700", "50000", "50690"], // 10 impulse -> suppressed by 2-bar cooldown
      ["50690", "51600", "50680", "51590"], // 11 bullish impulse (> prevHigh 50700) -> wakes!
      ["51590", "51620", "51550", "51580"], // 12 calm
    ];
    const bars1m = specs.map(([o, h, l, c], i) =>
      makeCustom1mBar(startTs + i * 60_000, o, h, l, c),
    );
    const df = makeFakeDf({ instrument, barsPrimary: bars1m, bars1m });
    const manager = new AgentReplayManager({
      backtestEngine: new BacktestEngine({
        dataFoundation: df,
        registry: new PluginRegistry({ includeClassic: false }),
      }),
    });
    try {
      let cur = await manager.createSession({
        instrumentId: instrument.instrumentId,
        timeframe: "1m",
        startTs,
        endTs: startTs + 13 * 60_000,
        warmupBars: 9,
        driverMode: "external_mcp",
        triggerMode: "key_level_and_signal",
        positionStrideBars: 10,
        maxWakeups: 10,
        thinkingLatencyMs: 0,
        orderLatencyMs: 500,
        compareWithDeterministicBaseline: false,
        strategy: {
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("2"),
        },
      });
      const reasons: string[] = [];
      while (cur.status === "awaiting_decision") {
        reasons.push(cur.pendingWakeup!.triggerReason);
        cur = manager.submitDecision(cur.sessionId, {
          action: "HOLD",
          expectedWakeupIndex: cur.pendingWakeup!.wakeupIndex,
          rationale: "Observe PA_BAR wakeups",
        });
      }
      expect(reasons).toEqual([
        "PA_BAR:BEARISH (rejection)",
        "PA_BAR:BULLISH (impulse)",
      ]);
      for (const r of reasons) {
        expect(r).not.toMatch(/\d/);
      }
    } finally {
      await manager.dispose();
    }
  });
});
