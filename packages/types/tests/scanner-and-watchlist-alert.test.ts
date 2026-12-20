import { describe, expect, it } from "vitest";
import {
  CANDIDATE_SELECTION_REASONS,
  DEFAULT_SCANNER_CONFIG,
  DEFAULT_WATCHLIST_ALERT_BATCH_WINDOW_MS,
  DEFAULT_WATCHLIST_ALERT_COOLDOWN_MS,
  DEFAULT_WATCHLIST_ALERT_MAX_TRIGGERS_PER_WINDOW,
  DEFAULT_WATCHLIST_ALERT_RATE_LIMIT_WINDOW_MS,
  DynamicCandidateEntrySchema,
  DynamicCandidatePoolSchema,
  MarketTickerSnapshotSchema,
  ScannerConfigSchema,
  UpdateScannerConfigInputSchema,
  WATCHLIST_ALERT_TARGET_KINDS,
  WakeupEventSchema,
  WatchlistAlertBatchEventSchema,
  WatchlistAlertRuleSchema,
  assertDecimalStr,
  resolveWatchlistAlertSource,
  resolveWatchlistAlertStatus,
} from "../src/index.js";

function makeValidTicker(overrides: Record<string, unknown> = {}) {
  return {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    venue: "binance",
    symbol: "BTC/USDT:USDT",
    contractType: "perpetual" as const,
    lastPrice: assertDecimalStr("95120.5"),
    markPrice: assertDecimalStr("95121.0"),
    indexPrice: assertDecimalStr("95119.2"),
    fundingRate: assertDecimalStr("-0.0008"),
    nextFundingTs: 1_700_000_000_000,
    priceChangePct24h: assertDecimalStr("6.42"),
    quoteVolume24h: assertDecimalStr("1234567890.25"),
    baseVolume24h: assertDecimalStr("12980.5"),
    openInterest: assertDecimalStr("84210.1"),
    openInterestValue: assertDecimalStr("8010200000"),
    tsEvent: 1_700_000_000_000,
    tsAvailable: 1_700_000_000_120,
    ...overrides,
  };
}

function makeValidWatchlistAlert(overrides: Record<string, unknown> = {}) {
  return {
    watchlistAlertId: "wla-1",
    name: "Pool 15m breakout",
    target: { kind: "dynamic_candidate_pool" as const },
    timeframe: "15m" as const,
    condition: {
      kind: "price_cross_above" as const,
      threshold: assertDecimalStr("95000"),
    },
    enabled: true,
    perInstrumentCooldownMs: DEFAULT_WATCHLIST_ALERT_COOLDOWN_MS,
    batchWindowMs: DEFAULT_WATCHLIST_ALERT_BATCH_WINDOW_MS,
    rateLimitWindowMs: DEFAULT_WATCHLIST_ALERT_RATE_LIMIT_WINDOW_MS,
    maxTriggersPerWindow: DEFAULT_WATCHLIST_ALERT_MAX_TRIGGERS_PER_WINDOW,
    createdTs: 1_700_000_000_000,
    updatedTs: 1_700_000_000_000,
    ...overrides,
  };
}

