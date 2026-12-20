import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type CoreEvent,
  type DataFoundationPort,
  type EvidenceSnapshot,
  type Instrument,
  type MarketTickEvent,
  type MarketTickerSnapshot,
  type ObservationWatchlist,
  type PointInTimeView,
  type Timeframe,
  type WatchlistAlertBatchEvent,
  type WatchlistAlertRule,
} from "@talaria/types";
import {
  CoreStateStore,
  CrossSourceMutationError,
  DeterministicCore,
  WatchlistAlertAggregator,
  WatchlistAlertRuleDeactivatedError,
} from "../src/index.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-walert-core-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.useRealTimers();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeInstrument(id: string, venue: "binance" | "okx", base: string): Instrument {
  return {
    instrumentId: id,
    venue,
    symbol: `${base}/USDT:USDT`,
    baseAsset: base,
    quoteAsset: "USDT",
    contractType: "perpetual",
    priceTick: assertDecimalStr("0.01"),
    qtyStep: assertDecimalStr("0.001"),
    priceScale: 2,
    qtyScale: 3,
    active: true,
  };
}

function makeBar(
  instrumentId: string,
  timeframe: Timeframe,
  tsEvent: number,
  open: string,
  high: string,
  low: string,
  close: string,
  isClosed = true,
  durationMs = 60_000,
): BarRecord {
  return {
    instrumentId,
    timeframe,
    tsEvent,
    tsAvailable: tsEvent + durationMs,
    open: assertDecimalStr(open),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("10"),
    quoteVolume: assertDecimalStr("1000"),
    isClosed,
  };
}

function makeTick(
  instrumentId: string,
  timeframe: Timeframe,
  tsEvent: number,
  open: string,
  high: string,
  low: string,
  close: string,
  isBarClosed = true,
  durationMs = 60_000,
): MarketTickEvent {
  const bar = makeBar(instrumentId, timeframe, tsEvent, open, high, low, close, isBarClosed, durationMs);
  return {
    instrumentId,
    timeframe,
    tsEvent,
    tsAvailable: bar.tsAvailable,
    isBarClosed,
    bar,
  };
}

interface StubFoundationState {
  readonly promoteCalls: Array<{ instrumentId: string; reason: string }>;
  readonly warmupCalls: Array<{ instrumentId: string; timeframe: Timeframe; limitBars: number }>;
  readonly snapshotCalls: Array<{ instrumentId: string; timeframe: Timeframe; cutoffTs: number }>;
  readonly barsByKey: Map<string, BarRecord[]>;
  tickers: MarketTickerSnapshot[];
}

function createStubDataFoundation(instruments: readonly Instrument[]): {
  df: DataFoundationPort;
  state: StubFoundationState;
} {
  const state: StubFoundationState = {
    promoteCalls: [],
    warmupCalls: [],
    snapshotCalls: [],
    barsByKey: new Map(),
    tickers: [],
  };
  let snapSeq = 0;

  const catalog = {
    list: () => instruments,
    get: (id: string) => instruments.find((i) => i.instrumentId === id) ?? null,
    require: (id: string) => {
      const found = instruments.find((i) => i.instrumentId === id);
      if (!found) throw new Error(`Unknown instrument: ${id}`);
      return found;
    },
    register: () => {},
  };

  const df: DataFoundationPort = {
    instruments: catalog as unknown as DataFoundationPort["instruments"],
    getLatestMarketTickers: () => state.tickers,
    promoteToArchivedDataset: async (instrumentId: string, reason: string) => {
      state.promoteCalls.push({ instrumentId, reason });
      return true;
    },
    isArchivedInstrument: () => false,
    warmupViewingHistory: async (instrumentId: string, timeframe: Timeframe, limitBars = 250) => {
      state.warmupCalls.push({ instrumentId, timeframe, limitBars });
      return 0;
    },
    async *subscribeRealtime(_instId: string, _tf: Timeframe, _options?: unknown) {
      await new Promise<void>(() => {});
    },
    async *subscribeDerivatives(
      _instId: string,
      _opts: unknown,
      signal?: AbortSignal,
    ) {
      await new Promise<void>((resolve) => {
        if (signal?.aborted) {
          resolve();
          return;
        }
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
    },
    getEvidenceSnapshot: async () => null,
    queryPit: async (query): Promise<PointInTimeView> => {
      const instrument = catalog.require(query.instrumentId);
      const bars = (state.barsByKey.get(`${query.instrumentId}:${query.timeframe}`) ?? []).filter(
        (b) => b.tsAvailable <= query.cutoffTs,
      );
      return {
        instrument,
        timeframe: query.timeframe,
        cutoffTs: query.cutoffTs,
        bars,
        derivatives: [],
      };
    },
    freezeEvidenceSnapshot: async (query): Promise<EvidenceSnapshot> => {
      snapSeq += 1;
      state.snapshotCalls.push({
        instrumentId: query.instrumentId,
        timeframe: query.timeframe,
        cutoffTs: query.cutoffTs,
      });
      return {
        snapshotId: `snap-${snapSeq}-${query.instrumentId}`,
        instrumentId: query.instrumentId,
        timeframe: query.timeframe,
        cutoffTs: query.cutoffTs,
        reason: "ALERT_TRIGGER",
        sha256: "0".repeat(64),
        createdTs: query.cutoffTs,
        barCount: 1,
        derivativeCount: 0,
      };
    },
  };

  return { df, state };
}

function makeRule(overrides: Partial<WatchlistAlertRule> = {}): WatchlistAlertRule {
  return {
    watchlistAlertId: "walert-1",
    name: "Breakout watch",
    target: { kind: "watchlist", watchlistId: "wl-1" },
    timeframe: "1m",
    condition: { kind: "price_cross_above", threshold: assertDecimalStr("100") },
    source: "HUMAN",
    status: "active",
    enabled: true,
    perInstrumentCooldownMs: 900_000,
    batchWindowMs: 10_000,
    rateLimitWindowMs: 180_000,
    maxTriggersPerWindow: 30,
    createdTs: 1_700_000_000_000,
    updatedTs: 1_700_000_000_000,
    ...overrides,
  };
}

function makeWatchlist(
  id: string,
  instrumentIds: readonly string[],
  source: "HUMAN" | "AI" = "HUMAN",
): ObservationWatchlist {
  return {
    watchlistId: id,
    name: `WL ${id}`,
    source,
    instrumentIds: [...instrumentIds],
    active: true,
    createdTs: 1_700_000_000_000,
    updatedTs: 1_700_000_000_000,
  };
}

describe("WatchlistAlert engine", () => {
  it("enforces SQLite persistence, 3-source isolation, and soft-deactivation immutability", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "core_state.sqlite");
    const insts = [makeInstrument("BINANCE:BTC-USDT-PERP", "binance", "BTC")];
    const { df, state } = createStubDataFoundation(insts);
    const core = new DeterministicCore({
      dataFoundation: df,
      dbPath,
      includeClassicIndicators: false,
      now: () => 1_700_000_000_000,
    });
    await core.initialize();
    cleanups.push(() => core.close());

    await core.upsertWatchlist(makeWatchlist("wl-1", ["BINANCE:BTC-USDT-PERP"]));
    const saved = await core.upsertWatchlistAlertRule(makeRule());
    expect(saved.source).toBe("HUMAN");
    expect(saved.status).toBe("active");

    await expect(
      core.upsertWatchlistAlertRule(makeRule({ source: "AI", name: "hijack" })),
    ).rejects.toBeInstanceOf(CrossSourceMutationError);

    await expect(
      core.setWatchlistAlertRuleStatus("walert-1", "paused", ["AI"]),
    ).rejects.toBeInstanceOf(CrossSourceMutationError);

    const paused = await core.setWatchlistAlertRuleStatus("walert-1", "paused", ["HUMAN"]);
    expect(paused.status).toBe("paused");
    expect(paused.enabled).toBe(false);

    const deactivated = await core.setWatchlistAlertRuleStatus("walert-1", "deactivated", ["HUMAN"]);
    expect(deactivated.status).toBe("deactivated");

    expect(await core.listWatchlistAlertRules()).toHaveLength(0);
    expect(await core.listWatchlistAlertRules({ includeDeactivated: true })).toHaveLength(1);

    await expect(
      core.setWatchlistAlertRuleStatus("walert-1", "active", ["HUMAN"]),
    ).rejects.toBeInstanceOf(WatchlistAlertRuleDeactivatedError);

    await expect(core.upsertWatchlistAlertRule(makeRule({ name: "revive" }))).rejects.toBeInstanceOf(
      WatchlistAlertRuleDeactivatedError,
    );

    expect(state.promoteCalls).toEqual([]);
  });

  it("auto-mounts/unmounts streams on watchlist edits and scanner pool refreshes with zero cold promotion", async () => {
    const dir = makeTempDir();
    const insts = [
      makeInstrument("BINANCE:BTC-USDT-PERP", "binance", "BTC"),
      makeInstrument("BINANCE:ETH-USDT-PERP", "binance", "ETH"),
      makeInstrument("OKX:SOL-USDT-PERP", "okx", "SOL"),
    ];
    const { df, state } = createStubDataFoundation(insts);
    const core = new DeterministicCore({
      dataFoundation: df,
      dbPath: path.join(dir, "core_state.sqlite"),
      includeClassicIndicators: false,
      now: () => 1_700_000_000_000,
    });
    await core.initialize();
    cleanups.push(() => core.close());

    await core.upsertWatchlist(makeWatchlist("wl-1", ["BINANCE:BTC-USDT-PERP"]));
    await core.upsertWatchlistAlertRule(
      makeRule({
        watchlistAlertId: "walert-wl",
        target: { kind: "watchlist", watchlistId: "wl-1" },
        timeframe: "15m",
      }),
    );

    expect(core.getManagedStreamKeys()).toEqual(["BINANCE:BTC-USDT-PERP:1m"]);
    expect(core.getBarConsolidator().getTargetTimeframes("BINANCE:BTC-USDT-PERP")).toEqual(["15m"]);

    // Add ETH to watchlist -> auto-mounted
    await core.upsertWatchlist(
      makeWatchlist("wl-1", ["BINANCE:BTC-USDT-PERP", "BINANCE:ETH-USDT-PERP"]),
    );
    expect(core.getManagedStreamKeys()).toEqual([
      "BINANCE:BTC-USDT-PERP:1m",
      "BINANCE:ETH-USDT-PERP:1m",
    ]);

    // Remove BTC from watchlist -> auto-unmounted
    await core.upsertWatchlist(makeWatchlist("wl-1", ["BINANCE:ETH-USDT-PERP"]));
    expect(core.getManagedStreamKeys()).toEqual(["BINANCE:ETH-USDT-PERP:1m"]);

    // Dynamic Candidate Pool rule auto-mounts SOL when scanner refreshes
    await core.upsertWatchlistAlertRule(
      makeRule({
        watchlistAlertId: "walert-pool",
        target: { kind: "dynamic_candidate_pool" },
        timeframe: "1d",
      }),
    );
    state.tickers = [
      {
        instrumentId: "OKX:SOL-USDT-PERP",
        venue: "okx",
        symbol: "SOL/USDT:USDT",
        contractType: "perpetual",
        lastPrice: assertDecimalStr("200"),
        priceChangePct24h: assertDecimalStr("12"),
        quoteVolume24h: assertDecimalStr("50000000"),
        tsEvent: 1_700_000_000_000,
        tsAvailable: 1_700_000_000_000,
      },
    ];
    core.refreshMarketScannerNow();
    await new Promise((r) => setTimeout(r, 20));
    expect(core.getManagedStreamKeys()).toEqual([
      "BINANCE:ETH-USDT-PERP:1m",
      "OKX:SOL-USDT-PERP:1d",
    ]);

    // Remove SOL from tickers -> scanner drops it -> auto-unmounted
    state.tickers = [];
    core.refreshMarketScannerNow();
    await new Promise((r) => setTimeout(r, 20));
    expect(core.getManagedStreamKeys()).toEqual(["BINANCE:ETH-USDT-PERP:1m"]);

    // Zero promotion to Archived Dataset and zero warmup calls for price_cross_above
    expect(state.promoteCalls).toEqual([]);
    expect(state.warmupCalls).toEqual([]);
  });

  it("triggers 15m WatchlistAlert via local 1m->15m bar consolidation without direct 15m subscription", async () => {
    const dir = makeTempDir();
    const insts = [makeInstrument("BINANCE:BTC-USDT-PERP", "binance", "BTC")];
    const { df, state } = createStubDataFoundation(insts);
    const core = new DeterministicCore({
      dataFoundation: df,
      dbPath: path.join(dir, "core_state.sqlite"),
      includeClassicIndicators: false,
      now: () => 1_700_000_900_000,
    });
    await core.initialize();
    cleanups.push(() => core.close());

    const batches: WatchlistAlertBatchEvent[] = [];
    core.eventStream.subscribe((e: CoreEvent) => {
      if (e.type === "watchlist_alert.triggered") batches.push(e.batch);
    });

    await core.upsertWatchlist(makeWatchlist("wl-1", ["BINANCE:BTC-USDT-PERP"]));
    await core.upsertWatchlistAlertRule(
      makeRule({
        timeframe: "15m",
        batchWindowMs: 0,
        condition: { kind: "price_cross_above", threshold: assertDecimalStr("105") },
      }),
    );

    expect(core.getManagedStreamKeys()).toEqual(["BINANCE:BTC-USDT-PERP:1m"]);

    const base = 1_700_000_100_000;
    const aligned = base - (base % 900_000);
    for (let i = 0; i < 15; i += 1) {
      const ts = aligned + i * 60_000;
      const close = i === 14 ? "106" : "100";
      const high = i === 14 ? "107" : "101";
      await core.processMarketTick(
        makeTick("BINANCE:BTC-USDT-PERP", "1m", ts, "100", high, "99", close, true, 60_000),
      );
    }

    expect(batches).toHaveLength(1);
    expect(batches[0]!.timeframe).toBe("15m");
    expect(batches[0]!.hits).toHaveLength(1);
    expect(batches[0]!.hits[0]!.instrumentId).toBe("BINANCE:BTC-USDT-PERP");
    expect(state.promoteCalls).toEqual([]);
  });

  it("triggers lazy bounded warmup (250 bars) ONLY for indicator_condition/plugin_signal rules", async () => {
    const dir = makeTempDir();
    const insts = [
      makeInstrument("BINANCE:BTC-USDT-PERP", "binance", "BTC"),
      makeInstrument("BINANCE:ETH-USDT-PERP", "binance", "ETH"),
    ];
    const { df, state } = createStubDataFoundation(insts);
    const core = new DeterministicCore({
      dataFoundation: df,
      dbPath: path.join(dir, "core_state.sqlite"),
      includeClassicIndicators: true,
      now: () => 1_700_000_000_000,
    });
    await core.initialize();
    cleanups.push(() => core.close());

    await core.upsertWatchlist(makeWatchlist("wl-price", ["BINANCE:BTC-USDT-PERP"]));
    await core.upsertWatchlist(makeWatchlist("wl-ind", ["BINANCE:ETH-USDT-PERP"]));

    await core.upsertWatchlistAlertRule(
      makeRule({
        watchlistAlertId: "walert-price",
        target: { kind: "watchlist", watchlistId: "wl-price" },
        condition: { kind: "price_cross_above", threshold: assertDecimalStr("999") },
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(state.warmupCalls).toEqual([]);

    await core.upsertWatchlistAlertRule(
      makeRule({
        watchlistAlertId: "walert-ind",
        target: { kind: "watchlist", watchlistId: "wl-ind" },
        timeframe: "15m",
        condition: {
          kind: "indicator_condition",
          evaluationMode: "on_bar_close",
          lhs: { kind: "price", field: "close" },
          op: "cross_above",
          rhs: { kind: "constant", value: assertDecimalStr("100") },
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(state.warmupCalls).toEqual([
      { instrumentId: "BINANCE:ETH-USDT-PERP", timeframe: "15m", limitBars: 250 },
    ]);
    expect(state.promoteCalls).toEqual([]);
  });

  it("applies per-instrument cooldown, 10s cross-instrument batching, and 3m rate-limit suppression", async () => {
    vi.useFakeTimers();
    const dir = makeTempDir();
    const insts = [
      makeInstrument("BINANCE:BTC-USDT-PERP", "binance", "BTC"),
      makeInstrument("BINANCE:ETH-USDT-PERP", "binance", "ETH"),
      makeInstrument("OKX:SOL-USDT-PERP", "okx", "SOL"),
    ];
    const { df, state } = createStubDataFoundation(insts);
    let nowTs = 1_700_000_000_000;
    const core = new DeterministicCore({
      dataFoundation: df,
      dbPath: path.join(dir, "core_state.sqlite"),
      includeClassicIndicators: false,
      now: () => nowTs,
    });
    await core.initialize();
    cleanups.push(() => core.close());

    const batches: WatchlistAlertBatchEvent[] = [];
    core.eventStream.subscribe((e: CoreEvent) => {
      if (e.type === "watchlist_alert.triggered") batches.push(e.batch);
    });

    await core.upsertWatchlist(
      makeWatchlist("wl-1", [
        "BINANCE:BTC-USDT-PERP",
        "BINANCE:ETH-USDT-PERP",
        "OKX:SOL-USDT-PERP",
      ]),
    );
    await core.upsertWatchlistAlertRule(
      makeRule({
        perInstrumentCooldownMs: 900_000,
        batchWindowMs: 10_000,
        rateLimitWindowMs: 180_000,
        maxTriggersPerWindow: 2,
      }),
    );

    // Seed prevClose below threshold
    const t0 = nowTs - 60_000;
    await core.processMarketTick(makeTick("BINANCE:BTC-USDT-PERP", "1m", t0, "99", "99", "98", "99"));
    await core.processMarketTick(makeTick("BINANCE:ETH-USDT-PERP", "1m", t0, "99", "99", "98", "99"));
    await core.processMarketTick(makeTick("OKX:SOL-USDT-PERP", "1m", t0, "99", "99", "98", "99"));

    // Cross above on BTC, ETH (hits 1 & 2) and SOL (exceeds maxTriggersPerWindow=2 -> suppressed)
    const t1 = nowTs;
    await core.processMarketTick(makeTick("BINANCE:BTC-USDT-PERP", "1m", t1, "99", "102", "99", "101"));
    await core.processMarketTick(makeTick("BINANCE:ETH-USDT-PERP", "1m", t1 + 2_000, "99", "104", "99", "103"));
    await core.processMarketTick(makeTick("OKX:SOL-USDT-PERP", "1m", t1 + 3_000, "99", "105", "99", "104"));

    // Still inside 10s batch window -> not emitted yet
    expect(batches).toHaveLength(0);

    // Advance past 10s batch window -> single aggregated batch with 2 distinct snapshotIds & suppressedCount=1
    nowTs += 10_000;
    vi.advanceTimersByTime(10_000);

    // Genuine BTC pullback below 100 then fresh cross inside 15m cooldown -> ignored (not suppressed, no extra snapshot)
    nowTs += 50_000;
    await core.processMarketTick(makeTick("BINANCE:BTC-USDT-PERP", "1m", t1 + 60_000, "101", "101", "97", "98"));
    nowTs += 60_000;
    await core.processMarketTick(makeTick("BINANCE:BTC-USDT-PERP", "1m", t1 + 120_000, "98", "103", "98", "102"));

    expect(batches).toHaveLength(1);
    expect(batches[0]!.hits).toHaveLength(2);
    expect(batches[0]!.hits.map((h) => h.instrumentId)).toEqual([
      "BINANCE:BTC-USDT-PERP",
      "BINANCE:ETH-USDT-PERP",
    ]);
    expect(new Set(batches[0]!.hits.map((h) => h.snapshotId)).size).toBe(2);
    expect(batches[0]!.suppressedCount).toBe(1);
    expect(batches[0]!.summaryMessage).toContain("1 suppressed");
    expect(core.getWatchlistAlertSuppressedCount("walert-1")).toBe(1);
    // Rate limit is settled at commitHit after dedup + post-freeze revalidation (3 matched snapshots evaluated, 1 suppressed).
    expect(state.snapshotCalls).toHaveLength(3);
    expect(state.promoteCalls).toEqual([]);

    // Positive control: once 15m cooldown expires, a fresh BTC cross triggers batch 2
    nowTs = t1 + 960_000;
    await core.processMarketTick(makeTick("BINANCE:BTC-USDT-PERP", "1m", t1 + 960_000, "101", "101", "97", "98"));
    nowTs = t1 + 1_020_000;
    await core.processMarketTick(makeTick("BINANCE:BTC-USDT-PERP", "1m", t1 + 1_020_000, "98", "103", "98", "102"));
    nowTs += 10_000;
    vi.advanceTimersByTime(10_000);
    expect(batches).toHaveLength(2);
    expect(batches[1]!.hits.map((h) => h.instrumentId)).toEqual(["BINANCE:BTC-USDT-PERP"]);
  });

  it("auto-registers unregistered dynamic candidate perpetuals and persists synthesized closed bars", async () => {
    const dir = makeTempDir();
    const insts = [makeInstrument("BINANCE:BTC-USDT-PERP", "binance", "BTC")];
    const { df, state } = createStubDataFoundation(insts);
    const registered: Instrument[] = [];
    const synthesizedBars: BarRecord[] = [];
    (df as { discoverVenueInstruments?: DataFoundationPort["discoverVenueInstruments"] }).discoverVenueInstruments =
      async (venue) =>
        venue === "okx"
          ? [makeInstrument("OKX:DOGE-USDT-PERP", "okx", "DOGE")]
          : [];
    (df as { registerInstrument?: (inst: Instrument) => Instrument }).registerInstrument = (
      inst: Instrument,
    ) => {
      registered.push(inst);
      insts.push(inst);
      return inst;
    };
    (df as { ingestSynthesizedClosedBar?: (bar: BarRecord) => void }).ingestSynthesizedClosedBar = (
      bar: BarRecord,
    ) => {
      synthesizedBars.push(bar);
    };

    const core = new DeterministicCore({
      dataFoundation: df,
      dbPath: path.join(dir, "core_state.sqlite"),
      includeClassicIndicators: false,
      now: () => 1_700_000_900_000,
    });
    await core.initialize();
    cleanups.push(() => core.close());

    await core.upsertWatchlistAlertRule(
      makeRule({
        watchlistAlertId: "walert-unreg-pool",
        target: { kind: "dynamic_candidate_pool" },
        timeframe: "15m",
        batchWindowMs: 0,
        condition: { kind: "price_cross_above", threshold: assertDecimalStr("105") },
      }),
    );

    state.tickers = [
      {
        instrumentId: "OKX:DOGE-USDT-PERP",
        venue: "okx",
        symbol: "DOGE/USDT:USDT",
        contractType: "perpetual",
        lastPrice: assertDecimalStr("0.42"),
        priceChangePct24h: assertDecimalStr("14"),
        quoteVolume24h: assertDecimalStr("80000000"),
        tsEvent: 1_700_000_900_000,
        tsAvailable: 1_700_000_900_000,
      },
    ];
    core.refreshMarketScannerNow();
    await new Promise((r) => setTimeout(r, 30));

    expect(registered.some((i) => i.instrumentId === "OKX:DOGE-USDT-PERP")).toBe(true);
    expect(core.getManagedStreamKeys()).toContain("OKX:DOGE-USDT-PERP:1m");
    expect(state.promoteCalls).toEqual([]);

    const base = 1_700_000_100_000;
    const aligned = base - (base % 900_000);
    for (let i = 0; i < 15; i += 1) {
      await core.processMarketTick(
        makeTick(
          "OKX:DOGE-USDT-PERP",
          "1m",
          aligned + i * 60_000,
          "100",
          i === 14 ? "107" : "101",
          "99",
          i === 14 ? "106" : "100",
          true,
          60_000,
        ),
      );
    }
    expect(synthesizedBars).toHaveLength(1);
    expect(synthesizedBars[0]!.timeframe).toBe("15m");
    expect(synthesizedBars[0]!.instrumentId).toBe("OKX:DOGE-USDT-PERP");
    expect(state.promoteCalls).toEqual([]);
  });

  it("deduplicates same-symbol hits within batch window and splits across windows even with cooldown=0", () => {
    vi.useFakeTimers();
    try {
      let nowTs = 1_700_000_000_000;
      const emitted: WatchlistAlertBatchEvent[] = [];
      const agg = new WatchlistAlertAggregator({
        now: () => nowTs,
        onFlushBatch: (b) => emitted.push(b),
      });
      const rule = makeRule({
        watchlistAlertId: "walert-dedup-0",
        perInstrumentCooldownMs: 0,
        batchWindowMs: 10_000,
      });
      const makeHit = (id: string, inst: string, ts: number) => ({
        triggerId: id,
        instrumentId: inst,
        snapshotId: `snap-${id}`,
        triggerPrice: assertDecimalStr("101"),
        tsTriggered: ts,
        message: "Price crossed above 100",
      });

      agg.enqueueHit(rule, makeHit("t1", "BINANCE:BTC-USDT-PERP", nowTs));
      agg.enqueueHit(rule, makeHit("t2", "BINANCE:BTC-USDT-PERP", nowTs + 200));
      // Out-of-window hit flushes first batch (deduplicated to 1 BTC hit) and opens batch 2
      agg.enqueueHit(rule, makeHit("t3", "BINANCE:BTC-USDT-PERP", nowTs + 12_000));
      expect(emitted).toHaveLength(1);
      expect(emitted[0]!.hits).toHaveLength(1);
      expect(emitted[0]!.hits[0]!.snapshotId).toBe("snap-t2");

      vi.advanceTimersByTime(10_000);
      expect(emitted).toHaveLength(2);
      expect(emitted[1]!.hits).toHaveLength(1);
      expect(emitted[1]!.hits[0]!.snapshotId).toBe("snap-t3");
    } finally {
      vi.useRealTimers();
    }
  });

  it("prevents stale syncWatchlistAlertSubscriptions races and blocks enqueueHit after deactivation during freeze", async () => {
    const dir = makeTempDir();
    const insts = [makeInstrument("BINANCE:BTC-USDT-PERP", "binance", "BTC")];
    const { df, state } = createStubDataFoundation(insts);
    const derivedSubs: string[] = [];
    (df as { subscribeDerivatives?: DataFoundationPort["subscribeDerivatives"] }).subscribeDerivatives =
      async function* (instrumentId) {
        derivedSubs.push(instrumentId);
        await new Promise<void>(() => {});
      };
    let resolveDiscovery!: () => void;
    (df as { discoverVenueInstruments?: DataFoundationPort["discoverVenueInstruments"] }).discoverVenueInstruments =
      async () => {
        await new Promise<void>((r) => {
          resolveDiscovery = r;
        });
        return [makeInstrument("OKX:AVAX-USDT-PERP", "okx", "AVAX")];
      };
    (df as { registerInstrument?: (inst: Instrument) => Instrument }).registerInstrument = (inst) => {
      insts.push(inst);
      return inst;
    };

    let releaseFreeze!: () => void;
    const origFreeze = df.freezeEvidenceSnapshot.bind(df);
    let freezeStartedResolve!: () => void;
    const freezeStarted = new Promise<void>((r) => {
      freezeStartedResolve = r;
    });
    const freezeCalls: Array<{ localOnly?: boolean; includeDerivatives?: boolean; limitBars?: number }> = [];
    df.freezeEvidenceSnapshot = async (opts, reason, fOpts) => {
      freezeCalls.push({
        localOnly: opts.localOnly,
        includeDerivatives: opts.includeDerivatives,
        limitBars: opts.limitBars,
      });
      freezeStartedResolve();
      await new Promise<void>((r) => {
        releaseFreeze = r;
      });
      return origFreeze(opts, reason, fOpts);
    };

    const core = new DeterministicCore({
      dataFoundation: df,
      dbPath: path.join(dir, "core_state.sqlite"),
      includeClassicIndicators: false,
      now: () => 1_700_000_000_000,
    });
    await core.initialize();
    cleanups.push(() => core.close());

    const batches: WatchlistAlertBatchEvent[] = [];
    core.eventStream.subscribe((e) => {
      if (e.type === "watchlist_alert.triggered") batches.push(e.batch);
    });

    // Pure-price watchlist alert opens ZERO derivative streams
    await core.upsertWatchlist(makeWatchlist("wl-p", ["BINANCE:BTC-USDT-PERP"]));
    await core.upsertWatchlistAlertRule(
      makeRule({
        watchlistAlertId: "walert-pure-price",
        target: { kind: "watchlist", watchlistId: "wl-p" },
        batchWindowMs: 0,
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(derivedSubs).toEqual([]);

    // Deactivate rule while freezeEvidenceSnapshot is in flight -> must NOT enqueueHit
    await core.processMarketTick(
      makeTick("BINANCE:BTC-USDT-PERP", "1m", 1_699_999_940_000, "99", "99", "98", "99"),
    );
    const tickPromise = core.processMarketTick(
      makeTick("BINANCE:BTC-USDT-PERP", "1m", 1_700_000_000_000, "99", "105", "99", "104"),
    );
    await freezeStarted;
    await core.setWatchlistAlertRuleStatus("walert-pure-price", "deactivated");
    releaseFreeze();
    await tickPromise;
    expect(batches).toHaveLength(0);
    expect(freezeCalls[0]).toMatchObject({ localOnly: true, includeDerivatives: false });
    expect((freezeCalls[0]!.limitBars ?? 999) <= 300).toBe(true);

    // Stale sync race: start slow sync for dynamic pool rule, deactivate before discovery resolves
    state.tickers = [
      {
        instrumentId: "OKX:AVAX-USDT-PERP",
        venue: "okx",
        symbol: "AVAX/USDT:USDT",
        contractType: "perpetual",
        lastPrice: assertDecimalStr("40"),
        priceChangePct24h: assertDecimalStr("10"),
        quoteVolume24h: assertDecimalStr("90000000"),
        tsEvent: 1_700_000_000_000,
        tsAvailable: 1_700_000_000_000,
      },
    ];
    core.refreshMarketScannerNow();
    const upsertPool = core.upsertWatchlistAlertRule(
      makeRule({
        watchlistAlertId: "walert-race",
        target: { kind: "dynamic_candidate_pool" },
        timeframe: "1m",
      }),
    );
    await new Promise((r) => setTimeout(r, 15));
    await core.setWatchlistAlertRuleStatus("walert-race", "deactivated");
    resolveDiscovery?.();
    await upsertPool;
    expect(core.getManagedStreamKeys()).not.toContain("OKX:AVAX-USDT-PERP:1m");
  });

  it("blocks late out-of-order closed bars from false-triggering live alerts, waits for in-flight window reservations, dedups A/A/B without burning quota, and isolates rule versions", async () => {
    const dir = makeTempDir();
    const insts = [
      makeInstrument("BINANCE:BTC-USDT-PERP", "binance", "BTC"),
      makeInstrument("BINANCE:ETH-USDT-PERP", "binance", "ETH"),
    ];
    const { df, state } = createStubDataFoundation(insts);
    let nowTs = 1_700_000_000_000;
    const freezeResolvers: Array<() => void> = [];
    const origFreeze = df.freezeEvidenceSnapshot.bind(df);
    let delayFreeze = false;
    df.freezeEvidenceSnapshot = async (opts, reason, fOpts) => {
      if (delayFreeze) {
        await new Promise<void>((r) => {
          freezeResolvers.push(r);
        });
      }
      return origFreeze(opts, reason, fOpts);
    };

    const core = new DeterministicCore({
      dataFoundation: df,
      dbPath: path.join(dir, "core_state.sqlite"),
      includeClassicIndicators: false,
      now: () => nowTs,
    });
    await core.initialize();
    cleanups.push(() => core.close());

    const batches: WatchlistAlertBatchEvent[] = [];
    core.eventStream.subscribe((e) => {
      if (e.type === "watchlist_alert.triggered") batches.push(e.batch);
    });

    await core.upsertWatchlist(
      makeWatchlist("wl-s1s5", ["BINANCE:BTC-USDT-PERP", "BINANCE:ETH-USDT-PERP"]),
    );
    await core.upsertWatchlistAlertRule(
      makeRule({
        watchlistAlertId: "walert-s1",
        target: { kind: "watchlist", watchlistId: "wl-s1s5" },
        timeframe: "5m",
        batchWindowMs: 0,
        perInstrumentCooldownMs: 0,
        maxTriggersPerWindow: 2,
        condition: { kind: "price_cross_above", threshold: assertDecimalStr("100") },
      }),
    );

    // S1: newer live close is 99, late old 5m bar at 105 must NOT false-trigger or overwrite prevClose
    await core.processMarketTick(
      makeTick("BINANCE:BTC-USDT-PERP", "5m", nowTs, "98", "99.5", "97", "99"),
    );
    await core.processMarketTick(
      makeTick("BINANCE:BTC-USDT-PERP", "5m", nowTs - 600_000, "104", "106", "103", "105"),
    );
    expect(batches).toHaveLength(0);

    // S5 A/A/B with cooldown=0, maxTriggersPerWindow=2: dedup A so BOTH A and B emit (suppressed=0)
    await core.setWatchlistAlertRuleStatus("walert-s1", "deactivated");
    const ruleAab = await core.upsertWatchlistAlertRule(
      makeRule({
        watchlistAlertId: "walert-aab",
        target: { kind: "watchlist", watchlistId: "wl-s1s5" },
        timeframe: "1m",
        batchWindowMs: 120,
        perInstrumentCooldownMs: 0,
        maxTriggersPerWindow: 2,
        updatedTs: nowTs,
        condition: { kind: "price_cross_above", threshold: assertDecimalStr("100") },
      }),
    );
    const snapsBefore = state.snapshotCalls.length;
    await core.processMarketTick(
      makeTick("BINANCE:BTC-USDT-PERP", "1m", nowTs - 180_000, "99", "99", "98", "99"),
    );
    await core.processMarketTick(
      makeTick("BINANCE:ETH-USDT-PERP", "1m", nowTs - 60_000, "99", "99", "98", "99"),
    );
    await core.processMarketTick(
      makeTick("BINANCE:BTC-USDT-PERP", "1m", nowTs - 120_000, "99", "102", "99", "101", true, 180_000),
    );
    // Pull back below 100 so second BTC tick is a genuine fresh cross-above within the same 120ms tsAvailable window
    await core.processMarketTick(
      makeTick("BINANCE:BTC-USDT-PERP", "1m", nowTs - 60_000, "98", "99", "97", "98", true, 120_010),
    );
    await core.processMarketTick(
      makeTick("BINANCE:BTC-USDT-PERP", "1m", nowTs, "98", "103", "98", "102", true, 60_020),
    );
    await core.processMarketTick(
      makeTick("BINANCE:ETH-USDT-PERP", "1m", nowTs, "99", "104", "99", "103", true, 60_040),
    );
    await new Promise((r) => setTimeout(r, 170));
    expect(state.snapshotCalls.length - snapsBefore).toBe(3);
    const aabBatch = batches.find((b) => b.watchlistAlertId === "walert-aab");
    expect(aabBatch?.hits).toHaveLength(2);
    expect(aabBatch?.suppressedCount).toBe(0);

    // C1: pull back below 100 first, assert hit actually enters freeze, then edit with SAME updatedTs
    batches.length = 0;
    await core.processMarketTick(
      makeTick("BINANCE:BTC-USDT-PERP", "1m", nowTs + 180_000, "98", "99", "97", "98", true, 180_000),
    );
    delayFreeze = true;
    const staleHitPromise = core.processMarketTick(
      makeTick("BINANCE:BTC-USDT-PERP", "1m", nowTs + 240_000, "98", "105", "98", "104", true, 240_000),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(freezeResolvers).toHaveLength(1);
    const updatedSameTs = await core.upsertWatchlistAlertRule(
      makeRule({
        watchlistAlertId: "walert-aab",
        target: { kind: "watchlist", watchlistId: "wl-s1s5" },
        timeframe: "1m",
        batchWindowMs: 120,
        perInstrumentCooldownMs: 0,
        maxTriggersPerWindow: 2,
        updatedTs: ruleAab.updatedTs,
        condition: { kind: "price_cross_above", threshold: assertDecimalStr("500") },
      }),
    );
    expect(updatedSameTs.updatedTs).toBeGreaterThan(ruleAab.updatedTs);
    while (freezeResolvers.length > 0) freezeResolvers.shift()!();
    await staleHitPromise;
    await new Promise((r) => setTimeout(r, 150));
    expect(batches).toHaveLength(0);
  });

  it("holds window open for queued ticks during slow first snapshot, revokes empty cancelled window, and persists full-window suppressed carry across restart", async () => {
    // 1. Slow first snapshot (78ms) blocking serial queue while tick B arrives at +21ms inside 50ms window -> 1 batch [A, B]
    const dir1 = makeTempDir();
    const insts = [
      makeInstrument("BINANCE:BTC-USDT-PERP", "binance", "BTC"),
      makeInstrument("BINANCE:ETH-USDT-PERP", "binance", "ETH"),
    ];
    const { df } = createStubDataFoundation(insts);
    let nowTs = 1_700_000_000_000;
    const origFreeze = df.freezeEvidenceSnapshot.bind(df);
    let slowOnce = true;
    df.freezeEvidenceSnapshot = async (opts, reason, fOpts) => {
      if (slowOnce) {
        slowOnce = false;
        await new Promise((r) => setTimeout(r, 78));
      }
      return origFreeze(opts, reason, fOpts);
    };
    const core1 = new DeterministicCore({
      dataFoundation: df,
      dbPath: path.join(dir1, "core_state.sqlite"),
      includeClassicIndicators: false,
      now: () => nowTs,
    });
    await core1.initialize();
    cleanups.push(() => core1.close());
    const qBatches: WatchlistAlertBatchEvent[] = [];
    core1.eventStream.subscribe((e) => {
      if (e.type === "watchlist_alert.triggered") qBatches.push(e.batch);
    });
    await core1.upsertWatchlist(
      makeWatchlist("wl-q", ["BINANCE:BTC-USDT-PERP", "BINANCE:ETH-USDT-PERP"]),
    );
    await core1.upsertWatchlistAlertRule(
      makeRule({
        watchlistAlertId: "walert-q",
        target: { kind: "watchlist", watchlistId: "wl-q" },
        timeframe: "1m",
        batchWindowMs: 50,
        perInstrumentCooldownMs: 0,
        maxTriggersPerWindow: 5,
        condition: { kind: "price_cross_above", threshold: assertDecimalStr("100") },
      }),
    );
    await core1.processMarketTick(
      makeTick("BINANCE:BTC-USDT-PERP", "1m", nowTs - 60_000, "98", "99", "97", "98", true, 0),
    );
    await core1.processMarketTick(
      makeTick("BINANCE:ETH-USDT-PERP", "1m", nowTs - 60_000, "98", "99", "97", "98", true, 0),
    );
    const pA = core1.processMarketTick(
      makeTick("BINANCE:BTC-USDT-PERP", "1m", nowTs, "98", "105", "98", "104", true, 60_000),
    );
    await new Promise((r) => setTimeout(r, 21));
    const pB = core1.processMarketTick(
      makeTick("BINANCE:ETH-USDT-PERP", "1m", nowTs, "98", "105", "98", "104", true, 60_021),
    );
    await Promise.all([pA, pB]);
    await new Promise((r) => setTimeout(r, 80));
    expect(qBatches).toHaveLength(1);
    expect(qBatches[0]!.hits.map((h) => h.instrumentId).sort()).toEqual([
      "BINANCE:BTC-USDT-PERP",
      "BINANCE:ETH-USDT-PERP",
    ]);

    // 2. Empty cancelled first reservation revokes window so +9s and +11s merge into 1 batch
    vi.useFakeTimers();
    try {
      let fakeNow = 1_700_000_000_000;
      const emitted: WatchlistAlertBatchEvent[] = [];
      const agg = new WatchlistAlertAggregator({
        now: () => fakeNow,
        onFlushBatch: (b) => emitted.push(b),
      });
      const rRule = makeRule({
        watchlistAlertId: "walert-revoke",
        batchWindowMs: 10_000,
        perInstrumentCooldownMs: 0,
        maxTriggersPerWindow: 5,
      });
      const r0 = agg.reserveHit(rRule, "BINANCE:BTC-USDT-PERP", fakeNow)!;
      agg.cancelReservation(r0);
      fakeNow += 9_000;
      vi.advanceTimersByTime(9_000);
      const r1 = agg.reserveHit(rRule, "BINANCE:BTC-USDT-PERP", fakeNow)!;
      agg.commitHit(r1, rRule, {
        triggerId: "tr-1",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        snapshotId: "sn-1",
        triggerPrice: assertDecimalStr("101"),
        tsTriggered: fakeNow,
        message: "hit",
      });
      fakeNow += 2_000;
      vi.advanceTimersByTime(2_000);
      const r2 = agg.reserveHit(rRule, "BINANCE:ETH-USDT-PERP", fakeNow)!;
      agg.commitHit(r2, rRule, {
        triggerId: "tr-2",
        instrumentId: "BINANCE:ETH-USDT-PERP",
        snapshotId: "sn-2",
        triggerPrice: assertDecimalStr("102"),
        tsTriggered: fakeNow,
        message: "hit",
      });
      fakeNow += 10_000;
      vi.advanceTimersByTime(10_000);
      expect(emitted).toHaveLength(1);
      expect(emitted[0]!.hits).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }

    // 3. Full-window rate-limit suppression carries over and persists across Core restart
    const dirCarry = makeTempDir();
    const dbCarry = path.join(dirCarry, "core_carry.sqlite");
    const carryEnv = createStubDataFoundation(insts);
    let carryNow = 1_700_000_000_000;
    const c1 = new DeterministicCore({
      dataFoundation: carryEnv.df,
      dbPath: dbCarry,
      includeClassicIndicators: false,
      now: () => carryNow,
    });
    await c1.initialize();
    await c1.upsertWatchlist(
      makeWatchlist("wl-carry", ["BINANCE:BTC-USDT-PERP", "BINANCE:ETH-USDT-PERP"]),
    );
    await c1.upsertWatchlistAlertRule(
      makeRule({
        watchlistAlertId: "walert-carry",
        target: { kind: "watchlist", watchlistId: "wl-carry" },
        timeframe: "1m",
        batchWindowMs: 0,
        perInstrumentCooldownMs: 0,
        maxTriggersPerWindow: 1,
        rateLimitWindowMs: 180_000,
        condition: { kind: "price_cross_above", threshold: assertDecimalStr("100") },
      }),
    );
    const c1Batches: WatchlistAlertBatchEvent[] = [];
    c1.eventStream.subscribe((e) => {
      if (e.type === "watchlist_alert.triggered") c1Batches.push(e.batch);
    });
    await c1.processMarketTick(
      makeTick("BINANCE:BTC-USDT-PERP", "1m", carryNow - 60_000, "98", "99", "97", "98", true, 0),
    );
    await c1.processMarketTick(
      makeTick("BINANCE:ETH-USDT-PERP", "1m", carryNow - 60_000, "98", "99", "97", "98", true, 0),
    );
    await c1.processMarketTick(
      makeTick("BINANCE:BTC-USDT-PERP", "1m", carryNow, "98", "105", "98", "104", true, 60_000),
    );
    // Second hit inside rate-limit window -> full-window suppressed (hits=0, carry=1 persisted)
    await c1.processMarketTick(
      makeTick("BINANCE:ETH-USDT-PERP", "1m", carryNow, "98", "105", "98", "104", true, 60_010),
    );
    expect(c1Batches).toHaveLength(1);
    expect(c1Batches[0]!.suppressedCount).toBe(0);
    c1.close();

    // Restart Core and advance past rateLimitWindowMs -> next valid batch reports suppressedCount=1
    carryNow += 240_000;
    const c2 = new DeterministicCore({
      dataFoundation: carryEnv.df,
      dbPath: dbCarry,
      includeClassicIndicators: false,
      now: () => carryNow,
    });
    await c2.initialize();
    cleanups.push(() => c2.close());
    const c2Batches: WatchlistAlertBatchEvent[] = [];
    c2.eventStream.subscribe((e) => {
      if (e.type === "watchlist_alert.triggered") c2Batches.push(e.batch);
    });
    await c2.processMarketTick(
      makeTick("BINANCE:BTC-USDT-PERP", "1m", carryNow - 60_000, "98", "99", "97", "98", true, 60_000),
    );
    await c2.processMarketTick(
      makeTick("BINANCE:BTC-USDT-PERP", "1m", carryNow, "98", "105", "98", "104", true, 60_000),
    );
    expect(c2Batches).toHaveLength(1);
    expect(c2Batches[0]!.suppressedCount).toBe(1);
  });

  it("commits watchlist alert batch and remaining suppressed carry atomically in one SQLite transaction", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "tx_carry.sqlite");
    const store = new CoreStateStore({ dbPath });
    cleanups.push(() => store.close());

    store.setWatchlistAlertSuppressedCarry("wa-tx", 1, 100);
    const batch1: WatchlistAlertBatchEvent = {
      batchId: "b-tx-1",
      watchlistAlertId: "wa-tx",
      watchlistAlertName: "TX Rule",
      target: { kind: "dynamic_candidate_pool" },
      timeframe: "1m",
      source: "HUMAN",
      windowStartedTs: 100,
      windowEndedTs: 150,
      hits: [
        {
          triggerId: "t-tx-1",
          instrumentId: "BINANCE:BTC-USDT-PERP",
          snapshotId: "s-tx-1",
          triggerPrice: assertDecimalStr("101"),
          tsTriggered: 120,
          message: "hit",
        },
      ],
      suppressedCount: 1,
      summaryMessage: "hit (1 suppressed)",
    };
    store.recordWatchlistAlertBatch(batch1, { remainingSuppressedCarry: 0, updatedTs: 200 });
    expect(store.getWatchlistAlertSuppressedCarry().size).toBe(0);

    // Fail on the SECOND statement (carry DELETE) via SQLite trigger so the FIRST batch INSERT must roll back
    store.setWatchlistAlertSuppressedCarry("wa-tx", 2, 250);
    const rawDb = new DatabaseSync(dbPath);
    try {
      rawDb.exec(
        "CREATE TRIGGER fail_carry_delete BEFORE DELETE ON watchlist_alert_suppressed_carry BEGIN SELECT RAISE(ABORT, 'simulated carry failure'); END;",
      );
      const batch2: WatchlistAlertBatchEvent = { ...batch1, batchId: "b-tx-2" };
      expect(() =>
        store.recordWatchlistAlertBatch(batch2, { remainingSuppressedCarry: 0, updatedTs: 300 }),
      ).toThrow(/simulated carry failure/);
    } finally {
      rawDb.close();
    }
    expect(store.listWatchlistAlertBatches(10).map((b) => b.batchId)).toEqual(["b-tx-1"]);
    expect(store.getWatchlistAlertSuppressedCarry().get("wa-tx")).toBe(2);
  });

  it("keeps two hits 9990ms apart in a single batch when the second snapshot settles after the timer", async () => {
    vi.useFakeTimers();
    try {
      let nowTs = 1_700_000_000_000;
      const emitted: WatchlistAlertBatchEvent[] = [];
      const agg = new WatchlistAlertAggregator({
        now: () => nowTs,
        onFlushBatch: (b) => emitted.push(b),
      });
      const rule = makeRule({
        watchlistAlertId: "walert-late-snap",
        batchWindowMs: 10_000,
        perInstrumentCooldownMs: 0,
        maxTriggersPerWindow: 2,
      });
      const r1 = agg.reserveHit(rule, "BINANCE:BTC-USDT-PERP", nowTs)!;
      agg.commitHit(r1, rule, {
        triggerId: "t1",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        snapshotId: "s1",
        triggerPrice: assertDecimalStr("101"),
        tsTriggered: nowTs,
        message: "hit",
      });
      // Second hit reserves at +9990ms (inside 10s window), timer expires at +10000ms, commit arrives at +10020ms
      nowTs += 9_990;
      vi.advanceTimersByTime(9_990);
      const r2 = agg.reserveHit(rule, "BINANCE:ETH-USDT-PERP", nowTs)!;
      nowTs += 30;
      vi.advanceTimersByTime(30);
      expect(emitted).toHaveLength(0); // Held open while r2 is in flight
      agg.commitHit(r2, rule, {
        triggerId: "t2",
        instrumentId: "BINANCE:ETH-USDT-PERP",
        snapshotId: "s2",
        triggerPrice: assertDecimalStr("102"),
        tsTriggered: nowTs - 30,
        message: "hit",
      });
      expect(emitted).toHaveLength(1);
      expect(emitted[0]!.hits).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-sorts deduped hits chronologically before consuming sliding rate-limit quota", () => {
    vi.useFakeTimers();
    try {
      const t0 = 1_700_000_000_000;
      let nowTs = t0;
      const emitted: WatchlistAlertBatchEvent[] = [];
      const agg = new WatchlistAlertAggregator({
        now: () => nowTs,
        onFlushBatch: (b) => emitted.push(b),
      });
      const rule = makeRule({
        watchlistAlertId: "walert-dedup-resort",
        batchWindowMs: 10_000,
        perInstrumentCooldownMs: 0,
        rateLimitWindowMs: 180_000,
        maxTriggersPerWindow: 30,
      });
      const mkHit = (id: string, inst: string, ts: number) => ({
        triggerId: id,
        instrumentId: inst,
        snapshotId: `snap-${id}`,
        triggerPrice: assertDecimalStr("101"),
        tsTriggered: ts,
        message: "hit",
      });

      // Emit 30 distinct symbols across 0..870ms
      for (let i = 0; i < 30; i += 1) {
        const ts = t0 + i * 30;
        const r = agg.reserveHit(rule, `BINANCE:S${i}-USDT-PERP`, ts)!;
        agg.commitHit(r, rule, mkHit(`s${i}`, `BINANCE:S${i}-USDT-PERP`, ts));
      }
      nowTs = t0 + 10_000;
      vi.advanceTimersByTime(10_000);
      expect(emitted).toHaveLength(1);
      expect(emitted[0]!.hits).toHaveLength(30);

      // Next window [175s, 185s): A@175s, B@176s, A@182s -> deduped to {B@176s, A@182s}.
      // B@176s must be checked BEFORE A@182s evicts the 0..870ms quota -> B suppressed, A@182s allowed.
      nowTs = t0 + 175_000;
      const rA1 = agg.reserveHit(rule, "BINANCE:A-USDT-PERP", t0 + 175_000)!;
      const rB = agg.reserveHit(rule, "BINANCE:B-USDT-PERP", t0 + 176_000)!;
      const rA2 = agg.reserveHit(rule, "BINANCE:A-USDT-PERP", t0 + 182_000)!;
      agg.commitHit(rA1, rule, mkHit("a1", "BINANCE:A-USDT-PERP", t0 + 175_000));
      agg.commitHit(rB, rule, mkHit("b1", "BINANCE:B-USDT-PERP", t0 + 176_000));
      agg.commitHit(rA2, rule, mkHit("a2", "BINANCE:A-USDT-PERP", t0 + 182_000));
      nowTs = t0 + 185_000;
      vi.advanceTimersByTime(175_000);

      expect(emitted).toHaveLength(2);
      expect(emitted[1]!.hits.map((h) => `${h.instrumentId}@${h.tsTriggered - t0}`)).toEqual([
        "BINANCE:A-USDT-PERP@182000",
      ]);
      expect(emitted[1]!.suppressedCount).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("establishes cooldown only from quota-winning emitted hits so unsettled suppressed hits do not block later quota-recovered hits", () => {
    vi.useFakeTimers();
    try {
      const t0 = 1_700_000_000_000;
      let nowTs = t0;
      const mkHit = (id: string, inst: string, ts: number) => ({
        triggerId: id,
        instrumentId: inst,
        snapshotId: `snap-${id}`,
        triggerPrice: assertDecimalStr("101"),
        tsTriggered: ts,
        message: "hit",
      });

      // Case 1: maxTriggersPerWindow=1 -> A@150s is suppressed, so A@211s must NOT be blocked by cooldown
      const emitted1: WatchlistAlertBatchEvent[] = [];
      const agg1 = new WatchlistAlertAggregator({
        now: () => nowTs,
        onFlushBatch: (b) => emitted1.push(b),
      });
      const rule1 = makeRule({
        watchlistAlertId: "walert-cd-suppressed",
        batchWindowMs: 10_000,
        perInstrumentCooldownMs: 900_000,
        rateLimitWindowMs: 180_000,
        maxTriggersPerWindow: 1,
      });
      const rX = agg1.reserveHit(rule1, "BINANCE:X-USDT-PERP", t0)!;
      agg1.commitHit(rX, rule1, mkHit("x0", "BINANCE:X-USDT-PERP", t0));
      nowTs = t0 + 10_000;
      vi.advanceTimersByTime(10_000);
      expect(emitted1).toHaveLength(1);

      nowTs = t0 + 150_000;
      const rA1 = agg1.reserveHit(rule1, "BINANCE:A-USDT-PERP", t0 + 150_000)!;
      agg1.commitHit(rA1, rule1, mkHit("a150", "BINANCE:A-USDT-PERP", t0 + 150_000));
      expect(agg1.isInCooldown(rule1, "BINANCE:A-USDT-PERP", t0 + 211_000)).toBe(false);
      const rA2 = agg1.reserveHit(rule1, "BINANCE:A-USDT-PERP", t0 + 211_000)!;
      agg1.commitHit(rA2, rule1, mkHit("a211", "BINANCE:A-USDT-PERP", t0 + 211_000));
      nowTs = t0 + 221_000;
      vi.advanceTimersByTime(221_000);

      expect(emitted1).toHaveLength(2);
      expect(emitted1[1]!.hits.map((h) => h.tsTriggered - t0)).toEqual([211_000]);
      expect(emitted1[1]!.suppressedCount).toBe(1);

      // Case 2 (control): maxTriggersPerWindow=2 -> A@150s wins quota and sets cooldown, skipping A@211s
      nowTs = t0;
      const emitted2: WatchlistAlertBatchEvent[] = [];
      const agg2 = new WatchlistAlertAggregator({
        now: () => nowTs,
        onFlushBatch: (b) => emitted2.push(b),
      });
      const rule2 = { ...rule1, watchlistAlertId: "walert-cd-won", maxTriggersPerWindow: 2 };
      const cX = agg2.reserveHit(rule2, "BINANCE:X-USDT-PERP", t0)!;
      agg2.commitHit(cX, rule2, mkHit("cx0", "BINANCE:X-USDT-PERP", t0));
      nowTs = t0 + 10_000;
      vi.advanceTimersByTime(10_000);
      const cA1 = agg2.reserveHit(rule2, "BINANCE:A-USDT-PERP", t0 + 150_000)!;
      agg2.commitHit(cA1, rule2, mkHit("ca150", "BINANCE:A-USDT-PERP", t0 + 150_000));
      const cA2 = agg2.reserveHit(rule2, "BINANCE:A-USDT-PERP", t0 + 211_000)!;
      agg2.commitHit(cA2, rule2, mkHit("ca211", "BINANCE:A-USDT-PERP", t0 + 211_000));
      nowTs = t0 + 221_000;
      vi.advanceTimersByTime(221_000);

      expect(emitted2).toHaveLength(2);
      expect(emitted2[1]!.hits.map((h) => h.tsTriggered - t0)).toEqual([150_000]);
      expect(emitted2[1]!.suppressedCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drains older-version window before an immediate upgraded hit and short-circuits cooldown=0", () => {
    vi.useFakeTimers();
    try {
      const t0 = 1_700_000_000_000;
      const emitted: WatchlistAlertBatchEvent[] = [];
      const agg = new WatchlistAlertAggregator({
        now: () => t0,
        onFlushBatch: (b) => emitted.push(b),
      });
      const v1 = makeRule({
        watchlistAlertId: "walert-upgrade-imm",
        batchWindowMs: 10_000,
        perInstrumentCooldownMs: 0,
        updatedTs: 1_000,
      });
      const v2 = makeRule({
        watchlistAlertId: "walert-upgrade-imm",
        batchWindowMs: 0,
        perInstrumentCooldownMs: 0,
        updatedTs: 2_000,
      });
      const r1 = agg.reserveHit(v1, "BINANCE:A-USDT-PERP", t0)!;
      agg.commitHit(r1, v1, {
        triggerId: "v1-a",
        instrumentId: "BINANCE:A-USDT-PERP",
        snapshotId: "snap-v1-a",
        triggerPrice: assertDecimalStr("101"),
        tsTriggered: t0,
        message: "v1",
      });
      const r2 = agg.reserveHit(v2, "BINANCE:A-USDT-PERP", t0 + 5_000)!;
      agg.commitHit(r2, v2, {
        triggerId: "v2-a",
        instrumentId: "BINANCE:A-USDT-PERP",
        snapshotId: "snap-v2-a",
        triggerPrice: assertDecimalStr("102"),
        tsTriggered: t0 + 5_000,
        message: "v2",
      });

      expect(emitted).toHaveLength(2);
      expect(emitted.map((b) => b.hits[0]!.triggerId)).toEqual(["v1-a", "v2-a"]);
      expect(agg.isInCooldown(v2, "BINANCE:A-USDT-PERP", t0)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not split an active window with in-flight reservations on flushAll and drains it once settled", () => {
    vi.useFakeTimers();
    try {
      const t0 = 1_700_000_000_000;
      const emitted: WatchlistAlertBatchEvent[] = [];
      const agg = new WatchlistAlertAggregator({
        now: () => t0,
        onFlushBatch: (b) => emitted.push(b),
      });
      const rule = makeRule({
        watchlistAlertId: "walert-flush-inflight",
        batchWindowMs: 10_000,
        perInstrumentCooldownMs: 0,
        maxTriggersPerWindow: 5,
      });
      const rA = agg.reserveHit(rule, "BINANCE:A-USDT-PERP", t0)!;
      agg.commitHit(rA, rule, {
        triggerId: "a",
        instrumentId: "BINANCE:A-USDT-PERP",
        snapshotId: "snap-a",
        triggerPrice: assertDecimalStr("101"),
        tsTriggered: t0,
        message: "a",
      });
      const rB = agg.reserveHit(rule, "BINANCE:B-USDT-PERP", t0 + 5_000)!;

      expect(agg.flushAll()).toHaveLength(0);
      expect(emitted).toHaveLength(0);

      agg.commitHit(rB, rule, {
        triggerId: "b",
        instrumentId: "BINANCE:B-USDT-PERP",
        snapshotId: "snap-b",
        triggerPrice: assertDecimalStr("102"),
        tsTriggered: t0 + 5_000,
        message: "b",
      });
      expect(emitted).toHaveLength(1);
      expect(emitted[0]!.hits.map((h) => h.instrumentId)).toEqual([
        "BINANCE:A-USDT-PERP",
        "BINANCE:B-USDT-PERP",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("evicts cooled-down front hits before windowing so [B, C] stays grouped in backlog and settled-first paths", () => {
    vi.useFakeTimers();
    try {
      const t0 = 1_700_000_000_000;
      const mkHit = (id: string, inst: string, ts: number) => ({
        triggerId: id,
        instrumentId: inst,
        snapshotId: `snap-${id}`,
        triggerPrice: assertDecimalStr("101"),
        tsTriggered: ts,
        message: "hit",
      });

      // (a) Backlog: A@0, A@60s, B@69s, C@71s all committed while earlier queued tick holds watermark
      let nowA = t0;
      let minQueued: number | null = t0 - 1;
      const emittedA: WatchlistAlertBatchEvent[] = [];
      const aggA = new WatchlistAlertAggregator({
        now: () => nowA,
        onFlushBatch: (b) => emittedA.push(b),
        getMinPendingQueuedTickTs: () => minQueued,
      });
      const rule = makeRule({
        watchlistAlertId: "walert-cd-window-backlog",
        batchWindowMs: 10_000,
        perInstrumentCooldownMs: 900_000,
        rateLimitWindowMs: 180_000,
        maxTriggersPerWindow: 30,
      });
      const ra0 = aggA.reserveHit(rule, "BINANCE:A-USDT-PERP", t0)!;
      const ra60 = aggA.reserveHit(rule, "BINANCE:A-USDT-PERP", t0 + 60_000)!;
      const rb69 = aggA.reserveHit(rule, "BINANCE:B-USDT-PERP", t0 + 69_000)!;
      const rc71 = aggA.reserveHit(rule, "BINANCE:C-USDT-PERP", t0 + 71_000)!;
      aggA.commitHit(ra0, rule, mkHit("a0", "BINANCE:A-USDT-PERP", t0));
      aggA.commitHit(ra60, rule, mkHit("a60", "BINANCE:A-USDT-PERP", t0 + 60_000));
      aggA.commitHit(rb69, rule, mkHit("b69", "BINANCE:B-USDT-PERP", t0 + 69_000));
      aggA.commitHit(rc71, rule, mkHit("c71", "BINANCE:C-USDT-PERP", t0 + 71_000));
      expect(emittedA).toHaveLength(0);

      minQueued = null;
      aggA.onQueuedTickSettled();
      expect(emittedA).toHaveLength(1);
      expect(emittedA[0]!.hits.map((h) => h.triggerId)).toEqual(["a0"]);

      nowA = t0 + 79_000;
      vi.advanceTimersByTime(10_000);
      expect(emittedA).toHaveLength(2);
      expect(emittedA[1]!.hits.map((h) => h.triggerId)).toEqual(["b69", "c71"]);

      // (b) Settled-first control
      let nowB = t0;
      const emittedB: WatchlistAlertBatchEvent[] = [];
      const aggB = new WatchlistAlertAggregator({
        now: () => nowB,
        onFlushBatch: (b) => emittedB.push(b),
      });
      const ruleB = { ...rule, watchlistAlertId: "walert-cd-window-settled" };
      const sb0 = aggB.reserveHit(ruleB, "BINANCE:A-USDT-PERP", t0)!;
      aggB.commitHit(sb0, ruleB, mkHit("sa0", "BINANCE:A-USDT-PERP", t0));
      nowB = t0 + 10_000;
      vi.advanceTimersByTime(10_000);
      expect(emittedB).toHaveLength(1);

      expect(aggB.reserveHit(ruleB, "BINANCE:A-USDT-PERP", t0 + 60_000)).toBeNull();
      const sb69 = aggB.reserveHit(ruleB, "BINANCE:B-USDT-PERP", t0 + 69_000)!;
      const sc71 = aggB.reserveHit(ruleB, "BINANCE:C-USDT-PERP", t0 + 71_000)!;
      aggB.commitHit(sb69, ruleB, mkHit("sb69", "BINANCE:B-USDT-PERP", t0 + 69_000));
      aggB.commitHit(sc71, ruleB, mkHit("sc71", "BINANCE:C-USDT-PERP", t0 + 71_000));
      nowB = t0 + 79_000;
      vi.advanceTimersByTime(10_000);
      expect(emittedB).toHaveLength(2);
      expect(emittedB[1]!.hits.map((h) => h.triggerId)).toEqual(["sb69", "sc71"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("enforces exact non-destructive sliding-window rate limits for out-of-order immediate (0ms) hits", () => {
    const t0 = 1_700_000_000_000;
    const emitted: WatchlistAlertBatchEvent[] = [];
    const agg = new WatchlistAlertAggregator({
      now: () => t0,
      onFlushBatch: (b) => emitted.push(b),
    });
    const rule = makeRule({
      watchlistAlertId: "walert-imm-ooo-limit",
      batchWindowMs: 0,
      perInstrumentCooldownMs: 0,
      rateLimitWindowMs: 180_000,
      maxTriggersPerWindow: 2,
    });
    const emitImm = (id: string, inst: string, ts: number) => {
      const r = agg.reserveHit(rule, inst, ts)!;
      return agg.commitHit(r, rule, {
        triggerId: id,
        instrumentId: inst,
        snapshotId: `snap-${id}`,
        triggerPrice: assertDecimalStr("101"),
        tsTriggered: ts,
        message: id,
      });
    };

    emitImm("x0", "BINANCE:X-USDT-PERP", t0);
    emitImm("y1", "BINANCE:Y-USDT-PERP", t0 + 1_000);
    // Out-of-order A@182s precedes late B@176s: B must NOT slip past the 2/180s cap
    emitImm("a182", "BINANCE:A-USDT-PERP", t0 + 182_000);
    emitImm("b176", "BINANCE:B-USDT-PERP", t0 + 176_000);

    expect(emitted.map((b) => b.hits[0]!.triggerId)).toEqual(["x0", "y1", "a182"]);
    expect(agg.getSuppressedCount("walert-imm-ooo-limit")).toBe(1);

    emitImm("c400", "BINANCE:C-USDT-PERP", t0 + 400_000);
    expect(emitted).toHaveLength(4);
    expect(emitted[3]!.hits[0]!.triggerId).toBe("c400");
    expect(emitted[3]!.suppressedCount).toBe(1);
  });

  it("rejects late clock-rollback duplicates under positive cooldown while keeping cooldown=0 short-circuited", () => {
    const t0 = 1_700_000_000_000;
    const emitted: WatchlistAlertBatchEvent[] = [];
    const agg = new WatchlistAlertAggregator({
      now: () => t0,
      onFlushBatch: (b) => emitted.push(b),
    });
    const rulePos = makeRule({
      watchlistAlertId: "walert-cd-rollback",
      batchWindowMs: 0,
      perInstrumentCooldownMs: 900_000,
    });
    const r1 = agg.reserveHit(rulePos, "BINANCE:A-USDT-PERP", t0 + 100_000)!;
    agg.commitHit(r1, rulePos, {
      triggerId: "a100",
      instrumentId: "BINANCE:A-USDT-PERP",
      snapshotId: "snap-a100",
      triggerPrice: assertDecimalStr("101"),
      tsTriggered: t0 + 100_000,
      message: "a100",
    });

    expect(agg.isInCooldown(rulePos, "BINANCE:A-USDT-PERP", t0 + 98_000)).toBe(true);
    expect(agg.reserveHit(rulePos, "BINANCE:A-USDT-PERP", t0 + 98_000)).toBeNull();
    expect(emitted.map((b) => b.hits[0]!.triggerId)).toEqual(["a100"]);

    const ruleZero = { ...rulePos, perInstrumentCooldownMs: 0 };
    expect(agg.isInCooldown(ruleZero, "BINANCE:A-USDT-PERP", t0 + 98_000)).toBe(false);
  });

  it("isolates flushAll expiration per rule version so newer in-flight reservations keep their full window", () => {
    vi.useFakeTimers();
    try {
      const t0 = 1_700_000_000_000;
      let nowTs = t0;
      const emitted: WatchlistAlertBatchEvent[] = [];
      const agg = new WatchlistAlertAggregator({
        now: () => nowTs,
        onFlushBatch: (b) => emitted.push(b),
      });
      const v1 = makeRule({
        watchlistAlertId: "walert-flush-ver-iso",
        batchWindowMs: 10_000,
        perInstrumentCooldownMs: 0,
        updatedTs: 1_000,
      });
      const v2 = makeRule({
        watchlistAlertId: "walert-flush-ver-iso",
        batchWindowMs: 5_000,
        perInstrumentCooldownMs: 0,
        updatedTs: 2_000,
      });

      const rA = agg.reserveHit(v1, "BINANCE:A-USDT-PERP", t0)!;
      agg.commitHit(rA, v1, {
        triggerId: "v1-a",
        instrumentId: "BINANCE:A-USDT-PERP",
        snapshotId: "snap-v1-a",
        triggerPrice: assertDecimalStr("101"),
        tsTriggered: t0,
        message: "v1-a",
      });
      const rB = agg.reserveHit(v2, "BINANCE:B-USDT-PERP", t0 + 1_000)!;

      const flushed = agg.flushAll();
      expect(flushed).toHaveLength(1);
      expect(flushed[0]!.hits[0]!.triggerId).toBe("v1-a");

      // v2 B@1s must NOT inherit v1's forced expiry (10s) when it commits
      agg.commitHit(rB, v2, {
        triggerId: "v2-b",
        instrumentId: "BINANCE:B-USDT-PERP",
        snapshotId: "snap-v2-b",
        triggerPrice: assertDecimalStr("102"),
        tsTriggered: t0 + 1_000,
        message: "v2-b",
      });
      expect(emitted).toHaveLength(1);

      nowTs = t0 + 6_000;
      vi.advanceTimersByTime(5_000);
      expect(emitted).toHaveLength(2);
      expect(emitted[1]!.hits[0]!.triggerId).toBe("v2-b");
    } finally {
      vi.useRealTimers();
    }
  });

  it("widens rateLimitWindowMs without false suppression and hydrates pruned history from SQLite without bypass or double-counting", () => {
    const t0 = 1_700_000_000_000;
    const emitImm = (
      agg: WatchlistAlertAggregator,
      rule: WatchlistAlertRule,
      id: string,
      inst: string,
      ts: number,
    ) => {
      const r = agg.reserveHit(rule, inst, ts)!;
      return agg.commitHit(r, rule, {
        triggerId: id,
        instrumentId: inst,
        snapshotId: `snap-${id}`,
        triggerPrice: assertDecimalStr("101"),
        tsTriggered: ts,
        message: id,
      });
    };

    // 1. Standalone default retention: widening 60s -> 180s emits all 5 hits with 0 suppressed
    const standaloneEmitted: WatchlistAlertBatchEvent[] = [];
    const standaloneAgg = new WatchlistAlertAggregator({
      now: () => t0,
      onFlushBatch: (b) => standaloneEmitted.push(b),
    });
    const sV1 = makeRule({
      watchlistAlertId: "walert-widen-standalone",
      batchWindowMs: 0,
      perInstrumentCooldownMs: 0,
      rateLimitWindowMs: 60_000,
      maxTriggersPerWindow: 30,
      updatedTs: 1_000,
    });
    const sV2 = { ...sV1, rateLimitWindowMs: 180_000, updatedTs: 2_000 };
    emitImm(standaloneAgg, sV1, "x0", "BINANCE:X-USDT-PERP", t0);
    emitImm(standaloneAgg, sV1, "y121", "BINANCE:Y-USDT-PERP", t0 + 121_000);
    emitImm(standaloneAgg, sV2, "a122", "BINANCE:A-USDT-PERP", t0 + 122_000);
    emitImm(standaloneAgg, sV2, "b179", "BINANCE:B-USDT-PERP", t0 + 179_000);
    emitImm(standaloneAgg, sV2, "c180", "BINANCE:C-USDT-PERP", t0 + 180_000);
    expect(standaloneEmitted.map((b) => b.hits[0]!.triggerId)).toEqual([
      "x0",
      "y121",
      "a122",
      "b179",
      "c180",
    ]);
    expect(standaloneEmitted.every((b) => b.suppressedCount === 0)).toBe(true);

    // 2. Forced prune + SQLite hydration (cap=30): zero false suppressions after widening
    const dir = makeTempDir();
    const store = new CoreStateStore({ dbPath: path.join(dir, "widen.sqlite") });
    cleanups.push(() => store.close());
    const makeBackedAgg = (out: WatchlistAlertBatchEvent[]) =>
      new WatchlistAlertAggregator({
        now: () => t0,
        minRetainedRateLimitEntries: 1,
        onFlushBatch: (batch, remainingCarry) => {
          store.recordWatchlistAlertBatch(batch, {
            remainingSuppressedCarry: remainingCarry,
            updatedTs: t0,
          });
          out.push(batch);
        },
        loadRateLimitHistory: (id, minExcl, maxIncl) =>
          store.getWatchlistAlertTriggerTimestampsInRange(id, minExcl, maxIncl),
      });

    const em30: WatchlistAlertBatchEvent[] = [];
    const agg30 = makeBackedAgg(em30);
    const r30v1 = makeRule({
      watchlistAlertId: "walert-widen-sql-30",
      batchWindowMs: 0,
      perInstrumentCooldownMs: 0,
      rateLimitWindowMs: 60_000,
      maxTriggersPerWindow: 30,
      updatedTs: 1_000,
    });
    const r30v2 = { ...r30v1, rateLimitWindowMs: 180_000, updatedTs: 2_000 };
    emitImm(agg30, r30v1, "x0", "BINANCE:X-USDT-PERP", t0);
    emitImm(agg30, r30v1, "y121", "BINANCE:Y-USDT-PERP", t0 + 121_000);
    emitImm(agg30, r30v2, "a122", "BINANCE:A-USDT-PERP", t0 + 122_000);
    emitImm(agg30, r30v2, "b179", "BINANCE:B-USDT-PERP", t0 + 179_000);
    emitImm(agg30, r30v2, "c180", "BINANCE:C-USDT-PERP", t0 + 180_000);
    expect(em30.map((b) => b.hits[0]!.triggerId)).toEqual(["x0", "y121", "a122", "b179", "c180"]);
    expect(em30.every((b) => b.suppressedCount === 0)).toBe(true);

    // 3. Forced prune + SQLite hydration (cap=2): hydrated old timestamp enforces cap (no bypass)
    const em2: WatchlistAlertBatchEvent[] = [];
    const agg2 = makeBackedAgg(em2);
    const r2v1 = makeRule({
      watchlistAlertId: "walert-widen-sql-2",
      batchWindowMs: 0,
      perInstrumentCooldownMs: 0,
      rateLimitWindowMs: 60_000,
      maxTriggersPerWindow: 2,
      updatedTs: 1_000,
    });
    const r2v2 = { ...r2v1, rateLimitWindowMs: 180_000, updatedTs: 2_000 };
    emitImm(agg2, r2v1, "x0", "BINANCE:X-USDT-PERP", t0);
    emitImm(agg2, r2v1, "y121", "BINANCE:Y-USDT-PERP", t0 + 121_000);
    emitImm(agg2, r2v2, "a122", "BINANCE:A-USDT-PERP", t0 + 122_000);
    expect(em2.map((b) => b.hits[0]!.triggerId)).toEqual(["x0", "y121"]);
    expect(agg2.getSuppressedCount("walert-widen-sql-2")).toBe(1);
    emitImm(agg2, r2v2, "b180", "BINANCE:B-USDT-PERP", t0 + 180_000);
    expect(em2.map((b) => b.hits[0]!.triggerId)).toEqual(["x0", "y121", "b180"]);
    expect(em2[2]!.suppressedCount).toBe(1);

    // 4. Equal timestamps across prune boundary are hydrated exactly once (no double-count)
    const emEq: WatchlistAlertBatchEvent[] = [];
    const aggEq = makeBackedAgg(emEq);
    const rEqV1 = makeRule({
      watchlistAlertId: "walert-widen-eq",
      batchWindowMs: 0,
      perInstrumentCooldownMs: 0,
      rateLimitWindowMs: 60_000,
      maxTriggersPerWindow: 4,
      updatedTs: 1_000,
    });
    const rEqV2 = { ...rEqV1, rateLimitWindowMs: 180_000, updatedTs: 2_000 };
    emitImm(aggEq, rEqV1, "x0a", "BINANCE:X-USDT-PERP", t0);
    emitImm(aggEq, rEqV1, "x0b", "BINANCE:Y-USDT-PERP", t0);
    emitImm(aggEq, rEqV1, "z121", "BINANCE:Z-USDT-PERP", t0 + 121_000);
    emitImm(aggEq, rEqV2, "a122", "BINANCE:A-USDT-PERP", t0 + 122_000);
    expect(emEq.map((b) => b.hits[0]!.triggerId)).toEqual(["x0a", "x0b", "z121", "a122"]);
    expect(aggEq.getSuppressedCount("walert-widen-eq")).toBe(0);
    emitImm(aggEq, rEqV2, "b123", "BINANCE:B-USDT-PERP", t0 + 123_000);
    expect(emEq).toHaveLength(4);
    expect(aggEq.getSuppressedCount("walert-widen-eq")).toBe(1);
  });

  it("defers rate-limit pruning until after onFlushBatch persists so same-batch late hits cannot bypass the cap", () => {
    vi.useFakeTimers();
    try {
      const t0 = 1_700_000_000_000;
      let nowTs = t0;
      const dir = makeTempDir();
      const store = new CoreStateStore({ dbPath: path.join(dir, "defer-prune.sqlite") });
      cleanups.push(() => store.close());
      const emitted: WatchlistAlertBatchEvent[] = [];
      const agg = new WatchlistAlertAggregator({
        now: () => nowTs,
        minRetainedRateLimitEntries: 1,
        onFlushBatch: (batch, remainingCarry) => {
          store.recordWatchlistAlertBatch(batch, {
            remainingSuppressedCarry: remainingCarry,
            updatedTs: nowTs,
          });
          emitted.push(batch);
        },
        loadRateLimitHistory: (id, minExcl, maxIncl) =>
          store.getWatchlistAlertTriggerTimestampsInRange(id, minExcl, maxIncl),
      });
      const rule = makeRule({
        watchlistAlertId: "walert-defer-prune",
        batchWindowMs: 10_000,
        perInstrumentCooldownMs: 0,
        rateLimitWindowMs: 60_000,
        maxTriggersPerWindow: 1,
      });
      const mkHit = (id: string, inst: string, ts: number) => ({
        triggerId: id,
        instrumentId: inst,
        snapshotId: `snap-${id}`,
        triggerPrice: assertDecimalStr("101"),
        tsTriggered: ts,
        message: id,
      });

      // Emit X@121s first and persist to SQLite
      nowTs = t0 + 121_000;
      const rX = agg.reserveHit(rule, "BINANCE:X-USDT-PERP", t0 + 121_000)!;
      agg.commitHit(rX, rule, mkHit("x121", "BINANCE:X-USDT-PERP", t0 + 121_000));
      nowTs = t0 + 131_000;
      vi.advanceTimersByTime(10_000);
      expect(emitted).toHaveLength(1);
      expect(emitted[0]!.hits.map((h) => h.triggerId)).toEqual(["x121"]);

      // Same late batch [0, 10s): A@0 wins quota and MUST NOT be pruned before B@1s is checked
      const rA = agg.reserveHit(rule, "BINANCE:A-USDT-PERP", t0)!;
      const rB = agg.reserveHit(rule, "BINANCE:B-USDT-PERP", t0 + 1_000)!;
      agg.commitHit(rA, rule, mkHit("a0", "BINANCE:A-USDT-PERP", t0));
      agg.commitHit(rB, rule, mkHit("b1", "BINANCE:B-USDT-PERP", t0 + 1_000));
      vi.advanceTimersByTime(10_000);
      expect(emitted).toHaveLength(2);
      expect(emitted[1]!.hits.map((h) => h.triggerId)).toEqual(["a0"]);
      expect(emitted[1]!.suppressedCount).toBe(1);

      // Subsequent late C@2s after A@0 is persisted and pruned hydrates A@0 from SQLite and is suppressed
      const rC = agg.reserveHit(rule, "BINANCE:C-USDT-PERP", t0 + 2_000)!;
      agg.commitHit(rC, rule, mkHit("c2", "BINANCE:C-USDT-PERP", t0 + 2_000));
      vi.advanceTimersByTime(10_000);
      expect(emitted).toHaveLength(2);
      expect(agg.getSuppressedCount("walert-defer-prune")).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("backs off the prune boundary when minRetainedRateLimitEntries lands inside equal timestamps", () => {
    const t0 = 1_700_000_000_000;
    const dir = makeTempDir();
    const store = new CoreStateStore({ dbPath: path.join(dir, "eq-backoff.sqlite") });
    cleanups.push(() => store.close());
    const emitImm = (
      agg: WatchlistAlertAggregator,
      rule: WatchlistAlertRule,
      id: string,
      inst: string,
      ts: number,
    ) => {
      const r = agg.reserveHit(rule, inst, ts)!;
      return agg.commitHit(r, rule, {
        triggerId: id,
        instrumentId: inst,
        snapshotId: `snap-${id}`,
        triggerPrice: assertDecimalStr("101"),
        tsTriggered: ts,
        message: id,
      });
    };

    // Case 1: [0, 0, 121s] with minRetained=2 -> pruneCount backs off 1->0 (neither 0 pruned, loadCalls===0)
    let loadCalls1 = 0;
    const em1: WatchlistAlertBatchEvent[] = [];
    const agg1 = new WatchlistAlertAggregator({
      now: () => t0,
      minRetainedRateLimitEntries: 2,
      onFlushBatch: (batch, remainingCarry) => {
        store.recordWatchlistAlertBatch(batch, {
          remainingSuppressedCarry: remainingCarry,
          updatedTs: t0,
        });
        em1.push(batch);
      },
      loadRateLimitHistory: (id, minExcl, maxIncl) => {
        loadCalls1 += 1;
        return store.getWatchlistAlertTriggerTimestampsInRange(id, minExcl, maxIncl);
      },
    });
    const r1v1 = makeRule({
      watchlistAlertId: "walert-eq-backoff-1",
      batchWindowMs: 0,
      perInstrumentCooldownMs: 0,
      rateLimitWindowMs: 60_000,
      maxTriggersPerWindow: 4,
      updatedTs: 1_000,
    });
    const r1v2 = { ...r1v1, rateLimitWindowMs: 180_000, updatedTs: 2_000 };
    emitImm(agg1, r1v1, "x0a", "BINANCE:X-USDT-PERP", t0);
    emitImm(agg1, r1v1, "x0b", "BINANCE:Y-USDT-PERP", t0);
    emitImm(agg1, r1v1, "z121", "BINANCE:Z-USDT-PERP", t0 + 121_000);
    emitImm(agg1, r1v2, "a122", "BINANCE:A-USDT-PERP", t0 + 122_000);
    expect(loadCalls1).toBe(0);
    expect(em1.map((b) => b.hits[0]!.triggerId)).toEqual(["x0a", "x0b", "z121", "a122"]);
    emitImm(agg1, r1v2, "b123", "BINANCE:B-USDT-PERP", t0 + 123_000);
    expect(em1).toHaveLength(4);
    expect(agg1.getSuppressedCount("walert-eq-backoff-1")).toBe(1);

    // Case 2: [0, 1s, 1s, 121s] with minRetained=2 -> pruneCount backs off 2->1 (prunes only 0, keeps both 1s)
    let loadCalls2 = 0;
    const em2: WatchlistAlertBatchEvent[] = [];
    const agg2 = new WatchlistAlertAggregator({
      now: () => t0,
      minRetainedRateLimitEntries: 2,
      onFlushBatch: (batch, remainingCarry) => {
        store.recordWatchlistAlertBatch(batch, {
          remainingSuppressedCarry: remainingCarry,
          updatedTs: t0,
        });
        em2.push(batch);
      },
      loadRateLimitHistory: (id, minExcl, maxIncl) => {
        loadCalls2 += 1;
        return store.getWatchlistAlertTriggerTimestampsInRange(id, minExcl, maxIncl);
      },
    });
    const r2v1 = makeRule({
      watchlistAlertId: "walert-eq-backoff-2",
      batchWindowMs: 0,
      perInstrumentCooldownMs: 0,
      rateLimitWindowMs: 60_000,
      maxTriggersPerWindow: 5,
      updatedTs: 1_000,
    });
    const r2v2 = { ...r2v1, rateLimitWindowMs: 180_000, updatedTs: 2_000 };
    emitImm(agg2, r2v1, "x0", "BINANCE:X-USDT-PERP", t0);
    emitImm(agg2, r2v1, "x1a", "BINANCE:Y-USDT-PERP", t0 + 1_000);
    emitImm(agg2, r2v1, "x1b", "BINANCE:W-USDT-PERP", t0 + 1_000);
    emitImm(agg2, r2v1, "z121", "BINANCE:Z-USDT-PERP", t0 + 121_000);
    emitImm(agg2, r2v2, "a122", "BINANCE:A-USDT-PERP", t0 + 122_000);
    expect(loadCalls2).toBe(1);
    expect(em2.map((b) => b.hits[0]!.triggerId)).toEqual(["x0", "x1a", "x1b", "z121", "a122"]);
    emitImm(agg2, r2v2, "b123", "BINANCE:B-USDT-PERP", t0 + 123_000);
    expect(em2).toHaveLength(5);
    expect(agg2.getSuppressedCount("walert-eq-backoff-2")).toBe(1);
  });
});