describe("Scanner contracts", () => {
  it("validates ticker snapshots and rejects negative prices or raw numeric floats", () => {
    const valid = makeValidTicker();
    expect(MarketTickerSnapshotSchema.parse(valid)).toEqual(valid);

    // Negative funding rate and negative priceChangePct24h are valid
    expect(
      MarketTickerSnapshotSchema.parse(
        makeValidTicker({ fundingRate: "-0.0025", priceChangePct24h: "-12.3" }),
      ).fundingRate,
    ).toBe("-0.0025");

    // Negative prices / volumes must be rejected
    expect(() =>
      MarketTickerSnapshotSchema.parse(makeValidTicker({ lastPrice: "-100" })),
    ).toThrow();
    expect(() =>
      MarketTickerSnapshotSchema.parse(makeValidTicker({ markPrice: "-1" })),
    ).toThrow();
    expect(() =>
      MarketTickerSnapshotSchema.parse(makeValidTicker({ quoteVolume24h: "-5" })),
    ).toThrow();

    // Raw JS numbers must be rejected
    expect(() =>
      MarketTickerSnapshotSchema.parse(makeValidTicker({ lastPrice: 95120.5 })),
    ).toThrow();
    expect(() =>
      MarketTickerSnapshotSchema.parse(makeValidTicker({ quoteVolume24h: 1000 })),
    ).toThrow();
    expect(() =>
      MarketTickerSnapshotSchema.parse(makeValidTicker({ lastPrice: "1e5" })),
    ).toThrow();
  });

  it("exposes valid DEFAULT_SCANNER_CONFIG and validates config updates", () => {
    expect(ScannerConfigSchema.parse(DEFAULT_SCANNER_CONFIG)).toEqual(DEFAULT_SCANNER_CONFIG);
    expect(DEFAULT_SCANNER_CONFIG.venues).toEqual(["binance", "okx"]);
    expect(DEFAULT_SCANNER_CONFIG.refreshIntervalMs).toBe(300_000);
    expect(DEFAULT_SCANNER_CONFIG.topVolumeCount).toBe(30);
    expect(DEFAULT_SCANNER_CONFIG.anomalyCount).toBe(20);
    expect(DEFAULT_SCANNER_CONFIG.maxPoolSize).toBe(50);

    expect(
      UpdateScannerConfigInputSchema.parse({
        refreshIntervalMs: 60_000,
        maxPoolSize: 80,
        minAbsFundingRate: "0.001",
      }),
    ).toEqual({
      refreshIntervalMs: 60_000,
      maxPoolSize: 80,
      minAbsFundingRate: "0.001",
    });

    expect(() =>
      UpdateScannerConfigInputSchema.parse({ refreshIntervalMs: 5_000 }),
    ).toThrow();
    expect(() =>
      UpdateScannerConfigInputSchema.parse({ maxPoolSize: 201 }),
    ).toThrow();
    expect(() =>
      UpdateScannerConfigInputSchema.parse({ venues: [] }),
    ).toThrow();
    expect(() =>
      UpdateScannerConfigInputSchema.parse({ minQuoteVolume24h: "-1" }),
    ).toThrow();
    expect(() =>
      UpdateScannerConfigInputSchema.parse({ minAbsPriceChangePct24h: 5 }),
    ).toThrow();
  });

  it("validates DynamicCandidateEntry and DynamicCandidatePool", () => {
    const entry = {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      venue: "binance",
      symbol: "BTC/USDT:USDT",
      reasons: [...CANDIDATE_SELECTION_REASONS],
      rank: 1,
      score: assertDecimalStr("98.5"),
      snapshot: makeValidTicker(),
      enteredPoolTs: 1_700_000_000_000,
      lastSeenTs: 1_700_000_300_000,
    };
    expect(DynamicCandidateEntrySchema.parse(entry)).toEqual(entry);

    const pool = {
      refreshedTs: 1_700_000_300_000,
      nextRefreshTs: 1_700_000_600_000,
      config: DEFAULT_SCANNER_CONFIG,
      entries: [entry],
      addedInstrumentIds: ["BINANCE:BTC-USDT-PERP"],
      removedInstrumentIds: ["OKX:DOGE-USDT-PERP"],
      totalUniverseCount: 320,
    };
    expect(DynamicCandidatePoolSchema.parse(pool)).toEqual(pool);

    expect(() => DynamicCandidateEntrySchema.parse({ ...entry, reasons: [] })).toThrow();
    expect(() => DynamicCandidateEntrySchema.parse({ ...entry, rank: 0 })).toThrow();
    expect(() => DynamicCandidateEntrySchema.parse({ ...entry, score: 98.5 })).toThrow();
  });
});

describe("WatchlistAlert and batched WakeupEvent contracts", () => {
  it("validates watchlist alerts, helper resolvers, and rejects overlay_touch / invalid rate limits", () => {
    expect(WATCHLIST_ALERT_TARGET_KINDS).toEqual(["watchlist", "dynamic_candidate_pool"]);
    const rule = makeValidWatchlistAlert();
    const parsed = WatchlistAlertRuleSchema.parse(rule);
    expect(parsed).toEqual(rule);
    expect(resolveWatchlistAlertSource(parsed)).toBe("HUMAN");
    expect(resolveWatchlistAlertStatus(parsed)).toBe("active");

    const paused = WatchlistAlertRuleSchema.parse(
      makeValidWatchlistAlert({
        source: "AI",
        enabled: false,
        target: { kind: "watchlist", watchlistId: "wl-ai-1" },
      }),
    );
    expect(resolveWatchlistAlertSource(paused)).toBe("AI");
    expect(resolveWatchlistAlertStatus(paused)).toBe("paused");

    // Single-instrument overlay_touch is forbidden on watchlist alerts
    expect(() =>
      WatchlistAlertRuleSchema.parse(
        makeValidWatchlistAlert({
          condition: { kind: "overlay_touch", overlayId: "ov-1" },
        }),
      ),
    ).toThrow();

    // Rate limit bounds must be positive integers
    expect(() =>
      WatchlistAlertRuleSchema.parse(makeValidWatchlistAlert({ rateLimitWindowMs: 0 })),
    ).toThrow();
    expect(() =>
      WatchlistAlertRuleSchema.parse(makeValidWatchlistAlert({ maxTriggersPerWindow: 0 })),
    ).toThrow();
    expect(() =>
      WatchlistAlertRuleSchema.parse(
        makeValidWatchlistAlert({
          condition: { kind: "price_cross_above", threshold: 95000 },
        }),
      ),
    ).toThrow();
  });

  it("validates WatchlistAlertBatchEvent and keeps legacy single-symbol WakeupEvent compatible", () => {
    const batch = {
      batchId: "batch-1",
      watchlistAlertId: "wla-1",
      watchlistAlertName: "Pool 15m breakout",
      target: { kind: "dynamic_candidate_pool" as const },
      timeframe: "15m" as const,
      source: "HUMAN" as const,
      windowStartedTs: 1_700_000_000_000,
      windowEndedTs: 1_700_000_010_000,
      hits: [
        {
          triggerId: "trig-1",
          instrumentId: "BINANCE:BTC-USDT-PERP",
          snapshotId: "snap-1",
          triggerPrice: assertDecimalStr("95100"),
          tsTriggered: 1_700_000_001_000,
          message: "Crossed above 95000",
        },
        {
          triggerId: "trig-2",
          instrumentId: "OKX:ETH-USDT-PERP",
          snapshotId: "snap-2",
          triggerPrice: assertDecimalStr("3510"),
          tsTriggered: 1_700_000_004_000,
          message: "Crossed above 3500",
        },
      ],
      suppressedCount: 2,
      summaryMessage: "2 instruments hit Pool 15m breakout within 10s",
    };
    expect(WatchlistAlertBatchEventSchema.parse(batch)).toEqual(batch);
    expect(() => WatchlistAlertBatchEventSchema.parse({ ...batch, hits: [] })).toThrow();

    const legacyWakeup = WakeupEventSchema.parse({
      wakeupId: "wk-legacy",
      source: "SCRIPT",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m",
      snapshotId: "snap-1",
      cutoffTs: 1_700_000_001_000,
      analysisMode: "LIVE",
      anchor: {
        kind: "single_bar",
        startTs: 1_700_000_000_000,
        endTs: 1_700_000_000_000,
        label: "Alert hit",
      },
      status: "WAITING_AGENT",
      alertId: "alert-1",
      triggerId: "trig-1",
      createdTs: 1_700_000_001_000,
      updatedTs: 1_700_000_001_000,
    });
    expect(legacyWakeup.watchlistAlertId).toBeUndefined();
    expect(legacyWakeup.batchHits).toBeUndefined();

    const batchWakeup = WakeupEventSchema.parse({
      wakeupId: "wk-batch",
      source: "SCRIPT",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "15m",
      snapshotId: "snap-1",
      cutoffTs: 1_700_000_010_000,
      analysisMode: "LIVE",
      anchor: {
        kind: "single_bar",
        startTs: 1_700_000_000_000,
        endTs: 1_700_000_000_000,
        label: "Batch hit",
      },
      status: "WAITING_AGENT",
      watchlistAlertId: "wla-1",
      batchId: "batch-1",
      batchHits: [
        {
          triggerId: "trig-1",
          instrumentId: "BINANCE:BTC-USDT-PERP",
          snapshotId: "snap-1",
          triggerPrice: assertDecimalStr("95100"),
          tsTriggered: 1_700_000_001_000,
          message: "Crossed above 95000",
        },
        {
          triggerId: "trig-2",
          instrumentId: "OKX:ETH-USDT-PERP",
          snapshotId: "snap-2",
          triggerPrice: assertDecimalStr("3510"),
          tsTriggered: 1_700_000_004_000,
          message: "Crossed above 3500",
        },
      ],
      suppressedCount: 0,
      createdTs: 1_700_000_010_000,
      updatedTs: 1_700_000_010_000,
    });
    expect(batchWakeup.batchHits).toHaveLength(2);
    expect(() =>
      WakeupEventSchema.parse({ ...batchWakeup, batchHits: [] }),
    ).toThrow();
  });
});
